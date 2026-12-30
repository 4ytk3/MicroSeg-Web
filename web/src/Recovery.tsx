import { useRef } from 'react';
import type { Draft, Offer } from './drafts';
import type { DraftView, useDrafts } from './useDrafts';

const labels = {
  ja: {
    enable: '復旧用の下書きを保存',
    privacy: '個人利用向け。編集内容は同じブラウザー・プロファイル・オリジンの IndexedDB に残ります。共有端末ではご注意ください。ポート変更やサイトデータの消去で復旧できない場合があります。',
    limits: '元画像・名前・パス・トークンは保存せず、外部送信もしません。未確定の操作や書き込み完了後の変更は復旧できません。JSON も手動で保存してください。',
    clear: '下書きをすべて削除', confirmClear: 'このオリジンの全画像の下書きを削除しますか？',
    cleared: '下書きを削除しました。', unavailable: '下書きの保存領域を利用できません。手動で JSON を保存してください。',
    disableFailed: '下書きの保存をオフにできませんでした。このタブでは一時停止中です。別のタブや再読み込み後は保存される場合があります。',
    retryDisable: 'もう一度オフにする',
    settingsFailed: '下書きの設定変更または削除に失敗しました。設定を開き直して確認し、手動で JSON を保存してください。',
    damaged: '読み込めない下書きがあります。破損した版はそのまま残しています。',
    quota: '空き容量が不足しています。下書きを保存できません。手動で JSON を保存してください。',
    failed: '下書きを保存できませんでした。手動で JSON を保存してください。',
    conflict: '別の画面で下書きが変更または削除されました。今回の編集は JSON で保存してください。',
    backup: '予備の版', pending: '保存中…', saved: '下書き保存済み', recover: '下書きを復元', drafts: '下書き',
    restore: '復元', later: '保留', remove: '下書きを削除', confirmRemove: 'この下書きを予備の版も含めて削除しますか？',
  },
  en: {
    enable: 'Save recovery drafts',
    privacy: 'For personal use. Edits remain in IndexedDB in this browser profile and origin, including on shared devices. Changing ports or clearing site data may prevent recovery.',
    limits: 'Drafts omit the image, filename, path and token. Nothing is sent out. Unfinished work and changes since the last completed write may be lost. Save JSON manually too.',
    clear: 'Delete all drafts', confirmClear: 'Delete drafts for all images on this origin?',
    cleared: 'Drafts deleted.', unavailable: 'Draft storage unavailable. Save JSON manually.',
    disableFailed: 'Could not turn off drafts. Saving is paused in this tab. Other tabs or a reload may still save drafts.',
    retryDisable: 'Retry turning off',
    settingsFailed: 'Could not update draft settings or delete drafts. Check settings after reopening. Save JSON manually.',
    damaged: 'Some drafts are damaged and have been left untouched.',
    quota: 'Storage full. Draft not saved. Save JSON manually.',
    failed: 'Draft could not be saved. Save JSON manually.',
    conflict: 'Draft changed or deleted elsewhere. Save the current edits as JSON.',
    backup: 'Previous copy', pending: 'Saving…', saved: 'Draft saved', recover: 'Recover draft', drafts: 'Drafts',
    restore: 'Restore', later: 'Later', remove: 'Delete draft', confirmRemove: 'Delete this draft and its backup?',
  },
};

type Lang = keyof typeof labels;

export function RecoverySettings({ lang, recovery }: { lang: Lang; recovery: ReturnType<typeof useDrafts> }) {
  const t = labels[lang];
  const { persisted, paused, busy, configure, notice } = recovery;
  return <section className="recovery-settings">
    <label>
      <input type="checkbox" checked={!!persisted} disabled={busy || (paused && !persisted)}
        ref={node => { if (node) node.indeterminate = persisted === undefined; }}
        aria-describedby={paused ? 'draft-warning draft-privacy' : 'draft-privacy'}
        onChange={event => void configure(event.currentTarget.checked)} />
      {t.enable}
    </label>
    {paused && <>
      <span id="draft-warning" className="error" role="alert">{t.disableFailed}</span>
      <button disabled={busy} aria-describedby="draft-warning" onClick={() => void configure(false)}>{t.retryDisable}</button>
    </>}
    <div id="draft-privacy"><p>{t.privacy}</p><p>{t.limits}</p></div>
    <button disabled={busy} onClick={() => {
      if (window.confirm(t.confirmClear)) void configure(!!persisted, true);
    }}>{t.clear}</button>
    {notice === 'cleared' && <span role="status">{t.cleared}</span>}
    {notice && notice !== 'cleared' && <span className="error" role="alert">{t[notice]}</span>}
  </section>;
}

export function recoveryError(lang: Lang, view?: DraftView, message?: ReturnType<typeof useDrafts>['message']) {
  const t = labels[lang];
  if (message && message !== 'cleared') return t[message];
  if (!view) return;
  if (view.status === 'quota' || view.status === 'failed' || view.status === 'conflict') return t[view.status];
  if (view.unavailable) return t.unavailable;
  if (view.damaged) return t.damaged;
}

export function DraftMenu({ id, lang, view, busy, restore, remove, defer }: {
  id: string; lang: Lang; view: DraftView; busy: boolean;
  defer: () => void; restore: (draft: Offer) => void; remove: (draft: Draft) => void;
}) {
  const t = labels[lang];
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const name = view.later ? t.drafts : t.recover;
  const newest = view.offers[0]?.version;
  const date = newest && new Date(newest.savedAt);
  const status = view.status === 'pending' || view.status === 'saved' ? t[view.status] : '';
  function close() {
    menu.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  }
  return <>
    <span className="draft-state" role="status" data-draft-status={view.status}>
      {newest && status ? <>
        <span aria-hidden="true">{view.status === 'saved' ? '✓' : '…'}</span>
        <span className="sr-only">{status}</span>
      </> : status}
    </span>
    {date && <>
      <button ref={trigger} className="draft-trigger" popoverTarget={id} aria-label={name}
        aria-description={date.toLocaleString(lang)} title={date.toLocaleString(lang)}>
        {name}<time dateTime={date.toISOString()}>{date.toLocaleDateString(lang)}</time>
      </button>
      <div ref={menu} id={id} className="control-popover recovery-menu" popover="auto" role="group" aria-label={t.drafts}>
        {view.offers.map((offer, index) => {
          const { record, version } = offer;
          const date = new Date(version.savedAt);
          const number = view.offers.length > 1 ? `${index + 1} · ` : '';
          const stamp = number + date.toLocaleString(lang) + (version === record.previous ? ` · ${t.backup}` : '');
          return <div className="recovery-version" key={record.id} role="group" aria-label={stamp}>
            <time dateTime={date.toISOString()}>{stamp}</time>
            <button disabled={busy} onClick={() => { close(); restore(offer); }}>{t.restore}</button>
            <button disabled={busy} onClick={() => {
              if (!window.confirm(`${stamp}\n\n${t.confirmRemove}`)) return;
              if (view.offers.length === 1) {
                close();
                trigger.current?.closest('.pane-files')?.querySelector('button')?.focus({ preventScroll: true });
              } else menu.current?.querySelector<HTMLButtonElement>('.later')?.focus({ preventScroll: true });
              remove(record);
            }}>{t.remove}</button>
          </div>;
        })}
        <button className="later" onClick={() => { defer(); close(); }}>{t.later}</button>
      </div>
    </>}
  </>;
}
