# 合成粒子の CPU・CUDA ベンチマーク

リポジトリのルートから、モデル依存パッケージを備えた Python 3.12 環境で実行します。

```bash
HF_HUB_OFFLINE=1 OMP_NUM_THREADS=2 python3.12 -m core.benchmark --model sam --device cpu --repeats 10
HF_HUB_OFFLINE=1 OMP_NUM_THREADS=2 python3.12 -m core.benchmark --model sam-lora --device cpu --repeats 10
HF_HUB_OFFLINE=1 OMP_NUM_THREADS=2 python3.12 -m core.benchmark --model sam2.1 --device cpu --repeats 10
```

1回の実行で1種類のモデルを選びます。既存の統合テストと同じ構成の小型ランダムモデルを固定シードで生成します。LoRA もテストと同じ合成パラメーターを使います。重みは一時ディレクトリに生成し、終了時に削除します。CLI は Hugging Face のオフラインモードを有効にし、実画像や配布済みの重みを使いません。入力は64×48ピクセルのグレースケール画像で、合成粒子2個に対して正点・負点・境界ボックスを1組指定します。

CUDA 対応のアダプターと CUDA を利用できる PyTorch 環境では、`--device cuda` で同じ重みと入力を使い、CPU、CUDA の順で測定します。CUDA 側のコンストラクターにだけ `device="cuda"` を渡します。CUDA またはコンストラクターの対応がなければ、理由を標準エラーに出し、終了コード1を返します。

## JSON の読み方

成功時は標準出力に JSON オブジェクトを1件出力します。`device_order` は実際の測定順で、CPU 単独では `["cpu"]`、CUDA 測定時は `["cpu", "cuda"]` です。`startup_timing` の `"order_dependent"` は、ロードと初回推論が測定順に依存することを示します。作業用ディレクトリの作成や削除に失敗した場合は、パスを含まないエラーを標準エラーに出し、終了コード1を返します。

`devices.cpu` と、CUDA 測定時の `devices.cuda` には以下の項目が含まれます。

| 項目 | 意味 |
| --- | --- |
| `load_ms` | 検証・読み込み・デバイス配置を含むアダプター生成時間。合成モデルの生成・保存は測定前に行います。 |
| `first_ms` | アダプター生成後の最初の推論時間。画像の前処理から元画像サイズの二値マスクを返すまでを測ります。 |
| `warm_ms.median` / `warm_ms.p95` | その後の `--repeats` 回の中央値と95パーセンタイル。p95 は昇順で `ceil(0.95 × 回数)` 番目の値です。既定は10回、範囲は1〜100回です。 |
| `peak_vram_bytes.allocated` / `peak_vram_bytes.reserved` | CUDA のロード直前から測定終了までの PyTorch アロケーターの最大割り当て量と最大予約量。CPU では `peak_vram_bytes` は `null` です。 |

CPU が同じプロセスで先に動くため、CUDA 側のロードと初回推論では共通ライブラリが初期化済みで、チェックポイントの読み込みに OS のキャッシュが効く場合があります。CUDA コンテキストはロード計測前の同期で初期化され、その時間は `load_ms` の計測区間外です。起動時の値はこの実行順での参考値として扱い、高速化率の算出には使わないでください。

CUDA では、ロードと各推論の前後に同期して経過時間を計測します。`comparison` には初回推論のマスクを返却順位ごとに対応付け、画素の不一致数と全画素に対する割合、CPU と CUDA の面積、および符号付き面積差（CUDA − CPU、ピクセル単位）を記録します。候補の個数や形状が合わない場合はエラーになります。CPU 単独の場合、`comparison` は `null` です。

この計測値は合成入力と小型モデルでの結果です。実モデルでの推論時間や高速化率、粒子の分割精度を評価するには、それぞれ対象の重みと評価データで別途測定が必要です。
