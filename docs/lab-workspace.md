# 研究室版ワークスペースの HTTP API

[認証](../api/README.md#ブラウザー向け認証-http-api)、[プロジェクト](lab-projects.md)、[ジョブ](lab-jobs.md)を同じ PostgreSQL の DSN と名前空間で初期設定してから、サービスを明示的に渡します。

```python
from api.lab.http import create_app
from api.lab.identity import IdentityService
from api.lab.jobs import JobService
from api.lab.projects import ProjectService

app = create_app(
    origin, IdentityService(dsn, namespace=namespace),
    projects=ProjectService(dsn, namespace=namespace),
    jobs=JobService(dsn, namespace=namespace),
)
```

両方のサービスを渡した場合だけ以下の経路を登録します。省略時や片方だけの場合は認証専用です。ASGI アプリの生成でテーブル作成、待ち受け、ワーカー起動、ファイル配信は行いません。ローカル API への切り替えもありません。

## ブラウザーからの呼び出し

同一オリジンで `POST /api/lab/<action>` に UTF-8 の JSON オブジェクトを送ります。`Content-Type` は `application/json`、認証は `__Host-microseg` Cookie のみです。HTTPS、Host、Origin は認証 API と同じ条件で照合します。`Sec-Fetch-Site` があれば `same-origin` だけを許可します。クエリ、Authorization、Content-Encoding、曖昧なヘッダーや Cookie、重複キー、非有限数、余分な引数は拒否します。

**全操作で** `account` に `GET /api/auth/me` で確認した本人のメールを指定します。サーバーは現在のセッションのメールと完全一致するかだけを確認し、各サービスはセッションから権限を判定します。別タブでログイン先が変わるなどして 401 を受けたら、画面の非公開情報と保留中の操作を破棄して本人を再確認します。新しい利用者として自動再送しないでください。

| action | account 以外の必須キー | 成功時の本文（指定がなければ 200） |
| --- | --- | --- |
| `projects` | なし | 所有・共有プロジェクトの概要の配列 |
| `create` | `name`, `original` | 概要。初版 1、校正なし、編集内容は `{"version":2}` |
| `read` | `id` | 概要に `original`, `sha256`, `calibration`, `edits` を追加 |
| `save` | `id`, `revision`, `calibration`, `edits` | 例 `{"revision":2}` |
| `share`, `revoke` | `id`, `email` | 204、本文なし |
| `submit` | `id`, `revision`, `key`, `prompt` | ジョブ概要 |
| `history` | なし | 本人のジョブ概要を新しい順に最大 100 件 |
| `cancel` | ジョブの `id` | ジョブ概要 |
| `result` | ジョブの `id` | 本人の成功済みジョブの結果 JSON |
| `proposal` | ジョブの `id`, `project`, `revision`, `check` | `id, project, revision, sha256, result`。採用前の再照合（`check: true`）では `result` は `null` |

- 応答は表の値を直接返します。プロジェクト概要は `id, name, revision, is_owner`、ジョブ概要は `id, status, progress, created_at, updated_at` です。ID は小文字のハイフン付き UUID、日時は ISO 8601 文字列です。
- `original` は PNG・JPEG・TIFF の原画像を標準 Base64 で符号化します。必要なパディングを付け、改行やデータ URL の接頭辞を付けません。原画像は 32 MiB・1,600 万画素まで、ジョブは 16 MiB までです。`sha256` は原画像のダイジェストを小文字の16進数で表します。
- 所有者だけが保存、共有、解除、ジョブ投入を行えます。共有は閲覧専用で、ジョブへのアクセスは付与しません。`calibration` は正の有限数（nm/px）または `null`、`edits` は正の整数の `version` を含む編集文書全体です。保存と投入には読み込んだ版を指定し、409 なら再読込して差分を確認します。
- 投入時に読み出した版と所有権を照合し、保存済みの原画像だけをキューに渡します。投入トランザクションでも所有者・原画像のハッシュ・版を照合してプロジェクト行を共有ロックします。`key` は ASCII 英数字、`_`、`-` の 1〜128 文字です。再送には同じキーを使います。`prompt` は例 `{"model":"sam","points":[[2,1,1]],"box":null}` のように原画像内の整数座標の前景点 1 個を指定します。

### 結果の取り違え防止

サーバーは投入時に既存のジョブの `prompt` JSONB に `source`（`project` と `revision`）を加え、再送時も両方を照合します。ブラウザーのプロンプトには追加できません。履歴にこの情報がある場合だけ同じプロジェクト・版の候補を要求できます。旧ジョブは JSON ダウンロード専用です。DB の更新作業はありません。

`proposal` は表示時（`check: false`）と採用直前に、本人の成功ジョブと本人所有のプロジェクトを照合します。原画像の SHA-256 と保存版の一致が必要です。表示中の編集・画像切替・認証変更で古い応答は破棄します。候補の選択中は計測に含めず、明示採用で編集履歴にマスクを 1 件追加します。保存には通常の版競合チェックが適用されます。

## 合成画像でのブラウザー確認

隔離した PostgreSQL と HTTPS の Lab で、所有者として以下を確認します。固定候補の再現には空のキューで下の Python 例を使えます。実機の確認には[ローカル SAM ワーカー](lab-jobs.md#lab-のローカル-sam-ワーカー)を使い、画素の期待値を取得した JSON に合わせます。

1. 合成 7×4 PNG を `#lab-file` で選び、`#lab-name`、`#lab-create` で作成します。`#lab-calibration` に 2 を入力し、`#lab-save`、`#lab-infer` の順に押します。
2. ワーカー実行後にページを再読込し、同じ `[data-project]` を開きます。`[data-job][data-status="succeeded"] [data-preview]` で候補を表示します。`#lab-proposal [data-candidate="0"]` にフォーカスが移り、計測は空、`#lab-csv` は無効のままです。
3. `#lab-apply` で 1 件だけ採用します。英語表示で `.polygon-tools [aria-label="Undo"]` と `.polygon-tools [aria-label="Redo"]` を確認し、`#lab-save`、`#lab-reload` 後に `#lab-csv`（10 px²、40 nm²）と `#lab-png`（7×4、下記の全画素）を照合します。
4. 別のジョブの候補表示後に同じ所有者の別ウィンドウで保存し、古い候補が閉じるか採用が拒否されること、共有先には採用操作がないことを確認します。

```python
import os
from contextlib import nullcontext
from api.lab.jobs import DEFAULT_NAMESPACE, JobWorker
from api.lab.sam_worker import run_one
from api.tests.test_lab_sam_worker import MASK

class Fixed:
    def predict(self, request):
        return [MASK]  # 0111001 / 0101000 / 0111000 / 0000010

worker = JobWorker(os.environ["MICROSEG_TEST_DSN"],
                   namespace=os.environ.get("MICROSEG_LAB_NAMESPACE", DEFAULT_NAMESPACE))
assert run_one(worker, lambda: nullcontext(Fixed()))
```

## 制限とエラー

本文の受信中も上限を適用します。基本は 16 KiB、`create` はこれに 32 MiB の標準 Base64 表現の長さを、`save` は 24 MiB を加えた値です。編集文書にはプロジェクト側の制限も適用します。ワークスペースで同時に本文を保持する要求は最大 2 件、同期処理の実行枠は認証と合計で最大 2 件です。

全応答に `Cache-Control: no-store` を付けます。エラー本文は `{"detail":"Request denied"}` です。入力形式は 400、セッション無効・本人不一致は 401、アクセスやサービスの拒否は 403、版の競合は 409、受信上限超過は 413、メディア型の不一致は 415、HTTP 処理枠の不足やジョブキューの満杯は 429、予期しない障害は 503 です。Cookie、認証情報、画像、編集内容、結果、例外の詳細をログに残さないでください。

全利用者の待機・実行・取消処理中のジョブが合計 32 件に達すると、新規投入は `QueueFull`（429）になります。満杯でも同じ利用者が同じキー・プロジェクト・版・画像・プロンプトで再送すると既存のジョブを返します。同じキーで入力を変えた場合など、他の `JobError` は 403 のままです。待機中のジョブを取り消すと 1 枠空きます。実行中のジョブは取消処理が終わるまで枠を使います。

## 合成データによる検証

隔離した使い捨て PostgreSQL と準備済みの依存関係を使い、リポジトリのルートで実行します。各テストは専用の表を作成・削除します。ASGI を直接呼び出し、2 人の権限、共有解除、保存競合、固定候補を返すワーカー、結果の非公開性、入力と同時実行の制限を確認します。

```sh
PYTHONPATH=/deps MICROSEG_TEST_DSN='host=/pg dbname=synthetic user=lab' python -B -m unittest discover -s api/tests -p test_lab_workspace.py -v
```
