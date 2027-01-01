import assert from 'node:assert/strict';
import test from 'node:test';
import { authApi } from '../src/lab/api.ts';
import { createSession } from '../src/lab/session.ts';
import { labApi, LabError, isPending, watchHistory } from '../src/lab/labApi.ts';
import { newEditor, appendPolygon, stepHistory } from '../src/polygon.ts';
import { polygonCsv } from '../src/polygonExport.ts';
import { polygonMask } from '../src/polygonDownload.ts';
import { hashOriginal } from '../src/session.ts';
import { openProject, originalBytes, projectEdits, restoreEdits, projectAvailable } from '../src/lab/projects.ts';

const account = { email: 'owner@example.test', role: 'user' };
const me = () => Response.json(account);

function setup(...responses) {
  const updates = [];
  const session = createSession((state, workspace) => updates.push({ state, workspace }),
    () => {}, authApi(async () => responses.shift()));
  return { session, current: () => updates.at(-1) };
}

test('picker focus hides the workspace, keeps its lifetime for the same account and ends it on change', async () => {
  const check = Promise.withResolvers();
  const { session, current } = setup(me(), check.promise, Response.json({ ...account, email: 'other@example.test' }));
  await session.refresh();
  const { workspace } = current();
  assert.ok(workspace);
  const checking = session.refresh();
  assert.deepEqual(current().state, { view: 'checking' });
  assert.equal(current().workspace, workspace);
  assert.equal(workspace.active(), false);
  check.resolve(me());
  await checking;
  assert.equal(current().workspace, workspace);
  assert.equal(workspace.active(), true);
  await session.refresh();
  assert.ok(workspace.signal.aborted);
  assert.notEqual(current().workspace, workspace);
  workspace.expire();
  assert.equal(current().state.account.email, 'other@example.test');
});

test('a workspace 401 wins over a pending focus check, but cannot undo logout failure', async () => {
  for (const logout of [false, true]) {
    const check = Promise.withResolvers();
    const { session, current } = setup(me(), check.promise);
    await session.refresh();
    const { workspace } = current();
    const pending = logout ? session.logout() : session.refresh();
    workspace.expire();
    assert.ok(workspace.signal.aborted);
    check.resolve(logout ? new Response(null, { status: 503 }) : me());
    await pending;
    assert.equal(current().workspace, undefined);
    assert.deepEqual(current().state, logout ? { view: 'unavailable', error: 'logoutFailed' }
      : { view: 'login', notice: 'expired' });
  }
});

const summary = { id: 'synthetic', name: '合成画像', revision: 3, is_owner: true };
const job = { id: 'test-job', status: 'queued', progress: 0, created_at: '2026-05-01T00:00:00Z', updated_at: '2026-05-01T00:00:00Z' };
const image = { file: new File(['synthetic'], 'image.png'), width: 32, height: 31 };
const project = { ...summary, sha256: await hashOriginal(image.file), calibration: null, original: 'AA==', edits: { version: 2 } };

test('all workspace actions use same-origin lab POSTs bound to the account, never original bytes on submit', async () => {
  const { session, current } = setup(me());
  await session.refresh();
  const calls = [];
  const done = { ...job, status: 'succeeded', progress: 100 };
  const responses = [[summary], summary, project, { revision: 4 }, null, null, job, [done], done, { masks: [] }];
  const api = labApi(current().workspace, async (url, init) => {
    assert.equal(init.method, 'POST');
    assert.equal(init.mode, 'same-origin');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers['Content-Type'], 'application/json');
    const { account: email, ...fields } = JSON.parse(init.body);
    assert.equal(email, account.email);
    calls.push([url, fields]);
    const data = responses.shift();
    return data ? Response.json(data) : new Response(null, { status: 204 });
  });
  const { id, revision, name } = summary;
  const email = 'member@example.test';
  assert.deepEqual(await api.projects(), [summary]);
  await api.create(name, project.original);
  assert.deepEqual(await api.read(id), project);
  const payload = await projectEdits(image, newEditor());
  assert.equal(await api.save(summary, payload), 4);
  await api.share(id, email);
  await api.revoke(id, email);
  assert.ok(isPending(await api.submit(summary, image, 'attempt')));
  assert.equal(isPending((await api.history())[0]), false);
  await api.cancel(job.id);
  assert.deepEqual(await api.result(job.id), { masks: [] });
  assert.deepEqual(calls, [
    ['/api/lab/projects', {}], ['/api/lab/create', { name, original: 'AA==' }], ['/api/lab/read', { id }],
    ['/api/lab/save', { id, revision, ...payload }], ['/api/lab/share', { id, email }], ['/api/lab/revoke', { id, email }],
    ['/api/lab/submit', { id, revision, key: 'attempt', prompt: { model: 'sam', points: [[16, 15, 1]], box: null } }],
    ['/api/lab/history', {}], ['/api/lab/cancel', { id: job.id }], ['/api/lab/result', { id: job.id }],
  ]);
});

test('denial, conflict and overload stay distinct, only 401 expires the workspace and blocks late results', async () => {
  const { session, current } = setup(me());
  await session.refresh();
  const late = Promise.withResolvers();
  const responses = [late.promise, ...[403, 409, 429, 401].map(status => new Response('private', { status }))];
  const api = labApi(current().workspace, async () => responses.shift());
  const result = api.result(job.id);
  for (const status of [403, 409, 429, 401]) {
    assert.equal(current().state.view, 'account');
    await assert.rejects(api.projects(), error => error instanceof LabError && error.status === status && !String(error).includes('private'));
  }
  assert.equal(current().state.view, 'login');
  late.resolve(Response.json({ masks: [] }));
  await assert.rejects(result);
});

test('initial edits, calibrated polygons, v1 and v2 sessions use original dimensions and digest', async () => {
  const blank = await restoreEdits(project, image);
  const points = [[4,3],[14,3],[14,9],[4,9]].map(([x,y]) => ({ x, y }));
  const editor = appendPolygon({ ...blank, calibration: '2' }, points, 60);
  assert.deepEqual(stepHistory(editor, false).polygons, []);
  const payload = await projectEdits(image, editor);
  assert.equal(payload.calibration, 2);
  assert.equal(payload.edits.version, 2);
  for (const version of [1, 2]) {
    const restored = await restoreEdits({ ...project, ...payload, edits: { ...payload.edits, version } }, image);
    assert.equal(restored.calibration, '2');
    assert.match(polygonCsv(restored.polygons, 2), /1,1,60,px\^2,240,nm\^2,2\r\n/);
  }
  await assert.rejects(restoreEdits({ ...project, ...payload }, { ...image, width: 31 }));
  await assert.rejects(restoreEdits({ ...project, ...payload, calibration: 3 }, image));
  await assert.rejects(restoreEdits({ ...project, sha256: '0'.repeat(64) }, image));
  await assert.rejects(projectEdits(image, { ...editor, draft: [] }));
});

test('refresh removes revoked shared images but retains an open owner editor at its original revision', () => {
  const shared = { ...summary, is_owner: false };
  assert.equal(projectAvailable(shared, []), false);
  assert.equal(projectAvailable(shared, [shared]), true);
  assert.equal(projectAvailable(summary, [{ ...summary, revision: 4 }]), true);
});

test('idle verification hides the workspace and transient failure preserves it only until verified again', async () => {
  const check = Promise.withResolvers();
  const { session, current } = setup(me(), check.promise, me(), me());
  await session.refresh();
  const { workspace } = current();
  const pending = session.checkExpiry();
  assert.equal(workspace.active(), false);
  assert.equal(current().state.view, 'checking');
  check.resolve(new Response(null, { status: 503 }));
  await pending;
  assert.equal(current().state.view, 'unavailable');
  assert.equal(workspace.active(), false);
  await session.retry();
  assert.equal(current().workspace, workspace);
  assert.equal(workspace.active(), true);
  await session.refresh(true);
  assert.ok(workspace.signal.aborted);
  assert.notEqual(current().workspace, workspace);
});

test('v2 masks retain every original pixel alongside polygons and calibration', async () => {
  const pixels = new Uint8Array(image.width * image.height);
  pixels.set([1, 1, 1], image.width + 4);
  pixels[pixels.length - 1] = 1;
  const mask = { width: image.width, height: image.height, pixels, pixelCount: 4 };
  const editor = appendPolygon({ ...newEditor(), calibration: '2' }, [{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 4 }], 10);
  editor.polygons.push({ id: 2, mask, pixels: 4, excluded: false });
  editor.nextId = 3;
  const payload = await projectEdits(image, editor);
  const restored = await restoreEdits({ ...project, ...payload }, image);
  assert.equal(payload.edits.version, 2);
  assert.deepEqual(restored.polygons[1].mask.pixels, pixels);
  assert.equal(restored.polygons[1].mask.width, 32);
  assert.equal(restored.polygons[1].mask.height, 31);
  assert.match(polygonCsv(restored.polygons, 2), /1,2,4,px\^2,16,nm\^2,2/);
});

test('history retries a disconnect, polls cancellation, stops at success and ignores superseded responses', async ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const tick = async ms => {
    mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  const late = Promise.withResolvers();
  const replies = [late.promise, null, 'running', 'cancelling', 'succeeded'];
  const states = [];
  const history = async () => {
    const next = replies.shift();
    if (next === late.promise) return next;
    if (!next) throw new LabError();
    return [{ ...job, status: next }];
  };
  const start = () => watchHistory(history, list => states.push(list[0].status), () => states.push('offline'));
  const cancel = start();
  cancel();
  const stop = start();
  await tick(0);
  assert.deepEqual(states, ['offline']);
  await tick(10000);
  await tick(2500);
  late.resolve([job]);
  await tick(2500);
  await tick(10000);
  stop();
  assert.deepEqual(states, ['offline', 'running', 'cancelling', 'succeeded']);
});

test('upload keeps PNG and JPEG bytes in standard base64 and rejects renamed non-images', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const jpegBytes = Buffer.alloc(65537, 255);
  jpegBytes[1] = 216;
  jpegBytes[65536] = 217;
  for (const original of [png, jpegBytes.toString('base64')]) {
    const file = new File([Buffer.from(original, 'base64')], '合成画像');
    assert.equal(await originalBytes(file), original);
  }
  await assert.rejects(originalBytes(new File(['text'], 'fake.png')), { status: 415 });
});

const admin = () => Response.json({ ...account, role: 'admin' });
const invitation = () => Response.json({ code: 'a'.repeat(43) });
const recipient = 'member@example.test';

for (const phase of ['before invite', 'after invite', 'invite denial', 'clipboard']) {
  test('identity verification suspends the same workspace during ' + phase, async () => {
    const check = Promise.withResolvers();
    const denied = phase === 'invite denial';
    const clipboard = phase === 'clipboard';
    const responses = [phase === 'before invite' ? check.promise : admin(),
      denied ? new Response(null, { status: 403 }) : invitation(),
      phase === 'before invite' || clipboard ? admin() : check.promise];
    const { session, current } = setup(admin(), ...responses, check.promise);
    await session.refresh();
    const { workspace } = current();
    let copied = false;
    const issuing = session.invite(recipient);
    if (clipboard) await issuing;
    const pending = clipboard ? session.copy(async () => { copied = true; }) : issuing;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(current().workspace, workspace);
    assert.deepEqual(current().state, { view: 'checking' });
    assert.equal(workspace.active(), false);
    assert.equal(copied, false);
    check.resolve(admin());
    await pending;
    assert.equal(current().workspace, workspace);
    assert.equal(workspace.active(), true);
    if (clipboard) assert.equal(current().state.notice, 'copied');
    else if (denied) assert.equal(current().state.error, 'inviteFailed');
    else assert.equal(current().state.invitation.email, recipient);
  });
}

test('clearing a pending invitation cannot uncover the editor or reveal a late code', async () => {
  const check = Promise.withResolvers();
  const { session, current } = setup(admin(), admin(), invitation(), check.promise);
  await session.refresh();
  const { workspace } = current();
  const pending = session.invite(recipient);
  await new Promise(resolve => setImmediate(resolve));
  session.clear();
  assert.equal(current().state.view, 'checking');
  assert.equal(workspace.active(), false);
  check.resolve(admin());
  await pending;
  assert.equal(current().state.invitation, undefined);
  assert.equal(current().workspace, workspace);
  assert.ok(workspace.active());
});

test('a failed identity check or logout cannot be overwritten by clipboard verification', async () => {
  for (const logout of [false, true]) {
    const check = Promise.withResolvers();
    const failure = new Response(null, { status: 503 });
    const { session, current } = setup(admin(), admin(), invitation(), admin(), check.promise, failure);
    await session.refresh();
    const { workspace } = current();
    await session.invite(recipient);
    let copied = false;
    const pending = session.copy(async () => { copied = true; });
    assert.equal(workspace.active(), false);
    if (logout) await session.logout();
    check.resolve(logout ? admin() : failure);
    await pending;
    assert.equal(copied, false);
    assert.equal(workspace.active(), false);
    assert.deepEqual(current().state, { view: 'unavailable', error: logout ? 'logoutFailed' : 'checkFailed' });
  }
});

test('encoded coordinates and asymmetric pixels survive all EXIF orientations, including mirrors', async t => {
  const { session, current } = setup(me());
  await session.refresh();
  const api = labApi(current().workspace, async (_, init) => {
    assert.deepEqual(JSON.parse(init.body).prompt.points, [[600, 400, 1]]);
    return Response.json(job);
  });
  t.after(() => {
    delete globalThis.Image;
    delete globalThis.createImageBitmap;
    delete globalThis.document;
  });
  // Corner labels in raster order, then the browser's eight EXIF transformations.
  const oriented = ['abcd', 'badc', 'dcba', 'cdab', 'acbd', 'cadb', 'dbca', 'bdac'];
  for (const orientation of [6, 2, 3, 4, 5, 7, 8, 1]) {
    const swap = orientation >= 5;
    const pixels = oriented[orientation - 1];
    // Synthetic JPEG APP1 and scan markers. Browser decoders are simulated in Node.
    const bytes = Buffer.from([255, 216, 255, 225, 0, 34, 69, 120, 105, 102, 0, 0,
      73, 73, 42, 0, 8, 0, 0, 0, 1, 0, 18, 1, 3, 0, 1, 0, 0, 0, orientation, 0, 0, 0, 0, 0, 0, 0,
      255, 218, 0, 8, 1, 1, 0, 0, 63, 0, 255, 217]);
    const original = bytes.toString('base64');
    const sha256 = await hashOriginal(new File([bytes], 'original.jpg'));
    globalThis.Image = class {
      naturalWidth = swap ? 800 : 1200;
      naturalHeight = swap ? 1200 : 800;
      async decode() {}
    };
    let closed = false;
    globalThis.createImageBitmap = async (file, options) => {
      assert.equal(options.imageOrientation, 'none');
      // Some decoders still apply APP1 even if dimensions did not change.
      const auto = Buffer.from(await file.arrayBuffer()).includes('Exif');
      return { width: auto && swap ? 800 : 1200, height: auto && swap ? 1200 : 800,
        pixels: auto ? pixels : 'abcd', close() { closed = true; } };
    };
    let drawn;
    const spans = [];
    globalThis.document = { createElement: () => ({
      getContext: () => ({
        drawImage(bitmap, ...args) {
          assert.deepEqual(args, [0, 0]);
          drawn = bitmap.pixels;
        },
        fillRect(...span) { spans.push(span); },
      }),
      toBlob(done, type) {
        assert.deepEqual([this.width, this.height, type], [1200, 800, 'image/png']);
        done(new Blob(['mask'], { type }));
      },
      toDataURL(type) {
        assert.equal(type, 'image/png');
        assert.deepEqual([this.width, this.height], [1200, 800]);
        return 'data:image/png;base64,' + btoa(drawn);
      },
    }) };
    const opened = await openProject({ ...project, original, sha256 });
    const { image, editor } = opened;
    assert.deepEqual([image.width, image.height], [1200, 800]);
    assert.equal(image.url, 'data:image/png;base64,' + btoa('abcd'));
    assert.equal(closed, true);
    assert.equal(image.file.type, 'image/jpeg');
    assert.equal(await originalBytes(image.file), original);
    const points = [{ x: 1198, y: 1 }, { x: 1200, y: 1 }, { x: 1200, y: 2 }, { x: 1198, y: 2 }];
    const saved = await projectEdits(image, appendPolygon(editor, points, 2));
    assert.deepEqual(saved.edits.image, { width: 1200, height: 800, sha256 });
    const restored = await restoreEdits({ ...project, original, sha256, ...saved }, image);
    await polygonMask(restored.polygons[0], image.width, image.height);
    assert.deepEqual(spans, [[1198, 1, 2, 1]]);
    await api.submit(summary, image, 'orientation-' + orientation);
  }
});
