import { visibleDistribution, type Sample } from './particleSamples.ts';
import { parseCalibration } from './polygon.ts';
import { measurementRows } from './polygonExport.ts';
import { MAX_PIXELS } from './preview.ts';
import { MAX_POLYGONS } from './session.ts';

const spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const relationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

export class ExcelLimitError extends RangeError {}

type Cell = number | string | null;

function cell(value: Cell, ref: string) {
  if (value === null) return '';
  if (typeof value === 'number') {
    // Excel stores 15 significant decimal digits and does not support subnormals.
    const rounded = Number(value.toPrecision(15));
    if (!Number.isFinite(value) || (value !== 0 && rounded < 2 ** -1022) || value > 9.99999999999999e307) {
      throw new ExcelLimitError();
    }
    return `<c r="${ref}" t="n"><v>${rounded}</v></c>`;
  }
  // Only fixed labels and validated decimal IDs enter the string path.
  const text = value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
}

function sheet(rows: Cell[][]) {
  const columns = rows[0].map((header, i) =>
    `<col min="${i + 1}" max="${i + 1}" width="${Math.max(21, String(header).length + 3)}" customWidth="1"/>`);
  const data = rows.map((row, i) => {
    const cells = row.map((value, j) => cell(value, String.fromCharCode(65 + j) + (i + 1)));
    return `<row r="${i + 1}">${cells.join('')}</row>`;
  });
  return `<worksheet xmlns="${spreadsheet}"><cols>${columns.join('')}</cols><sheetData>${data.join('')}</sheetData></worksheet>`;
}

export function excelWorkbook(sample: Sample) {
  const { polygons, calibration, hidden } = sample;
  if (polygons.length > MAX_POLYGONS || polygons.some(p => p.pixels > MAX_PIXELS)) throw new ExcelLimitError();
  const scale = parseCalibration(calibration);
  const measurements = measurementRows(polygons, scale);
  for (const row of measurements) {
    // Longer identifiers must survive opening and re-saving in Excel exactly.
    if (typeof row[1] === 'number' && row[1] >= 1e15) row[1] = String(row[1]);
  }

  const excluded = polygons.filter(p => p.excluded).length;
  const invisible = polygons.filter(p => !p.excluded && hidden.has(p.id)).length;
  const empty = polygons.filter(p => !p.excluded && !hidden.has(p.id) && p.pixels === 0).length;
  const status = scale === null ? 'uncalibrated' : Number.isNaN(scale) ? 'invalid' : 'calibrated';
  const summary: Cell[][] = [
    ['weighting', 'n', 'ECD_unit', 'D10', 'D50', 'D90', 'calibration', 'scale_nm_per_px',
      'excluded', 'hidden_skipped', 'empty_skipped'],
  ];
  for (const weighting of ['count', 'area'] as const) {
    const { count, unit, percentiles: { d10, d50, d90 } } = visibleDistribution(sample, weighting);
    summary.push([weighting, count, unit, d10, d50, d90, status, Number.isNaN(scale) ? null : scale,
      excluded, invisible, empty]);
  }

  return storedZip({
    '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="${mime}.sheet.main+xml"/>
      <Override PartName="/xl/worksheets/sheet1.xml" ContentType="${mime}.worksheet+xml"/>
      <Override PartName="/xl/worksheets/sheet2.xml" ContentType="${mime}.worksheet+xml"/>
    </Types>`,
    '_rels/.rels': `<Relationships xmlns="${relationships}">
      <Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/>
    </Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${spreadsheet}" xmlns:r="${office}"><sheets>
      <sheet name="Measurements" sheetId="1" r:id="rId1"/>
      <sheet name="Summary" sheetId="2" r:id="rId2"/>
    </sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${relationships}">
      <Relationship Id="rId1" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="rId2" Type="${office}/worksheet" Target="worksheets/sheet2.xml"/>
    </Relationships>`,
    'xl/worksheets/sheet1.xml': sheet(measurements),
    'xl/worksheets/sheet2.xml': sheet(summary),
  });
}

// Six fixed ASCII paths, stored without compression, comments, extra fields or data descriptors.
function storedZip(parts: Record<string, string>) {
  const encoder = new TextEncoder();
  const files = Object.entries(parts).map(([path, xml]) => ({
    name: encoder.encode(path), data: encoder.encode(xml), offset: 0,
  }));
  const size = files.reduce((n, f) => n + 30 + 46 + 2 * f.name.length + f.data.length, 22);
  if (size > 128 * 1024) throw new ExcelLimitError();
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  let pos = 0;
  for (const file of files) {
    const { name, data } = file;
    file.offset = pos;
    let crc = -1;
    for (const byte of data) {
      crc ^= byte;
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    view.setUint32(pos, 0x04034b50, true);
    view.setUint16(pos + 4, 20, true);
    view.setUint16(pos + 12, 33, true); // 1980-01-01
    view.setUint32(pos + 14, ~crc, true);
    view.setUint32(pos + 18, data.length, true);
    view.setUint32(pos + 22, data.length, true);
    view.setUint16(pos + 26, name.length, true);
    bytes.set(name, pos + 30);
    bytes.set(data, pos + 30 + name.length);
    pos += 30 + name.length + data.length;
  }
  const directory = pos;
  for (const { name, offset } of files) {
    view.setUint32(pos, 0x02014b50, true);
    view.setUint16(pos + 4, 20, true);
    // Version needed through extra-field length are identical in both records.
    bytes.copyWithin(pos + 6, offset + 4, offset + 30);
    view.setUint32(pos + 42, offset, true);
    bytes.set(name, pos + 46);
    pos += 46 + name.length;
  }
  view.setUint32(pos, 0x06054b50, true);
  view.setUint16(pos + 8, files.length, true);
  view.setUint16(pos + 10, files.length, true);
  view.setUint32(pos + 12, pos - directory, true);
  view.setUint32(pos + 16, directory, true);
  return bytes;
}
