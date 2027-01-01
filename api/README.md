# 画像プレビュー API

## 起動モード

引数なしの `python -B -m api` と `python -B -m api --mode local` は同じ動作です。ローカルモードでは `127.0.0.1` の空きポートだけで待ち受けます。`--sam`、`--sam-lora`、`--sam21`、`--device` の使い方は下記のとおりです。

**現在、サーバーモードは起動できません。** `--mode server` には固定の `--server-origin` が一つ必要です。設定が正しくてもサーバーモードに認証と非公開ストレージが未接続のため、終了コード 2 で停止します。モデルの読み込み、ソケットの作成、トークンの発行は行いません。設定の不足や誤りでローカルモードに切り替わることもありません。

次の例はどちらもオリジンの検証を通過した後、起動を拒否します。

```sh
python -B -m api --mode server --server-origin https://lab.example.org
python -B -m api --mode server --server-origin https://lab.example.org:8443
```

`--server-origin` だけの指定、`--mode local` との併用、`--mode` や `--server-origin` の重複、オプション名の省略形はエラーです。オリジンは次の表記だけを受け付けます。入力の補正や DNS の問い合わせは行いません。

- 小文字の `https://` に続けて、ドットで区切った 2 ラベル以上、全体で 253 文字以内の DNS 名を指定します。各ラベルは 1〜63 文字の ASCII 小文字英数字とハイフンで構成し、先頭と末尾にハイフンは使えません。最終ラベルは英小文字 2〜63 文字に限ります。
- IP アドレス、`localhost` とそのサブドメイン、国際化ドメイン名（`xn--` で始まるラベルも含む）、ワイルドカード、末尾のドットは使えません。
- 既定ポート 443 は省略します。ほかのポートは 1〜65535 の範囲で、先頭にゼロを付けず ASCII の十進数字で指定します。
- ユーザー情報、パス（末尾の `/` も含む）、クエリ、フラグメント、空白、制御文字、パーセントエンコードは使えません。

リポジトリのルートで、起動モードとオリジンのテストだけを Python 3.12 の標準ライブラリで実行できます。ローカル起動のテストではソケットと外部依存をモックに置き換えます。

```sh
python3.12 -B -S -m unittest discover -s api/tests -p test_cli.py -v
```

## 研究室版の認証を単独で検証する

`api.lab` は PostgreSQL を使う認証ライブラリと、同一オリジン向けの FastAPI アプリを提供します。起動処理からは呼び出されず、HTTP の待ち受け、TLS 終端、メール送信、UI の提供は行いません。

Python 3.12 と `lab` 追加依存（argon2-cffi、psycopg 3）を用意し、合成データ専用の使い捨て PostgreSQL を使います。リポジトリのルートで、テスト用 Unix ソケットを指定して実行します。

```sh
export MICROSEG_TEST_DSN='host=/pg dbname=synthetic user=lab'
python -B -m unittest discover -s api/tests -p test_lab_identity.py -v
python -B -m unittest discover -s api/tests -p test_lab_http.py -v
```

テストは接続先の指定や追加依存がなければスキップします。各テストは `public` に固有の接頭辞でテーブルを作成し、自分で作成したテーブルだけを削除します。スキーマ作成権限は不要です。

### オフラインでの初期設定

手動検証では同じ環境の `python -B` で次を実行します。パスワードは合成データ専用のものを端末から入力してください。パスワードやトークンをコマンド引数、履歴、ログに残さないでください。

```python
import os
from getpass import getpass
from api.lab.offline import install_schema, bootstrap_admin

dsn = os.environ["MICROSEG_TEST_DSN"]
install_schema(dsn)
bootstrap_admin(dsn, "admin@example.test", getpass("初期管理者のパスワード: "))
```

`install_schema` は `public` に `microseg_lab_` で始まるテーブルを一括作成します。既存テーブルの上書きや自動更新は行いません。初期管理者の作成に成功できるのは一度だけです。手動で作成したテーブルは使い捨て DB の破棄まで残ります。

### 招待と認証

同じ Python セッションで管理者と招待された利用者の操作を順に試せます。公開登録はありません。

```python
from api.lab.identity import IdentityService

identity = IdentityService(dsn)
admin = identity.login("admin@example.test", getpass("管理者のパスワード: "))
invite = identity.invite(admin, "member@example.test")
identity.logout(admin)

identity.accept_invitation(invite, "member@example.test", getpass("利用者の新しいパスワード: "))
session = identity.login("member@example.test", getpass("利用者のパスワード: "))
principal = identity.current_principal(session)
assert principal.role == "user"
identity.logout(session)
```

- メールアドレスは ASCII の単一アドレスに限り、前後の半角スペースを除いて全体を小文字化します。管理者の招待は指定先だけが24時間以内に一度使えます。同じ宛先への再発行で旧トークンは無効になります。
- 新しいパスワードは12〜1,024文字で、空白だけの値は拒否します。保存するのは Argon2id のハッシュです。招待とセッションのトークンには各32バイトの乱数を使い、DB には SHA-256 ダイジェストだけを保存します。
- セッションは発行から8時間で失効します。権限は操作時に DB から読みます。ログアウトすると対象のセッションだけが直ちに無効になります。
- ログインは最初の失敗から15分間に5回失敗すると、その期間が終わるまで同じアカウントへの試行を拒否します。成功時は回数をリセットします。未登録アドレスのカウンターは登録済みのものと分離し、最大1,024枠で共有します。認証・認可の拒否は共通の `IdentityError` で通知します。

### ブラウザー向け認証 HTTP API

`api.lab.http.create_app(origin, identity)` に、上記の `--server-origin` と同じ書式の HTTPS オリジンと、初期設定済みの DB を使う `IdentityService` を渡します。返り値は認証専用の ASGI アプリです。HTTP テストでは同一プロセス内で直接呼び出します。ローカル版の画像 API、ユーザーデータの配信、CORS、API ドキュメント、デバッグ表示、末尾スラッシュのリダイレクトはありません。

全操作で ASGI のスキームは `https`、`Host` は設定したホスト名とポートに完全一致する必要があります。たとえば `https://lab.example.org:8443` なら `Host` は `lab.example.org:8443` です。転送ヘッダーで補正しません。CSRF 対策として、ログインを含むすべての POST で設定値と完全一致する `Origin` が必須です。GET でも `Origin` があれば照合します。

| 操作 | 本文のキー | 成功時の応答 |
| --- | --- | --- |
| `POST /api/auth/login` | `email`, `password` | 204、セッション Cookie を発行 |
| `GET /api/auth/me` | 本文なし | 200、現在の本人の `email` と `role` |
| `POST /api/auth/invitations` | `email` | 管理者のみ 200、配布用の招待コードを `code` に返す |
| `POST /api/auth/invitations/accept` | `code`, `email`, `password` | 204、一般利用者を作成。ログインは別途必要 |
| `POST /api/auth/logout` | 空のオブジェクト `{}` | 204、送信したセッションだけを失効させて Cookie を削除 |

- POST の `Content-Type` は `application/json` に限ります。本文は UTF-8 の JSON オブジェクトで、表のキーだけを各1回、値はすべて文字列で指定します。受信中も16 KiB の上限を適用します。`Content-Length` を送る場合は実際のバイト数と一致させ、`Transfer-Encoding` と併用しないでください。
- クエリ、`Authorization`、`Content-Encoding`、重複した `Host`・`Origin`・`Cookie`・本文形式や長さのヘッダー、同名の Cookie は拒否します。パスワードと招待コードはリクエスト本文だけに入れます。秘密情報を URL やログに残さないでください。
- セッションは `__Host-microseg` Cookie だけで受け渡します。`Secure`、`HttpOnly`、`SameSite=Strict`、`Path=/` を指定し、`Domain` は指定しません。本人確認と招待権限の判定には毎回 DB のセッションと現在の権限を使います。ログアウトは期限切れや Cookie がない場合も削除用の Cookie を返します。
- 全応答に `Cache-Control: no-store` を付けます。エラー本文は一律 `{"detail":"Request denied"}` です。不正な入力は 400、認証の失敗は 401、オリジン検証や招待操作の拒否は 403、本文の上限超過は 413、非対応のメディア型は 415 を返します。DB 操作と Argon2 はワーカースレッドで実行し、アプリごとに同時2件までとします。上限到達時は 429、認証サービスの障害時は 503 を返します。

## ローカル環境の準備と起動

リポジトリのルートで Python 3.12 と uv を使います。

```sh
export UV_PROJECT_ENVIRONMENT="$(mktemp -d)/venv"
uv --no-config sync --project api --locked --python 3.12 --default-index https://pypi.org/simple
"$UV_PROJECT_ENVIRONMENT/bin/python" -B -m unittest discover -s api/tests -v
"$UV_PROJECT_ENVIRONMENT/bin/python" -B -m api
```

起動するとループバック専用の URL が端末に表示されます。その URL をブラウザーで開きます。終了は Ctrl+C です。ビルド済みの `web/dist/index.html` と `web/dist/assets/` があれば同じオリジンで配信し、UI 未ビルド時も API は起動します。

フロントエンドは URL のフラグメントを直ちに消し、トークンをタブの `sessionStorage` に保持します。画像はファイル名やクエリを付けず、`POST /api/images/preview` に `application/octet-stream` の本文と `Authorization: Bearer <token>` で送ります。ブラウザーが送る `Origin` は起動 URL のオリジンと一致する必要があります。

入力は単一フレームの 8/16 ビット PNG、JPEG、または 8/16 ビットの単一プレーンのグレースケール Classic TIFF で、上限は 32 MiB と 1,600 万画素です。1/2/4 ビット PNG と BigTIFF は 415 を返します。16 ビット TIFF は BlackIsZero に対応し、WhiteIsZero はバイト順を問わず 415 を返します。8 ビット TIFF は BlackIsZero と WhiteIsZero に対応します。

応答は原寸の表示用 PNG と `X-Image-Bit-Depth` です。透過 PNG は RGBA で返します。16 ビット RGB PNG のうち、透過色を `tRNS` で指定する形式は 415 を返します。16 ビットの単チャンネルグレースケールは画素の最小値と最大値を表示用の 8 ビット範囲に割り当てます。均一画像は黒で表示します。元画像はブラウザーに保持され、サーバーでは保存しません。エラー応答は JSON の `detail` を返します。

## マスク候補 API

`POST /api/images/suggest` にはプレビューと同じ認証、オリジン、Content-Type で元ファイルのバイト列を送ります。候補用のヘッダー `X-MicroSeg-Prompt` を一つ付けます。ヘッダー値は 4,096 バイト以内の ASCII JSON です。

```json
{"model":"sam","requestId":"12345678-1234-4234-8234-123456789abc","points":[[2,1,1],[0,0,0]],"box":[0,0,3,2]}
```

`model` は `sam` または `sam2.1` です。`requestId` はハイフン付きの UUID です。点は最大 64 個で、元画像の整数画素インデックス `[x,y,label]`（前景は `1`、背景は `0`）を指定します。矩形は `null` または非空の半開区間 `[x0,y0,x1,y1]` です。右端と下端には元画像の幅と高さを指定できます。点または矩形の少なくとも一方が必要です。

サーバーはプレビューと同じ処理で元ファイルを復号し、その表示用画素を Pillow の `L` に変換します。透過画像ではアルファを使った背景合成を行いません。上限は 32 MiB、1,600 万画素、各辺 16,384 画素です。

成功応答は JSON で、`model`、`requestId`、`masks` を含みます。`masks` には元画像サイズの独立した二値マスクが候補順に 1〜3 枚入ります。形式は [マスクのワイヤー仕様](../core/mask_wire.md) を参照してください。

ローカルの SAM と SAM 2.1 を使う場合は、応答のトップレベルに `predictedIous` が加わります。`predictedIous[i]` は、同じ推論で得られた `masks[i]` の予測 IoU です。候補はスコアの降順で、同点の場合はモデルの出力順を保ちます。スコアはモデルの生の推定値で、確率としては解釈できません。有限であれば `[0, 1]` の範囲外の値もそのまま返します。スコアに対応していないアダプターでは、このフィールドを省略します。

不正なプロンプトは 422、選択したモデルが使えない場合や推論失敗時は 503、別の候補リクエストを処理中の場合は 429 です。予測 IoU が有限の数値でない場合や、マスクの枚数とスコアの個数が一致しない場合も 503 です。サーバープロセス全体で候補リクエストを一件ずつ処理し、待ち行列は設けません。

### ローカルモデルを使う起動方法

既存の API 環境で引数なしの `api/.venv/bin/python -B -m api` を実行すると手動モードで起動し、プレビューを利用できます。

推論を有効にする場合は、対応する推論依存パッケージを事前に用意した同じ Python 環境から、リポジトリのルートで起動します。以下の変数には、操作者が確認したバンドルの絶対ディレクトリと、マニフェストに記載した版・チェックポイント識別子を設定します。ファイル構成と対応する依存パッケージの版は [SAM と LoRA](../core/sam_local.md)、[SAM 2.1](../core/sam2_local.md) を参照してください。

```sh
# SAM 単体
api/.venv/bin/python -B -m api --sam "$SAM_DIR" "$SAM_VERSION" "$SAM_CHECKPOINT"

# SAM と LoRA、および SAM 2.1
api/.venv/bin/python -B -m api \
  --sam "$SAM_DIR" "$SAM_VERSION" "$SAM_CHECKPOINT" \
  --sam-lora "$LORA_DIR" "$LORA_CHECKPOINT" \
  --sam21 "$SAM21_DIR" "$SAM21_CHECKPOINT"
```

SAM 2.1 のみなら `--sam21` だけを指定します。モデルは起動時にローカルで読み込み、自動取得しません。読み込みに失敗したモデルは無効になり、端末にはそのモデルの種類だけが表示されます。

`--device cpu` が既定です。CUDA 対応の PyTorch と利用可能な GPU がある環境では `--device cuda` を追加すると、起動時に指定した全モデルの推論に CUDA を使います。浮動小数点のモデル入力と重みには float32 を使います。CUDA が利用できない場合やメモリ不足などで読み込み・推論に失敗した場合は、そのモデルの候補取得が 503 を返します。CPU への自動切り替えは行いません。画像プレビューと手動計測は引き続き利用できます。候補取得を再開するには、利用可能なデバイスを指定して API を起動し直します。

合成データによる API テストは `api/.venv/bin/python -B -m unittest discover -s api/tests -v` で実行できます。
