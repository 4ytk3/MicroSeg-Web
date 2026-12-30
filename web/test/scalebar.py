"""Check scale-bar calibration in the built viewer with synthetic, intercepted PNGs."""

import json
import mimetypes
import os
import struct
import zlib
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from morphology import choose, download
from smoke import DIST, ORIGIN, TOKEN, export_controls, setting

WIDTH, HEIGHT = 160, 120


def fixture(background, *bars):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    rows = [bytearray([0] + [background] * WIDTH) for _ in range(HEIGHT)]
    for x, y, width, height, color in bars:
        for row in rows[y:y + height]:
            row[x + 1:x + 1 + width] = bytes([color]) * width
    header = struct.pack(">IIBBBBB", WIDTH, HEIGHT, 8, 0, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(b"".join(rows))) + chunk(b"IEND", b"")


def run():
    light = fixture(48, (94, 88, 40, 3, 240))
    dark = fixture(180, (26, 16, 36, 2, 13), (80, 105, 51, 3, 30))
    blank = fixture(117)
    requests = []

    def fulfill(route):
        request = route.request
        url = urlsplit(request.url)
        assert f"{url.scheme}://{url.netloc}" == ORIGIN and not url.query
        if url.path == "/api/images/preview":
            body = request.post_data_buffer
            assert request.method == "POST" and body in (light, dark, blank)
            assert request.headers["authorization"] == f"Bearer {TOKEN}"
            requests.append(body)
            route.fulfill(body=body, content_type="image/png", headers={"X-Image-Bit-Depth": "8"})
        elif url.path == "/favicon.ico":
            route.fulfill(status=404)
        else:
            assert request.method == "GET" and (url.path == "/" or url.path.startswith("/assets/"))
            path = (DIST / (url.path.lstrip("/") or "index.html")).resolve()
            assert path.is_relative_to(DIST) and path.is_file()
            route.fulfill(path=str(path), content_type=mimetypes.guess_type(path)[0])

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"))
        context = browser.new_context(viewport={"width": 1280, "height": 800}, service_workers="block")
        context.route("**/*", fulfill)
        page = context.new_page()
        page.set_default_timeout(5000)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("dialog", lambda dialog: dialog.accept())

        def button(name, scope=page):
            return scope.get_by_role("button", name=name, exact=True)

        def bounds(marker):
            return tuple(int(marker.get_attribute(key)) for key in ("x", "y", "width", "height"))

        page.goto(f"{ORIGIN}/#token={TOKEN}")
        choose(page, button("画像を開く"), "light.png", "image/png", light)
        expect(page.get_by_alt_text("light.png", exact=True)).to_be_visible()
        japanese = button("スケールバーを検出")
        japanese.press("Enter")
        ja_length = page.get_by_role("textbox", name="印字された長さ", exact=True)
        expect(ja_length).to_be_focused()
        expect(page.get_by_text("40 px（x 94, y 88）", exact=True)).to_be_visible()
        expect(button("校正を適用")).to_be_disabled()
        ja_length.press("Escape")
        expect(japanese).to_be_focused()
        setting(page, "EN")

        a = page.get_by_role("region", name="Field A", exact=True)
        b = page.get_by_role("region", name="Field B", exact=True)
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        calibration = inspector.get_by_role("textbox", name="Calibration (nm/px)", exact=True)
        detect = button("Detect scale bar", inspector)
        review = inspector.get_by_role("group", name="Scale bar calibration", exact=True)
        length = review.get_by_role("textbox", name="Printed length", exact=True)
        units = review.get_by_role("combobox", name="Length unit", exact=True)
        candidate = review.get_by_role("combobox", name="Scale bar candidate", exact=True)
        output = review.get_by_role("status", name="Calibration preview", exact=True)
        marker = review.locator('.scale-bar-preview rect[data-selected="true"]')
        apply = button("Apply calibration", review)
        save = button("Save edits", a)
        picture = a.get_by_alt_text("light.png", exact=True)
        selected_area = inspector.locator(".selection-measurement strong")

        # Draw a 10 × 6 px polygon crossing the bar and keep its undo history.
        button("New polygon").click()
        a.locator(".viewport").scroll_into_view_if_needed()
        rect = picture.bounding_box()
        assert rect
        for x, y in ((90, 86), (100, 86), (100, 92), (90, 92)):
            page.mouse.click(rect["x"] + x * rect["width"] / WIDTH, rect["y"] + y * rect["height"] / HEIGHT)
        a.locator(".viewport").press("Enter")
        expect(selected_area).to_have_text("60 px²")
        calibration.fill("3")
        baseline = json.loads(download(page, save))

        for _ in range(2):
            button("Zoom in", a).click()
        expect(a.locator(".zoom-value")).to_have_text("156%")
        original_src = picture.get_attribute("src")
        zoomed = picture.get_attribute("style")

        detect.press("Enter")
        expect(length).to_be_focused()
        expect(length).to_have_value("")
        assert bounds(marker) == (94, 88, 40, 3)
        length.fill("80")
        expect(output).to_have_text("2 nm/px")
        length.press("Enter")
        expect(calibration).to_have_value("3")
        expect(selected_area).to_have_text("540 nm²")
        length.press("Escape")
        expect(review).to_be_hidden()
        expect(detect).to_be_focused()
        assert json.loads(download(page, save)) == baseline

        detect.press("Enter")
        for invalid in ("0", "-4", "1e200", "1e-200"):
            length.fill(invalid)
            expect(length).to_have_attribute("aria-invalid", "true")
            expect(apply).to_be_disabled()
        length.fill("80")
        page.keyboard.press("Tab")
        expect(units).to_be_focused()
        page.keyboard.press("Tab")
        expect(apply).to_be_focused()
        page.keyboard.press("Enter")
        expect(review).to_be_hidden()
        expect(calibration).to_have_value("2")
        expect(selected_area).to_have_text("240 nm²")
        expect(picture).to_have_attribute("src", original_src)
        expect(picture).to_have_attribute("style", zoomed)
        csv = download(page, button("Included objects CSV", export_controls(inspector)))
        assert csv.decode().splitlines()[1:] == ["1,1,60,px^2,240,nm^2,2"]
        page.keyboard.press("Escape")

        # Geometry history remains available, and calibration follows the manual field.
        button("Undo").click()
        expect(a.locator(".polygon-line")).to_have_count(0)
        expect(calibration).to_have_value("2")
        button("Redo").click()
        expect(selected_area).to_have_text("240 nm²")
        saved = download(page, save)
        assert json.loads(saved) == {**baseline, "calibration": 2}

        detect.press("Enter")
        length.fill("120")
        calibration.fill("7")
        expect(review).to_be_hidden()
        expect(calibration).to_have_value("7")
        detect.press("Enter")
        length.fill("120")
        choose(page, button("Load edits", a), "light.session.json", "application/json", saved)
        expect(a.get_by_text("Session loaded.", exact=True)).to_be_visible()
        expect(review).to_be_hidden()
        expect(calibration).to_have_value("2")
        expect(selected_area).to_have_text("240 nm²")
        assert json.loads(download(page, save)) == json.loads(saved)

        button("Field comparison").click()
        with page.expect_file_chooser() as chooser:
            button("Add images").click()
        chooser.value.set_files([
            {"name": name, "mimeType": "image/png", "buffer": data} for name, data in (("dark.png", dark), ("blank.png", blank))
        ])
        strip = page.get_by_role("region", name="Filmstrip", exact=True)
        expect(button("blank.png", strip)).to_be_visible()
        expect(b.get_by_alt_text("dark.png", exact=True)).to_be_visible()
        detect.press("Enter")
        length.fill("200")
        button("Field B", b).click()
        expect(review).to_be_hidden()
        expect(calibration).to_have_value("")
        detect.press("Enter")
        expect(candidate).to_have_value("")
        expect(apply).to_be_disabled()
        expect(review.locator(".scale-bar-preview rect")).to_have_count(2)
        candidate.select_option("1")
        assert bounds(marker) == (80, 105, 51, 3)
        length.fill("153")
        expect(output).to_have_text("3 nm/px")
        candidate.select_option("0")
        expect(length).to_have_value("")
        expect(apply).to_be_disabled()
        length.fill("108")
        button("blank.png", strip).click()
        expect(b.get_by_alt_text("blank.png", exact=True)).to_be_visible()
        expect(review).to_be_hidden()
        detect.press("Enter")
        expect(review.get_by_text("No horizontal scale bar candidates found.", exact=True)).to_be_visible()
        expect(apply).to_have_count(0)
        button("Cancel", review).click()
        expect(calibration).to_have_value("")

        button("dark.png", strip).click()
        expect(b.get_by_alt_text("dark.png", exact=True)).to_be_visible()
        expect(review).to_be_hidden()
        button("Zoom in", b).click()
        page.set_viewport_size({"width": 320, "height": 800})
        detect.press("Enter")
        expect(candidate).to_be_focused()
        expect(candidate).to_have_value("")
        candidate.press("ArrowDown")
        expect(candidate).to_have_value("0")
        assert bounds(marker) == (26, 16, 36, 2)
        page.keyboard.press("Tab")
        expect(length).to_be_focused()
        length.fill("0.108")
        page.keyboard.press("Tab")
        expect(units).to_be_focused()
        units.press("ArrowDown")
        expect(units).to_have_value("µm")
        expect(output).to_have_text("3 nm/px")
        expect(calibration).to_have_value("")
        assert review.evaluate("node => node.scrollWidth <= node.clientWidth")
        assert page.evaluate("document.documentElement.scrollWidth === innerWidth")
        page.keyboard.press("Tab")
        expect(apply).to_be_focused()
        expect(apply).to_be_in_viewport()
        page.keyboard.press("Enter")
        expect(detect).to_be_focused()
        expect(calibration).to_have_value("3")
        button("Field A", a).click()
        expect(calibration).to_have_value("2")
        assert requests == [light, dark, blank]
        assert not errors, errors
        print("PASS synthetic scale-bar calibration")
        browser.close()


if __name__ == "__main__":
    run()
