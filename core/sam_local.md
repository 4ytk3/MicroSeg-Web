# 旧版 Hugging Face SAM のローカル推論

`SamLocalAdapter` は信頼できるローカルの Hugging Face `SamModel` を単体で、または互換 PEFT LoRA を一つ適用して実行します。手動計測は引き続き `core.measure` を直接利用でき、追加パッケージは不要です。推論用の依存パッケージはアダプターの生成時に読み込みます。

## セットアップ

Python 3.12 のローカル環境を使います。PyTorch、Transformers、safetensors、Pillow を事前に用意し、LoRA を使う場合は PEFT も用意します。読み込み仕様を固定するため、コードは Transformers 4.57.6、LoRA 使用時は PEFT 0.22.0 を要求します。検証環境は Python 3.12.3、PyTorch 2.16.0+cpu、Transformers 4.57.6、safetensors 0.8.0、Pillow 13.0.0、PEFT 0.22.0、NumPy 2.5.5、huggingface-hub 0.36.2、torchvision 0.29.2+cpu です。

検証した組み合わせでは、PEFT は Transformers 5.6 未満のサポート廃止予定を警告します。

ベースと LoRA はそれぞれ明示的な絶対ディレクトリで指定します。出所、配布元の版、利用条件を確認し、確認済みのファイルから `sam_local.json` を用意してください。下記の値と SHA-256 は例です。各ファイルの SHA-256 はローカルの `sha256sum` などで計算し、小文字の 64 桁の値を記録します。マニフェストはファイルと選択の整合性を照合します。出所と利用条件の真正性は提供者と操作者の確認に依存します。読み込み中にディレクトリやファイルが変更されないようにしてください。

### ベースディレクトリ

`config.json`、単一の `model.safetensors`、次の `sam_local.json` を置きます。

```json
{
  "format_version": 1,
  "model": {"family": "SAM", "version": "<配布元の版またはリビジョン>", "checkpoint": "local-sam-base"},
  "source": "<確認済みの出所識別子>",
  "license": "<利用条件の識別子または参照先>",
  "sha256": {
    "config.json": "<config.json の SHA-256>",
    "model.safetensors": "<model.safetensors の SHA-256>"
  }
}
```

`model` は `ModelIdentity` と厳密に照合します。対応する構造は `model_type: "sam"` の標準の `SamModel` で、正方形 RGB 入力、対応するプロンプトエンコーダー、有限な float32 の重みが必要です。Hugging Face の標準エクスポートが省略する共有位置埋め込みの別名は復元し、残りのキーと形状を厳密に照合します。

### LoRA ディレクトリ

`adapter_config.json`、`adapter_model.safetensors`、次の `sam_local.json` を置きます。

```json
{
  "format_version": 1,
  "checkpoint": "local-sam-lora",
  "target": {"family": "SAM", "version": "<配布元の版またはリビジョン>", "checkpoint": "local-sam-base"},
  "source": "<確認済みの LoRA の出所>",
  "license": "<LoRA の利用条件の識別子または参照先>",
  "base_sha256": {
    "config.json": "<ベースの config.json の SHA-256>",
    "model.safetensors": "<ベースの model.safetensors の SHA-256>"
  },
  "sha256": {
    "adapter_config.json": "<adapter_config.json の SHA-256>",
    "adapter_model.safetensors": "<adapter_model.safetensors の SHA-256>"
  }
}
```

対応する形式は、PEFT 0.22.0 の `save_pretrained(..., safe_serialization=True, save_embedding_layers=False)` で保存した、単一の標準 LoRA（`task_type=FEATURE_EXTRACTION`、`bias="none"`）です。

- `adapter_config.json` の `base_model_name_or_path` はベースのマニフェストの `source` と一致させます。この値は出所の照合に使います。`revision` は未指定またはベースの `model.version` と一致する値です。LoRA の `checkpoint`、`target`、ベースの両ファイルのハッシュも照合します。
- 一様な正のランクと alpha、`0 ≤ lora_dropout < 1`、旧版の線形層名 `q_proj`、`k_proj`、`v_proj`、`out_proj`、`qkv`、`proj` の部分集合に対応します。指定した名前はすべてベースに存在する必要があります。評価モードでは dropout は無効です。
- 適用先の全 LoRA A/B テンソルのキーと形状、float32 型、有限性を検査し、適用後に値を照合します。DoRA、層別 rank/alpha、学習済みバイアス、追加保存モジュール、複数アダプター、量子化、未対応オプションを含む構成は拒否します。

重みの読み込みにはディレクトリ直下の指定名の safetensors のみを使います。必須ファイルのシンボリックリンク、シャード、旧版の `.pt` / `.pth`、PyTorch の `.bin`、pickle の state dict は読み込めません。モデル ID による検索、キャッシュ検索、自動取得、外部コードの実行を伴わず、固定の `SamConfig` を `local_files_only=True`、`trust_remote_code=False` で開きます。他の形式からの変換は対象外です。

## 呼び出し

```python
from core.inference import Box, GrayImage, LoRA, ModelIdentity, ModelSelection, Request, Revision, suggest_masks
from core.sam_local import SamLocalAdapter

base = ModelIdentity("SAM", "<配布元の版またはリビジョン>", "local-sam-base")
selection = ModelSelection(base, LoRA("local-sam-lora", base))
adapter = SamLocalAdapter(selection, base_dir="/trusted/base", adapter_dir="/trusted/lora", device="cpu")

revision = Revision("sample", 0, 1)
request = Request(revision, GrayImage(3, 2, bytes([0, 64, 128, 128, 192, 255])), box=Box(0, 0, 3, 2))
suggestions = suggest_masks(request, model=selection, adapter=adapter, current_revision=lambda: revision)
```

ベース単体では `ModelSelection(base)` を使い、`adapter_dir` を省略します。上の固定リビジョンは呼び出し例です。画像やプロンプトを更新するアプリでは `current_revision` から呼び出し時点のリビジョンを返します。ファイル、依存関係、モデル互換性、推論出力を検証できなければ `ModelUnavailableError` を返します。

`device` の既定値は `"cpu"` です。CUDA 対応の PyTorch と利用可能な GPU がある環境では `device="cuda"` を指定できます。重みを CPU で検証し、LoRA を適用してから、選択したデバイスへ移します。モデルと浮動小数点入力は float32 を明示し、自動混合精度を無効にします。CUDA が利用できない場合やメモリ不足などで推論に失敗した場合は `ModelUnavailableError` が発生し、CPU での再試行は行いません。CUDA 推論の失敗後はモデルへの参照を解放します。再び推論するにはアダプターを作り直します。

旧版と同じく、8 ビットのグレースケールを RGB の各チャンネルに複製し、入力画像をモデルの正方形サイズ（旧版では 1024）へバイリニア補間して `[0, 1]` に変換します。点のみ、矩形のみ、両方を指定できます。点は選択画素の中心を、矩形は半開区間 `[x0,x1) × [y0,y1)` の辺を、横・縦ごとの倍率で写します。Hugging Face SAM が内部で加える 0.5 を入力座標で補正するため、右端・下端に幅・高さを指定した矩形も画像端に対応します。

候補ごとのロジットを入力の正方形サイズ、次に元画像サイズへバイリニア補間し、ロジットが 0 より大きい画素を前景とします。候補を予測 IoU スコアの降順で返し、同点ではモデル出力順を保ちます。元解像度の二値マスクは候補ごとに独立しており、穴と重複を保持します。`predict(request)` はマスクのタプルを返します。`predict_with_scores(request)` は同じ推論で得たマスクと予測 IoU のタプルを候補順で返します。

## 検証範囲

Windows でシンボリックリンクの作成権限がない場合（WinError 1314）は、リンク拒否の検査だけをスキップします。

```sh
python3.12 -B -m unittest discover -s core
# MODEL_ENV は推論依存パッケージを用意した仮想環境のパス
HF_HUB_OFFLINE=1 OMP_NUM_THREADS=2 "$MODEL_ENV/bin/python" -B -m unittest discover -s core
```

依存パッケージがない場合は対応する統合テストのみスキップします。統合テストはランダム初期化した小型 SAM、PEFT が書き出した非ゼロの LoRA、非正方形の合成グレースケール画像を使い、一時ディレクトリへの保存と CPU での再読み込みを検証します。CUDA の利用不可とメモリ不足は模擬します。実重み、実画像、実 GPU、精度、処理時間、メモリ使用量は未検証です。
