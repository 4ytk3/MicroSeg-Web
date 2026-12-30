"""Check source-pixel morphology in the built viewer using only synthetic data."""

import base64
import hashlib
import json
import mimetypes
import os
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from smoke import DIST, ORIGIN, TOKEN, export_controls, object_action, png, setting

WIDTH, HEIGHT = 64, 48


def square(left, top, right, bottom):
    return {(x, y) for y in range(top, bottom) for x in range(left, right)}


def mask(number, cells, excluded=False):
    packed = bytearray(WIDTH * HEIGHT // 8)
    for x, y in cells:
        index = y * WIDTH + x
        packed[index // 8] |= 0x80 >> (index % 8)
    return {"id": number, "excluded": excluded, "mask": {
        "width": WIDTH, "height": HEIGHT, "data": base64.b64encode(packed).decode("ascii"),
    }}


def choose(page, button, name, mime_type, data):
    with page.expect_file_chooser() as event:
        button.click()
    event.value.set_files({"name": name, "mimeType": mime_type, "buffer": data})


def download(page, button):
    with page.expect_download() as event:
        button.click()
    return event.value.path().read_bytes()


def run():
    original = png(WIDTH, HEIGHT, b"\x25\x35\x45")
    filled = square(28, 28, 36, 36)
    initial = filled - {(31, 31)}
    brushed = initial - {(32, 32)}
    expanded = square(27, 27, 37, 37)
    other = mask(2, square(44, 22, 47, 25), excluded=True)
    polygon = {"id": 3, "excluded": False, "points": [
        {"x": x, "y": y} for x, y in ((12, 8), (16, 8), (16, 12), (12, 12))
    ]}
    annotations = [other, polygon]
    identity = {"width": WIDTH, "height": HEIGHT, "sha256": hashlib.sha256(original).hexdigest()}
    fixture = json.dumps({
        "format": "microseg.session", "version": 2, "image": identity,
        "metric": {"definition": "pixel-center-including-boundary", "version": 1,
                   "coordinateUnit": "px", "pixelAreaUnit": "px²",
                   "calibrationUnit": "nm/px", "calibratedAreaUnit": "nm²"},
        "nextId": 4, "calibration": 2, "selected": 1, "polygons": [mask(1, initial), *annotations],
    }).encode()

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

        page.goto(f"{ORIGIN}/#token={TOKEN}")
        choose(page, button("画像を開く"), "synthetic.png", "image/png", original)
        picture = page.get_by_alt_text("synthetic.png")
        expect(picture).to_be_visible()
        choose(page, button("編集内容を読み込む"), "fixture.json", "application/json", fixture)
        expect(page.get_by_text("セッションを読み込みました。", exact=True)).to_be_visible()
        for label in ("1 px 膨張", "1 px 収縮", "穴を埋める"):
            expect(button(label)).to_be_enabled()
        setting(page, "EN")

        pane = page.get_by_role("region", name="Field A", exact=True)
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        morph = inspector.get_by_role("group", name="Mask tools", exact=True)
        fill = button("Fill holes", morph)
        dilate = button("Dilate 1 px", morph)
        erode = button("Erode 1 px", morph)
        undo = button("Undo")
        redo = button("Redo")
        save = button("Save edits", pane)
        selected = button("Mask 1", inspector)
        measurement = inspector.locator(".selection-measurement")
        shape = inspector.locator(".particle-shape dd").first
        d90 = inspector.locator(".particle-quantiles dd").last

        def clean():
            return page.evaluate("dispatchEvent(new Event('beforeunload', { cancelable: true }))")

        def verify(cells, diameter):
            expect(selected).to_have_attribute("aria-pressed", "true")
            expect(measurement.get_by_text(f"{len(cells)} pixels", exact=True)).to_be_visible()
            expect(measurement.get_by_text(f"{4 * len(cells)} nm²", exact=True)).to_be_visible()
            expect(shape).to_have_text(f"{diameter} nm")
            expect(d90).to_have_text(f"{diameter} nm")
            saved = download(page, save)
            data = json.loads(saved)
            assert data["version"] == 2 and data["image"] == identity
            assert (data["nextId"], data["calibration"], data["selected"]) == (4, 2, 1)
            assert data["polygons"] == [mask(1, cells), *annotations]
            return saved

        expect(undo).to_be_disabled()
        assert clean()
        with page.expect_file_chooser() as loading:
            button("Load edits", pane).click()
        expect(fill).to_be_disabled()
        loading.value.set_files({"name": "fixture.json", "mimeType": "application/json", "buffer": fixture})
        expect(fill).to_be_enabled()

        button("Polygon 3", inspector).click()
        expect(fill).to_be_hidden()
        selected.click()
        button("Show Mask 1", inspector).click()
        expect(fill).to_be_hidden()
        button("Show Mask 1", inspector).click()

        button("New polygon").click()
        expect(fill).to_be_disabled()
        button("Cancel").click()
        expect(fill).to_be_enabled()

        button("Mask suggestions").click()
        button("Box", inspector).click()
        pane.locator(".viewport").press("Space")
        expect(fill).to_be_disabled()
        button("Cancel suggestions", inspector).click()
        expect(fill).to_be_enabled()
        button("Mask suggestions").click()

        button("Particle statistics", inspector).click()
        button("Zoom in").click()
        button("Remove pixels").click()
        box = picture.bounding_box()
        assert box
        page.mouse.move(box["x"] + 32.5 * box["width"] / WIDTH, box["y"] + 32.5 * box["height"] / HEIGHT)
        page.mouse.down()
        expect(fill).to_be_disabled()
        page.mouse.up()
        button("Exit brush").click()
        verify(brushed, "17.7697")

        fill.press("Enter")
        verify(filled, "18.0541")
        undo.click()
        verify(brushed, "17.7697")
        redo.click()
        verify(filled, "18.0541")

        dilate.press("Space")
        verify(expanded, "22.5676")
        undo.click()
        verify(filled, "18.0541")
        fill.press("Enter")
        expect(redo).to_be_enabled()
        redo.click()
        verify(expanded, "22.5676")

        erode.click()
        final = verify(filled, "18.0541")
        undo.click()
        verify(expanded, "22.5676")
        redo.click()
        assert verify(filled, "18.0541") == final

        page.on("dialog", lambda dialog: dialog.accept())
        page.reload()
        choose(page, button("Open image"), "synthetic.png", "image/png", original)
        expect(picture).to_have_js_property("naturalWidth", WIDTH)
        expect(picture).to_have_js_property("naturalHeight", HEIGHT)
        choose(page, button("Load edits", pane), "saved.json", "application/json", final)
        expect(pane.get_by_text("Session loaded.", exact=True)).to_be_visible()
        page.set_viewport_size({"width": 320, "height": 800})
        assert page.evaluate("document.documentElement.scrollWidth") == 320
        assert morph.evaluate("node => node.scrollWidth === node.clientWidth")
        expect(undo).to_be_disabled()
        assert clean()
        fill.press("Space")
        expect(undo).to_be_disabled()
        assert clean()

        export_controls(inspector)
        exported = download(page, button("Download mask PNG for Mask 1", inspector))
        page.keyboard.press("Escape")
        width, height, pixels = page.evaluate("""async data => {
            const image = new Image();
            image.src = 'data:image/png;base64,' + data;
            await image.decode();
            const canvas = document.createElement('canvas');
            canvas.width = image.naturalWidth;
            canvas.height = image.naturalHeight;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(image, 0, 0);
            return [canvas.width, canvas.height, Array.from(ctx.getImageData(0, 0, canvas.width, canvas.height).data)];
        }""", base64.b64encode(exported).decode("ascii"))
        assert (width, height) == (WIDTH, HEIGHT)
        expected = []
        for y in range(HEIGHT):
            for x in range(WIDTH):
                shade = 255 if (x, y) in filled else 0
                expected.extend([shade, shade, shade, 255])
        assert pixels == expected
        assert download(page, save) == final
        export_controls(inspector)
        assert download(page, button("Included objects CSV", inspector)) == (
            b"schema_version,polygon_id,pixel_count,pixel_area_unit,calibrated_area,calibrated_area_unit,scale_nm_per_px\r\n"
            b"1,1,64,px^2,256,nm^2,2\r\n1,3,16,px^2,64,nm^2,2\r\n"
        )
        page.keyboard.press("Escape")
        object_action(inspector.get_by_role("group", name="Mask 1", exact=True), "Exclude")
        erode.press("Enter")
        expect(selected).to_have_attribute("aria-pressed", "true")
        after_excluded = json.loads(download(page, save))
        assert after_excluded["polygons"] == [mask(1, square(29, 29, 35, 35), excluded=True), *annotations]
        assert not errors, errors
        browser.close()
    print("PASS synthetic mask morphology")


if __name__ == "__main__":
    run()
