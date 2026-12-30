"""Check in-pane before/after against rendered synthetic images in Chromium."""

import base64
import json
from math import floor
import os
import struct
import zlib

from playwright.sync_api import expect, sync_playwright

from adjustments import decode, fulfill, position, session_for
from morphology import choose, download
from recovery import enable, records, saved
from scalebar import HEIGHT, WIDTH, fixture
from smoke import ORIGIN, TOKEN, export_controls, setting


SAMPLES = ((32, 25), (80, 25), (112, 25), (39, 63), (127, 63), (70, 75),
           (99, 75), (65, 44.5), (103, 60), (107, 60), (120, 89))


def rgba_fixture():
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    rows = [bytearray(b"\0" + bytes((48, 48, 48, 255)) * WIDTH) for _ in range(HEIGHT)]
    for x, y, w, h, value, alpha in (
        (24, 18, 16, 18, 96, 255), (80, 25, 1, 1, 240, 255), (112, 25, 1, 1, 240, 255),
        (25, 58, 26, 13, 184, 128), (117, 54, 22, 20, 184, 128), (62, 70, 42, 10, 0, 0),
        (94, 88, 40, 3, 240, 255),
    ):
        for row in rows[y:y + h]:
            row[1 + 4 * x:1 + 4 * (x + w)] = bytes((value, value, value, alpha)) * w
    header = struct.pack(">IIBBBBB", WIDTH, HEIGHT, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(b"".join(rows))) + chunk(b"IEND", b"")


def rendered(pane):
    viewport = pane.locator(".viewport")
    screenshot = viewport.screenshot()
    box = viewport.bounding_box()
    assert box
    points = [position(pane, *point) for point in SAMPLES]
    local = [(floor(x - box["x"]), floor(y - box["y"])) for x, y in points]
    assert all(0 <= x < box["width"] and 0 <= y < box["height"] for x, y in local), local
    pixels = pane.page.evaluate("""async ([png, points]) => {
        const image = new Image();
        image.src = 'data:image/png;base64,' + png;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 0, 0);
        return points.map(([x, y]) => Array.from(ctx.getImageData(x, y, 1, 1).data));
    }""", [base64.b64encode(screenshot).decode(), local])
    return dict(zip(SAMPLES, pixels))


def check_split(pane, divider, original, adjusted):
    actual = rendered(pane)
    box = pane.locator(".viewport").bounding_box()
    assert box
    boundary = box["x"] + box["width"] * divider / 100
    sides = {}
    for point, rgba in actual.items():
        x, _ = position(pane, *point)
        if abs(x - boundary) <= 2:
            continue  # The divider itself is drawn over the image.
        left = x < boundary
        sides[point] = left
        expected = (original if left else adjusted)[point]
        assert all(abs(value - target) <= 1 for value, target in zip(rgba, expected)), (point, rgba, expected)
    assert set(sides.values()) == {False, True}
    return sides


def run():
    original = rgba_fixture()
    other, replacement = fixture(136), fixture(176)
    previews = {data: (data, "8") for data in (original, other, replacement)}
    errors, suggestions = [], []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"))
        context = browser.new_context(viewport={"width": 1280, "height": 750}, service_workers="block")
        context.route("**/*", lambda route: fulfill(route, original, previews, suggestions))
        page = context.new_page()
        page.set_default_timeout(5000)
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("dialog", lambda dialog: dialog.accept())

        def button(name, scope=page):
            return scope.get_by_role("button", name=name, exact=True)

        def controls(pane, language="EN"):
            label = "Display adjustments" if language == "EN" else "表示調整"
            button(label, pane).press("Enter")
            group = pane.get_by_role("group", name=label, exact=True)
            expect(group).to_be_visible()
            return group

        def switch(pane, on, value=None):
            group = controls(pane)
            toggle = group.get_by_role("checkbox", name="Before / after", exact=True)
            divider = group.get_by_role("slider", name="Divider", exact=True)
            expect(toggle).to_be_checked(checked=not on)
            toggle.press("Space")
            expect(toggle).to_be_checked(checked=on)
            if on:
                expect(divider).to_have_value(str(value))
            else:
                expect(divider).to_have_count(0)
            toggle.press("Escape")

        def evidence():
            artifacts = [download(page, button("Save edits", a))]
            for name in ("Included objects CSV", "Download mask PNG for Mask 1"):
                artifacts.append(download(page, button(name, export_controls(inspector))))
            page.keyboard.press("Escape")
            return artifacts

        page.goto(f"{ORIGIN}/#token={TOKEN}")
        setting(page, "EN")
        enable(page, True)
        choose(page, button("Open image"), "source.png", "image/png", original)
        a = page.get_by_role("region", name="Field A", exact=True)
        b = page.get_by_role("region", name="Field B", exact=True)
        viewport = a.locator(".viewport")
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        picture = a.get_by_role("img", name="source.png", exact=True)
        expect(picture).to_have_js_property("naturalWidth", WIDTH)
        group = controls(a)
        toggle = group.get_by_role("checkbox", name="Before / after", exact=True)
        divider = group.get_by_role("slider", name="Divider", exact=True)
        expect(toggle).not_to_be_checked()
        expect(divider).to_have_count(0)
        toggle.press("Escape")

        choose(page, button("Load edits", a), "fixture.json", "application/json", session_for(original))
        expect(a.get_by_text("Session loaded.", exact=True)).to_be_visible()
        expect(inspector.locator(".selection-measurement strong")).to_have_text("256 nm²")
        baseline = evidence()
        assert baseline[1].splitlines()[1:] == [b"1,1,64,px^2,256,nm^2,2", b"1,2,60,px^2,240,nm^2,2"]
        width, height, rgba = decode(page, baseline[2])
        assert (width, height) == (WIDTH, HEIGHT)
        assert rgba == [value for y in range(HEIGHT) for x in range(WIDTH)
                        for value in ((255, 255, 255, 255) if 100 <= x < 108 and 56 <= y < 64 else (0, 0, 0, 255))]
        raw = rendered(a)
        group = controls(a)
        contrast = group.get_by_role("slider", name="Contrast", exact=True)
        contrast.press("End")
        contrast.press("Escape")
        contrasted = rendered(a)
        assert raw[(112, 25)][0] == 240 and contrasted[(112, 25)][0] == 255
        assert raw[(127, 63)] != contrasted[(127, 63)]  # Semitransparent fixture.

        group = controls(a)
        toggle.press("Space")
        expect(divider).to_have_value("50")
        expect(divider).to_have_attribute("aria-valuetext", "50% original")
        for _ in range(10):
            divider.press("ArrowRight")
        expect(divider).to_have_value("60")
        divider.press("Escape")
        check_split(a, 60, raw, contrasted)
        expect(picture).to_have_count(1)

        switch(a, False)
        group = controls(a)
        denoise = group.get_by_role("checkbox", name="Noise reduction", exact=True)
        denoise.press("Space")
        denoise.press("Escape")
        expect(a.locator(".preview-denoise")).to_be_visible()
        smoothed = rendered(a)
        assert abs(smoothed[(112, 25)][0] - 152) <= 1
        switch(a, True, 60)
        check_split(a, 60, raw, smoothed)

        switch(a, False)
        group = controls(a)
        mode = group.get_by_role("combobox", name="Frequency filter", exact=True)
        mode.select_option("high")
        mode.press("Escape")
        expect(a.locator(".preview-frequency")).to_be_visible()
        filtered = rendered(a)
        assert filtered[(112, 25)] != smoothed[(112, 25)]
        switch(a, True, 60)
        fit_sides = check_split(a, 60, raw, filtered)

        fit = picture.bounding_box()
        assert fit
        button("Zoom in", a).click()
        x, y = position(a, 80, 47)
        page.mouse.move(x, y)
        page.mouse.down(button="middle")
        page.mouse.move(x + 110, y - 24)
        page.mouse.up(button="middle")
        moved = picture.bounding_box()
        assert moved and abs(moved["width"] - 1.25 * fit["width"]) < 0.1
        assert abs(moved["x"] + moved["width"] / 2 - fit["x"] - fit["width"] / 2 - 110) < 1
        for selector in (".polygon-overlay", ".mask-overlay"):
            assert a.locator(selector).bounding_box() == moved
        controls(a)
        divider.press("End")
        divider.press("Escape")
        moved_raw = rendered(a)
        controls(a)
        divider.press("Home")
        divider.press("Escape")
        moved_filtered = rendered(a)
        assert moved_raw[(80, 25)] != moved_filtered[(80, 25)]
        controls(a)
        divider.fill("60")
        expect(divider).to_have_attribute("aria-valuetext", "60% original")
        divider.press("Escape")
        panned_sides = check_split(a, 60, moved_raw, moved_filtered)
        assert fit_sides[(80, 25)] and not panned_sides[(80, 25)]
        button("Fit", a).click()
        assert picture.bounding_box() == fit
        check_split(a, 60, raw, filtered)

        button("Detect scale bar", inspector).press("Enter")
        expect(inspector.get_by_text("40 px (x 94, y 88)", exact=True)).to_be_visible()
        inspector.get_by_role("textbox", name="Printed length", exact=True).press("Escape")
        button("Mask suggestions").click()
        button("Positive point", inspector).click()
        page.mouse.click(*position(a, 112, 40))
        button("Get suggestions", inspector).click()
        expect(button("Show candidate", inspector)).to_have_attribute("aria-pressed", "true")
        assert len(suggestions) == 1 and suggestions[0]["points"] == [[112, 40, 1]]
        button("Mask suggestions").click()
        assert evidence() == baseline and records(page) == []
        assert page.evaluate("dispatchEvent(new Event('beforeunload', { cancelable: true }))")
        for name in ("Undo", "Redo"):
            expect(button(name)).to_be_disabled()

        button("New polygon").click()
        for x, y in ((73, 32), (115, 32), (115, 40), (73, 40)):
            page.mouse.click(*position(a, x - .5, y - .5))
        viewport.press("Enter")
        expect(a.locator(".polygon-line")).to_have_count(2)
        expect(a.locator(".polygon-line").last).to_have_attribute("points", "73,32 115,32 115,40 73,40")
        button("Mask 1", inspector).click()
        saved(page)
        draft = records(page)
        edited = evidence()
        assert len(draft) == 1 and json.loads(draft[0]["json"]) == json.loads(edited[0])
        assert edited[1].splitlines()[-1] == b"1,3,336,px^2,1344,nm^2,2" and edited[2] == baseline[2]

        controls(a)
        reset = button("Reset display", group)
        reset.press("Enter")
        expect(toggle).not_to_be_checked()
        expect(divider).to_have_count(0)
        expect(contrast).to_have_value("100")
        expect(mode).to_have_value("off")
        expect(denoise).not_to_be_checked()
        reset.press("Escape")
        assert rendered(a)[(112, 25)] == raw[(112, 25)]
        assert records(page) == draft and evidence() == edited
        button("Undo").click()
        expect(a.locator(".polygon-line")).to_have_count(1)
        switch(a, True, 50)
        button("Redo").click()
        expect(a.locator(".polygon-line")).to_have_count(2)
        button("Mask 1", inspector).click()
        saved(page)

        page.reload()
        choose(page, button("Open image"), "source.png", "image/png", original)
        switch(a, True, 50)
        button("Recover draft", a).press("Enter")
        button("Restore", a).press("Enter")
        expect(a.get_by_text("Draft restored. Save JSON to keep a copy.", exact=True)).to_be_visible()
        assert evidence() == edited
        switch(a, False)
        switch(a, True, 50)

        choose(page, button("Add images"), "other.png", "image/png", other)
        banner = page.get_by_role("banner")
        button("Field comparison", banner).click()
        expect(b.get_by_alt_text("other.png", exact=True)).to_be_visible()
        group_b = controls(b)
        toggle_b = group_b.get_by_role("checkbox", name="Before / after", exact=True)
        divider_b = group_b.get_by_role("slider", name="Divider", exact=True)
        expect(toggle_b).not_to_be_checked()
        toggle_b.press("Space")
        divider_b.press("ArrowRight")
        expect(divider_b).to_have_value("51")
        divider_b.press("Escape")
        choose(page, button("Open another image", b), "replacement.png", "image/png", replacement)
        expect(b.get_by_alt_text("replacement.png", exact=True)).to_be_visible()
        switch(b, True, 50)
        switch(b, False)
        switch(a, False)

        button("Field B", b).click()
        button("Single field", banner).click()
        page.set_viewport_size({"width": 320, "height": 700})
        group_b = controls(b)
        toggle_b.press("Space")
        page.keyboard.press("Tab")
        expect(divider_b).to_be_focused()
        divider_b.press("ArrowRight")
        expect(divider_b).to_have_attribute("aria-valuetext", "51% original")
        expect(group_b).to_be_in_viewport(ratio=1)
        divider_b.press("Escape")
        expect(button("Display adjustments", b)).to_be_focused()

        setting(page, "JA")
        narrow = page.get_by_role("region", name="視野 B", exact=True)
        group_ja = controls(narrow, "JA")
        expect(group_ja).to_be_in_viewport(ratio=1)
        toggle_ja = group_ja.get_by_role("checkbox", name="調整前／後", exact=True)
        divider_ja = group_ja.get_by_role("slider", name="境界位置", exact=True)
        expect(toggle_ja).to_be_checked()
        toggle_ja.press("Space")
        expect(divider_ja).to_have_count(0)
        toggle_ja.press("Space")
        expect(toggle_ja).to_be_checked()
        page.keyboard.press("Tab")
        expect(divider_ja).to_be_focused()
        divider_ja.press("ArrowLeft")
        expect(divider_ja).to_have_attribute("aria-valuetext", "調整前 50%")
        expect(group_ja).to_be_in_viewport(ratio=1)
        divider_ja.press("Escape")
        expect(button("表示調整", narrow)).to_be_focused()
        assert page.evaluate("document.documentElement.scrollWidth") == 320
        assert not errors, errors
        browser.close()

    print("PASS synthetic before/after comparison")


if __name__ == "__main__":
    run()
