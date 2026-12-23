import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import { editMaskSegment } from '../src/editableMask.ts';
import { encodeMask } from '../src/maskWire.ts';
import { newEditor } from '../src/polygon.ts';
import { polygonCsv } from '../src/polygonExport.ts';
import { encodeSession, loadSession } from '../src/session.ts';
import { requestSuggestions } from '../src/suggest.ts';

// The browser build resolves extensionless imports in the PNG exporter.
const exporter = new URL('../src/polygonDownload.ts', import.meta.url).href;
const loader = `export function resolve(specifier, context, next) {
  if (context.parentURL === ${JSON.stringify(exporter)}
      && ['./editableMask', './polygon', './polygonExport'].includes(specifier)) {
    return next(specifier + '.ts', context);
  }
  return next(specifier, context);
}`;
register('data:text/javascript,' + encodeURIComponent(loader));
const { polygonMask } = await import(exporter);

const width = 6, height = 4;
const source = { width, height, file: new File([Uint8Array.from([
  120, 121, 120, 121, 120, 121,
  121, 122, 123, 122, 123, 120,
  120, 123, 122, 123, 120, 121,
  121, 120, 121, 120, 121, 120,
])], 'synthetic-gray.raw') };
const bits = rows => Uint8Array.from(rows.join(''), Number);
const csvHeader = 'schema_version,polygon_id,pixel_count,pixel_area_unit,calibrated_area,calibrated_area_unit,scale_nm_per_px\r\n';

function capturePngInput(t) {
  const png = new Blob(['canvas stub'], { type: 'image/png' });
  const frames = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    createElement(tag) {
      assert.equal(tag, 'canvas');
      let frame;
      return {
        getContext(kind, options) {
          assert.equal(kind, '2d');
          assert.deepEqual(options, { alpha: false });
          frame = new Uint8ClampedArray(this.width * this.height * 4);
          frame.fill(255);
          for (let i = 0; i < frame.length; i += 4) frame.fill(0, i, i + 3);
          const stride = this.width;
          return {
            fillStyle: '#000',
            fillRect(x, y, w, h) {
              assert.equal(this.fillStyle, '#fff', 'polygon fill must be white on the black canvas');
              for (let row = y; row < y + h; row++) {
                frame.fill(255, (row * stride + x) * 4, (row * stride + x + w) * 4);
              }
            },
            createImageData(w, h) {
              assert.deepEqual([w, h], [width, height]);
              return { data: new Uint8ClampedArray(w * h * 4) };
            },
            putImageData({ data }, x, y) {
              assert.deepEqual([x, y], [0, 0]);
              frame.set(data);
            },
          };
        },
        toBlob(callback, type) {
          assert.equal(type, 'image/png');
          frames.push({ width: this.width, height: this.height, rgba: [...frame] });
          callback(png);
        },
      };
    },
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'document', original);
    else delete globalThis.document;
  });
  return { frames, png };
}

test('legacy polygon and edited touching mask retain exact PNG input and CSV across sessions', async t => {
  const { frames, png } = capturePngInput(t);
  const polygon = { id: 1, excluded: false, pixels: 4,
    points: [{ x: 1, y: 1 }, { x: 3, y: 1 }, { x: 3, y: 3 }, { x: 1, y: 3 }] };
  const roundTrip = async (editor, version) => {
    const json = await encodeSession(source, editor);
    assert.equal(JSON.parse(json).version, version);
    const restored = await loadSession(new Blob([json]), source);
    assert.equal(await encodeSession(source, restored), json);
    return restored;
  };
  const legacy = await roundTrip({ ...newEditor(), polygons: [polygon], selected: 1, nextId: 2 }, 1);
  assert.equal(polygonCsv(legacy.polygons, null), csvHeader + '1,1,4,px^2,,,\r\n');
  assert.equal(await polygonMask(legacy.polygons[0], width, height), png);

  const prompt = { model: 'sam2.1', requestId: crypto.randomUUID(), points: [[3, 1, 1]], box: null };
  const right = bits(['000000', '000110', '000100', '000000']);
  const candidates = await requestSuggestions(source, 'synthetic', prompt, undefined, async () =>
    Response.json({ model: prompt.model, requestId: prompt.requestId,
      masks: [encodeMask(new Uint8Array(width * height), width, height), encodeMask(right, width, height)] }));
  assert.deepEqual(candidates.map(mask => mask.pixelCount), [0, 3]);

  const point = { x: 4, y: 2 };
  const edited = editMaskSegment(candidates[1], point, point, 1);
  const mixed = await roundTrip({ ...legacy, calibration: '2', nextId: 4, selected: 2,
    polygons: [...legacy.polygons, { id: 2, excluded: false, mask: edited, pixels: edited.pixelCount },
      { id: 3, excluded: true, mask: candidates[1], pixels: candidates[1].pixelCount }],
  }, 2);
  assert.equal(polygonCsv(mixed.polygons, Number(mixed.calibration)),
    csvHeader + '1,1,4,px^2,16,nm^2,2\r\n1,2,4,px^2,16,nm^2,2\r\n');
  assert.equal(await polygonMask(mixed.polygons[1], width, height), png);
  assert.equal(await polygonMask(mixed.polygons[2], width, height), png);

  const frame = pixels => ({ width, height, rgba: [...pixels].flatMap(bit => {
    const shade = 255 * bit;
    return [shade, shade, shade, 255];
  }) });
  assert.deepEqual(frames, [
    frame(bits(['000000', '011000', '011000', '000000'])),
    frame(bits(['000000', '000110', '000110', '000000'])),
    frame(right),
  ]);
});
