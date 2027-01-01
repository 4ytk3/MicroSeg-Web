"""Check the downloaded vector figures against known synthetic pixel areas."""

import json
import math
import re
import shutil
import subprocess
import time
from xml.etree import ElementTree as ET


def close(actual, expected):
    assert len(actual) == len(expected)
    for a, b in zip(actual, expected):
        assert math.isclose(a, b, abs_tol=1e-5), (actual, expected)


def check_files(svg, pdf, areas, weighting, scale):
    for data in (svg, pdf):
        assert not re.search(rb"PRIVATE|synthetic|sha256|NaN|Infinity|undefined|javascript|/URI|/Image|href=|url\(", data, re.I)
    root = ET.fromstring(svg)
    assert root.tag == "{http://www.w3.org/2000/svg}svg" and root.get("viewBox") == "0 0 720 580"
    assert {e.tag.split("}")[-1] for e in root.iter()} == {"svg", "title", "text", "path", "rect"}
    labels = [e.text for e in root.findall("{*}text")]
    bars = [[float(e.get(k)) for k in ("x", "y", "width", "height")] for e in root.findall("{*}rect")][1:]
    path, = [e.get("d") for e in root.findall("{*}path") if e.get("d").count("L") > 1]
    steps = [float(n) for pair in re.findall(r"[ML]([\d.]+) ([\d.]+)", path) for n in pair]

    # Read the actual uncompressed PDF drawing operators, including the inverted y axis.
    assert pdf.startswith(b"%PDF-1.4") and b"/MediaBox [0 0 720 580]" in pdf
    offset = int(re.search(rb"startxref\n(\d+)\n%%EOF\n$", pdf)[1])
    assert pdf[offset:].startswith(b"xref\n")
    for i, pos in enumerate(re.findall(rb"^(\d+) 00000 n ", pdf[offset:], re.M), 1):
        assert pdf[int(pos):].startswith(f"{i} 0 obj\n".encode())
    size, stream = re.search(rb"/Length (\d+) >>\nstream\n(.*?)\nendstream", pdf, re.S).groups()
    assert int(size) == len(stream)
    text = stream.decode("ascii")
    assert [re.sub(r"\\([()])", r"\1", s) for s in re.findall(r"Td \((.*)\) Tj", text)] == labels
    rectangles = re.findall(r"rg ([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) re f", text)[1:]
    assert len(rectangles) == len(bars)
    for rect, bar in zip(rectangles, bars):
        x, y, w, h = map(float, rect)
        close([x, 580 - y - h, w, h], bar)
    curve, = [line for line in text.splitlines() if line.count(" l ") > 1]
    close([n for x, y in re.findall(r"([\d.]+) ([\d.]+) [ml]", curve)
           for n in (float(x), 580 - float(y))], steps)

    # Independent ECD, inverse empirical CDF and six equal-width bins. Ties jump once.
    unit = "nm" if scale else "px"
    assert {"Histogram", "Cumulative distribution", f"Weighted by {weighting}", f"n = {len(areas)}",
            f"Equivalent circle diameter (ECD) [{unit}]", "0%", "100%"} <= set(labels)
    weights = {a: areas.count(a) * (a if weighting == "area" else 1) for a in sorted(set(areas))}
    total = sum(weights.values())
    lo, hi = math.sqrt(min(areas)), math.sqrt(max(areas))
    bins = [0] * (1 if lo == hi else 6)
    expected = [80, 500]
    running = 0
    for area, weight in weights.items():
        relative = 0.5 if lo == hi else (math.sqrt(area) - lo) / (hi - lo)
        bins[min(len(bins) - 1, math.floor(relative * 6 + 1e-10))] += weight
        x = 96 + relative * 528
        expected.extend([x, 500 - 140 * running / total, x, 500 - 140 * (running + weight) / total])
        for q in (10, 50, 90):
            if 100 * running < q * total <= 100 * (running + weight):
                label, = [s for s in labels if s.startswith(f"D{q} ")]
                _, diameter, units = label.split()
                assert units == unit
                assert math.isclose(float(diameter), 2 * math.sqrt(area / math.pi) * (scale or 1), rel_tol=5e-6)
        running += weight
    close(steps, expected + [640, 360])
    ticks = [float(x) for x in re.findall(rb'M([\d.]+) 500 L[\d.]+ 505"', svg)]
    close([float(x) for x in re.findall(r"([\d.]+) 80 m [\d.]+ 75 l S", text)], ticks)
    if lo == hi:
        close(ticks, [360])
    else:
        close([ticks[0], ticks[-1]], [96, 624])
        for tick in ticks:
            assert math.isclose((tick - 96) / 88, round((tick - 96) / 88), abs_tol=1e-6)
    top = math.ceil(5 * max(bins) / total) * 20
    assert f"{top}%" in labels
    assert len(bars) == sum(bool(b) for b in bins)
    for (x, y, w, h), i in zip(bars, (i for i, b in enumerate(bins) if b)):
        close([x + w / 2, y + h, h], [96 + (i + 0.5) * 528 / len(bins), 290, 14000 * bins[i] / total / top])


def check_render(pdf):
    # When Poppler is available, verify both plots survive an independent PDF render.
    if not shutil.which("pdftoppm"):
        print("SKIP PDF raster check (pdftoppm unavailable)")
        return
    ppm = subprocess.run(["pdftoppm", "-singlefile", "-r", "72", "-"], input=pdf,
                         capture_output=True, check=True, timeout=10).stdout
    magic, size, maximum, pixels = ppm.split(b"\n", 3)
    assert (magic, size, maximum) == (b"P6", b"720 580", b"255")
    assert len(pixels) == 720 * 580 * 3
    for x, y, expected in [(140, 260, (22, 119, 133)), (96, 480, (173, 66, 29))]:
        start = 3 * (y * 720 + x)
        assert all(abs(a - b) <= 3 for a, b in zip(pixels[start:start + 3], expected))


def run():
    from playwright.sync_api import expect
    from distances import distance_viewer
    from morphology import choose, mask, square
    from smoke import object_action, setting

    with distance_viewer() as (page, image, other, session):
        requests = []
        page.on("request", lambda req: requests.append(req.method) if req.url.startswith("http") else None)
        next_download_at = 0.0

        def download(action):
            nonlocal next_download_at
            # Space actual download events to stay below Chromium's burst limit.
            delay = next_download_at - time.monotonic()
            if delay > 0:
                time.sleep(delay)
            with page.expect_download() as event:
                action()
            file = event.value
            next_download_at = time.monotonic() + 0.150
            return file

        def button(name):
            return page.get_by_role("button", name=name, exact=True)

        def load(name, fixture):
            choose(page, button(name), "PRIVATE.json", "application/json", json.dumps(fixture).encode())

        def graphs(areas, weighting="count", scale=2, ja=False):
            region = page.get_by_role("group", name="グラフを保存" if ja else "Save graphs", exact=True)
            assert region.evaluate("el => el.scrollWidth <= el.clientWidth")
            names = ["粒径分布を SVG で保存", "粒径分布を PDF で保存"] if ja else [
                "Download particle distribution as SVG", "Download particle distribution as PDF"]
            files = []
            button(names[0]).focus()
            for title, ext, key in zip(names, ("svg", "pdf"), ("Enter", "Space")):
                control = button(title)
                expect(control).to_be_focused()
                control.scroll_into_view_if_needed()
                expect(control).to_be_in_viewport(ratio=1)
                assert control.evaluate("el => el.scrollWidth <= el.clientWidth")
                file = download(lambda: page.keyboard.press(key))
                assert re.fullmatch(rf"microseg-[AB]-particle-distribution-[a-f0-9-]+\.{ext}", file.suggested_filename)
                assert file.failure() is None
                files.append(file.path().read_bytes())
                if ext == "svg":
                    page.keyboard.press("Tab")
            check_files(*files, areas, weighting, scale)
            assert page.evaluate("""source => {
                const svg = new DOMParser().parseFromString(source, 'image/svg+xml').documentElement;
                svg.style.cssText = 'position:fixed;visibility:hidden;left:0;top:0';
                document.body.append(svg);
                const boxes = Array.from(svg.querySelectorAll('text'), node => node.getBBox());
                svg.remove();
                return boxes.every((a,i) => a.x >= 0 && a.y >= 0 && a.x+a.width <= 720 && a.y+a.height <= 580 &&
                    boxes.slice(i+1).every(b => a.x+a.width <= b.x || b.x+b.width <= a.x ||
                        a.y+a.height <= b.y || b.y+b.height <= a.y));
            }""", files[0].decode())
            return files

        button("粒子統計").press("Enter")
        expect(button("粒径分布を SVG で保存")).to_have_count(0)
        mixed = json.loads(session(image, 20))
        mixed["polygons"][1]["points"] = [{"x": x, "y": y} for x, y in ((8, 8), (10, 8), (10, 10), (8, 10))]
        mixed["polygons"][2] = mask(3, square(2, 2, 5, 5))
        mixed["polygons"].append(mask(6, square(15, 15, 20, 20)))
        mixed["nextId"] = 7
        load("編集内容を読み込む", mixed)
        expect(page.get_by_text("セッションを読み込みました。", exact=True)).to_be_visible()
        button("マスク 6 を表示").click()
        before = download(button("編集内容を保存").click).path().read_bytes()
        page.set_viewport_size({"width": 320, "height": 800})
        button("粒子統計").press("Enter")
        original = graphs([1, 4, 9], ja=True)
        assert page.evaluate("document.documentElement.scrollWidth") == 320
        check_render(original[1])

        page.set_viewport_size({"width": 1280, "height": 800})
        setting(page, "EN")
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        group = page.get_by_role("group", name="Save graphs", exact=True)
        page.get_by_role("group", name="Histogram", exact=True).get_by_role("button").first.press("Space")
        assert graphs([1, 4, 9]) == original
        button("By area").press("Enter")
        weighted = graphs([1, 4, 9], "area")
        assert weighted != original
        assert page.evaluate("dispatchEvent(new Event('beforeunload', {cancelable:true}))")
        assert download(button("Save edits").click).path().read_bytes() == before
        expect(button("Undo")).to_be_disabled()
        button("New polygon").click()
        expect(group.get_by_role("button", disabled=True)).to_have_count(2)
        button("Cancel").click()

        button("Add pixels").click()
        box = page.get_by_alt_text("synthetic.png", exact=True).bounding_box()
        page.mouse.move(box["x"] + box["width"] * 0.49, box["y"] + box["height"] * 0.49)
        page.mouse.down()
        expect(group.get_by_role("button", disabled=True)).to_have_count(2)
        page.mouse.up()
        button("Exit brush").click()
        graphs([2, 4, 9], "area")
        button("Undo").click()
        assert graphs([1, 4, 9], "area") == weighted

        object_action(inspector.get_by_role("group", name="Mask 3", exact=True), "Exclude")
        graphs([1, 4], "area")
        button("Undo").click()
        assert graphs([1, 4, 9], "area") == weighted
        button("Redo").click()
        button("Show Polygon 2").click()
        graphs([1], "area")
        calibration = inspector.get_by_role("textbox", name="Calibration (nm/px)")
        calibration.fill("PRIVATE<script>()")
        graphs([1], "area", None)
        button("Show Mask 1").click()
        expect(group).to_have_count(0)

        # Subnormal calibration used to move the middle step and collapse the last bin.
        areas = [1, 10, 24]
        tiny = json.loads(session(image, 20))
        tiny["polygons"] = [mask(i, [(x, i) for x in range(area)]) for i, area in enumerate(areas, 1)]
        load("Load edits", tiny)
        expect(button("Particle statistics")).to_have_attribute("aria-expanded", "false")
        button("Particle statistics").press("Enter")
        curve = inspector.locator(".statistics-curve path")
        for weighting in ("count", "area"):
            button(f"By {weighting}").press("Enter")
            calibration.fill("")
            raw = graphs(areas, weighting, None)
            path = curve.get_attribute("d")
            for value in ("5e-324", "1e-323", "1.5e-323", "2e-323"):
                calibration.fill(value)
                expect(inspector.locator(".statistics-x-label")).to_contain_text("(px)")
                expect(curve).to_have_attribute("d", path)
                assert graphs(areas, weighting, None) == raw
            calibration.fill("1e-310")
            expect(inspector.locator(".statistics-x-label")).to_contain_text("(nm)")
            graphs(areas, weighting, 1e-310)

        # Reuse the same IDs with different areas and units, then replace the image.
        dense = json.loads(session(image, 20))
        dense["polygons"] = [mask(1, square(0, 0, 40, 20)), mask(2, square(0, 0, 40, 20) | {(40, 0)})]
        dense["calibration"] = 1e-300
        load("Load edits", dense)
        expect(button("Particle statistics")).to_have_attribute("aria-expanded", "false")
        button("Particle statistics").press("Enter")
        graphs([800, 801], scale=1e-300)
        calibration.fill("1e300")
        graphs([800, 801], scale=1e300)
        calibration.fill("1e308")
        graphs([800, 801], scale=None)
        assert not requests
        choose(page, button("Open another image"), "PRIVATE.png", "image/png", other)
        expect(page.get_by_alt_text("PRIVATE.png", exact=True)).to_be_visible()
        button("Particle statistics").press("Enter")
        expect(group).to_have_count(0)
        assert requests == ["POST"]
    print("PASS synthetic particle graphs")


if __name__ == "__main__":
    run()
