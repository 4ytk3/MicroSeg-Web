"""Check explicit image occupancy with synthetic sessions in the built viewer."""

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
            choose(page, button(label), "occupancy.json", "application/json", json.dumps(data).encode())

        # Eight ring pixels, two more from the tall polygon, one more from Mask 3.
        data = json.loads(session(image, 13))
        items = data["polygons"]
        items[0] = mask(1, square(10, 10, 13, 13) - {(11, 11)})
        items[1]["points"] = [{"x": x, "y": y} for x, y in ((12, 10), (13, 10), (13, 15), (12, 15))]
        items[2] = mask(3, [(10, 10), (13, 10)])
        items[3] = mask(4, [(20, 20)], excluded=True)
        load("編集内容を読み込む", data)
        expect(page.get_by_text("セッションを読み込みました。", exact=True)).to_be_visible()
        page.set_viewport_size({"width": 320, "height": 800})
        button("粒子統計").press("Enter")
        ja = page.get_by_role("region", name="画像全体の占有率", exact=True)
        expect(ja.get_by_role("status")).to_be_empty()
        button("占有率を計算", ja).press("Space")
        expect(ja.get_by_role("status")).to_contain_text("11 / 3,072 画素 · 0.36%")
        assert ja.evaluate("node => node.scrollWidth === node.clientWidth")
        button("粒子統計").press("Enter")
        page.set_viewport_size({"width": 1280, "height": 800})

        setting(page, "EN")
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        toggle = button("Particle statistics", inspector)
        panel = inspector.get_by_role("region", name="Particle statistics", exact=True)
        region = panel.get_by_role("region", name="Image occupancy", exact=True)
        calculate = button("Calculate occupancy", region)
        result = region.get_by_role("status")

        def check(expected):
            expect(result).to_be_empty()
            calculate.press("Enter")
            expect(result).to_contain_text(expected)

        def exports():
            saved = download(page, button("Save edits"))
            csv = download(page, button("Included objects CSV", export_controls(inspector)))
            png = download(page, button("Download mask PNG for Mask 1", export_controls(inspector)))
            page.keyboard.press("Escape")
            return saved, csv, png

        before = exports()
        toggle.press("Enter")
        original = "11 / 3,072 pixels · 0.36%"
        check(original)
        expect(button("Undo")).to_be_disabled()
        assert page.evaluate("dispatchEvent(new Event('beforeunload', { cancelable: true }))")
        assert exports() == before

        toggle.press("Enter")
        toggle.press("Enter")
        expect(result).to_be_empty()
        button("Zoom in").click()
        button("By area", panel).press("Enter")
        check(original)
        calibration = inspector.get_by_role("textbox", name="Calibration (nm/px)")
        calibration.fill("0")
        expect(result).to_contain_text(original)
        calibration.fill("2")
        inspector.get_by_role("separator", name="Inspector width").press("Home")
        page.set_viewport_size({"width": 320, "height": 800})
        calculate.press("Space")
        expect(result).to_contain_text(original)
        assert panel.evaluate("node => node.scrollWidth === node.clientWidth")
        assert page.evaluate("document.documentElement.scrollWidth") == 320
        page.set_viewport_size({"width": 1280, "height": 800})

        button("Show Polygon 2", inspector).click()
        check("9 / 3,072 pixels · 0.29%")
        object_action(inspector.get_by_role("group", name="Mask 3", exact=True), "Exclude")
        check("8 / 3,072 pixels · 0.26%")
        button("Show Mask 1", inspector).click()
        check("0 / 3,072 pixels · 0%")
        button("Show Mask 1", inspector).click()
        button("Undo").click()
        button("Show Polygon 2", inspector).click()
        check(original)

        # A brush preview does not fill the hole until release.
        button("Add pixels").click()
        box = page.get_by_alt_text("synthetic.png", exact=True).bounding_box()
        assert box
        page.mouse.move(box["x"] + 11.5 * box["width"] / WIDTH, box["y"] + 11.5 * box["height"] / HEIGHT)
        page.mouse.down()
        expect(calculate).to_be_disabled()
        expect(result).to_contain_text(original)
        page.mouse.up()
        button("Exit brush").click()
        filled = "12 / 3,072 pixels · 0.39%"
        check(filled)
        button("Undo").click()
        check(original)
        button("Redo").click()
        check(filled)

        # Same IDs and dimensions, but different geometry and no selection.
        data["selected"] = None
        items[1]["points"] = [{"x": x, "y": y} for x, y in ((0, 0), (WIDTH, 0), (WIDTH, HEIGHT), (0, HEIGHT))]
        load("Load edits", data)
        expect(toggle).to_have_attribute("aria-expanded", "false")
        toggle.click()
        check("3,072 / 3,072 pixels · 100%")
        choose(page, button("Open another image"), "replacement.png", "image/png", replacement)
        expect(page.get_by_alt_text("replacement.png", exact=True)).to_be_visible()
        expect(toggle).to_have_attribute("aria-expanded", "false")
        toggle.click()
        check("0 / 3,072 pixels · 0%")
    print("PASS synthetic particle occupancy")


if __name__ == "__main__":
    run()
