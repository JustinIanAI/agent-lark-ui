# `agent-lark-ui` 内部设计文档索引

本目录收编长期有效的产品方向、架构演进与版本设计基线，属于内部规格文档：不随 npm tarball 发布，也不作为用户/Agent 上手手册的一部分。用户与 Agent 的公开文档入口仍是仓库根目录 `README.md` 及其 `Documentation map`。

## 当前基线（可作为后续规格与评审依据）

| 文档 | 角色 | 状态 / 基线 |
| --- | --- | --- |
| [`agent-decision-experience-prd-v2.md`](agent-decision-experience-prd-v2.md) | 产品方向基线（Human Decision Experience） | 2026-12-16 修订版，取代 v1 草案 |
| [`middleware-architecture-and-v1-roadmap.md`](middleware-architecture-and-v1-roadmap.md) | 中间件架构与 v1.0.0+ 路线图基线 | 已按 v1.0.0（`25e3250`）收口状态更新至 2026-12-22 |
| [`v1.1-attention-focus-design.md`](v1.1-attention-focus-design.md) | v1.1.0 候选设计稿（注意力聚焦与双向协同增强） | 候选基线；S2 将与 Wave 3.6 `INB-001/002/003` 合并立项，S1 / S3 待定 |

## 历史归档（仅用于追溯，不作为设计依据）

| 文档 | 说明 |
| --- | --- |
| [`archive/agent-decision-feed-prd-v1.md`](archive/agent-decision-feed-prd-v1.md) | 已废弃的 PRD v1，明确由 PRD v2 取代 |
| [`archive/decision-feed-positioning.md`](archive/decision-feed-positioning.md) | 产品定位演进研究存档（2026-12-16） |
| [`archive/prd-design-intent-gap-analysis.md`](archive/prd-design-intent-gap-analysis.md) | PRD v1 与设计初衷的出入分析（2026-12-16） |

## 当前版本状态

- `v1.0.0` 已发布（`main` @ `25e3250`，npm 首次发布完成）；`wave3-5-card-fidelity-and-store-readback` 与 `wave4-v1-release-gate-and-npm-publish` 胶囊已归档至 `specs/archive/`。
- 下一版本 `v1.1.0` 的 Phase 0 立项范围（owner 2026-12-22 决策）：Wave 3.6 `INB-001/002/003` + 本目录 `v1.1-attention-focus-design.md` 的 S2（`delivery_intent` / Early Flush / 优先级出队）。胶囊名称与契约在 Phase 0 立项时冻结。

## 维护约定

- 本目录位于 `specs/` 内，按仓库打包规则不进入 npm tarball；`README.md`、`docs/`、`skills/` 中的用户文档不链接本目录，也不引用内部规格术语。
- 版本完成后，功能胶囊从 `specs/features/<name>/` 原样 `git mv` 到 `specs/archive/<name>/`；长生命周期设计基线保留在本目录，仅在范围或基线状态变化时更新。
- 设计文档只描述产品与工程方案；收编自外部讨论的原始来源信息与个人称呼已移除。
