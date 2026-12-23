# 画像プレビュー API

リポジトリのルートで Python 3.12 と uv を使います。

```sh
export UV_PROJECT_ENVIRONMENT="$(mktemp -d)/venv"
uv --no-config sync --project api --locked --python 3.12 --default-index https://pypi.org/simple
"$UV_PROJECT_ENVIRONMENT/bin/python" -B -m unittest discover -s api/tests -v
"$UV_PROJECT_ENVIRONMENT/bin/python" -B -m api
```

起動するとループバック専用の URL が端末に表示されます。その URL をブラウザーで開きます。終了は Ctrl+C です。ビルド済みの `web/dist/index.html` と `web/dist/assets/` があれば同じオリジンで配信し、UI 未ビルド時も API は起動します。

フロントエンドは URL のフラグメントを直ちに消し、トークンをタブの `sessionStorage` に保持します。画像はファイル名やクエリを付けず、`POST /api/images/preview` に `application/octet-stream` の本文と `Authorization: Bearer <token>` で送ります。ブラウザーが送る `Origin` は起動 URL のオリジンと一致する必要があります。

入力は単一フレームの PNG・JPEG または 8/16 ビットの単一プレーンのグレースケール TIFF で、上限は 32 MiB と 1,600 万画素です。応答は原寸の表示用 PNG と `X-Image-Bit-Depth` です。16 ビットのグレースケールは画素の最小値と最大値を表示用の 8 ビット範囲に割り当てます。均一画像は黒で表示します。元画像はブラウザーに保持され、サーバーでは保存しません。エラー応答は JSON の `detail` を返します。
