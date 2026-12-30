"""Check on-demand projection peaks with intercepted synthetic images and sessions."""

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
            choose(page, button(label), "periodicity.json", "application/json", json.dumps(data).encode())

        data = json.loads(session(image, 10))
        items = data["polygons"]
        cells = square(0, 0, WIDTH, HEIGHT)
        items[0] = mask(1, [(x, y) for x, y in cells if x % 4 < 2])
        # Polygon 2 overlaps the first stripe. The excluded mask would flatten both projections.
        items[1]["points"] = [{"x": x, "y": y} for x, y in ((0, 0), (1, 0), (1, HEIGHT), (0, HEIGHT))]
        items[2] = mask(3, [(x, y) for x, y in cells if y % 3 == 0])
        items[3] = mask(4, cells, excluded=True)
        load("編集内容を読み込む")
        expect(page.get_by_text("セッションを読み込みました。", exact=True)).to_be_visible()
        page.set_viewport_size({"width": 320, "height": 800})
        button("粒子統計").press("Enter")
        ja = page.get_by_role("region", name="粒子の周期性", exact=True)
        expect(ja.get_by_role("status")).to_be_empty()
        button("D を計算").focus()
        page.keyboard.press("Tab")
        expect(button("周期候補を計算", ja)).to_be_focused()
        page.keyboard.press("Space")
        expect(ja).to_contain_text("X · 4 px · 8 nm · 強度 1")
        expect(ja).to_contain_text("Y · 3 px · 6 nm · 強度 1")
        assert ja.evaluate("node => node.scrollWidth === node.clientWidth")
        button("粒子統計").press("Enter")
        page.set_viewport_size({"width": 1280, "height": 800})

        setting(page, "EN")
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        toggle = button("Particle statistics", inspector)
        panel = inspector.get_by_role("region", name="Particle statistics", exact=True)
        region = panel.get_by_role("region", name="Particle periodicity", exact=True)
        calculate = button("Find candidate periods", region)
        result = region.get_by_role("status")

        def check(*expected):
            expect(result).to_be_empty()
            calculate.press("Enter")
            for text in expected:
                expect(result).to_contain_text(text)

        def exports():
            saved = download(page, button("Save edits"))
            csv = download(page, button("Included objects CSV", export_controls(inspector)))
            png = download(page, button("Download mask PNG for Mask 1", export_controls(inspector)))
            page.keyboard.press("Escape")
            return saved, csv, png

        x = "X · 4 px · 8 nm · Strength 1"
        y = "Y · 3 px · 6 nm · Strength 1"
        before = exports()
        toggle.press("Enter")
        check(x, y, "harmonics")
        expect(button("Undo")).to_be_disabled()
        assert page.evaluate("dispatchEvent(new Event('beforeunload', { cancelable: true }))")
        assert exports() == before
        button("Zoom in").click()
        button("By area", panel).press("Enter")
        expect(result).to_contain_text(x)
        calibration = inspector.get_by_role("textbox", name="Calibration (nm/px)")
        for scale in ("0", "", "1e308"):
            calibration.fill(scale)
            check("X · 4 px · Strength 1", "Y · 3 px · Strength 1")
            expect(result).not_to_contain_text("nm")
        calibration.fill("2")
        check(x, y)
        inspector.get_by_role("separator", name="Inspector width").press("Home")
        page.set_viewport_size({"width": 320, "height": 800})
        calculate.press("Space")
        expect(result).to_contain_text(y)
        assert panel.evaluate("node => node.scrollWidth === node.clientWidth")
        assert page.evaluate("document.documentElement.scrollWidth") == 320
        page.set_viewport_size({"width": 1280, "height": 800})
        toggle.press("Enter")
        toggle.press("Enter")
        check(x, y)

        button("Show Polygon 2", inspector).click()
        check(x, y)
        object_action(inspector.get_by_role("group", name="Mask 3", exact=True), "Exclude")
        check(x, "Y · No candidate")
        button("Show Mask 1", inspector).click()
        check("No occupied pixels")
        button("Show Mask 1", inspector).click()
        button("Undo").click()
        button("Show Polygon 2", inspector).click()
        check(x, y)

        # One new pixel in a gap changes both strengths only on commit.
        button("Add pixels").click()
        box = page.get_by_alt_text("synthetic.png", exact=True).bounding_box()
        assert box
        page.mouse.move(box["x"] + 31.5 * box["width"] / WIDTH, box["y"] + 23.5 * box["height"] / HEIGHT)
        page.mouse.down()
        expect(calculate).to_be_disabled()
        expect(result).to_contain_text(x)
        page.mouse.up()
        button("Exit brush").click()
        edited = ("Strength 0.999942", "Strength 0.999914")
        check(*edited)
        button("Undo").click()
        check(x, y)
        button("Redo").click()
        check(*edited)

        data["selected"] = None
        data["polygons"] = [mask(1, [(x, y) for x, y in cells if y % 2 == 0])]
        load("Load edits")
        expect(toggle).to_have_attribute("aria-expanded", "false")
        toggle.click()
        check("X · No candidate", "Y · 2 px · 4 nm · Strength 1")
        choose(page, button("Open another image"), "replacement.png", "image/png", replacement)
        expect(page.get_by_alt_text("replacement.png", exact=True)).to_be_visible()
        expect(toggle).to_have_attribute("aria-expanded", "false")
        toggle.click()
        check("No occupied pixels")
    print("PASS synthetic particle periodicity")


if __name__ == "__main__":
    run()
