import { canWrite, DraftConflict, validConsent, draftKey, inspectDrafts, sameDraft, type Draft } from './drafts.ts';
import type { Preview } from './preview.ts';

const database = 'microseg.recovery';
const setting = 'enabled';

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(database, 1);
    let blocked = false;
    request.onblocked = () => { blocked = true; reject(new Error('Storage blocked')); };
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('settings');
      request.result.createObjectStore('drafts', { keyPath: 'id' }).createIndex('image', 'image');
    };
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
}

// Only await IDB requests within the transaction. A request's success alone
// does not mean that Chromium has committed the write to disk.
async function transaction<T>(mode: IDBTransactionMode,
  run: (store: IDBObjectStore, settings: IDBObjectStore) => Promise<T>) {
  const db = await open();
  try {
    const tx = db.transaction(['drafts', 'settings'], mode, { durability: 'strict' });
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    try {
      const value = await run(tx.objectStore('drafts'), tx.objectStore('settings'));
      await done;
      return value;
    } catch (error) {
      try { tx.abort(); } catch { /* Already finished. */ }
      await done.catch(() => {});
      throw error;
    }
  } finally {
    db.close();
  }
}

export async function readConsent(): Promise<string | null> {
  if (indexedDB.databases && !(await indexedDB.databases()).some(db => db.name === database)) return null;
  const epoch = await transaction('readonly', (_, settings) => result(settings.get(setting)));
  if (epoch === undefined) return null;
  if (!validConsent(epoch)) throw new Error('Invalid draft settings');
  return epoch;
}

export function changeConsent(enabled: boolean, clear: boolean) {
  return transaction('readwrite', async (store, settings) => {
    // Clearing must never re-enable storage from a stale tab.
    if (clear) enabled = validConsent(await result(settings.get(setting)));
    const epoch = enabled ? crypto.randomUUID() : null;
    if (epoch) await result(settings.put(epoch, setting));
    else await result(settings.delete(setting));
    if (clear) await result(store.clear());
    return epoch;
  });
}

export async function findDrafts(image: Preview) {
  const key = await draftKey(image);
  const records = await transaction('readonly', store => result(store.index('image').getAll(key)));
  return inspectDrafts(image, records, key);
}

async function requireUnchanged(store: IDBObjectStore, settings: IDBObjectStore, epoch: string, draft: Draft) {
  if (!validConsent(epoch) || await result(settings.get(setting)) !== epoch
    || !sameDraft(draft, await result(store.get(draft.id)))) {
    throw new DraftConflict();
  }
}

export function checkDraft(epoch: string, draft: Draft) {
  return transaction('readonly', (store, settings) => requireUnchanged(store, settings, epoch, draft));
}

export function writeDraft(epoch: string, draft: Draft, previous: Draft | undefined, current: () => boolean) {
  return transaction('readwrite', async (store, settings) => {
    const enabled = await result(settings.get(setting));
    const stored = await result(store.get(draft.id));
    if (!current() || enabled !== epoch) throw new Error('Draft disabled');
    if (!canWrite(epoch, enabled, previous, stored)) throw new DraftConflict();
    await result(previous ? store.put(draft) : store.add(draft));
  });
}

export function deleteDraft(epoch: string, draft: Draft) {
  return transaction('readwrite', async (store, settings) => {
    await requireUnchanged(store, settings, epoch, draft);
    await result(store.delete(draft.id));
  });
}
