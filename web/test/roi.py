"""Exercise explicit ROI analysis in the built viewer using synthetic local inputs."""

import json

from playwright.sync_api import expect

from distances import distance_viewer
from morphology import HEIGHT, WIDTH, choose, download, mask, square
from smoke import export_controls, object_action, setting


def run():
    with distance_viewer() as (page, image, replacement, session):
        def button(name, scope=page):
            return scope.get_by_role("button", name=name, exact=True)

        def load(label):
            choose(page, button(label), "roi.json", "application/json", json.dumps(data).encode())

        data = json.loads(session(image, 13))
        items = data["polygons"]
        # Two excluded ROIs. Polygon 2 covers three ring pixels and shares one with Mask 3.
        ring = square(10, 10, 13, 13)
        items[0] = mask(1, ring - {(11, 11)}, excluded=True)
        items[1]["points"] = [{"x": x, "y": y} for x, y in ((12, 10), (13, 10), (13, 15), (12, 15))]
        items[2] = mask(3, [(10, 10), (12, 10), (11, 11), (13, 10)])
        items[3] = mask(4, ring, excluded=True)
        load("編集内容を読み込む")
        expect(page.get_by_text("セッションを読み込みました。", exact=True)).to_be_visible()
        page.set_viewport_size({"width": 320, "height": 800})
        button("粒子統計").press("Enter")
        ja = page.get_by_role("region", name="ROI 解析", exact=True)
        expect(ja.get_by_role("status")).to_be_empty()
        button("周期候補を計算").focus()
        page.keyboard.press("Tab")
        expect(button("ROI を計算", ja)).to_be_focused()
        page.keyboard.press("Space")
        for text in ("ROI 1 · 占有率 50%", "交差粒子数 · 2", "占有面積 · 4 px² · 16 nm²", "ROI 面積 · 8 px² · 32 nm²"):
            expect(ja.get_by_role("status")).to_contain_text(text)
        assert ja.evaluate("node => node.scrollWidth === node.clientWidth")
        button("粒子統計").press("Enter")
        page.set_viewport_size({"width": 1280, "height": 800})

        setting(page, "EN")
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        toggle = button("Particle statistics", inspector)
        panel = inspector.get_by_role("region", name="Particle statistics", exact=True)
        region = panel.get_by_role("region", name="ROI analysis", exact=True)
        calculate = button("Calculate ROI", region)
        result = region.get_by_role("status")

        def check(roi, count, occupied, total, percent, scale=2):
            expect(result).to_be_empty()
            calculate.press("Enter")
            expect(result).to_contain_text(f"ROI {roi} · Occupancy {percent}%")
            expect(result).to_contain_text(f"Intersecting particles · {count}")
            for label, area in (("Occupied area", occupied), ("ROI area", total)):
                units = f" · {area * scale**2} nm²" if scale else ""
                expect(result).to_contain_text(f"{label} · {area} px²{units}")
            if not scale:
                expect(result).not_to_contain_text("nm²")

        def exports():
            saved = download(page, button("Save edits"))
            csv = download(page, button("Included objects CSV", export_controls(inspector)))
            png = download(page, button("Download mask PNG for Mask 1", export_controls(inspector)))
            page.keyboard.press("Escape")
            return saved, csv, png

        original = (1, 2, 4, 8, 50)
        before = exports()
        toggle.press("Enter")
        check(*original)
        expect(button("Mask 1", inspector)).to_have_attribute("aria-pressed", "true")
        expect(button("Undo")).to_be_disabled()
        assert page.evaluate("dispatchEvent(new Event('beforeunload', { cancelable: true }))")
        assert exports() == before
        button("Zoom in").click()
        button("By area", panel).press("Enter")
        expect(result).to_contain_text("Occupancy 50%")
        calibration = inspector.get_by_role("textbox", name="Calibration (nm/px)")
        for scale in ("0", "", "1e308", "1e-300"):
            calibration.fill(scale)
            check(*original, scale=None)
        calibration.fill("3")
        check(*original, scale=3)
        calibration.fill("2")
        inspector.get_by_role("separator", name="Inspector width").press("Home")
        page.set_viewport_size({"width": 320, "height": 800})
        expect(result).to_be_empty()
        calculate.press("Space")
        expect(result).to_contain_text("ROI area · 8 px² · 32 nm²")
        assert panel.evaluate("node => node.scrollWidth === node.clientWidth")
        assert page.evaluate("document.documentElement.scrollWidth") == 320
        page.set_viewport_size({"width": 1280, "height": 800})
        toggle.press("Enter")
        toggle.press("Enter")
        check(*original)

        button("Polygon 2", inspector).click()
        check(2, 1, 1, 5, 20)
        button("Mask 4", inspector).click()
        check(4, 2, 5, 9, 55.56)
        button("Mask 5", inspector).click()
        expect(calculate).to_be_disabled()
        expect(result).to_be_empty()
        button("Mask 1", inspector).click()
        check(*original)
        button("Show Mask 1", inspector).click()
        expect(calculate).to_be_disabled()
        expect(result).to_be_empty()
        button("Show Mask 1", inspector).click()
        check(*original)
        button("Show Polygon 2", inspector).click()
        check(1, 1, 2, 8, 25)
        object_action(inspector.get_by_role("group", name="Mask 3", exact=True), "Exclude")
        check(1, 0, 0, 8, 0)
        button("Undo").click()
        check(1, 1, 2, 8, 25)
        button("Show Polygon 2", inspector).click()
        check(*original)

        # Filling the hole changes both areas only after the brush stroke commits.
        button("Add pixels").click()
        box = page.get_by_alt_text("synthetic.png", exact=True).bounding_box()
        assert box
        page.mouse.move(box["x"] + 11.5 * box["width"] / WIDTH, box["y"] + 11.5 * box["height"] / HEIGHT)
        page.mouse.down()
        expect(calculate).to_be_disabled()
        expect(result).to_contain_text("Occupancy 50%")
        page.mouse.up()
        button("Exit brush").click()
        check(1, 2, 5, 9, 55.56)
        button("Undo").click()
        check(*original)
        expect(button("Redo")).to_be_enabled()
        button("Redo").click()
        check(1, 2, 5, 9, 55.56)

        data["selected"] = None
        data["polygons"] = [mask(1, [(0, 0)], excluded=True)]
        load("Load edits")
        expect(toggle).to_have_attribute("aria-expanded", "false")
        toggle.click()
        expect(calculate).to_be_disabled()
        expect(result).to_be_empty()
        button("Mask 1", inspector).click()
        check(1, 0, 0, 1, 0)
        choose(page, button("Open another image"), "replacement.png", "image/png", replacement)
        expect(page.get_by_alt_text("replacement.png", exact=True)).to_be_visible()
        expect(toggle).to_have_attribute("aria-expanded", "false")
        toggle.click()
        expect(calculate).to_be_disabled()
        expect(result).to_be_empty()
    print("PASS synthetic ROI analysis")


if __name__ == "__main__":
    run()
