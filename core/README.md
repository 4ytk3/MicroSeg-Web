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
