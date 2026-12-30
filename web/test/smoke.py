"""Exercise the built viewer with synthetic PNGs and a same-origin route mock."""

import hashlib
import json
import mimetypes
import os
from pathlib import Path
import re
import struct
import zlib
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


DIST = Path(__file__).resolve().parents[1] / "dist"
ORIGIN = "http://127.0.0.1:8765"
TOKEN = "synthetic-smoke-token"


def setting(page, name):
    page.locator('[popovertarget="workspace-settings"]').click()
    control = page.get_by_role("button", name=name, exact=True)
    control.click()
    page.keyboard.press("Escape")


def export_controls(inspection, label="Export"):
    if not inspection.locator('[id^="exports-"]').is_visible():
        inspection.get_by_role("button", name=label, exact=True).click()
    return inspection


def object_action(row, name):
    row.locator('button.icon-button[popovertarget^="object-actions-"]').click()
    row.get_by_role("button", name=name, exact=True).click()


def png(width, height, pixel, depth=8, color_type=2):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    header = struct.pack(">IIBBBBB", width, height, depth, color_type, 0, 0, 0)
    rows = (b"\0" + pixel * width) * height
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")


def run():
    requests = []
    source_a = png(160, 120, b"\x35\x35", depth=16, color_type=0)
    source_b = png(96, 144, b"\x80\x90\xa0")
    same_size = png(160, 120, b"\x40\x50\x60")
    fixtures = {
        source_a: (png(160, 120, b"\x35", color_type=0), "16"),
        source_b: (source_b, "8"),
        same_size: (same_size, "8"),
    }

    def fulfill(route):
        request = route.request
        url = urlsplit(request.url)
        assert f"{url.scheme}://{url.netloc}" == ORIGIN
        if url.path == "/api/images/preview":
            assert not url.query
            assert request.method == "POST"
            assert request.headers["authorization"] == f"Bearer {TOKEN}"
            assert request.headers["content-type"] == "application/octet-stream"
            body = request.post_data_buffer
            requests.append(body)
            if body == b"invalid":
                route.fulfill(status=422, json={"detail": "Synthetic decode failure"})
            else:
                image, depth = fixtures[body]
                route.fulfill(body=image, content_type="image/png", headers={"X-Image-Bit-Depth": depth})
            return
        path = DIST / (url.path.lstrip("/") or "index.html")
        if path.is_file():
            route.fulfill(path=str(path), content_type=mimetypes.guess_type(path)[0])
        else:
            route.fulfill(status=404)

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"))
        context = browser.new_context(viewport={"width": 1280, "height": 800})
        context.route("**/*", fulfill)
        page = context.new_page()
        page.set_default_timeout(5000)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(f"{ORIGIN}/#token={TOKEN}")
        expect(page.get_by_role("button", name="単一視野")).to_have_attribute("aria-pressed", "true")
        banner = page.get_by_role("banner")
        expect(banner.get_by_role("button", name="設定")).to_be_visible()
        expect(page.locator("footer")).to_contain_text("32 MiB")
        expect(banner.get_by_role("button", name="ライトモードに切り替え")).to_be_hidden()

        def assert_tooltip(label):
            tip = page.locator(".icon-tooltip")
            expect(tip).to_have_text(label)
            expect(tip).to_be_in_viewport(ratio=1)
            assert tip.evaluate("""node => {
                const { left, right } = node.getBoundingClientRect();
                return left >= 8 && right <= document.documentElement.clientWidth - 8;
            }""")

        page.keyboard.press("Tab")
        expect(banner.get_by_role("button", name="単一視野")).to_be_focused()
        assert_tooltip("単一視野")
        page.keyboard.press("Escape")
        expect(page.locator(".icon-tooltip")).to_have_count(0)
        assert banner.locator(".work-actions").bounding_box()["y"] < 49
        assert banner.bounding_box()["height"] == 48
        assert page.url == f"{ORIGIN}/"
        assert page.evaluate("localStorage.length") == 0
        assert page.evaluate("sessionStorage.getItem('microseg.viewer.token')") == TOKEN
        page.set_viewport_size({"width": 320, "height": 800})
        assert banner.locator(".work-actions").bounding_box()["y"] > banner.locator(".brand").bounding_box()["y"]
        assert page.evaluate("document.documentElement.scrollWidth") == 320
        page.set_viewport_size({"width": 1280, "height": 800})
        page.reload()

        setting(page, "EN")
        setting(page, "Switch to light theme")
        expect(page.get_by_role("heading", name="Single field")).to_be_visible()
        expect(banner.get_by_text("MicroSeg Studio", exact=True)).to_be_visible()
        inspector_toggle = banner.get_by_role("button", name="Inspector", exact=True)
        focus_toggle = banner.get_by_role("button", name="Focus mode", exact=True)
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        rail = page.get_by_role("group", name="Tools", exact=True)
        a = page.get_by_role("region", name="Field A", exact=True)
        b = page.get_by_role("region", name="Field B", exact=True)

        def pane_part(field, selector):
            field_id = "B" if field == b or field == "B" else "A"
            return page.locator(f'{selector}[data-field="{field_id}"]')

        def tools(field):
            return pane_part(field, ".polygon-tools")

        def inspection(field):
            return pane_part(field, ".pane-inspection")

        def activate_field(field_id):
            page.get_by_role("button", name=f"Field {field_id}", exact=True).click()

        expect(banner.get_by_role("button", name="Field A", exact=True)).to_have_count(0)

        expect(page.get_by_role("button", name="Open image", exact=True)).to_have_count(1)
        expect(page.get_by_role("complementary")).to_have_count(0)
        expect(a.get_by_text("PNG, JPEG, TIFF", exact=True)).to_be_visible()
        page.get_by_role("button", name="Field comparison").click()
        expect(a.get_by_role("button", name="Open image")).to_have_class("primary")
        expect(b.get_by_role("button", name="Open image")).to_have_class("secondary")
        page.get_by_role("button", name="Single field").click()

        def choose(button, filename, body):
            with page.expect_file_chooser() as chooser:
                button.click()
            chooser.value.set_files({"name": filename, "mimeType": "image/png", "buffer": body})

        # Hold the existing Web Crypto call to control the order of real UI events.
        def hold_digest():
            page.evaluate("""() => {
                const digest = crypto.subtle.digest;
                crypto.subtle.digest = function (...args) {
                    crypto.subtle.digest = digest;
                    return new Promise(resolve => {
                        window.releaseSessionDigest = () => {
                            delete window.releaseSessionDigest;
                            resolve(digest.apply(this, args));
                        };
                    });
                };
            }""")

        def wait_for_digest():
            page.wait_for_function("typeof window.releaseSessionDigest === 'function'")

        def release_digest():
            page.evaluate("window.releaseSessionDigest()")

        def hold_preview():
            page.evaluate("""() => {
                const decode = HTMLImageElement.prototype.decode;
                HTMLImageElement.prototype.decode = function () {
                    HTMLImageElement.prototype.decode = decode;
                    return new Promise(resolve => {
                        window.releasePreview = () => {
                            delete window.releasePreview;
                            resolve(decode.call(this));
                        };
                    });
                };
            }""")

        def image_geometry(field):
            return field.get_by_role("img").evaluate("""img => {
                const { x, y, width, height } = img.getBoundingClientRect();
                return { x: +(x + window.scrollX).toFixed(3), y: +(y + window.scrollY).toFixed(3), width, height,
                    transform: getComputedStyle(img).transform, inline: img.style.transform };
            }""")

        choose(a.get_by_role("button", name="Open image"), "=1+1,synthetic-a.png", source_a)
        expect(a.get_by_role("img")).to_have_js_property("naturalWidth", 160)
        expect(page.get_by_text("16 bit", exact=True)).to_be_hidden()
        warning_text = "16-bit source shown as an 8-bit preview."
        indicator = a.get_by_text("16 → 8 bit", exact=True)
        expect(indicator).to_be_visible()
        expect(indicator).to_have_attribute("title", warning_text)
        assert indicator.bounding_box()["y"] >= a.locator(".viewport").bounding_box()["y"] + a.locator(".viewport").bounding_box()["height"]
        expect(page.locator("footer")).to_have_count(0)
        expect(a.get_by_text(warning_text, exact=True)).to_be_hidden()
        info_geometry = image_geometry(a)
        image_info = a.get_by_role("button", name="Image info")
        expect(image_info).to_have_accessible_description(warning_text)
        image_info.press("Enter")
        expect(a.get_by_role("group", name="Image info").get_by_text(warning_text, exact=True)).to_be_visible()
        expect(a.get_by_text("16 bit", exact=True)).to_be_visible()
        assert image_geometry(a) == info_geometry
        page.keyboard.press("Escape")
        viewport = a.locator(".viewport")
        viewport.scroll_into_view_if_needed()

        def wheel(target, dx=0, dy=0, ctrl=False):
            return target.evaluate("""(node, [deltaX, deltaY, ctrlKey]) => {
                const { x, y, width, height } = node.getBoundingClientRect();
                const event = new WheelEvent('wheel', { deltaX, deltaY, ctrlKey,
                    clientX: Math.round(x + width * 0.4), clientY: Math.round(y + height * 0.6), bubbles: true, cancelable: true });
                return !node.dispatchEvent(event);
            }""", [dx, dy, ctrl])

        zoom = a.locator(".zoom-value")
        a.get_by_role("button", name="Fit", exact=True).click()
        assert wheel(viewport, dx=8, dy=-13)
        expect(zoom).to_have_text("100%")
        scrolled = image_geometry(a)
        a.get_by_role("button", name="Fit", exact=True).click()
        fit = image_geometry(a)
        assert abs(scrolled["x"] - fit["x"] + 8) < 0.05
        assert abs(scrolled["y"] - fit["y"] - 13) < 0.05
        assert not wheel(banner, dy=-100, ctrl=True)
        box = viewport.evaluate("""node => {
            const { x, y, width, height } = node.getBoundingClientRect();
            return { x: x + window.scrollX, y: y + window.scrollY, width, height };
        }""")
        assert wheel(viewport, dy=-100, ctrl=True)
        expect(zoom).to_have_text("122%")
        pinched = image_geometry(a)
        anchor_x = round(box["x"] + box["width"] * 0.4)
        anchor_y = round(box["y"] + box["height"] * 0.6)
        for axis, anchor, length in (("x", anchor_x, "width"), ("y", anchor_y, "height")):
            assert abs((anchor - pinched[axis]) / pinched[length] - (anchor - fit[axis]) / fit[length]) < 0.0001

        def gesture(name, scale):
            return viewport.evaluate("""(node, [name, scale]) => {
                const event = new Event(name, { bubbles: true, cancelable: true });
                Object.defineProperty(event, 'scale', { value: scale });
                return !node.dispatchEvent(event);
            }""", [name, scale])

        a.get_by_role("button", name="Fit", exact=True).click()
        assert gesture("gesturestart", 1)
        assert gesture("gesturechange", 1.25)
        expect(zoom).to_have_text("125%")
        assert wheel(viewport, dy=-100, ctrl=True)
        assert gesture("gesturechange", 1.5)
        expect(zoom).to_have_text("150%")
        assert gesture("gestureend", 1.5)
        assert wheel(viewport, dy=-100, ctrl=True)
        expect(zoom).to_have_text("183%")

        def scroll_mode(mode):
            banner.get_by_role("button", name="Workspace help").click()
            dialog = page.get_by_role("dialog", name="Workspace help")
            dialog.get_by_role("combobox", name="Scroll input").select_option(mode)
            dialog.get_by_role("button", name="Close").click()
            a.get_by_role("button", name="Fit", exact=True).click()

        scroll_mode("mouse")
        assert wheel(viewport, dy=-25)
        expect(zoom).to_have_text("105%")
        scroll_mode("trackpad")
        assert wheel(viewport, dy=-120)
        expect(zoom).to_have_text("100%")
        assert image_geometry(a)["inline"] != fit["inline"]
        scroll_mode("auto")
        assert wheel(viewport, dy=-120)
        expect(zoom).to_have_text("127%")
        a.get_by_role("button", name="Fit", exact=True).click()
        a.get_by_role("button", name="Zoom in").press("Enter")
        expect(a.locator(".zoom-value")).to_have_text("125%")
        page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        initial = a.get_by_role("img").evaluate("(img) => img.style.transform")
        page.mouse.down()
        page.mouse.move(box["x"] + box["width"] / 2 + 2, box["y"] + box["height"] / 2)
        page.mouse.up()
        assert a.get_by_role("img").evaluate("(img) => img.style.transform") == initial
        page.mouse.down()
        page.mouse.move(
            box["x"] + box["width"] / 2 + 40, box["y"] + box["height"] / 2 + 20
        )
        page.mouse.up()
        panned = a.get_by_role("img").evaluate("(img) => img.style.transform")
        assert panned != initial
        before_filmstrip_view = source_view(a)

        page.get_by_role("button", name="Field comparison").click()
        assert a.locator(".viewport").bounding_box()["y"] == b.locator(".viewport").bounding_box()["y"]
        assert a.locator(".viewport").bounding_box()["x"] < b.locator(".viewport").bounding_box()["x"]
        expect(inspector).to_have_count(1)
        expect(banner.get_by_role("button", name="Field B", exact=True)).to_have_count(0)
        expect(a.locator(".pane-badge")).to_have_count(0)
        expect(b.locator(".pane-badge")).to_have_text("B")
        b.get_by_role("button", name="Field B", exact=True).press("Space")
        expect(b).to_have_attribute("data-active", "true")
        page.get_by_role("button", name="Single field").click()
        expect(a.get_by_role("img")).to_be_visible()
        expect(b).to_have_count(0)
        expect(banner.get_by_role("button", name="Field A", exact=True)).to_have_count(0)
        page.set_viewport_size({"width": 390, "height": 750})
        page.get_by_role("button", name="Field comparison").click()
        b.get_by_role("button", name="Field B", exact=True).press("Enter")
        expect(a.locator(".viewport")).to_have_css("height", "255px")
        page.wait_for_function("""() => {
            const img = document.querySelector('.compare .viewport img');
            if (!img?.naturalWidth) return false;
            const { clientWidth, clientHeight } = img.parentElement;
            return Math.abs(img.getBoundingClientRect().height -
                Math.min(clientWidth / img.naturalWidth, clientHeight / img.naturalHeight) *
                img.naturalHeight * 1.25) < 0.1;
        }""")
        before_second = image_geometry(a)
        b_viewport = b.locator(".viewport")
        viewport_document_y = "(node) => node.getBoundingClientRect().top + window.scrollY"
        empty_b_y = b_viewport.evaluate(viewport_document_y)
        topbar_height = banner.bounding_box()["height"]
        long_name = "synthetic-" * 19 + ".png"
        choose(b.get_by_role("button", name="Open image"), long_name, source_b)
        expect(b.get_by_role("img")).to_have_js_property("naturalHeight", 144)
        assert image_geometry(a) == before_second, (before_second, image_geometry(a))
        assert banner.bounding_box()["height"] == topbar_height
        assert b_viewport.evaluate(viewport_document_y) == empty_b_y
        expect(b.locator(".pane-badge")).to_have_text("B")
        expect(b.locator(".filename")).to_have_css("text-align", "start")
        expect(b.get_by_text("16 → 8 bit", exact=True)).to_have_count(0)
        expect(page.get_by_text("8 bit", exact=True)).to_be_hidden()
        info_geometry = image_geometry(b)
        b.get_by_role("button", name="Image info").press("Enter")
        expect(b.get_by_text("8 bit", exact=True)).to_be_visible()
        assert image_geometry(b) == info_geometry
        page.keyboard.press("Escape")
        before_scroll = image_geometry(b)
        assert wheel(b_viewport, dx=7, dy=11)
        expect(b.locator(".zoom-value")).to_have_text("100%")
        assert image_geometry(b)["inline"] != before_scroll["inline"]
        assert image_geometry(a) == before_second
        b.get_by_role("button", name="Fit", exact=True).click()
        tools(b).get_by_role("button", name="New polygon").click()
        activate_field("A")
        tools(a).get_by_role("button", name="New polygon").click()
        for key in ("Space", "Backspace", "Enter"):
            b_viewport.press(key)
            expect(b.locator(".polygon-draft circle:not(.draw-cursor)")).to_have_count(0)
            expect(b.get_by_role("alert")).to_have_count(0)
            expect(a).to_have_attribute("data-active", "true")
        help_key = banner.get_by_role("button", name="Workspace help")
        for focus in (help_key, a.locator(".viewport")):
            focus.focus()
            b_viewport.scroll_into_view_if_needed()
            draft_box = b_viewport.bounding_box()
            draft_x, draft_y = (draft_box["x"] + draft_box["width"] / 2,
                                draft_box["y"] + draft_box["height"] / 2)
            page.mouse.move(draft_x, draft_y)
            page.keyboard.down("Space")
            page.mouse.down()
            page.mouse.move(draft_x + 2, draft_y)
            page.mouse.up()
            page.keyboard.up("Space")
            expect(b.locator(".polygon-draft circle:not(.draw-cursor)")).to_have_count(0)
            expect(a.locator(".polygon-draft circle:not(.draw-cursor)")).to_have_count(0)
            expect(a).to_have_attribute("data-active", "true")
            expect(page.get_by_role("dialog")).to_be_hidden()
            expect(focus).to_be_focused()
        page.keyboard.down("Space")
        assert wheel(b_viewport, dy=12)
        page.keyboard.up("Space")
        expect(a.locator(".polygon-draft circle:not(.draw-cursor)")).to_have_count(0)
        expect(a).to_have_attribute("data-active", "true")
        help_key.press("Space")
        expect(page.get_by_role("dialog")).to_be_visible()
        page.keyboard.press("Escape")
        tools(a).get_by_role("button", name="Cancel", exact=True).click()
        activate_field("B")
        tools(b).get_by_role("button", name="Cancel", exact=True).click()
        calibration_input = inspection(b).locator(".calibration input")
        calibration_input.press("Space")
        expect(calibration_input).to_have_value(" ")
        calibration_input.fill("")
        b.get_by_role("button", name="Fit", exact=True).click()
        narrow_help = banner.get_by_role("button", name="Workspace help")
        page.evaluate("window.scrollTo(0, 0)")
        compare_help_box = narrow_help.bounding_box()
        page.get_by_role("button", name="Single field").click()
        expect(banner.get_by_role("button", name="Field B", exact=True)).to_have_attribute("aria-pressed", "true")
        single_help_box = narrow_help.bounding_box()
        brand_box = banner.locator(".brand").bounding_box()
        assert single_help_box == compare_help_box
        assert abs(single_help_box["y"] - brand_box["y"]) <= 4
        assert single_help_box["x"] + single_help_box["width"] >= 378
        page.set_viewport_size({"width": 460, "height": 800})
        setting(page, "Switch to dark theme")
        setting(page, "Switch to light theme")
        setting(page, "EN")
        narrow_help.click()
        expect(page.get_by_role("dialog")).to_be_visible()
        page.keyboard.press("Escape")
        expect(narrow_help).to_be_focused()
        page.set_viewport_size({"width": 1280, "height": 800})
        expect(b.get_by_role("img")).to_be_visible()
        expect(a).to_have_count(0)
        choose(b.get_by_role("button", name="Open another image"), "invalid.tif", b"invalid")
        expect(page.get_by_role("alert")).to_contain_text("Synthetic decode failure")
        expect(b.get_by_role("img")).to_have_attribute("alt", long_name)
        page.get_by_role("button", name="Field A").click()
        expect(a.locator(".zoom-value")).to_have_text("125%")
        expect(a.get_by_role("img")).to_be_visible()
        assert source_view(a) == before_filmstrip_view
        a.locator(".viewport").press("0")
        expect(a.locator(".zoom-value")).to_have_text("100%")

        def image_point(field, x, y, width=160, height=120):
            box = field.get_by_role("img").bounding_box()
            return box["x"] + x * box["width"] / width, box["y"] + y * box["height"] / height

        def draw(field, vertices, expected_geometry=None):
            if field.get_attribute("data-active") != "true":
                activate_field("A" if field == a else "B")
            tools(field).get_by_role("button", name="New polygon").click()
            field.locator(".viewport").scroll_into_view_if_needed()
            if expected_geometry is not None:
                assert image_geometry(field) == expected_geometry
            for x, y in vertices:
                page.mouse.click(*image_point(field, x, y))
                if expected_geometry is not None:
                    assert image_geometry(field) == expected_geometry

        draw(a, [(64, 43)])
        draft_points = viewport.locator(".polygon-draft polyline")
        for button in ("left", "middle"):
            x, y = image_point(a, 64, 43)
            before_pan = image_geometry(a)
            if button == "left":
                page.keyboard.down("Space")
            page.mouse.move(x, y)
            page.mouse.down(button=button)
            page.mouse.move(x + 20, y + 12)
            if button == "left":
                page.keyboard.up("Space")
            page.mouse.up(button=button)
            assert image_geometry(a)["inline"] != before_pan["inline"]
            expect(draft_points).to_have_attribute("points", "64,43")
        page.mouse.click(*image_point(a, 74, 49))
        expect(draft_points).to_have_attribute("points", "64,43 74,49")
        viewport.evaluate("""node => node.addEventListener('pointerdown', event => {
            node.dataset.testPointer = event.pointerId;
        }, { once: true })""")
        x, y = image_point(a, 70, 46)
        page.mouse.move(x, y)
        page.mouse.down(button="middle")
        page.mouse.move(x + 1, y)
        viewport.evaluate("node => node.releasePointerCapture(Number(node.dataset.testPointer))")
        before_release = image_geometry(a)
        page.mouse.move(*image_point(a, 80, 55))
        page.mouse.up(button="middle")
        assert image_geometry(a) == before_release
        viewport.press("Space")
        expect(draft_points).to_have_attribute("points", "64,43 74,49 74,49")
        viewport.press("Escape")
        viewport.press("0")

        def select(field, number):
            return inspection(field).get_by_role("button", name=f"Polygon {number}", exact=True)

        def download(button, filename_pattern):
            if "polygons-" in filename_pattern:
                export_controls(inspector.locator(".pane-inspection"))
            with page.expect_download() as event:
                button.click()
            result = event.value
            assert re.fullmatch(filename_pattern, result.suggested_filename), result.suggested_filename
            assert result.failure() is None
            return result.suggested_filename, result.path().read_bytes()

        def assert_mask(body, width, height, inside):
            assert body.startswith(b"\x89PNG\r\n\x1a\n")
            actual = page.evaluate("""async bytes => {
                const image = await createImageBitmap(new Blob([new Uint8Array(bytes)], {type: 'image/png'}));
                const canvas = document.createElement('canvas');
                canvas.width = image.width;
                canvas.height = image.height;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(image, 0, 0);
                image.close();
                return [canvas.width, canvas.height, Array.from(ctx.getImageData(0, 0, canvas.width, canvas.height).data)];
            }""", list(body))
            expected = []
            for y in range(height):
                for x in range(width):
                    v = 255 if inside(x, y) else 0
                    expected.extend([v, v, v, 255])
            assert actual[:2] == [width, height]
            assert actual[2] == expected, "The downloaded mask differs from the source-pixel fixture"

        csv_a = inspection(a).get_by_role("button", name="Included objects CSV", exact=True)
        export_controls(inspection(a))
        expect(csv_a).to_be_disabled()
        page.keyboard.press("Escape")
        rectangle = [(4, 3), (14, 3), (14, 9), (4, 9)]
        separator = page.get_by_role("separator", name="Inspector width")
        expect(separator).to_have_attribute("aria-valuenow", "270")
        canvas_width = viewport.bounding_box()["width"]
        separator.press("ArrowLeft")
        expect(separator).to_be_focused()
        expect(separator).to_have_attribute("aria-valuenow", "286")
        assert viewport.bounding_box()["width"] == canvas_width - 16
        handle = separator.bounding_box()
        page.mouse.move(handle["x"] + handle["width"] / 2, handle["y"] + 60)
        page.mouse.down()
        page.mouse.move(handle["x"] + handle["width"] / 2 + 16, handle["y"] + 60)
        page.mouse.up()
        expect(separator).to_have_attribute("aria-valuenow", "270")
        inspector_toggle.press("Enter")
        expect(inspector_toggle).to_be_focused()
        expect(inspector).to_be_hidden()
        expect(rail).to_be_visible()
        focus_toggle.press("Space")
        expect(rail).to_be_hidden()
        expect(inspector).to_be_hidden()
        focus_toggle.press("Space")
        expect(focus_toggle).to_be_focused()
        expect(rail).to_be_visible()
        expect(inspector).to_be_hidden()
        inspector_toggle.press("Enter")
        expect(inspector).to_be_visible()
        viewport.evaluate("""node => new Promise(resolve => {
            requestAnimationFrame(() => requestAnimationFrame(resolve));
        })""")
        fit_geometry = image_geometry(a)
        draw(a, rectangle, fit_geometry)
        draft = a.locator(".polygon-draft polyline")
        vertices = draft.get_attribute("points")
        focus_toggle.press("Enter")
        expect(inspector).to_be_hidden()
        page.mouse.click(*image_point(a, 25, 25))
        for key in ("Space", "Backspace", "Enter", "Escape"):
            viewport.press(key)
            expect(draft).to_have_attribute("points", vertices)
        focus_toggle.press("Enter")
        expect(inspector).to_be_visible()
        expect(focus_toggle).to_be_focused()
        expect(draft).to_have_attribute("points", vertices)
        page.wait_for_function("""([width, height]) => {
            const rect = document.querySelector('.viewport img').getBoundingClientRect();
            return rect.width === width && rect.height === height;
        }""", arg=[fit_geometry["width"], fit_geometry["height"]])
        assert image_geometry(a) == fit_geometry
        export_controls(inspection(a))
        expect(csv_a).to_be_disabled()
        page.keyboard.press("Escape")
        a.locator(".viewport").press("Enter")
        assert image_geometry(a) == fit_geometry
        expect(select(a, 1)).to_contain_text("60 px²")
        expect(select(a, 1).locator("xpath=ancestor::li")).to_have_css("box-shadow", "none")
        expect(inspector.locator(".selection-measurement strong")).to_have_text("60 px²")
        calibration_a = inspection(a).get_by_role("textbox", name="Calibration (nm/px)")
        calibration_a.fill("2")
        expect(inspector.locator(".selection-measurement strong")).to_have_text("240 nm²")
        expect(inspector.locator(".selection-measurement").get_by_text("60 pixels", exact=True)).to_be_visible()
        expect(select(a, 1)).to_contain_text("240 nm²")
        total = inspection(a).get_by_role("group", name="Included total", exact=True)
        expect(total.get_by_text("240 nm²", exact=True)).to_be_visible()
        calibration_a.fill("0")
        assert image_geometry(a) == fit_geometry
        expect(inspection(a).get_by_text("Enter a positive finite calibration.")).to_be_visible()
        expect(inspection(a).get_by_text("60 px²", exact=True)).to_have_count(0)
        calibration_a.fill("2")

        a.get_by_role("button", name="Zoom in").click()
        expect(total.get_by_text("240 nm²", exact=True)).to_be_visible()
        expect(a.locator(".polygon-line")).to_have_attribute("points", "4,3 14,3 14,9 4,9")
        viewport.press("ArrowRight")
        panned_geometry = image_geometry(a)
        help_button = banner.get_by_role("button", name="Workspace help")
        dialog = page.get_by_role("dialog", name="Workspace help")
        expect(tools(a).get_by_role("button", name="Commit polygon")).to_have_count(0)
        expect(tools(a).get_by_role("button", name="Cancel", exact=True)).to_have_count(0)
        persistent = [tools(a).get_by_role("button", name=name, exact=True)
                      for name in ("New polygon", "Undo", "Redo", "Show overlay")]
        persistent_boxes = [button.bounding_box() for button in persistent]
        start_polygon, undo_box = persistent_boxes[:2]
        assert 0 <= undo_box["y"] - (start_polygon["y"] + start_polygon["height"]) <= 8
        help_button.press("Enter")
        expect(dialog).to_be_visible()
        assert a.locator("img").evaluate("(img) => img.style.transform") == panned_geometry["inline"]
        page.keyboard.press("Escape")
        expect(dialog).to_be_hidden()
        expect(help_button).to_be_focused()
        draw(a, [(64, 43), (74, 49), (64, 49), (74, 43)], panned_geometry)
        assert [button.bounding_box() for button in persistent] == persistent_boxes
        help_button.press("Enter")
        expect(dialog).to_be_visible()
        page.mouse.click(*image_point(a, 64, 43))
        page.keyboard.press("Escape")
        expect(dialog).to_be_hidden()
        expect(help_button).to_be_focused()
        expect(a.locator(".polygon-draft circle:not(.draw-cursor)")).to_have_count(4)
        assert image_geometry(a) == panned_geometry
        tools(a).get_by_role("button", name="Commit polygon").click()
        assert image_geometry(a) == panned_geometry
        expect(a.get_by_text("Use at least three points and a simple polygon.")).to_be_visible()
        a.locator(".viewport").press("Escape")
        assert image_geometry(a) == panned_geometry
        expect(select(a, 2)).to_have_count(0)
        a.get_by_role("button", name="Fit", exact=True).click()

        draw(a, [(6, 3), (16, 3), (16, 9), (6, 9)])
        tools(a).get_by_role("button", name="Commit polygon").click()
        expect(total.get_by_text("480 nm²", exact=True)).to_be_visible()
        select(a, 1).click()
        a.locator(".viewport").scroll_into_view_if_needed()
        page.mouse.click(*image_point(a, 16, 6))
        expect(select(a, 2)).to_have_attribute("aria-pressed", "true")
        expect(inspector.locator(".selection-measurement")).to_contain_text("Polygon 2")
        select(a, 1).click()
        expect(select(a, 1)).to_have_attribute("aria-pressed", "true")
        a.locator(".viewport").scroll_into_view_if_needed()
        page.mouse.move(*image_point(a, 14, 9))
        page.mouse.down()
        page.mouse.move(*image_point(a, 18, 9), steps=5)
        expect(inspector.locator(".selection-measurement strong")).to_have_text("288 nm²")
        page.mouse.up()
        a.locator(".viewport").press("Control+z")
        expect(total.get_by_text("480 nm²", exact=True)).to_be_visible()
        tools(a).get_by_role("button", name="Redo", exact=True).click()
        expect(inspector.locator(".selection-measurement strong")).to_have_text("288 nm²")
        vertex = a.get_by_role("button", name="Vertex 3", exact=True)
        vertex.press("ArrowLeft")
        expect(inspector.locator(".selection-measurement strong")).to_have_text("276 nm²")
        expect(select(a, 1)).to_contain_text("276 nm²")
        expect(select(a, 2)).to_contain_text("240 nm²")
        a.locator(".viewport").scroll_into_view_if_needed()
        page.mouse.move(*image_point(a, 17, 9))
        page.mouse.down()
        page.mouse.move(*image_point(a, 2, 3), steps=5)
        page.mouse.up()
        expect(a.get_by_text("Use at least three points and a simple polygon.")).to_be_visible()
        expect(inspector.locator(".selection-measurement strong")).to_have_text("276 nm²")

        viewport = a.locator(".viewport")
        viewport.focus()
        # Place vertex 3 two source pixels below the keyboard clipping threshold.
        view_top = viewport.bounding_box()["y"]
        handle = vertex.bounding_box()
        scale = image_geometry(a)["height"] / 120
        assert wheel(viewport, dy=handle["y"] + handle["height"] / 2 - (view_top + 8 + 2 * scale))
        clipped_vertex = a.locator('.vertex[data-vertex="0"]')
        assert clipped_vertex.bounding_box()["y"] < viewport.bounding_box()["y"]
        page.keyboard.press("Tab")
        expect(vertex).to_be_focused()

        # Visible handles still move, but an arrow must not move one into the clip.
        page.keyboard.press("ArrowUp")
        expect(vertex).to_have_attribute("cy", "8")
        page.keyboard.press("ArrowUp")
        expect(vertex).to_have_attribute("cy", "7")
        page.keyboard.press("ArrowUp")
        expect(vertex).to_have_attribute("cy", "7")
        page.keyboard.press("Control+z")
        page.keyboard.press("Control+z")
        expect(vertex).to_have_attribute("cy", "9")

        # Cursor-anchored zoom clips the focused handle without clicking elsewhere.
        box = viewport.bounding_box()
        page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] * 0.75)
        page.mouse.wheel(0, -200)
        expect(a.locator(".zoom-value")).not_to_have_text("100%")
        expect(viewport).to_be_focused()
        hidden = a.locator('.vertex[data-vertex="2"]')
        assert hidden.bounding_box()["y"] + hidden.bounding_box()["height"] < viewport.bounding_box()["y"]
        hidden.dispatch_event("keydown", {"key": "ArrowLeft"})
        expect(hidden).to_have_attribute("cx", "17")
        viewport.press("0")

        first_row = inspection(a).get_by_role("group", name="Polygon 1", exact=True)
        select(a, 1).click()
        eye = first_row.get_by_role("button", name="Show Polygon 1", exact=True)
        eye.click()
        expect(eye).to_have_attribute("aria-pressed", "false")
        expect(a.locator('.polygon-hit[data-outline="1"]')).to_have_count(0)
        expect(a.locator(".vertex")).to_have_count(0)
        viewport.press("Delete")
        expect(select(a, 1)).to_be_visible()
        actions = first_row.get_by_role("button", name="Actions for Polygon 1")
        actions.press("Enter")
        menu = first_row.get_by_role("group", name="Actions for Polygon 1")
        expect(menu).to_be_in_viewport(ratio=1)
        menu.get_by_role("button", name="Delete").press("Delete")
        expect(select(a, 1)).to_be_visible()
        page.keyboard.press("Escape")
        expect(actions).to_be_focused()
        activate_field("B")
        activate_field("A")
        expect(eye).to_have_attribute("aria-pressed", "false")
        eye.click()
        tools(a).get_by_role("button", name="New polygon", exact=True).click()
        viewport.press("Delete")
        tools(a).get_by_role("button", name="Cancel", exact=True).click()
        expect(select(a, 1)).to_be_visible()
        calibration_a.press("Delete")
        calibration_a.fill("2")
        expect(select(a, 1)).to_be_visible()
        viewport.press("Delete")
        expect(select(a, 1)).to_have_count(0)
        viewport.press("Control+z")
        expect(select(a, 1)).to_be_visible()
        select(a, 2).click()
        object_action(first_row, "Exclude")
        expect(first_row.get_by_text("Excluded", exact=True)).to_be_visible()
        expect(select(a, 1)).to_contain_text("276 nm²")
        expect(total.get_by_text("240 nm²", exact=True)).to_be_visible()
        object_action(first_row, "Delete")
        expect(select(a, 1)).to_have_count(0)
        tools(a).get_by_role("button", name="Undo", exact=True).click()
        expect(first_row.get_by_text("Excluded", exact=True)).to_be_visible()
        overlay_button = tools(a).get_by_role("button", name="Show overlay")
        overlay_button.click()
        expect(a.locator(".polygon-overlay")).to_have_count(0)
        expect(select(a, 1)).to_be_visible()
        overlay_button.click()
        expect(a.locator(".polygon-overlay")).to_be_visible()

        draw(a, [(8, 4), (12, 4), (8, 8)])
        tools(a).get_by_role("button", name="Commit polygon").click()
        expect(inspection(a).locator(".selection-measurement strong")).to_have_text("40 nm²")
        expect(total.get_by_text("280 nm²", exact=True)).to_be_visible()
        a.get_by_role("button", name="Zoom in").click()
        overlay_button.click()

        csv_name = r"microseg-A-polygons-[a-f0-9-]+\.csv"
        header = b"schema_version,polygon_id,pixel_count,pixel_area_unit,calibrated_area,calibrated_area_unit,scale_nm_per_px\r\n"
        first_csv, body = download(csv_a, csv_name)
        assert body == header + b"1,2,60,px^2,240,nm^2,2\r\n1,3,10,px^2,40,nm^2,2\r\n"
        exports_a = inspection(a).locator("#exports-A")
        for value in ["", "=1+1", "1e308", "1e-308"]:
            assert exports_a.evaluate("node => node.matches(':popover-open')")
            calibration_a.fill(value)
            assert not exports_a.evaluate("node => node.matches(':popover-open')")
            assert calibration_a.evaluate("node => node === document.activeElement")
            name, body = download(csv_a, csv_name)
            assert name != first_csv
            assert body == header + b"1,2,60,px^2,,,\r\n1,3,10,px^2,,,\r\n"
        calibration_a.fill("2")

        mask_a3 = export_controls(inspection(a)).get_by_role("button", name="Download mask PNG for Polygon 3", exact=True)
        page.evaluate("""() => {
            window.originalToBlob = HTMLCanvasElement.prototype.toBlob;
            HTMLCanvasElement.prototype.toBlob = callback => callback(null);
        }""")
        mask_a3.click()
        expect(inspection(a).get_by_role("alert")).to_contain_text("Could not prepare the download.")
        page.evaluate("""() => {
            HTMLCanvasElement.prototype.toBlob = window.originalToBlob;
            delete window.originalToBlob;
        }""")
        mask_name = r"microseg-A-polygon-3-mask-[a-f0-9-]+\.png"
        first_mask, body = download(mask_a3, mask_name)
        expect(inspection(a).get_by_role("alert")).to_have_count(0)
        assert_mask(body, 160, 120, lambda x, y: x >= 8 and y >= 4 and x + y <= 15)
        second_mask, _ = download(mask_a3, mask_name)
        assert first_mask != second_mask
        select(a, 1).click()
        mask_a1 = export_controls(inspection(a)).get_by_role("button", name="Download mask PNG for Polygon 1", exact=True)
        _, body = download(mask_a1, r"microseg-A-polygon-1-mask-[a-f0-9-]+\.png")
        assert_mask(body, 160, 120, lambda x, y: 3 <= y < 9 and 4 <= x and x + 0.5 <= 14 + (y - 2.5) / 2)
        select(a, 2).click()
        mask_a2 = export_controls(inspection(a)).get_by_role("button", name="Download mask PNG for Polygon 2", exact=True)
        _, body = download(mask_a2, r"microseg-A-polygon-2-mask-[a-f0-9-]+\.png")
        assert_mask(body, 160, 120, lambda x, y: 6 <= x < 16 and 3 <= y < 9)
        select(a, 3).click()

        page.set_viewport_size({"width": 390, "height": 750})
        page.get_by_role("button", name="Field comparison").click()
        # Wait for the viewers' ResizeObservers to apply the stacked Fit scales.
        page.wait_for_function("""() => [...document.querySelectorAll('.compare .viewport img')].length === 2 &&
            [...document.querySelectorAll('.compare .viewport img')].every(img => {
                const { clientWidth, clientHeight } = img.parentElement;
                const fit = Math.min(clientWidth / img.naturalWidth, clientHeight / img.naturalHeight);
                const zoom = parseFloat(img.closest('.pane').querySelector('.zoom-value').textContent) / 100;
                return Math.abs(img.getBoundingClientRect().height - img.naturalHeight * fit * zoom) < 0.1;
            })""")
        split_geometry = (image_geometry(a), image_geometry(b))
        setting(page, "Switch to dark theme")
        assert (image_geometry(a), image_geometry(b)) == split_geometry
        page.get_by_role("button", name="Field B").click()
        expect(b).to_have_attribute("data-active", "true")
        expect(inspector).to_have_count(1)
        expect(inspection(a)).to_have_count(0)
        expect(inspection(b)).to_be_visible()
        assert (image_geometry(a), image_geometry(b)) == split_geometry
        expect(b.get_by_role("img")).to_be_visible()
        assert b.locator(".filename").evaluate("node => node.scrollWidth > node.clientWidth")
        assert b.locator(".viewport").bounding_box()["height"] == 255
        badge = b.locator(".pane-badge")
        active_colors = badge.evaluate("""badge => {
            const pane = badge.closest('.pane');
            return [getComputedStyle(badge).backgroundColor,
                getComputedStyle(pane, '::after').borderTopColor, getComputedStyle(pane).getPropertyValue('--focus').trim()];
        }""")
        assert active_colors[0] == active_colors[1] == "rgb(138, 183, 255)"
        assert active_colors[2] == "#a8c8ff"
        draw(a, [(64, 43)])
        assert (image_geometry(a), image_geometry(b)) == split_geometry
        details = inspector.locator(".inspector-content")
        # Force real overflow even with compact rows, without resizing the views.
        scroll_fixture = page.add_style_tag(content=".inspector-content { max-height: 110px; }")
        warning = a.get_by_role("alert").filter(has_text="Use at least three points and a simple polygon.")
        def scroll_details_to_bottom():
            assert details.evaluate("""node => {
                node.scrollTop = node.scrollHeight;
                return node.scrollTop > 0 && node.scrollTop === node.scrollHeight - node.clientHeight;
            }""")

        def in_details_scrollport(message):
            return message.evaluate("""node => {
                const port = node.closest('.pane-details');
                const clip = port.getBoundingClientRect();
                const rect = node.getBoundingClientRect();
                const top = clip.top + port.clientTop;
                const left = clip.left + port.clientLeft;
                return rect.top >= top && rect.bottom <= top + port.clientHeight &&
                    rect.left >= left && rect.right <= left + port.clientWidth;
            }""")

        for _ in range(2):
            scroll_details_to_bottom()
            client_rects = (a.get_by_role("img").bounding_box(), b.get_by_role("img").bounding_box())
            tools(a).get_by_role("button", name="Commit polygon").click()
            assert in_details_scrollport(warning)
            assert (a.get_by_role("img").bounding_box(), b.get_by_role("img").bounding_box()) == client_rects
            assert (image_geometry(a), image_geometry(b)) == split_geometry
        tools(a).get_by_role("button", name="Cancel", exact=True).click()
        assert (image_geometry(a), image_geometry(b)) == split_geometry
        page.get_by_role("button", name="Field B").click()
        assert page.evaluate("document.documentElement.scrollWidth") == 390
        expect(select(b, 1)).to_have_count(0)
        calibration_b = inspection(b).get_by_role("textbox", name="Calibration (nm/px)")
        expect(calibration_b).to_have_value("")
        tools(b).get_by_role("button", name="New polygon").click()
        keyboard = b.locator(".viewport")
        keyboard.press("Space")
        draft_points = b.locator(".polygon-draft polyline")
        first_point = draft_points.get_attribute("points")
        narrow_geometry = (image_geometry(a), image_geometry(b))
        for _ in range(2):
            help_button.press("Enter")
            expect(dialog).to_be_visible()
            expect(dialog.get_by_role("heading", level=3)).to_have_count(4)
            dialog.get_by_role("heading", name="Polygon editing").click()
            page.keyboard.press("Escape")
            expect(dialog).to_be_hidden()
            expect(help_button).to_be_focused()
            expect(keyboard).to_have_attribute("data-drawing", "true")
            expect(draft_points).to_have_attribute("points", first_point)
            assert (image_geometry(a), image_geometry(b)) == narrow_geometry
        keyboard.press("Shift+ArrowRight")
        keyboard.press("Space")
        for _ in range(6):
            keyboard.press("ArrowDown")
        keyboard.press("Space")
        keyboard.press("Shift+ArrowLeft")
        keyboard.press("Space")
        keyboard.press("Enter")
        calibration_b.fill("3")
        expect(inspection(b).locator(".selection-measurement strong")).to_have_text("540 nm²")
        expect(inspection(b).get_by_role("group", name="Included total", exact=True)
               .get_by_text("540 nm²", exact=True)).to_be_visible()
        _, body = download(inspection(b).get_by_role("button", name="Included objects CSV", exact=True),
                           r"microseg-B-polygons-[a-f0-9-]+\.csv")
        assert body == header + b"1,1,60,px^2,540,nm^2,3\r\n"
        expect(inspection(b).get_by_role("group", name="Export", exact=True)).to_be_in_viewport(ratio=1)
        _, body = download(export_controls(inspection(b)).get_by_role("button", name="Download mask PNG for Polygon 1", exact=True),
                           r"microseg-B-polygon-1-mask-[a-f0-9-]+\.png")
        assert_mask(body, 96, 144, lambda x, y: 48 <= x < 58 and 72 <= y < 78)
        b.get_by_role("button", name="Zoom in").click()
        expect(b.locator(".zoom-value")).to_have_text("125%")
        b.locator(".viewport").press("ArrowLeft")
        b_zoomed_geometry = image_geometry(b)
        choose(b.get_by_role("button", name="Open another image"), "invalid.tif", b"invalid")
        expect(page.get_by_role("alert")).to_contain_text("Synthetic decode failure")
        expect(inspection(b).locator(".selection-measurement strong")).to_have_text("540 nm²")
        expect(inspection(b).get_by_role("group", name="Included total", exact=True)
               .get_by_text("540 nm²", exact=True)).to_be_visible()
        expect(tools(b).get_by_role("button", name="Undo", exact=True)).to_be_enabled()
        assert image_geometry(b) == b_zoomed_geometry
        expect(b.locator(".zoom-value")).to_have_text("125%")
        page.get_by_role("button", name="Field A", exact=True).press("Enter")
        b_polygon = b.locator(".polygon-line")
        b.get_by_role("button", name="Load edits").focus()
        page.keyboard.press("Tab")
        expect(b_viewport).to_be_focused()
        page.keyboard.press("Control+z")
        page.keyboard.press("Delete")
        expect(b_polygon).to_have_count(1)
        expect(a).to_have_attribute("data-active", "true")
        b_save = b.get_by_role("button", name="Save edits")
        b_load = b.get_by_role("button", name="Load edits")
        _, b_sidecar = download(b_save, r"microseg-session-v1-[a-f0-9-]+\.json")
        assert json.loads(b_sidecar)["image"]["sha256"] == hashlib.sha256(source_b).hexdigest()
        activate_field("B")
        tools(b).get_by_role("button", name="New polygon").click()
        b_viewport.scroll_into_view_if_needed()
        feedback = b.get_by_text("Session download requested.", exact=True)
        feedback_box = feedback.bounding_box()
        image_box = b.get_by_role("img").bounding_box()
        x = image_box["x"] + image_box["width"] / 2
        y = feedback_box["y"] + feedback_box["height"] / 2
        assert image_box["y"] < y < image_box["y"] + image_box["height"]
        before_click = image_geometry(b)
        page.mouse.click(x, y)
        expect(b.locator(".polygon-draft circle:not(.draw-cursor)")).to_have_count(1)
        assert image_geometry(b) == before_click
        tools(b).get_by_role("button", name="Cancel", exact=True).click()
        activate_field("A")
        expect(a).to_have_attribute("data-active", "true")
        draw(a, [(64, 43)])
        tools(a).get_by_role("button", name="Commit polygon").click()
        foreign_warning = a.get_by_role("alert").filter(has_text="different original image")
        # Match A's dimensions while keeping B's different original hash.
        foreign_session = json.loads(b_sidecar)
        foreign_session["image"].update(width=160, height=120)
        foreign_sidecar = json.dumps(foreign_session).encode()
        file_geometry = (image_geometry(a), image_geometry(b))
        for _ in range(2):
            hold_digest()
            choose(a.get_by_role("button", name="Load edits"), "foreign.json", foreign_sidecar)
            wait_for_digest()
            scroll_details_to_bottom()
            client_rects = (a.get_by_role("img").bounding_box(), b.get_by_role("img").bounding_box())
            release_digest()
            expect(foreign_warning).to_be_attached()
            assert in_details_scrollport(foreign_warning), "File warning is clipped after scrolling the details"
            assert in_details_scrollport(warning), "File warning obscures the existing polygon warning"
            assert (a.get_by_role("img").bounding_box(), b.get_by_role("img").bounding_box()) == client_rects
            assert (image_geometry(a), image_geometry(b)) == file_geometry
        details.evaluate("node => { node.scrollTop = 20; }")
        details_scroll = details.evaluate("node => node.scrollTop")
        assert details_scroll > 0
        a.locator(".viewport").press("ArrowRight")
        expect(warning).to_be_attached()
        expect(details).to_have_js_property("scrollTop", details_scroll)
        scroll_fixture.evaluate("node => node.remove()")
        tools(a).get_by_role("button", name="Cancel", exact=True).click()
        expect(calibration_a).to_have_value("2")
        activate_field("B")
        expect(calibration_b).to_have_value("3")
        expect(inspection(b).locator(".selection-measurement strong")).to_have_text("540 nm²")
        expect(inspection(b).get_by_role("group", name="Included total", exact=True)
               .get_by_text("540 nm²", exact=True)).to_be_visible()
        with page.expect_file_chooser() as chooser:
            b_load.click()
        chooser.value.element.dispatch_event("cancel")
        expect(b_load).to_be_enabled()
        load_prompts = []

        def accept_b_load(dialog):
            load_prompts.append(dialog.message)
            dialog.accept()

        hold_digest()
        choose(b_load, "b-edits.json", b_sidecar)
        wait_for_digest()
        page.get_by_role("button", name="Field B", exact=True).press("Enter")
        page.get_by_role("button", name="Field A", exact=True).press("Enter")
        page.once("dialog", accept_b_load)
        release_digest()
        expect(b.get_by_role("status")).to_have_text("Session loaded.")
        expect(a).to_have_attribute("data-active", "true")
        expect(calibration_a).to_have_value("2")
        activate_field("B")
        assert load_prompts == [
            f"Field B ({long_name})\n\nDiscard unsaved edits and any polygon draft and load this session?"
        ]
        expect(inspection(b).locator(".selection-measurement strong")).to_have_text("540 nm²")
        expect(inspection(b).get_by_role("group", name="Included total", exact=True)
               .get_by_text("540 nm²", exact=True)).to_be_visible()
        # Make B dirty again while leaving A selected for the file action.
        calibration_b.fill("4")
        page.get_by_role("button", name="Field A", exact=True).press("Enter")
        replacement = b.get_by_role("button", name="Open another image")
        with page.expect_file_chooser() as chooser:
            replacement.click()
        chooser.value.element.dispatch_event("cancel")
        expect(b.get_by_role("img")).to_have_attribute("alt", long_name)
        hold_preview()
        with page.expect_file_chooser() as chooser:
            replacement.click()
        page.get_by_role("button", name="Field B", exact=True).press("Enter")
        page.get_by_role("button", name="Field A", exact=True).press("Enter")
        chooser.value.set_files({"name": "=1+1,synthetic-a.png", "mimeType": "image/png", "buffer": source_a})
        page.wait_for_function("typeof window.releasePreview === 'function'")
        page.get_by_role("button", name="Field B", exact=True).press("Enter")
        page.get_by_role("button", name="Field A", exact=True).press("Enter")
        setting(page, "JA")
        banner.get_by_role("button", name="設定").press("Enter")
        expect(banner.get_by_role("button", name="ライトモードに切り替え")).to_be_visible()
        page.keyboard.press("Escape")
        replacement_prompts = []

        def accept_replacement(dialog):
            replacement_prompts.append(dialog.message)
            dialog.accept()

        page.once("dialog", accept_replacement)
        page.evaluate("window.releasePreview()")
        expect(page.get_by_role("region", name="視野 B", exact=True).get_by_role("img")).to_have_attribute(
            "alt", "=1+1,synthetic-a.png"
        )
        assert replacement_prompts == [
            f"視野 B（{long_name}）\n\n未保存の編集や作図中のポリゴンを破棄して、別の画像を開きますか？"
        ]
        setting(page, "EN")
        expect(b.get_by_role("img")).to_have_js_property("naturalWidth", 160)
        expect(b.locator(".zoom-value")).to_have_text("100%")
        expect(a).to_have_attribute("data-active", "true")
        activate_field("B")
        expect(select(b, 1)).to_have_count(0)
        expect(calibration_b).to_have_value("")
        expect(tools(b).get_by_role("button", name="Undo", exact=True)).to_be_disabled()
        activate_field("A")
        expect(calibration_a).to_have_value("2")
        expect(select(a, 2)).to_be_visible()
        expect(a).to_have_attribute("data-active", "true")
        page.get_by_role("button", name="Field B", exact=True).click()
        setting(page, "JA")
        japanese_b = page.get_by_role("region", name="視野 B", exact=True)
        japanese_help = banner.get_by_role("button", name="操作ヘルプ")
        japanese_help.press("Enter")
        japanese_dialog = page.get_by_role("dialog", name="操作ヘルプ")
        expect(japanese_dialog).to_be_visible()
        expect(japanese_dialog.get_by_role("combobox", name="スクロール入力").locator("option")).to_have_text(
            ["自動", "マウス", "トラックパッド"]
        )
        expect(japanese_dialog.get_by_role("heading", level=3)).to_have_text(
            ["視野とファイル", "移動と拡大・縮小", "ポリゴンの編集", "マスク候補とブラシ"]
        )
        page.get_by_role("button", name="閉じる", exact=True).click()
        expect(japanese_help).to_be_focused()
        expect(japanese_b.locator(".pane-badge")).to_have_text("B")
        expect(japanese_b).to_have_attribute("data-active", "true")
        replace_ja = japanese_b.get_by_role("button", name="別の画像を開く")
        expect(replace_ja).to_have_attribute("title", "別の画像を開く")
        page.keyboard.press("Tab")
        replace_ja.focus()
        expect(replace_ja).to_be_focused()
        assert_tooltip("別の画像を開く")
        setting(page, "ライトモードに切り替え")
        settings = page.get_by_role("button", name="設定", exact=True)
        settings.press("Enter")
        expect(page.get_by_role("button", name="ダークモードに切り替え")).to_be_visible()
        page.keyboard.press("Escape")
        expect(settings).to_be_focused()
        expect(tools("B").get_by_role("button", name="ポリゴンを追加")).to_be_visible()
        expect(export_controls(inspection("B"), "エクスポート").get_by_role("button", name="集計対象の CSV", exact=True)).to_be_disabled()
        japanese_a = page.get_by_role("region", name="視野 A", exact=True)
        expect(japanese_a.locator(".pane-badge")).to_have_text("A")
        page.get_by_role("button", name="視野 A", exact=True).click()
        expect(export_controls(inspection("A"), "エクスポート").get_by_role("button", name="集計対象の CSV", exact=True)).to_be_enabled()
        expect(inspection("A").get_by_role("button", name="ポリゴン 3 のマスク PNG をダウンロード", exact=True)).to_be_enabled()
        assert page.evaluate("document.documentElement.scrollWidth") == 390
        save_ja = japanese_b.get_by_role("button", name="編集内容を保存", exact=True)
        load_ja = japanese_b.get_by_role("button", name="編集内容を読み込む", exact=True)
        expect(save_ja).to_be_visible()
        expect(load_ja).to_be_visible()
        setting(page, "EN")
        page.set_viewport_size({"width": 1280, "height": 800})
        page.get_by_role("button", name="Field A", exact=True).click()
        save = a.get_by_role("button", name="Save edits", exact=True)
        load = a.get_by_role("button", name="Load edits", exact=True)
        select(a, 1).click()
        save_names = []
        for _ in range(2):
            with page.expect_download() as download:
                save.click()
            save_names.append(download.value.suggested_filename)
            sidecar = download.value.path().read_bytes()
        assert save_names[0] != save_names[1]
        assert all(name.startswith("microseg-session-v1-") and name.endswith(".json") for name in save_names)
        payload = json.loads(sidecar)
        assert payload["image"]["sha256"] == hashlib.sha256(source_a).hexdigest()
        assert b"synthetic-a.png" not in sidecar and TOKEN.encode() not in sidecar

        def load_json(body):
            with page.expect_file_chooser() as chooser:
                load.click()
            chooser.value.set_files({"name": "session.json", "mimeType": "application/json", "buffer": body})

        # Chromium denies downloads in this context. The application can only
        # observe that it requested the download.
        blocked = browser.new_context(accept_downloads=False)
        blocked.route("**/*", fulfill)
        blocked_page = blocked.new_page()
        blocked_page.set_default_timeout(5000)
        blocked_page.goto(f"{ORIGIN}/#token={TOKEN}")
        setting(blocked_page, "EN")
        with blocked_page.expect_file_chooser() as chooser:
            blocked_page.get_by_role("button", name="Open image", exact=True).click()
        chooser.value.set_files({"name": "blocked-original.png", "mimeType": "image/png", "buffer": source_a})
        blocked_calibration = blocked_page.get_by_role("textbox", name="Calibration (nm/px)")
        blocked_calibration.fill("11")
        with blocked_page.expect_download() as canceled:
            blocked_page.get_by_role("button", name="Save edits", exact=True).click()
        assert canceled.value.failure() is not None
        assert blocked_page.evaluate("window.dispatchEvent(new Event('beforeunload', { cancelable: true }))") is False
        expect(blocked_page.get_by_role("status")).to_have_text("Session download requested.")
        setting(blocked_page, "JA")
        expect(blocked_page.get_by_role("status")).to_have_text("セッションのダウンロードを要求しました。")
        setting(blocked_page, "EN")

        blocked_page.once("dialog", lambda dialog: dialog.dismiss())
        with blocked_page.expect_file_chooser() as chooser:
            blocked_page.get_by_role("button", name="Load edits", exact=True).click()
        chooser.value.set_files({"name": "session.json", "mimeType": "application/json", "buffer": sidecar})
        expect(blocked_page.get_by_role("status")).to_have_text("Session load canceled.")
        expect(blocked_calibration).to_have_value("11")

        blocked_page.once("dialog", lambda dialog: dialog.dismiss())
        with blocked_page.expect_file_chooser() as chooser:
            blocked_page.get_by_role("button", name="Open another image", exact=True).click()
        chooser.value.set_files({"name": "blocked-replacement.png", "mimeType": "image/png", "buffer": same_size})
        expect(blocked_page.get_by_role("status")).to_have_text("Image replacement canceled.")
        expect(blocked_calibration).to_have_value("11")
        expect(blocked_page.get_by_role("img")).to_have_attribute("alt", "blocked-original.png")
        blocked.close()

        unload_dialogs = []

        def accept_reload(dialog):
            unload_dialogs.append(dialog.type)
            dialog.accept()

        page.once("dialog", accept_reload)
        page.reload()
        assert unload_dialogs == ["beforeunload"]
        setting(page, "EN")
        choose(a.get_by_role("button", name="Open image"), "renamed-original.png", source_a)
        load_json(sidecar)
        expect(page.get_by_role("status")).to_have_text("Session loaded.")
        expect(calibration_a).to_have_value("2")
        expect(select(a, 1)).to_have_attribute("aria-pressed", "true")
        expect(first_row.get_by_text("Excluded", exact=True)).to_be_visible()
        expect(a.locator(".polygon-line").first).to_have_attribute("points", "4,3 14,3 17,9 4,9")
        expect(total.get_by_text("280 nm²", exact=True)).to_be_visible()
        expect(select(a, 3)).to_be_visible()
        expect(tools(a).get_by_role("button", name="Undo", exact=True)).to_be_disabled()

        draw(a, [(24, 23), (34, 23), (34, 29), (24, 29)])
        expect(a.locator(".polygon-draft circle:not(.draw-cursor)")).to_have_count(4)
        save.click()
        expect(page.get_by_role("alert")).to_contain_text("Finish or cancel")
        load_json(b"{")
        expect(page.get_by_role("alert")).to_contain_text("invalid")
        expect(a.locator(".polygon-draft circle:not(.draw-cursor)")).to_have_count(4)
        page.once("dialog", lambda dialog: dialog.dismiss())
        load_json(sidecar)
        expect(page.get_by_role("status")).to_have_text("Session load canceled.")
        expect(a.locator(".polygon-draft circle:not(.draw-cursor)")).to_have_count(4)
        page.once("dialog", lambda dialog: dialog.accept())
        load_json(sidecar)
        expect(page.get_by_role("status")).to_have_text("Session loaded.")
        expect(a.locator(".polygon-draft")).to_have_count(0)
        draw(a, [(24, 23), (34, 23), (34, 29), (24, 29)])
        tools(a).get_by_role("button", name="Commit polygon").click()
        expect(select(a, 4)).to_have_attribute("aria-pressed", "true")

        conflict = page.get_by_text("The image or edits changed. The session operation was canceled.", exact=True)
        hold_digest()
        load_json(sidecar)
        wait_for_digest()
        calibration_a.fill("8")
        release_digest()
        expect(conflict).to_be_visible()
        expect(calibration_a).to_have_value("8")
        expect(select(a, 4)).to_be_visible()

        downloads = []
        page.on("download", lambda event: downloads.append(event.suggested_filename))
        hold_digest()
        save.click()
        wait_for_digest()
        calibration_a.fill("9")
        release_digest()
        expect(conflict).to_be_visible()
        assert downloads == []

        hold_digest()
        page.get_by_role("button", name="Field comparison").click()
        load_json(sidecar)
        wait_for_digest()
        page.get_by_role("button", name="Field B", exact=True).click()
        page.once("dialog", lambda dialog: dialog.dismiss())
        release_digest()
        page.get_by_role("button", name="Field A", exact=True).click()
        expect(a.get_by_role("status")).to_have_text("Session load canceled.")
        expect(calibration_a).to_have_value("9")
        page.get_by_role("button", name="Single field").click()

        with page.expect_file_chooser() as canceled_chooser:
            load.click()
        canceled_chooser.value.element.dispatch_event("cancel")
        expect(load).to_be_enabled()

        hold_preview()
        choose(a.get_by_role("button", name="Open another image"), "stale-replacement.png", same_size)
        page.wait_for_function("typeof window.releasePreview === 'function'")
        draw(a, [(40, 40), (50, 40), (50, 46)])
        page.evaluate("window.releasePreview()")
        expect(page.get_by_text("The image or edits changed. Image replacement was canceled.", exact=True)).to_be_visible()
        expect(a.get_by_role("img")).to_have_attribute("alt", "renamed-original.png")
        expect(a.locator(".polygon-draft circle:not(.draw-cursor)")).to_have_count(3)
        page.once("dialog", lambda dialog: dialog.dismiss())
        choose(a.get_by_role("button", name="Open another image"), "canceled.png", same_size)
        expect(page.get_by_text("Image replacement canceled.", exact=True)).to_be_visible()
        expect(a.get_by_role("img")).to_have_attribute("alt", "renamed-original.png")
        expect(a.locator(".polygon-draft circle:not(.draw-cursor)")).to_have_count(3)
        tools(a).get_by_role("button", name="Cancel", exact=True).click()

        hold_digest()
        load_json(sidecar)
        wait_for_digest()
        page.once("dialog", lambda dialog: dialog.accept())
        choose(a.get_by_role("button", name="Open another image"), "same-size.png", same_size)
        expect(a.get_by_role("img")).to_have_attribute("alt", "same-size.png")
        release_digest()
        expect(conflict).to_be_visible()
        expect(select(a, 1)).to_have_count(0)
        calibration_a.fill("7")
        load_json(sidecar)
        expect(page.get_by_role("alert")).to_contain_text("different original image")
        expect(calibration_a).to_have_value("7")
        assert page.evaluate("Object.fromEntries(Object.entries(localStorage))") == {
            "microseg.ui.v1.wheelMode": "auto",
            "microseg.ui.v1.theme": "light",
            "microseg.ui.v1.lang": "en",
        }
        assert page.evaluate("sessionStorage.length") == 1
        assert requests == [
            source_a, source_b, b"invalid", b"invalid", source_a,
            source_a, same_size, source_a, same_size, same_size, same_size,
        ]
        # Picking an outline activates its pane and selects the particle in one click.
        page.get_by_role("button", name="Field comparison").click()
        choose(b.get_by_role("button", name="Open image"), "outline-selection.png", same_size)
        expect(b.get_by_role("img")).to_have_js_property("naturalWidth", 160)
        activate_field("B")
        b_viewport.press("0")
        draw(b, [(20, 20), (30, 20), (30, 26), (20, 26)])
        b_viewport.press("Enter")
        draw(b, [(40, 40), (50, 40), (50, 50), (40, 50)])
        b_viewport.press("Enter")
        selection = inspector.locator(".selection-measurement")
        expect(selection).to_contain_text("Polygon 2")
        outlines = b.locator(".polygon-line").evaluate_all("nodes => nodes.map(node => node.getAttribute('points'))")
        activate_field("A")
        page.mouse.click(*image_point(b, 25, 20))
        expect(b).to_have_attribute("data-active", "true")
        expect(select(b, 1)).to_have_attribute("aria-pressed", "true")
        expect(selection).to_contain_text("60 px²")

        focus_toggle.click()
        activate_field("A")
        page.mouse.click(*image_point(b, 45, 40))
        expect(b).to_have_attribute("data-active", "true")
        focus_toggle.click()
        expect(select(b, 1)).to_have_attribute("aria-pressed", "true")

        inspector_toggle.click()
        activate_field("A")
        page.mouse.click(*image_point(b, 45, 40))
        expect(b).to_have_attribute("data-active", "true")
        inspector_toggle.click()
        expect(select(b, 2)).to_have_attribute("aria-pressed", "true")
        expect(selection).to_contain_text("100 px²")
        assert b.locator(".polygon-line").evaluate_all("nodes => nodes.map(node => node.getAttribute('points'))") == outlines
        filmstrip_presentation(page, same_size)
        filmstrip_transition_focus(page, same_size)
        desktop_filmstrip(page, same_size)
        filmstrip(page, source_a, source_b, same_size)
        sticky_toolbar(page, same_size)
        compare_keyboard_focus(page, same_size)
        popover_keyboard(page, source_a)
        delete_menu_focus(page, same_size)
        assert not errors, errors
        browser.close()
    print("Viewer browser smoke passed")


def source_view(field):
    return field.get_by_role("img").evaluate("""img => {
        const rect = img.getBoundingClientRect();
        const view = img.parentElement.getBoundingClientRect();
        const zoom = parseFloat(img.closest('.pane').querySelector('.zoom-value').textContent) / 100;
        const scale = rect.width / img.naturalWidth / zoom;
        return [zoom, (rect.x + (rect.width - view.width) / 2 - view.x) / scale,
                      (rect.y + (rect.height - view.height) / 2 - view.y) / scale]
            .map(value => Number(value.toFixed(3)));
    }""")


def filmstrip_presentation(page, source):
    page.set_viewport_size({"width": 1280, "height": 800})
    page.goto(f"{ORIGIN}/?presentation#token={TOKEN}")
    setting(page, "EN")
    banner = page.get_by_role("banner")
    add = banner.get_by_role("button", name="Add images", exact=True)
    ab = banner.get_by_role("group", name="Field", exact=True)
    strip = page.get_by_role("region", name="Filmstrip", exact=True)

    def add_images(*names):
        with page.expect_file_chooser() as chooser:
            add.click()
        chooser.value.set_files([{"name": name, "mimeType": "image/png", "buffer": source} for name in names])

    expect(ab).to_have_count(0)
    add_images("duplicate.png", "duplicate.png")
    thumbnails = strip.get_by_role("button")
    expect(thumbnails).to_have_count(2)
    expect(ab.get_by_role("button")).to_have_count(2)
    a_label, b_label = [thumb.get_attribute("aria-label") for thumb in (thumbnails.nth(0), thumbnails.nth(1))]
    assert a_label != b_label and all("duplicate.png" in label for label in (a_label, b_label))

    add_images("third.png")
    third = strip.get_by_role("button", name="third.png", exact=True)
    expect(thumbnails).to_have_count(3)
    expect(ab).to_have_count(0)
    third.press("Enter")
    expect(third).to_have_attribute("aria-pressed", "true")
    expect(third).to_have_attribute("aria-description", "Active")
    expect(third).to_have_css("border-top-width", "2px")
    expect(thumbnails.first).to_have_css("border-top-width", "1px")
    expect(strip.locator(".filmstrip-marker")).to_have_count(0)

    banner.get_by_role("button", name="Close active image", exact=True).click()
    expect(thumbnails).to_have_count(2)
    expect(ab.get_by_role("button", name="Field A", exact=True)).to_have_attribute("aria-pressed", "true")
    ab.get_by_role("button", name="Field B", exact=True).press("Enter")
    expect(strip.get_by_role("button", name=b_label, exact=True)).to_have_attribute("aria-pressed", "true")

    banner.get_by_role("button", name="Field comparison", exact=True).click()
    expect(ab).to_have_count(0)
    active = strip.get_by_role("button", name=b_label, exact=True)
    compared = strip.get_by_role("button", name=a_label, exact=True)
    expect(active).to_have_attribute("aria-description", "Active · Field B")
    expect(compared).to_have_attribute("aria-description", "Compared · Field A")
    expect(compared).to_have_attribute("aria-pressed", "false")
    expect(active).to_have_css("border-top-style", "solid")
    expect(compared).to_have_css("border-top-style", "dashed")
    expect(active.locator(".filmstrip-marker")).to_have_text("B")
    expect(compared.locator(".filmstrip-marker")).to_have_text("A")
    expect(strip.locator(".filmstrip-marker[aria-hidden=true]")).to_have_count(2)


def filmstrip_transition_focus(page, source):
    for collapsed, move_focus in ((False, False), (True, False), (False, True)):
        page.set_viewport_size({"width": 390, "height": 800})
        page.goto(f"{ORIGIN}/?transition={collapsed}-{move_focus}#token={TOKEN}")
        setting(page, "EN")
        page.evaluate("""() => {
            const request = window.fetch;
            window.fetch = async (url, options) => {
                const response = await request(url, options);
                if (options?.body?.name === 'delayed.png') {
                    await new Promise(resolve => { window.finishPreview = resolve; });
                }
                return response;
            };
        }""")
        banner = page.get_by_role("banner")
        add = banner.get_by_role("button", name="Add images", exact=True)
        toggle = banner.get_by_role("button", name="Filmstrip", exact=True)
        close = banner.get_by_role("button", name="Close active image", exact=True)
        inspector = banner.get_by_role("button", name="Inspector", exact=True)
        ab = banner.get_by_role("group", name="Field", exact=True)
        strip = page.get_by_role("region", name="Filmstrip", exact=True)

        def add_images(*names):
            with page.expect_file_chooser() as chooser:
                add.press("Enter")
            chooser.value.set_files([{"name": name, "mimeType": "image/png", "buffer": source} for name in names])

        add_images("first.png", "second.png")
        expect(ab.get_by_role("button")).to_have_count(2)
        if collapsed:
            toggle.press("Enter")
        add_images("delayed.png")
        page.wait_for_function("Boolean(window.finishPreview)")
        page.keyboard.press("Shift+Tab")
        expect(ab.get_by_role("button", name="Field B", exact=True)).to_be_focused()
        if move_focus:
            for _ in range(4):
                page.keyboard.press("Tab")
            expect(inspector).to_be_focused()

        page.evaluate("window.finishPreview()")
        expect(ab).to_have_count(0)
        expect(toggle).to_have_attribute("aria-expanded", str(not collapsed).lower())
        if move_focus:
            expect(inspector).to_be_focused()
            page.keyboard.press("Shift+Tab")
        else:
            expect(toggle).to_be_focused()
            page.keyboard.press("Tab")
        expect(close).to_be_focused()
        if not collapsed:
            expect(strip.get_by_role("button", name="delayed.png", exact=True)).to_be_visible()

        page.keyboard.press("Enter")
        expect(ab.get_by_role("button")).to_have_count(2)
        expect(close).to_be_focused()
        page.keyboard.press("Enter")
        expect(ab).to_have_count(0)
        expect(toggle).to_be_disabled()
        expect(close).to_be_focused()
        page.keyboard.press("Enter")
        expect(close).to_be_disabled()
        expect(add).to_be_focused()


def desktop_filmstrip(page, source):
    for width, height in ((1280, 800), (1440, 900)):
        page.set_viewport_size({"width": width, "height": height})
        page.goto(f"{ORIGIN}/?desktop={width}#token={TOKEN}")
        setting(page, "EN")
        add = page.get_by_role("button", name="Add images", exact=True)
        toggle = page.get_by_role("button", name="Filmstrip", exact=True)
        strip = page.get_by_role("region", name="Filmstrip", exact=True)
        a = page.get_by_role("region", name="Field A", exact=True)
        viewport = a.locator(".viewport")

        def add_images(names):
            with page.expect_file_chooser() as chooser:
                add.click()
            chooser.value.set_files([{"name": name, "mimeType": "image/png", "buffer": source} for name in names])

        add_images(["initial.png"])
        image = a.get_by_role("img")
        expect(image).to_have_js_property("naturalWidth", 160)
        url = image.get_attribute("src")
        viewport.press("+")
        viewport.press("ArrowRight")
        before = source_view(a)
        assert before[0] > 1 and before[1] != 0
        full_height = viewport.bounding_box()["height"]

        add_images([f"sample-{index}.png" for index in range(16)])
        first = strip.get_by_role("button", name="initial.png", exact=True)
        last = strip.get_by_role("button", name="sample-15.png", exact=True)
        expect(strip.get_by_role("button")).to_have_count(17)
        expect(strip).to_be_in_viewport(ratio=1)
        expect(first.locator(".filename")).to_be_in_viewport(ratio=1)
        assert page.evaluate("window.scrollY") == 0
        expect(image).to_have_attribute("src", url)
        assert source_view(a) == before
        reduced_height = viewport.bounding_box()["height"]
        assert reduced_height < full_height

        toggle.click()
        expect(strip).to_have_count(0)
        assert viewport.bounding_box()["height"] == full_height
        assert source_view(a) == before
        toggle.click()
        expect(first.locator(".filename")).to_be_in_viewport(ratio=1)
        assert viewport.bounding_box()["height"] == reduced_height
        assert source_view(a) == before

        first.press("End")
        expect(last).to_be_focused()
        expect(last.locator(".filename")).to_be_in_viewport(ratio=1)
        assert page.evaluate("window.scrollY") == 0
        last.press("Enter")
        page.get_by_role("button", name="Field comparison", exact=True).click()
        page.get_by_role("button", name="Field B", exact=True).click()
        expect(strip.get_by_role("button", name="sample-0.png").locator(".filename")).to_be_in_viewport(ratio=1)
        page.get_by_role("button", name="Field A", exact=True).click()
        expect(last).to_have_attribute("aria-pressed", "true")
        expect(last).to_be_in_viewport(ratio=1)
        expect(last.locator(".filename")).to_be_in_viewport(ratio=1)
        assert page.evaluate("window.scrollX === 0 && window.scrollY === 0")


def filmstrip(page, source_a, source_b, same_size):
    page.set_viewport_size({"width": 390, "height": 800})
    # Earlier tests may leave light mode enabled. Start the dark-to-light check from the default theme.
    page.evaluate("localStorage.removeItem('microseg.ui.v1.theme')")
    page.goto(f"{ORIGIN}/?filmstrip#token={TOKEN}")
    setting(page, "EN")
    # Pause an authenticated response or an already-created blob during decode.
    page.evaluate("""() => {
        window.previewGates = {};
        window.revoked = [];
        const revoke = URL.revokeObjectURL;
        URL.revokeObjectURL = url => { revoked.push(url); revoke(url); };
        const fetchOriginal = window.fetch;
        window.fetch = async (url, options) => {
            const response = await fetchOriginal(url, options);
            const filename = options?.body?.name;
            if (filename?.startsWith('paused-')) {
                await new Promise(resolve => { previewGates[filename] = resolve; });
            }
            return response;
        };
        const decode = HTMLImageElement.prototype.decode;
        window.pauseDecode = false;
        HTMLImageElement.prototype.decode = async function () {
            await decode.call(this);
            if (window.pauseDecode) {
                window.pauseDecode = false;
                await new Promise(resolve => { window.pausedDecode = {url: this.src, resolve}; });
            }
        };
    }""")
    add = page.get_by_role("button", name="Add images", exact=True)
    toggle = page.get_by_role("button", name="Filmstrip", exact=True)
    strip = page.get_by_role("region", name="Filmstrip", exact=True)
    thumbs = strip.get_by_role("button")
    a = page.get_by_role("region", name="Field A", exact=True)
    b = page.get_by_role("region", name="Field B", exact=True)
    calibration = page.get_by_role("textbox", name="Calibration (nm/px)")
    duplicate = "same-name-" + "long" * 40 + ".png"

    def payload(name, data):
        return {"name": name, "mimeType": "image/png", "buffer": data}

    def choose(files, button=add):
        with page.expect_file_chooser() as chooser:
            button.click()
        assert chooser.value.is_multiple() == (button == add)
        chooser.value.set_files(files)

    expect(strip).to_have_count(0)
    choose([payload(duplicate, source_a)])
    expect(a.get_by_role("img")).to_have_js_property("naturalWidth", 160)
    expect(strip).to_have_count(0)
    calibration.fill("2.5")
    page.get_by_role("button", name="Zoom in", exact=True).click()
    page.get_by_role("button", name="New polygon", exact=True).click()
    viewport = a.locator(".viewport")
    for key in ("Space", "Shift+ArrowRight", "Space"):
        viewport.press(key)
    draft_points = a.locator(".polygon-draft polyline").get_attribute("points")
    choose([payload("broken.png", b"invalid"), payload(duplicate, source_b), payload("third.png", same_size)])
    expect(thumbs).to_have_count(3)
    expect(page.get_by_role("alert")).to_contain_text("broken.png")
    expect(strip.get_by_role("heading")).to_have_count(0)
    expect(thumbs.nth(0).locator("img")).to_have_js_property("naturalWidth", 160)
    assert thumbs.nth(0).locator(".filename").evaluate("node => node.scrollWidth > node.clientWidth")
    assert thumbs.nth(0).get_attribute("aria-label") != thumbs.nth(1).get_attribute("aria-label")
    expect(thumbs.nth(0)).to_have_attribute("aria-pressed", "true")
    thumbs.nth(0).press("ArrowRight")
    expect(thumbs.nth(1)).to_be_focused()
    thumbs.nth(1).press("Enter")
    expect(thumbs.nth(1)).to_have_attribute("aria-pressed", "true")
    expect(calibration).to_have_value("")
    expect(page.get_by_role("button", name="Cancel", exact=True)).to_have_count(0)

    page.get_by_role("button", name="Field comparison", exact=True).click()
    thumbs.nth(2).click()
    expect(b.get_by_role("img")).to_have_attribute("alt", "third.png")
    expect(a.get_by_role("img")).to_have_attribute("alt", duplicate)
    a.get_by_role("button", name="Field A", exact=True).click()
    thumbs.nth(1).click()
    expect(a.get_by_role("img")).to_have_js_property("naturalWidth", 96)
    expect(b.get_by_role("img")).to_have_attribute("alt", "third.png")
    expect(thumbs.nth(2)).to_have_attribute("aria-pressed", "false")
    expect(thumbs.nth(2)).to_have_attribute("aria-description", "Compared · Field B")
    expect(thumbs.nth(2).locator(".filmstrip-marker")).to_have_text("B")
    expect(thumbs.nth(1).locator(".filmstrip-marker")).to_have_text("A")
    assert page.evaluate("""() => !window.dispatchEvent(new Event('beforeunload', {cancelable: true}))""")

    toggle.click()
    expect(strip).to_have_count(0)
    page.locator("main").dispatch_event("drop", {"dataTransfer": page.evaluate_handle(
        """bytes => {
            const transfer = new DataTransfer();
            transfer.items.add(new File([new Uint8Array(bytes)], 'dropped.png', {type: 'image/png'}));
            return transfer;
        }""", list(same_size))})
    expect(page.get_by_role("alert")).to_have_count(0)
    expect(strip).to_have_count(0)
    toggle.click()
    expect(thumbs).to_have_count(4)
    page.get_by_role("button", name="Focus mode", exact=True).click()
    expect(strip).to_have_count(0)
    expect(add).to_be_visible()
    toggle.click()
    expect(thumbs).to_have_count(4)
    strip.scroll_into_view_if_needed()
    toggle.evaluate("node => node.focus({preventScroll: true})")
    page.keyboard.press("Shift+Tab")
    expect(add).to_be_focused()
    expect(add).to_be_in_viewport(ratio=1)
    setting(page, "Switch to light theme")
    assert page.evaluate("document.documentElement.scrollWidth") == 390
    setting(page, "JA")
    expect(page.get_by_role("region", name="フィルムストリップ")).to_be_visible()
    expect(page.get_by_role("button", name="画像を追加")).to_be_visible()
    setting(page, "EN")
    thumbs.nth(0).click()
    expect(calibration).to_have_value("2.5")
    expect(a.locator(".zoom-value")).to_have_text("125%")
    expect(page.get_by_role("button", name="Cancel", exact=True)).to_be_visible()
    expect(a.locator(".polygon-draft polyline")).to_have_attribute("points", draft_points)
    strip_y = strip.evaluate("node => node.offsetTop")
    for key in ("Shift+ArrowDown", "Space", "Enter"):
        viewport.press(key)
    expect(a.locator(".polygon-line")).to_have_count(1)
    assert strip.evaluate("node => node.offsetTop") == strip_y
    thumbs.nth(2).click()
    thumbs.nth(0).click()
    viewport.press("Control+z")
    expect(a.locator(".polygon-line")).to_have_count(0)
    viewport.press("Control+Shift+z")
    expect(a.locator(".polygon-line")).to_have_count(1)
    close = page.get_by_role("button", name="Close active image", exact=True)
    page.once("dialog", lambda dialog: dialog.dismiss())
    close.click()
    expect(thumbs).to_have_count(4)
    page.once("dialog", lambda dialog: dialog.accept())
    close.click()
    expect(thumbs).to_have_count(3)
    expect(close).to_be_focused()
    assert not page.evaluate("""() => !window.dispatchEvent(new Event('beforeunload', {cancelable: true}))""")

    replace = a.get_by_role("button", name="Open another image", exact=True)
    previous = a.get_by_role("img").get_attribute("src")
    choose([payload("paused-replace.png", source_a)], replace)
    page.wait_for_function("Boolean(previewGates['paused-replace.png'])")
    thumbs.nth(0).press("End")
    expect(thumbs.last).to_be_focused()
    thumbs.last.press("Space")
    expect(a.get_by_role("img")).to_have_attribute("alt", "dropped.png")
    choose([payload("fourth.png", same_size)])
    expect(thumbs).to_have_count(4)
    page.evaluate("previewGates['paused-replace.png']()")
    expect(strip.get_by_role("button", name="paused-replace.png")).to_be_visible()
    expect(a.get_by_role("img")).to_have_attribute("alt", "dropped.png")
    assert page.evaluate("url => revoked.includes(url)", previous)

    current = a.get_by_role("img").get_attribute("src")
    survivor = b.get_by_role("img").get_attribute("src")
    page.evaluate("window.pauseDecode = true")
    choose([payload("abandoned.png", source_b)], replace)
    page.wait_for_function("Boolean(window.pausedDecode)")
    close.click()
    expect(thumbs).to_have_count(3)
    page.evaluate("pausedDecode.resolve()")
    page.wait_for_function("revoked.includes(pausedDecode.url)")
    assert page.evaluate("url => revoked.includes(url)", current)
    assert not page.evaluate("url => revoked.includes(url)", survivor)
    expect(b.get_by_role("img")).to_have_attribute("src", survivor)
    expect(strip.get_by_role("button", name="abandoned.png")).to_have_count(0)
    choose([payload("bad-only.png", b"invalid")])
    expect(page.get_by_role("alert")).to_contain_text("bad-only.png")
    expect(thumbs).to_have_count(3)
    page.get_by_role("button", name="Dismiss image loading errors").click()
    expect(add).to_be_focused()
    expect(page.get_by_role("alert")).to_have_count(0)
    close.click()
    expect(thumbs).to_have_count(2)
    close.click()
    expect(strip).to_have_count(0)
    b.get_by_role("button", name="Field B", exact=True).click()
    close.click()
    expect(add).to_be_focused()

    choose([payload("paused-empty-a.png", source_a)], a.get_by_role("button", name="Open image", exact=True))
    page.wait_for_function("Boolean(previewGates['paused-empty-a.png'])")
    choose([payload("paused-empty-b.png", source_b)], b.get_by_role("button", name="Open image", exact=True))
    page.wait_for_function("Boolean(previewGates['paused-empty-b.png'])")
    choose([payload("added-during-open.png", same_size)])
    expect(b.get_by_role("img")).to_have_attribute("alt", "added-during-open.png")
    close.click()
    expect(strip).to_have_count(0)
    page.evaluate("previewGates['paused-empty-b.png']()")
    expect(b.get_by_role("img")).to_have_attribute("alt", "paused-empty-b.png")
    expect(strip).to_have_count(0)
    page.evaluate("previewGates['paused-empty-a.png']()")
    expect(a.get_by_role("img")).to_have_attribute("alt", "paused-empty-a.png")
    expect(thumbs).to_have_count(2)

    b.get_by_role("button", name="Field B", exact=True).click()
    close.click()
    a.get_by_role("button", name="Field A", exact=True).click()
    close.click()
    choose([payload("paused-picker-a.png", source_a)], a.get_by_role("button", name="Open image", exact=True))
    page.wait_for_function("Boolean(previewGates['paused-picker-a.png'])")
    choose([payload("paused-picker-add.png", same_size)])
    page.wait_for_function("Boolean(previewGates['paused-picker-add.png'])")
    b.get_by_role("button", name="Field B", exact=True).click()
    with page.expect_file_chooser() as chooser:
        b.get_by_role("button", name="Open image", exact=True).click()
    page.evaluate("previewGates['paused-picker-add.png']()")
    expect(page.locator(".filmstrip-feedback")).to_have_count(0)
    chooser.value.set_files(payload("picked-for-b.png", source_b))
    expect(b.get_by_role("img")).to_have_attribute("alt", "picked-for-b.png")
    expect(a.get_by_role("img")).to_have_attribute("alt", "paused-picker-add.png")
    page.evaluate("previewGates['paused-picker-a.png']()")
    expect(thumbs).to_have_count(3)

    # Explicitly assigning a thumbnail to an empty pane also preserves its open picker.
    close.click()
    close.click()
    expect(b.get_by_role("img")).to_have_count(0)
    with page.expect_file_chooser() as chooser:
        b.get_by_role("button", name="Open image", exact=True).click()
    choose([payload("assigned-while-picking.png", same_size)])
    strip.get_by_role("button", name="assigned-while-picking.png", exact=True).click()
    chooser.value.set_files(payload("picked-after-assignment.png", source_b))
    expect(strip.get_by_role("button", name="picked-after-assignment.png", exact=True)).to_be_visible()
    expect(b.get_by_role("img")).to_have_attribute("alt", "assigned-while-picking.png")

    close.click()
    close.click()
    with page.expect_file_chooser() as chooser:
        b.get_by_role("button", name="Open image", exact=True).click()
    chooser.value.element.dispatch_event("cancel")
    choose([payload("added-after-cancel.png", same_size)])
    expect(b.get_by_role("img")).to_have_attribute("alt", "added-after-cancel.png")


def sticky_toolbar(page, source):
    for width in (390, 550):
        page.set_viewport_size({"width": width, "height": 800})
        page.goto(f"{ORIGIN}/?toolbar={width}#token={TOKEN}")
        setting(page, "EN")
        page.get_by_role("button", name="Field comparison", exact=True).click()
        with page.expect_file_chooser() as chooser:
            page.get_by_role("button", name="Add images", exact=True).click()
        chooser.value.set_files([
            {"name": f"{name}.png", "mimeType": "image/png", "buffer": source} for name in ("first", "second")
        ])
        strip = page.get_by_role("region", name="Filmstrip", exact=True)
        expect(strip.get_by_role("button")).to_have_count(2)
        strip.evaluate("node => window.scrollTo(0, node.offsetTop - 520)")
        assert page.evaluate("window.scrollY") > 78
        for field in ("Field A", "Field B"):
            pane = page.get_by_role("region", name=field, exact=True)
            pane.get_by_role("button", name=field, exact=True).evaluate("node => node.click()")
            button = page.get_by_role("button", name="New polygon", exact=True)
            box = button.bounding_box()
            point = {"x": box["x"] + box["width"] / 2, "y": box["y"] + box["height"] / 2}
            assert button.evaluate(
                "(node, {x, y}) => node.contains(document.elementFromPoint(x, y))", point
            ), (width, field, box)
            page.mouse.click(point["x"], point["y"])
            expect(pane.locator(".viewport")).to_have_attribute("data-drawing", "true")
            page.get_by_role("button", name="Cancel", exact=True).click()


def compare_keyboard_focus(page, source):
    def visible_focus(target, label):
        expect(target).to_be_focused()
        expect(target).to_be_in_viewport()
        assert target.evaluate("""node => {
            const {x, y, width, height} = node.getBoundingClientRect();
            const left = Math.max(x, 0);
            const right = Math.min(x + width, window.innerWidth);
            const top = Math.max(y, 0);
            const bottom = Math.min(y + height, window.innerHeight);
            return node.matches(':focus-visible')
                && node.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
        }"""), label

    for width in (390, 520, 521, 940, 1280):
        page.set_viewport_size({"width": width, "height": 800})
        page.goto(f"{ORIGIN}/?keyboard={width}#token={TOKEN}")
        setting(page, "EN")
        page.get_by_role("button", name="Field comparison", exact=True).click()
        with page.expect_file_chooser() as chooser:
            page.get_by_role("button", name="Add images", exact=True).click()
        chooser.value.set_files([
            {"name": f"{name}.png", "mimeType": "image/png", "buffer": source} for name in ("first", "second")
        ])
        strip = page.get_by_role("region", name="Filmstrip", exact=True)
        expect(strip.get_by_role("button")).to_have_count(2)
        targets = []
        for field in ("Field A", "Field B"):
            pane = page.get_by_role("region", name=field, exact=True)
            targets.extend((name, pane.get_by_role("button", name=name, exact=True)) for name in (
                field, "Open another image", "Save edits", "Load edits",
            ))
            targets.append((f"{field} canvas", pane.locator(".viewport")))
            targets.extend((name, pane.get_by_role("button", name=name, exact=True)) for name in (
                "Image info", "Display adjustments", "Zoom out", "Zoom in", "Fit",
            ))
        targets.extend((name, strip.get_by_role("button", name=name, exact=True)) for name in ("first.png", "second.png"))
        if width > 940:
            targets.append(("Inspector width", page.get_by_role("separator", name="Inspector width")))
        targets.append(("Mask opacity", page.get_by_role("slider", name="Mask opacity", exact=True)))
        targets.append(("Review mask scores", page.locator(".mask-score-review summary")))
        targets.append(("Calibration", page.get_by_role("textbox", name="Calibration (nm/px)")))
        page.get_by_role("button", name="Mask suggestions", exact=True).focus()
        if width <= 940:
            page.evaluate("window.scrollTo(0, 60)")
            assert page.evaluate("window.scrollY") > 0
        for name, target in targets:
            page.keyboard.press("Tab")
            visible_focus(target, (width, name))
        for name, target in reversed(targets[:-1]):
            page.keyboard.press("Shift+Tab")
            visible_focus(target, (width, name, "reverse"))

        if width == 390:
            canvas = page.get_by_role("region", name="Field A", exact=True).locator(".viewport")
            for _ in range(4):
                page.get_by_role("button", name="New polygon", exact=True).click()
                for key in ("Space", "Shift+ArrowRight", "Space", "Shift+ArrowDown", "Space", "Enter"):
                    canvas.press(key)
            inspector = page.get_by_role("complementary", name="Inspector", exact=True)
            expect(inspector.locator(".polygon-row")).to_have_count(4)
            calibration = inspector.get_by_role("textbox", name="Calibration (nm/px)")
            scale_bar = inspector.get_by_role("button", name="Detect scale bar", exact=True)
            statistics = inspector.get_by_role("button", name="Particle statistics", exact=True)
            inspector.locator(".polygon-row .object-select").first.focus()
            calibration.evaluate("""node => {
                const port = node.closest('.inspector-content');
                port.scrollTop += node.getBoundingClientRect().top - port.getBoundingClientRect().top - 4;
            }""")
            page.keyboard.press("Shift+Tab")
            visible_focus(statistics, (width, "scrolled inspector particle statistics", "reverse"))
            page.keyboard.press("Shift+Tab")
            visible_focus(scale_bar, (width, "scrolled inspector scale bar", "reverse"))
            page.keyboard.press("Shift+Tab")
            visible_focus(calibration, (width, "scrolled inspector calibration"))
            page.set_viewport_size({"width": 320, "height": 800})
            calibration.fill("1e308")
            calibration.press("Tab")
            visible_focus(scale_bar, (320, "detect scale bar"))
            page.keyboard.press("Tab")
            visible_focus(statistics, (320, "particle statistics"))
            page.keyboard.press("Tab")
            first_row = inspector.get_by_role("button", name="Polygon 1", exact=True)
            visible_focus(first_row, (320, "object row"))
            first_row.press("Enter")
            expect(first_row).to_have_attribute("aria-pressed", "true")
            expect(first_row).to_contain_text("Converted area is outside the numeric range.")
            assert first_row.evaluate("""node => {
                const [name, value] = node.children;
                return value.offsetTop > name.offsetTop && node.scrollWidth <= node.clientWidth;
            }""")


def compare_popover_fixture(page, source, case):
    page.set_viewport_size({"width": 390, "height": 480})
    page.goto(f"{ORIGIN}/?popovers={case}#token={TOKEN}")
    setting(page, "EN")
    page.get_by_role("button", name="Field comparison", exact=True).click()
    with page.expect_file_chooser() as chooser:
        page.get_by_role("button", name="Add images", exact=True).click()
    chooser.value.set_files([
        {"name": f"{name}.png", "mimeType": "image/png", "buffer": source} for name in ("first", "second")
    ])
    field = page.get_by_role("region", name="Field A", exact=True)
    expect(field.get_by_role("img")).to_have_js_property("naturalWidth", 160)
    return field


def popover_keyboard(page, source):
    field = compare_popover_fixture(page, source, "shortcuts")
    canvas = field.locator(".viewport")
    page.get_by_role("button", name="New polygon", exact=True).click()
    canvas.press("Space")
    draft = field.locator(".polygon-draft polyline")
    points = draft.get_attribute("points")
    canvas.press("Tab")
    info = field.get_by_role("button", name="Image info", exact=True)
    expect(info).to_be_focused()
    info.press("Enter")
    popover = field.get_by_role("group", name="Image info", exact=True)
    expect(popover).to_be_visible()
    page.keyboard.press("Shift+Tab")
    expect(canvas).to_be_focused()
    expect(canvas).to_have_css("outline-style", "dashed")
    assert field.evaluate("node => getComputedStyle(node, '::after').borderTopStyle") == "solid"
    expect(popover).to_be_visible()
    for key in ("Space", "Backspace", "Enter"):
        page.keyboard.press(key)
        expect(draft).to_have_attribute("points", points)
    expect(field.get_by_role("alert")).to_have_count(0)
    page.keyboard.press("Escape")
    expect(draft).to_have_attribute("points", points, timeout=1200)
    expect(popover).to_be_hidden()
    canvas.press("Escape")
    expect(draft).to_have_count(0)

    page.get_by_role("button", name="New polygon", exact=True).click()
    for key in ("Space", "Shift+ArrowRight", "Space", "Shift+ArrowDown", "Space", "Enter"):
        canvas.press(key)
    polygon = field.locator(".polygon-line")
    vertex = field.get_by_role("button", name="Vertex 1", exact=True)
    created = polygon.get_attribute("points")
    style = field.get_by_role("img").get_attribute("style")
    inspector = page.get_by_role("complementary", name="Inspector", exact=True)
    for trigger in (
        page.get_by_role("button", name="Settings", exact=True),
        info,
        field.get_by_role("button", name="Display adjustments", exact=True),
        inspector.get_by_role("button", name="Export", exact=True),
        inspector.get_by_role("button", name="Actions for Polygon 1", exact=True),
    ):
        trigger.press("Enter")
        opened = page.locator(":popover-open")
        expect(opened).to_be_visible()
        # Focus can leave a nonmodal popover while it is still open.
        vertex.press("ArrowLeft")
        canvas.focus()
        for key in ("Control+z", "Delete", "+", "ArrowRight"):
            page.keyboard.press(key)
        expect(polygon).to_have_attribute("points", created)
        expect(field.get_by_role("img")).to_have_attribute("style", style)
        page.keyboard.press("Escape")
        expect(opened).to_have_count(0)
    vertex.press("ArrowLeft")
    expect(polygon).not_to_have_attribute("points", created)
    canvas.press("Control+z")
    expect(polygon).to_have_attribute("points", created)


def delete_menu_focus(page, source):
    field = compare_popover_fixture(page, source, "delete")
    canvas = field.locator(".viewport")
    inspector = page.get_by_role("complementary", name="Inspector", exact=True)
    for _ in range(3):
        page.get_by_role("button", name="New polygon", exact=True).click()
        for key in ("Space", "Shift+ArrowRight", "Space", "Shift+ArrowDown", "Space", "Enter"):
            canvas.press(key)
    for number, next_control in ((2, "Polygon 3"), (3, "Polygon 1"), (1, "Export")):
        actions = inspector.get_by_role("button", name=f"Actions for Polygon {number}", exact=True)
        actions.scroll_into_view_if_needed()
        expect(canvas).not_to_be_in_viewport()
        actions.press("Enter")
        page.keyboard.press("Tab")
        expect(inspector.get_by_role("button", name="Exclude", exact=True)).to_be_focused()
        page.keyboard.press("Tab")
        expect(inspector.get_by_role("button", name="Delete", exact=True)).to_be_focused()
        page.keyboard.press("Enter")
        expect(inspector.get_by_role("button", name=f"Polygon {number}", exact=True)).to_have_count(0)
        target = inspector.get_by_role("button", name=next_control, exact=True)
        expect(target).to_be_focused(timeout=1200)
        expect(target).to_be_in_viewport()
        assert target.evaluate("node => node.matches(':focus-visible')")


if __name__ == "__main__":
    run()
