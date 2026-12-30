# Web の粒径分布

`particleSizeDistribution(annotations, { scale, weighting, binCount })` は各注釈の `id`、キャッシュ済み画素数 `pixels`、`excluded` から分布を求める。除外済みと 0 画素の注釈は集計対象から外す。面積を `A` とした等価円直径は `2√(A/π)`。

- `scale` は 1 画像に共通する等方校正値（nm/px）。正かつ有限で、すべての直径を有限に変換できる場合、直径・分位点・ビン境界・選択範囲の単位は `nm`。それ以外は全体を `px` で扱う。`particles[].pixels` は常に元画像の画素数。
- `weighting: 'count'`（既定）は各粒子に重み 1、`'area'` は投影面積として画素数を用いる。共通の校正係数は面積比で相殺される。D10・D50・D90 は累積重みが総重みの 10%・50%・90% 以上になる最小の観測直径。分位点は整数重みで判定する。累積分布は同径の粒子をまとめ、各直径以下の重みの割合 `fraction` を浮動小数点数で返す。
- ヒストグラムは観測最小値から最大値までを等幅に分ける。`binCount` は 1～1000 の整数で既定は 10。ビンは下端を含み、上端は最終ビンだけ含む。丸めで重なる境界はまとめ、一定径はその直径を含む 1 ビンに置く。各ビンには粒子数、総重みに対する割合、元の注釈 ID が入る。空の標本では分位点は `null`、累積分布とヒストグラムは空になる。
- `selectParticleIds(result, { min, max, includeMax })` は `result.unit` で指定した範囲を選ぶ。上端は既定で含み、`includeMax: false` で除く。ビンをそのまま渡すと、そのビンの `ids` と一致する。粒子と選択 ID は直径の昇順、同径では数値 ID の昇順。
- 注釈 ID は一意な正の安全整数、画素数は非負の安全整数、`excluded` は真偽値。無効な注釈・重み方式・`includeMax` は `TypeError`。範囲の端点は有限で `0 ≤ min ≤ max`。無効な端点やビン数は `RangeError`。

[合成データでの検証](../web/test/particleStatistics.test.mjs)
