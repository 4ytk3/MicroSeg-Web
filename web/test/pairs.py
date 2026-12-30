"""Check explicit mask pair previews and edits in the built viewer."""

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
    first = square(12, 12, 20, 16)
    second = square(16, 12, 24, 16)
    touching = square(8, 12, 12, 16)
    polygon = {"id": 4, "excluded": False, "points": [
        {"x": x, "y": y} for x, y in ((36, 20), (42, 20), (42, 26), (36, 26))
    ]}
    remaining = [
        mask(6, square(16, 12, 22, 16), excluded=True),
        mask(7, touching),
        mask(8, square(36, 10, 38, 12)),
        mask(9, square(10, 10, 22, 18)),
    ]
    initial = [mask(2, second), polygon, mask(3, first), *remaining]
    document = {
        "format": "microseg.session", "version": 2,
        "image": {"width": WIDTH, "height": HEIGHT, "sha256": hashlib.sha256(original).hexdigest()},
        "metric": {"definition": "pixel-center-including-boundary", "version": 1,
                   "coordinateUnit": "px", "pixelAreaUnit": "px²",
                   "calibrationUnit": "nm/px", "calibratedAreaUnit": "nm²"},
        "nextId": 10, "calibration": 2, "selected": 3, "polygons": initial,
    }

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
        choose(page, button("画像を開く"), "pairs.png", "image/png", original)
        picture = page.get_by_alt_text("pairs.png", exact=True)
        expect(picture).to_be_visible()
        choose(page, button("編集内容を読み込む"), "fixture.json", "application/json", json.dumps(document).encode())
        expect(page.get_by_text("セッションを読み込みました。", exact=True)).to_be_visible()
        ja = page.get_by_role("group", name="マスクの比較", exact=True)
        ja_preview = button("重なりをプレビュー", ja)
        expect(ja_preview).to_be_disabled()
        ja.get_by_role("combobox", name="マスク 3 の比較相手", exact=True).select_option("2")
        ja_preview.press("Enter")
        expect(ja.get_by_text("重なり 16 画素", exact=True)).to_be_visible()
        expect(button("結合（マスク 3 を保持、マスク 2 を削除）", ja)).to_be_enabled()
        ja_preview.press("Space")

        setting(page, "EN")
        pane = page.get_by_role("region", name="Field A", exact=True)
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        pair = inspector.get_by_role("group", name="Mask comparison", exact=True)
        chooser = pair.get_by_role("combobox", name="Compare Mask 3 with", exact=True)
        preview = button("Preview overlap", pair)
        subtract = button("Subtract overlap from Mask 3", pair)
        undo, redo = button("Undo"), button("Redo")
        save = button("Save edits", pane)
        overlay = pane.locator("canvas.mask-overlay")
        selected = button("Mask 3", inspector)
        area = inspector.locator(".selection-measurement")
        diameter = inspector.locator(".particle-shape dd").first
        d50 = inspector.locator(".particle-quantiles dd").nth(1)

        def clean():
            return page.evaluate("dispatchEvent(new Event('beforeunload', { cancelable: true }))")

        def saved(annotations):
            data = download(page, save)
            expect(save).to_be_enabled()
            assert json.loads(data) == {**document, "polygons": annotations}
            return data

        def merge(other):
            return button(f"Merge (keep Mask 3, remove Mask {other})", pair)

        def inspect(other, overlap, union, difference, shares_edge=False):
            chooser.select_option(str(other))
            expect(merge(other)).to_be_hidden()
            preview.press("Enter")
            label = f"Overlap {overlap} px" + (" · Share an edge" if shares_edge else "")
            expect(pair.get_by_text(label, exact=True)).to_be_visible()
            expect(pair.get_by_text(f"Merge result {union} px · Subtraction result {difference} px", exact=True)).to_be_visible()

        def raster():
            return overlay.evaluate("""node =>
                Array.from(node.getContext('2d').getImageData(0, 0, node.width, node.height).data)""")

        baseline = saved(initial)
        original_overlay = raster()
        button("Zoom in").click()
        inspect(2, 16, 48, 16)
        highlight = raster()
        changed = {(i % WIDTH, i // WIDTH) for i in range(WIDTH * HEIGHT)
                   if highlight[4 * i:4 * i + 4] != original_overlay[4 * i:4 * i + 4]}
        assert changed == first & second
        expect(undo).to_be_disabled()
        assert clean()
        preview.press("Space")
        expect(merge(2)).to_be_hidden()
        assert raster() == original_overlay
        inspect(2, 16, 48, 16)
        assert saved(initial) == baseline

        inspect(2, 16, 48, 16)
        button("Show Mask 2", inspector).click()
        expect(chooser).to_have_value("")
        expect(merge(2)).to_be_hidden()
        button("Show Mask 2", inspector).click()
        expect(preview).to_be_disabled()
        inspect(2, 16, 48, 16)
        button("Show overlay").click()
        expect(pair).to_be_hidden()
        button("Show overlay").click()
        expect(preview).to_be_disabled()

        inspect(2, 16, 48, 16)
        button("Polygon 4", inspector).click()
        expect(pair).to_be_hidden()
        selected.click()
        expect(preview).to_be_disabled()
        inspect(2, 16, 48, 16)
        button("New polygon").click()
        expect(preview).to_be_disabled()
        expect(merge(2)).to_be_hidden()
        button("Cancel").click()
        expect(preview).to_be_enabled()
        preview.press("Enter")
        button("Remove pixels", inspector).click()
        expect(preview).to_be_disabled()
        expect(subtract).to_be_hidden()
        button("Exit brush", inspector).click()
        expect(preview).to_be_enabled()
        expect(merge(2)).to_be_hidden()
        preview.press("Enter")
        button("Mask suggestions").click()
        button("Box", inspector).click()
        pane.locator(".viewport").press("Space")
        expect(preview).to_be_disabled()
        expect(merge(2)).to_be_hidden()
        button("Cancel suggestions", inspector).click()
        expect(preview).to_be_enabled()
        button("Mask suggestions").click()

        inspect(6, 16, 40, 16)
        expect(pair.get_by_text("Choose masks with the same inclusion status.", exact=True)).to_be_visible()
        expect(merge(6)).to_be_disabled()
        expect(subtract).to_be_disabled()
        inspect(8, 0, 36, 32)
        expect(merge(8)).to_be_disabled()
        expect(subtract).to_be_disabled()
        inspect(9, 32, 96, 0)
        expect(pair.get_by_text("Subtraction would empty Mask 3.", exact=True)).to_be_visible()
        expect(subtract).to_be_disabled()
        expect(undo).to_be_disabled()
        assert clean()
        assert saved(initial) == baseline

        inspect(7, 0, 48, 32, shares_edge=True)
        expect(subtract).to_be_disabled()
        merge(7).press("Enter")
        assert saved([*initial[:2], mask(3, first | touching), *remaining[:1], *remaining[2:]])
        undo.click()
        expect(undo).to_be_disabled()
        expect(redo).to_be_enabled()
        inspect(8, 0, 36, 32)
        expect(merge(8)).to_be_disabled()
        expect(redo).to_be_enabled()
        assert saved(initial) == baseline
        expect(redo).to_be_enabled()

        button("Particle statistics", inspector).click()
        expect(d50).to_have_text("12.7662 nm")
        page.set_viewport_size({"width": 320, "height": 800})
        expect(chooser).to_have_value("")
        chooser.press("ArrowDown")
        expect(chooser).to_have_value("2")
        page.keyboard.press("Tab")
        expect(preview).to_be_focused()
        page.keyboard.press("Space")
        expect(subtract).to_be_enabled()
        assert page.evaluate("document.documentElement.scrollWidth") == 320
        assert pair.evaluate("node => node.scrollWidth === node.clientWidth")
        subtract.press("Enter")
        expect(chooser).to_be_focused()
        expect(merge(2)).to_be_hidden()
        expect(redo).to_be_disabled()
        expect(area.get_by_text("64 nm²", exact=True)).to_be_visible()
        expect(diameter).to_have_text("9.02703 nm")
        expect(d50).to_have_text("9.02703 nm")
        trimmed = [*initial[:2], mask(3, first - second), *remaining]
        trimmed_session = saved(trimmed)
        undo.click()
        expect(d50).to_have_text("12.7662 nm")
        assert saved(initial) == baseline
        redo.click()
        expect(d50).to_have_text("9.02703 nm")
        assert saved(trimmed) == trimmed_session

        undo.click()
        inspect(2, 16, 48, 16)
        merge(2).press("Space")
        expect(button("Mask 2", inspector)).to_be_hidden()
        expect(selected).to_have_attribute("aria-pressed", "true")
        expect(area.get_by_text("192 nm²", exact=True)).to_be_visible()
        expect(diameter).to_have_text("15.6353 nm")
        expect(d50).to_have_text("13.5406 nm")
        combined = [polygon, mask(3, first | second), *remaining]
        merged_session = saved(combined)
        undo.click()
        expect(undo).to_be_disabled()
        expect(button("Mask 2", inspector)).to_be_visible()
        assert saved(initial) == baseline
        redo.click()
        assert saved(combined) == merged_session

        page.once("dialog", lambda dialog: dialog.accept())
        page.reload()
        choose(page, button("Open image"), "pairs.png", "image/png", original)
        expect(picture).to_be_visible()
        choose(page, button("Load edits", pane), "saved.json", "application/json", merged_session)
        expect(pane.get_by_text("Session loaded.", exact=True)).to_be_visible()
        expect(undo).to_be_disabled()
        expect(preview).to_be_disabled()
        assert clean()
        assert saved(combined) == merged_session

        exported = download(page, button("Download mask PNG for Mask 3", export_controls(inspector)))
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
        expected = []
        union = first | second
        for y in range(HEIGHT):
            for x in range(WIDTH):
                value = 255 if (x, y) in union else 0
                expected.extend([value, value, value, 255])
        assert rgba == expected
        csv = download(page, button("Included objects CSV", export_controls(inspector)))
        assert csv == (
            b"schema_version,polygon_id,pixel_count,pixel_area_unit,calibrated_area,calibrated_area_unit,scale_nm_per_px\r\n"
            b"1,4,36,px^2,144,nm^2,2\r\n1,3,48,px^2,192,nm^2,2\r\n"
            b"1,7,16,px^2,64,nm^2,2\r\n1,8,4,px^2,16,nm^2,2\r\n1,9,96,px^2,384,nm^2,2\r\n"
        )
        assert not errors, errors
        browser.close()
    print("PASS synthetic mask pairs")


if __name__ == "__main__":
    run()
