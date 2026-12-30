"""Check finite box counting in the built viewer with intercepted synthetic inputs."""

import json

from playwright.sync_api import expect

from distances import distance_viewer
from morphology import HEIGHT, WIDTH, choose, download, mask, square
from smoke import export_controls, object_action, setting


def run():
    with distance_viewer() as (page, image, replacement, session):
        def button(name, scope=page):
            return scope.get_by_role("button", name=name, exact=True)

        def load(label, data):
            choose(page, button(label), "fractal.json", "application/json", json.dumps(data).encode())

        # A tall polygon overlaps one column and completes the 32 px square.
        data = json.loads(session(image, 10))
        items = data["polygons"]
        items[0] = mask(1, square(0, 0, 31, 32))
        items[1]["points"] = [{"x": x, "y": y} for x, y in ((30, 0), (32, 0), (32, 32), (30, 32))]
        items[3] = mask(4, [(48, 10)], excluded=True)
        load("編集内容を読み込む", data)
        expect(page.get_by_text("セッションを読み込みました。", exact=True)).to_be_visible()
        page.set_viewport_size({"width": 320, "height": 800})
        button("粒子統計").press("Enter")
        ja = page.get_by_role("region", name="箱数え次元", exact=True)
        expect(ja.get_by_role("status")).to_be_empty()
        button("占有率を計算").focus()
        page.keyboard.press("Tab")
        expect(button("D を計算", ja)).to_be_focused()
        page.keyboard.press("Space")
        expect(ja).to_contain_text("D = 2 · R² = 1")
        expect(ja).to_contain_text("占有箱数")
        assert ja.evaluate("node => node.scrollWidth === node.clientWidth")
        button("粒子統計").press("Enter")
        page.set_viewport_size({"width": 1280, "height": 800})

        setting(page, "EN")
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        toggle = button("Particle statistics", inspector)
        panel = inspector.get_by_role("region", name="Particle statistics", exact=True)
        region = panel.get_by_role("region", name="Box-counting dimension", exact=True)
        calculate = button("Calculate D", region)
        result = region.get_by_role("status")

        def check(counts, text=None):
            expect(result).to_be_empty()
            calculate.press("Enter")
            if text:
                expect(result).to_contain_text(text)
            if counts:
                expect(result.locator("dd")).to_have_text(counts)
            else:
                expect(result.locator("dd")).to_have_count(0)

        def exports():
            saved = download(page, button("Save edits"))
            csv = download(page, button("Included objects CSV", export_controls(inspector)))
            png = download(page, button("Download mask PNG for Mask 1", export_controls(inspector)))
            page.keyboard.press("Escape")
            return saved, csv, png

        original = ["1,024", "256", "64", "16", "4", "1"]
        before = exports()
        toggle.press("Enter")
        check(original, "D = 2 · R² = 1")
        expect(result.locator("dt")).to_have_text(["1 px", "2 px", "4 px", "8 px", "16 px", "32 px"])
        expect(button("Undo")).to_be_disabled()
        assert page.evaluate("dispatchEvent(new Event('beforeunload', { cancelable: true }))")
        assert exports() == before

        button("Zoom in").click()
        button("By area", panel).press("Enter")
        calibration = inspector.get_by_role("textbox", name="Calibration (nm/px)")
        calibration.fill("0")
        expect(result).to_contain_text("D = 2 · R² = 1")
        calibration.fill("2")
        inspector.get_by_role("separator", name="Inspector width").press("Home")
        page.set_viewport_size({"width": 320, "height": 800})
        calculate.press("Space")
        expect(result.locator("dd")).to_have_text(original)
        assert panel.evaluate("node => node.scrollWidth === node.clientWidth")
        assert page.evaluate("document.documentElement.scrollWidth") == 320
        page.set_viewport_size({"width": 1280, "height": 800})
        toggle.press("Enter")
        toggle.press("Enter")
        check(original)

        button("Show Polygon 2", inspector).click()
        check(["992", *original[1:]])
        object_action(inspector.get_by_role("group", name="Mask 1", exact=True), "Exclude")
        check(["1"] * 6, "Box counts are constant")
        expect(result).not_to_contain_text("R²")
        button("Show Mask 3", inspector).click()
        check([], "No occupied pixels")
        button("Show Mask 3", inspector).click()
        button("Undo").click()
        button("Show Polygon 2", inspector).click()
        check(original)

        # A committed pixel outside the square adds one box at every scale.
        button("Add pixels").click()
        box = page.get_by_alt_text("synthetic.png", exact=True).bounding_box()
        assert box
        page.mouse.move(box["x"] + 32.5 * box["width"] / WIDTH, box["y"] + 10.5 * box["height"] / HEIGHT)
        page.mouse.down()
        expect(calculate).to_be_disabled()
        expect(result.locator("dd")).to_have_text(original)
        page.mouse.up()
        button("Exit brush").click()
        edited = ["1,025", "257", "65", "17", "5", "2"]
        check(edited)
        button("Undo").click()
        check(original)
        button("Redo").click()
        check(edited)

        data["selected"] = None
        data["polygons"] = [mask(1, [(x, y) for x, y in square(0, 0, 32, 32) if not (x & y)])]
        load("Load edits", data)
        expect(toggle).to_have_attribute("aria-expanded", "false")
        toggle.click()
        check(["243", "81", "27", "9", "3", "1"], "D = 1.58496 · R² = 1")
        choose(page, button("Open another image"), "replacement.png", "image/png", replacement)
        expect(page.get_by_alt_text("replacement.png", exact=True)).to_be_visible()
        expect(toggle).to_have_attribute("aria-expanded", "false")
        toggle.click()
        check([], "No occupied pixels")
    print("PASS synthetic particle fractal")


if __name__ == "__main__":
    run()
