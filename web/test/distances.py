"""Exercise on-demand centroid distances in the built viewer with synthetic local inputs."""

import hashlib
import json
import mimetypes
import os
from contextlib import contextmanager
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from morphology import HEIGHT, WIDTH, choose, download, mask
from smoke import DIST, ORIGIN, TOKEN, export_controls, object_action, png, setting


@contextmanager
def distance_viewer():
    image = png(WIDTH, HEIGHT, b"\x25\x35\x45")
    replacement = png(WIDTH, HEIGHT, b"\x26\x36\x46")
    polygon = {"id": 2, "excluded": False, "points": [
        {"x": x, "y": y} for x, y in ((13, 14), (14, 14), (14, 15), (13, 15))
    ]}

    def session(source, x, selected=1):
        return json.dumps({
            "format": "microseg.session", "version": 2,
            "image": {"width": WIDTH, "height": HEIGHT, "sha256": hashlib.sha256(source).hexdigest()},
            "metric": {"definition": "pixel-center-including-boundary", "version": 1,
                       "coordinateUnit": "px", "pixelAreaUnit": "px²",
                       "calibrationUnit": "nm/px", "calibratedAreaUnit": "nm²"},
            "nextId": 6, "selected": selected, "calibration": 2,
            "polygons": [mask(1, [(10, 10)]), polygon, mask(3, [(x, 10)]),
                         mask(4, [(10, 10)], excluded=True), mask(5, [])],
        }).encode()

    def fulfill(route):
        request = route.request
        url = urlsplit(request.url)
        assert f"{url.scheme}://{url.netloc}" == ORIGIN and not url.query
        if url.path == "/api/images/preview":
            body = request.post_data_buffer
            assert request.method == "POST" and body in (image, replacement)
            assert request.headers["authorization"] == f"Bearer {TOKEN}"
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
        page.goto(f"{ORIGIN}/#token={TOKEN}")
        choose(page, page.get_by_role("button", name="画像を開く", exact=True), "synthetic.png", "image/png", image)
        expect(page.get_by_alt_text("synthetic.png", exact=True)).to_be_visible()
        yield page, image, replacement, session
        assert not errors, errors
        browser.close()


def run():
    with distance_viewer() as (page, image, replacement, session):

        def button(name, scope=page):
            return scope.get_by_role("button", name=name, exact=True)

        def load(label, data):
            choose(page, button(label), "distances.json", "application/json", data)

        picture = page.get_by_alt_text("synthetic.png", exact=True)
        load("編集内容を読み込む", session(image, 12))
        expect(page.get_by_text("セッションを読み込みました。", exact=True)).to_be_visible()
        button("粒子統計").press("Enter")
        ja = page.get_by_role("region", name="重心間距離", exact=True)
        expect(ja.get_by_role("status")).to_be_empty()
        ja.get_by_role("combobox", name="比較する粒子", exact=True).press("ArrowDown")
        button("距離を計算", ja).press("Space")
        expect(ja.get_by_role("status")).to_contain_text("ポリゴン 2 · 10 nm")
        expect(ja.get_by_role("status")).to_contain_text("最近傍 · マスク 3 · 4 nm")
        button("粒子統計").press("Space")

        setting(page, "EN")
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        toggle = button("Particle statistics", inspector)
        panel = inspector.get_by_role("region", name="Particle statistics", exact=True)
        distances = panel.get_by_role("region", name="Centroid distances", exact=True)
        target = distances.get_by_role("combobox", name="Comparison particle", exact=True)
        calculate = button("Measure distances", distances)
        result = distances.get_by_role("status")

        def exports():
            saved = download(page, button("Save edits"))
            csv = download(page, button("Included objects CSV", export_controls(inspector)))
            png_data = download(page, button("Download mask PNG for Mask 1", export_controls(inspector)))
            page.keyboard.press("Escape")
            return saved, csv, png_data

        before = exports()
        toggle.press("Enter")
        expect(target.locator("option")).to_have_text(["Nearest only", "Polygon 2", "Mask 3"])
        expect(result).to_be_empty()
        target.press("ArrowDown")
        expect(target).to_have_value("2")
        expect(result).to_be_empty()
        calculate.press("Enter")
        expect(result).to_contain_text("Polygon 2 · 10 nm")
        expect(result).to_contain_text("Nearest neighbor · Mask 3 · 4 nm")
        button("Zoom in").click()
        button("By area", panel).press("Enter")
        expect(result).to_contain_text("Nearest neighbor · Mask 3 · 4 nm")
        expect(button("Undo")).to_be_disabled()
        expect(button("Mask 1", inspector)).to_have_attribute("aria-pressed", "true")
        assert page.evaluate("dispatchEvent(new Event('beforeunload', { cancelable: true }))")
        assert exports() == before
        inspector.get_by_role("separator", name="Inspector width").press("Home")
        page.set_viewport_size({"width": 320, "height": 800})
        assert page.evaluate("document.documentElement.scrollWidth") == 320
        assert panel.evaluate("node => node.scrollWidth === node.clientWidth")
        target.select_option("")
        expect(result).to_be_empty()
        calculate.press("Space")
        expect(result).to_have_text("Nearest neighbor · Mask 3 · 4 nm")
        page.set_viewport_size({"width": 1280, "height": 800})

        calibration = inspector.get_by_role("textbox", name="Calibration (nm/px)")
        calibration.fill("0")
        expect(result).to_be_empty()
        calculate.click()
        expect(result).to_have_text("Nearest neighbor · Mask 3 · 2 px")
        calibration.fill("2")
        button("Show Mask 3", inspector).click()
        expect(target.locator("option")).to_have_text(["Nearest only", "Polygon 2"])
        calculate.click()
        expect(result).to_have_text("Nearest neighbor · Polygon 2 · 10 nm")
        object_action(inspector.get_by_role("group", name="Polygon 2", exact=True), "Exclude")
        expect(calculate).to_be_hidden()
        expect(distances).not_to_contain_text("10 nm")
        button("Undo").click()
        expect(result).to_be_empty()
        button("Show Mask 3", inspector).click()
        calculate.click()
        button("Polygon 2", inspector).click()
        expect(result).to_be_empty()
        expect(target.locator("option")).to_have_text(["Nearest only", "Mask 1", "Mask 3"])
        calculate.press("Enter")
        expect(result).to_have_text("Nearest neighbor · Mask 3 · 8.24621 nm")
        button("Show Polygon 2", inspector).click()
        expect(calculate).to_be_hidden()
        button("Show Polygon 2", inspector).click()
        expect(result).to_be_empty()
        for name in ("Mask 4", "Mask 5"):
            button(name, inspector).click()
            expect(calculate).to_be_hidden()

        # A preview leaves the committed value intact. Release moves the centroid onto Mask 3.
        button("Mask 1", inspector).click()
        calculate.press("Enter")
        expect(result).to_have_text("Nearest neighbor · Mask 3 · 4 nm")
        button("Add pixels").click()
        box = picture.bounding_box()
        assert box
        page.mouse.move(box["x"] + 14.5 * box["width"] / WIDTH, box["y"] + 10.5 * box["height"] / HEIGHT)
        page.mouse.down()
        expect(result).to_have_text("Nearest neighbor · Mask 3 · 4 nm")
        page.mouse.up()
        expect(result).to_be_empty()
        button("Exit brush").click()
        calculate.click()
        expect(result).to_have_text("Nearest neighbor · Mask 3 · 0 nm")
        button("Undo").click()
        expect(result).to_be_empty()
        calculate.click()
        expect(result).to_have_text("Nearest neighbor · Mask 3 · 4 nm")
        button("Redo").click()
        expect(result).to_be_empty()
        calculate.click()
        expect(result).to_have_text("Nearest neighbor · Mask 3 · 0 nm")

        # Reusing IDs after a session or image replacement must never revive old results.
        load("Load edits", session(image, 11))
        expect(toggle).to_have_attribute("aria-expanded", "false")
        toggle.click()
        expect(result).to_be_empty()
        calculate.click()
        expect(result).to_have_text("Nearest neighbor · Mask 3 · 2 nm")
        choose(page, button("Open another image"), "replacement.png", "image/png", replacement)
        expect(page.get_by_alt_text("replacement.png", exact=True)).to_be_visible()
        expect(toggle).to_have_attribute("aria-expanded", "false")
        load("Load edits", session(replacement, 14))
        expect(page.get_by_text("Session loaded.", exact=True)).to_be_visible()
        toggle.click()
        expect(result).to_be_empty()
        calculate.click()
        expect(result).to_have_text("Nearest neighbor · Mask 3 · 8 nm")
    print("PASS synthetic particle distances")


if __name__ == "__main__":
    run()
