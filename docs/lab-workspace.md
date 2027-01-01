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

- 応答は表の値を直接返します。プロジェクト概要は `id, name, revision, is_owner`、ジョブ概要は `id, status, progress, created_at, updated_at` です。ID は小文字のハイフン付き UUID、日時は ISO 8601 文字列です。
- `original` は PNG・JPEG・TIFF の原画像を標準 Base64 で符号化します。必要なパディングを付け、改行やデータ URL の接頭辞を付けません。原画像は 32 MiB・1,600 万画素まで、ジョブは 16 MiB までです。`sha256` は原画像のダイジェストを小文字の16進数で表します。
- 所有者だけが保存、共有、解除、ジョブ投入を行えます。共有は閲覧専用で、ジョブへのアクセスは付与しません。`calibration` は正の有限数（nm/px）または `null`、`edits` は正の整数の `version` を含む編集文書全体です。保存と投入には読み込んだ版を指定し、409 なら再読込して差分を確認します。
- 投入時に読み出した版と所有権を照合し、保存済みの原画像だけをキューに渡します。読出しと投入は別トランザクションで、保存で変わるのは校正と編集内容です。`key` は ASCII 英数字、`_`、`-` の 1〜128 文字です。再送には同じキーを使います。`prompt` は例 `{"model":"sam","points":[[2,1,1]],"box":null}` のように原画像内の整数座標の前景点 1 個を指定します。

### 結果の取り違え防止

ブラウザー側で投入時のアカウント、プロジェクト ID、版、原画像の SHA-256、画面の読み込み世代をジョブ ID に対応付けます。非同期の応答を反映する直前にも全項目が現在の表示と一致することを確認し、切り替え前の応答は破棄してください。履歴の概要だけでは画像を特定できません。対応を確認できない結果は JSON のダウンロードに限り、表示中の画像には適用しません。

## 制限とエラー

本文の受信中も上限を適用します。基本は 16 KiB、`create` はこれに 32 MiB の標準 Base64 表現の長さを、`save` は 24 MiB を加えた値です。編集文書にはプロジェクト側の制限も適用します。ワークスペースで同時に本文を保持する要求は最大 2 件、同期処理の実行枠は認証と合計で最大 2 件です。

全応答に `Cache-Control: no-store` を付けます。エラー本文は `{"detail":"Request denied"}` です。入力形式は 400、セッション無効・本人不一致は 401、アクセスやサービスの拒否は 403、版の競合は 409、受信上限超過は 413、メディア型の不一致は 415、HTTP 処理枠の不足やジョブキューの満杯は 429、予期しない障害は 503 です。Cookie、認証情報、画像、編集内容、結果、例外の詳細をログに残さないでください。

全利用者の待機・実行・取消処理中のジョブが合計 32 件に達すると、新規投入は `QueueFull`（429）になります。満杯でも同じ利用者が同じキー・画像・プロンプトで再送すると既存のジョブを返します。同じキーで入力を変えた場合など、他の `JobError` は 403 のままです。待機中のジョブを取り消すと 1 枠空きます。実行中のジョブは取消処理が終わるまで枠を使います。

## 合成データによる検証

隔離した使い捨て PostgreSQL と準備済みの依存関係を使い、リポジトリのルートで実行します。各テストは専用の表を作成・削除します。ASGI を直接呼び出し、2 人の権限、共有解除、保存競合、固定候補を返すワーカー、結果の非公開性、入力と同時実行の制限を確認します。

```sh
PYTHONPATH=/deps MICROSEG_TEST_DSN='host=/pg dbname=synthetic user=lab' python -B -m unittest discover -s api/tests -p test_lab_workspace.py -v
```
