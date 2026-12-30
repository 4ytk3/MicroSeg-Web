"""Compare open synthetic images without pooling particles or changing edits."""

import json

from playwright.sync_api import expect

from distances import distance_viewer
from morphology import choose, download, mask, square
from smoke import export_controls, object_action, setting


def run():
    with distance_viewer() as (page, image, other, session):
        def button(name, scope=page):
            return scope.get_by_role("button", name=name, exact=True)

        def load(label, source, side, scale):
            data = json.loads(session(source, 20))
            data["calibration"] = scale
            data["polygons"][0] = mask(1, square(2, 2, 2 + side, 2 + side))
            choose(page, button(label), "sample.json", "application/json", json.dumps(data).encode())

        load("編集内容を読み込む", image, 3, 2)
        expect(page.get_by_text("セッションを読み込みました。", exact=True)).to_be_visible()
        button("粒子統計").press("Enter")
        expect(button("開いている画像を比較")).to_have_count(0)
        # Distinct originals with the same name. B is initially empty.
        choose(page, button("画像を追加"), "synthetic.png", "image/png", other)
        ja = page.get_by_role("region", name="画像別比較", exact=True)
        page.set_viewport_size({"width": 320, "height": 800})
        expect(ja.get_by_role("status")).to_be_empty()
        button("開いている画像を比較", ja).press("Space")
        expect(ja).to_contain_text("基準")
        expect(ja).to_contain_text("n = 0")
        expect(ja).not_to_contain_text("ΔD50")

        assert ja.evaluate("node => node.scrollWidth === node.clientWidth")
        page.set_viewport_size({"width": 1280, "height": 800})
        setting(page, "EN")
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        strip = page.get_by_role("region", name="Filmstrip", exact=True)
        thumbs = strip.get_by_role("button")
        toggle = button("Particle statistics", inspector)
        panel = inspector.get_by_role("region", name="Particle statistics", exact=True)
        region = panel.get_by_role("region", name="Image comparison", exact=True)
        compare = button("Compare open images", region)
        result = region.get_by_role("status")
        rows = result.get_by_role("listitem")
        calibration = inspector.get_by_role("textbox", name="Calibration (nm/px)")

        def calculate(count=2):
            expect(result).to_be_empty()
            compare.press("Enter")
            expect(rows).to_have_count(count)

        def exports():
            saved = download(page, button("Save edits"))
            csv = download(page, button("Included objects CSV", export_controls(inspector)))
            png = download(page, button("Download mask PNG for Mask 1", export_controls(inspector)))
            page.keyboard.press("Escape")
            return saved, csv, png

        thumbs.nth(1).press("Enter")
        load("Load edits", other, 2, 2.5)
        expect(page.get_by_text("Session loaded.", exact=True)).to_be_visible()
        button("Show Mask 3", inspector).click()
        thumbs.first.press("Enter")
        before = exports()
        toggle.press("Enter")
        expect(result).to_be_empty()
        button("Calculate ROI", panel).focus()
        page.keyboard.press("Tab")
        expect(compare).to_be_focused()
        page.keyboard.press("Space")
        expect(rows).to_have_count(2)
        for text in ("Reference", "synthetic.png", "n = 3", "D10 2.25676 nm", "D50 2.25676 nm", "D90 6.77028 nm"):
            expect(rows.first).to_contain_text(text)
        for text in ("synthetic.png", "n = 2", "D10 2.82095 nm", "D50 2.82095 nm", "D90 5.6419 nm", "ΔD50 +0.56419 nm"):
            expect(rows.last).to_contain_text(text)
        expect(rows.first).not_to_contain_text("ΔD50")
        expect(result).to_contain_text("By count")
        button("Zoom in").click()
        expect(rows).to_have_count(2)
        expect(button("Undo")).to_be_disabled()
        assert page.evaluate("dispatchEvent(new Event('beforeunload', { cancelable: true }))")
        button("By area", panel).press("Enter")
        calculate()
        expect(result).to_contain_text("By area")
        expect(rows.first).to_contain_text("D50 6.77028 nm")
        expect(rows.last).to_contain_text("D50 5.6419 nm")
        expect(rows.last).to_contain_text("ΔD50 -1.12838 nm")
        inspector.get_by_role("separator", name="Inspector width").press("Home")
        page.set_viewport_size({"width": 320, "height": 800})
        assert region.evaluate("node => node.scrollWidth === node.clientWidth")
        assert page.evaluate("document.documentElement.scrollWidth") == 320
        page.set_viewport_size({"width": 1280, "height": 800})

        assert exports() == before
        for scale in ("", "0", "1e308"):
            calibration.fill(scale)
            calculate()
            expect(rows.first).to_contain_text("D50 3.38514 px")
            expect(rows.last).to_contain_text("D50 5.6419 nm")
            expect(result).not_to_contain_text("ΔD50")
            expect(result).to_contain_text("calibrated in nm")
        calibration.fill("2")
        calculate()
        button("New polygon").click()
        expect(compare).to_be_disabled()
        expect(result).to_be_empty()
        button("Cancel").click()
        calculate()
        # A brush preview blocks comparison. On release the 9-pixel mask gains one pixel.
        button("Add pixels").click()
        box = page.get_by_alt_text("synthetic.png", exact=True).bounding_box()
        assert box
        page.mouse.move(box["x"] + box["width"] * 0.49, box["y"] + box["height"] * 0.49)
        page.mouse.down()
        expect(compare).to_be_disabled()
        expect(result).to_be_empty()
        page.mouse.up()
        button("Exit brush").click()
        calculate()
        expect(rows.first).to_contain_text("D50 7.1365 nm")
        button("Undo").click()
        calculate()
        expect(rows.first).to_contain_text("D50 6.77028 nm")
        object_action(inspector.get_by_role("group", name="Mask 1", exact=True), "Exclude")
        calculate()
        expect(rows.first).to_contain_text("n = 2")
        button("Undo").click()
        calculate()
        expect(rows.first).to_contain_text("n = 3")
        button("Redo").click()
        calculate()
        expect(rows.first).to_contain_text("n = 2")
        button("Show Polygon 2", inspector).click()
        button("Show Mask 3", inspector).click()
        calculate()
        expect(rows.first).to_contain_text("n = 0")
        expect(result).not_to_contain_text("ΔD50")

        load("Load edits", image, 3, 2)
        expect(toggle).to_have_attribute("aria-expanded", "false")
        toggle.press("Enter")
        calculate()
        # A renamed copy in the filmstrip is not another sample.
        choose(page, button("Add images"), "copy.png", "image/png", image)
        expect(thumbs).to_have_count(3)
        calculate(3)
        expect(rows.last).to_contain_text("Duplicate of")
        expect(rows.last).not_to_contain_text("n =")
        thumbs.nth(1).press("Enter")
        toggle.press("Enter")
        calculate(3)
        expect(rows.first).to_contain_text("n = 2")
        expect(rows.nth(1)).to_contain_text("ΔD50 -0.56419 nm")
        toggle.press("Space")
        toggle.press("Enter")
        expect(result).to_be_empty()

        # Delay the file read across an edit. Releasing it must not revive old results.
        page.evaluate("""() => {
            const read = File.prototype.arrayBuffer;
            File.prototype.arrayBuffer = function () {
                File.prototype.arrayBuffer = read;
                return new Promise(resolve => { window.releaseRead = () => resolve(read.call(this)); });
            };
        }""")
        compare.press("Enter")
        page.wait_for_function("typeof window.releaseRead === 'function'")
        calibration.fill("3")
        expect(result).to_be_empty()
        calculate(3)
        page.evaluate("window.releaseRead()")
        expect(rows.first).to_contain_text("D50 3.38514 nm")
        expect(rows.nth(1)).to_contain_text("ΔD50 -1.12838 nm")
        button("Close active image").click()
        expect(thumbs).to_have_count(2)
        expect(toggle).to_have_attribute("aria-expanded", "false")
        toggle.press("Enter")
        calculate()
        expect(rows.last).to_contain_text("Duplicate of")
        expect(result).not_to_contain_text("ΔD50")
    print("PASS synthetic particle samples")


if __name__ == "__main__":
    run()
