# `agent-lark-ui` 中间件架构演进与 v1.0.0 发版路线图

> **文档版本**：v1.2（v1.0.0 收口后的架构与路线图基线）
> **基线代码版本**：`agent-lark-ui v1.0.0`（`main` @ `25e3250`，已完成 npm 首次发布）
> **更新日期**：2026-12-22
> **状态**：§4.1 的 v1.0.0 Release Blockers 已全部交付；后续版本范围以 §4.2 与 `specs/design/README.md` 为准。
> **关联输入**：
> - `specs/design/agent-decision-experience-prd-v2.md`（产品方向基线：Human Decision Experience）
> - `specs/design/v1.1-attention-focus-design.md`（v1.1.0 候选设计稿）
> - `agent-lark-ui` v0.9.0 上手、可安装性与多 Agent 接入审计清单（2026-12-20）

## 1. 核心理念与统一术语体系

> **核心观点**：Agent 时代，信息呈现的目标不应该是让人看到 Agent 做了多少事情，而是让人用尽可能少的注意力，理解 Agent 做成了什么，以及自己还需要做什么。

`agent-lark-ui` 全项目的设计文档、README 与对外表达统一采用以下五层术语框架：

| 层次 | 中文术语 | 英文术语 | 在 `agent-lark-ui` 中的工程落点 |
| --- | --- | --- | --- |
| **问题描述** | 注意力碎片化 | Attention Fragmentation | IM 群聊高频刷屏、多 Agent 并发汇报、同一事项的状态与证据散落在时间线各处 |
| **理论依据** | 外在认知负荷 | Extraneous Cognitive Load | 与决策本身无关的信息查找、长文翻找、跨系统切换、反复判断“哪张卡是最新的”所消耗的心智成本 |
| **设计手段** | 注意力引导 | Attentional Guidance | 结论前置、推荐项高亮、风险分层、按钮/表格三级自适应、VerifyTree 证据按需折叠、`feed-dedup` 拥挤度降噪 |
| **设计目标** | 注意力聚焦 | Attentional Focus | 将同一事项收敛到单一视觉平面，实现一屏可理解、一屏可拍板，只在关键单向门精准唤醒人 |
| **整体设计理念** | 以人为中心的信息呈现 | Human-Centered Information Presentation | 不以展示 Agent 执行过程为荣，而以最小化人类注意力消耗、最大化决策效率为唯一标尺 |

### 中间件架构定位与“以 Agent 为本”的统一

`agent-lark-ui` 本质上是一个**上下游双向解耦的自适应交互中间件**：

- **上游（跨 IM）**：对接飞书、企业微信、钉钉等 IM 平台，通过声明式能力画像（`im-capability`）与 `ChannelAdapter` 吸收各平台交互差异并实现优雅降级。
- **下游（跨 Agent）**：对接 Codex、Claude Code、Cursor、Orca、OpenClaw、LoopX 及任意自研 Agent，兼容 MCP / CLI / Webhook / SDK，不绑定特定 Agent Runtime。
- **不强制约束上下游**：中间件不替代 Agent 做任务调度或进程抢占，也不把某家 IM 的专有特性强加给下游 Agent。
- **核心处理逻辑**：按使用场景自适应地驱动 Agent，通过**注意力引导（Attentional Guidance）**消除**外在认知负荷（Extraneous Cognitive Load）**，对抗**注意力碎片化（Attention Fragmentation）**，最终达成**注意力聚焦（Attentional Focus）**。

“以 Agent 为本（Human on the Loop）”保护长程 Agent 的思维链与缓存，“以人为中心的信息呈现”保护人类免受信息过载，两者面对的是同一个底层工程矛盾：**IM 是高频、碎片化、异构、强噪声的同步场域，而 Agent 深度推理与人类高质量决策都需要低频、高上下文密度的聚焦状态。**

因此，中间件的职责收敛为三个角色：
1. **节奏缓冲器**：入站合批防抖、不打断 Agent；出站冷却降噪、减少人类注意力碎片化。
2. **异构翻译器**：把 IM 侧的文本、富文本、图片、合并转发、文件、引用等异构载荷，统一规整为下游 Agent 可直接消费的结构化上下文。
3. **注意力编译器**：把 Agent 产出的业务事实与证据，编译为跨 IM、结论前置、选项收敛、一屏可决策的聚焦交互面。

## 2. 双向不打断原则与异构数据承载

### 2.1 双向不打断

- **保护 Agent 侧（入站）**：
  - 短窗合批防抖（`AGENT_LARK_INBOUND_COALESCE_MS`，已落地），将连续碎片消息合并为单次 `messages[]` 批次。
  - Persist-first + 后台异步富化（已落地），网关零阻塞秒回。
  - 话题隔离（`chat_id` + `root_id`）+ 优先级线索标注（`has_explicit_mention` / `related_request_id`）；确定性 `delivery_intent`（`steer` / `queue`）与 Early Flush 优先级投递列入 v1.1.0 规划（见 `specs/design/v1.1-attention-focus-design.md` S2）。
- **保护人类侧（出站，降低外在认知负荷）**：
  - 低噪表情确认替代文字回执（`OnIt` → `DONE`，后续可扩展 `queued` 态），消除等待焦虑但不制造群聊红点与注意力碎片化。
  - `feed-dedup` 冷却抑制与群级突发合并，非高优通知自动收紧，仅关键单向门精准唤醒。
  - 同一 `subject_id` 的卡片原地刷新与旧版本自动 `invalidated`，杜绝“多张过时卡片并存”带来的外在认知负荷。

### 2.2 异构数据统一规整

| 异构数据类型 | v1.0.0 现状 | 统一规整策略 |
| --- | --- | --- |
| `text` / `post` / `merge_forward` | 已支持（含递归前序 DFS 展开、环检测、12k 字硬上限） | 统一规整为干净 Markdown 文本流，保留代码块与发言人时间线 |
| `image` | 已支持（安全门禁后下载、魔数校验、0600 落盘、`attachments[]`） | 保持现有安全边界，统一纳入二进制附件契约 |
| `file` / `audio` / `media` | 暂退化为 unsupported 占位 | 安全门禁后异步流式下载、MIME/大小/TTL 限流落盘，输出统一 `attachments[{ type, mime, file_name, path, bytes, sha256 }]` |
| 云文档/多维表格链接、卡片引用 | 仅作为纯文本 URL 或 `parent_id` | 不自建通用 SaaS 连接器；提取结构化 `references[]` 与 `related_request_id` 透传给 Agent 按需读取 |

## 3. 全链路四层适配架构

```text
IM Platforms (Feishu / WeCom / DingTalk)
   │  im.message.receive_v1 / card.action.trigger
   ▼
[L1 事件接入与网关层 · Event Gateway]  (src/bridge.mjs + ChannelAdapter)
   ├─ 跨 IM 协议归一化 -> InboundEnvelope
   ├─ Fail-Closed 安全门禁（过滤自发 -> 用户白名单 -> 群白名单 -> @门禁 -> 双键去重）
   ├─ 动静分流：卡片点击 <50ms Fast-ACK；普通消息 Persist-first 秒回 + 低噪表情
   └─ 确定性上下文打标（零 LLM）：in_thread / has_explicit_mention / related_request_id
   ▼
[L2 持久化队列与富化层 · Durable Inbox] (src/inbound-inbox.mjs)
   ├─ linkSync CAS 不可变落盘 + 全文 Secret 脱敏 + 租约状态机
   ├─ 异构数据三阶段后台富化（pending -> claimed -> done|failed，失败优雅降级）
   ├─ 会话焦点合批（chat_id / 可选 chat_id+root_id）+ 紧急早触发（Early Flush，v1.1.0 规划）
   └─ 水位线补偿巡检（Watermark Sweep，复用同源安全门禁）
   ▼
[L3 分发与双模式消费层 · Dispatch]     (Dispatcher + src/adapters/webhook.mjs)
   ├─ 按焦点单飞保序（Single-Flight）
   ├─ 按载荷成员派生 Idempotency-Key（全批复用、部分 ACK 拆分新键）
   ├─ 下游无强约束适配：Push（Webhook Adapter）为主，可选 Pull（本地/MCP 按需消费）
   └─ 真 E2E ACK 闭环（HTTP 200 仅置 dispatched，真实回复/显式 ACK 才置 acked）
   ▼
Agent Runtime (Codex / Claude Code / Cursor / Orca / OpenClaw / LoopX / Custom)
   │  Decision Context / Template / Safe Blocks / Reply
   ▼
[L4 返回呈现与注意力聚焦层 · Return Path] (ui-composer + im-capability + card-budget + feed-dedup)
   ├─ 全场景“结论前置 + VerifyTree 证据折叠”编译（覆盖 8 模板 + 外部模板 + 裸 blocks[]）
   ├─ 注意力引导与选项减法（推荐项高亮、按钮三级自适应、默认 allow_input:false）
   ├─ 同一 subject_id 单点原地演进（运行态 -> 待决策 -> 处理中 -> 已执行/失败回执）
   ├─ 全局拥挤度自适应降噪（feed-dedup 联动 ui-composer 自动收紧 compact）
   └─ 上游跨 IM 能力感知优雅降级（保核心结论与决策按钮不截断）
```

## 4. 联合分析：v1.0.0 发版前必选项 vs Post-v1.0.0 Backlog

结合 2026-12-20《`agent-lark-ui` 上手、可安装性与多 Agent 接入审计报告》中的阻塞清单（B1–B12、Slice A/B1/B2/C）以及上述中间件架构演进，按 **SemVer 1.0 对外承诺标准**（开箱即用安装、本地闭环可用、协议契约冻结、核心承诺无割裂）划分如下。

> 状态更新（2026-12-22）：`v1.0.0` 已发布并完成首次 npm publish（PR #44，commit `25e3250`）。§4.1 保留为 v1.0.0 范围基线；`v1.1.0` 规划以 §4.2 为准，具体契约待 Phase 0 立项冻结。

> 注：原审计清单中的 **B11（`v0.9.1` 持久化 Inbound Inbox）** 已在 `origin/main` 完成落地与发布，不再作为未完成阻塞项。

### 4.1 必须在 v1.0.0 发版前具备的能力（Release Blockers，已全部交付）

| 归属 | 编号/模块 | 能力项 | 为什么必须在 v1.0.0 前完成 |
| --- | --- | --- | --- |
| 审计 Slice A | B1 / B2 / A1–A8 | `npm publish`、`.env.example` 随包交付、按统一术语重写 `README.md` + `docs/QUICKSTART.md` + `docs/INTEGRATIONS.md` + `docs/AGENT-ONBOARDING.md`、补齐飞书精确权限清单与 JSON 模板、文档守卫 | 解决当前 `npm install` 404 与 `cp .env.example` 报错，并统一对外产品心智与术语口径 |
| 审计 Slice B1 | B3 / B4 / B5 / B7 / B10 | 统一 `agent-lark-ui` 入口与全 bin `--version`、`doctor` / `init` / `setup --client codex\|claude\|cursor` + Skill 安装、**统一 env 与 `AGENT_HITL_STORE` 解析**、支持默认 `chat_id` | 解决 bridge/CLI/MCP 存储静默分裂与手工 7 步接入摩擦 |
| 审计 Slice B2 | B6 / B9 | MCP `wait_for_decision` 工具 + `bridge` local-only 无 Webhook 模式 + `FEISHU_DOMAIN`（Feishu/Lark 切换） | 打通本地 Codex/Claude 无需公网 Webhook 的真实审批闭环，兑现 Feishu/Lark 声明 |
| 架构演进（v0.9.2） | 入站契约冻结 | 入站载荷新增确定性 `context_hint`（`has_explicit_mention` / `thread_root_id` / `related_request_id`）+ 可选 `(chat_id, root_id)` 话题级合批 | 趁 v1.0.0 契约冻结前定型入站批载荷结构，避免 1.0 后破坏性变更，同时支撑长程 Agent 不打断原则 |
| 架构演进（v0.9.2） | 全模板统一编排 | 将 `ui-composer` + `im-capability` + `card-budget` 从 `pr-review` 推广到全部 8 个内置模板、外部模板与裸 `blocks[]` | 消除“仅 PR Review 受预算守卫保护”的体验割裂，统一“结论前置 + 证据折叠 + 保按钮”的注意力引导基线 |
| 架构演进（v0.9.2） | MCP 防打扰对齐 | MCP `send_decision_card` 接入 opt-in `feed-dedup` 感知，统一默认减法交互（推荐项高亮、`allow_input: false`） | v1.0.0 主推 MCP 接入，抑制注意力碎片化不能只停留在 CLI 层 |
| 审计 Slice C | C1–C10 | 元数据/版本/文档守卫、`/tmp` Tarball 安装 E2E、MCP E2E、隔离 Codex CLI Smoke、Owner 真机飞书签批 | 守住 v1.0.0 发行质量底线与零宿主污染 |

以上 Release Blockers 已随 v1.0.0 全部交付（详见 `docs/releases/v1.0.0.md`）；本节不再作为待办清单。

### 4.2 明确放入 Post-v1.0.0 Backlog（v1.1+ 演进）

| 目标版本 | 优先级 | 能力项 | 说明 / 延后理由 |
| --- | --- | --- | --- |
| v1.1.0（已确认纳入） | P0 | Wave 3.6 入站能力：`INB-001` / `INB-002` / `INB-003` | v1.0.0 发版门禁明确延后；2026-12-22 owner 决策归入 v1.1.0，待 Phase 0 冻结契约 |
| v1.1.0（已确认纳入） | P1 | 注意力聚焦 S2：`delivery_intent`（`steer` / `queue`）+ Early Flush + 优先级出队 | 2026-12-22 owner 决策与 Wave 3.6 合并进同一个 v1.1.0 胶囊；与入站优先级语义协同，避免两次改动同一路径 |
| v1.1.0（候选） | P1 | 异构数据扩展：`file` / `audio` / `media` 下载落盘与云文档 `references[]` 提取 | 现有 `text`/`post`/`image`/`merge_forward` 已覆盖高频研发群聊；大文件与多 MIME 安全边界适合独立 Spec 切片 |
| v1.1.0（候选） | P1 | `feed-dedup` 与 `ui-composer` 深度联动（按群拥挤度自动推导 `compact` 布局） | 属于策略调优项，需要基于 v1.0.0 真实 `get_decision_metrics` 指标校准阈值 |
| v1.1.0（候选） | P1 | 同一 `subject_id` 的跨态原地演进（运行态卡片 → 待决策卡片 → 执行回执卡片） | 现有 `subject_revision` 失效旧卡 + 回执原地 patch 已解决僵尸卡痛点；引入运行态预占位会扩展状态机，适合独立演进 |
| 未排期（候选） | P1 | 注意力聚焦 S1：多人归因修复与 Header 视觉分层（`header.text_tag_list` / `header.subtitle`） | 见 `specs/design/v1.1-attention-focus-design.md` S1；尚未纳入当前 v1.1.0 Phase 0 立项范围 |
| 未排期（候选） | P1 | 注意力聚焦 S3：跨会话 Triage Rollup Card、Stalled Receipt 与可选 Snooze | 见 `specs/design/v1.1-attention-focus-design.md` S3；尚未纳入当前 v1.1.0 Phase 0 立项范围 |
| 未排期 | P2 | 细粒度入站表情态（`queued` / `working` / `done`）与紧急 Early Flush 策略调优 | 现有 `OnIt → DONE` 与 1500ms 合批已足够稳定；Early Flush 机制本身已并入 v1.1.0 S2 |
| v1.2.0+ | P2 | 上游多 IM 正式实现（企微 / 钉钉 `ChannelAdapter`）与可选独立 Workspace | v1.0.0 聚焦飞书单平台打穿 + 能力契约冻结，不为平台数量牺牲交互可靠性 |
| 未排期 | P2 | 通用进程守护运维模板与泄漏守卫受控白名单（原审计项 B12） | 非核心阻断项，v1.0.0 先以通用进程管理说明覆盖 |

> 已交付项移出 backlog：可选 Pull 型 Inbound MCP 工具（`peek_inbound_inbox` / `claim_inbound_batch` / `ack_inbound_messages`）已在 v0.9.2 落地并随 v1.0.0 发布，不再列为 v1.2.0 计划项。

## 5. README 术语基线（已于 v1.0.0 落地，供后续修订参照）

> 以下文案已在 v1.0.0 的 `README.md` 中落地，保留为后续对外文档的统一术语参照。

> **以人为中心的信息呈现（Human-Centered Information Presentation）**
>
> Agent 时代，信息呈现的目标不应该是让人看到 Agent 做了多少事情，而是让人用尽可能少的注意力，理解 Agent 做成了什么，以及自己还需要做什么。
>
> *In the age of AI agents, information presentation is not about showing how much work an agent did—it is about helping humans understand what was achieved and what still needs their decision, with the minimum possible attention.*

- **解决的问题 — 注意力碎片化（Attention Fragmentation）**：多 Agent 在 IM 群聊里并发推送过程日志、长段 Markdown 和重复确认，把人类决策者的注意力切割得支离破碎。
- **理论依据 — 消除外在认知负荷（Extraneous Cognitive Load）**：把与判断本身无关的翻找、跨端切换、表格横滑和版本核对交给中间件消化，而不是转嫁给人类大脑。
- **设计手段 — 注意力引导（Attentional Guidance）**：通过结论前置、推荐项高亮、按钮与表格三级自适应排版、预算守卫与 VerifyTree 证据按需折叠，把视线直接引向“关键结论 + 下一步动作”。
- **设计目标 — 注意力聚焦（Attentional Focus）**：让每一次人机协作都收敛在清晰、低噪、可闭环的决策界面里，用最少的人类注意力撬动最高质量的交付。

## 6. 执行顺序与当前状态

1. **Slice A（止血与心智统一）** — 已完成（v1.0.0）：按上述术语体系重写 `README.md` 与 `docs/QUICKSTART.md`，补齐权限 JSON 与 `.env.example` 入包。
2. **Slice B1 + B2（本地闭环）** — 已完成（v1.0.0）：`agent-lark-ui` 统一 CLI（`init`/`doctor`/`setup`）、env/store 对齐、`wait_for_decision` + local-only bridge、`FEISHU_DOMAIN`。
3. **v0.9.2 架构收口** — 已完成（v1.0.0 基线）：入站 `context_hint` + 可选话题合批、`ui-composer` 全模板统一、MCP `feed-dedup` 对齐。
4. **Slice C（v1.0.0 发版门禁）** — 已完成：全套守卫 + `/tmp` Tarball E2E + 隔离 Codex Smoke + Owner 真机签批 → 正式发布 `v1.0.0` 并 `npm publish`（PR #44，commit `25e3250`）。
5. **v1.1.0 Phase 0（待启动）** — 已完成前置清理：`wave3-5-card-fidelity-and-store-readback` 与 `wave4-v1-release-gate-and-npm-publish` 胶囊已原样归档至 `specs/archive/`；下一步为 Wave 3.6 `INB-001/002/003` + S2 的 Phase 0 规格冻结（见 `specs/design/README.md`）。
