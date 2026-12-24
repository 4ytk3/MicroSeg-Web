# 粒子シナリオのローカル検証

リポジトリのルートで実行します。合成シナリオには Python 3.12 と Node.js 22.12 以上を使います。

```sh
python3.12 -V
node --version
```

テストは人工画像、固定候補、一時ディレクトリに生成する小さなモデル重みを使います。セットアップや検証中のダウンロードは行いません。API テストはテスト用の認証値を使い、実行中のサーバーを必要としません。

## 回帰テストの実行

追加シナリオだけを確認する場合は次のコマンドを実行します。

```sh
HF_HUB_OFFLINE=1 OMP_NUM_THREADS=2 python3.12 -B -m unittest core.test_particle_scenarios
node --experimental-strip-types --test web/test/particle-scenarios.test.mjs
```

既存の CPU モデルと API のテストには、依存関係を導入済みの Python 3.12 環境を使います。`MODEL_PYTHON` と `API_PYTHON` に、それぞれリポジトリのルートから見た実行ファイルの相対パスを設定します。

```sh
HF_HUB_OFFLINE=1 OMP_NUM_THREADS=2 "${MODEL_PYTHON:?MODEL_PYTHON を設定してください}" -B -m unittest discover -s core
HF_HUB_OFFLINE=1 OMP_NUM_THREADS=2 "${API_PYTHON:?API_PYTHON を設定してください}" -B -m unittest discover -s api/tests
```

Web と文書のテストも確認します。

```sh
node --experimental-strip-types --test web/test/*.test.mjs
python3.12 -B -m unittest discover -s tests
```

## 実ブラウザーでのローカル往復確認

ビルド済みの `web/dist`、依存関係を導入済みの `api/.venv`、uv キャッシュ内の Playwright と Pillow、対応する Chromium が必要です。すべて準備済みの環境で、リポジトリのルートから実行します。

```sh
uv run --offline --no-project --with playwright --with pillow python -B web/test/local-roundtrip.py
```

実際の API を手動モードで起動し、その回に割り当てられたループバックポートでビルド済み UI を開きます。合成 PNG と 16 ビット TIFF の表示、面積と校正、除外と取り消し、CSV の ID と計測値、マスク PNG の ID と画素を照合します。新しいブラウザーコンテキストで元画像を開き直して JSON を復元し、同じ寸法とプレビューを持つ別の TIFF では既存の編集を維持したまま復元が拒否されることを確認します。

ブラウザーが許可する HTTP リクエストは、起動した API と同じスキーム、ホスト、ポートのトップページ、ビルド資産、画像プレビューに限定します。許可したリクエストは Playwright が実際の API に送り、応答を Chromium に渡します。リダイレクトの追跡、サービスワーカー、WebSocket、外部リソースの読み込みを遮断し、Chromium の名前解決も抑止します。Chromium 本体の IPv6 到達性プローブは、OS に経路を問い合わせるソケット操作で、HTTP や画像の送信とは別です。この確認は OS レベルのネットワーク隔離を提供しません。

成功時は `PASS local browser round trip` を表示します。失敗時は終了コード 1 と検査名または例外の種類を返します。ダウンロードは一時ディレクトリに置きます。この確認の範囲は Chromium の手動ポリゴン編集です。

## シナリオと合格条件

| シナリオ | 照合する結果 |
| --- | --- |
| 接触する2粒子 | 結合した予測1件を結合として数える。大きい粒子との IoU は 4/7、小さい粒子は未検出、粒子数誤差は −1。 |
| 密集する3粒子 | 1粒子を分割した予測から過分割1件、余剰1件を数える。分割片との IoU は 2/3、粒子数誤差は +1。 |
| 低コントラスト | 背景に対する輝度差を2階調に固定する。点・矩形それぞれで、同じ画像と同じ初期プロンプトを2構成に渡す。後続候補に正解マスクがあっても、先頭が空なら初回 IoU は 0。後続候補を選んだ後の最終 IoU は 1。 |
| セッションと書き出し | ポリゴンのみの v1 を復元し、ポリゴンとブラシ編集済みマスクを含む v2 を保存・復元する。PNG 用 Canvas に渡す元画像サイズの全 RGBA 画素と、除外行・校正値・改行を含む CSV 全文を照合する。Canvas はテスト用の代替で、実ブラウザーの PNG 圧縮はこの Node テストの対象外。 |

## 評価 CLI の用途

[粒子評価 CLI](particle-evaluation-cli.md) は採点用のマスクと観測を含む JSON を集計します。画像ファイルの読込や推論は行いません。合成入力には `evidence: "synthetic"` を指定します。成功時は終了コード 0 で `evidence: "synthetic"`、`decision: "deferred"` を含む JSON を標準出力に返します。同じ入力で `evidence: "real"` を指定すると終了コード 2 で拒否し、標準出力は空です。

入力ファイルを読み込めない場合も終了コードは 2 で、標準出力は空です。標準エラーにはパスを含まない `error: could not read input` が出ます。作業ディレクトリ、相対パス、読込権限を確認して再実行します。

実画像での比較を準備する場合は、[SEM・TEM 粒子の推論評価手順](inference-evaluation.md)に沿って、利用許諾、画像・注釈の版と分割、参照マスク、比較対象のモデルと初期プロンプト、計測条件を先に確定します。採用判断には実画像と実機での測定が必要です。合成回帰の結果は座標・候補順・集計・保存形式の検証として記録します。

ベンチマークの初回（cold）計測値は、実行順とファイルキャッシュの状態に依存する参考値として、計測順とともに記録します。初回値の差から高速化率は算出しません。入出力エラーが起きた反復は失敗として記録し、所要時間の集計から除外します。共有ログにはファイルパスを含めず、失敗した処理とエラーの種類を記録します。
