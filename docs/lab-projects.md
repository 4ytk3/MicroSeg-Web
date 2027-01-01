# 研究室版の非公開プロジェクト

`api.lab.projects` は PostgreSQL 用の同期サービスです。HTTP、待ち受け、ローカル版との連携は含みません。

## オフラインで一度だけ初期設定する

[認証の初期設定](../api/README.md#オフラインでの初期設定)を済ませ、認証と同じ明示的な DSN と名前空間を使います。既定の名前空間は `microseg_lab` です。

```python
from api.lab import projects

projects.install_schema(dsn, namespace=namespace)  # オフラインの初回のみ
```

`public` に名前空間を接頭辞とする `projects`、`project_edits`、`project_shares` を一括作成します。再実行すると失敗し、既存の表は残ります。サービスの生成・利用時に表を作成することはありません。

## API・UI からの利用

サーバー側で `service = projects.ProjectService(dsn, namespace=namespace)` を生成します。各操作の第1引数は認証サービスが発行した不透明なセッション文字列です。利用者 ID や役割をクライアントから受け取りません。

| 呼び出し | 返り値 |
| --- | --- |
| `service.create(session, name, original, calibration, edits)` | `ProjectSummary`。作成者が所有者で初版は 1 |
| `service.list_projects(session)` | `list[ProjectSummary]`。所有分と本人への共有分のみ |
| `service.read(session, project_id)` | `Project`。原画像と最新版 |
| `service.update_edits(session, project_id, expected_revision, calibration, edits)` | 新しいリビジョン番号 `int` |
| `service.share(session, project_id, email)` | `None` |
| `service.revoke(session, project_id, email)` | `None` |

- `ProjectSummary` は `id`（小文字・ハイフン付き UUID 文字列）、`name`、`revision`、`is_owner` を持ちます。`Project` にはさらに `original`（bytes）、`sha256`（小文字の16進文字列）、`calibration`、`edits` があります。
- 名前は前後の空白を除いて1〜120文字です。制御文字、スラッシュ、バックスラッシュを拒否します。ファイル名やパスを渡さず、原画像1枚をバイト列で渡します。上限は32 MiB、1,600万画素です。`api.preview.render_preview` が読み込める PNG、JPEG、TIFF に限ります。原画像をそのまま保存し、読み出し時に SHA-256 を照合します。
- 校正値は正の有限数（nm/px）、未校正は `None` です。`edits` は正の整数 `version` を含む JSON オブジェクトです。例は `{"version": 1, "polygons": []}` です。空白を省いた UTF-8 で24 MiB、ルートを深さ0として最大32、キーとコンテナを含め10万要素までです。非有限数、NUL、文字列以外のキーを拒否します。形状やマスクの意味と原画像との整合性は呼び出し側で検証します。パスや認証情報を編集内容に含めないでください。
- `version` は編集形式の版です。`expected_revision` には読み出した `revision` を渡します。保存は校正と編集内容を丸ごと新しい版に記録し、同じ版への競合では1件だけ成功します。以前の版は DB に残ります。所有者が `RevisionConflict` を受けたら再読込して差分を確認します。

## アクセス制御

毎回、操作と同じトランザクションで認証の `_principal` がセッションと利用者を照合してロックします。管理者にも暗黙の権限はありません。保存・共有・解除は所有者だけが行え、同じプロジェクトの行ロックで直列化します。共有相手は原画像を含む最新版を閲覧できます。読み出しと一覧は該当する共有行をコミットまでロックします。解除後のアクセスは拒否します。既に取得されたコピーの回収はできません。

メールは認証と同じ規則で正規化し、登録済みの利用者にだけ付与します。未登録、本人宛て、重複、解除済みでも結果は同じです。予約共有・利用者検索・宛先一覧はありません。UI では登録の有無を推測する表示を避けてください。

無効なセッションは `identity.IdentityError`、競合は `projects.RevisionConflict`（`ProjectError` の派生型）、不正入力・対象なし・権限なし・DB エラーは共通の `projects.ProjectError` です。後続の API ではリクエストの読み込み量を制限し、セッション、DSN、画像、編集内容、例外の詳細をログやエラー応答に含めないでください。

## 合成データで検証する

依存関係を準備済みの隔離環境で、リポジトリのルートから使い捨て PostgreSQL に接続します。各テストが固有の名前空間に作った表だけを削除します。

```sh
PYTHONPATH=/deps MICROSEG_TEST_DSN='host=/pg dbname=synthetic user=lab' python -B -m unittest discover -s api/tests -p test_lab_projects.py -v
```
