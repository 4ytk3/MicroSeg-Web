"""Run the built viewer and the real manual-mode API against synthetic images."""

import asyncio
from contextlib import asynccontextmanager
from io import BytesIO
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parents[2]
WIDTH, HEIGHT = 160, 120
UI_TIMEOUT = 4000
CSV_HEADER = (
    b"schema_version,polygon_id,pixel_count,pixel_area_unit,calibrated_area,"
    b"calibrated_area_unit,scale_nm_per_px\r\n"
)
CSV_FIRST = b"1,1,60,px^2,240,nm^2,2\r\n"
CSV_SECOND = b"1,2,32,px^2,128,nm^2,2\r\n"
CSV_CURRENT = b"1,1,50,px^2,450,nm^2,3\r\n"


class CheckFailed(Exception):
    """Messages are fixed test labels safe to print."""


def check(condition, label):
    if not condition:
        raise CheckFailed(label)


@asynccontextmanager
async def local_api(temp):
    python = ROOT / "api/.venv/bin/python"
    check(python.is_file(), "API venv is missing")
    check((ROOT / "web/dist/index.html").is_file(), "built web index is missing")
    process = await asyncio.create_subprocess_exec(
        str(python), "-B", "-m", "api", cwd=ROOT,
        env={"TMPDIR": temp, "HF_HUB_OFFLINE": "1"},
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        async with asyncio.timeout(8):
            line = await process.stdout.readline()
            match = re.fullmatch(rb"(http://127\.0\.0\.1:([1-9][0-9]{0,4}))/#token=[\w-]{43}\r?\n", line)
            check(match and int(match[2]) <= 65535, "invalid API startup announcement")
            port = int(match[2])
            while True:
                check(process.returncode is None, "API exited during startup")
                try:
                    _, writer = await asyncio.open_connection("127.0.0.1", port)
                except ConnectionRefusedError:
                    await asyncio.sleep(0.05)
                else:
                    writer.close()
                    break
        yield match[1].decode("ascii"), line.decode("ascii").strip()
    finally:
        if process.returncode is None:
            try:
                process.terminate()
                await asyncio.wait_for(process.communicate(), 2)
            except TimeoutError:
                process.kill()
                await asyncio.wait_for(process.communicate(), 2)
            except ProcessLookupError:
                pass


def fixture(name, mime, mode, levels, format_name):
    image = Image.new(mode, (WIDTH, HEIGHT), levels[0])
    image.paste(levels[1], (WIDTH // 2, 0, WIDTH, HEIGHT))
    output = BytesIO()
    image.save(output, format=format_name)
    return {"name": name, "mimeType": mime, "buffer": output.getvalue()}


def button(scope, name):
    return scope.get_by_role("button", name=name, exact=True)


async def choose(page, control, payload):
    async with page.expect_file_chooser() as event:
        await control.click()
    await (await event.value).set_files(payload)


@asynccontextmanager
async def viewer(browser, origin, launch_url):
    context = await browser.new_context(
        viewport={"width": 1280, "height": 800}, service_workers="block",
    )

    async def local_only(route):
        url = urlsplit(route.request.url)
        same_origin = f"{url.scheme}://{url.netloc}" == origin
        path = url.path
        allowed = (
            route.request.method == "GET" and (
                path == "/" or (path.startswith("/assets/") and not route.request.is_navigation_request())
            )
            or route.request.method == "POST" and path == "/api/images/preview"
        )
        if not (same_origin and allowed and not url.query):
            await route.abort()
            return

        # A continued route can follow redirects without rechecking the destination.
        response = await route.fetch(max_redirects=0, timeout=UI_TIMEOUT)
        try:
            if 300 <= response.status < 400:
                await route.abort()
                return
            headers = response.headers
            if path == "/":
                headers["content-security-policy"] = (
                    f"default-src 'none'; script-src {origin}; "
                    f"style-src {origin} 'unsafe-inline'; img-src {origin} blob:; "
                    f"connect-src {origin}; base-uri 'none'; form-action 'none'; "
                    "frame-ancestors 'none'"
                )
                headers["x-dns-prefetch-control"] = "off"
            await route.fulfill(response=response, headers=headers)
        finally:
            await response.dispose()

    async def close_socket(socket):
        await socket.close()

    try:
        await context.route("**/*", local_only)
        await context.route_web_socket("**/*", close_socket)
        page = await context.new_page()
        page.set_default_timeout(UI_TIMEOUT)
        response = await page.goto(launch_url)
        check(response and response.ok, "built viewer did not load")
        await page.locator('[popovertarget="workspace-settings"]').click()
        await button(page, "EN").click()
        await page.keyboard.press("Escape")
        yield page
    finally:
        await asyncio.wait_for(context.close(), 3)


async def preferences_flow(browser, origin, launch_url):
    async with viewer(browser, origin, launch_url) as page:
        await page.locator('[popovertarget="workspace-settings"]').click()
        await page.locator('#workspace-settings button').first.click()
        await page.keyboard.press('Escape')
        await page.locator('[aria-controls="workspace-help"]').click()
        await page.locator('#workspace-help select').select_option('trackpad')
        await page.keyboard.press('Escape')
        await page.reload()
        await expect(page.locator('html')).to_have_attribute('lang', 'en')
        await expect(page.locator('.app')).to_have_attribute('data-theme', 'light')
        await expect(page.locator('#workspace-help select')).to_have_value('trackpad')


async def open_image(page, origin, payload, depth, samples, control="Open image"):
    field = page.get_by_role("region", name="Field A", exact=True)
    async with page.expect_response(
        lambda response: response.url == f"{origin}/api/images/preview"
        and response.request.method == "POST",
    ) as event:
        await choose(page, button(field, control), payload)
    response = await event.value
    check(response.ok and response.headers.get("content-type") == "image/png"
          and response.headers.get("x-image-bit-depth") == depth, "preview response")
    image = field.get_by_role("img", name=payload["name"], exact=True)
    await expect(image).to_have_js_property("naturalWidth", WIDTH)
    await expect(image).to_have_js_property("naturalHeight", HEIGHT)
    actual = await image.evaluate("""img => {
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        return [ctx.getImageData(0, 0, 1, 1).data[0],
                ctx.getImageData(img.naturalWidth - 1, 0, 1, 1).data[0]];
    }""")
    check(actual == samples, f"displayed {depth}-bit preview samples")
    warning = field.get_by_text("16-bit source shown as an 8-bit preview.", exact=True)
    if depth == "16":
        await expect(field.get_by_text("16 → 8 bit", exact=True)).to_be_visible()
        await expect(warning).to_be_hidden()
    await button(field, "Image info").click()
    if depth == "16":
        await expect(warning).to_be_visible()
    await expect(field.get_by_text(f"{depth} bit", exact=True)).to_be_visible()
    await page.keyboard.press("Escape")
    return field


async def rectangle(page, field, left, top, right, bottom):
    tools = page.locator('.polygon-tools[data-field="A"]')
    await button(tools, "New polygon").click()
    await field.locator(".viewport").scroll_into_view_if_needed()
    box = await field.get_by_role("img").bounding_box()
    check(box is not None, "drawing image bounds")
    for x, y in ((left, top), (right, top), (right, bottom), (left, bottom)):
        await page.mouse.click(box["x"] + x * box["width"] / WIDTH,
                               box["y"] + y * box["height"] / HEIGHT)
    await button(tools, "Commit polygon").click()


async def download(page, control, filename):
    async with page.expect_download() as event:
        await control.click()
    item = await event.value
    check(re.fullmatch(filename, item.suggested_filename), "download filename")
    return (await item.path()).read_bytes()


async def csv_export(page, expected):
    inspection = page.locator('.pane-inspection[data-field="A"]')
    await button(inspection, "Export").click()
    body = await download(page, button(inspection, "Included objects CSV"),
                          r"microseg-A-polygons-[a-f0-9-]+\.csv")
    await page.keyboard.press("Escape")
    check(body == CSV_HEADER + expected, "CSV rows, IDs, areas or units")


async def save_edits(page, field):
    return await download(page, button(field, "Save edits"),
                          r"microseg-session-v[12]-[a-f0-9-]+\.json")


async def verify_masks(page, inspection):
    for number, bounds, pixels in ((1, (12, 14, 22, 20), 60), (2, (36, 30, 44, 34), 32)):
        await button(inspection, f"Polygon {number}").click()
        await button(inspection, "Export").click()
        mask = await download(
            page, button(inspection, f"Download mask PNG for Polygon {number}"),
            rf"microseg-A-polygon-{number}-mask-[a-f0-9-]+\.png",
        )
        await page.keyboard.press("Escape")
        with Image.open(BytesIO(mask), formats=["PNG"]) as image:
            check(image.size == (WIDTH, HEIGHT), "mask dimensions")
            rgba = image.convert("RGBA")
            # Include alpha and check placement as well as foreground pixel count.
            expected = Image.new("RGBA", (WIDTH, HEIGHT), (0, 0, 0, 255))
            expected.paste((255, 255, 255, 255), bounds)
            count = rgba.getcolors(3)
            check(count is not None and (pixels, (255, 255, 255, 255)) in count,
                  "mask foreground pixel count")
            check(rgba.tobytes() == expected.tobytes(), "mask pixel placement or background")


async def polygon_flow(browser, origin, launch_url, tiff):
    async with viewer(browser, origin, launch_url) as page:
        png = fixture("source.png", "image/png", "L", (64, 192), "PNG")
        await open_image(page, origin, png, "8", [64, 192])
        field = await open_image(page, origin, tiff, "16", [0, 255], "Open another image")
        inspection = page.locator('.pane-inspection[data-field="A"]')
        await rectangle(page, field, 12, 14, 22, 20)
        measurement = inspection.locator(".selection-measurement")
        await expect(measurement.get_by_text("60 px²", exact=True)).to_be_visible()
        await inspection.get_by_role("textbox", name="Calibration (nm/px)").fill("2")
        await expect(measurement.get_by_text("240 nm²", exact=True)).to_be_visible()
        await expect(measurement.get_by_text("60 pixels", exact=True)).to_be_visible()
        await rectangle(page, field, 36, 30, 44, 34)
        await expect(button(inspection, "Polygon 1")).to_contain_text("240 nm²")
        await expect(button(inspection, "Polygon 2")).to_contain_text("128 nm²")
        total = inspection.get_by_role("group", name="Included total", exact=True)
        await expect(total.get_by_text("368 nm²", exact=True)).to_be_visible()
        first = inspection.get_by_role("group", name="Polygon 1", exact=True)
        actions = button(first, "Actions for Polygon 1")
        await actions.click()
        await button(first, "Exclude").click()
        await expect(first.get_by_text("Excluded", exact=True)).to_be_visible()
        await csv_export(page, CSV_SECOND)
        await button(page.locator('.polygon-tools[data-field="A"]'), "Undo").click()
        await expect(first.get_by_text("Excluded", exact=True)).to_be_hidden()
        await csv_export(page, CSV_FIRST + CSV_SECOND)

        await verify_masks(page, inspection)
        await actions.click()
        await button(first, "Exclude").click()
        return await save_edits(page, field)


async def restore_flow(browser, origin, launch_url, tiff, sidecar):
    payload = {"name": "edits.json", "mimeType": "application/json", "buffer": sidecar}
    async with viewer(browser, origin, launch_url) as page:
        field = await open_image(page, origin, {**tiff, "name": "renamed.tiff"}, "16", [0, 255])
        await choose(page, button(field, "Load edits"), payload)
        await expect(field.get_by_role("status")).to_have_text("Session loaded.")
        check(await save_edits(page, field) == sidecar, "restored session differs from saved edits")
        inspection = page.locator('.pane-inspection[data-field="A"]')
        await expect(inspection.get_by_role("textbox", name="Calibration (nm/px)")).to_have_value("2")
        first = inspection.get_by_role("group", name="Polygon 1", exact=True)
        await expect(first.get_by_text("Excluded", exact=True)).to_be_visible()
        await csv_export(page, CSV_SECOND)
        await button(first, "Actions for Polygon 1").click()
        await button(first, "Reinclude").click()
        await csv_export(page, CSV_FIRST + CSV_SECOND)

    async with viewer(browser, origin, launch_url) as page:
        # Different source samples give the same normalized preview.
        wrong = fixture("source.tiff", "image/tiff", "I;16", (2000, 10000), "TIFF")
        field = await open_image(page, origin, wrong, "16", [0, 255])
        await rectangle(page, field, 48, 50, 58, 55)
        inspection = page.locator('.pane-inspection[data-field="A"]')
        await inspection.get_by_role("textbox", name="Calibration (nm/px)").fill("3")
        before = await save_edits(page, field)
        async def accept_discard(dialog):
            await dialog.accept()

        page.once("dialog", accept_discard)
        await choose(page, button(field, "Load edits"), payload)
        try:
            await expect(field.get_by_role("alert")).to_contain_text("different original image")
        except AssertionError:
            raise CheckFailed("wrong-image restore did not report an image mismatch") from None
        after = await save_edits(page, field)
        check(before == after, "wrong-image restore changed the edits")
        await csv_export(page, CSV_CURRENT)


async def corrupt_restore_flow(browser, origin, launch_url, tiff, sidecar):
    check(sidecar.endswith(b"}"), "saved session has no closing JSON brace")
    payload = {"name": "edits.json", "mimeType": "application/json", "buffer": sidecar}
    truncated = {**payload, "name": "truncated.json", "buffer": sidecar[:-1]}
    async with viewer(browser, origin, launch_url) as page:
        field = await open_image(page, origin, tiff, "16", [0, 255])
        inspection = page.locator('.pane-inspection[data-field="A"]')
        calibration = inspection.get_by_role("textbox", name="Calibration (nm/px)")
        await rectangle(page, field, 48, 50, 58, 55)
        await calibration.fill("3")
        await csv_export(page, CSV_CURRENT)
        before = await save_edits(page, field)
        check(before != sidecar, "current edits must differ from the restore target")

        load = button(field, "Load edits")
        await choose(page, load, truncated)
        try:
            await expect(field.get_by_role("alert")).to_have_text(
                "The session JSON has an invalid format, version, or content."
            )
        except AssertionError:
            raise CheckFailed("truncated session did not report invalid JSON") from None
        check(await save_edits(page, field) == before, "truncated session changed the edits")
        await expect(calibration).to_have_value("3")
        await csv_export(page, CSV_CURRENT)

        async def accept_discard(dialog):
            await dialog.accept()

        page.once("dialog", accept_discard)
        await choose(page, load, payload)
        try:
            await expect(field.get_by_role("status")).to_have_text("Session loaded.")
        except AssertionError:
            raise CheckFailed("valid session did not load after truncated session") from None
        check(await save_edits(page, field) == sidecar, "recovered session differs from saved edits")
        await expect(calibration).to_have_value("2")
        await csv_export(page, CSV_SECOND)


async def canceled_restore_flow(browser, origin, launch_url, tiff, sidecar, temp):
    target = Path(temp) / "edits.json"
    target.write_bytes(sidecar)
    async with viewer(browser, origin, launch_url) as page:
        field = await open_image(page, origin, tiff, "16", [0, 255])
        inspection = page.locator('.pane-inspection[data-field="A"]')
        calibration = inspection.get_by_role("textbox", name="Calibration (nm/px)")
        await rectangle(page, field, 48, 50, 58, 55)
        await calibration.fill("3")
        await csv_export(page, CSV_CURRENT)

        async with page.expect_event("dialog", timeout=5000) as dialog_info:
            await page.evaluate("() => { setTimeout(() => window.location.reload(), 0); }")
        dialog = await dialog_info.value
        dialog_type = dialog.type
        await dialog.dismiss()
        check(dialog_type == "beforeunload", "reload with unsaved edits must raise a beforeunload dialog")
        await expect(calibration).to_have_value("3")
        await csv_export(page, CSV_CURRENT)

        before = await save_edits(page, field)
        check(before != sidecar, "current edits must differ from the restore target")

        load = button(field, "Load edits")
        status = field.get_by_role("status")
        confirmation = (
            "confirm",
            f"Field A ({tiff['name']})\n\n"
            "Discard unsaved edits and any polygon draft and load this session?",
        )
        dialogs = []

        async def cancel_load(dialog):
            dialogs.append((dialog.type, dialog.message))
            await dialog.dismiss()

        page.once("dialog", cancel_load)
        await choose(page, load, target)
        try:
            await expect(status).to_have_text("Session load canceled.")
        except AssertionError:
            raise CheckFailed("canceled session did not report cancellation") from None
        check(dialogs == [confirmation], "first session load did not show discard confirmation")
        check(await save_edits(page, field) == before, "canceled session changed the edits")
        await expect(calibration).to_have_value("3")
        await csv_export(page, CSV_CURRENT)
        print("PASS canceled session confirmation, status, JSON, calibration and CSV")

        async def confirm_load(dialog):
            dialogs.append((dialog.type, dialog.message))
            await dialog.accept()

        page.once("dialog", confirm_load)
        await choose(page, load, target)
        try:
            await expect(status).to_have_text("Session loaded.")
        except AssertionError:
            raise CheckFailed("confirmed session did not load after cancellation") from None
        check(dialogs == [confirmation, confirmation], "reselected session did not show discard confirmation")
        check(await save_edits(page, field) == sidecar, "confirmed session differs from saved edits")
        await expect(calibration).to_have_value("2")
        await csv_export(page, CSV_SECOND)
        print("PASS reselected session confirmation, status, JSON, calibration and CSV")


async def uncalibrated_flow(browser, origin, launch_url, tiff, sidecar):
    first_row = b"1,1,60,px^2,,,\r\n"
    second_row = b"1,2,32,px^2,,,\r\n"
    payload = {"name": "edits.json", "mimeType": "application/json", "buffer": sidecar}
    async with viewer(browser, origin, launch_url) as page:
        field = await open_image(page, origin, tiff, "16", [0, 255])
        await choose(page, button(field, "Load edits"), payload)
        await expect(field.get_by_role("status")).to_have_text("Session loaded.")
        inspection = page.locator('.pane-inspection[data-field="A"]')
        calibration = inspection.get_by_role("textbox", name="Calibration (nm/px)")
        await expect(calibration).to_have_value("2")
        await calibration.fill("")
        await expect(calibration).to_have_value("")
        await csv_export(page, second_row)
        saved = await save_edits(page, field)
        check(saved != sidecar, "clearing calibration did not change the saved session")

    async with viewer(browser, origin, launch_url) as page:
        field = await open_image(page, origin, tiff, "16", [0, 255])
        inspection = page.locator('.pane-inspection[data-field="A"]')
        calibration = inspection.get_by_role("textbox", name="Calibration (nm/px)")
        await rectangle(page, field, 48, 50, 58, 55)
        await calibration.fill("3")
        await csv_export(page, CSV_CURRENT)

        confirmation = (
            "confirm",
            f"Field A ({tiff['name']})\n\n"
            "Discard unsaved edits and any polygon draft and load this session?",
        )
        dialogs = []

        async def accept_expected(dialog):
            dialogs.append((dialog.type, dialog.message))
            if dialogs == [confirmation]:
                await dialog.accept()
            else:
                await dialog.dismiss()

        page.on("dialog", accept_expected)
        await choose(page, button(field, "Load edits"), {**payload, "buffer": saved})
        try:
            await expect(field.get_by_role("status")).to_have_text("Session loaded.")
        except AssertionError:
            raise CheckFailed("uncalibrated session did not load over calibrated edits") from None
        check(await calibration.input_value() == "", "calibration leaked into restored session")
        check(await save_edits(page, field) == saved, "uncalibrated session differs after roundtrip")

        first = inspection.get_by_role("group", name="Polygon 1", exact=True)
        await expect(first.get_by_text("Excluded", exact=True)).to_be_visible()
        await csv_export(page, second_row)
        await button(first, "Actions for Polygon 1").click()
        await button(first, "Reinclude").click()
        await expect(first.get_by_text("Excluded", exact=True)).to_be_hidden()
        await csv_export(page, first_row + second_row)
        check(dialogs == [confirmation], "uncalibrated session load showed unexpected dialogs")
        await verify_masks(page, inspection)
        print("PASS uncalibrated restore, CSV and mask pixels")


async def run(temp):
    async with local_api(temp) as (origin, launch_url):
        playwright = await asyncio.wait_for(async_playwright().start(), 8)
        try:
            browser = await playwright.chromium.launch(
                timeout=8000, downloads_path=temp,
                args=[f"--proxy-server={origin}", f"--proxy-bypass-list=<-loopback>;{origin}",
                      "--host-resolver-rules=MAP * ~NOTFOUND",
                      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
            )
            try:
                async with asyncio.timeout(45):
                    tiff = fixture("source.tiff", "image/tiff", "I;16", (1000, 5000), "TIFF")
                    await preferences_flow(browser, origin, launch_url)
                    sidecar = await polygon_flow(browser, origin, launch_url, tiff)
                    await restore_flow(browser, origin, launch_url, tiff, sidecar)
                    await uncalibrated_flow(browser, origin, launch_url, tiff, sidecar)
                    await corrupt_restore_flow(browser, origin, launch_url, tiff, sidecar)
                    await canceled_restore_flow(browser, origin, launch_url, tiff, sidecar, temp)
            finally:
                await asyncio.wait_for(browser.close(), 3)
        finally:
            await asyncio.wait_for(playwright.stop(), 3)


if __name__ == "__main__":
    # Playwright errors can include the launch fragment and filesystem paths.
    # Suppress driver diagnostics and report only fixed labels or exception types.
    import sys

    with open(os.devnull, "w") as quiet:
        os.dup2(quiet.fileno(), 2)
    stage = "load offline browser dependencies"
    try:
        from PIL import Image
        from playwright.async_api import async_playwright, expect

        expect.set_options(timeout=UI_TIMEOUT)
        stage = "run localhost round trip"
        with TemporaryDirectory(prefix="microseg-roundtrip-") as temp:
            os.environ["TMPDIR"] = temp
            asyncio.run(run(temp))
    except CheckFailed as error:
        print(f"FAIL {error}")
        sys.exit(1)
    except Exception as error:
        print(f"FAIL {stage} ({type(error).__name__})")
        sys.exit(1)
    print("PASS local browser round trip")
