import { LabError } from './labApi.ts';
import { SessionError } from '../session.ts';

const ja = {
  projects: 'プロジェクト', refresh: '一覧を更新', refreshing: '一覧を更新中…', name: 'プロジェクト名', image: '画像（PNG・JPEG）',
  create: '画像から作成', empty: 'プロジェクトはまだありません。', loading: '読み込み中…',
  creating: '作成中…', saving: '保存中…', updating: '更新中…', saved: '保存しました。',
  save: '保存', reload: '再読み込み', unsaved: '未保存', revision: '第#版',
  shared: '共有されています（閲覧のみ）', sharing: '閲覧権限の管理', recipient: '共有相手のメールアドレス',
  share: '閲覧のみで共有', revoke: '共有を解除', sharedNotice: '共有の手続きを受け付けました。',
  revokedNotice: '共有解除の手続きを受け付けました。', revoked: 'このプロジェクトは閲覧できなくなりました。',
  failed: '処理できませんでした。もう一度お試しください。', invalid: '画像または編集内容を確認してください。',
  inferenceLarge: '推論に使える画像は16 MiBまでです。',
  large: '画像は32 MiB、1,600万画素までです。', unsupported: 'PNG または JPEG 画像を選んでください。',
  conflict: '新しい版があります。必要なデータを書き出してから再読み込みしてください。',
  denied: 'この操作は許可されていません。', overloaded: '混み合っています。少し待ってからお試しください。',
  download: '結果をダウンロード（JSON）', csv: '計測値をCSVで保存', png: 'マスクをPNGで保存',
  preview: '候補を確認', applying: '保存版を確認中…', saveFirst: '推論・候補の確認には編集を保存してください。',
  invalidProposal: '候補の形式または元画像が一致しません。', emptyMask: '空のマスクです。',
  inference: '画像の中心点で推論', submitting: '推論を依頼中…', history: '推論履歴', refreshJobs: '履歴を更新',
  noJobs: '推論履歴はありません。', cancel: '推論を取り消す', downloading: 'ダウンロード中…',
  queued: '待機中', running: '実行中', cancelling: '取消処理中', cancelled: '取消済み',
  succeeded: '完了', failedJob: '失敗', unknown: '状態不明', retry: '再試行',
  invalidName: '名前は120文字以内で、スラッシュや制御文字を含めずに入力してください。',
};

const en: typeof ja = {
  projects: 'Projects', refresh: 'Refresh projects', refreshing: 'Refreshing projects…', name: 'Project name', image: 'Image (PNG or JPEG)',
  create: 'Create from image', empty: 'No projects yet.', loading: 'Loading…',
  creating: 'Creating…', saving: 'Saving…', updating: 'Updating…', saved: 'Changes saved.',
  save: 'Save', reload: 'Reload', unsaved: 'Unsaved', revision: 'Revision #',
  shared: 'Shared with you (read only)', sharing: 'Manage read access', recipient: 'Recipient email address',
  share: 'Share read-only', revoke: 'Revoke access', sharedNotice: 'Sharing request received.',
  revokedNotice: 'Revocation request received.', revoked: 'This project is no longer available to you.',
  failed: 'Could not complete the request. Please try again.', invalid: 'Check the image and edits.',
  inferenceLarge: 'Images for inference must be at most 16 MiB.',
  large: 'Images must be at most 32 MiB and 16 million pixels.', unsupported: 'Choose a PNG or JPEG image.',
  conflict: 'A newer revision exists. Export any changes you need before reloading.',
  denied: 'You do not have permission for this action.', overloaded: 'The service is busy. Please try again later.',
  download: 'Download result (JSON)', csv: 'Download measurements (CSV)', png: 'Download mask (PNG)',
  preview: 'Preview masks', applying: 'Checking saved revision…', saveFirst: 'Save changes before running inference or previewing masks.',
  invalidProposal: 'Invalid mask result or source mismatch.', emptyMask: 'This mask is empty.',
  inference: 'Run inference at image center', submitting: 'Submitting job…', history: 'Inference history', refreshJobs: 'Refresh history',
  noJobs: 'No inference jobs yet.', cancel: 'Cancel job', downloading: 'Downloading…',
  queued: 'Queued', running: 'Running', cancelling: 'Cancelling', cancelled: 'Cancelled',
  succeeded: 'Completed', failedJob: 'Failed', unknown: 'Unknown', retry: 'Retry',
  invalidName: 'Enter up to 120 characters without slashes or control characters.',
};

export const workspaceMessages = { ja, en };
export type Message = keyof typeof ja;

export function errorMessage(error: unknown): Message {
  if (error instanceof SessionError) return 'invalid';
  if (error instanceof LabError) {
    switch (error.status) {
      case 403: return 'denied';
      case 409: return 'conflict';
      case 413: return 'large';
      case 415: return 'unsupported';
      case 422: return 'invalid';
      case 429: return 'overloaded';
    }
  }
  return 'failed';
}
