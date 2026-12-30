import { useLayoutEffect, useRef, useState } from 'react';
import type { Copy } from './copy';
import { importImageJRoi } from './imagej';
import type { EditorState } from './polygon';
import { SessionError } from './session';

type Props = {
  t: Copy;
  editor: EditorState;
  width: number;
  height: number;
  disabled: boolean;
  current: () => boolean;
  change: (update: (editor: EditorState) => EditorState) => void;
};

export function ImageJImport({ t, editor, width, height, disabled, current, change }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<{ editor: EditorState; reading: boolean } | null>(null);
  const [notice, setNotice] = useState<{ editor: EditorState; key: 'roiInvalid' | 'geometrySessionLimit' | 'roiAdded' }>();
  if (notice && notice.editor !== editor) setNotice(undefined);

  // Invalidate both an open picker and an in-flight read on edit or pane change.
  useLayoutEffect(() => () => {
    request.current = null;
  }, [editor, disabled]);

  async function load(file?: File) {
    const pending = request.current;
    if (!file || !pending || pending.reading || pending.editor !== editor || !current()) return;
    pending.reading = true;
    try {
      const next = await importImageJRoi(file, { width, height }, editor);
      if (request.current !== pending || !current()) return;
      change(old => old === editor ? next : old);
      setNotice({ editor: next, key: 'roiAdded' });
    } catch (error) {
      if (request.current === pending && current()) {
        setNotice({ editor, key: error instanceof SessionError ? 'geometrySessionLimit' : 'roiInvalid' });
      }
    } finally {
      if (request.current === pending) request.current = null;
    }
  }

  return <>
    <input type="file" accept=".roi" hidden ref={input} onChange={event => {
      const file = event.currentTarget.files?.[0];
      event.currentTarget.value = '';
      void load(file);
    }} />
    <button type="button" title={t.importRoiHint} aria-description={t.importRoiHint}
      disabled={disabled || editor.nextId >= Number.MAX_SAFE_INTEGER}
      onClick={() => {
        if (!current()) return;
        setNotice(undefined);
        request.current = { editor, reading: false };
        input.current?.click();
      }}>{t.importRoi}</button>
    {notice?.editor === editor && (notice.key === 'roiAdded'
      ? <span role="status">{t.roiAdded}</span>
      : <span role="alert" className="error">{t[notice.key]}</span>)}
  </>;
}
