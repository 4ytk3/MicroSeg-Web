"""Check standalone reports from the built viewer using synthetic local inputs."""

import json
import math
from pathlib import Path
import re
from tempfile import TemporaryDirectory

from playwright.sync_api import expect

from distances import distance_viewer
from morphology import choose, download, mask, square
from smoke import object_action, setting


def check_print(browser, data, lang, weighted):
    with TemporaryDirectory() as folder:
        path = Path(folder) / "report.html"
        path.write_bytes(data)
        context = browser.new_context(offline=True, viewport={"width": 320, "height": 800})
        doc = context.new_page()
        resources = []
        doc.on("request", lambda req: resources.append(req.resource_type) if req.resource_type != "document" else None)
        doc.goto(path.as_uri())
        expect(doc.locator("html")).to_have_attribute("lang", lang)
        expect(doc.locator("h2")).to_have_text(["解析条件", "解析結果", "注意点"] if lang == "ja" else
                                                ["Analysis conditions", "Results", "Limitations"])
        expect(doc.locator("figcaption")).to_contain_text("累積" if lang == "ja" else "cumulative")
        expect(doc.locator("figure svg")).to_have_count(1)
        assert doc.evaluate("document.documentElement.scrollWidth <= innerWidth")
        # Independent ECDs for areas 1, 4 and 9, calibrated at 2 nm/px.
        for label, q, area in zip(doc.locator("strong").all_text_contents(), (10, 50, 90),
                                  (4, 9, 9) if weighted else (1, 4, 9), strict=True):
            name, value, unit = label.split()
            assert (name, unit) == (f"D{q}", "nm")
            assert math.isclose(float(value), 4 * math.sqrt(area / math.pi), rel_tol=5e-6)
        for i, interval in enumerate(doc.locator("tbody td:first-child").all_text_contents()):
            assert interval.startswith("[") and interval.endswith("]" if i == 5 else ")")
            for j, edge in enumerate(interval[1:-1].split(", "), i):
                assert math.isclose(float(edge), 4 * (1 + j / 3) / math.sqrt(math.pi), rel_tol=5e-6)
        expect(doc.locator("tbody td:nth-child(2)")).to_have_text(["1", "0", "0", "1", "0", "1"])
        expect(doc.locator("tbody td:nth-child(3)")).to_have_text(
            ["7.143%", "0%", "0%", "28.57%", "0%", "64.29%"] if weighted else
            ["33.33%", "0%", "0%", "33.33%", "0%", "33.33%"])
        doc.set_viewport_size({"width": 740, "height": 1000})
        doc.emulate_media(media="print")
        expect(doc.locator("figure")).to_have_css("break-before", "page")
        for selector in ("figure", "table"):
            expect(doc.locator(selector)).to_have_css("break-inside", "avoid")
            box = doc.locator(selector).bounding_box()
            assert 500 < box["width"] <= 740 and 100 < box["height"] < 1000
        expect(doc.locator("svg")).to_be_visible()
        assert doc.pdf(format="A4").startswith(b"%PDF-")
        assert not resources
        context.close()


def run():
    with distance_viewer() as (page, image, other, session):
        requests = []
        page.on("request", lambda req: requests.append(req.method) if req.url.startswith("http") else None)

        def button(name):
            return page.get_by_role("button", name=name, exact=True)

        ja = button("解析レポートを保存 (HTML)")
        en = button("Save analysis report (HTML)")

        def report(japanese=False):
            control = ja if japanese else en
            button("粒径分布を PDF で保存" if japanese else "Download particle distribution as PDF").focus()
            page.keyboard.press("Tab")
            expect(control).to_be_focused()
            control.scroll_into_view_if_needed()
            expect(control).to_be_in_viewport(ratio=1)
            assert control.evaluate("el => el.scrollWidth <= el.clientWidth")
            with page.expect_download() as event:
                page.keyboard.press("Space" if japanese else "Enter")
            file = event.value
            assert file.suggested_filename == "microseg-particle-report.html"
            data = file.path().read_bytes()
            assert b"default-src 'none'" in data and b"script-src 'none'" in data
            assert not re.search(rb"PRIVATE|synthetic|987654321|sha256|[0-9a-f]{64}|NaN|Infinity|undefined|"
                                 rb"<(script|img|image|link|iframe|object|base)|\b(id|src|href|on\w+)=|url\(|@import",
                                 data, re.I)
            return data

        button("粒子統計").press("Enter")
        expect(ja).to_have_count(0)
        mixed = json.loads(session(image, 20))
        items = mixed["polygons"]
        items[1]["points"] = [{"x": x, "y": y} for x, y in ((8, 8), (10, 8), (10, 10), (8, 10))]
        items[2] = mask(3, square(2, 2, 5, 5))
        items[3]["id"] = 987654321
        items.append(mask(6, square(15, 15, 20, 20)))
        mixed["nextId"] = 987654322
        choose(page, button("編集内容を読み込む"), "PRIVATE.json", "application/json", json.dumps(mixed).encode())
        expect(page.get_by_text("セッションを読み込みました。", exact=True)).to_be_visible()
        button("マスク 6 を表示").click()
        before = download(page, button("編集内容を保存"))
        page.set_viewport_size({"width": 320, "height": 800})
        button("粒子統計").press("Enter")
        original = report(True)
        assert page.evaluate("document.documentElement.scrollWidth") == 320
        assert download(page, button("粒径分布を SVG で保存")) in original
        check_print(page.context.browser, original, "ja", False)

        page.set_viewport_size({"width": 1280, "height": 800})
        setting(page, "EN")
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        button("By area").press("Enter")
        weighted = report()
        for label in ("64 × 48 px", "2 nm/px", "Total 6 · Excluded 1 · Hidden 1 · Empty 1", "Weighted by area", "n = 3"):
            assert label.encode() in weighted
        check_print(page.context.browser, weighted, "en", True)
        page.get_by_role("group", name="Histogram", exact=True).get_by_role("button").first.press("Space")
        assert report() == weighted
        assert page.evaluate("dispatchEvent(new Event('beforeunload', {cancelable:true}))")
        assert download(page, button("Save edits")) == before
        expect(button("Undo")).to_be_disabled()

        button("New polygon").click()
        expect(en).to_be_disabled()
        button("Cancel").click()
        button("Add pixels").click()
        box = page.get_by_alt_text("synthetic.png", exact=True).bounding_box()
        page.mouse.move(box["x"] + box["width"] * 0.49, box["y"] + box["height"] * 0.49)
        page.mouse.down()
        expect(en).to_be_disabled()
        page.mouse.up()
        button("Exit brush").click()
        assert b"D10 3.19154 nm" in report()
        button("Undo").click()
        assert report() == weighted
        object_action(inspector.get_by_role("group", name="Mask 3", exact=True), "Exclude")
        changed = report()
        assert b"Excluded 2" in changed and b"n = 2" in changed
        assert not page.evaluate("dispatchEvent(new Event('beforeunload', {cancelable:true}))")
        button("Undo").click()
        assert report() == weighted
        button("Redo").click()
        assert report() == changed
        button("Show Polygon 2").click()
        single = report()
        assert b"Hidden 2" in single and single.count(b"<tr><td>") == 1 and b"n = 1" in single
        calibration = inspector.get_by_role("textbox", name="Calibration (nm/px)")
        calibration.fill("PRIVATE<script>()")
        invalid = report()
        assert b"Invalid calibration" in invalid and b"D50 1.12838 px" in invalid
        button("Show Mask 1").click()
        expect(en).to_have_count(0)
        assert not requests

        choose(page, button("Add images"), "PRIVATE.png", "image/png", other)
        page.get_by_role("region", name="Filmstrip").get_by_role("button").nth(1).press("Enter")
        second = json.loads(session(other, 20))
        second.update(calibration=1e308, polygons=[mask(1, square(0, 0, 4, 4))])
        choose(page, button("Load edits"), "PRIVATE.json", "application/json", json.dumps(second).encode())
        expect(page.get_by_text("Session loaded.", exact=True)).to_be_visible()
        button("Particle statistics").press("Enter")
        current = report()
        assert b"Total 1" in current and b"Conversion unavailable" in current and b"D50 4.51352 px" in current
        assert requests == ["POST"]
    print("PASS synthetic particle report")


if __name__ == "__main__":
    run()
