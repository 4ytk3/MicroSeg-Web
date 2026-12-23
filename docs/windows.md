# Windows で MicroSeg を使う

Windows の PowerShell を開き、リポジトリのルート（`api` と `web` があるフォルダー）へ移動します。Python 3.12 と uv を用意してください。Node.js 22.12 以上と npm はビューアーをビルドするときに使います。ビルド済みの `web/dist` があれば、そのまま起動できます。

## 手動で編集・計測する

1. Python を確認し、API の依存パッケージを `api/.venv` に用意します。同期先にはリポジトリのルートから求めた絶対パスを指定します。同期後は環境変数を元に戻し、以後は仮想環境の Python を直接指定します。

   ```powershell
   py -3.12 -B scripts/doctor.py
   $PreviousUvProjectEnvironment = $env:UV_PROJECT_ENVIRONMENT
   try {
       $env:UV_PROJECT_ENVIRONMENT = Join-Path -Path (Get-Location).Path -ChildPath 'api\.venv'
       uv --no-config sync --project api --locked --python 3.12 --no-python-downloads --default-index https://pypi.org/simple
   } finally {
       $env:UV_PROJECT_ENVIRONMENT = $PreviousUvProjectEnvironment
   }
   ```

2. `web/dist/index.html` と `web/dist/assets/` を作る、または作り直す場合は次を実行します。

   ```powershell
   .\api\.venv\Scripts\python.exe -B scripts/doctor.py --build
   npm.cmd --prefix web ci
   npm.cmd --prefix web run build
   ```

3. 以後は、リポジトリのルートからこのコマンド一つで API とビルド済みビューアーを起動できます。手動モードではモデルや PyTorch の準備は不要です。

   ```powershell
   .\api\.venv\Scripts\python.exe -m api
   ```

   端末に表示されたループバック URL をブラウザーで開きます。URL は起動ごとに変わり、認証トークンを含むので、そのまま共有しないでください。「画像を開く」から画像を選択し、「ポリゴンを追加」で輪郭の頂点を指定します。「確定」を押すと面積を確認できます。終了するには端末で Ctrl+C を押します。画面が開かない場合は、`web/dist/index.html` と `web/dist/assets/` が揃っているか確認してください。

## 必要な場合だけ AI のマスク候補を使う

使用するモデルの対応パッケージ、safetensors、マニフェストは [SAM と LoRA](../core/sam_local.md) または [SAM 2.1](../core/sam2_local.md) を確認してください。出所と利用条件を確認したモデルは、リポジトリ外の専用フォルダーに用意します。API は指定したローカルバンドルを読み込みます。

Windows の Python 3.12 と、使う CPU または CUDA に対応する PyTorch・torchvision の組み合わせを選びます。たとえば、推論パッケージとその依存関係の wheel を事前に揃えたフォルダーがある場合は、API と同じ仮想環境に次のように追加できます。LoRA を使う場合はインストール行に `"peft==0.22.0"` を追加します。

```powershell
$WheelDir = Read-Host '準備済みの wheel フォルダー'
uv pip install --python .\api\.venv\Scripts\python.exe --no-index --find-links "$WheelDir" torch torchvision "transformers==4.57.6" safetensors
```

使うモデルに対応する起動例を実行します。ディレクトリにはバンドルの絶対パス、版とチェックポイント識別子にはマニフェストの値を入力します。両方のモデルを使う場合は、両方のモデル引数を一つの起動コマンドに指定します。LoRA を使う場合は `--sam` に加え、`--sam-lora` の後に LoRA の絶対ディレクトリとチェックポイント識別子を渡します。

```powershell
$env:HF_HUB_OFFLINE = '1'
$SamDir = Read-Host 'SAM バンドルの絶対パス'
$SamVersion = Read-Host 'SAM の版'
$SamCheckpoint = Read-Host 'SAM のチェックポイント識別子'
.\api\.venv\Scripts\python.exe -m api --sam "$SamDir" "$SamVersion" "$SamCheckpoint"
```

```powershell
$env:HF_HUB_OFFLINE = '1'
$Sam21Dir = Read-Host 'SAM 2.1 バンドルの絶対パス'
$Sam21Checkpoint = Read-Host 'SAM 2.1 のチェックポイント識別子'
.\api\.venv\Scripts\python.exe -m api --sam21 "$Sam21Dir" "$Sam21Checkpoint"
```

CUDA を使う場合は、対応する NVIDIA ドライバーと CUDA 対応の PyTorch を準備し、次の診断で `CUDA: OK` を確認します。CUDA 対応の別 PR が取り込まれ、`python -m api --help` に `--device` が表示される版では、上のモデル付き起動コマンドに `--device cuda` を追加できます。

```powershell
.\api\.venv\Scripts\python.exe -B scripts/doctor.py --cuda
```

モデルの読み込みに失敗すると該当モデルの候補取得が無効になります。画像のプレビューと手動計測は利用できます。

## 診断結果

`scripts/doctor.py` は標準ライブラリで動きます。既定では実行中の Python が 3.12 かを確認します。`--build` は Node.js の版、`--cuda` は同じ Python 環境の PyTorch から CUDA が利用できるかを追加で確認します。指定された項目がすべて通れば終了コードは `0`、要件を満たせない項目があれば `1` です。

`CUDA: PyTorch missing` は診断に使った Python 環境に PyTorch がないこと、`CUDA: unavailable` は PyTorch が CUDA を利用できないことを示します。`check failed` の場合は、対象コマンドやパッケージが正常に動くか確認してください。診断はインストール、ビルド、API の起動、モデルの読み込みを行わず、パスや端末・モデルの識別子、認証情報を表示しません。
