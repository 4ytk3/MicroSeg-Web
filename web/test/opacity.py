"""Verify mask display opacity with synthetic inputs in the built viewer."""

import base64
import hashlib
import json
import mimetypes
import os
import re
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from morphology import HEIGHT, WIDTH, choose, download, mask, square
from smoke import DIST, ORIGIN, TOKEN, export_controls, png, setting


def run():
    background = (37, 53, 69)
    image = png(WIDTH, HEIGHT, bytes(background))
    other = png(WIDTH, HEIGHT, b"\x26\x36\x46")
    cells = square(16, 16, 24, 24)
    outline = {"id": 2, "excluded": False, "points": [
        {"x": x, "y": y} for x, y in ((36, 8), (40, 8), (40, 12), (36, 12))
    ]}
    proposal = mask(1, square(48, 32, 56, 40))["mask"]
    fixture = json.dumps({
        "format": "microseg.session", "version": 2,
        "image": {"width": WIDTH, "height": HEIGHT, "sha256": hashlib.sha256(image).hexdigest()},
        "metric": {"definition": "pixel-center-including-boundary", "version": 1,
                   "coordinateUnit": "px", "pixelAreaUnit": "px²",
                   "calibrationUnit": "nm/px", "calibratedAreaUnit": "nm²"},
        "nextId": 3, "calibration": 2, "selected": 1, "polygons": [mask(1, cells), outline],
    }).encode()

    def fulfill(route):
        request = route.request
        url = urlsplit(request.url)
        assert f"{url.scheme}://{url.netloc}" == ORIGIN and not url.query
        if url.path in ("/api/images/preview", "/api/images/suggest"):
            body = request.post_data_buffer
            assert request.method == "POST" and body in (image, other)
            assert request.headers["authorization"] == f"Bearer {TOKEN}"
            if url.path.endswith("/preview"):
                route.fulfill(body=body, content_type="image/png", headers={"X-Image-Bit-Depth": "8"})
            else:
                prompt = json.loads(request.headers["x-microseg-prompt"])
                route.fulfill(json={"model": prompt["model"], "requestId": prompt["requestId"], "masks": [proposal]})
            return
        if url.path == "/favicon.ico":
            route.fulfill(status=404)
            return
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

        def button(name, scope=page):
            return scope.get_by_role("button", name=name, exact=True)

        def load(pane, data):
            choose(page, button("Load edits", pane), "fixture.json", "application/json", data)
            expect(pane.get_by_text("Session loaded.", exact=True)).to_be_visible()

        def decode_png(data):
            return page.evaluate("""async bytes => {
                const image = new Image();
                image.src = 'data:image/png;base64,' + bytes;
                await image.decode();
                const canvas = document.createElement('canvas');
                const width = canvas.width = image.naturalWidth;
                const height = canvas.height = image.naturalHeight;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(image, 0, 0);
                return [width, height, Array.from(ctx.getImageData(0, 0, width, height).data)];
            }""", base64.b64encode(data).decode("ascii"))

        def pixel(picture, x, y):
            box = picture.bounding_box()
            assert box
            left = int(box["x"] + (x + .5) * box["width"] / WIDTH)
            top = int(box["y"] + (y + .5) * box["height"] / HEIGHT)
            _, _, rgba = decode_png(page.screenshot(clip={"x": left, "y": top, "width": 1, "height": 1}))
            return rgba[:3]

        def check_fill(picture, x, y, color, alpha):
            actual = pixel(picture, x, y)
            expected = [round((fg * alpha + bg * (255 - alpha)) / 255) for fg, bg in zip(color, background)]
            assert all(abs(a - e) <= 3 for a, e in zip(actual, expected)), (actual, expected)

        def clean():
            return page.evaluate("dispatchEvent(new Event('beforeunload', { cancelable: true }))")

        page.goto(f"{ORIGIN}/#token={TOKEN}")
        choose(page, button("画像を開く"), "synthetic.png", "image/png", image)
        ja_tools = page.get_by_role("group", name="マスク操作", exact=True)
        ja_slider = ja_tools.get_by_role("slider", name="マスクの不透明度", exact=True)
        expect(ja_slider).to_have_value("100")
        setting(page, "EN")

        a = page.get_by_role("region", name="Field A", exact=True)
        picture = a.get_by_alt_text("synthetic.png", exact=True)
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        tools = inspector.get_by_role("group", name="Mask tools", exact=True)
        slider = tools.get_by_role("slider", name="Mask opacity", exact=True)
        undo, redo = button("Undo"), button("Redo")
        overlay = button("Show overlay")
        save = button("Save edits", a)
        load(a, fixture)

        def export(name):
            return download(page, button(name, export_controls(inspector)))

        csv_name, png_name = "Included objects CSV", "Download mask PNG for Mask 1"
        before = (download(page, save), export(csv_name), export(png_name))
        page.keyboard.press("Escape")
        selected_color = (80, 255, 200)
        check_fill(picture, 20, 20, selected_color, 155)
        slider.press("Home")
        expect(slider).to_be_focused()
        expect(slider).to_have_value("25")
        expect(slider).to_have_attribute("aria-valuetext", "25%")
        check_fill(picture, 20, 20, selected_color, 39)
        expect(a.locator(".polygon-line")).to_be_visible()
        slider.press("ArrowRight")
        expect(slider).to_have_value("30")
        slider.press("End")
        expect(slider).to_have_value("100")
        check_fill(picture, 20, 20, selected_color, 155)
        slider.press("Home")

        button("Particle statistics", inspector).press("Enter")
        bin_button = inspector.get_by_role("group", name="Histogram").get_by_role("button", name=re.compile(r" · 1 particle · ")).last
        bin_button.press("Space")
        check_fill(picture, 20, 20, (181, 195, 255), 225)
        button("Clear highlight", inspector).click()
        check_fill(picture, 20, 20, selected_color, 39)

        overlay.click()
        expect(overlay).to_have_attribute("aria-pressed", "false")
        assert pixel(picture, 20, 20) == list(background)
        button("Mask suggestions").click()
        button("Positive point", inspector).click()
        a.locator(".viewport").press("Space")
        button("Get suggestions", inspector).click()
        show_candidate = button("Show candidate", inspector)
        expect(show_candidate).to_have_attribute("aria-pressed", "true")
        check_fill(picture, 51, 35, (255, 180, 55), 160)
        show_candidate.click()
        assert pixel(picture, 51, 35) == list(background)
        button("Mask suggestions").click()

        expect(undo).to_be_disabled()
        expect(redo).to_be_disabled()
        assert clean()
        assert (download(page, save), export(csv_name), export(png_name)) == before
        page.keyboard.press("Escape")
        button("Add pixels", tools).click()
        check_fill(picture, 20, 20, selected_color, 155)
        a.locator(".viewport").press("Space")
        button("Exit brush", tools).click()
        assert pixel(picture, 20, 20) == list(background)
        assert not clean()
        expect(undo).to_be_enabled()
        edited_cells = cells | {(WIDTH // 2, HEIGHT // 2)}
        assert json.loads(download(page, save))["polygons"] == [mask(1, edited_cells), outline]
        assert export(csv_name).splitlines()[1] == b"1,1,65,px^2,260,nm^2,2"
        width, height, rgba = decode_png(export(png_name))
        assert (width, height) == (WIDTH, HEIGHT)
        assert rgba == [channel for y in range(HEIGHT) for x in range(WIDTH)
                        for channel in ([255, 255, 255, 255] if (x, y) in edited_cells else [0, 0, 0, 255])]
        page.keyboard.press("Escape")
        undo.click()
        assert (download(page, save), export(csv_name), export(png_name)) == before
        page.keyboard.press("Escape")
        expect(redo).to_be_enabled()
        overlay.click()
        check_fill(picture, 20, 20, selected_color, 39)

        choose(page, button("Add images"), "other.png", "image/png", other)
        selector = page.get_by_role("banner")
        button("Field B", selector).press("Enter")
        expect(slider).to_have_value("100")
        slider.press("ArrowLeft")
        expect(slider).to_have_value("95")
        button("Field A", selector).press("Enter")
        expect(slider).to_have_value("25")
        button("Field B", selector).press("Enter")
        expect(slider).to_have_value("95")
        button("Field comparison", selector).click()
        expect(slider).to_have_value("95")
        check_fill(picture, 20, 20, selected_color, 39)
        button("Single field", selector).click()

        page.set_viewport_size({"width": 320, "height": 800})
        expect(slider).to_be_visible()
        assert tools.evaluate("node => node.scrollWidth === node.clientWidth")
        setting(page, "JA")
        ja_slider.press("Shift+Tab")
        page.keyboard.press("Tab")
        expect(ja_slider).to_be_focused()
        page.keyboard.press("ArrowLeft")
        expect(ja_slider).to_have_value("90")
        assert page.evaluate("document.documentElement.scrollWidth") == 320
        assert ja_tools.evaluate("node => node.scrollWidth === node.clientWidth")
        assert ja_slider.evaluate("node => node.getBoundingClientRect().width >= 44")
        page.once("dialog", lambda dialog: dialog.accept())
        page.reload()
        choose(page, button("画像を開く"), "synthetic.png", "image/png", image)
        expect(ja_slider).to_have_value("100")
        assert not errors, errors
        browser.close()

    print("PASS synthetic mask display opacity")


if __name__ == "__main__":
    run()
