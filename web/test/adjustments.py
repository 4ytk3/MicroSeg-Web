"""Check rendered display adjustments and editing isolation with synthetic PNGs."""

import base64
import hashlib
import json
import mimetypes
import os
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from morphology import choose, download
from recovery import enable, records, saved
from scalebar import HEIGHT, WIDTH, fixture
from smoke import DIST, ORIGIN, TOKEN, export_controls, png, setting


def mask(x, y, width, height):
    pixels = bytes(
        sum(128 >> bit for bit in range(8) if x <= column + bit < x + width and y <= row < y + height)
        for row in range(HEIGHT) for column in range(0, WIDTH, 8)
    )
    return {"width": WIDTH, "height": HEIGHT, "data": base64.b64encode(pixels).decode()}


def run():
    original = fixture(48, (80, 25, 1, 1, 240), (94, 88, 40, 3, 88))
    other = fixture(80)
    replacement = fixture(160)
    source16 = png(WIDTH, HEIGHT, b"\x40\x40", depth=16, color_type=0)
    preview16 = fixture(64)
    annotation = {"id": 1, "excluded": False, "mask": mask(100, 56, 8, 8)}
    polygon = {"id": 2, "excluded": False, "points": [
        {"x": x, "y": y} for x, y in ((60, 45), (70, 45), (70, 51), (60, 51))
    ]}
    session = json.dumps({
        "format": "microseg.session", "version": 2,
        "image": {"width": WIDTH, "height": HEIGHT, "sha256": hashlib.sha256(original).hexdigest()},
        "metric": {"definition": "pixel-center-including-boundary", "version": 1,
                   "coordinateUnit": "px", "pixelAreaUnit": "px²",
                   "calibrationUnit": "nm/px", "calibratedAreaUnit": "nm²"},
        "nextId": 3, "calibration": 2, "selected": 1, "polygons": [annotation, polygon],
    }).encode()
    suggestions = []

    def fulfill(route):
        request = route.request
        url = urlsplit(request.url)
        assert f"{url.scheme}://{url.netloc}" == ORIGIN and not url.query
        if url.path == "/api/images/preview":
            assert request.method == "POST" and request.headers["authorization"] == f"Bearer {TOKEN}"
            body = request.post_data_buffer
            assert body in (original, other, replacement, source16)
            preview, depth = (preview16, "16") if body == source16 else (body, "8")
            route.fulfill(body=preview, content_type="image/png", headers={"X-Image-Bit-Depth": depth})
        elif url.path == "/api/images/suggest":
            assert request.method == "POST" and request.headers["authorization"] == f"Bearer {TOKEN}"
            assert request.post_data_buffer == original
            prompt = json.loads(request.headers["x-microseg-prompt"])
            suggestions.append(prompt)
            route.fulfill(json={"model": prompt["model"], "requestId": prompt["requestId"],
                                "masks": [mask(120, 66, 8, 8)]})
        elif url.path == "/favicon.ico":
            route.fulfill(status=404)
        else:
            assert request.method == "GET" and (url.path == "/" or url.path.startswith("/assets/"))
            path = (DIST / (url.path.lstrip("/") or "index.html")).resolve()
            assert path.is_relative_to(DIST) and path.is_file()
            route.fulfill(path=str(path), content_type=mimetypes.guess_type(path)[0])

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"))
        # At this size a single pane fits at exactly 5 CSS pixels per source pixel.
        context = browser.new_context(viewport={"width": 1280, "height": 750}, service_workers="block")
        context.route("**/*", fulfill)
        page = context.new_page()
        page.set_default_timeout(5000)
        errors, dialogs = [], []
        page.on("pageerror", lambda error: errors.append(str(error)))

        def accept(dialog):
            dialogs.append(dialog.message)
            dialog.accept()

        page.on("dialog", accept)

        def button(name, scope=page):
            return scope.get_by_role("button", name=name, exact=True)

        def position(pane, x, y):
            rect = pane.get_by_role("img").bounding_box()
            assert rect
            return rect["x"] + (x + .5) * rect["width"] / WIDTH, rect["y"] + (y + .5) * rect["height"] / HEIGHT

        def decode(data):
            return page.evaluate("""async bytes => {
                const image = new Image();
                image.src = 'data:image/png;base64,' + bytes;
                await image.decode();
                const canvas = document.createElement('canvas');
                canvas.width = image.naturalWidth;
                canvas.height = image.naturalHeight;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(image, 0, 0);
                return [canvas.width, canvas.height, Array.from(ctx.getImageData(0, 0, canvas.width, canvas.height).data)];
            }""", base64.b64encode(data).decode())

        def check_pixel(pane, x, y, rgb, tolerance=1):
            pane.locator(".viewport").scroll_into_view_if_needed()
            left, top = position(pane, x, y)
            _, _, rgba = decode(page.screenshot(clip={"x": int(left), "y": int(top), "width": 1, "height": 1}))
            expected = (rgb,) * 3 if isinstance(rgb, int) else rgb
            assert all(abs(actual - target) <= tolerance for actual, target in zip(rgba, expected)), (x, y, rgba, expected)

        def clean():
            return page.evaluate("dispatchEvent(new Event('beforeunload', { cancelable: true }))")

        def open_controls(pane):
            button("Display adjustments", pane).press("Enter")
            group = pane.get_by_role("group", name="Display adjustments", exact=True)
            expect(group).to_be_visible()
            return (group.get_by_role("slider", name="Contrast", exact=True),
                    group.get_by_role("checkbox", name="Noise reduction", exact=True),
                    button("Reset display", group))

        page.goto(f"{ORIGIN}/#token={TOKEN}")
        setting(page, "EN")
        enable(page, True)
        choose(page, button("Open image"), "source.png", "image/png", original)
        a = page.get_by_role("region", name="Field A", exact=True)
        b = page.get_by_role("region", name="Field B", exact=True)
        picture = a.get_by_alt_text("source.png", exact=True)
        expect(picture).to_have_js_property("naturalWidth", WIDTH)
        original_src = picture.get_attribute("src")
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        calibration = inspector.get_by_role("textbox", name="Calibration (nm/px)", exact=True)
        undo, redo = button("Undo"), button("Redo")

        def load(data):
            choose(page, button("Load edits", a), "fixture.json", "application/json", data)
            expect(a.get_by_text("Session loaded.", exact=True)).to_be_visible()

        def evidence():
            result = [download(page, button("Save edits", a))]
            for name in ("Included objects CSV", "Download mask PNG for Mask 1"):
                result.append(download(page, button(name, export_controls(inspector))))
            page.keyboard.press("Escape")
            return result

        load(session)
        expect(inspector.locator(".selection-measurement strong")).to_have_text("256 nm²")
        outline = a.locator(".polygon-line").get_attribute("points")
        baseline = evidence()
        assert baseline[1].splitlines()[1:] == [b"1,1,64,px^2,256,nm^2,2", b"1,2,60,px^2,240,nm^2,2"]
        width, height, rgba = decode(baseline[2])
        assert (width, height) == (WIDTH, HEIGHT)
        assert rgba == [channel for y in range(HEIGHT) for x in range(WIDTH)
                        for channel in ([255, 255, 255, 255] if 100 <= x < 108 and 56 <= y < 64 else [0, 0, 0, 255])]
        check_pixel(a, 80, 25, 240)
        check_pixel(a, 81, 25, 48)
        check_pixel(a, 104, 60, (67, 174, 140), tolerance=3)

        contrast, denoise, reset = open_controls(a)
        expect(contrast).to_have_value("100")
        expect(denoise).not_to_be_checked()
        page.keyboard.press("Tab")
        expect(contrast).to_be_focused()
        contrast.press("End")
        expect(contrast).to_have_value("150")
        contrast.press("Escape")
        expect(button("Display adjustments", a)).to_be_focused()
        check_pixel(a, 80, 25, 255)
        check_pixel(a, 81, 25, 8)
        check_pixel(a, 104, 60, (52, 158, 125), tolerance=3)

        contrast, denoise, reset = open_controls(a)
        denoise.press("Space")
        expect(denoise).to_be_checked()
        denoise.press("Escape")
        expect(a.locator(".preview-denoise")).to_be_visible()
        check_pixel(a, 80, 25, 152)  # 144 after smoothing, then contrast around 127.5.
        check_pixel(a, 81, 25, 44)  # 72 after smoothing.
        expect(picture).to_have_attribute("src", original_src)
        expect(a.locator(".polygon-line")).to_have_attribute("points", outline)
        assert clean()
        expect(undo).to_be_disabled()
        expect(redo).to_be_disabled()
        assert evidence() == baseline
        assert records(page) == []

        button("Detect scale bar", inspector).press("Enter")
        expect(inspector.get_by_text("40 px (x 94, y 88)", exact=True)).to_be_visible()
        inspector.get_by_role("textbox", name="Printed length", exact=True).press("Escape")

        button("Zoom in", a).click()
        button("Mask suggestions").click()
        button("Positive point", inspector).click()
        page.mouse.click(*position(a, 80, 58))
        button("Get suggestions", inspector).click()
        expect(button("Show candidate", inspector)).to_have_attribute("aria-pressed", "true")
        assert len(suggestions) == 1 and suggestions[0]["points"] == [[80, 58, 1]]
        button("Mask suggestions").click()
        button("Fit", a).click()

        # Repeated toggles and a contrast round-trip always use the original input.
        contrast, denoise, reset = open_controls(a)
        contrast.press("Home")
        contrast.press("Escape")
        check_pixel(a, 80, 25, 136)
        contrast, denoise, reset = open_controls(a)
        contrast.press("End")
        denoise.press("Space")
        denoise.press("Escape")
        check_pixel(a, 80, 25, 255)
        contrast, denoise, reset = open_controls(a)
        denoise.press("Space")
        denoise.press("Escape")
        expect(a.locator(".preview-denoise")).to_be_visible()
        check_pixel(a, 80, 25, 152)

        calibration.fill("3")
        saved(page)
        draft = records(page)
        assert len(draft) == 1
        edited = evidence()
        assert json.loads(draft[0]["json"]) == json.loads(edited[0])
        assert edited[1].splitlines()[1] == b"1,1,64,px^2,576,nm^2,3"
        assert edited[2] == baseline[2]
        contrast, denoise, reset = open_controls(a)
        reset.press("Enter")
        expect(contrast).to_have_value("100")
        expect(denoise).not_to_be_checked()
        reset.press("Escape")
        check_pixel(a, 80, 25, 240)
        assert not clean() and records(page) == draft
        expect(undo).to_be_disabled()
        expect(redo).to_be_disabled()
        page.reload()
        choose(page, button("Open image"), "source.png", "image/png", original)
        contrast, denoise, _ = open_controls(a)
        expect(contrast).to_have_value("100")
        expect(denoise).not_to_be_checked()
        contrast.press("End")
        contrast.press("Escape")
        button("Recover draft", a).press("Enter")
        button("Restore", a).press("Enter")
        expect(a.get_by_text("Draft restored. Save JSON to keep a copy.", exact=True)).to_be_visible()
        assert evidence() == edited
        check_pixel(a, 80, 25, 255)
        load(baseline[0])
        assert clean()
        contrast, denoise, reset = open_controls(a)
        expect(contrast).to_have_value("150")
        reset.press("Enter")
        reset.press("Escape")

        choose(page, button("Add images"), "other.png", "image/png", other)
        banner = page.get_by_role("banner")
        button("Field comparison", banner).click()
        expect(b.get_by_alt_text("other.png", exact=True)).to_be_visible()
        contrast, denoise, _ = open_controls(a)
        contrast.press("End")
        denoise.press("Space")
        denoise.press("Escape")
        contrast_b, denoise_b, _ = open_controls(b)
        expect(contrast_b).to_have_value("100")
        expect(denoise_b).not_to_be_checked()
        contrast_b.press("Home")
        contrast_b.press("Escape")
        check_pixel(a, 80, 18, 8)
        check_pixel(b, 80, 18, 104)
        contrast, denoise, reset = open_controls(a)
        reset.press("Enter")
        reset.press("Escape")
        check_pixel(a, 80, 18, 48)
        check_pixel(b, 80, 18, 104)
        button("Single field", banner).click()
        button("Field B", banner).press("Enter")
        contrast_b, _, _ = open_controls(b)
        expect(contrast_b).to_have_value("50")
        contrast_b.press("Escape")
        before_replace = len(dialogs)
        choose(page, button("Open another image", b), "replacement.png", "image/png", replacement)
        expect(b.get_by_alt_text("replacement.png", exact=True)).to_be_visible()
        contrast_b, denoise_b, _ = open_controls(b)
        expect(contrast_b).to_have_value("100")
        expect(denoise_b).not_to_be_checked()
        contrast_b.press("Escape")
        check_pixel(b, 80, 18, 160)
        assert len(dialogs) == before_replace

        page.set_viewport_size({"width": 320, "height": 700})
        setting(page, "JA")
        ja_pane = page.get_by_role("region", name="視野 B", exact=True)
        trigger = button("表示調整", ja_pane)
        trigger.press("Enter")
        group = ja_pane.get_by_role("group", name="表示調整", exact=True)
        contrast_ja = group.get_by_role("slider", name="コントラスト", exact=True)
        denoise_ja = group.get_by_role("checkbox", name="ノイズ低減", exact=True)
        expect(group).to_be_in_viewport(ratio=1)
        page.keyboard.press("Tab")
        expect(contrast_ja).to_be_focused()
        page.keyboard.press("ArrowRight")
        expect(contrast_ja).to_have_value("110")
        page.keyboard.press("Tab")
        expect(denoise_ja).to_be_focused()
        page.keyboard.press("Space")
        expect(denoise_ja).to_be_checked()
        page.keyboard.press("Tab")
        reset_ja = button("表示をリセット", group)
        expect(reset_ja).to_be_focused()
        page.keyboard.press("Enter")
        expect(contrast_ja).to_have_value("100")
        expect(denoise_ja).not_to_be_checked()
        page.keyboard.press("Escape")
        expect(trigger).to_be_focused()
        assert page.evaluate("document.documentElement.scrollWidth") == 320

        page.set_viewport_size({"width": 1280, "height": 750})
        setting(page, "EN")
        contrast_b, denoise_b, _ = open_controls(b)
        denoise_b.press("Space")
        denoise_b.press("Escape")
        button("New polygon").click()
        viewport = b.locator(".viewport")
        for key in ("Space", "Shift+ArrowRight", "Space", "Shift+ArrowDown", "Space", "Enter"):
            viewport.press(key)
        line = b.locator(".polygon-line")
        expect(line).to_have_count(1)
        points = line.get_attribute("points")
        expect(undo).to_be_enabled()
        contrast_b, _, _ = open_controls(b)
        contrast_b.press("End")
        contrast_b.press("Escape")
        undo.click()
        expect(line).to_have_count(0)
        _, _, reset_b = open_controls(b)
        reset_b.press("Enter")
        reset_b.press("Escape")
        expect(redo).to_be_enabled()
        redo.click()
        expect(line).to_have_attribute("points", points)

        page.set_viewport_size({"width": 320, "height": 700})
        setting(page, "JA")
        choose(page, button("別の画像を開く", ja_pane), "source16.png", "image/png", source16)
        expect(ja_pane.get_by_alt_text("source16.png", exact=True)).to_be_visible()
        depth_badge = ja_pane.locator(".preview-depth")
        expect(depth_badge).to_have_text("16 → 8 bit")
        viewport = ja_pane.locator(".viewport")
        size = viewport.evaluate("node => [node.clientWidth, node.clientHeight]")

        session16 = json.loads(session)
        session16["image"]["sha256"] = hashlib.sha256(source16).hexdigest()
        choose(page, button("編集内容を読み込む", ja_pane), "fixture16.json", "application/json",
               json.dumps(session16).encode())
        message = ja_pane.get_by_role("status").filter(has_text="セッションを読み込みました。")
        expect(message).to_be_visible()
        assert viewport.evaluate("node => [node.clientWidth, node.clientHeight]") == size
        footer = ja_pane.locator(".pane-foot").bounding_box()
        notice = ja_pane.locator(".pane-details").bounding_box()
        assert footer and notice and footer["height"] > 38, (footer, notice)
        assert notice["y"] + notice["height"] < footer["y"], (notice, footer)

        viewport.focus()
        page.keyboard.press("Tab")
        info = button("画像情報", ja_pane)
        expect(info).to_be_focused()
        expect(info).to_have_accessible_description("16 bit の元画像を 8 bit のプレビューで表示しています。")
        page.keyboard.press("Tab")
        expect(trigger).to_be_focused()
        expect(trigger).to_be_in_viewport(ratio=1)
        assert trigger.evaluate("node => node.matches(':focus-visible')")
        expect(depth_badge).to_be_in_viewport(ratio=1)
        expect(message).to_be_in_viewport(ratio=1)
        page.keyboard.press("Enter")
        expect(group).to_be_visible()
        page.keyboard.press("Tab")
        expect(contrast_ja).to_be_focused()
        page.keyboard.press("Escape")
        expect(trigger).to_be_focused()
        page.keyboard.press("Tab")
        expect(button("縮小", ja_pane)).to_be_focused()
        assert page.evaluate("document.documentElement.scrollWidth") == 320

        assert not errors, errors
        browser.close()

    print("PASS synthetic display adjustments")


if __name__ == "__main__":
    run()
