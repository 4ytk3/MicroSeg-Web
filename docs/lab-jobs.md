# 研究室版の単一 GPU 推論キュー

`api.lab.jobs` は PostgreSQL にジョブを保存するライブラリです。インポート時の接続、常駐処理、HTTP、UI、起動設定はありません。合成画像と固定候補で検証します。Lab の SAM ワーカーは別プロセスで明示的に実行します。

## 初期設定と合成例

[認証の初期設定](../api/README.md#オフラインでの初期設定)を済ませた使い捨て DB で、同じ DSN と名前空間を使います。オフラインで `install_jobs(dsn)` を一度だけ実行します。既存テーブルは置き換えません。以下は既存の認証セッション `session` を使う例です。

```python
from api.lab.jobs import JobService, JobWorker, install_jobs

install_jobs(dsn)  # 初回のみ
jobs = JobService(dsn)
image = b"P5\n2 2\n255\n\x00\xff\xff\x00"
prompt = {"model": "sam", "points": [[0, 1, 1]], "box": None}
job = jobs.submit(session, "synthetic-1", image, prompt)

def fixed_candidate(image, prompt, progress):
    if not progress(50):
        return {}
    return {"masks": [{"width": 2, "height": 2, "data": "YA=="}]}

worker = JobWorker(dsn)
worker.run_one(fixed_candidate)
summary = jobs.status(session, job.id)
if summary.status == "succeeded":
    result = jobs.result(session, job.id)
```

- 各操作のトランザクション内で認証セッションを照合します。管理者も本人のジョブだけを扱えます。`history(session)` は作成の新しい順に最大 100 件の概要を返します。概要は UUID、状態、進捗、作成・更新日時です。Lab から投入したジョブの履歴にはプロジェクト ID と保存版も含みます。結果は成功後に本人だけが取得できます。拒否時は共通の `JobError` を返します。
- キーは英数字（ASCII）、`_`、`-` の 1〜128 文字です。同じ利用者とキーで画像の SHA-256 とプロンプト（Lab ではプロジェクト ID と保存版も）が一致すれば、終了後も同じジョブを返します。異なる入力は拒否します。
- 画像は 1 バイト〜16 MiB の `bytes` です。プロンプトは例の 3 項目だけで、JSON で最大 4 KiB です。モデルは `sam` または `sam2.1`、点は整数の `[x,y,0または1]` を最大 64 個、矩形は半開区間の整数辺 `[x0,y0,x1,y1]` または `None` です。点または矩形が必要です。パスは受け取りません。画像のデコード、展開サイズ、実際の画像範囲との照合はアダプター側で行います。
- 全利用者合計で待機・実行・取消処理中を最大 32 件に制限します。終了時に画像列を空にします。重複判定用の情報、履歴、成功結果は残ります。保存期間の管理や自動削除は未実装です。
- `submit` と `cancel` は認証前にそのトランザクションだけを `READ COMMITTED` に設定します。DB の既定値が `REPEATABLE READ` でも、テーブルロック取得後の重複判定と件数確認に先行する登録の確定内容が反映されます。取消時も認証後に確定した進捗を引き継ぎます。

## Lab のローカル SAM ワーカー

Python 3.12、API と lab の依存、[検証済みのローカル SAM 環境](../core/sam_local.md)、CUDA を使います。Lab と同じ直接接続の `MICROSEG_TEST_DSN` を既存の信頼済み環境から渡し、必要なら `MICROSEG_LAB_NAMESPACE` を指定します（既定 `microseg_lab`）。DSN や認証情報をコマンド引数やログに含めないでください。

`MICROSEG_SAM_DIR` に信頼済みのローカルディレクトリの絶対パス、`MICROSEG_SAM_VERSION` と `MICROSEG_SAM_CHECKPOINT` にマニフェストと一致する識別子を設定し、リポジトリのルートで実行します。

```sh
HF_HUB_OFFLINE=1 python -B -m api.lab.sam_worker
```

1 回で最古の待機ジョブを最大 1 件処理し、終了します。モデルの読み込みはロックと実行権の取得後です。設定の欠落時は起動を拒否します。CUDA・モデルが利用できない場合や SAM 以外の依頼は失敗し、外部接続や CPU での再試行はしません。成功・失敗は履歴で確認します。進捗はデコード前、モデル読込前、推論前、GPU 同期後に更新し、取消を確認します。同期失敗時は実行記録を維持します。下記の復旧手順に従ってください。

結果は `model: "sam"`、`requestId`（ジョブ UUID）、原寸の [MaskWire](../core/mask_wire.md) の配列 `masks`（1〜3 件）、任意の同順の有限スコア `predictedIous` です。PNG・JPEG は EXIF の向きを適用しません。1 辺 16,384 px、全体 1,600 万画素、結果 JSON 8 MiB が上限です。

## 実行、取消、復旧

1 台の GPU に対して全ワーカーが同じ DB、名前空間、直接接続を使います。トランザクション単位の接続プールは使えません。`run_one` はセッションアドバイザリロックを取得し、古い `queued` から最大 1 件を `running` にして確定します。処理したら `True`、空・ロック競合・未解決の実行記録があれば `False` です。成功の判定には状態を参照します。

- 呼び出し先は同期関数です。例外時も含め GPU 処理と子タスクの終了を待ってから制御を戻してください。`progress(0〜99 の整数)` は進捗を単調に更新し、取消や実行権の喪失で `False` を返します。DB エラー時は処理を中止します。結果は最大 8 MiB の JSON オブジェクトです。成功時だけ結果と進捗 100 を同時に確定します。メモリ不足などの例外や不正な結果は `failed` とし、例外の内容は保存しません。
- `run_one` と `reconcile` も `READ COMMITTED` を使います。`run_one` は専用接続で実行開始や進捗をコミットした後もこの分離レベルを維持します。
- `cancel(session, job.id)` は待機中なら直ちに `cancelled`、実行中なら `cancelling` にします。実行中は関数が戻るまで占有を維持します。完了処理が行ロックを待つ間に取消が確定した場合も、結果を破棄して `cancelled` にし、実行権を解放します。確定済みの終了状態は変わりません。
- **切断だけでは GPU の停止を確認できません。** セッションロックが消えても実行記録が残る間は次のジョブを開始しません。同じ実行権で再接続して結果を書き込むこともありません。
- 異常終了後は旧ワーカーとその処理が停止し GPU が空いたことを運用者が確認してから、オフラインで `worker.reconcile(gpu_idle=True)` を実行します。引数は運用者による確認を表します。デバイスの自動検出は行いません。ロック競合時は拒否します。残った `running` と `cancelling` を `unknown` にして件数を返します。自動再試行はありません。待機中のジョブはそのまま次回の `run_one` で処理できます。

## 合成テスト

リポジトリのルートから、認証用の追加依存がある環境で実行します。各テストは固有の接頭辞でテーブルを作成し、終了後に自分のテーブルだけを削除します。

```sh
PYTHONPATH=/deps MICROSEG_TEST_DSN='host=/pg dbname=synthetic user=lab' python -B -m unittest discover -s api/tests -p test_lab_jobs.py -v
```
