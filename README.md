# MicroSeg-Web

SEM・TEM画像の粒子をブラウザで編集・計測する MicroSeg の開発リポジトリです。現在は設計と移植準備の段階で、起動可能なWeb版はまだありません。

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
