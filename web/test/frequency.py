"""Exercise built FFT previews with intercepted synthetic files and real rendered pixels."""

import json
import os

from playwright.sync_api import expect, sync_playwright

from adjustments import check_pixel, fulfill, position, session_for
from morphology import choose, download
from recovery import enable, records, saved
from scalebar import HEIGHT, WIDTH, fixture
from smoke import ORIGIN, TOKEN, export_controls, png, setting


def run():
    # The padded image is constant in y with a single impulse in x.
    original = fixture(48, (80, 0, 1, HEIGHT, 168))
    bar = fixture(48, (94, 88, 40, 3, 240))
    large = png(1025, 120, b"\x40", color_type=0)
    previews = {data: (data, "8") for data in (original, bar, large)}
    errors, suggestions = [], []

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"))
        context = browser.new_context(viewport={"width": 1280, "height": 750}, service_workers="block")
        context.route("**/*", lambda route: fulfill(route, original, previews, suggestions))
        page = context.new_page()
        page.set_default_timeout(5000)
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("dialog", lambda dialog: dialog.accept())
        page.goto(f"{ORIGIN}/#token={TOKEN}")
        setting(page, "EN")
        enable(page, True)

        def button(name, scope=page):
            return scope.get_by_role("button", name=name, exact=True)

        a = page.get_by_role("region", name="Field A", exact=True)
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        controls = a.get_by_role("group", name="Display adjustments", exact=True)
        mode = controls.get_by_role("combobox", name="Frequency filter", exact=True)
        cutoff = controls.get_by_role("slider", name="Cutoff (cycles/source pixel)", exact=True)
        layer = a.locator(".preview-frequency")
        trigger = button("Display adjustments", a)

        def select(value):
            trigger.press("Enter")
            mode.select_option(value)
            mode.press("Escape")

        def ready():
            expect(layer).to_be_visible()
            assert layer.evaluate("c => [c.width, c.height]") == [WIDTH, HEIGHT]

        def evidence():
            result = [download(page, button("Save edits", a))]
            for name in ("Included objects CSV", "Download mask PNG for Mask 1"):
                result.append(download(page, button(name, export_controls(inspector))))
            page.keyboard.press("Escape")
            return result

        choose(page, button("Open image"), "impulse.png", "image/png", original)
        picture = a.get_by_alt_text("impulse.png", exact=True)
        expect(picture).to_have_js_property("naturalWidth", WIDTH)
        url = picture.get_attribute("src")
        choose(page, button("Load edits", a), "session.json", "application/json", session_for(original))
        expect(a.get_by_text("Session loaded.", exact=True)).to_be_visible()
        baseline = evidence()
        assert baseline[1].splitlines()[1:] == [b"1,1,64,px^2,256,nm^2,2", b"1,2,60,px^2,240,nm^2,2"]
        outline = a.locator(".polygon-line").get_attribute("points")
        expect(layer).to_have_count(0)
        check_pixel(a, 80, 25, 168)
        trigger.press("Enter")
        expect(mode).to_have_value("off")
        expect(cutoff).to_have_count(0)
        mode.select_option(label="Low pass")
        expect(cutoff).to_have_value("0.1")
        cutoff.press("Escape")
        ready()
        # At 0.10 cycles/px the retained bins are -25..25 of 256.
        check_pixel(a, 80, 25, round(48 + 120 * 51 / 256))
        check_pixel(a, 81, 25, 70)
        select("high")
        ready()
        check_pixel(a, 80, 25, round(128 + 120 * (1 - 51 / 256)))
        check_pixel(a, 81, 25, 106)
        check_pixel(a, 104, 60, (98, 205, 171), tolerance=3)
        expect(picture).to_have_attribute("src", url)
        expect(a.locator(".polygon-line")).to_have_attribute("points", outline)
        expect(inspector.locator(".selection-measurement strong")).to_have_text("256 nm²")
        for name in ("Undo", "Redo"):
            expect(button(name)).to_be_disabled()
        assert page.evaluate("dispatchEvent(new Event('beforeunload', { cancelable: true }))")
        assert evidence() == baseline and records(page) == []

        button("Zoom in", a).click()
        button("Mask suggestions").click()
        button("Positive point", inspector).click()
        page.mouse.click(*position(a, 80, 58))
        button("Get suggestions", inspector).click()
        expect(button("Show candidate", inspector)).to_have_attribute("aria-pressed", "true")
        assert len(suggestions) == 1 and suggestions[0]["points"] == [[80, 58, 1]]
        button("Mask suggestions").click()
        button("Fit", a).click()

        trigger.press("Enter")
        cutoff.press("End")
        expect(cutoff).to_have_value("0.5")
        cutoff.press("Escape")
        ready()
        check_pixel(a, 80, 25, 128)
        select("off")
        expect(layer).to_have_count(0)
        check_pixel(a, 80, 25, 168)
        trigger.press("Enter")
        reset = button("Reset display", controls)
        reset.press("Enter")
        mode.select_option("high")
        expect(cutoff).to_have_value("0.1")
        controls.get_by_role("checkbox", name="Noise reduction").press("Space")
        contrast = controls.get_by_role("slider", name="Contrast")
        contrast.press("End")
        contrast.press("Escape")
        ready()
        check_pixel(a, 80, 25, 227)  # Denoise, high pass (194), then CSS contrast.
        inspector.get_by_role("textbox", name="Calibration (nm/px)").fill("3")
        saved(page)
        draft = records(page)
        edited = evidence()
        assert len(draft) == 1 and json.loads(draft[0]["json"]) == json.loads(edited[0])
        assert edited[1].splitlines()[1] == b"1,1,64,px^2,576,nm^2,3" and edited[2] == baseline[2]
        trigger.press("Enter")
        reset.press("Enter")
        expect(mode).to_have_value("off")
        expect(contrast).to_have_value("100")
        reset.press("Escape")
        expect(layer).to_have_count(0)
        check_pixel(a, 80, 25, 168)
        assert records(page) == draft
        assert not page.evaluate("dispatchEvent(new Event('beforeunload', { cancelable: true }))")

        page.reload()
        choose(page, button("Open image"), "impulse.png", "image/png", original)
        select("low")
        ready()
        button("Recover draft", a).press("Enter")
        button("Restore", a).press("Enter")
        expect(a.get_by_text("Draft restored. Save JSON to keep a copy.", exact=True)).to_be_visible()
        ready()
        assert evidence() == edited
        check_pixel(a, 80, 25, 72)
        select("off")

        # Deliver a stale result after a newer real worker has finished.
        page.evaluate("""() => {
            window.NativeWorker = Worker;
            window.Worker = class {
                postMessage({pixels}) { window.late = () => this.onmessage({data: pixels.data}); }
                terminate() { window.stopped = true; }
            };
        }""")
        select("low")
        page.wait_for_function("!!window.late")
        page.evaluate("() => { window.Worker = window.NativeWorker; }")
        select("high")
        ready()
        assert page.evaluate("window.stopped")
        page.evaluate("window.late()")
        check_pixel(a, 80, 25, 224)
        page.evaluate("() => { window.Worker = class { constructor() { throw new Error('unavailable'); } }; }")
        select("low")
        expect(a.get_by_role("alert").filter(has_text="Frequency filter failed")).to_be_visible()
        check_pixel(a, 80, 25, 168)
        page.evaluate("() => { window.Worker = window.NativeWorker; }")
        select("high")
        ready()

        button("New polygon").click()
        for key in ("Space", "Shift+ArrowRight", "Space", "Shift+ArrowDown", "Space", "Enter"):
            a.locator(".viewport").press(key)
        lines = a.locator(".polygon-line")
        expect(lines).to_have_count(2)
        button("Undo").click()
        expect(lines).to_have_count(1)
        select("low")
        ready()
        button("Redo").click()
        expect(lines).to_have_count(2)

        choose(page, button("Open another image", a), "bar.png", "image/png", bar)
        expect(a.get_by_alt_text("bar.png")).to_be_visible()
        expect(layer).to_have_count(0)
        trigger.press("Enter")
        expect(mode).to_have_value("off")
        mode.select_option("low")
        cutoff.press("Home")
        cutoff.press("Escape")
        ready()
        button("Detect scale bar", inspector).press("Enter")
        expect(inspector.get_by_text("40 px (x 94, y 88)", exact=True)).to_be_visible()
        inspector.get_by_role("textbox", name="Printed length", exact=True).press("Escape")

        page.set_viewport_size({"width": 320, "height": 700})
        setting(page, "JA")
        pane = page.get_by_role("region", name="視野 A", exact=True)
        ja_trigger = button("表示調整", pane)
        ja_trigger.press("Enter")
        group = pane.get_by_role("group", name="表示調整", exact=True)
        ja_mode = group.get_by_role("combobox", name="周波数フィルター", exact=True)
        button("表示をリセット", group).press("Tab")
        expect(ja_mode).to_be_focused()
        ja_mode.press("ArrowDown")
        expect(ja_mode).to_have_value("high")
        ja_mode.press("Tab")
        slider = group.get_by_role("slider", name="遮断周波数 (周期/元画像の1画素)", exact=True)
        expect(slider).to_be_focused()
        slider.press("ArrowRight")
        expect(slider).to_have_value("0.02")
        expect(pane.locator(".preview-frequency")).to_be_visible()
        expect(group).to_be_in_viewport(ratio=1)
        assert group.evaluate("el => el.scrollWidth <= el.clientWidth")
        slider.press("Escape")
        expect(ja_trigger).to_be_focused()
        assert page.evaluate("document.documentElement.scrollWidth") == 320

        choose(page, button("別の画像を開く", pane), "large.png", "image/png", large)
        expect(pane.get_by_alt_text("large.png")).to_be_visible()
        ja_trigger.press("Enter")
        expect(ja_mode).to_be_disabled()
        expect(group).to_contain_text("1024 px")
        expect(pane.locator(".preview-frequency")).to_have_count(0)
        assert not errors, errors
        browser.close()

    print("PASS synthetic frequency preview")


if __name__ == "__main__":
    run()
