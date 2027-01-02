import assert from 'node:assert/strict';
import test from 'node:test';
import { labApi } from '../src/lab/labApi.ts';
import { dirty, projectEdits, restoreEdits } from '../src/lab/projects.ts';
import { canPreview, loadProposal, acceptProposal } from '../src/lab/proposals.ts';
import { encodeMask } from '../src/maskWire.ts';
import { newEditor, stepHistory } from '../src/polygon.ts';
import { polygonCsv } from '../src/polygonExport.ts';
import { polygonMask } from '../src/polygonDownload.ts';
import { hashOriginal } from '../src/session.ts';

const id = '64572f20-f280-4fd9-8dbe-85af42f7f504';
const summary = { id: '12345678-1234-1234-1234-123456789abc', name: 'cells', is_owner: true, revision: 7 };
const image = { width: 7, height: 4, file: new File(['synthetic'], 'cells.png') };
const sha256 = await hashOriginal(image.file);
const editor = { ...newEditor(), calibration: '2' };
const project = { summary, image, sha256, editor, saved: editor };
const pixels = Uint8Array.from('0111001010100001110000000010', Number);
const wire = encodeMask(pixels, 7, 4);
const result = { model: 'sam', requestId: id, masks: [wire], predictedIous: [0.8] };
const binding = { id, project: summary.id, revision: summary.revision, sha256 };
const scope = { account: { email: 'owner@example.test' }, signal: new AbortController().signal, active: () => true };

test('refresh can request a bound proposal and recheck it before acceptance through authenticated Lab POSTs', async () => {
  const calls = [];
  const api = labApi(scope, async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push([url, body]);
    return Response.json({ ...binding, result: body.check ? null : result });
  });
  for (const check of [false, true]) {
    const response = await api.proposal(id, summary, check);
    assert.deepEqual(response, { ...binding, result: check ? null : result });
    assert.deepEqual(calls.at(-1), ['/api/lab/proposal', { account: scope.account.email, id, project: summary.id, revision: 7, check }]);
  }
});

const completed = { ...binding, status: 'succeeded', source: { project: summary.id, revision: 7 } };
const valid = { proposal: async (_, __, check) => ({ ...binding, result: check ? null : result }) };
const current = () => project;

test('an account change, logout or oversized response blocks preview before decoding', async () => {
  const lifetime = new AbortController();
  const session = { ...scope, signal: lifetime.signal, expire: () => lifetime.abort() };
  const late = Promise.withResolvers();
  const responses = [Response.json({ ...binding, result }, { headers: { 'Content-Length': String(9 * 1024 * 1024) } }),
    new Response(' '.repeat(9 * 1024 * 1024) + JSON.stringify({ ...binding, result }),
      { headers: { 'Content-Type': 'application/json' } }),
    late.promise, new Response(null, { status: 401 })];
  const api = labApi(session, async () => responses.shift());
  await assert.rejects(loadProposal(api, id, project, current), { status: 422 });
  await assert.rejects(loadProposal(api, id, project, current), { status: 422 });
  const pending = loadProposal(api, id, project, current);
  await assert.rejects(loadProposal(api, id, project, current), { status: 401 });
  assert.equal(session.signal.aborted, true);
  late.resolve(Response.json({ ...binding, result }));
  await assert.rejects(pending);
});

test('owner history requires a bound success for the same revision, clean editor and project', () => {
  assert.ok(canPreview(completed, project));
  for (const job of [{ ...completed, source: undefined }, { ...completed, status: 'running' },
    { ...completed, source: { ...completed.source, project: 'copy' } },
    { ...completed, source: { ...completed.source, revision: 6 } }]) {
    assert.equal(canPreview(job, project), false);
  }
  for (const other of [undefined, { ...project, summary: { ...summary, is_owner: false } },
    { ...project, editor: { ...editor, draft: [] } }, { ...project, editor: { ...editor, calibration: '3' } }]) {
    assert.equal(canPreview(completed, other), false);
  }
});

test('malformed, oversized, incompatible and misbound proposals cannot reach the editor', async () => {
  const bad = [null, {}, { ...result, model: 'sam2.1' }, { ...result, requestId: 'other' },
    { ...result, masks: [] }, { ...result, masks: Array(4).fill(wire) },
    { ...result, predictedIous: [] }, { ...result, predictedIous: [Infinity] },
    { ...result, extra: 'unexpected' }, ...[{ width: 4, height: 7 }, { width: 20000 }, { data: '!!!!' },
      { data: wire.data.slice(0, -2) + 'E=' }, { data: 'x'.repeat(8 * 1024 * 1024 + 1) },
    ].map(change => ({ ...result, masks: [{ ...wire, ...change }] }))];
  for (const change of [{ id: 'another' }, { project: 'copy' }, { revision: 8 }, { sha256: '0'.repeat(64) },
    ...bad.map(result => ({ result }))]) {
    await assert.rejects(loadProposal({ proposal: async () => ({ ...binding, result, ...change }) }, id, project, current));
  }
  assert.deepEqual(editor.polygons, []);
});

test('late preview and confirmation cannot cross a reload, edit, inactive scope or gesture', async () => {
  const preview = await loadProposal(valid, id, project, current);
  for (const after of [undefined, { ...project }, { ...project, editor: { ...editor, selected: 1 } }]) {
    for (const check of [false, true]) {
      const late = Promise.withResolvers();
      let open = project;
      const api = { proposal: () => late.promise };
      const pending = check ? acceptProposal(api, preview, 0, () => open) : loadProposal(api, id, project, () => open);
      open = after;
      late.resolve(await valid.proposal(id, summary, check));
      assert.equal(await pending, undefined);
    }
  }
  for (const mismatch of [{ revision: 8 }, { sha256: 'wrong' }, { project: 'copy' }, { id: 'another' }]) {
    const api = { proposal: async () => ({ ...binding, result: null, ...mismatch }) };
    await assert.rejects(acceptProposal(api, preview, 0, current));
  }
  await assert.rejects(acceptProposal({ proposal: async () => { throw new Error('409'); } }, preview, 0, current), /409/);
  assert.equal(await acceptProposal(valid, preview, 2, current), undefined);
  const full = { ...editor, nextId: Number.MAX_SAFE_INTEGER };
  const capped = { ...project, editor: full, saved: full };
  assert.equal(await acceptProposal(valid, { ...preview, project: capped }, 0, () => capped), undefined);
});

test('only explicit adoption changes history, CSV and v2 mask PNG input, preserving the hole and islands', async t => {
  const second = { ...result, masks: [encodeMask(new Uint8Array(28).fill(1), 7, 4), wire], predictedIous: [1, 0.8] };
  const preview = await loadProposal({ proposal: async () => ({ ...binding, result: second }) }, id, project, current);
  assert.equal(dirty(project), false);
  assert.equal(polygonCsv(editor.polygons, 2).trim().split('\r\n').length, 1);
  const applied = await acceptProposal(valid, preview, 1, current);
  assert.ok(dirty({ ...project, editor: applied }));
  assert.equal(await acceptProposal(valid, preview, 1, () => ({ ...project, editor: applied })), undefined);
  assert.equal(applied.selected, 1);
  assert.equal(applied.nextId, 2);
  const undone = stepHistory(applied, false);
  assert.deepEqual(undone.polygons, []);
  const restored = await restoreEdits({ sha256, ...await projectEdits(image, stepHistory(undone, true)) }, image);
  const [item] = restored.polygons;
  assert.deepEqual(item.mask.pixels, pixels);
  assert.match(polygonCsv(restored.polygons, 2), /1,1,10,px\^2,40,nm\^2,2\r\n/);
  t.after(() => { delete globalThis.document; });
  let painted;
  globalThis.document = { createElement: () => ({
    getContext: () => ({
      createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: ({ data }) => { painted = data; },
    }),
    toBlob(done, type) {
      assert.deepEqual([this.width, this.height, type], [7, 4, 'image/png']);
      done(new Blob(['synthetic'], { type }));
    },
  }) };
  await polygonMask(item, 7, 4);
  assert.deepEqual([...painted], [...pixels].flatMap(p => [p * 255, p * 255, p * 255, 255]));
});
