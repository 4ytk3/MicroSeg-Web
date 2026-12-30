"""Linux only. Exercise the built viewer offline with an isolated Chromium profile."""
import base64
import hashlib
import json
import mimetypes
import os
from pathlib import Path
import signal
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
from smoke import DIST, ORIGIN, TOKEN, export_controls, object_action, png, setting

WIDTH, HEIGHT = 64, 48
ORIGINAL = png(WIDTH, HEIGHT, b"\x10\x30\x90")
OTHER = png(WIDTH, HEIGHT, b"\x11\x30\x90")
PIXELS = [int(4 <= x < 14 and 3 <= y < 9) for y in range(HEIGHT) for x in range(WIDTH)]
PACKED = bytes(int("".join(map(str, PIXELS[i:i+8])), 2) for i in range(0, len(PIXELS), 8))
DB = "microseg.recovery"


def route_fixture(route):
    request = route.request
    url = urlsplit(request.url)
    assert f"{url.scheme}://{url.netloc}" == ORIGIN and not url.query
    if url.path in ("/api/images/preview", "/api/images/suggest"):
        assert request.method == "POST" and request.headers["authorization"] == f"Bearer {TOKEN}"
        assert request.post_data_buffer in (ORIGINAL, OTHER)
        if url.path.endswith("preview"):
            route.fulfill(body=request.post_data_buffer, content_type="image/png", headers={"X-Image-Bit-Depth": "8"})
        else:
            prompt = json.loads(request.headers["x-microseg-prompt"])
            route.fulfill(json={"model": prompt["model"], "requestId": prompt["requestId"], "masks": [
                {"width": WIDTH, "height": HEIGHT, "data": base64.b64encode(PACKED).decode()}]})
        return
    if url.path == "/favicon.ico":
        route.fulfill(status=404)
        return
    assert request.method == "GET" and (url.path == "/" or url.path.startswith("/assets/"))
    path = (DIST / (url.path.lstrip("/") or "index.html")).resolve()
    assert path.is_relative_to(DIST) and path.is_file()
    route.fulfill(path=str(path), content_type=mimetypes.guess_type(path)[0])


def crash(context, profile):
    # Pin a PID before inspecting it. Require the unique temporary profile,
    # a browser process (no --type), and this Python process as an ancestor.
    # Walk only the descendants of this test runner, including the Playwright driver.
    matches = set()
    pending = [os.getpid()]
    while pending:
        parent = pending.pop()
        for children in Path(f"/proc/{parent}/task").glob("*/children"):
            try:
                for pid in map(int, children.read_text().split()):
                    if pid not in matches:
                        matches.add(pid)
                        pending.append(pid)
            except (FileNotFoundError, ProcessLookupError):
                continue
    targets = []
    try:
        for pid in matches:
            try:
                fd = os.pidfd_open(pid)
            except ProcessLookupError:
                continue
            try:
                args = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
                # Chromium can rewrite argv as a single space-separated process title.
                args = b" ".join(args).split()
                if (os.fsencode(f"--user-data-dir={profile}") not in args
                        or b"--remote-debugging-pipe" not in args
                        or any(a.startswith(b"--type=") for a in args)):
                    continue
                parent = pid
                while parent > 1 and parent != os.getpid():
                    parent = int(Path(f"/proc/{parent}/stat").read_text().rsplit(")", 1)[1].split()[1])
                executable = Path(f"/proc/{pid}/exe").resolve(strict=True).name.lower()
                if parent == os.getpid() and ("chrom" in executable or executable == "headless_shell"):
                    targets.append(os.dup(fd))
            except (FileNotFoundError, ProcessLookupError, PermissionError):
                continue
            finally:
                os.close(fd)
        if len(targets) != 1:
            raise RuntimeError("No unique test-owned Chromium browser")
        with context.expect_event("close", timeout=15000):
            signal.pidfd_send_signal(targets[0], signal.SIGKILL)
    finally:
        for fd in targets:
            os.close(fd)


def button(page, name):
    return page.get_by_role("button", name=name, exact=True)


def calibration(page):
    return page.get_by_role("textbox", name="Calibration (nm/px)")


def choose(page, label, data=ORIGINAL, name="private-original.png"):
    with page.expect_file_chooser() as chooser:
        button(page, label).click()
    chooser.value.set_files({"name": name, "mimeType": "application/json" if name.endswith(".json") else "image/png",
                             "buffer": data})


def download(page, label):
    with page.expect_download() as result:
        button(page, label).click()
    return result.value.path().read_bytes()


def evidence(page):
    expect(calibration(page)).to_have_value("2")
    expect(page.locator(".selection-measurement strong")).to_have_text("240 nm²")
    expect(page.locator(".polygon-row").first).to_contain_text("Excluded")
    session = download(page, "Save edits")
    doc = json.loads(session)
    assert doc["image"] == {"width": WIDTH, "height": HEIGHT, "sha256": hashlib.sha256(ORIGINAL).hexdigest()}
    assert doc["version"] == 2 and doc["calibration"] == 2 and doc["polygons"][0]["excluded"]
    assert base64.b64decode(doc["polygons"][1]["mask"]["data"]) == PACKED
    export_controls(page.locator(".pane-inspection"))
    csv = download(page, "Included objects CSV")
    assert csv.splitlines()[1:] == [b"1,2,60,px^2,240,nm^2,2"]
    export_controls(page.locator(".pane-inspection"))
    mask = download(page, "Download mask PNG for Mask 2")
    page.keyboard.press("Escape")
    actual = page.evaluate("""async bytes => {
        const bitmap = await createImageBitmap(new Blob([Uint8Array.from(bytes)], {type: 'image/png'}));
        const c = document.createElement('canvas');
        c.width = bitmap.width; c.height = bitmap.height;
        const ctx = c.getContext('2d');
        ctx.drawImage(bitmap, 0, 0);
        return [c.width, c.height, [...ctx.getImageData(0,0,c.width,c.height).data]];
    }""", list(mask))
    assert actual == [WIDTH, HEIGHT, [v for bit in PIXELS for v in (255*bit, 255*bit, 255*bit, 255)]]
    return session, csv, actual


def records(page, put=None):
    return page.evaluate("""async ([name, value]) => {
        if (!(await indexedDB.databases()).some(db => db.name === name)) return [];
        const db = await new Promise((resolve, reject) => {
            const r = indexedDB.open(name); r.onerror = () => reject(r.error); r.onsuccess = () => resolve(r.result);
        });
        return new Promise((resolve, reject) => {
            const tx = db.transaction('drafts', value ? 'readwrite' : 'readonly');
            const store = tx.objectStore('drafts');
            if (value) store.put(value);
            const all = store.getAll();
            tx.oncomplete = () => { db.close(); resolve(all.result); };
            tx.onabort = () => reject(tx.error);
        });
    }""", [DB, put])


def enable(page, enabled):
    button(page, "Settings").press("Enter")
    toggle = page.get_by_role("checkbox", name="Save recovery drafts")
    expect(toggle).to_be_enabled()
    if toggle.is_checked() != enabled:
        toggle.press("Space")
    expect(toggle).to_be_checked(checked=enabled)
    expect(toggle).to_be_enabled()
    page.keyboard.press("Escape")


def open_page(context, data=ORIGINAL, name="private-original.png"):
    page = context.new_page()
    page.goto(f"{ORIGIN}/#token={TOKEN}")
    setting(page, "EN")
    choose(page, "Open image", data, name)
    expect(calibration(page)).to_be_visible()
    return page


def saved(page):
    expect(page.locator('[data-draft-status="saved"]')).to_be_visible(timeout=10000)


def before_crash(context):
    page = open_page(context)
    setting(page, "JA")
    button(page, "設定").press("Enter")
    expect(page.get_by_role("checkbox", name="復旧用の下書きを保存")).not_to_be_checked()
    expect(page.locator("#draft-privacy")).to_contain_text("ポート")
    page.keyboard.press("Escape")
    setting(page, "EN")
    calibration(page).fill("1")
    page.wait_for_timeout(1000)
    assert records(page) == []
    calibration(page).fill("")
    enable(page, True)
    canvas = page.locator(".viewport")
    button(page, "New polygon").click()
    for key in ("Space", "Shift+ArrowRight", "Space", "Shift+ArrowDown", "Space"):
        canvas.press(key)
    page.wait_for_timeout(900)
    assert records(page) == []
    canvas.press("Enter")
    saved(page)
    legacy = download(page, "Save edits")
    assert json.loads(legacy)["version"] == 1 and json.loads(legacy)["calibration"] is None
    object_action(page.locator(".polygon-row").first, "Exclude")
    button(page, "Mask suggestions").click()
    button(page, "Positive point").click()
    canvas.press("Space")
    button(page, "Get suggestions").click()
    button(page, "Accept candidate").click()
    calibration(page).fill("2")
    saved(page)
    button(page, "Zoom in").click()
    baseline = evidence(page)
    rows = records(page)
    assert len(rows) == 1 and rows[0]["json"].encode() == baseline[0]
    assert not any(s in json.dumps(rows) for s in ("private-original", TOKEN, base64.b64encode(ORIGINAL).decode()))
    assert not page.evaluate("window.dispatchEvent(new Event('beforeunload', {cancelable:true}))")
    return baseline, legacy


def after_crash(context, baseline, legacy):
    other = open_page(context, OTHER)
    other.wait_for_timeout(1000)
    expect(button(other, "Recover draft")).to_have_count(0)
    other.close()
    page = open_page(context, name="renamed.png")
    page.set_viewport_size({"width": 360, "height": 740})
    trigger = button(page, "Recover draft")
    expect(trigger).to_be_visible()
    page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))")
    before = page.locator(".viewport img").get_attribute("style")
    trigger.press("Enter")
    expect(page.locator(".recovery-menu time")).to_be_visible()
    expect(button(page, "Restore")).to_be_in_viewport()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    button(page, "Later").press("Enter")
    expect(calibration(page)).to_have_value("")
    expect(button(page, "Drafts")).to_be_focused()
    page.wait_for_timeout(900)
    assert len(records(page)) == 1
    button(page, "Drafts").press("Enter")
    button(page, "Restore").press("Enter")
    expect(calibration(page)).to_have_value("2")
    expect(button(page, "Drafts")).to_be_focused()
    expect(page.locator(".viewport img")).to_have_attribute("style", before)
    page.set_viewport_size({"width": 1280, "height": 800})
    assert evidence(page) == baseline
    assert not page.evaluate("window.dispatchEvent(new Event('beforeunload', {cancelable:true}))")
    page.once("dialog", lambda d: d.accept())
    choose(page, "Load edits", legacy, "legacy.json")
    expect(calibration(page)).to_have_value("")
    expect(page.locator(".selection-measurement strong")).to_have_text("55 px²")
    page.close()


def edges(context, legacy):
    page = open_page(context)
    expect(button(page, "Recover draft")).to_be_visible()
    original = records(page)[0]
    # Rejecting an offer and switching views must not replace the existing record.
    calibration(page).fill("3")
    saved(page)
    button(page, "Recover draft").click()
    page.once("dialog", lambda d: d.dismiss())
    button(page, "Restore").click()
    expect(page.get_by_text("Session load canceled.", exact=True)).to_be_visible()
    expect(calibration(page)).to_have_value("3")
    page.keyboard.press("Escape")
    button(page, "Field comparison").click()
    button(page, "Single field").click()
    page.wait_for_timeout(900)
    good = records(page)
    assert original in good and len(good) == 2

    # Fail an update inside the transaction. Keep the previous good version.
    page.evaluate("""() => {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function(...args) {
            if (this.name === 'drafts') {
                IDBObjectStore.prototype.put = put;
                throw new DOMException('synthetic', 'QuotaExceededError');
            }
            return put.apply(this, args);
        };
    }""")
    calibration(page).fill("4")
    expect(page.get_by_role("alert")).to_contain_text("Storage full")
    assert records(page) == good
    assert json.loads(download(page, "Save edits"))["calibration"] == 4
    assert not page.evaluate("window.dispatchEvent(new Event('beforeunload', {cancelable:true}))")

    # A second tab edits the same bytes, independently of the first.
    second = open_page(context)
    expect(button(second, "Recover draft")).to_be_visible()
    calibration(second).fill("5")
    saved(second)
    assert sorted(json.loads(row["json"])["calibration"] for row in records(page)) == [2, 3, 5]
    page.bring_to_front()
    page.evaluate("""() => {
        const digest = crypto.subtle.digest;
        crypto.subtle.digest = function(...args) {
            crypto.subtle.digest = digest;
            return new Promise(resolve => { window.release = () => resolve(digest.apply(this, args)); });
        };
    }""")
    calibration(page).fill("6")
    page.wait_for_function("typeof window.release === 'function'")
    calibration(page).fill("7")
    saved(page)
    page.evaluate("window.release()")
    page.wait_for_timeout(300)
    rows = records(page)
    assert sorted(json.loads(row["json"])["calibration"] for row in rows) == [2, 5, 7]
    calibration(page).fill("8")
    enable(page, False)
    calibration(second).fill("9")
    page.wait_for_timeout(1100)
    assert records(page) == rows
    second.close()
    enable(page, True)
    expect(button(page, "Recover draft")).to_be_visible()
    page.close()

    # Damaged siblings remain untouched and do not hide valid records.
    page = open_page(context, OTHER)
    assert "previous" in original
    damaged = dict(original, json="{")
    rows = records(page, damaged)
    page.close()
    page = open_page(context)
    expect(page.get_by_role("alert")).to_contain_text("damaged")
    button(page, "Recover draft").click()
    expect(button(page, "Restore")).to_have_count(3)
    fallback = page.locator(".recovery-version").filter(has_text="Previous copy")
    button(fallback, "Restore").click()
    expect(page.get_by_text("Draft restored. Save JSON to keep a copy.", exact=True)).to_be_visible()
    assert download(page, "Save edits").decode() == original["previous"]["json"]
    button(page, "Zoom in").click()
    page.wait_for_timeout(900)
    assert records(page) == rows
    button(page, "Drafts").click()
    page.once("dialog", lambda d: d.accept())
    button(page, "Delete draft").first.click()
    expect(button(page, "Restore")).to_have_count(2)
    assert len(records(page)) == 2 and damaged in records(page)
    page.keyboard.press("Escape")
    enable(page, False)
    button(page, "Settings").click()
    page.once("dialog", lambda d: d.accept())
    button(page, "Delete all drafts").click()
    expect(page.get_by_text("Drafts deleted.", exact=True)).to_be_visible()
    page.keyboard.press("Escape")
    assert records(page) == []
    page.close()

    # Uncalibrated v1 edits and a clean imported session still require safe handling.
    page = open_page(context)
    enable(page, True)
    choose(page, "Load edits", legacy, "legacy.json")
    expect(page.locator(".selection-measurement strong")).to_have_text("55 px²")
    object_action(page.locator(".polygon-row").first, "Exclude")
    saved(page)
    page.close()
    page = open_page(context)
    expect(button(page, "Recover draft")).to_be_visible()
    choose(page, "Load edits", legacy, "legacy.json")
    expect(page.get_by_text("Session loaded.", exact=True)).to_be_visible()
    button(page, "Recover draft").click()
    page.once("dialog", lambda d: d.dismiss())
    button(page, "Restore").click()
    expect(page.get_by_text("Session load canceled.", exact=True)).to_be_visible()
    expect(page.get_by_text("Excluded", exact=True)).to_have_count(0)
    page.keyboard.press("Escape")
    page.close()
    page = open_page(context)
    button(page, "Recover draft").click()
    button(page, "Restore").click()
    expect(page.locator(".polygon-row")).to_contain_text("Excluded")
    expect(calibration(page)).to_have_value("")
    expect(page.locator(".selection-measurement strong")).to_have_text("55 px²")
    dialogs = []

    def accept_reload(dialog):
        dialogs.append(dialog.type)
        dialog.accept()

    page.once("dialog", accept_reload)
    page.reload()
    assert dialogs == ["beforeunload"]
    setting(page, "EN")
    choose(page, "Open image")
    expect(button(page, "Recover draft")).to_be_visible()
    existing = records(page)[0]
    changed = dict(existing, json="{")
    records(page, changed)
    button(page, "Recover draft").click()
    button(page, "Restore").click()
    expect(page.get_by_text("Could not restore this draft.", exact=False)).to_be_visible()
    expect(page.locator(".polygon-row")).to_have_count(0)
    page.wait_for_timeout(900)
    assert records(page) == [changed]
    page.close()
    page = open_page(context)
    expect(page.get_by_role("alert")).to_contain_text("damaged")
    expect(button(page, "Recover draft")).to_have_count(0)
    page.close()

    denied = context.new_page()
    denied.add_init_script("""Object.defineProperty(window, 'indexedDB', {
        get() { throw new DOMException('synthetic', 'SecurityError'); }
    })""")
    denied.goto(f"{ORIGIN}/#token={TOKEN}")
    setting(denied, "EN")
    button(denied, "Settings").click()
    expect(denied.get_by_role("alert")).to_contain_text("unavailable")
    denied.keyboard.press("Escape")
    choose(denied, "Open image")
    expect(denied.get_by_role("alert")).to_contain_text("unavailable")
    calibration(denied).fill("9")
    assert json.loads(download(denied, "Save edits"))["calibration"] == 9


def failed_disable(context):
    page = open_page(context, OTHER)
    enable(page, True)
    other = open_page(context, OTHER)
    enable(other, True)
    page.bring_to_front()
    before = records(page)
    # Abort a real transaction after deletion has succeeded at the request level.
    page.evaluate("""() => {
        const proto = IDBObjectStore.prototype;
        const remove = proto.delete, get = proto.get;
        proto.delete = function(key) {
            const request = remove.call(this, key);
            if (this.name === 'settings' && key === 'enabled') {
                proto.delete = remove;
                request.addEventListener('success', () => this.transaction.abort());
                proto.get = function(key) {
                    if (this.name === 'settings' && key === 'enabled') {
                        window.readAfterAbort = true;
                        proto.get = get;
                    }
                    return get.call(this, key);
                };
            }
            return request;
        };
    }""")
    calibration(page).fill("11")
    button(page, "Settings").press("Enter")
    toggle = page.get_by_role("checkbox", name="Save recovery drafts")
    toggle.press("Space")
    warning = page.locator(".recovery-settings").get_by_role("alert")
    expect(warning).to_contain_text("Other tabs or a reload may still save")
    expect(toggle).to_be_checked()
    assert page.evaluate("window.readAfterAbort === true")
    page.keyboard.press("Escape")
    expect(page.locator(".pane-details").get_by_role("alert")).to_contain_text("paused")
    setting(page, "JA")
    expect(page.locator(".pane-details").get_by_role("alert")).to_contain_text("別のタブ")
    setting(page, "EN")
    page.wait_for_timeout(900)
    assert records(page) == before

    # A failed change leaves the original opt-in in force elsewhere, including after reload.
    other.bring_to_front()
    calibration(other).fill("12")
    saved(other)
    other.once("dialog", lambda dialog: dialog.accept())
    other.reload()
    button(other, "Settings").press("Enter")
    expect(other.get_by_role("checkbox", name="Save recovery drafts")).to_be_checked()
    other.keyboard.press("Escape")
    choose(other, "Open image", OTHER)
    expect(button(other, "Recover draft")).to_be_visible()
    calibration(other).fill("13")
    saved(other)
    persisted = records(other)
    assert sorted(json.loads(row["json"])["calibration"] for row in persisted if row not in before) == [12, 13]

    other.evaluate("""() => {
        const channel = new BroadcastChannel('microseg.recovery');
        channel.postMessage('settings');
        channel.close();
    }""")
    page.bring_to_front()
    page.evaluate("""() => {
        window.dispatchEvent(new Event('focus'));
        window.dispatchEvent(new Event('pageshow'));
    }""")
    page.wait_for_timeout(250)
    calibration(page).fill("14")
    page.wait_for_timeout(900)
    assert records(page) == persisted
    button(page, "Settings").press("Enter")
    expect(warning).to_contain_text("Other tabs or a reload may still save")
    button(page, "Retry turning off").press("Enter")
    expect(toggle).to_be_enabled()
    expect(toggle).not_to_be_checked()
    expect(warning).to_have_count(0)
    page.keyboard.press("Escape")
    button(other, "Settings").press("Enter")
    expect(other.get_by_role("checkbox", name="Save recovery drafts")).not_to_be_checked()
    other.keyboard.press("Escape")
    calibration(page).fill("15")
    calibration(other).fill("16")
    page.wait_for_timeout(1000)
    assert records(page) == persisted
    other.close()
    page.close()


def malformed_records(context, legacy):
    seed = open_page(context, OTHER)
    enable(seed, True)
    button(seed, "Settings").click()
    seed.once("dialog", lambda d: d.accept())
    button(seed, "Delete all drafts").click()
    expect(seed.get_by_text("Drafts deleted.", exact=True)).to_be_visible()
    seed.keyboard.press("Escape")
    doc = json.loads(legacy)
    image = doc["image"]
    good = {"id": "fixture", "image": f'{image["width"]}x{image["height"]}:{image["sha256"]}',
            "savedAt": 1700000000000, "json": legacy.decode()}
    warning_text = "Some drafts are damaged and have been left untouched."
    for broken, change in [
        (dict(good, savedAt=float("nan"), previous=good), {"savedAt": None}),
        (dict(good, extra={"flag": 1}, previous=good), {"extra": {"flag": 2}}),
        (dict(good, previous=None), {"previous": "changed"}),
    ]:
        records(seed, broken)
        page = open_page(context)
        expect(button(page, "Recover draft")).to_be_visible()
        # Mutate only the rejected side after lookup. Both actions must refuse.
        changed = {**broken, **change}
        records(seed, changed)
        button(page, "Recover draft").click()
        button(page, "Restore").click()
        expect(page.get_by_text("Could not restore this draft.", exact=False)).to_be_visible()
        expect(page.locator(".polygon-row")).to_have_count(0)
        button(page, "Recover draft").click()
        page.once("dialog", lambda d: d.accept())
        button(page, "Delete draft").click()
        expect(page.get_by_text("Draft storage unavailable.", exact=False)).to_be_visible()
        assert records(seed) == [changed]
        page.close()

        records(seed, broken)
        page = open_page(context)
        button(page, "Recover draft").click()
        button(page, "Restore").click()
        expect(page.locator(".selection-measurement strong")).to_have_text("55 px²")
        assert download(page, "Save edits") == legacy
        warning = page.get_by_text(warning_text, exact=True)
        if broken["previous"]:
            expect(warning).to_be_visible()
        button(page, "Drafts").click()
        page.once("dialog", lambda d: d.accept())
        button(page, "Delete draft").click()
        expect(button(page, "Drafts")).to_have_count(0)
        assert records(seed) == []
        expect(warning).to_have_count(0)
        page.close()

    # A fully corrupt sibling keeps the warning visible without offering recovery.
    broken = dict(good, json="{", previous=good)
    sibling = dict(good, id="corrupt", json="[")
    records(seed, broken)
    page = open_page(context)
    warning = page.get_by_text(warning_text, exact=True)
    expect(warning).to_be_visible()
    button(page, "Recover draft").click()
    expect(button(page, "Delete draft")).to_have_count(1)
    records(seed, sibling)
    page.once("dialog", lambda d: d.accept())
    button(page, "Delete draft").click()
    expect(button(page, "Recover draft")).to_have_count(0)
    expect(warning).to_be_visible()
    assert records(seed) == [sibling]
    page.close()

    # Keep the valid backup identical while another tab edits the rejected side.
    records(seed, broken)
    page = open_page(context)
    expect(button(page, "Recover draft")).to_be_visible()
    calibration(page).fill("11")
    saved(page)
    button(page, "Show overlay").click()
    for mutate in (True, False):
        button(page, "Recover draft").click()
        with page.expect_event("dialog") as pending:
            button(page, "Restore").evaluate("node => { setTimeout(() => node.click(), 0); }")
        dialog = pending.value
        try:
            assert dialog.type == "confirm" and "restore this draft" in dialog.message
            if mutate:
                records(seed, dict(broken, json="["))
        finally:
            dialog.accept()
        if mutate:
            expect(page.get_by_text("Could not restore this draft.", exact=False)).to_be_visible()
            expect(calibration(page)).to_have_value("11")
            expect(page.locator(".polygon-row")).to_have_count(0)
            records(seed, broken)  # Positive control with the original record unchanged throughout confirmation.
    expect(page.get_by_text("Draft restored.", exact=False)).to_be_visible()
    expect(calibration(page)).to_have_value("")
    expect(button(page, "Show overlay")).to_have_attribute("aria-pressed", "false")
    assert download(page, "Save edits") == legacy
    page.close()
    seed.close()


def run():
    errors = []
    with TemporaryDirectory(prefix="microseg-recovery-") as profile, sync_playwright() as pw:
        def launch():
            context = pw.chromium.launch_persistent_context(
                profile, executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"),
                viewport={"width": 1280, "height": 800}, accept_downloads=True, service_workers="block",
                args=["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"])
            context.route("**/*", route_fixture)
            context.set_default_timeout(10000)
            context.on("page", lambda p: p.on("pageerror", lambda e: errors.append(e.name)))
            return context

        first = launch()
        try:
            baseline, legacy = before_crash(first)
            crash(first, profile)
        finally:
            if first.pages:
                first.close()
        second = launch()
        try:
            after_crash(second, baseline, legacy)
            edges(second, legacy)
            failed_disable(second)
            malformed_records(second, legacy)
            assert not errors, errors
        finally:
            second.close()
    print("PASS synthetic recovery crash and edges")


if __name__ == "__main__":
    run()
