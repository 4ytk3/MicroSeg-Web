# 二値マスクの転送形式

元画像と同じ解像度の二値マスクを、Python の `BinaryMask` と Web の `Uint8Array` の間で可逆に受け渡すための形式です。マスクを 1 枚ずつ符号化することで、穴の 0 と複数マスクが重なる画素の 1 をそれぞれ保持します。プレビュー、セッション、PNG から呼び出せるコーデックです。この段階の検証範囲は合成データの符号化・復号で、実モデルの推論や各機能への接続は後続の作業です。

## 形式

JSON にできるオブジェクトのキーは `width`、`height`、`data` の 3 個です。

```json
{"width":3,"height":2,"data":"rA=="}
```

- 幅と高さはそれぞれ 1〜16,384 の整数で、積は最大 16,000,000 です。既存の Web マスク出力の上限に合わせています。
- 点 `(x, y)` は元画像の左上を `(0, 0)` とする整数画素インデックスです。対応するビットの位置は `y * width + x` です。矩形の整数境界は `[x0, x1) × [y0, y1)` です。
- 行優先で、先頭画素から各バイトの上位ビット順に詰めます。次の行は直前の行に続きます。バイト数は `ceil(width * height / 8)` で、最後のバイトに残る下位ビットは 0 です。
- `data` は標準 Base64 の正規形式で、必要な末尾の `=` を含めます。URL セーフの文字、空白、過不足のあるバイト列、末尾ビットの異なる代替表記は拒否します。
- 例の行は上から `101` と `011` です。連結した `101011` に下位の 0 を二つ足すと `10101100` となり、Base64 では `rA==` です。値が 1 の画素数は 4 です。

## 呼び出し方

- [Python](mask_wire.py) では `encode_mask(mask, width, height)` に行のタプルを並べた `BinaryMask` を渡します。画素は整数の 0 と 1 または真偽値を受け付けます。`decode_mask(wire, expected_width, expected_height)` は整数の 0 と 1 の `BinaryMask` を返し、`sum(map(sum, mask))` で前景画素数を求められます。不正な入力には `ValueError` を送出します。
- [TypeScript](../web/src/maskWire.ts) では `encodeMask(pixels, width, height)` に行優先で 0 と 1 を並べた `Uint8Array` を渡します。`decodeMask(wire, expectedWidth, expectedHeight)` は `width`、`height`、`pixels`、前景画素数の `pixelCount` を返します。不正な入力には `TypeError` を送出します。
- 復号時は、呼び出し側が把握している元画像の寸法を渡します。幅と高さを個別に照合し、型・上限・想定する Base64 文字列長を確認してから Base64 を復号します。復号したバイト数、Base64 の正規性、未使用ビットを確認してから画素配列を確保します。

## ローカル確認

```sh
python3.12 -B -m unittest core.test_mask_wire
(cd web && npm test)
```

[Python のテスト](test_mask_wire.py) と [Web のテスト](../web/test/maskWire.test.mjs) は同じ合成マスクと固定 Base64 値を照合します。行の途中でバイトが切り替わる場合、前景画素数、穴と重複、寸法やパディングの異常を確認します。実画像での推論精度、処理時間、ピーク VRAM は未測定です。
