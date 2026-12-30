"""Exercise raw suggestion scores in the built viewer with synthetic routes."""

import json
import mimetypes
import os
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from morphology import HEIGHT, WIDTH, choose, download, mask, square
from smoke import DIST, ORIGIN, TOKEN, export_controls, object_action, png, setting


def run():
    original = png(WIDTH, HEIGHT, b"\x25\x35\x45")
    other = png(WIDTH, HEIGHT, b"\x45\x55\x65")
    cells = square(28, 20, 36, 28)
    first = mask(1, cells)["mask"]
    second = mask(2, square(10, 10, 14, 14))["mask"]
    third = mask(3, square(38, 30, 41, 33))["mask"]
    suggested = []

    def fulfill(route):
        request = route.request
        url = urlsplit(request.url)
        assert f"{url.scheme}://{url.netloc}" == ORIGIN and not url.query
        if url.path in ("/api/images/preview", "/api/images/suggest"):
            body = request.post_data_buffer
            assert request.method == "POST" and body in (original, other)
            assert request.headers["authorization"] == f"Bearer {TOKEN}"
            assert request.headers["content-type"] == "application/octet-stream"
            if url.path.endswith("/preview"):
                route.fulfill(body=body, content_type="image/png", headers={"X-Image-Bit-Depth": "8"})
            else:
                prompt = json.loads(request.headers["x-microseg-prompt"])
                assert prompt["points"] == [[WIDTH // 2, HEIGHT // 2, 1]] and prompt["box"] is None
                result = {"model": prompt["model"], "requestId": prompt["requestId"], "masks": [first]}
                if body == original:
                    result.update(masks=[first, second, third], predictedIous=[0, 1.5, -0.25])
                suggested.append(body)
                route.fulfill(json=result)
            return
        if url.path == "/favicon.ico":
            route.fulfill(status=404)
            return
        assert request.method == "GET" and (url.path == "/" or url.path.startswith("/assets/"))
        path = (DIST / (url.path.lstrip("/") or "index.html")).resolve()
        assert path.is_relative_to(DIST) and path.is_file()
        route.fulfill(path=str(path), content_type=mimetypes.guess_type(path)[0])

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"))
        context = browser.new_context(viewport={"width": 1280, "height": 800}, service_workers="block")
        context.route("**/*", fulfill)
        page = context.new_page()
        page.set_default_timeout(5000)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))

        def button(name, scope=page):
            return scope.get_by_role("button", name=name, exact=True)

        def open_review():
            if not review.is_visible():
                inspector.locator(".mask-score-review summary").press("Enter")
            expect(threshold).to_be_visible()

        def request_candidates(pane):
            button("Mask suggestions").click()
            button("Positive point", inspector).click()
            pane.locator(".viewport").press("Space")
            button("Get suggestions", inspector).click()
            expect(button("Accept candidate", inspector)).to_be_enabled()

        def exports():
            controls = export_controls(inspector)
            values = (download(page, button("Included objects CSV", controls)),
                      download(page, button("Download mask PNG for Mask 1", controls)))
            page.keyboard.press("Escape")
            return values

        def clean():
            return page.evaluate("dispatchEvent(new Event('beforeunload', { cancelable: true }))")

        page.goto(f"{ORIGIN}/#token={TOKEN}")
        setting(page, "EN")
        choose(page, button("Open image"), "scored.png", "image/png", original)
        a = page.get_by_role("region", name="Field A", exact=True)
        b = page.get_by_role("region", name="Field B", exact=True)
        inspector = page.get_by_role("complementary", name="Inspector", exact=True)
        review = inspector.get_by_role("group", name="Review mask scores", exact=True)
        threshold = review.get_by_role("spinbutton", name="Score threshold", exact=True)
        low = button("Mask 1 · Predicted IoU 0", review)
        high = button("Mask 2 · Predicted IoU 1.5", review)
        empty = review.get_by_text("No scored masks below the threshold.", exact=True)
        undo, redo = button("Undo"), button("Redo")
        save = button("Save edits", a)

        open_review()
        expect(threshold).to_have_value("0.5")
        expect(review.get_by_text("do not carry over on reload", exact=False)).to_be_visible()
        expect(empty).to_be_visible()
        assert clean()
        request_candidates(a)
        expect(empty).to_be_visible()
        expect(button("Candidate 1 · 64 pixels · Predicted IoU 0", inspector)).to_be_visible()
        expect(button("Candidate 3 · 9 pixels · Predicted IoU -0.25", inspector)).to_be_visible()
        button("Accept candidate", inspector).click()
        button("Candidate 2 · 16 pixels · Predicted IoU 1.5", inspector).click()
        button("Accept candidate", inspector).click()
        button("Mask suggestions").click()
        expect(low).to_have_attribute("aria-pressed", "false")
        expect(high).to_have_count(0)
        threshold.fill("0")
        expect(empty).to_be_visible()
        threshold.fill("1.5")
        expect(low).to_be_visible()
        expect(high).to_have_count(0)
        threshold.fill("1.5001")
        expect(high).to_have_attribute("aria-pressed", "true")
        threshold.fill("0.5")
        page.keyboard.press("Tab")
        expect(low).to_be_focused()
        page.keyboard.press("Enter")
        row = inspector.get_by_role("group", name="Mask 1", exact=True)
        expect(button("Mask 1", row)).to_have_attribute("aria-pressed", "true")
        object_action(row, "Exclude")
        expect(low).to_have_attribute("aria-pressed", "true")
        expect(inspector.get_by_role("group", name="Included total")).to_contain_text("16 pixels")
        before = download(page, save)
        assert json.loads(before)["polygons"] == [mask(1, cells, excluded=True), {"id": 2, "excluded": False, "mask": second}]
        before_exports = exports()
        assert before_exports[0].splitlines()[1].startswith(b"1,2,16,px^2,")
        threshold.fill("0")
        expect(empty).to_be_visible()
        threshold.fill("0.5")
        expect(undo).to_be_enabled()
        expect(redo).to_be_disabled()
        assert not clean()
        assert download(page, save) == before and exports() == before_exports

        button("Remove pixels", inspector).click()
        a.locator(".viewport").press("Space")
        button("Exit brush", inspector).click()
        expect(empty).to_be_visible()
        brushed = cells - {(WIDTH // 2, HEIGHT // 2)}
        assert json.loads(download(page, save))["polygons"][0] == mask(1, brushed, excluded=True)
        undo.click()
        expect(low).to_have_attribute("aria-pressed", "true")
        assert download(page, save) == before and exports() == before_exports
        redo.click()
        expect(empty).to_be_visible()
        undo.click()
        expect(low).to_be_visible()

        choose(page, button("Add images"), "legacy.png", "image/png", other)
        banner = page.get_by_role("banner")
        button("Field B", banner).click()
        request_candidates(b)
        expect(button("Candidate 1 · 64 pixels", inspector)).to_be_visible()
        button("Accept candidate", inspector).click()
        button("Mask suggestions").click()
        open_review()
        expect(empty).to_be_visible()
        button("Field A", banner).click()
        open_review()
        expect(low).to_be_visible()

        page.set_viewport_size({"width": 320, "height": 800})
        setting(page, "JA")
        jp = page.get_by_role("group", name="マスクのスコアを確認", exact=True)
        jp_threshold = jp.get_by_role("spinbutton", name="スコアのしきい値", exact=True)
        jp_threshold.press("Shift+Tab")
        expect(page.locator(".mask-score-review summary")).to_be_focused()
        page.keyboard.press("Tab")
        expect(jp_threshold).to_be_focused()
        page.keyboard.press("Control+a")
        page.keyboard.type("2")
        expect(jp_threshold).to_have_value("2")
        page.keyboard.press("Tab")
        jp_row = button("マスク 1 · 予測 IoU 0", jp)
        expect(jp_row).to_be_focused()
        page.keyboard.press("Tab")
        jp_high = button("マスク 2 · 予測 IoU 1.5", jp)
        expect(jp_high).to_be_focused()
        page.keyboard.press("Space")
        expect(jp_high).to_have_attribute("aria-pressed", "true")
        assert page.evaluate("document.documentElement.scrollWidth") == 320
        assert jp.evaluate("node => node.scrollWidth === node.clientWidth")

        setting(page, "EN")
        threshold.fill("1.6")
        expect(high).to_be_visible()
        page.once("dialog", lambda dialog: dialog.accept())
        page.reload()
        choose(page, button("Open image"), "scored.png", "image/png", original)
        choose(page, button("Load edits", a), "scored.json", "application/json", before)
        expect(a.get_by_text("Session loaded.", exact=True)).to_be_visible()
        open_review()
        expect(threshold).to_have_value("0.5")
        threshold.fill("1.6")
        expect(empty).to_be_visible()
        expect(undo).to_be_disabled()
        expect(redo).to_be_disabled()
        assert clean()
        assert download(page, save) == before and exports() == before_exports
        assert suggested == [original, other]
        assert not errors, errors
        browser.close()

    print("PASS synthetic mask confidence review")


if __name__ == "__main__":
    run()
