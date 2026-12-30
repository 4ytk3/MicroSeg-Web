"""Verify synthetic XLSX downloads with an independent ZIP/XML reader and known areas."""

import io
import json
import math
import re
import struct
import zipfile
from xml.etree import ElementTree as ET

MAIN = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml"
HEADER = "schema_version,polygon_id,pixel_count,pixel_area_unit,calibrated_area,calibrated_area_unit,scale_nm_per_px"
SUMMARY = ["weighting", "n", "ECD_unit", "D10", "D50", "D90", "calibration", "scale_nm_per_px",
           "excluded", "hidden_skipped", "empty_skipped"]


def read_book(data):
    assert len(data) <= 128 * 1024
    assert all(word not in data for word in (b"synthetic", b"PRIVATE", b"sha256", b"TargetMode", b"externalLink"))
    with zipfile.ZipFile(io.BytesIO(data)) as book:
        assert not book.comment and book.testzip() is None
        assert sorted(book.namelist()) == sorted([
            "[Content_Types].xml", "_rels/.rels", "xl/workbook.xml", "xl/_rels/workbook.xml.rels",
            "xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml",
        ])
        for part in book.infolist():
            assert part.compress_type == zipfile.ZIP_STORED and not part.extra and not part.comment
            assert part.date_time == (1980, 1, 1, 0, 0, 0)
        xml = {name: ET.fromstring(book.read(name)) for name in book.namelist()}
    types = {e.get("PartName"): e.get("ContentType") for e in xml["[Content_Types].xml"]}
    assert types["/xl/workbook.xml"] == MIME + ".sheet.main+xml"
    root, = xml["_rels/.rels"]
    assert root.get("Target") == "xl/workbook.xml" and root.get("Type") == OFFICE + "/officeDocument"
    links = {e.get("Id"): e for e in xml["xl/_rels/workbook.xml.rels"]}
    sheets = xml["xl/workbook.xml"].findall(f"{MAIN}sheets/{MAIN}sheet")
    assert [s.get("name") for s in sheets] == ["Measurements", "Summary"]
    result = []
    for sheet, width in zip(sheets, (7, 11)):
        link = links[sheet.attrib[f"{{{OFFICE}}}id"]]
        assert link.get("Type") == OFFICE + "/worksheet"
        path = "xl/" + link.attrib["Target"]
        assert types["/" + path] == MIME + ".worksheet+xml"
        assert xml[path].tag == MAIN + "worksheet"
        assert not xml[path].findall(".//{*}f") and not xml[path].findall(".//{*}hyperlink")
        rows = []
        for i, row in enumerate(xml[path].findall(f"{MAIN}sheetData/{MAIN}row"), 1):
            assert int(row.attrib["r"]) == i
            values = [None] * width
            for cell in row:
                ref = cell.attrib["r"]
                assert ref[1:] == str(i)
                col = ord(ref[0]) - ord("A")
                assert 0 <= col < width and values[col] is None
                if cell.get("t") == "inlineStr":
                    values[col] = cell.findtext(f"{MAIN}is/{MAIN}t")
                else:
                    assert cell.get("t") == "n"
                    values[col] = float(cell.findtext(MAIN + "v"))
                    assert math.isfinite(values[col])
            rows.append(values)
        result.append(rows)
    return result


def check_mixed(data):
    measurements, summary = read_book(data)
    assert measurements == [HEADER.split(",")] + [
        [1, ident, pixels, "px^2", 4 * pixels, "nm^2", 2]
        for ident, pixels in [(3, 9), (1, 1), (2, 4), (5, 0), (6, 25)]
    ]
    assert summary[0] == SUMMARY and len(summary) == 3
    # Sorted areas 1, 4, 9 have cumulative weights 1, 5, 14. The 10% and 50% crossings move.
    for row, weighting, areas in zip(summary[1:], ("count", "area"), ((1, 4, 9), (4, 9, 9))):
        assert row[:3] == [weighting, 3, "nm"] and row[6:] == ["calibrated", 2, 1, 1, 1]
        for value, area in zip(row[3:6], areas):
            assert math.isclose(value, 4 * math.sqrt(area / math.pi), rel_tol=1e-14)


def run():
    from playwright.sync_api import expect
    from distances import distance_viewer
    from morphology import HEIGHT, WIDTH, choose, download, mask, square
    from smoke import export_controls, object_action, setting

    with distance_viewer() as (page, image, other, session):
        requests = []
        page.on("request", lambda req: requests.append(req.method) if req.url.startswith("http") else None)

        def button(name):
            return page.get_by_role("button", name=name, exact=True)

        def load(label, data):
            choose(page, button(label), "PRIVATE.json", "application/json", json.dumps(data).encode())

        def clean():
            return page.evaluate("dispatchEvent(new Event('beforeunload', { cancelable: true }))")

        inspector = page.get_by_role("complementary")
        ja_excel = button("計測と統計の Excel (.xlsx)")
        button("エクスポート").click()
        expect(ja_excel).to_be_disabled()
        page.keyboard.press("Escape")

        mixed = json.loads(session(image, 20, selected=2))
        items = mixed["polygons"]
        items[1]["points"] = [{"x": x, "y": y} for x, y in ((8, 8), (10, 8), (10, 10), (8, 10))]
        mixed.update(nextId=7, polygons=[mask(3, square(2, 2, 5, 5)), items[0], items[1],
                                         items[3], items[4], mask(6, square(15, 15, 20, 20))])
        load("編集内容を読み込む", mixed)
        expect(page.get_by_text("セッションを読み込みました。", exact=True)).to_be_visible()
        button("マスク 6 を表示").click()
        before = download(page, button("編集内容を保存"))
        assert clean()

        page.set_viewport_size({"width": 320, "height": 800})
        button("エクスポート").click()
        menu = inspector.get_by_role("group", name="エクスポート", exact=True)
        expect(menu).to_be_in_viewport(ratio=1)
        expect(menu.get_by_role("button")).to_have_count(5)
        expect(menu.get_by_role("button", name="スケールバー付き PNG", exact=True)).to_be_disabled()
        assert page.evaluate("document.documentElement.scrollWidth") == 320
        assert menu.evaluate("""menu => [menu, ...menu.querySelectorAll('button')].every(el => {
            const r = el.getBoundingClientRect();
            return el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight &&
                r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
                el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        })""")
        csv = download(page, button("集計対象の CSV"))
        assert csv == (HEADER + "\r\n1,3,9,px^2,36,nm^2,2\r\n1,1,1,px^2,4,nm^2,2\r\n"
                       "1,2,4,px^2,16,nm^2,2\r\n1,5,0,px^2,0,nm^2,2\r\n1,6,25,px^2,100,nm^2,2\r\n").encode()
        with page.expect_download() as event:
            ja_excel.click()
        assert re.fullmatch(r"microseg-A-measurements-[a-f0-9-]+\.xlsx", event.value.suggested_filename)
        original = event.value.path().read_bytes()
        check_mixed(original)
        png = download(page, button("ポリゴン 2 のマスク PNG をダウンロード"))
        assert struct.unpack_from(">II", png, 16) == (WIDTH, HEIGHT)
        roi = download(page, button("選択中のポリゴン (.roi)"))
        assert roi.startswith(b"Iout")
        page.keyboard.press("Escape")
        expect(menu).to_be_hidden()
        assert clean() and download(page, button("編集内容を保存")) == before
        assert not requests

        page.set_viewport_size({"width": 1280, "height": 800})
        setting(page, "EN")
        excel = button("Excel workbook (.xlsx)")

        def workbook():
            export_controls(inspector)
            data = download(page, excel)
            page.keyboard.press("Escape")
            return data

        button("Export").press("Enter")
        button("Included objects CSV").focus()
        page.keyboard.press("Tab")
        expect(excel).to_be_focused()
        with page.expect_download() as event:
            page.keyboard.press("Space")
        assert event.value.path().read_bytes() == original
        page.keyboard.press("Escape")
        expect(button("Undo")).to_be_disabled()
        button("New polygon").click()
        export_controls(inspector)
        expect(excel).to_be_disabled()
        page.keyboard.press("Escape")
        button("Cancel").click()

        object_action(inspector.get_by_role("group", name="Mask 3", exact=True), "Exclude")
        assert not clean()
        changed = workbook()
        assert read_book(changed)[1][1][1] == 2 and not clean()
        button("Undo").click()
        assert workbook() == original
        button("Redo").click()
        assert workbook() == changed
        button("Undo").click()
        calibration = inspector.get_by_role("textbox", name="Calibration (nm/px)")
        calibration.fill("1e308")
        export_controls(inspector)
        excel.click()
        expect(inspector.get_by_role("alert")).to_contain_text("Excel")
        assert download(page, button("Included objects CSV")).startswith(HEADER.encode())
        page.keyboard.press("Escape")
        calibration.fill("=PRIVATE()")
        measurements, summary = read_book(workbook())
        assert all(row[4:] == [None] * 3 for row in measurements[1:])
        assert summary[1][2] == "px" and summary[1][6:8] == ["invalid", None]

        choose(page, button("Add images"), "PRIVATE.png", "image/png", other)
        thumbs = page.get_by_role("region", name="Filmstrip").get_by_role("button")
        thumbs.nth(1).press("Enter")
        single = json.loads(session(other, 20))
        single.update(polygons=[mask(1, [(1, 1)])], calibration=None)
        load("Load edits", single)
        expect(page.get_by_text("Session loaded.", exact=True)).to_be_visible()
        measurements, summary = read_book(workbook())
        assert measurements == [HEADER.split(","), [1, 1, 1, "px^2", None, None, None]]
        assert summary[1][1:3] == [1, "px"] and summary[1][6:8] == ["uncalibrated", None]
        assert all(math.isclose(x, 2 / math.sqrt(math.pi), rel_tol=1e-14) for x in summary[1][3:6])
        thumbs.first.press("Enter")
        calibration.fill("2")
        assert workbook() == original
        assert requests == ["POST"]  # Only the second synthetic image preview.
    print("PASS synthetic Excel export")


if __name__ == "__main__":
    run()
