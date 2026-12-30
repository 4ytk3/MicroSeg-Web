import type { EditorState } from './polygon.ts';
import type { Preview } from './preview.ts';
import { hashOriginal, loadSession, sessionDocument } from './session.ts';

type Version = { image: string; id: string; savedAt: number; json: string };
export type Draft = Version & { previous?: Version };
export type Offer = { record: Draft; version: Version };
export type DraftStatus = 'pending' | 'saved' | 'quota' | 'failed' | 'conflict';
export class DraftConflict extends Error {}
type Save = (draft: Draft, previous: Draft | undefined, current: () => boolean) => Promise<void>;

export function committedChange(before: EditorState, after: EditorState) {
  return before.polygons !== after.polygons || before.calibration !== after.calibration
    || before.nextId !== after.nextId || before.selected !== after.selected;
}

function key({ width, height, sha256 }: { width: number; height: number; sha256: string }) {
  return `${width}x${height}:${sha256}`;
}

export async function draftKey(image: Preview) {
  return key({ width: image.width, height: image.height, sha256: await hashOriginal(image.file) });
}

export async function prepareDraft(image: Preview, editor: EditorState, id: string): Promise<Draft> {
  // In-progress vertices are separate from the committed annotations.
  const document = await sessionDocument(image, { ...editor, draft: null });
  return { image: key(document.image), id, savedAt: Date.now(), json: JSON.stringify(document) };
}

export async function restoreDraft(record: Version, image: Preview, expected?: string) {
  if (!record || Object.keys(record).length !== 4 || typeof record.id !== 'string' || !record.id
    || !Number.isSafeInteger(record.savedAt) || record.savedAt <= 0 || record.savedAt > 8.64e15
    || typeof record.json !== 'string' || record.image !== (expected ?? await draftKey(image))) {
    throw new Error('Invalid draft');
  }
  return loadSession(new Blob([record.json]), image);
}

function latest({ previous, ...version }: Draft) {
  return version;
}

function sameVersion(expected: Version, actual: Version) {
  return Object.keys(actual).length === 4 && actual.id === expected.id && actual.image === expected.image
    && actual.savedAt === expected.savedAt && actual.json === expected.json;
}

export function sameDraft(expected: Draft, actual: Draft | undefined) {
  if (!actual || !sameVersion(expected, latest(actual))) return false;
  return expected.previous ? !!actual.previous && sameVersion(expected.previous, actual.previous)
    : !Object.hasOwn(actual, 'previous');
}

// Each opening owns a fresh branch. Never adopt a record found during lookup.
export class DraftWriter {
  private readonly image: Preview;
  private readonly save: Save;
  private readonly notify: (status: DraftStatus) => void;
  private timer?: ReturnType<typeof setTimeout>;
  private revision = 0;
  private previous?: Draft;
  private queue = Promise.resolve();

  constructor(image: Preview, save: Save, notify: (status: DraftStatus) => void) {
    this.image = image;
    this.save = save;
    this.notify = notify;
  }

  cancel() {
    clearTimeout(this.timer);
    this.revision++;
  }

  schedule(editor: EditorState) {
    this.cancel();
    const revision = this.revision;
    const current = () => revision === this.revision;
    this.notify('pending');
    this.timer = setTimeout(async () => {
      try {
        // Hashes may finish out of order. Serialize only the transactions, so
        // a delayed file read cannot hold up a newer edit.
        const draft = await prepareDraft(this.image, editor, crypto.randomUUID());
        if (!current()) return;
        const write = this.queue.then(async () => {
          if (!current()) return;
          if (this.previous) {
            draft.id = this.previous.id;
            draft.previous = latest(this.previous);
          }
          await this.save(draft, this.previous, current);
          this.previous = draft;
          if (current()) this.notify('saved');
        });
        this.queue = write.catch(() => {});
        await write;
      } catch (error) {
        if (error instanceof DraftConflict) {
          this.previous = undefined;
          if (current()) this.notify('conflict');
        } else if (current()) {
          this.notify(error instanceof DOMException && error.name === 'QuotaExceededError' ? 'quota' : 'failed');
        }
      }
    }, 600);
  }
}

export async function inspectDrafts(image: Preview, records: Draft[], key?: string) {
  const offers: Offer[] = [];
  const expected = key ?? await draftKey(image);
  let damaged = false;
  for (const record of records) {
    // Offer a validated fallback without repairing or claiming the stored row.
    for (const version of [latest(record), record.previous]) {
      if (!version || version.id !== record.id) continue;
      try {
        await restoreDraft(version, image, expected);
        offers.push({ record, version });
        break;
      } catch {
        damaged = true;
      }
    }
  }
  offers.sort((a, b) => b.version.savedAt - a.version.savedAt);
  return { offers, damaged };
}

export function validConsent(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
}

export function canWrite(epoch: string, enabled: unknown, previous: Draft | undefined, stored: Draft | undefined) {
  return validConsent(epoch) && enabled === epoch && (previous ? sameDraft(previous, stored) : stored === undefined);
}
