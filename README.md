# MicroSeg-Web

SEM・TEM 画像の粒子をブラウザーで編集・計測する MicroSeg の開発リポジトリです。ビルド済みのビューアーをローカル API から開き、画像のプレビューや手動ポリゴンの計測を利用できます。SAM と SAM 2.1 によるマスク候補の取得には、推論用の依存パッケージと確認済みのローカルモデルが必要です。

## ローカルで使う

- [Windows でのセットアップと起動](docs/windows.md)
- [ビューアーの操作とビルド](web/README.md)
- [ローカル API の起動と仕様](api/README.md)

## 移植の基準

- [開発計画と承認範囲](https://github.com/4ytk3/MicroSeg-Web/issues/1)
- [旧版の機能と確認範囲](docs/inventory.md)
- [検証計画と実測記録](docs/verification.md)
- [SEM・TEM粒子の推論評価手順](docs/inference-evaluation.md)

## 設計判断（ADR）

各提案の採否はレビューで記録します。設計方針の承認と、実装や配備の承認は別です。

- [ADR-0001 新リポジトリと変更管理](docs/adr/0001-repository.md)
- [ADR-0002 同じ解析系をローカルと研究室で使う](docs/adr/0002-runtime.md)
- [ADR-0003 測定値を再現可能にする](docs/adr/0003-evidence.md)
- [ADR-0004 推論と学習をジョブに分離する](docs/adr/0004-workers.md)
- [ADR-0005 Lab Studioからアプリ本体を改善する](docs/adr/0005-lab-studio.md)
- [ADR-0006 推論モデルの比較と採用条件](docs/adr/0006-inference-evaluation.md)
