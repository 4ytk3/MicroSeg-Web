"""Check particle statistics in the built viewer with synthetic, intercepted inputs."""

import base64
import hashlib
import json
import mimetypes
import os
import re
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from smoke import DIST, ORIGIN, TOKEN, export_controls, object_action, png, setting


WIDTH, HEIGHT = 64, 48


def polygon(number, x, y, side, excluded=False):
    return {"id": number, "excluded": excluded, "points": [
        {"x": a, "y": b} for a, b in [(x, y), (x + side, y), (x + side, y + side), (x, y + side)]
    ]}


def mask(number, cells):
    packed = bytearray(WIDTH * HEIGHT // 8)
    for x, y in cells:
        index = y * WIDTH + x
        packed[index // 8] |= 128 >> (index % 8)
    return {"id": number, "excluded": False, "mask": {
        "width": WIDTH, "height": HEIGHT, "data": base64.b64encode(packed).decode("ascii")
    }}


def session(image, annotations, selected, calibration):
    return json.dumps({
        "format": "microseg.session", "version": 2,
        "image": {"width": WIDTH, "height": HEIGHT, "sha256": hashlib.sha256(image).hexdigest()},
        "metric": {"definition": "pixel-center-including-boundary", "version": 1,
                   "coordinateUnit": "px", "pixelAreaUnit": "px²",
                   "calibrationUnit": "nm/px", "calibratedAreaUnit": "nm²"},
        "nextId": max(annotation["id"] for annotation in annotations) + 1,
        "calibration": calibration, "selected": selected, "polygons": annotations,
    }).encode()


def run():
    image = png(WIDTH, HEIGHT, b"\x25\x35\x45")
    second_image = png(WIDTH, HEIGHT, b"\x26\x36\x46")
    small = mask(1, [(x, y) for y in range(4, 8) for x in range(4, 8)])
    mixed = session(image, [small, polygon(2, 14, 4, 4), polygon(3, 28, 4, 12),
                            polygon(4, 14, 24, 20, excluded=True), mask(5, [])], 3, 2)
    narrow_cells = [(x, y) for y in range(20) for x in range(40)]
    narrow = session(image, [mask(1, narrow_cells), mask(2, [*narrow_cells, (40, 0)])], 2, 1e-20)
    tiny_share = session(second_image, [polygon(1, 60, 0, 1), polygon(2, 0, 0, 48)], None, None)

    def fulfill(route):
        request = route.request
        url = urlsplit(request.url)
        assert f"{url.scheme}://{url.netloc}" == ORIGIN
        if url.path == "/api/images/preview":
            body = request.post_data_buffer
            assert request.method == "POST" and body in (image, second_image)
            assert request.headers["authorization"] == f"Bearer {TOKEN}"
            route.fulfill(body=body, content_type="image/png", headers={"X-Image-Bit-Depth": "8"})
            return
        path = DIST / (url.path.lstrip("/") or "index.html")
        if path.is_file():
            route.fulfill(path=str(path), content_type=mimetypes.guess_type(path)[0])
        else:
            route.fulfill(status=404)

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"))
        context = browser.new_context(viewport={"width": 1280, "height": 800}, service_workers="block")
        context.route("**/*", fulfill)
        page = context.new_page()
        page.set_default_timeout(5000)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("dialog", lambda dialog: dialog.accept())

        def choose(button, filename, mime_type, data):
            with page.expect_file_chooser() as chooser:
                button.click()
            chooser.value.set_files({"name": filename, "mimeType": mime_type, "buffer": data})

        def download(button):
            with page.expect_download() as event:
                button.click()
            result = event.value
            assert result.failure() is None
            return result.path().read_bytes()

        page.goto(f"{ORIGIN}/#token={TOKEN}")
        choose(page.get_by_role("button", name="画像を開く", exact=True), "synthetic.png", "image/png", image)
        expect(page.get_by_alt_text("synthetic.png")).to_be_visible()

        # The disclosure is closed by default, and works in both languages.
        ja_toggle = page.get_by_role("button", name="粒子統計", exact=True)
        expect(ja_toggle).to_have_attribute("aria-expanded", "false")
        ja_toggle.press("Enter")
        expect(page.get_by_text("表示中の集計対象粒子がありません。", exact=True)).to_be_visible()
        ja_toggle.press("Space")
        setting(page, "EN")
        pane = page.get_by_role("region", name="Field A", exact=True)
        inspection = page.get_by_role("complementary", name="Inspector", exact=True)
        toggle = inspection.get_by_role("button", name="Particle statistics", exact=True)
        panel = inspection.get_by_role("region", name="Particle statistics", exact=True)
        histogram = panel.get_by_role("group", name="Histogram", exact=True)
        cumulative = panel.get_by_role("img", name="Cumulative distribution", exact=True)
        rows = inspection.locator(".polygon-list li")
        highlighted_rows = rows.and_(inspection.locator('[data-statistics-highlight="true"]'))
        outlines = pane.locator('.polygon-overlay [data-statistics-highlight="true"]')
        canvas = pane.locator(".mask-overlay")
        save = pane.get_by_role("button", name="Save edits", exact=True)
        load = pane.get_by_role("button", name="Load edits", exact=True)

        def load_fixture(data):
            choose(load, "synthetic.session.json", "application/json", data)
            expect(pane.get_by_text("Session loaded.", exact=True)).to_be_visible()

        def select(name):
            return inspection.get_by_role("button", name=name, exact=True)

        def bin_with(count):
            return histogram.get_by_role("button", name=re.compile(rf" · {count} particles? · "))

        def mask_pixel(x=4, y=4):
            return canvas.evaluate("(node, [x, y]) => [...node.getContext('2d').getImageData(x, y, 1, 1).data]", [x, y])

        def export(name):
            return download(export_controls(inspection).get_by_role("button", name=name, exact=True))

        load_fixture(mixed)
        expect(toggle).to_have_attribute("aria-expanded", "false")
        before_json = download(save)
        before_csv = export("Included objects CSV")
        before_png = export("Download mask PNG for Polygon 3")
        page.keyboard.press("Escape")
        assert page.evaluate("dispatchEvent(new Event('beforeunload', { cancelable: true }))")

        toggle.press("Enter")
        expect(cumulative).to_be_visible()
        expect(cumulative.locator("path")).to_have_attribute("d", re.compile(r"^M0 100H0V[0-9.]+H1000V0H1000$"))
        expect(panel.locator(".particle-quantiles dd")).to_have_text(["9.02703 nm", "9.02703 nm", "27.0811 nm"])
        expect(panel.get_by_text("% of particles", exact=True)).to_be_visible()
        expect(bin_with(2)).to_have_count(1)
        expect(bin_with(1)).to_have_count(1)
        select("Mask 1").click()
        expect(panel.locator(".particle-shape dd")).to_have_text(
            ["9.02703 nm", "11.3137 nm", "8 nm", "0.785398", "1.41421"]
        )
        select("Polygon 3").click()
        before_pixel = mask_pixel()
        bin_with(2).press("Space")
        expect(bin_with(2)).to_have_attribute("aria-pressed", "true")
        expect(highlighted_rows.locator(".object-select > span:first-child")).to_have_text(["Mask 1", "Polygon 2"])
        expect(outlines).to_have_count(1)
        expect(outlines.locator("[data-outline]")).to_have_attribute("data-outline", "2")
        assert mask_pixel() != before_pixel
        expect(select("Polygon 3")).to_have_attribute("aria-pressed", "true")
        assert page.evaluate("dispatchEvent(new Event('beforeunload', { cancelable: true }))")
        assert download(save) == before_json
        assert export("Included objects CSV") == before_csv
        assert export("Download mask PNG for Polygon 3") == before_png
        page.keyboard.press("Escape")

        clear = panel.get_by_role("button", name="Clear highlight", exact=True)
        clear.press("Enter")
        expect(bin_with(2)).to_have_attribute("aria-pressed", "false")
        expect(highlighted_rows).to_have_count(0)
        expect(outlines).to_have_count(0)
        assert mask_pixel() == before_pixel

        bin_with(2).click()
        panel.get_by_role("button", name="By area", exact=True).press("Enter")
        expect(highlighted_rows).to_have_count(0)
        expect(panel.locator(".particle-quantiles dd")).to_have_text(["9.02703 nm", "27.0811 nm", "27.0811 nm"])
        expect(panel.get_by_text("% of area", exact=True)).to_be_visible()

        bin_with(2).click()
        inspection.get_by_role("button", name="Show Mask 1", exact=True).click()
        expect(highlighted_rows).to_have_count(0)
        assert mask_pixel()[3] == 0
        expect(bin_with(2)).to_have_count(0)
        inspection.get_by_role("button", name="Show Mask 1", exact=True).click()
        bin_with(2).click()
        object_action(inspection.get_by_role("group", name="Polygon 2", exact=True), "Exclude")
        expect(highlighted_rows).to_have_count(0)
        expect(bin_with(2)).to_have_count(0)
        reinclude = inspection.get_by_role("group", name="Polygon 2", exact=True)
        object_action(reinclude, "Reinclude")

        # Both remaining diameters match after the larger particle is hidden.
        inspection.get_by_role("button", name="Show Polygon 3", exact=True).click()
        expect(histogram.get_by_role("button")).to_have_count(1)
        expect(panel.locator(".particle-quantiles dd")).to_have_text(["9.02703 nm"] * 3)
        expect(cumulative).to_be_visible()
        bin_with(2).click()
        page.get_by_role("button", name="Show overlay", exact=True).click()
        expect(highlighted_rows).to_have_count(0)
        expect(outlines).to_have_count(0)
        page.get_by_role("button", name="Show overlay", exact=True).click()

        calibration = inspection.get_by_role("textbox", name="Calibration (nm/px)")
        bin_with(2).click()
        calibration.fill("0")
        expect(calibration).to_have_attribute("aria-invalid", "true")
        expect(highlighted_rows).to_have_count(0)
        expect(panel.locator(".particle-quantiles dd")).to_have_text(["4.51352 px"] * 3)
        expect(panel.locator(".particle-shape dd").first).to_contain_text("px")
        calibration.fill("2")

        select("Mask 5").click()
        shape = panel.locator(".particle-shape dd")
        expect(shape).to_have_text(["0 nm", "—", "—", "—", "—"])
        bin_with(2).click()
        page.get_by_role("button", name="Add pixels", exact=True).click()
        picture = page.get_by_alt_text("synthetic.png")
        box = picture.bounding_box()
        assert box
        y = box["y"] + 13.5 * box["height"] / HEIGHT
        page.mouse.move(box["x"] + 47.5 * box["width"] / WIDTH, y)
        page.mouse.down()
        page.mouse.move(box["x"] + 49.5 * box["width"] / WIDTH, y, steps=3)
        expect(highlighted_rows).to_have_count(0)
        expect(shape.first).to_have_text("0 nm")
        page.mouse.up()
        expect(shape).to_have_text(["3.90882 nm", "6.32456 nm", "2 nm", "0.589049", "3.16228"])
        page.get_by_role("button", name="Exit brush", exact=True).click()
        page.get_by_role("button", name="Undo", exact=True).click()
        expect(shape.first).to_have_text("0 nm")
        expect(highlighted_rows).to_have_count(0)

        # Dense, tiny calibrated diameters retain distinct labeled edges and fit a narrow panel.
        bin_with(2).click()
        load_fixture(narrow)
        expect(toggle).to_have_attribute("aria-expanded", "false")
        expect(highlighted_rows).to_have_count(0)
        narrow_inspector = inspection.get_by_role("separator", name="Inspector width", exact=True)
        narrow_inspector.press("Home")
        toggle.click()
        bins = histogram.get_by_role("button")
        expect(bins).to_have_count(2)
        labels = [bin_button.get_attribute("aria-label").split(" · ")[0] for bin_button in bins.all()]
        edges = [edge for label in labels for edge in re.findall(r"[0-9.]+E-\d+", label)]
        assert len(edges) == len(set(edges)) == 4, labels
        expect(cumulative).to_be_visible()
        selected_mask = select("Mask 2")
        for width in (1280, 320):
            page.set_viewport_size({"width": width, "height": 800})
            assert page.evaluate("document.documentElement.scrollWidth") == width
            assert panel.evaluate("node => node.scrollWidth === node.clientWidth")
            expect(selected_mask).to_have_attribute("aria-pressed", "true")
            overlap_before = mask_pixel(4, 4)
            selected_only_before = mask_pixel(40, 0)
            assert overlap_before == selected_only_before and overlap_before[3] > 0, width
            bins.first.press("Enter")
            expect(highlighted_rows).to_have_count(1)
            expect(highlighted_rows.locator(".object-select > span:first-child")).to_have_text("Mask 1")
            assert mask_pixel(4, 4) != overlap_before, width
            assert mask_pixel(40, 0) == selected_only_before, width
            expect(selected_mask).to_have_attribute("aria-pressed", "true")
            clear.press("Enter")
            expect(highlighted_rows).to_have_count(0)
            assert mask_pixel(4, 4) == overlap_before, width
            assert mask_pixel(40, 0) == selected_only_before, width
            expect(selected_mask).to_have_attribute("aria-pressed", "true")

        page.set_viewport_size({"width": 1280, "height": 800})
        bins.first.click()
        replace = pane.get_by_role("button", name="Open another image", exact=True)
        choose(replace, "other-synthetic.png", "image/png", second_image)
        expect(page.get_by_alt_text("other-synthetic.png")).to_be_visible()
        expect(toggle).to_have_attribute("aria-expanded", "false")
        expect(highlighted_rows).to_have_count(0)
        toggle.click()
        expect(panel.get_by_text("No visible particles are included.", exact=True)).to_be_visible()

        load_fixture(tiny_share)
        toggle.press("Enter")
        panel.get_by_role("button", name="By area", exact=True).press("Enter")
        expect(bins).to_have_count(2)
        expect(bins.first).to_have_attribute("aria-label", re.compile(r" · 1 particle · 0\.043%$"))
        assert not errors, errors
        browser.close()
    print("PASS synthetic particle statistics")


if __name__ == "__main__":
    run()
