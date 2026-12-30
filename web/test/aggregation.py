"""Check on-demand Clark–Evans R in the built viewer with synthetic inputs."""

from playwright.sync_api import expect

from distances import distance_viewer
from morphology import HEIGHT, WIDTH, choose, download
from smoke import export_controls, object_action, setting


def run():
    with distance_viewer() as (page, image, replacement, session):
        def button(name, scope=page):
            return scope.get_by_role("button", name=name, exact=True)

        def load(label, data):
            choose(page, button(label), "aggregation.json", "application/json", data)

        # The three eligible centers form a 3–4–5 triangle. The excluded and empty masks do not count.
        load("編集内容を読み込む", session(image, 13))
        expect(page.get_by_text("セッションを読み込みました。", exact=True)).to_be_visible()
        button("粒子統計").press("Enter")
        ja = page.get_by_role("region", name="凝集度（Clark–Evans）", exact=True)
        expect(ja.get_by_role("status")).to_be_empty()
        button("R を計算", ja).press("Space")
        expect(ja).to_contain_text("n = 3 · R = 0.208333")
        expect(ja).to_contain_text("平均最近傍距離 · 6.66667 nm")
        expect(ja).to_contain_text("ポアソン期待値 · 32 nm")
        expect(ja).to_contain_text("画像全体・端補正なし。記述統計のみ。")
        button("粒子統計").press("Enter")

        setting(page, "EN")
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        toggle = button("Particle statistics", inspector)
        panel = inspector.get_by_role("region", name="Particle statistics", exact=True)
        region = panel.get_by_role("region", name="Aggregation (Clark–Evans)", exact=True)
        calculate = button("Calculate R", region)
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
        expect(result).to_contain_text("n = 3 · R = 0.208333")
        expect(result).to_contain_text("Mean nearest distance · 6.66667 nm")
        expect(result).to_contain_text("Poisson expectation · 32 nm")
        expect(result).to_contain_text("Full image · No edge correction · Descriptive only")
        expect(button("Undo")).to_be_disabled()
        assert page.evaluate("dispatchEvent(new Event('beforeunload', { cancelable: true }))")
        assert exports() == before

        button("Zoom in").click()
        button("By area", panel).press("Enter")
        inspector.get_by_role("separator", name="Inspector width").press("Home")
        page.set_viewport_size({"width": 320, "height": 800})
        expect(result).to_contain_text("n = 3 · R = 0.208333")
        assert page.evaluate("document.documentElement.scrollWidth") == 320
        assert panel.evaluate("node => node.scrollWidth === node.clientWidth")
        calibration = inspector.get_by_role("textbox", name="Calibration (nm/px)")
        calibration.fill("0")
        expect(result).to_be_empty()
        calculate.press("Space")
        expect(result).to_contain_text("n = 3 · R = 0.208333")
        expect(result).to_contain_text("Mean nearest distance · 3.33333 px")
        expect(result).to_contain_text("Poisson expectation · 16 px")
        calibration.fill("2")
        expect(result).to_be_empty()
        page.set_viewport_size({"width": 1280, "height": 800})

        calculate.click()
        button("Show Polygon 2", inspector).click()
        expect(result).to_be_empty()
        calculate.click()
        expect(result).to_contain_text("n = 2 · R = 0.153093")
        expect(result).to_contain_text("Poisson expectation · 39.1918 nm")
        object_action(inspector.get_by_role("group", name="Mask 3", exact=True), "Exclude")
        expect(result).to_be_empty()
        expect(calculate).to_be_disabled()
        button("Undo").click()
        expect(result).to_be_empty()
        calculate.click()
        expect(result).to_contain_text("n = 2 · R = 0.153093")

        # A brush preview is not committed. Release moves Mask 1's centroid onto Mask 3.
        button("Add pixels").click()
        box = page.get_by_alt_text("synthetic.png", exact=True).bounding_box()
        assert box
        page.mouse.move(box["x"] + 16.5 * box["width"] / WIDTH, box["y"] + 10.5 * box["height"] / HEIGHT)
        page.mouse.down()
        expect(calculate).to_be_disabled()
        expect(result).to_contain_text("n = 2 · R = 0.153093")
        page.mouse.up()
        expect(result).to_be_empty()
        button("Exit brush").click()
        calculate.click()
        expect(result.get_by_text("n = 2 · R = 0", exact=True)).to_be_visible()
        expect(result).to_contain_text("Mean nearest distance · 0 nm")
        button("Undo").click()
        expect(result).to_be_empty()
        calculate.click()
        expect(result).to_contain_text("n = 2 · R = 0.153093")
        button("Redo").click()
        expect(result).to_be_empty()
        calculate.click()

        # Reused IDs and equal image sizes must not restore a result. Selection is optional.
        load("Load edits", session(image, 13, selected=None))
        expect(toggle).to_have_attribute("aria-expanded", "false")
        toggle.click()
        expect(result).to_be_empty()
        calculate.click()
        expect(result).to_contain_text("n = 3 · R = 0.208333")
        choose(page, button("Open another image"), "replacement.png", "image/png", replacement)
        expect(page.get_by_alt_text("replacement.png", exact=True)).to_be_visible()
        expect(toggle).to_have_attribute("aria-expanded", "false")
        load("Load edits", session(replacement, 10))
        expect(page.get_by_text("Session loaded.", exact=True)).to_be_visible()
        toggle.click()
        expect(result).to_be_empty()
        calculate.click()
        expect(result).to_contain_text("n = 3 · R = 0.104167")
    print("PASS synthetic particle aggregation")


if __name__ == "__main__":
    run()
