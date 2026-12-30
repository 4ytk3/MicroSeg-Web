import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { committedChange, DraftWriter, type Draft, type DraftStatus, type Offer } from './drafts';
import { changeConsent, deleteDraft, findDrafts, readConsent, writeDraft } from './draftStore';
import type { EditorState } from './polygon';
import type { Preview } from './preview';

type Field = { image?: Preview; editor: EditorState; sessionRevision: number };
type Tracker = { writer: DraftWriter; editor: EditorState; sessionRevision: number; deletions: number };
export type DraftView = {
  offers: Offer[];
  later?: boolean;
  damaged?: boolean;
  unavailable?: boolean;
  status?: DraftStatus;
};

export function useDrafts(fields: Record<number, Field>) {
  // A failed disable can leave consent on disk. Refreshing that value must
  // never release this tab's pause. Only an explicit retry can do that.
  const [persisted, setPersisted] = useState<string | null | undefined>(null);
  const [paused, setPaused] = useState(false);
  const changing = useRef(false);
  const [busy, setBusy] = useState(true);
  const [notice, setNotice] = useState<'unavailable' | 'settingsFailed' | 'cleared'>();
  const epoch = busy || paused ? null : persisted ?? null;
  const message = paused ? 'disableFailed' as const : notice;
  const [views, setViews] = useState(new Map<Preview, DraftView>());
  const trackers = useRef(new Map<Preview, Tracker>());
  const channel = useRef<BroadcastChannel | null>(null);
  const sequence = useRef(0);

  useEffect(() => {
    async function sync() {
      if (changing.current) return;
      const request = ++sequence.current;
      try {
        const enabled = await readConsent();
        if (request === sequence.current) {
          setPersisted(enabled);
          setNotice(undefined);
        }
      } catch {
        if (request === sequence.current) {
          setPersisted(undefined);
          setNotice('unavailable');
        }
      } finally {
        if (request === sequence.current) setBusy(false);
      }
    }
    void sync();
    try {
      channel.current = new BroadcastChannel('microseg.recovery');
      channel.current.onmessage = sync;
    } catch { /* Writes also check consent inside IndexedDB. */ }
    window.addEventListener('pageshow', sync);
    return () => {
      sequence.current++;
      channel.current?.close();
      window.removeEventListener('pageshow', sync);
    };
  }, []);

  async function configure(enabled: boolean, clear = false) {
    if (changing.current) return;
    changing.current = true;
    const request = ++sequence.current;
    for (const { writer } of trackers.current.values()) writer.cancel();
    setBusy(true);
    setNotice(undefined);
    try {
      const next = await changeConsent(enabled, clear);
      if (request === sequence.current) {
        setPersisted(next);
        if (!clear) setPaused(false);
        if (clear) setNotice('cleared');
      }
      try { channel.current?.postMessage('settings'); } catch { /* Consent is already committed. */ }
    } catch {
      if (!enabled && !clear) {
        const actual = await readConsent().catch(() => undefined);
        if (request === sequence.current) {
          setPersisted(actual);
          setPaused(true);
        }
      } else if (request === sequence.current) setNotice('settingsFailed');
    } finally {
      changing.current = false;
      if (request === sequence.current) setBusy(false);
    }
  }

  function update(image: Preview, change: Partial<DraftView>) {
    setViews(previous => new Map(previous).set(image, { offers: [], ...previous.get(image), ...change }));
  }

  useLayoutEffect(() => {
    const active = trackers.current;
    setViews(new Map());
    return () => {
      for (const { writer } of active.values()) writer.cancel();
      active.clear();
    };
  }, [epoch]);

  // Follow open images, including those hidden by the filmstrip. Mounting a
  // pane or replacing its session establishes a baseline, never a save.
  useLayoutEffect(() => {
    if (!epoch) return;
    const active = trackers.current;
    const open = new Set<Preview>();
    for (const { image, editor, sessionRevision } of Object.values(fields)) {
      if (!image) continue;
      open.add(image);
      const previous = active.get(image);
      if (previous && previous.sessionRevision === sessionRevision) {
        if (committedChange(previous.editor, editor)) previous.writer.schedule(editor);
        previous.editor = editor;
        continue;
      }
      previous?.writer.cancel();
      const writer = new DraftWriter(image,
        (draft, last, current) => writeDraft(epoch, draft, last, current),
        status => update(image, { status }));
      const tracker = { writer, editor, sessionRevision, deletions: 0 };
      active.set(image, tracker);
      update(image, { status: undefined });
      // A lookup started before a deletion can still contain the deleted row.
      void findDrafts(image).then(result => {
        if (active.get(image) === tracker && tracker.deletions === 0) update(image, { ...result, unavailable: false });
      }, () => {
        if (active.get(image) === tracker && tracker.deletions === 0) update(image, { unavailable: true });
      });
    }
    for (const [image, tracker] of active) {
      if (open.has(image)) continue;
      tracker.writer.cancel();
      active.delete(image);
      setViews(previous => {
        const next = new Map(previous);
        next.delete(image);
        return next;
      });
    }
  }, [fields, epoch]);

  async function remove(image: Preview, record: Draft) {
    const tracker = trackers.current.get(image);
    if (!epoch || !tracker) return;
    try {
      await deleteDraft(epoch, record);
    } catch {
      if (trackers.current.get(image) === tracker) update(image, { unavailable: true });
      return;
    }
    if (trackers.current.get(image) !== tracker) return;
    const deletion = ++tracker.deletions;
    // Damage can come from rows that never produced an offer.
    const damaged = await findDrafts(image).then(result => result.damaged, () => undefined);
    if (trackers.current.get(image) !== tracker) return;
    const currentDamage = deletion === tracker.deletions ? damaged : undefined;
    setViews(previous => {
      const view = previous.get(image);
      if (!view) return previous;
      const offers = view.offers.filter(item => item.record.id !== record.id);
      return new Map(previous).set(image, { ...view, offers, damaged: currentDamage ?? view.damaged });
    });
  }

  function defer(image: Preview) {
    update(image, { later: true });
  }

  return { epoch, persisted, paused, busy, notice, message, configure, views, remove, defer };
}
