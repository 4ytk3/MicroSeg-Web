# 粒子評価 CLI

[SEM・TEM 粒子の推論評価手順](inference-evaluation.md)に沿って、計測済みの合成観測をオフラインで集計します。入力と出力は UTF-8 JSON です。リポジトリのルートで Python 3.12 を使います。

```sh
python3 -B -m core.particle_eval observations.json
python3 -B -m core.particle_eval - < observations.json
python3 -B -m unittest core.test_particle_eval
```

通常は標準出力に JSON を1件出して終了コード 0 を返します。入力エラーは標準エラー出力と終了コード 2 で通知し、標準出力は空です。入力は最大 16 MiB で、JSON の重複キー、非有限数、未定義の入力フィールドを拒否します。`metadata` のキーは任意です。コマンドが読み取るのは指定したファイルまたは標準入力です。

マスクの展開と集計の前に以下の上限を確認します。上限を超えた入力はエラーになります。

| 上限 | 数え方 |
| --- | --- |
| 64 構成、識別子と除外理由は128文字 | 台帳や結果の ID に使うキーも含む |
| 256 比較、10,000 組試行 | 試験条件ごとに共有試行がある構成ペアを1比較とし、その予定試行数を全比較で合計 |
| 推定10,000行 | 設定ごとの集計、構成と画像の組、試行と結果、観測、比較の SEM・TEM 内訳、粒子結果、層別行の上限を合算 |
| 1,000,000マスク画素 | 入力マスクごとの幅 × 高さを合算 |
| 5,000,000照合作業単位 | GT の切り詰めに使う画素数、候補ペアの画素比較、照合グラフの辺の走査回数の上限を合算 |

推定には未取得の予定試行も含めます。層別は粒子や結果が別々の層に属しうるものとして数えます。

## 入力例

```json
{
  "schema_version": 1,
  "evidence": "synthetic",
  "protocol": {
    "match_iou": 0.5,
    "overlap_pixels": 1,
    "overlap_fraction": 0.5,
    "final_iou": 0.8,
    "time_limit_s": 15,
    "size_edges": {"px": [2], "nm": [5, 10]}
  },
  "configurations": {"synthetic-a": ["point", "automatic"], "synthetic-b": ["point"], "manual": ["manual"]},
  "images": {
    "image-a": {
      "sample_id": "sample-a", "source_id": "source-a", "group_id": "group-a",
      "split": "evaluation", "modality": "SEM", "width": 3, "height": 2,
      "pixel_size_nm": [2, 2],
      "reference": {
        "particle-a": {"mask": ["110", "100"], "agglomerated": false, "low_contrast": false}
      }
    }
  },
  "prompt_trials": {
    "trial-a": {
      "image_id": "image-a", "particle_id": "particle-a", "mode": "point",
      "prompt": [[0, 0, 1]], "manual": true,
      "results": {
        "synthetic-a": {
          "initial": "candidate", "initial_mask": ["110", "000"],
          "outcome": "confirmed", "final_mask": ["110", "100"],
          "additional_clicks": 1, "correction_s": 2, "total_s": 3
        },
        "synthetic-b": {"initial": "timeout", "outcome": "timeout", "total_s": 15},
        "manual": {"outcome": "confirmed", "final_mask": ["110", "100"], "correction_s": 6, "total_s": 6}
      }
    }
  },
  "automatic": {
    "synthetic-a": {"image-a": {"status": "ok", "predictions": {"prediction-a": ["110", "100"]}}}
  },
  "performance": [
    {
      "configuration": "synthetic-a", "image_id": "image-a", "mode": "automatic",
      "phase": "warm", "status": "ok", "latency_s": 1.25, "peak_vram_bytes": "not_applicable"
    }
  ],
  "metadata": {"protocol_revision": "synthetic-example-1"}
}
```

## 台帳と評価条件

- 必須の最上位キーは `schema_version`、`evidence`、`protocol`、`configurations`、`images` です。試行・観測がない節は省略できます。構成の対応試験を `point`、`box`、`automatic` で宣言します。手動は `["manual"]` の単独構成として登録します。
- `protocol` では照合の IoU 下限、結合・過分割の共通画素数と小さい方の面積に対する割合の下限、完了に必要な最終 IoU、未完了時に割り当てる制限時間（秒）を正の値で指定します。IoU と割合の上限は 1 です。任意の `size_edges` は単位ごとに昇順の直径境界を指定します。粒径区分は 0 始まりで境界値は上側の区分に入ります。境界未指定の単位は全粒径が区分 0 です。
- 台帳は画像 ID をキーとし、試料・元画像・グループ ID、分割（`training`、`development`、`evaluation`）、方式（`SEM`、`TEM`）、幅と高さ、参照を指定します。同じ試料・元画像・視野 ID を持つ画像は同じグループと分割に属する必要があります。同一視野・重複視野には共通の `view_ids` を付けます。派生画像は任意の `parent_id` で台帳内の親を参照し、試料・元画像 ID を継承します。循環参照を拒否します。由来を確認できず台帳から外した記録は、任意の `excluded_images` に画像 ID と理由を登録できます。出力にはその理由別件数を載せます。
- 集計する分割は `evaluation` です。各マスクは元解像度の二値文字列を上から順に積んだ配列です。粒子ごとに独立したマスクを持ち、穴や粒子間で重なる画素を表現できます。`reference: {}` は確認済みの粒子ゼロ、`reference: null` は参照未取得です。任意の `ignore_mask` と `excluded_particles` のマスクの和集合を自動抽出の除外領域にします。`excluded_particles` は粒子 ID ごとに `mask` と `reason` を指定します。
- `pixel_size_nm` は任意の正の校正値 `[x方向, y方向]`（nm/px）です。面積は各軸の校正値の積を画素数に掛け、等価円直径は面積から算出します。未校正は px・px² で分けて集計します。粒径区分は原寸の GT マスクから算出します。`agglomerated` と `low_contrast` は任意の真偽値で、省略または `null` は不明です。
- `metadata` は出力にも引き継ぎます。分割・注釈・試行の版、構成と計測条件、前処理や初期プロンプトの決め方など、観測時に固定した記録をここに紐づけられます。

## 対話と手動

`prompt_trials` のキーを共有試行 ID とし、同じ画像・GT 粒子・初期プロンプトを対応構成に割り当てます。点は `[x, y, label]` の配列で、画素座標は 0 始まり、ラベルは 0（背景）または 1（前景）です。矩形は `[x0, y0, x1, y1]` の半開区間です。`manual: true` の試行は同じ対象を手動でも計測します。GT ゼロ画像や除外粒子の個別試行は登録しません。

- `initial` は `candidate`、`empty`、`no_candidate`、`error`、`timeout` のいずれかです。構成の既定順位の先頭候補を採点し、同順位は返却順で決めます。先頭候補に前景があれば `candidate` として `initial_mask` に入れます。先頭候補が空なら、後続に非空候補があっても `"initial": "empty"` を記録します。`empty`、`no_candidate`、`error`、`timeout` の初回 IoU は 0 です。手動の初回状態は適用外です。
- `outcome` は `confirmed`、`cancelled`、`error`、`timeout` のいずれかです。確定時は `final_mask` が必要です。確定した非空マスクは、最終 IoU が完了閾値未満でも面積・直径誤差の集計に含みます。`confirmed` で閾値未満の結果は `below_threshold` です。
- 時間は `correction_s`（操作可能時点から停止まで）と `total_s`（要求から停止まで）です。測れなかった値は `null` または省略で表し、初回の操作ができなかった場合の修正時間も欠測とします。モデルの追加点クリック、矩形再指定、候補選択、手動編集はそれぞれ `additional_clicks`、`box_respecifications`、`candidate_selections`、`manual_edits` に記録します。
- 対応構成の結果を省略するか `null` にすると試行状態は `missing` です。予定試行に欠測がある場合、初回 IoU、完了率、制限時間割当後の作業時間の全予定集計は算出不可です。確認できた未完了試行には `time_limit_s` を割り当てます。停止までの実測値は `trials` に残ります。`confirmation` は観測済みの非空確定数と全予定数の比です。
- `comparisons` は点、矩形、各モデル条件と手動について、共有の予定試行がある組を示します。差は同じ試行の `left − right` で、指標ごとに両辺が取得できた組を使います。`planned`、`n`、`missing` で比較の範囲を確認できます。

## 自動抽出と性能

`automatic` は構成 ID、画像 ID の順に索引します。対応構成には評価分割の全画像を予定します。`status: "ok"` では粒子 ID とマスクの対応を `predictions` に入れ、正常なゼロ検出は `{}` で表します。`error`、`timeout`、観測の省略または `null` は別に集計します。除外領域に重なるマスクは GT と予測を有効画素に切り詰めます。空予測と全前景を除外された予測は別件数です。参照未取得と全画素除外も区別します。

`miss`（未検出）、`extra`（過検出）、対応粒子の直径誤差は、対応数と IoU 合計をこの順に最大化した一対一対応に基づきます。完全な同点は GT ID 順に、各 GT で予測 ID の小さい方を優先します。未対応は予測 ID の後に並びます。`merge` と `split` は、共通画素条件を満たす全組から独立して算出します。正常な GT・予測ゼロ件画像を粒子数誤差に含めます。対応のない粒子に直径誤差を割り当てません。失敗時は既知の採点対象 GT 粒子数を示し、観測が欠けると全予定の失敗率は算出不可です。GT 由来の層別では未検出、過分割、直径誤差を示します。

`performance` は計測1回につき1行です。`configuration`、`image_id`、`mode`（`point`、`box`、`automatic`）、`phase`（`cold` または `warm`）、`status`（`ok`、`error`、`timeout`、`missing`）を指定します。予定していた未取得の反復も `missing` 行で登録できます。正常観測の `latency_s` と `peak_vram_bytes` は別に集計します。未取得は `null` または省略、CPU 等で VRAM が適用外なら `"not_applicable"` を使います。失敗した反復は状態件数に含めます。95 パーセンタイルは整列した値の `0.95 × (n − 1)` の位置を線形補間します。

率の分母が 0、または集計に使える値が 0 件なら集計値は `null` です。結果には分母、件数、または適用外・欠測件数が付随します。誤差は予測から GT を引いた値で、符号付き平均と絶対誤差平均を示します。

## 検証範囲

この CLI の対象は `evidence: "synthetic"` の観測です。出力の判断は常に `decision: "deferred"` です。入力台帳の ID に基づく整合性、合成マスクの採点、欠測の扱いを検証します。画像の重複自体の検出、校正と利用許諾の確認、観測時の環境・計測方法の検証、必要評価数の適否やモデル採用の判断は、評価計画に沿って別途行います。

一対一対応は厳密な有理数計算を使い、画像内の GT と予測の組を評価します。粒子が密集する大規模比較での処理時間・メモリは未測定です。入力上の計測値は最大 `1e100` で、浮動小数点で正の画素面積を表せない校正値は入力エラーになります。
