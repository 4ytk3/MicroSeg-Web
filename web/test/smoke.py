"""Exercise the built viewer with synthetic PNGs and a same-origin route mock."""

import mimetypes
import os
from pathlib import Path
import struct
import zlib
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


DIST = Path(__file__).resolve().parents[1] / "dist"
ORIGIN = "http://127.0.0.1:8765"
TOKEN = "synthetic-smoke-token"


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
    fixtures = {source_a: (png(160, 120, b"\x35", color_type=0), "16"), source_b: (source_b, "8")}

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
        expect(page.get_by_role("button", name="Focus")).to_have_attribute("aria-pressed", "true")
        assert page.url == f"{ORIGIN}/"
        assert page.evaluate("localStorage.length") == 0
        assert page.evaluate("sessionStorage.getItem('microseg.viewer.token')") == TOKEN
        page.reload()

        page.get_by_role("button", name="EN", exact=True).click()
        page.get_by_role("button", name="Light", exact=True).click()
        expect(page.get_by_role("heading", name="Single field")).to_be_visible()
        a = page.get_by_role("region", name="Field A", exact=True)
        b = page.get_by_role("region", name="Field B", exact=True)

        expect(page.get_by_role("button", name="Open image", exact=True)).to_have_count(1)
        expect(page.get_by_role("complementary")).to_have_count(0)
        expect(a.get_by_text("PNG, JPEG, TIFF", exact=True)).to_be_visible()
        page.get_by_role("button", name="Compare").click()
        expect(a.get_by_role("button", name="Open image")).to_have_class("primary")
        expect(b.get_by_role("button", name="Open image")).to_have_class("secondary")
        page.get_by_role("button", name="Focus").click()

        def choose(button, filename, body):
            with page.expect_file_chooser() as chooser:
                button.click()
            chooser.value.set_files({"name": filename, "mimeType": "image/png", "buffer": body})

        choose(a.get_by_role("button", name="Open image"), "synthetic-a.png", source_a)
        expect(a.get_by_role("img")).to_have_js_property("naturalWidth", 160)
        expect(page.get_by_text("16 bit", exact=True)).to_be_visible()
        a.locator(".viewport").hover()
        page.mouse.wheel(0, -160)
        expect(a.locator(".zoom-value")).not_to_have_text("100%")
        a.get_by_role("button", name="Fit", exact=True).click()
        a.get_by_role("button", name="Zoom in").press("Enter")
        expect(a.locator(".zoom-value")).to_have_text("125%")
        viewport = a.locator(".viewport")
        box = viewport.bounding_box()
        page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        initial = a.get_by_role("img").evaluate("(img) => img.style.transform")
        page.mouse.down()
        page.mouse.move(
            box["x"] + box["width"] / 2 + 40, box["y"] + box["height"] / 2 + 20
        )
        page.mouse.up()
        panned = a.get_by_role("img").evaluate("(img) => img.style.transform")
        assert panned != initial

        page.get_by_role("button", name="Compare").click()
        b.get_by_text("No image loaded").click()
        expect(page.get_by_role("button", name="Field B")).to_have_attribute("aria-pressed", "true")
        long_name = "synthetic-" * 19 + ".png"
        choose(b.get_by_role("button", name="Open image"), long_name, source_b)
        expect(b.get_by_role("img")).to_have_js_property("naturalHeight", 144)
        expect(page.get_by_text("8 bit", exact=True)).to_be_visible()
        page.get_by_role("button", name="Focus").click()
        expect(b.get_by_role("img")).to_be_visible()
        expect(a).to_have_count(0)
        choose(page.get_by_role("button", name="Replace image"), "invalid.tif", b"invalid")
        expect(page.get_by_role("alert")).to_contain_text("Synthetic decode failure")
        expect(b.get_by_role("img")).to_have_attribute("alt", long_name)
        page.get_by_role("button", name="Field A").click()
        expect(a.locator(".zoom-value")).to_have_text("125%")
        expect(a.get_by_role("img")).to_be_visible()
        assert a.get_by_role("img").evaluate("(img) => img.style.transform") == panned
        a.locator(".viewport").press("0")
        expect(a.locator(".zoom-value")).to_have_text("100%")

        page.set_viewport_size({"width": 390, "height": 750})
        page.get_by_role("button", name="Compare").click()
        page.get_by_role("button", name="Field B").click()
        expect(b.get_by_role("img")).to_be_visible()
        assert page.evaluate("document.documentElement.scrollWidth") == 390
        b.get_by_role("button", name="Zoom in").click()
        expect(b.locator(".zoom-value")).to_have_text("125%")
        choose(page.get_by_role("button", name="Replace image"), "replacement.png", source_a)
        expect(b.get_by_role("img")).to_have_attribute("alt", "replacement.png")
        expect(b.get_by_role("img")).to_have_js_property("naturalWidth", 160)
        expect(b.locator(".zoom-value")).to_have_text("100%")
        page.get_by_role("button", name="JA", exact=True).click()
        expect(page.get_by_role("region", name="視野 B").locator(".active-label")).to_contain_text("操作中")
        expect(page.get_by_role("button", name="画像を差し替え")).to_be_visible()
        assert page.evaluate("document.documentElement.scrollWidth") == 390
        assert requests == [source_a, source_b, b"invalid", source_a]
        assert not errors, errors
        browser.close()
    print("Viewer browser smoke passed")


if __name__ == "__main__":
    run()
