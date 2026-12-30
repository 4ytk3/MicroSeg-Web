# SAM 2.1 のオフライン画像推論

`Sam21LocalAdapter` は、信頼済みのローカルチェックポイントを Hugging Face Transformers の `Sam2Model` で読み込みます。1 枚の 8 ビットグレースケール画像を対象に、CPU または CUDA で対話型マスク候補を返します。依存パッケージの読み込みはアダプターの生成時に行うため、手動計測には Python 3.12 の標準ライブラリだけで足ります。

## セットアップ

1. Python 3.12 と下表の推論依存パッケージを用意したローカル環境を使います。
2. 出所、元のリビジョン、利用条件、SAM 2.1 との対応を確認したチェックポイントから、`config.json`、`preprocessor_config.json`、`model.safetensors` を専用ディレクトリに配置します。ディレクトリの絶対パスと実ファイルを指定します。シンボリックリンク、サブディレクトリ、追加ファイルは拒否されます。
3. 3 ファイルの SHA-256 を `sha256sum config.json preprocessor_config.json model.safetensors` などで求め、同じディレクトリに `provenance.json` を作ります。以下の値を確認した情報で置き換えます。`checkpoint` は呼び出し側の `ModelIdentity` と一致させます。照合から読込が終わるまではディレクトリとファイルを変更しないでください。

```json
{
  "family": "SAM 2",
  "version": "2.1",
  "checkpoint": "reviewed-hiera-tiny-revision",
  "source": "確認した配布元またはローカル変換の記録",
  "revision": "元の固定リビジョンまたは変換記録の識別子",
  "license": "確認したライセンスと利用条件",
  "sha256": {
    "config.json": "config.json の SHA-256",
    "preprocessor_config.json": "preprocessor_config.json の SHA-256",
    "model.safetensors": "model.safetensors の SHA-256"
  }
}
```

`provenance.json` は利用者が確認した出所の記録です。ハッシュは記録とファイルの一致を検査します。配布元やライセンスの真正性の確認は利用者が行います。モデルは `local_files_only=True`、`trust_remote_code=False`、`use_safetensors=True` で読み込み、プロセッサは検証済み設定から組み込みクラスで生成します。チェックポイントの読み込みや推論に失敗した場合は `ModelUnavailableError` が発生します。

## 対応するチェックポイント

`config.json` は `model_type: "sam2"`、`architectures: ["Sam2Model"]` と Hiera の画像設定を指定します。`preprocessor_config.json` は `Sam2ImageProcessorFast` を使い、画像・プロンプトエンコーダーと同じ正方形サイズにリサイズします。チェックポイントは単一の `model.safetensors` に収めます。

SAM 2 と SAM 2.1 の画像モデルは `model_type: "sam2"` を共有します。版の確認には出所の記録に加えて、次のいずれかが必要です。

- 画像用に書き出したモデルでは、`enable_occlusion_spatial_embedding` と `enable_temporal_pos_encoding_for_object_pointers` が設定に明示され、両方とも JSON の `true` であること。
- 動画用テンソルを保持した画像モデルの書き出しでは、`occlusion_spatial_embedding_parameter` と `temporal_positional_encoding_projection_layer` の重み・バイアスが揃っていること。上記の設定項目が存在する場合は `true` であること。

両方の版情報を欠く画像専用ファイルは拒否します。設定値の後付けだけで元の版を立証することはできません。動画用テンソルが付属していても、画像推論では使用しません。SAM、SAM 2.0、`Sam2VideoModel`、LoRA、分割チェックポイント、量子化設定、pickle 形式、独自コード付きの構成は対象外です。

## 呼び出し例

```python
from core.inference import Box, GrayImage, ModelIdentity, ModelSelection, Request, Revision, suggest_masks
from core.sam2_local import Sam21LocalAdapter

selection = ModelSelection(ModelIdentity("SAM 2", "2.1", "reviewed-hiera-tiny-revision"))
adapter = Sam21LocalAdapter(selection, "/absolute/path/to/trusted-sam21", device="cpu")
revision = Revision("sample", 0, 1)
request = Request(revision, GrayImage(3, 2, bytes([0, 64, 128, 128, 192, 255])), box=Box(0, 0, 3, 2))
suggestions = suggest_masks(
    request, model=selection, adapter=adapter, current_revision=lambda: revision,
)
```

`device` の既定値は `"cpu"` です。CUDA 対応の PyTorch と利用可能な GPU がある環境では `device="cuda"` を指定できます。モデルの読み込みと画像の前処理は CPU で行い、推論は選択したデバイスで行います。モデルと浮動小数点入力は float32 を明示し、自動混合精度を無効にします。CUDA が利用できない場合やメモリ不足などで推論に失敗した場合は `ModelUnavailableError` が発生し、CPU での再試行は行いません。CUDA 推論の失敗後はモデルへの参照を解放します。再び推論するにはアダプターを作り直します。

グレースケール値は RGB の各チャンネルに複製し、保存されたプロセッサ設定で前処理します。点は元画像の画素インデックスとし、正点を `1`、負点を `0` に変換します。リサイズ後と元画像の幅・高さの比をそれぞれ `sx`、`sy` とします。Hugging Face のプロンプトエンコーダーが各座標に `0.5` を加えるため、モデル入力には次の座標を渡します。

- 点 `(x, y)` の画素中心は `((x + 0.5) * sx - 0.5, (y + 0.5) * sy - 0.5)` です。
- 半開矩形 `[x0, x1) × [y0, y1)` の両端は `(x0 * sx - 0.5, y0 * sy - 0.5)` と `(x1 * sx - 0.5, y1 * sy - 0.5)` です。1 画素を囲む矩形も、リサイズ後に幅 `sx`、高さ `sy` を持ちます。

点のみ、矩形のみ、同じ対象への点と矩形の併用に対応します。

候補のロジットを元の高さと幅に補間し、0 を超える画素を前景にします。予測 IoU スコアの降順で、同点はモデルの返却順です。候補はそれぞれ独立した二値マスクとして返し、穴、重複、空マスクを保持します。`predict(request)` はマスクのタプルを返します。`predict_with_scores(request)` は同じ推論で得たマスクと予測 IoU のタプルを候補順で返します。自動抽出、動画追跡、学習は対象外です。

## 検証

Windows でシンボリックリンクの作成権限がない場合（WinError 1314）は、実際のリンクを使う拒否検査だけをスキップします。

| パッケージ | 検証した版 |
| --- | --- |
| Python | 3.12.3 |
| Transformers | 4.57.6 |
| PyTorch | 2.16.0+cpu |
| torchvision | 0.29.2+cpu |
| Pillow | 13.0.0 |
| safetensors | 0.8.0 |
| NumPy | 2.5.5 |
| huggingface-hub | 0.36.2 |

リポジトリのルートで実行します。`MODEL_ENV` は推論依存パッケージを用意した環境のパスです。

```bash
python3.12 -B -m unittest discover -s core
HF_HUB_OFFLINE=1 OMP_NUM_THREADS=2 "$MODEL_ENV/bin/python" -B -m unittest discover -s core
```

推論依存パッケージがない場合のみ、該当する統合テストをスキップします。統合テストは一時ディレクトリにランダム初期化した小型 `Sam2Model` を保存し、合成した非正方形画像で CPU の forward、点・矩形の座標、元解像度へのマスク復元を確認します。CUDA の利用不可、メモリ不足、位置埋め込みキャッシュの無効化は CPU 上で検証します。実 GPU、配布済みチェックポイントの互換性、実画像での精度、処理時間、ピークメモリは未検証です。
