"""Check downloaded presentation PNGs using synthetic, intercepted previews only."""

import os
import re
import struct

from playwright.sync_api import expect, sync_playwright

from adjustments import decode, fulfill, session_for
from morphology import choose, download
from scalebar import HEIGHT, WIDTH, fixture
from smoke import ORIGIN, TOKEN, png, setting


def check_png(page, data, preview, nm_per_pixel, label):
    assert data.startswith(b"\x89PNG\r\n\x1a\n") and b"PRIVATE" not in data
    assert struct.unpack_from(">IIB", data, 16) == (WIDTH, HEIGHT, 8)
    # Decode the actual download and locate the plate by its differences from the input.
    _, _, source = decode(page, preview)
    w, h, rgba = decode(page, data)
    assert (w, h) == (160, 120)
    changed = [(i % w, i // w) for i in range(w * h) if rgba[4*i:4*i+4] != source[4*i:4*i+4]]
    xs, ys = zip(*changed)
    left, top, right, bottom = min(xs), min(ys), max(xs), max(ys)
    assert left >= 80 and top >= 78 and (right, bottom) == (154, 114)

    def pixel(x, y):
        i = (y * w + x) * 4
        return rgba[i:i+4]

    black, white = [0, 0, 0, 255], [255] * 4
    for y in range(top, bottom + 1):
        for x in range(left, right + 1):
            r, g, b, a = pixel(x, y)
            assert r == g == b and a == 255
            if x in (left, right) or y in (top, bottom):
                assert pixel(x, y) == black

    # The last white row belongs to the bar. Measure its run, independently of the UI.
    end = max(y for x, y in changed if pixel(x, y) == white)
    run = [x for x in range(left, right + 1) if pixel(x, end) == white]
    assert run == list(range(run[0], run[0] + 40))
    number, unit = label.split()
    assert len(run) * nm_per_pixel == float(number) * {"nm": 1, "µm": 1000}[unit]
    for y in range(end - 4, bottom + 1):
        for x in range(left, right + 1):
            assert pixel(x, y) == (white if x in run and end - 3 <= y <= end else black)

    # Rasterize just the known label in the host font. Compare glyphs, including units,
    # without relying on a screenshot, an application helper or an intercepted fillText.
    expected = page.evaluate("""([label, width]) => {
        const c = document.createElement('canvas');
        c.width = width;
        c.height = 32;
        const ctx = c.getContext('2d');
        ctx.fillStyle = 'black';
        ctx.fillRect(0, 0, width, 32);
        ctx.font = 'bold 14px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillStyle = 'white';
        ctx.fillText(label, width / 2, 22);
        const pixels = ctx.getImageData(0, 0, width, 32).data;
        return Array.from({length: 32}, (_, y) =>
            Array.from({length: width}, (_, x) => pixels[4 * (width * y + x)] >= 128));
    }""", [label, right - left + 1])
    actual = [[pixel(x, y)[0] >= 128 for x in range(left, right + 1)] for y in range(top, end - 4)]
    ink = [row for row in actual if any(row)]
    assert len(ink) >= 8 and ink == [row for row in expected if any(row)]


def run():
    original = png(WIDTH, HEIGHT, b"\x30\x30", depth=16, color_type=0)
    preview = fixture(48, (7, 10, 30, 3, 240), (80, 25, 1, 1, 180), (156, 117, 4, 3, 90))
    other = png(WIDTH, HEIGHT, b"\x25\x75\xc5")
    tiny = png(64, 48, b"\x20\x30\x40")
    previews = {original: (preview, "16"), other: (other, "8"), tiny: (tiny, "8")}
    requests, errors, suggestions = [], [], []

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"))
        context = browser.new_context(viewport={"width": 320, "height": 800}, service_workers="block")
        context.route("**/*", lambda route: fulfill(route, original, previews, suggestions))
        page = context.new_page()
        page.set_default_timeout(5000)
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("dialog", lambda dialog: dialog.accept())
        page.goto(f"{ORIGIN}/#token={TOKEN}")

        def button(name):
            return page.get_by_role("button", name=name, exact=True)

        def export(field, key):
            with page.expect_download() as event:
                page.keyboard.press(key)
            item = event.value
            assert re.fullmatch(rf"microseg-{field}-scale-[a-f0-9-]+\.png", item.suggested_filename)
            page.keyboard.press("Escape")
            return item.path().read_bytes()

        choose(page, button("画像を開く"), "PRIVATE.png", "image/png", original)
        expect(page.get_by_alt_text("PRIVATE.png", exact=True)).to_have_js_property("naturalWidth", WIDTH)
        page.on("request", lambda req: requests.append(req.method) if req.url.startswith("http") else None)
        ja_scale = button("スケールバー付き PNG")
        ja_calibration = page.get_by_role("textbox", name="校正 (nm/px)", exact=True)
        for invalid in ("", "0", "-1", "bad", "1e308", "1e-200"):
            ja_calibration.fill(invalid)
            button("エクスポート").press("Enter")
            expect(ja_scale).to_be_disabled()
            page.keyboard.press("Escape")
        ja_calibration.fill("2")
        button("エクスポート").press("Enter")
        page.keyboard.press("Tab")  # No objects yet. Only the scale PNG is enabled.
        expect(ja_scale).to_be_focused()
        menu = page.get_by_role("group", name="エクスポート", exact=True)
        expect(menu).to_be_in_viewport(ratio=1)
        assert menu.evaluate("m => m.scrollWidth <= m.clientWidth && m.scrollHeight <= m.clientHeight")
        assert page.evaluate("document.documentElement.scrollWidth") == 320
        check_png(page, export("A", "Space"), preview, 2, "80 nm")

        page.set_viewport_size({"width": 1280, "height": 800})
        setting(page, "EN")
        scale = button("PNG with scale bar")
        calibration = page.get_by_role("textbox", name="Calibration (nm/px)", exact=True)

        def load():
            choose(page, button("Load edits"), "PRIVATE.json", "application/json", session_for(original))
            expect(page.get_by_text("Session loaded.", exact=True)).to_be_visible()

        load()
        before = download(page, button("Save edits"))
        button("Zoom in").press("Enter")
        button("Display adjustments").press("Enter")
        page.get_by_role("slider", name="Contrast", exact=True).press("End")
        noise = page.get_by_role("checkbox", name="Noise reduction", exact=True)
        noise.press("Space")
        noise.press("Escape")
        expect(page.locator(".preview-denoise")).to_be_visible()
        expect(page.locator(".polygon-line")).to_have_count(1)
        button("Export").press("Enter")
        button("Download mask PNG for Mask 1").focus()
        page.keyboard.press("Tab")  # ROI is disabled for the selected mask.
        expect(scale).to_be_focused()
        baseline = export("A", "Enter")
        check_png(page, baseline, preview, 2, "80 nm")
        expect(button("Undo")).to_be_disabled()
        assert page.evaluate("dispatchEvent(new Event('beforeunload', {cancelable: true}))")
        assert download(page, button("Save edits")) == before

        # Fail one encode, retry, then hold genuine PNG callbacks across state changes.
        page.evaluate("""() => {
            const encode = HTMLCanvasElement.prototype.toBlob;
            HTMLCanvasElement.prototype.toBlob = function(callback, type) {
                if (window.failPNG) {
                    window.failPNG = false;
                    callback(null);
                } else if (window.pausePNG) {
                    window.pausePNG = false;
                    encode.call(this, blob => { window.releasePNG = () => callback(blob); }, type);
                } else encode.call(this, callback, type);
            };
            window.failPNG = true;
        }""")
        button("Export").press("Enter")
        scale.press("Enter")
        expect(page.get_by_role("alert")).to_contain_text("Could not prepare the download.")
        scale.focus()
        assert export("A", "Space") == baseline
        assert not requests

        def pause():
            page.evaluate("window.pausePNG = true")
            button("Export").press("Enter")
            scale.press("Enter")
            page.wait_for_function("typeof window.releasePNG === 'function'")
            expect(scale).to_be_disabled()
            page.keyboard.press("Escape")

        def release():
            page.evaluate("""async () => {
                window.releasePNG();
                delete window.releasePNG;
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            }""")
            assert not downloads

        downloads = []
        page.on("download", lambda item: downloads.append(item.suggested_filename))
        pause()
        calibration.fill("3")
        calibration.fill("2")
        release()
        pause()
        load()
        release()
        choose(page, button("Add images"), "other.png", "image/png", other)
        expect(button("other.png")).to_be_visible()
        pause()
        button("other.png").press("Enter")
        expect(calibration).to_have_value("")
        release()
        calibration.fill("31.25")
        button("Export").press("Enter")
        page.keyboard.press("Tab")
        expect(scale).to_be_focused()
        check_png(page, export("B", "Enter"), other, 31.25, "1.25 µm")
        assert len(downloads) == 1
        downloads.clear()
        pause()
        choose(page, button("Open another image"), "tiny.png", "image/png", tiny)
        expect(page.get_by_alt_text("tiny.png", exact=True)).to_be_visible()
        release()
        calibration.fill("2")
        button("Export").press("Enter")
        expect(scale).to_be_disabled()
        assert requests == ["POST", "POST"] and not suggestions
        assert not errors, errors
        browser.close()
    print("PASS synthetic scale image export")


if __name__ == "__main__":
    run()
