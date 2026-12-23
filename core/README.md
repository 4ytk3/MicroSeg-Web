# 画素の計測

リポジトリのルートから Python 3.12 で実行します。依存パッケージは不要です。

```python
from core.measure import measure_labels, measure_masks

labels = measure_labels([[0, 7], [7, 0]], nm_per_px=2)
print(labels[7])  # Measurement(area_px=2, centroid_px=(0.5, 0.5), area_nm2=8.0)

masks = measure_masks({"A": [[True, True]], "B": [[False, True]]})
print(masks["B"].centroid_px)  # (1.0, 0.0)
```

- ラベルマップは矩形の二次元シーケンスです。画素値は非負整数で、背景の 0 を除いたラベルが結果のキーになります。
- 個別マスクは ID から同じ寸法の二次元シーケンスへのマッピングです。画素値には真偽値または整数の 0 と 1 を使えます。重複画素は各マスクで数えます。
- 重心は左上の画素を `(0, 0)` とする `(x, y)` です。空マスクも結果に含まれ、`area_px` は 0、`centroid_px` は `None` です。
- `nm_per_px` を省略すると `area_nm2` は `None` です。校正値には正の有限な整数または浮動小数点数を指定します。形状、画素値、校正値が不正な場合や換算面積がオーバーフローする場合は `ValueError` になります。

テストは `python3.12 -B -m unittest discover -s core` で実行できます。

## ローカル推論アダプターの境界

`core.inference` は、元画像とプロンプトをローカルアダプターに渡し、返された候補マスクを検証する同期インターフェースです。現時点で呼び出せるアダプターはテスト内の合成データ用ダブルだけです。実モデルの読込、重みの取得、レジストリ、サービスは後続の実装範囲です。手動計測は従来どおり `core.measure` を直接利用できます。

```python
from core.inference import Box, GrayImage, Point, PointLabel, Request, Revision

request = Request(
    revision=Revision("synthetic-a", image_revision=0, request_revision=1),
    image=GrayImage(width=3, height=2, pixels=bytes([0, 64, 128, 128, 192, 255])),
    points=(Point(0, 0, PointLabel.POSITIVE), Point(2, 1, PointLabel.NEGATIVE)),
    box=Box(x0=0, y0=0, x1=3, y1=2),
)
assert request.image.pixels[1 * request.image.width + 2] == 255
```

- `GrayImage` は行優先の 8 ビットグレースケール画像です。元画像の正の整数幅・高さを指定し、画素数は最大 16,777,216、バイト数は幅と高さの積と一致させます。
- 点の `(x, y)` は元画像の左上を `(0, 0)` とする整数画素インデックスです。ラベルには `PointLabel.POSITIVE` または `PointLabel.NEGATIVE` を指定します。矩形の整数境界は `[x0, x1) × [y0, y1)` で、右端と下端には画像の幅と高さを指定できます。点のみ、矩形のみ、両方の指定を受け付けます。
- `LocalAdapter` の `model` には、ベースの系列・版・チェックポイント識別子と、選択した場合は LoRA のチェックポイント識別子を含めます。LoRA が宣言する対象はベースの識別子全体と一致する必要があり、不一致は `IncompatibleLoRAError` になります。この照合は申告された識別子に基づきます。実アダプターには、対応版・重みの出所・利用条件の記録と実ファイルの適合確認が必要です。
- `suggest_masks(request, model=..., adapter=..., current_revision=...)` はモデル未選択時に `NoModelError`、選択モデルと一致するアダプターがない場合に `ModelUnavailableError` を送出します。実アダプターが選択モデルを利用できない場合も `ModelUnavailableError` を送出する契約です。
- アダプターは呼び出しごとに元画像と同じ高さ・幅の二値マスクを候補順に返します。画素値は真偽値または整数の 0 と 1 です。候補が 0 件の場合は空のシーケンスを返します。不正なマスクが 1 件でもあれば `ValueError` になり、候補全体を返しません。検証済みの候補はマスクごとに独立した不変タプルとして返るため、穴と候補間の重複を保持します。`measure_masks(dict(enumerate(result.masks)), nm_per_px=...)` で候補を個別に計測できます。
- 呼び出し側は画像 ID、画像リビジョン、要求リビジョンの組を管理します。画像の差し替えや新規要求・取消で適切なリビジョンを更新し、古い組の再利用を避けます。`current_revision` は現在の組を返し、有効な要求がなければ `None` を返します。推論直前と候補検証後に照合し、不一致は `StaleRequestError` になります。結果を別スレッドや UI に渡す場合は、表示・採用と同じ同期区間で結果の `revision` を再照合します。

合成テストは候補の穴と重複を保持したまま、各候補を 60 画素、2 nm/画素で 240 nm² と計測できることを確認します。実画像での推論精度、処理時間、ピーク VRAM は未測定で、標準モデルの選定は実画像の比較試験後に行います。
