import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE });
const origin = 'http://127.0.0.1:8765';
const token = 'synthetic-smoke';
const width = 16, height = 12;
const inside = (x, y) => x >= 2 && x < 7 && y >= 2 && y < 7 && (x !== 4 || y !== 4);
const second = (x, y) => x >= 5 && x < 9 && y >= 5 && y < 9;
const edited = (x, y) => ((y === 4 && x >= 3 && x <= 8) || inside(x, y)) && (x !== 4 || y !== 2);

function wire(predicate) {
  const bytes = Buffer.alloc(Math.ceil(width * height / 8));
  for (let i = 0; i < width * height; i++) {
    if (predicate(i % width, Math.floor(i / width))) bytes[i >> 3] |= 128 >> (i & 7);
  }
  return { width, height, data: bytes.toString('base64') };
}

async function until(check) {
  const start = Date.now();
  while (Date.now() - start < 4000) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail('Browser state did not settle');
}

try {
  const page = await browser.newPage({ acceptDownloads: true, viewport: { width: 1360, height: 950 } });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => dialog.accept());
  // Deliver delayed responses even after the UI aborts to exercise its identity guard.
  await page.addInitScript(() => {
    const fetchOriginal = window.fetch;
    window.fetch = async (url, init) => {
      if (url !== '/api/images/suggest') return fetchOriginal(url, init);
      const response = await fetchOriginal(url, { ...init, signal: undefined });
      const json = response.json.bind(response);
      response.json = async () => {
        const value = await json();
        window.lastSuggestionResponse = value.requestId;
        return value;
      };
      return response;
    };
  });
  const requests = [];
  let sourceA, sourceB, replacement, workImage;
  let status = 200;
  let hold = false;
  let held;
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    assert.equal(url.origin, origin);
    assert.equal(url.search, '');
    if (url.pathname.startsWith('/api/images/')) {
      assert.equal(req.method(), 'POST');
      assert.equal(req.headers().authorization, `Bearer ${token}`);
      assert.equal(req.headers()['content-type'], 'application/octet-stream');
      const body = req.postDataBuffer();
      assert([sourceA, sourceB, replacement, workImage].some(source => source?.equals(body)));
      if (url.pathname === '/api/images/preview') {
        assert.equal(req.headers()['x-microseg-prompt'], undefined);
        return route.fulfill({ body, contentType: 'image/png', headers: { 'X-Image-Bit-Depth': '8' } });
      }
      assert.equal(url.pathname, '/api/images/suggest');
      const header = req.headers()['x-microseg-prompt'];
      assert.match(header, /^[\x20-\x7e]+$/);
      const prompt = JSON.parse(header);
      assert.match(prompt.requestId, /^[a-f0-9-]{36}$/);
      requests.push({ prompt, body });
      const result = { status, json: { model: prompt.model, requestId: prompt.requestId,
        masks: [wire(inside), wire(second)] } };
      if (hold) held = { route, result, requestId: prompt.requestId };
      else await route.fulfill(result);
      return;
    }
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    const types = { html: 'text/html', js: 'text/javascript', css: 'text/css' };
    await route.fulfill({ body: await readFile(new URL('../dist' + path, import.meta.url)),
      contentType: types[path.split('.').at(-1)] });
  });
  await page.goto(origin + '/#token=' + token);
  assert.equal(page.url(), origin + '/');
  const synthetic = async (color, w = width, h = height) => Buffer.from(await page.evaluate(({ color, width, height }) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    context.fillStyle = color;
    context.fillRect(0, 0, width, height);
    return canvas.toDataURL().split(',')[1];
  }, { color, width: w, height: h }), 'base64');
  sourceA = await synthetic('#223344');
  sourceB = await synthetic('#445566');
  replacement = await synthetic('#667788');

  const button = (root, name) => root.getByRole('button', { name, exact: true });
  const click = (root, name) => button(root, name).click();
  const selectField = name => click(page, 'Field ' + name);
  const a = page.getByRole('region', { name: 'Field A', exact: true });
  const b = page.getByRole('region', { name: 'Field B', exact: true });
  const panePart = (pane, selector) => page.locator(`${selector}[data-field="${pane === b ? 'B' : 'A'}"]`);
  const inspection = pane => panePart(pane, '.pane-inspection');
  const rail = pane => panePart(pane, '.polygon-tools');
  const row = (pane, name) => inspection(pane).getByRole('group', { name, exact: true });
  async function language(name) {
    await page.locator('[popovertarget="workspace-settings"]').click();
    await click(page, name);
    await page.keyboard.press('Escape');
  }
  async function objectAction(pane, name, action) {
    await click(row(pane, name), 'Actions for ' + name);
    await click(row(pane, name), action);
  }
  async function exportCsv(pane) {
    await click(inspection(pane), 'Export');
    const result = await download(button(inspection(pane), 'Included objects CSV'));
    await page.keyboard.press('Escape');
    return result;
  }
  const view = pane => pane.locator('.viewport');
  const calibration = pane => inspection(pane).getByRole('textbox', { name: 'Calibration (nm/px)' });
  async function choose(control, name, buffer, mimeType = 'image/png') {
    const chooser = page.waitForEvent('filechooser');
    await control.click();
    await (await chooser).setFiles({ name, buffer, mimeType });
  }
  async function point(pane, x, y) {
    await view(pane).scrollIntoViewIfNeeded();
    const rect = await pane.getByRole('img').boundingBox();
    return [rect.x + (x + .5) * rect.width / width, rect.y + (y + .5) * rect.height / height];
  }
  async function drag(pane, x, y, endX, endY, button = 'left') {
    const end = await point(pane, endX, endY);
    await page.mouse.move(...await point(pane, x, y));
    await page.mouse.down({ button });
    await page.mouse.move(...end);
    await page.mouse.up({ button });
  }
  async function download(control) {
    const pending = page.waitForEvent('download');
    await control.click();
    const file = await pending;
    return { name: file.suggestedFilename(), bytes: await readFile(await file.path()) };
  }
  async function assertPng(pane, name, predicate) {
    const selection = inspection(pane).locator('.object-select[aria-pressed="true"]');
    const previousName = await selection.count() ? await selection.getAttribute('aria-label') : null;
    if (name !== previousName) await click(row(pane, name), name);
    await click(inspection(pane), 'Export');
    const { bytes } = await download(button(inspection(pane), 'Download mask PNG for ' + name));
    await page.keyboard.press('Escape');
    if (previousName && name !== previousName) await click(row(pane, previousName), previousName);
    const actual = await page.evaluate(async bytes => {
      const image = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' }));
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      image.close();
      return [canvas.width, canvas.height, Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data)];
    }, [...bytes]);
    const expected = [];
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const value = predicate(x, y) ? 255 : 0;
      expected.push(value, value, value, 255);
    }
    assert.deepEqual(actual, [width, height, expected]);
  }

  await language('EN');
  await choose(button(a, 'Open image'), 'synthetic-a.png', sourceA);
  await click(rail(a), 'Mask suggestions');
  await inspection(a).getByRole('combobox', { name: 'Model' }).selectOption('sam2.1');
  await click(inspection(a), 'Positive point');
  await page.mouse.click(...await point(a, 2, 2));
  await click(inspection(a), 'Negative point');
  await view(a).press('ArrowRight');
  await view(a).press('Space');
  await click(inspection(a), 'Box');
  const beforeSpacePan = await a.getByRole('img').boundingBox();
  await page.keyboard.down('Space');
  await drag(a, 5, 5, 6, 6);
  await page.keyboard.up('Space');
  assert.notDeepEqual(await a.getByRole('img').boundingBox(), beforeSpacePan);
  assert.equal(await button(inspection(a), 'Get suggestions').isEnabled(), true);
  await click(a, 'Fit');
  await drag(a, 15, 11, 0, 0);
  await click(inspection(a), 'Get suggestions');
  await button(inspection(a), 'Candidate 2 · 16 pixels').waitFor();
  assert.deepEqual(requests[0].body, sourceA);
  assert.deepEqual(requests[0].prompt, { model: 'sam2.1', requestId: requests[0].prompt.requestId,
    points: [[2, 2, 1], [3, 2, 0]], box: [0, 0, 16, 12] });
  // A first replacement corner invalidates candidates and blocks old prompt submission.
  await view(a).press('Space');
  assert.equal(await button(inspection(a), 'Get suggestions').isEnabled(), false);
  assert.equal(await button(inspection(a), 'Accept candidate').count(), 0);
  await view(a).press('ArrowRight');
  await view(a).press('ArrowDown');
  await view(a).press('Space');
  await click(inspection(a), 'Get suggestions');
  await button(inspection(a), 'Candidate 2 · 16 pixels').waitFor();
  assert.deepEqual(requests[1].prompt.box, [0, 0, 2, 2]);
  const replacementPixel = await point(a, 5, 6);
  const beforeBox = await a.getByRole('img').boundingBox();
  await page.mouse.move(...replacementPixel);
  await page.mouse.down();
  assert.deepEqual(await a.getByRole('img').boundingBox(), beforeBox);
  await page.mouse.up();
  await click(inspection(a), 'Get suggestions');
  await button(inspection(a), 'Candidate 2 · 16 pixels').waitFor();
  assert.deepEqual(requests[2].prompt.box, [5, 6, 6, 7]);
  assert.equal(await button(inspection(a), 'Show candidate').getAttribute('aria-pressed'), 'true');
  await click(inspection(a), 'Show candidate');
  assert.equal(await a.locator('.mask-overlay').count(), 0);
  await click(inspection(a), 'Accept candidate');
  await assertPng(a, 'Mask 1', inside);
  await click(inspection(a), 'Candidate 2 · 16 pixels');
  await click(inspection(a), 'Accept candidate');
  await assertPng(a, 'Mask 2', second);
  // The masks share four source pixels and retain both measurements.
  await calibration(a).fill('2');
  await inspection(a).getByRole('group', { name: 'Included total', exact: true })
    .getByText('160 nm²', { exact: true }).waitFor();
  await button(row(a, 'Mask 1'), 'Mask 1').getByText('96 nm²', { exact: true }).waitFor();
  await button(row(a, 'Mask 2'), 'Mask 2').getByText('64 nm²', { exact: true }).waitFor();
  await click(row(a, 'Mask 1'), 'Mask 1');
  await click(inspection(a), 'Add pixels');
  const beforeMiddlePan = await a.getByRole('img').boundingBox();
  await drag(a, 0, 0, 1, 0, 'middle');
  assert.notDeepEqual(await a.getByRole('img').boundingBox(), beforeMiddlePan);
  await assertPng(a, 'Mask 1', inside);
  await click(a, 'Fit');
  await page.mouse.move(...await point(a, 0, 0));
  await page.mouse.down();
  await view(a).press('+');
  await page.mouse.up();
  await assertPng(a, 'Mask 1', inside);
  await page.mouse.move(...await point(a, 1, 1));
  await page.mouse.down();
  await view(a).press('0');
  await page.mouse.up();
  await assertPng(a, 'Mask 1', inside);
  await page.mouse.move(...await point(a, 2, 0));
  await page.mouse.down();
  await page.setViewportSize({ width: 1080, height: 800 });
  await page.mouse.up();
  await page.setViewportSize({ width: 1360, height: 950 });
  await assertPng(a, 'Mask 1', inside);
  await page.evaluate(() => {
    const proto = CanvasRenderingContext2D.prototype;
    const original = proto.createImageData;
    window.strokeFrames = [];
    proto.createImageData = function (...args) {
      if (this.canvas.matches('.mask-overlay')) window.strokeFrames.push(args[0] * args[1]);
      return original.apply(this, args);
    };
  });
  await drag(a, 0, 0, 1, 0);
  assert.equal(await page.evaluate(() => window.strokeFrames.length), 0);
  await click(rail(a), 'Undo');
  const alpha = (pane, x, y) => pane.locator('.mask-overlay').evaluate(
    (node, [x, y]) => node.getContext('2d').getImageData(x, y, 1, 1).data[3], [x, y]);
  // Removing selected pixels reveals an overlapping mask and clears a pixel
  // with no underlying mask. Cancel, undo and redo each update the canvas.
  await click(inspection(a), 'Remove pixels');
  await page.mouse.move(...await point(a, 4, 5));
  await page.mouse.down();
  await page.mouse.move(...await point(a, 5, 5));
  assert.equal(await alpha(a, 4, 5), 0);
  assert.equal(await alpha(a, 5, 5), 110);
  await view(a).press('Escape');
  await page.mouse.up();
  assert.equal(await alpha(a, 4, 5), 155);
  assert.equal(await alpha(a, 5, 5), 155);
  await drag(a, 4, 5, 5, 5);
  assert.equal(await alpha(a, 5, 5), 110);
  await click(rail(a), 'Undo');
  assert.equal(await alpha(a, 5, 5), 155);
  await click(rail(a), 'Redo');
  assert.equal(await alpha(a, 5, 5), 110);
  await click(rail(a), 'Undo');
  await click(inspection(a), 'Add pixels');
  // Travel out above the image, parallel to its edge, then re-enter.
  const outsideStart = await point(a, 2, -0.65);
  const outsideEnd = await point(a, 6, -0.65);
  const reentry = await point(a, 6, 1);
  await page.mouse.move(...await point(a, 2, 1));
  await page.mouse.down();
  await page.mouse.move(...outsideStart);
  await page.mouse.move(...outsideEnd);
  await page.mouse.move(...reentry);
  await page.mouse.up();
  await assertPng(a, 'Mask 1', (x, y) => inside(x, y) || ((x === 2 || x === 6) && y < 2));
  await click(rail(a), 'Undo');
  await drag(a, 3, 4, 8, 4);
  await click(inspection(a), 'Remove pixels');
  for (let i = 0; i < 4; i++) await view(a).press('ArrowLeft');
  for (let i = 0; i < 2; i++) await view(a).press('ArrowUp');
  await view(a).press('Space');
  await assertPng(a, 'Mask 1', edited);
  await click(rail(a), 'Undo');
  await assertPng(a, 'Mask 1', (x, y) => edited(x, y) || (x === 4 && y === 2));
  await click(rail(a), 'Redo');
  await assertPng(a, 'Mask 1', edited);
  await click(inspection(a), 'Exit brush');
  await objectAction(a, 'Mask 2', 'Exclude');
  await inspection(a).getByRole('group', { name: 'Included total', exact: true })
    .getByText('104 nm²', { exact: true }).waitFor();

  // The existing polygon keyboard workflow remains available alongside masks.
  await click(rail(a), 'New polygon');
  await view(a).press('Space');
  await view(a).press('ArrowRight');
  await view(a).press('Space');
  await view(a).press('ArrowDown');
  await view(a).press('Space');
  await view(a).press('ArrowLeft');
  await view(a).press('Space');
  await view(a).press('Enter');
  await assertPng(a, 'Polygon 3', (x, y) => x === 8 && y === 6);
  const csv = (await exportCsv(a)).bytes.toString();
  assert.deepEqual(csv.split('\r\n').slice(1), ['1,1,26,px^2,104,nm^2,2', '1,3,1,px^2,4,nm^2,2', '']);
  const eye = button(row(a, 'Mask 1'), 'Show Mask 1');
  await eye.click();
  assert.equal(await eye.getAttribute('aria-pressed'), 'false');
  await assertPng(a, 'Mask 1', edited);
  assert.equal((await exportCsv(a)).bytes.toString(), csv);
  const session = await download(button(a, 'Save edits'));
  assert.match(session.name, /^microseg-session-v2-/);
  const sidecar = JSON.parse(session.bytes);
  assert.deepEqual(sidecar.polygons.map(item => item.mask ?? item.points.length), [wire(edited), wire(second), 4]);

  await page.reload();
  await language('EN');
  await choose(button(a, 'Open image'), 'renamed-synthetic.png', sourceA);
  await choose(button(a, 'Load edits'), 'session.json', session.bytes, 'application/json');
  await a.getByText('Session loaded.', { exact: true }).waitFor();
  assert.equal(await calibration(a).inputValue(), '2');
  assert.equal(await button(row(a, 'Mask 1'), 'Show Mask 1').getAttribute('aria-pressed'), 'true');
  await row(a, 'Mask 2').getByText('Excluded', { exact: true }).waitFor();
  assert.deepEqual((await exportCsv(a)).bytes.toString(), csv);
  await assertPng(a, 'Mask 1', edited);
  await assertPng(a, 'Mask 2', second);

  for (const toggle of ['Focus mode', 'Inspector']) {
    await click(row(a, 'Mask 1'), 'Mask 1');
    await click(inspection(a), 'Add pixels');
    await click(page, toggle);
    await page.mouse.click(...await point(a, 0, 0));
    await view(a).press('Space');
    await click(page, toggle);
    await assertPng(a, 'Mask 1', edited);
    assert.equal(await button(inspection(a), 'Exit brush').count(), 0);
  }

  await click(page, 'Field comparison');
  await choose(button(b, 'Open image'), 'synthetic-b.png', sourceB);
  assert.equal(await row(b, 'Mask 1').count(), 0);
  await selectField('A');
  await click(rail(a), 'Mask suggestions');

  async function keyboardPrompt(pane) {
    await click(inspection(pane), 'Positive point');
    await view(pane).press('Space');
  }
  async function delayed(pane, action) {
    hold = true;
    held = undefined;
    await click(inspection(pane), 'Get suggestions');
    await until(() => held);
    await action();
    hold = false;
    await held.route.fulfill(held.result);
    await page.waitForFunction(requestId => window.lastSuggestionResponse === requestId, held.requestId);
    assert.equal(await button(inspection(pane), 'Accept candidate').count(), 0);
  }
  for (const toggle of ['Focus mode', 'Inspector']) {
    await keyboardPrompt(a);
    await delayed(a, async () => {
      await click(page, toggle);
      await page.mouse.click(...await point(a, 0, 0));
      await view(a).press('Space');
      assert.equal(await a.locator('.mask-guides').count(), 0);
      await click(page, toggle);
    });
    assert.equal(await button(inspection(a), 'Positive point').getAttribute('aria-pressed'), 'false');
    assert.equal(await button(inspection(a), 'Get suggestions').isEnabled(), false);
  }

  await keyboardPrompt(a);
  hold = true;
  held = undefined;
  await click(inspection(a), 'Get suggestions');
  await until(() => held);
  const beforeNavigation = await b.getByRole('img').boundingBox();
  await drag(b, 5, 5, 6, 6, 'middle');
  assert.equal(await a.getAttribute('data-active'), 'true', 'Middle pan must preserve the prompt pane');
  assert.notDeepEqual(await b.getByRole('img').boundingBox(), beforeNavigation);
  for (const options of [{ deltaX: 8, deltaY: 12 }, { deltaY: -100 }, { deltaY: -30, ctrlKey: true }]) {
    await view(b).dispatchEvent('wheel', { ...options, bubbles: true, cancelable: true });
    assert.equal(await a.getAttribute('data-active'), 'true');
  }
  await view(b).evaluate(node => {
    for (const [type, scale] of [['gesturestart', 1], ['gesturechange', 1.2], ['gestureend', 1.2]]) {
      const event = new Event(type, { cancelable: true });
      Object.defineProperty(event, 'scale', { value: scale });
      node.dispatchEvent(event);
    }
  });
  assert.equal(await a.getAttribute('data-active'), 'true');
  hold = false;
  await held.route.fulfill(held.result);
  await button(inspection(a), 'Accept candidate').waitFor();
  assert.equal(await button(inspection(a), 'Positive point').getAttribute('aria-pressed'), 'true');
  await click(inspection(a), 'Cancel suggestions');
  await view(b).press('0');
  await selectField('A');

  await keyboardPrompt(a);
  await delayed(a, () => click(inspection(a), 'Cancel suggestions'));
  await keyboardPrompt(a);
  await delayed(a, async () => {
    await click(inspection(a), 'Box');
    await view(a).press('Space');
    assert.equal(await button(inspection(a), 'Get suggestions').isEnabled(), false);
  });
  await view(a).press('ArrowDown');
  await view(a).press('Space');
  assert.equal(await button(inspection(a), 'Get suggestions').isEnabled(), true);
  await click(inspection(a), 'Cancel suggestions');
  await keyboardPrompt(a);
  await delayed(a, async () => {
    await selectField('B');
    await selectField('A');
  });

  await keyboardPrompt(a);
  for (const [code, message] of [[503, 'The selected model is unavailable.'],
    [429, 'Inference is busy. Try again shortly.'], [422, 'The points or box are invalid.']]) {
    status = code;
    await click(inspection(a), 'Get suggestions');
    await inspection(a).getByText(message, { exact: true }).waitFor();
  }
  status = 200;
  await delayed(a, async () => {
    await choose(button(a, 'Open another image'), 'replacement.png', replacement);
    await a.getByRole('img', { name: 'replacement.png' }).waitFor();
  });
  assert.equal(await row(a, 'Mask 1').count(), 0);

  await selectField('B');
  await click(rail(b), 'Mask suggestions');
  await click(inspection(b), 'Box');
  await view(b).press('Space');
  await view(b).press('ArrowRight');
  await view(b).press('ArrowDown');
  await view(b).press('Space');
  await click(inspection(b), 'Get suggestions');
  await click(inspection(b), 'Accept candidate');
  assert.deepEqual(requests.at(-1).body, sourceB);
  assert.deepEqual(requests.at(-1).prompt.box, [8, 6, 10, 8]);

  // Load a synthetic session at the annotation cap to verify the notice and
  // recovery through deletion without rendering large fixtures in Chromium.
  await choose(button(b, 'Open another image'), 'limit.png', sourceA);
  await b.getByRole('img', { name: 'limit.png' }).waitFor();
  const full = { ...sidecar, nextId: 129, selected: 1, polygons: Array.from({ length: 128 }, (_, i) =>
    ({ id: i + 1, excluded: false, mask: wire(second) })) };
  await choose(button(b, 'Load edits'), 'full.json', Buffer.from(JSON.stringify(full)), 'application/json');
  await b.getByText('Session loaded.', { exact: true }).waitFor();
  await click(rail(b), 'Mask suggestions');
  await keyboardPrompt(b);
  await click(inspection(b), 'Get suggestions');
  await inspection(b).getByText('This session is at its save limit. Delete an annotation to accept another mask.').waitFor();
  assert.equal(await button(inspection(b), 'Accept candidate').isEnabled(), false);
  await objectAction(b, 'Mask 128', 'Delete');
  await click(inspection(b), 'Accept candidate');
  await row(b, 'Mask 129').waitFor();
  await page.setViewportSize({ width: 390, height: 750 });
  await click(rail(b), 'New polygon');
  await view(b).press('Space');
  await view(b).press('ArrowRight');
  await view(b).press('Space');
  await view(b).press('ArrowDown');
  await view(b).press('Space');
  const details = page.locator('.inspector-content');
  const limitWarning = b.getByRole('alert').filter({ hasText: 'This edit exceeds the session save limits.' });
  const commitPolygon = button(rail(b), 'Commit polygon');
  await commitPolygon.scrollIntoViewIfNeeded();
  const imageGeometry = () => page.locator('.pane .viewport img').evaluateAll(images => images.map(image => {
    const { x, y, width, height } = image.getBoundingClientRect();
    return { x, y, width, height, transform: getComputedStyle(image).transform };
  }));
  const beforeCommit = await imageGeometry();
  assert.equal(beforeCommit.length, 2);
  for (let attempt = 1; attempt <= 2; attempt++) {
    assert(await details.evaluate(node => {
      node.scrollTop = node.scrollHeight;
      return node.scrollTop > 0 && Math.abs(node.scrollHeight - node.clientHeight - node.scrollTop) <= 1;
    }));
    await commitPolygon.click();
    await limitWarning.waitFor();
    assert(await limitWarning.evaluate(node => {
      const port = node.closest('.pane-details');
      const { top, bottom, left, right } = node.getBoundingClientRect();
      const clip = port.getBoundingClientRect();
      const y = clip.top + port.clientTop;
      const x = clip.left + port.clientLeft;
      return top >= y && bottom <= y + port.clientHeight && left >= x && right <= x + port.clientWidth;
    }), `Save-limit warning clipped on commit attempt ${attempt}`);
    assert.deepEqual(await imageGeometry(), beforeCommit);
    assert.equal(await b.locator('.polygon-draft circle:not(.draw-cursor)').count(), 3);
  }
  assert.equal(await row(b, 'Polygon 130').count(), 0);
  await view(b).press('Escape');
  await page.setViewportSize({ width: 1360, height: 950 });
  const stillSavable = JSON.parse((await download(button(b, 'Save edits'))).bytes);
  assert.equal(stillSavable.polygons.length, 128);

  await language('JA');
  await inspection(b).getByRole('button', { name: '画素を追加' }).waitFor();
  await language('EN');
  // One valid vertex nudge would push these two polygons over the work budget.
  workImage = await synthetic('#334455', 4000, 4000);
  await choose(button(b, 'Open another image'), 'work.png', workImage);
  await b.getByRole('img', { name: 'work.png' }).waitFor();
  const workPoints = [...Array.from({ length: 253 }, (_, x) => ({ x, y: 100 })),
    { x: 3000, y: 100 }, { x: 3000, y: 1044 }, { x: 100, y: 1044 }];
  const workSession = { ...sidecar, image: { width: 4000, height: 4000,
    sha256: createHash('sha256').update(workImage).digest('hex') }, selected: 2, nextId: 4,
    polygons: [{ id: 1, excluded: false, mask: { width: 4000, height: 4000,
      data: Buffer.alloc(2_000_000).toString('base64') } },
    { id: 2, excluded: false, points: workPoints }, { id: 3, excluded: false, points: workPoints }] };
  await choose(button(b, 'Load edits'), 'work.json', Buffer.from(JSON.stringify(workSession)), 'application/json');
  await row(b, 'Polygon 2').waitFor();
  const vertex = button(b, 'Vertex 255');
  await vertex.press('Shift+ArrowDown');
  await b.getByText('This edit exceeds the session save limits.').waitFor();
  assert.equal(await vertex.getAttribute('cy'), '1044');

  // Deleting the final mask switches back to v1; restore it with Undo, then
  // repeat the deletion and verify more than 128 polygon exclusion edits.
  await objectAction(b, 'Mask 1', 'Delete');
  const polygonSession = JSON.parse((await download(button(b, 'Save edits'))).bytes);
  assert.equal(polygonSession.version, 1);
  assert.deepEqual(polygonSession.polygons.map(item => item.id), [2, 3]);
  await click(rail(b), 'Undo');
  await row(b, 'Mask 1').waitFor();
  await click(rail(b), 'Redo');
  await click(row(b, 'Polygon 2'), 'Actions for Polygon 2');
  const excludePolygon = row(b, 'Polygon 2').getByRole('button', { name: 'Exclude', exact: true, includeHidden: true });
  const excluded = row(b, 'Polygon 2').getByText('Excluded', { exact: true });
  await excludePolygon.evaluate(node => { for (let i = 0; i < 129; i++) node.click(); });
  await excluded.waitFor();
  await button(rail(b), 'Undo').evaluate(node => { for (let i = 0; i < 129; i++) node.click(); });
  await excluded.waitFor({ state: 'hidden' });
  assert.equal(await row(b, 'Mask 1').count(), 0);
  await button(rail(b), 'Redo').evaluate(node => { for (let i = 0; i < 129; i++) node.click(); });
  await excluded.waitFor();

  // Benchmark actual pointer events against nine overlapping 16M-pixel masks.
  const dense = { width: 4000, height: 4000, data: Buffer.alloc(2_000_000, 255).toString('base64') };
  const large = { ...workSession, selected: 9, nextId: 10,
    polygons: Array.from({ length: 9 }, (_, i) => ({ id: i + 1, excluded: false, mask: dense })) };
  await choose(button(b, 'Load edits'), 'dense.json', Buffer.from(JSON.stringify(large)), 'application/json');
  await row(b, 'Mask 9').waitFor({ timeout: 15000 });
  await click(inspection(b), 'Remove pixels');
  await view(b).scrollIntoViewIfNeeded();
  const rect = await b.getByRole('img').boundingBox();
  const startX = Math.round(rect.x + rect.width / 2), startY = Math.round(rect.y + rect.height / 2);
  const pixelX = Math.floor((startX - rect.x) * 4000 / rect.width);
  const pixelY = Math.floor((startY - rect.y) * 4000 / rect.height);
  assert.equal(await alpha(b, pixelX, pixelY), 155);
  await page.evaluate(() => {
    window.strokeFrames = [];
    window.strokeUploads = [];
    window.largeSlices = 0;
    const context = CanvasRenderingContext2D.prototype;
    const create = context.createImageData;
    context.createImageData = function (...args) {
      if (this.canvas.matches('.mask-overlay')) window.strokeFrames.push(args[0] * args[1]);
      return create.apply(this, args);
    };
    const put = context.putImageData;
    context.putImageData = function (frame, ...args) {
      if (this.canvas.matches('.mask-overlay')) {
        window.strokeUploads.push(args.length === 6 ? args[4] * args[5] : frame.width * frame.height);
      }
      return put.call(this, frame, ...args);
    };
    const slice = Uint8Array.prototype.slice;
    Uint8Array.prototype.slice = function (...args) {
      if (this.length === 16_000_000) window.largeSlices++;
      return slice.apply(this, args);
    };
  });
  const timings = [];
  for (let i = 0; i < 20; i++) {
    await page.mouse.move(startX, startY + i);
    const start = performance.now();
    await page.mouse.down();
    for (let step = 1; step <= 3; step++) await page.mouse.move(startX + step, startY + i);
    await page.mouse.up();
    timings.push(performance.now() - start);
  }
  const metric = await page.evaluate(() => ({
    allocations: window.strokeFrames.length, slices: window.largeSlices,
    maxUpload: Math.max(...window.strokeUploads), totalUpload: window.strokeUploads.reduce((sum, n) => sum + n, 0),
  }));
  assert.equal(metric.allocations, 0);
  assert.equal(metric.slices, 0);
  assert(metric.maxUpload > 0 && metric.maxUpload <= 32 * 32);
  assert.equal(await alpha(b, pixelX, pixelY), 110);
  const ms = timings.sort((x, y) => x - y);
  console.log(`4000×4000, 9 dense masks: 20 strokes, median ${((ms[9] + ms[10]) / 2).toFixed(1)} ms, p95 ${ms[18].toFixed(1)} ms, ${metric.totalUpload} pixels uploaded, max ${metric.maxUpload} per upload, no frame allocations or full mask copies`);

  // An unfinished stroke is discarded when switching fields.
  const y = startY + 30;
  const sourceY = Math.floor((y - rect.y) * 4000 / rect.height);
  await page.mouse.move(startX, y);
  await page.mouse.down();
  assert.equal(await alpha(b, pixelX, sourceY), 110);
  await button(page, 'Field A').evaluate(node => node.click());
  await page.mouse.up();
  await selectField('B');
  assert.equal(await alpha(b, pixelX, sourceY), 155);
  assert.equal(await alpha(b, pixelX, pixelY), 110);
  assert.deepEqual(errors, []);
  console.log('Synthetic Chromium mask smoke passed');
} finally {
  await browser.close();
}
