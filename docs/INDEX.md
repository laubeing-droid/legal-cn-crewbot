# docs/ 导航与分层约定（2026-12-03 立，学自 juscite/脱敏两区）

**docs/ 定位**：项目文档=工程约定、工作流程（随仓公开）。
内部账本（裁决/票台账）一律入 `docs/internal/`（gitignored，永不推远端）；
完结历史文档入 `docs/archive-<ver>/`（随仓归档）。

[当前交付与复验](DELIVERY.md) · [Windows](WINDOWS.md) · [手机](MOBILE.md) · [跨机与渠道](TOBS.md) · [界面与截图](UI.md) · [语音](VOICE.md) · [浏览器与桌面](DESKTOP.md) · [DSH](DSH.md) · [本地模型](LOCAL-MODEL.md)

## 现行工程文档（docs/ 顶层）

| 文件 | 用途 | 机检守护 |
|---|---|---|
| FEATURE-CHECKLIST.md | 功能正本清单（规格 A1–A15/B1–B6/C1–C6/D1–D2/E + M 红线，✔/◆/🗑 三态，行注记=证据锚） | node --test 全套（行注记引用的测试为锚） |
| defect-probe-map.md | 票↔测试/探针映射（PIT 台账的公开面） | node --test 全套 |
| TOOLS.md | 工具与审批口径（已有） | approval 系测试 |
| RELAY.md / MOBILE.md / DSH.md / IMPORT-DSBOT.md / ACCEPTANCE.md / PRODUCT.md / CREWBOT.md | 既有专题文档（已有） | 各自测试 |
| CREWBOT-DEPLOY.md / CREWBOT-GATES.md | 部署与门禁（已有） | — |

## 子目录

- `internal/`——**本地面，gitignored，禁推远端**：业主裁决总账.md（追加式，一行一裁决）、PIT-LEDGER.md（票台账，公开面映射在 defect-probe-map.md）
- `archive-0.2.0/`——预留给完结时代文档

## 引用约定

- 新文档引 internal 面（两本账）一律写 `docs/internal/<file>`；
- 工作文档命名 `YYYYMMDD_主题.md`（学自脱敏区）；票命名 `票N-主题.md`，修复 commit 引用票号；
- 功能行翻转必须带证据锚（测试文件、commit 短哈希、Release 标签），叙述不带锚=无效记录。
