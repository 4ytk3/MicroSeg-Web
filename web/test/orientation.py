"""Exercise on-demand image-axis statistics with local synthetic sessions."""

import json

from playwright.sync_api import expect

from distances import distance_viewer
from morphology import HEIGHT, WIDTH, choose, download, mask
from smoke import export_controls, object_action, setting


def run():
    with distance_viewer() as (page, image, replacement, session):
        def button(name, scope=page):
            return scope.get_by_role("button", name=name, exact=True)

        def load(label, source, selected=1):
            data = json.loads(session(source, 20, selected))
            # Horizontal mask, vertical polygon, point, excluded diagonal and empty mask.
            items = data["polygons"]
            items[0] = mask(1, [(9, 10), (10, 10), (11, 10)])
            items[1]["points"][2]["y"] = items[1]["points"][3]["y"] = 18
            items[3] = mask(4, [(3, 3), (4, 4)], excluded=True)
            if source == replacement:
                items[1] = mask(2, [(13, 14), (14, 15)])
            choose(page, button(label), "orientation.json", "application/json", json.dumps(data).encode())

        load("編集内容を読み込む", image)
        expect(page.get_by_text("セッションを読み込みました。", exact=True)).to_be_visible()
        page.set_viewport_size({"width": 320, "height": 800})
        button("粒子統計").press("Enter")
        ja = page.get_by_role("region", name="粒子の配向", exact=True)
        expect(ja.get_by_role("status")).to_be_empty()
        button("配向を計算", ja).press("Space")
        expect(ja).to_contain_text("マスク 1 の長軸 · 0°")
        expect(ja).to_contain_text("平均軸 · —（相殺）")
        expect(ja).to_contain_text("右向きから時計回り")
        assert ja.evaluate("node => node.scrollWidth === node.clientWidth")
        button("粒子統計").press("Enter")
        page.set_viewport_size({"width": 1280, "height": 800})

        setting(page, "EN")
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        toggle = button("Particle statistics", inspector)
        panel = inspector.get_by_role("region", name="Particle statistics", exact=True)
        region = panel.get_by_role("region", name="Particle orientation", exact=True)
        calculate = button("Calculate orientation", region)
        result = region.get_by_role("status")

        def exports():
            saved = download(page, button("Save edits"))
            csv = download(page, button("Included objects CSV", export_controls(inspector)))
            png = download(page, button("Download mask PNG for Mask 1", export_controls(inspector)))
            page.keyboard.press("Escape")
            return saved, csv, png

        before = exports()
        toggle.press("Enter")
        expect(result).to_be_empty()
        calculate.press("Enter")
        expect(result).to_contain_text("Mask 1 major axis · 0°")
        expect(result).to_contain_text("n = 3 · Defined 2 · Isotropic 1")
        expect(result).to_contain_text("Mean axis · — (canceled)")
        expect(result).to_contain_text("Mean resultant length · 0")
        expect(result).to_contain_text("Nearly isotropic")
        expect(button("Undo")).to_be_disabled()
        assert page.evaluate("dispatchEvent(new Event('beforeunload', { cancelable: true }))")
        assert exports() == before

        button("Zoom in").click()
        button("By area", panel).press("Enter")
        inspector.get_by_role("separator", name="Inspector width").press("Home")
        page.set_viewport_size({"width": 320, "height": 800})
        expect(result).to_contain_text("Mean axis · — (canceled)")
        assert page.evaluate("document.documentElement.scrollWidth") == 320
        assert panel.evaluate("node => node.scrollWidth === node.clientWidth")
        page.set_viewport_size({"width": 1280, "height": 800})
        calibration = inspector.get_by_role("textbox", name="Calibration (nm/px)")
        calibration.fill("0")
        expect(result).to_be_empty()
        calculate.press("Space")
        expect(result).to_contain_text("Mask 1 major axis · 0°")
        calibration.fill("2")
        expect(result).to_be_empty()

        button("Polygon 2", inspector).click()
        calculate.click()
        expect(result).to_contain_text("Polygon 2 major axis · 90°")
        button("Show Polygon 2", inspector).click()
        expect(result).to_be_empty()
        calculate.click()
        expect(result).not_to_contain_text("Polygon 2")
        expect(result).to_contain_text("Mean axis · 0°")
        expect(result).to_contain_text("Mean resultant length · 1")
        expect(result).to_contain_text("One axis")
        object_action(inspector.get_by_role("group", name="Mask 1", exact=True), "Exclude")
        expect(result).to_be_empty()
        button("Mask 3", inspector).click()
        calculate.click()
        expect(result).to_contain_text("Mask 3 major axis · —")
        expect(result).to_contain_text("n = 1 · Defined 0 · Isotropic 1")
        expect(result).to_contain_text("Mean axis · —")
        expect(result).to_contain_text("Mean resultant length · —")
        button("Undo").click()
        expect(result).to_be_empty()
        calculate.click()
        button("Mask 1", inspector).click()
        expect(result).to_be_empty()

        # The preview leaves the committed result intact. The new pixel turns the axis vertical.
        calculate.click()
        button("Add pixels").click()
        box = page.get_by_alt_text("synthetic.png", exact=True).bounding_box()
        assert box
        page.mouse.move(box["x"] + 10.5 * box["width"] / WIDTH, box["y"] + 16.5 * box["height"] / HEIGHT)
        page.mouse.down()
        expect(calculate).to_be_disabled()
        expect(result).to_contain_text("Mask 1 major axis · 0°")
        page.mouse.up()
        expect(result).to_be_empty()
        button("Exit brush").click()
        calculate.click()
        expect(result).to_contain_text("Mask 1 major axis · 90°")
        for action, angle in (("Undo", 0), ("Redo", 90)):
            button(action).click()
            expect(result).to_be_empty()
            calculate.click()
            expect(result).to_contain_text(f"Mean axis · {angle}°")

        load("Load edits", image, selected=None)
        expect(toggle).to_have_attribute("aria-expanded", "false")
        toggle.click()
        expect(result).to_be_empty()
        calculate.click()
        expect(result).not_to_contain_text("major axis")
        expect(result).to_contain_text("Mean axis · — (canceled)")
        choose(page, button("Open another image"), "replacement.png", "image/png", replacement)
        expect(page.get_by_alt_text("replacement.png", exact=True)).to_be_visible()
        load("Load edits", replacement, selected=2)
        expect(page.get_by_text("Session loaded.", exact=True)).to_be_visible()
        toggle.click()
        expect(result).to_be_empty()
        calculate.press("Enter")
        expect(result).to_contain_text("Mask 2 major axis · 45°")
        expect(result).to_contain_text("Mean axis · 22.5°")
        expect(result).to_contain_text("Mean resultant length · 0.707107")
    print("PASS synthetic particle orientation")


if __name__ == "__main__":
    run()
