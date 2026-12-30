"""Check two-seed mask splitting in the built viewer with synthetic inputs."""

import base64
import hashlib
import json
import mimetypes
import os
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from morphology import HEIGHT, WIDTH, choose, download, mask, square
from smoke import DIST, ORIGIN, TOKEN, export_controls, png, setting


def run():
    original = png(WIDTH, HEIGHT, b"\x25\x35\x45")
    first = square(26, 22, 31, 27) | {(31, 24), (32, 24)}
    second = square(34, 22, 39, 27) | {(33, 24)}
    source = first | second
    other = mask(2, {(14, 16), (15, 17)}, excluded=True)
    polygon = {"id": 3, "excluded": True, "points": [
        {"x": x, "y": y} for x, y in ((42, 12), (48, 12), (48, 18), (42, 18))
    ]}
    document = {
        "format": "microseg.session", "version": 2,
        "image": {"width": WIDTH, "height": HEIGHT, "sha256": hashlib.sha256(original).hexdigest()},
        "metric": {"definition": "pixel-center-including-boundary", "version": 1,
                   "coordinateUnit": "px", "pixelAreaUnit": "px²",
                   "calibrationUnit": "nm/px", "calibratedAreaUnit": "nm²"},
        "nextId": 4, "calibration": 2, "selected": 1, "polygons": [mask(1, source), other, polygon],
    }
    split_document = {**document, "nextId": 5, "polygons": [mask(1, first), other, polygon, mask(4, second)]}

    def fulfill(route):
        request = route.request
        url = urlsplit(request.url)
        assert f"{url.scheme}://{url.netloc}" == ORIGIN and not url.query
        if url.path == "/api/images/preview":
            assert request.method == "POST" and request.post_data_buffer == original
            assert request.headers["authorization"] == f"Bearer {TOKEN}"
            route.fulfill(body=original, content_type="image/png", headers={"X-Image-Bit-Depth": "8"})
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

        def button(name, scope=page):
            return scope.get_by_role("button", name=name, exact=True)

        def clean():
            return page.evaluate("dispatchEvent(new Event('beforeunload', { cancelable: true }))")

        viewport = page.locator(".viewport")
        picture = page.get_by_alt_text("split.png", exact=True)
        overlay = viewport.locator("canvas.mask-overlay")

        def click_pixel(x, y):
            rect = picture.bounding_box()
            assert rect
            page.mouse.click(rect["x"] + (x + 0.5) * rect["width"] / WIDTH,
                             rect["y"] + (y + 0.5) * rect["height"] / HEIGHT)

        def raster():
            return overlay.evaluate("""node => {
                const { width, height } = node;
                return Array.from(node.getContext('2d').getImageData(0, 0, width, height).data);
            }""")

        def pixel(frame, x, y):
            offset = 4 * (y * WIDTH + x)
            return tuple(frame[offset:offset + 4])

        page.goto(f"{ORIGIN}/#token={TOKEN}")
        choose(page, button("画像を開く"), "split.png", "image/png", original)
        expect(picture).to_be_visible()
        choose(page, button("編集内容を読み込む"), "fixture.json", "application/json", json.dumps(document).encode())
        expect(page.get_by_text("セッションを読み込みました。", exact=True)).to_be_visible()
        baseline = raster()

        button("マスクを分割").press("Enter")
        expect(viewport).to_be_focused()
        expect(page.get_by_text("マスク内で点 A を指定", exact=True)).to_be_visible()
        button("拡大").click()
        click_pixel(28, 24)
        button("拡大").click()
        click_pixel(36, 24)
        expect(page.get_by_text("A 27 画素 · B 26 画素", exact=True)).to_be_visible()
        expect(button("分割を適用")).to_be_enabled()
        preview = raster()
        assert {(x, y) for y in range(HEIGHT) for x in range(WIDTH)
                if pixel(preview, x, y) != pixel(baseline, x, y)} == source
        first_colors = {pixel(preview, x, y) for x, y in first}
        second_colors = {pixel(preview, x, y) for x, y in second}
        assert len(first_colors) == len(second_colors) == 1 and first_colors.isdisjoint(second_colors)
        assert clean()
        button("分割をキャンセル").click()
        assert raster() == baseline

        setting(page, "EN")
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        controls = inspector.get_by_role("group", name="Split mask", exact=True)
        begin, apply, cancel = (button(name, controls) for name in ("Split mask", "Apply split", "Cancel split"))
        undo, redo = button("Undo"), button("Redo")
        save = button("Save edits")

        def saved(expected):
            data = download(page, save)
            expect(save).to_be_enabled()
            assert json.loads(data) == expected
            return data

        def preview_split():
            begin.click()
            click_pixel(28, 24)
            click_pixel(36, 24)
            expect(controls.get_by_text("A 27 px · B 26 px", exact=True)).to_be_visible()

        saved(document)
        button("Remove pixels", inspector).click()
        expect(begin).to_be_disabled()
        button("Exit brush", inspector).click()
        button("New polygon").click()
        expect(begin).to_be_disabled()
        button("Cancel").click()
        button("Fit").click()

        button("Mask 2", inspector).click()
        begin.click()
        click_pixel(14, 16)
        click_pixel(15, 17)
        expect(controls.get_by_role("alert")).to_have_text("Choose a mask whose pixels are connected by shared edges.")
        expect(apply).to_be_hidden()
        cancel.click()
        button("Mask 1", inspector).click()

        begin.click()
        click_pixel(25, 24)
        expect(controls.get_by_role("alert")).to_have_text("Choose two different pixels inside the mask.")
        click_pixel(28, 24)
        click_pixel(28, 24)
        expect(controls.get_by_role("alert")).to_be_visible()
        expect(apply).to_be_hidden()
        click_pixel(36, 24)
        expect(apply).to_be_enabled()
        expect(button("Remove pixels", inspector)).to_be_disabled()
        expect(button("Dilate 1 px", inspector)).to_be_disabled()
        expect(button("Mask suggestions")).to_be_disabled()
        expect(button("Preview overlap", inspector)).to_be_disabled()
        expect(undo).to_be_disabled()
        expect(redo).to_be_disabled()
        assert clean()
        saved(document)

        preview_split()
        button("Show Mask 1", inspector).click()
        expect(controls).to_be_hidden()
        button("Show Mask 1", inspector).click()
        expect(begin).to_be_enabled()
        expect(apply).to_be_hidden()
        preview_split()
        button("Show overlay").click()
        expect(controls).to_be_hidden()
        button("Show overlay").click()
        expect(begin).to_be_enabled()
        preview_split()
        button("Polygon 3", inspector).click()
        expect(controls).to_be_hidden()
        button("Mask 1", inspector).click()
        expect(begin).to_be_enabled()

        button("Particle statistics", inspector).click()
        bins = inspector.locator(".statistics-histogram button")
        area = inspector.locator(".selection-measurement")
        total = inspector.get_by_role("group", name="Included total")
        expect(bins).to_have_count(1)
        expect(area.get_by_text("212 nm²", exact=True)).to_be_visible()
        preview_split()
        expect(bins).to_have_count(1)
        apply.press("Enter")
        expect(button("Mask 1", inspector)).to_have_attribute("aria-pressed", "true")
        expect(button("Mask 4", inspector)).to_be_visible()
        expect(area.get_by_text("108 nm²", exact=True)).to_be_visible()
        expect(total.get_by_text("212 nm²", exact=True)).to_be_visible()
        expect(bins).to_have_count(2)
        assert not clean()
        completed = saved(split_document)
        undo.click()
        expect(undo).to_be_disabled()
        expect(redo).to_be_enabled()
        expect(bins).to_have_count(1)
        expect(area.get_by_text("212 nm²", exact=True)).to_be_visible()
        saved({**document, "nextId": 5})
        redo.click()
        expect(redo).to_be_disabled()
        expect(bins).to_have_count(2)
        assert saved(split_document) == completed

        with page.expect_event("dialog") as confirmation:
            page.once("dialog", lambda dialog: dialog.accept())
            choose(page, button("Load edits"), "saved.json", "application/json", completed)
        assert confirmation.value.type == "confirm"
        expect(page.get_by_text("Session loaded.", exact=True)).to_be_visible()
        expect(undo).to_be_disabled()
        assert clean()
        assert saved(split_document) == completed

        for number, cells in [(1, first), (4, second)]:
            button(f"Mask {number}", inspector).click()
            exported = download(page, button(f"Download mask PNG for Mask {number}", export_controls(inspector)))
            page.keyboard.press("Escape")
            width, height, rgba = page.evaluate("""async bytes => {
                const image = new Image();
                image.src = 'data:image/png;base64,' + bytes;
                await image.decode();
                const canvas = document.createElement('canvas');
                canvas.width = image.naturalWidth;
                canvas.height = image.naturalHeight;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(image, 0, 0);
                return [canvas.width, canvas.height, Array.from(ctx.getImageData(0, 0, canvas.width, canvas.height).data)];
            }""", base64.b64encode(exported).decode("ascii"))
            assert (width, height) == (WIDTH, HEIGHT)
            assert all(pixel(rgba, x, y) == ((255, 255, 255, 255) if (x, y) in cells else (0, 0, 0, 255))
                       for y in range(HEIGHT) for x in range(WIDTH))

        csv = download(page, button("Included objects CSV", export_controls(inspector)))
        assert csv == (
            b"schema_version,polygon_id,pixel_count,pixel_area_unit,calibrated_area,calibrated_area_unit,scale_nm_per_px\r\n"
            b"1,1,27,px^2,108,nm^2,2\r\n1,4,26,px^2,104,nm^2,2\r\n"
        )
        page.keyboard.press("Escape")
        page.once("dialog", lambda dialog: dialog.accept())
        choose(page, button("Load edits"), "fixture.json", "application/json", json.dumps(document).encode())
        expect(page.get_by_text("Session loaded.", exact=True)).to_be_visible()
        page.set_viewport_size({"width": 320, "height": 800})
        begin.press("Enter")
        expect(viewport).to_be_focused()
        for x, y in [(28, 24), (36, 24)]:
            marker = viewport.locator(".mask-cursor")
            start_x, start_y = int(marker.get_attribute("x")), int(marker.get_attribute("y"))
            for key, delta in [("Right", x - start_x), ("Down", y - start_y)]:
                opposite = {"Right": "Left", "Down": "Up"}[key]
                for _ in range(abs(delta)):
                    page.keyboard.press(f"Arrow{key if delta > 0 else opposite}")
            page.keyboard.press("Space")
        expect(apply).to_be_enabled()
        assert page.evaluate("document.documentElement.scrollWidth") == 320
        assert controls.evaluate("node => node.scrollWidth === node.clientWidth")
        page.keyboard.press("Escape")
        expect(apply).to_be_hidden()
        expect(begin).to_be_enabled()
        expect(undo).to_be_disabled()
        assert clean()
        assert not errors, errors
        browser.close()
    print("PASS synthetic mask split")


if __name__ == "__main__":
    run()
