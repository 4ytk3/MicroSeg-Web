import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { committedChange, DraftWriter, type Draft, type DraftStatus, type Offer } from './drafts';
import { changeConsent, deleteDraft, findDrafts, readConsent, writeDraft } from './draftStore';
import type { EditorState } from './polygon';
import type { Preview } from './preview';

type Field = { image?: Preview; editor: EditorState; sessionRevision: number };
type Tracker = { writer: DraftWriter; editor: EditorState; sessionRevision: number };
export type DraftView = {
  offers: Offer[];
  later?: boolean;
  damaged?: boolean;
  unavailable?: boolean;
  status?: DraftStatus;
};

export function useDrafts(fields: Record<number, Field>) {
  const [epoch, setEpoch] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState<'unavailable' | 'settingsFailed' | 'cleared'>();
  const [views, setViews] = useState(new Map<Preview, DraftView>());
  const trackers = useRef(new Map<Preview, Tracker>());
  const channel = useRef<BroadcastChannel | null>(null);
  const sequence = useRef(0);

  useEffect(() => {
    async function sync() {
      const request = ++sequence.current;
      try {
        const enabled = await readConsent();
        if (request === sequence.current) {
          setEpoch(enabled);
          setMessage(undefined);
        }
      } catch {
        if (request === sequence.current) {
          setEpoch(null);
          setMessage('unavailable');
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
    const request = ++sequence.current;
    setBusy(true);
    setMessage(undefined);
    if (!enabled || clear) setEpoch(null);
    try {
      const next = await changeConsent(enabled, clear);
      if (request === sequence.current) {
        setEpoch(next);
        if (clear) setMessage('cleared');
      }
      channel.current?.postMessage('settings');
    } catch {
      if (request === sequence.current) setMessage('settingsFailed');
    } finally {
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
      const tracker = { writer, editor, sessionRevision };
      active.set(image, tracker);
      update(image, { status: undefined });
      void findDrafts(image).then(result => {
        if (active.get(image) === tracker) update(image, { ...result, unavailable: false });
      }, () => {
        if (active.get(image) === tracker) update(image, { unavailable: true });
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
    if (!epoch) return;
    const tracker = trackers.current.get(image);
    try {
      await deleteDraft(epoch, record);
      if (trackers.current.get(image) !== tracker) return;
      setViews(previous => {
        const view = previous.get(image);
        if (!view) return previous;
        const offers = view.offers.filter(item => item.record.id !== record.id);
        return new Map(previous).set(image, { ...view, offers });
      });
    } catch {
      if (trackers.current.get(image) === tracker) update(image, { unavailable: true });
    }
  }

  function defer(image: Preview) {
    update(image, { later: true });
  }

  return { epoch, busy, message, configure, views, remove, defer };
}
