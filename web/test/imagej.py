"""Exercise local ImageJ ROI exchange in the built viewer with synthetic files."""

import json
import struct

from playwright.sync_api import expect

from distances import distance_viewer
from morphology import WIDTH, HEIGHT, choose, download
from smoke import setting


# Independent ImageJ fixture with header2, a two-character name and display flags.
POINTS = [(4, 3), (14, 3), (14, 9), (4, 9)]
ROI = bytearray(148)
struct.pack_into(">4sHBB5H", ROI, 0, b"Iout", 228, 0, 0, 3, 4, 9, 14, 4)
struct.pack_into(">H", ROI, 50, 0x2028)
struct.pack_into(">I8H", ROI, 60, 80, 0, 10, 10, 0, 0, 0, 6, 6)
struct.pack_into(">II", ROI, 96, 144, 2)
ROI[144:] = "AB".encode("utf-16-be")


def run():
    with distance_viewer() as (page, image, replacement, session):
        # The fixture permits only synthetic image previews and local build assets.
        requests = []
        page.on("request", lambda request: requests.append(request.method))
        inspector = page.locator("#studio-inspector")

        def button(name):
            return page.get_by_role("button", name=name, exact=True)

        def clean():
            return page.evaluate("dispatchEvent(new Event('beforeunload', {cancelable: true}))")

        def add(data=ROI, label="Add ROI", name="shape.roi"):
            with page.expect_file_chooser() as event:
                button(label).press("Space")
            assert not event.value.is_multiple()
            event.value.set_files({"name": name, "mimeType": "application/octet-stream", "buffer": bytes(data)})

        def save():
            return download(page, button("Save edits"))

        def load(data):
            choose(page, button("Load edits"), "edits.json", "application/json", data)
            expect(page.get_by_text("Session loaded.", exact=True)).to_be_visible()

        page.set_viewport_size({"width": 320, "height": 800})
        button("エクスポート").focus()
        page.keyboard.press("Tab")
        expect(button("ROI を追加")).to_be_focused()
        add(ROI[:-1], "ROI を追加")
        expect(inspector.get_by_role("alert")).to_contain_text("整数ポリゴン")
        expect(button("元に戻す")).to_be_disabled()
        assert clean()
        add(ROI, "ROI を追加")
        expect(button("ポリゴン 1")).to_have_attribute("aria-pressed", "true")
        expect(inspector.locator(".selection-measurement strong")).to_have_text("60 px²")
        assert not clean()
        assert page.evaluate("document.documentElement.scrollWidth") == 320
        button("エクスポート").press("Enter")
        expect(button("選択中のポリゴン (.roi)")).to_be_enabled()
        page.keyboard.press("Escape")
        setting(page, "EN")
        legacy = save()
        assert json.loads(legacy)["version"] == 1
        load(legacy)
        assert clean()
        expect(button("Undo")).to_be_disabled()

        initial = session(image, 12)
        load(initial)
        expect(button("Mask 1")).to_have_attribute("aria-pressed", "true")
        button("Export").press("Enter")
        export = button("Selected polygon (.roi)")
        expect(export).to_be_disabled()
        page.keyboard.press("Escape")
        baseline = save()
        for offset in (6, 51, 59, 87):
            bad = ROI.copy()
            bad[offset] = 1
            add(bad)
            expect(inspector.get_by_role("alert")).to_contain_text("integer polygon")
            assert clean() and save() == baseline
            expect(button("Undo")).to_be_disabled()
        button("New polygon").click()
        expect(button("Add ROI")).to_be_disabled()
        button("Cancel").click()
        load(initial)
        button("Zoom in").click()
        add()
        expect(button("Polygon 6")).to_have_attribute("aria-pressed", "true")
        expect(inspector.locator(".selection-measurement strong")).to_have_text("240 nm²")
        assert not clean()
        after = save()
        expected = json.loads(initial)
        expected.update(selected=6, nextId=7)
        expected["polygons"].append({"id": 6, "excluded": False,
                                     "points": [{"x": x, "y": y} for x, y in POINTS]})
        assert json.loads(after) == expected
        button("Undo").click()
        expect(button("Mask 1")).to_have_attribute("aria-pressed", "true")
        expect(button("Undo")).to_be_disabled()
        expect(button("Redo")).to_be_enabled()
        add(ROI[:63])
        expect(inspector.get_by_role("alert")).to_be_visible()
        button("Redo").click()
        assert save() == after
        load(after)
        button("Export").press("Enter")
        csv = download(page, button("Included objects CSV"))
        assert csv.endswith(b"1,6,60,px^2,240,nm^2,2\r\n")
        png = download(page, button("Download mask PNG for Polygon 6"))
        assert struct.unpack_from(">II", png, 16) == (WIDTH, HEIGHT)
        assert page.evaluate("""async bytes => {
            const img = await createImageBitmap(new Blob([new Uint8Array(bytes)], {type:'image/png'}));
            const canvas = document.createElement('canvas');
            canvas.width = img.width;
            canvas.height = img.height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0);
            const rgba = ctx.getImageData(0, 0, img.width, img.height).data;
            return rgba.every((v, i) => {
                const x = (i >> 2) % img.width, y = Math.floor((i >> 2) / img.width);
                return v === (i % 4 === 3 || (4 <= x && x < 14 && 3 <= y && y < 9) ? 255 : 0);
            });
        }""", list(png))
        with page.expect_download() as event:
            export.press("Enter")
        assert event.value.suggested_filename.endswith(".roi")
        data = event.value.path().read_bytes()
        assert data[:18] == ROI[:18] and data[18:64] == bytes(46) and data[64:] == ROI[64:80]
        page.keyboard.press("Escape")
        assert clean() and save() == after
        expect(button("Undo")).to_be_disabled()
        add(data)
        expect(button("Polygon 7")).to_have_attribute("aria-pressed", "true")
        assert json.loads(save())["polygons"][-1] == {**expected["polygons"][-1], "id": 7}
        assert inspector.locator(".export-actions").evaluate("el => el.scrollWidth === el.clientWidth")
        assert page.evaluate("document.documentElement.scrollWidth") == 320

        # Hold one read across an edit, another picker, a session load and a field switch.
        page.set_viewport_size({"width": 1280, "height": 800})
        page.evaluate("""() => {
            const read = File.prototype.arrayBuffer;
            File.prototype.arrayBuffer = async function() {
                const buffer = await read.call(this);
                if (this.name === 'slow.roi') await new Promise(resolve => window.resumeROI = resolve);
                return buffer;
            };
        }""")

        def pause():
            add(name="slow.roi")
            page.wait_for_function("typeof window.resumeROI === 'function'")

        def resume():
            page.evaluate("""async () => {
                window.resumeROI();
                delete window.resumeROI;
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            }""")

        load(initial)
        pause()
        inspector.get_by_role("textbox", name="Calibration (nm/px)").fill("3")
        resume()
        assert json.loads(save()) == {**json.loads(initial), "calibration": 3}
        pause()
        add()
        expect(button("Polygon 6")).to_be_visible()
        resume()
        assert json.loads(save()) == {**expected, "calibration": 3}
        pause()
        load(initial)
        resume()
        assert clean() and save() == baseline
        assert "POST" not in requests
        choose(page, button("Add images"), "other.png", "image/png", replacement)
        expect(button("other.png")).to_be_visible()
        pause()
        button("other.png").click()
        button("synthetic.png").click()
        resume()
        assert clean() and save() == baseline
        pause()
        choose(page, button("Open another image"), "new.png", "image/png", replacement)
        expect(page.get_by_alt_text("new.png", exact=True)).to_be_visible()
        resume()
        assert clean() and json.loads(save())["polygons"] == []
        assert requests.count("POST") == 2
    print("PASS synthetic ImageJ polygon ROI")


if __name__ == "__main__":
    run()
