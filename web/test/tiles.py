"""Exercise the built viewer with synthetic tiles. Read composited Chromium screenshots."""

import base64
import json
import os
import struct
import zlib
from math import floor

from playwright.sync_api import expect, sync_playwright

from adjustments import fulfill
from morphology import choose, download
from smoke import ORIGIN, TOKEN, export_controls, png, setting

WIDTH, HEIGHT = 3088, 2064  # Partial tiles on both axes.
X, Y = 1536, 1024
BACKGROUND = (20, 23, 28)
BLEND = (110, 62, 44)  # (200, 100, 60, 128) over the dark viewport, once.


def fixture():
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    row = b"\0" + bytes((200, 100, 60, 128)) * WIDTH
    rows = [row] * HEIGHT
    for x, y, w, h, value in (
        (1440, 864, 192, 80, 64), (1480, 920, 112, 4, 240),
        (1664, 960, 64, 128, 176), (1680, 1024, 1, 1, 16),
        (3040, 2016, 48, 48, 216),
    ):
        for j in range(y, y + h):
            i = 1 + 4 * x
            rows[j] = rows[j][:i] + bytes((value, value, value, 255)) * w + rows[j][i + 4 * w:]
    header = struct.pack(">IIBBBBB", WIDTH, HEIGHT, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(b"".join(rows))) + chunk(b"IEND", b"")


def candidate():
    bits = bytearray(WIDTH * HEIGHT // 8)
    for y in range(Y - 32, Y + 32):
        start = (y * WIDTH + X - 32) // 8
        bits[start:start + 8] = b"\xff" * 8
    return {"width": WIDTH, "height": HEIGHT, "data": base64.b64encode(bits).decode()}


def position(pane, x, y):
    box = pane.get_by_role("img").bounding_box()
    return box["x"] + x * box["width"] / WIDTH, box["y"] + y * box["height"] / HEIGHT


def samples(pane, points):
    # Read a 5x5 square straddling each projected boundary, including its intersection.
    viewport = pane.locator(".viewport")
    screenshot = viewport.screenshot()
    box = viewport.bounding_box()
    local = [(floor(x - box["x"]), floor(y - box["y"])) for x, y in
             (position(pane, x, y) for x, y in points)]
    assert all(2 <= x < box["width"] - 2 and 2 <= y < box["height"] - 2 for x, y in local), local
    return pane.page.evaluate("""async ([png, points]) => {
        const img = new Image();
        img.src = 'data:image/png;base64,' + png;
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        return points.map(([x,y]) => {
            const data = ctx.getImageData(x-2, y-2, 5, 5).data;
            return Array.from({length:25}, (_,i) => Array.from(data.slice(i*4,i*4+3)));
        });
    }""", [base64.b64encode(screenshot).decode(), local])


def check(pane, expected):
    for (point, color), patch in zip(expected.items(), samples(pane, expected)):
        rgb = (color,) * 3 if isinstance(color, int) else color
        for pixel in patch:
            assert max(abs(a - b) for a, b in zip(pixel, rgb)) <= 3, (point, pixel, rgb)


def check_mask_png(page, data):
    assert page.evaluate("""async ([png, w, h, cx, cy]) => {
        const img = new Image();
        img.src = 'data:image/png;base64,' + png;
        await img.decode();
        if (img.width !== w || img.height !== h) return false;
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const pixels = ctx.getImageData(0, 0, w, h).data;
        for (let y = 0, i = 0; y < h; y++) {
            for (let x = 0; x < w; x++, i += 4) {
                const v = x >= cx-32 && x < cx+32 && y >= cy-32 && y < cy+32 ? 255 : 0;
                if (pixels[i] !== v || pixels[i+1] !== v || pixels[i+2] !== v || pixels[i+3] !== 255) return false;
            }
        }
        return true;
    }""", [base64.b64encode(data).decode(), WIDTH, HEIGHT, X, Y])


def run():
    source = fixture()
    other = png(WIDTH, HEIGHT, b"\x38\x68\x98")
    previews = {data: (data, "8") for data in (source, other)}
    mask = candidate()
    errors, prompts = [], []

    def route_request(route):
        request = route.request
        if request.url == ORIGIN + "/api/images/suggest":
            assert request.method == "POST" and request.post_data_buffer == source
            prompt = json.loads(request.headers["x-microseg-prompt"])
            prompts.append(prompt["points"])
            route.fulfill(json={"model": prompt["model"], "requestId": prompt["requestId"], "masks": [mask]})
        else:
            fulfill(route, source, previews, prompts)

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"))
        context = browser.new_context(viewport={"width": 1280, "height": 750}, service_workers="block")
        context.route("**/*", route_request)
        page = context.new_page()
        # Observe real draw calls as well as the resulting pixels. A single
        # viewport-sized blit or an invisible grid over a full image must fail.
        page.add_init_script("""{
            const proto = CanvasRenderingContext2D.prototype;
            const {clearRect, drawImage} = proto;
            proto.clearRect = function(...args) {
                if (this.canvas.classList.contains('preview-tiles')) this.canvas.crops = [];
                return clearRect.apply(this, args);
            };
            proto.drawImage = function(source, ...args) {
                this.canvas.crops?.push(args.slice(0, 4));
                return drawImage.call(this, source, ...args);
            };
        }""")
        page.set_default_timeout(10000)
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("dialog", lambda dialog: dialog.accept())

        def button(name, scope=page):
            return scope.get_by_role("button", name=name, exact=True)

        page.goto(f"{ORIGIN}/#token={TOKEN}")
        setting(page, "EN")
        choose(page, button("Open image"), "scan.png", "image/png", source)
        a = page.get_by_role("region", name="Field A", exact=True)
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        viewport = a.locator(".viewport")
        picture = a.get_by_role("img", name="scan.png")
        tiles = a.locator(".preview-adjusted .preview-tiles")
        expect(tiles).to_be_visible()
        expect(picture).to_have_js_property("naturalWidth", WIDTH)
        fit = picture.bounding_box()
        seams = {(X, Y): BLEND, (X, 900): 64, (1700, Y): 176}
        check(a, {**seams, (512, 512): BLEND, (2560, 1536): BLEND, (3072, 2048): 216})
        assert len(tiles.evaluate("c => c.crops")) == 7 * 5
        expect(picture).to_have_css("opacity", "0")
        for _ in range(9):
            viewport.press("=")
        zoomed = picture.bounding_box()
        assert abs(zoomed["width"] / fit["width"] - 1.25**9) < .001
        assert tiles.evaluate("c => c.width === c.clientWidth && c.height === c.clientHeight")
        crops = tiles.evaluate("c => c.crops")
        assert len(crops) == 4 and all(w == h == 514 for x, y, w, h in crops), crops
        check(a, seams)
        viewport.press("ArrowRight")
        viewport.press("ArrowDown")
        moved = picture.bounding_box()
        assert abs(moved["x"] - zoomed["x"] - 24) < .1 and abs(moved["y"] - zoomed["y"] - 24) < .1
        check(a, seams)
        viewport.press("0")
        assert picture.bounding_box() == fit
        check(a, seams)

        # Move the image clear of an old tile, then fit again.
        viewport.press("ArrowRight")
        viewport.press("ArrowRight")
        check(a, {(-80, Y): BACKGROUND, (X, Y): BLEND})
        button("Fit", a).click()
        check(a, {(80, Y): BLEND})

        for _ in range(9):
            viewport.press("=")
        viewport.press("ArrowDown")
        before = samples(a, [(1680.5, 1024.5)])[0]
        button("Display adjustments", a).press("Enter")
        group = a.get_by_role("group", name="Display adjustments")
        expect(group.get_by_role("combobox")).to_be_disabled()
        noise = group.get_by_role("checkbox", name="Noise reduction")
        noise.press("Space")
        noise.press("Escape")
        expect(a.locator(".preview-denoise")).to_have_js_property("width", WIDTH)
        after = samples(a, [(1680.5, 1024.5)])[0]
        assert min(p[0] for p in after) > min(p[0] for p in before) + 20
        button("Display adjustments", a).press("Enter")
        group.get_by_role("slider", name="Contrast").press("End")
        group.get_by_role("checkbox", name="Before / after").press("Space")
        divider = group.get_by_role("slider", name="Divider")
        divider.press("ArrowLeft")
        divider.press("Escape")
        check(a, {(1490, 900): 64, (1580, 900): 32, (1700, Y): 200})
        viewport.press("ArrowRight")
        check(a, {(1490, 900): 64, (1580, 900): 32, (1700, Y): 200})

        button("Detect scale bar", inspector).press("Enter")
        expect(inspector.get_by_text("112 px (x 1480, y 920)", exact=True)).to_be_visible()
        length = inspector.get_by_role("textbox", name="Printed length", exact=True)
        length.fill("224")
        button("Apply calibration", inspector).click()
        button("Mask suggestions").click()
        button("Positive point", inspector).click()
        page.mouse.click(*position(a, X + .5, Y + .5))
        button("Get suggestions", inspector).click()
        button("Accept candidate", inspector).click()
        assert prompts == [[[X, Y, 1]]]
        button("Mask suggestions").click()
        button("Display adjustments", a).press("Enter")
        button("Reset display", group).press("Enter")
        page.keyboard.press("Escape")
        check(a, {(X, Y): (92, 179, 139), (X - 40, Y): BLEND, (X + 40, Y): BLEND})
        reset = samples(a, [(1680.5, 1024.5)])[0]
        assert abs(min(p[0] for p in reset) - min(p[0] for p in before)) <= 2
        exported = download(page, button("Download mask PNG for Mask 1", export_controls(inspector)))
        page.keyboard.press("Escape")
        check_mask_png(page, exported)
        button("New polygon").click()
        corners = [(1480, 1088), (1592, 1088), (1592, 1120), (1480, 1120)]
        for x, y in corners:
            page.mouse.click(*position(a, x, y))
        viewport.press("Enter")
        expect(a.locator(".polygon-line")).to_have_attribute("points", " ".join(f"{x},{y}" for x, y in corners))
        viewport.press("ArrowDown")
        for selector in (".polygon-overlay", ".mask-overlay"):
            assert a.locator(selector).bounding_box() == picture.bounding_box()
        check(a, {(X, Y + 28): (80, 124, 97), (X, Y - 36): BLEND})
        edge, fill = samples(a, [(X, 1088), (X, Y)])
        assert max(p[1] for p in edge) > 190 and min(p[1] for p in fill) > 110
        button("Undo").click()
        check(a, {(X, 1088): BLEND})
        button("Redo").click()
        viewport.press("0")
        edge, fill = samples(a, [(X, 1088), (X, Y)])
        assert max(p[1] for p in edge) > 190 and min(p[1] for p in fill) > 110
        session = download(page, button("Save edits", a))
        saved = json.loads(session)
        assert saved["version"] == 2 and saved["polygons"][0]["mask"] == mask
        csv = download(page, button("Included objects CSV", export_controls(inspector)))
        assert csv.splitlines()[1:] == [b"1,1,4096,px^2,16384,nm^2,2", b"1,2,3584,px^2,14336,nm^2,2"]
        page.keyboard.press("Escape")
        choose(page, button("Load edits", a), "scan.json", "application/json", session)
        expect(a.get_by_text("Session loaded.", exact=True)).to_be_visible()
        check(a, {(X, Y): (80, 124, 97)})

        choose(page, button("Add images"), "second.png", "image/png", other)
        banner = page.get_by_role("banner")
        button("Field comparison", banner).click()
        b = page.get_by_role("region", name="Field B", exact=True)
        expect(b.locator(".preview-tiles")).to_be_visible()
        button("Display adjustments", b).press("Enter")
        contrast = b.get_by_role("slider", name="Contrast")
        contrast.press("End")
        contrast.press("Escape")
        check(b, {(X, Y): (20, 92, 164)})
        check(a, {(X, Y): (80, 124, 97)})
        choose(page, button("Open another image", b), "fresh.png", "image/png", source)
        expect(b.get_by_alt_text("fresh.png")).to_be_visible()
        check(b, {(X, Y): BLEND})
        button("Field B", b).click()
        button("Single field", banner).click()
        page.set_viewport_size({"width": 320, "height": 700})
        for language, title, mode in (("EN", "Image info", "Tiled"), ("JA", "画像情報", "タイル表示")):
            setting(page, language)
            info = button(title)
            info.press("Enter")
            popover = page.get_by_role("group", name=title, exact=True)
            expect(popover).to_be_in_viewport(ratio=1)
            width = popover.bounding_box()["width"]
            assert 240 <= width <= 304, (language, width)
            for text in (mode, f"{WIDTH} × {HEIGHT} px"):
                value = popover.get_by_text(text, exact=True)
                expect(value).to_be_in_viewport(ratio=1)
                assert value.evaluate("""el => el.scrollWidth <= el.clientWidth &&
                    el.scrollHeight <= Math.ceil(parseFloat(getComputedStyle(el).lineHeight))"""), (language, text)
            page.keyboard.press("Escape")
            expect(info).to_be_focused()
            assert page.evaluate("document.documentElement.scrollWidth") == 320
        page.locator(".preview-tiles").dispatch_event("contextlost")
        expect(page.locator(".preview-tiles")).to_have_count(0)
        check(page.locator(".pane"), {(X, Y): BLEND})
        assert not errors, errors
        browser.close()

    print("PASS synthetic tiled preview")


if __name__ == "__main__":
    run()
