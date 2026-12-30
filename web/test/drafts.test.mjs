import assert from 'node:assert/strict';
import test from 'node:test';
import { newEditor } from '../src/polygon.ts';
import { polygonCsv } from '../src/polygonExport.ts';
import { encodeSession } from '../src/session.ts';
import * as drafts from '../src/drafts.ts';

const image = { width: 4, height: 2, file: new File(['synthetic pixels'], 'secret-name.png') };
const polygon = { id: 1, excluded: true, pixels: 2,
  points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 2 }, { x: 0, y: 2 }] };
const mask = { width: 4, height: 2, pixels: Uint8Array.of(0, 1, 1, 0, 0, 0, 1, 0), pixelCount: 3 };
const mixed = { ...newEditor(), calibration: '2', nextId: 3, selected: 2,
  polygons: [polygon, { id: 2, excluded: false, mask, pixels: 3 }] };

test('only committed session edits trigger a draft, including undo to empty', () => {
  const empty = newEditor();
  for (const change of [{}, { overlay: false }, { draft: [{ x: 2, y: 1 }] }, { draft: [] }]) {
    assert.equal(drafts.committedChange(empty, { ...empty, ...change }), false);
  }
  assert.ok(drafts.committedChange(empty, mixed));
  assert.ok(drafts.committedChange(mixed, empty));
  assert.ok(drafts.committedChange(mixed, { ...mixed, calibration: '' }));
});

test('drafts contain only session JSON and anonymous metadata, restore exact source pixels and CSV', async () => {
  const record = await drafts.prepareDraft(image, mixed, crypto.randomUUID());
  assert.deepEqual(Object.keys(record).sort(), ['id', 'image', 'json', 'savedAt']);
  assert.equal(record.json, await encodeSession(image, mixed));
  assert.doesNotMatch(JSON.stringify(record), /secret-name|synthetic pixels/);
  const renamed = { ...image, file: new File(['synthetic pixels'], 'other.png') };
  const restored = await drafts.restoreDraft(record, renamed);
  assert.deepEqual(restored.polygons, mixed.polygons);
  assert.equal(restored.calibration, '2');
  assert.equal(polygonCsv(restored.polygons, 2).split('\r\n')[1], '1,2,3,px^2,12,nm^2,2');
  const legacy = { ...newEditor(), polygons: [polygon], nextId: 2 };
  assert.deepEqual(await drafts.restoreDraft(await drafts.prepareDraft(image, legacy, crypto.randomUUID()), image), legacy);
});

test('reject corrupt metadata, broken sessions and mismatched image bytes or dimensions', async () => {
  const record = await drafts.prepareDraft(image, mixed, crypto.randomUUID());
  for (const change of [{ savedAt: NaN }, { savedAt: -1 }, { json: record.json.slice(1) },
    { json: record.json.replace('"data":"', '"data":"!') }, { image: 'wrong' }]) {
    await assert.rejects(drafts.restoreDraft({ ...record, ...change }, image));
  }
  await assert.rejects(drafts.restoreDraft(record, { ...image, width: 3 }));
  await assert.rejects(drafts.restoreDraft(record, { ...image, file: new File(['other'], 'secret-name.png') }));
});

test('only the exact last successful version may be replaced or deleted', async () => {
  const record = await drafts.prepareDraft(image, mixed, crypto.randomUUID());
  assert.ok(drafts.sameDraft(record, structuredClone(record)));
  for (const external of [undefined, null, { ...record, savedAt: record.savedAt + 1 },
    { ...record, json: '{}' }, { ...record, extra: true }, { ...record, id: crypto.randomUUID() }]) {
    assert.equal(drafts.sameDraft(record, external), false);
  }
});

test('per-opening writers debounce edits, isolate tabs, cancel delayed saves and keep the last good version on error', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const records = new Map();
  let done;
  let fail = false;
  const save = async (next, previous, current) => {
    assert.ok(current());
    assert.deepEqual(previous, records.get(next.id));
    if (fail) throw new DOMException('full', 'QuotaExceededError');
    records.set(next.id, next);
  };
  const writer = () => new drafts.DraftWriter(image, save, status => { if (status !== 'pending') done.resolve(status); });
  const a = writer(), b = writer();
  const tick = () => {
    done = Promise.withResolvers();
    t.mock.timers.tick(1000);
    return done.promise;
  };
  a.schedule({ ...mixed, calibration: '3' });
  a.schedule(mixed);
  t.mock.timers.tick(100);
  assert.equal(records.size, 0);
  assert.equal(await tick(), 'saved');
  const [good] = records.values();
  assert.equal(JSON.parse(good.json).calibration, 2);
  fail = true;
  a.schedule({ ...mixed, calibration: '4' });
  assert.equal(await tick(), 'quota');
  assert.deepEqual([...records.values()], [good]);
  fail = false;
  a.schedule({ ...mixed, calibration: '' });
  await tick();
  assert.equal(records.size, 1);
  assert.deepEqual(records.get(good.id).previous, good);
  assert.equal(JSON.parse(records.get(good.id).json).calibration, null);
  b.schedule(mixed);
  await tick();
  assert.equal(records.size, 2);
  a.schedule({ ...mixed, calibration: '6' });
  a.cancel();
  t.mock.timers.tick(1000);
  assert.equal(JSON.parse(records.get(good.id).json).calibration, null);
});

test('a slow encode cannot replace a later edit and unfinished vertices stay out', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let resume;
  const file = new File(['synthetic pixels'], 'held.png');
  const bytes = file.arrayBuffer.bind(file);
  file.arrayBuffer = () => new Promise(resolve => {
    file.arrayBuffer = bytes;
    resume = () => resolve(bytes());
  });
  const records = [];
  const saved = Promise.withResolvers();
  const writer = new drafts.DraftWriter({ ...image, file }, async record => records.push(record),
    status => { if (status !== 'pending') saved.resolve(status); });
  writer.schedule(mixed);
  t.mock.timers.tick(1000);
  await Promise.resolve();
  writer.schedule({ ...mixed, calibration: '7', draft: [{ x: 1, y: 1 }] });
  t.mock.timers.tick(1000);
  assert.equal(await saved.promise, 'saved');
  resume();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(records.map(record => JSON.parse(record.json).calibration), [7]);
});

test('a damaged candidate cannot hide a valid sibling or become a restore offer', async () => {
  const good = await drafts.prepareDraft(image, mixed, crypto.randomUUID());
  const broken = { ...good, id: crypto.randomUUID(), json: 'bad' };
  const newer = { ...good, id: crypto.randomUUID(), savedAt: good.savedAt + 1 };
  const result = await drafts.inspectDrafts(image, [good, broken, newer]);
  assert.equal(result.damaged, true);
  assert.deepEqual(result.offers.map(offer => offer.version), [newer, good]);
  assert.equal(broken.json, 'bad');
});

test('disabled, expired or changed storage never authorizes a write or deletion', async () => {
  const record = await drafts.prepareDraft(image, mixed, crypto.randomUUID());
  const epoch = crypto.randomUUID();
  assert.equal(drafts.canWrite(epoch, epoch, undefined, undefined), true);
  assert.equal(drafts.canWrite(epoch, epoch, record, structuredClone(record)), true);
  assert.equal(drafts.canWrite(null, null, record, record), false);
  assert.equal(drafts.canWrite(epoch, crypto.randomUUID(), record, record), false);
  assert.equal(drafts.canWrite(epoch, epoch, undefined, record), false);
  assert.equal(drafts.canWrite(epoch, epoch, record, undefined), false);
  assert.equal(drafts.canWrite(epoch, epoch, record, { ...record, json: 'bad' }), false);
});

test('corruption offers the previous validated version without adopting or changing the damaged record', async () => {
  const previous = await drafts.prepareDraft(image, mixed, crypto.randomUUID());
  const latest = { ...previous, json: '{', savedAt: previous.savedAt + 1, previous };
  const before = structuredClone(latest);
  const result = await drafts.inspectDrafts(image, [latest]);
  assert.deepEqual(result, { offers: [{ record: latest, version: previous }], damaged: true });
  assert.deepEqual(latest, before);
  assert.ok(drafts.sameDraft(before, latest));
  assert.equal(drafts.sameDraft(before, { ...latest, previous: { ...previous, json: 'other' } }), false);
  assert.deepEqual((await drafts.inspectDrafts(image, [{ ...latest, previous: { ...previous, id: 'other' } }])).offers, []);
});

test('only the immediately previous successful draft is retained and invalid calibration does not replace it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let done;
  let record;
  const writer = new drafts.DraftWriter(image, async next => { record = next; },
    status => { if (status !== 'pending') done.resolve(status); });
  function edit(calibration) {
    done = Promise.withResolvers();
    writer.schedule({ ...mixed, calibration });
    t.mock.timers.tick(1000);
    return done.promise;
  }
  for (const value of ['2', '3', '4']) assert.equal(await edit(value), 'saved');
  assert.equal(await edit('0'), 'failed');
  assert.equal(JSON.parse(record.json).calibration, 4);
  assert.equal(JSON.parse(record.previous.json).calibration, 3);
  assert.equal(record.previous.previous, undefined);
});

test('a deleted or externally changed draft is left alone and the next edit starts another version', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ids = [];
  let done;
  const writer = new drafts.DraftWriter(image, async next => {
    ids.push(next.id);
    if (ids.length === 2) throw new drafts.DraftConflict();
  }, status => { if (status !== 'pending') done.resolve(status); });
  for (const expected of ['saved', 'conflict', 'saved']) {
    done = Promise.withResolvers();
    writer.schedule({ ...mixed, calibration: String(ids.length + 1) });
    t.mock.timers.tick(1000);
    assert.equal(await done.promise, expected);
  }
  assert.equal(ids[0], ids[1]);
  assert.notEqual(ids[1], ids[2]);
});

test('only an explicit opt-in authorizes saving even when the settings row is malformed', () => {
  assert.equal(drafts.canWrite('false', 'false', undefined, undefined), false);
});

for (const kind of ['NaN timestamp', 'extra field', 'null backup']) {
  test(`restore and delete compare the whole record including ${kind}`, async () => {
    const good = await drafts.prepareDraft(image, mixed, crypto.randomUUID());
    const epoch = crypto.randomUUID();
    const current = { ...good, json: await encodeSession(image, { ...mixed, calibration: '3' }), previous: good };
    const stored = kind === 'NaN timestamp' ? { ...current, savedAt: NaN }
      : kind === 'extra field' ? { ...current, unexpected: { values: [1, null] } }
      : { ...current, previous: null };
    const { offers } = await drafts.inspectDrafts(image, [stored]);
    assert.equal(offers.length, 1);
    const [{ record, version }] = offers;
    const editor = await drafts.restoreDraft(version, image);
    assert.equal(editor.calibration, kind === 'null backup' ? '3' : '2');
    assert.ok(drafts.sameDraft(record, structuredClone(stored)));
    assert.ok(drafts.canWrite(epoch, epoch, record, structuredClone(stored)));

    const changes = [{ ...stored, json: '{}' }, { ...stored, savedAt: null },
      { ...stored, previous: undefined }, { ...stored, previous: { ...good, json: 'changed' } },
      { ...stored, unexpected: { values: [1, NaN] } }];
    const removed = structuredClone(stored);
    delete removed[kind === 'extra field' ? 'unexpected' : 'previous'];
    for (const mutation of [...changes, removed]) {
      assert.equal(drafts.sameDraft(record, mutation), false);
      assert.equal(drafts.canWrite(epoch, epoch, record, mutation), false);
    }
  });
}

test('malformed rows cannot hide a valid candidate or pass the guard as empty objects', async () => {
  const good = await drafts.prepareDraft(image, mixed, crypto.randomUUID());
  const result = await drafts.inspectDrafts(image, [null, [], {}, good]);
  assert.equal(result.damaged, true);
  assert.deepEqual(result.offers.map(item => item.version), [good]);
  assert.equal(drafts.sameDraft({}, {}), false);
  assert.equal(drafts.sameDraft({ ...good, previous: null }, good), false);
  assert.equal(drafts.sameDraft({ ...good, previous: {} }, { ...good, previous: new Date() }), false);
});
