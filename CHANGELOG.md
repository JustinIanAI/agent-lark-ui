# Changelog

All notable changes to `agent-lark-ui` are documented here. Each release
leads with **Why** the change exists and **What** changed for users.

## Unreleased

### 表格倒推：全角竖线伪表格告警与结构化表格引导

**本次改动的主要目的（Why）。** 一个 8 行 × 3–4 列的对比矩阵在回复草稿中被写成 8 条含 24 个全角竖线（`｜`，U+FF5C）的单行要点，Card 2.0 中只有单个 Markdown 元素而没有任何 `table` 元素；上游“禁止宽表格”的措辞被过度泛化为“禁止一切表格”，而媒介层也没有识别全角竖线伪表格的告警，导致 `warnings: []` 无法把作者倒推到正确表格。本改动在不改写任何内容、不阻断投递、保持既有公共 API 与默认行为的前提下补齐媒介层检测与 schema/CLI 引导，并把这次前后对比沉淀为仓内进化案例。

### 目的 → 基于该目的修改了什么（What）

- **媒介层伪表格检测**：在 `normalizeMarkdownForCard` 中新增非阻断、非破坏性的 `FULLWIDTH_PIPE_PSEUDO_TABLE` 告警，识别围栏外使用 ≥ 2 个全角 `｜`/盒线 `│` 分隔出 ≥ 3 个非空单元格的单行伪表格；忽略内联代码与既有 ASCII 管道行，`count` 统计命中行数，原文不做任何改写。告警建议指向标准 ASCII GFM 表格、分组列表或决策卡 `tables[]`。
- **决策卡/回执卡路径引导**：`decorateDecisionCard` 对 `summary` 与 `detail_markdown` 运行同一检测并附加 `field` 标记，`agent-lark-send`（原始与模板请求的 dry-run/live JSON/stderr）及 MCP `send_decision_card`（dry-run preview 与 live 结果）透出 `FULLWIDTH_PIPE_PSEUDO_TABLE` 告警；卡片与存储内容保持不变，回执/锁定视图继续复用 `request.tables[]` 渲染原生表格。
- **Schema / CLI / 文档同步**：更新 MCP `send_decision_card` schema 描述、`agent-lark-send` 与 `agent-lark-reply` 帮助文案，在 `docs/protocol.md`、`skills/agent-lark-ui/SKILL.md`、`README.md`、`docs/QUICKSTART.md`、`docs/INTEGRATIONS.md`、`docs/AGENT-ONBOARDING.md` 补充表格与告警契约，并新增仓内进化案例 [`docs/cases/fullwidth-pipe-pseudo-table.md`](docs/cases/fullwidth-pipe-pseudo-table.md)，记录“24 个全角竖线伪表格 → 3 列 × 8 行原生 table”的前后对比与调用侧/媒介层/schema 三层倒推方案。
- **回归测试**：新增覆盖正例、计数、非破坏性、围栏/内联代码/ASCII 管道排除、幂等性、回复路径 native table 对照、决策卡 CLI/MCP 告警透出与文档契约的测试。

## [1.2.2] - 2026-12-31

**本次发版的主要目的（Why）。** `v1.2.1` 在文档契约中承诺格式告警统一为“仅告警、不改写”，但 `normalizeTables` 仍会重写列数不匹配的表格行并在重写时丢失转义管道（`\|`），`<br>` 在表格单元格内会先被 GFM 归一化为换行而把表格行劈成两段，代码中的 `missing_delimiter` reason 与文档/发布说明中的 `missing_delimiter_row` 漂移，且自定义小 `max_block_markdown` profile 下折叠逻辑会按空行切开围栏代码块、留下孤立闭合围栏。`v1.2.2` 以小版本补丁收口这些数据损坏与契约漂移，补齐幂等性与跨阶段性质测试，并保持公共 API、`FEISHU_CARD_V2_PROFILE`、7 个 CLI、14 个 MCP 工具、默认 `ok: true` / exit `0` 与 `--strict` 语义及零新增依赖不变。

### 目的 → 基于该目的修改了什么（What）

- **表格行告警改为非破坏性**：`normalizeTables` 对列数与表头不一致的数据行只发出 `MALFORMED_TABLE` 告警，不再因列数不匹配补列、合并或重写单元格，保留 `\|` 转义与单元格边界（表格单元格内的 `<br>` 归一化仍按下述规则生效），渲染期由 `normalizeTableRow` 负责展示层归一化。
- **表格内 `<br>` 不再劈裂表格行**：`normalizeGfm` 先识别有效管道表格区域，表格单元格内的 `<br>`/`<br/>` 归一化为空格，表格外仍归一化为换行，确保表头、分隔行与数据行保持同一原生表格。
- **统一 `MALFORMED_TABLE` reason 契约**：新增并导出冻结的 `MALFORMED_TABLE_REASONS`，将缺分隔行的 reason 修正为 `missing_delimiter_row`，与 `docs/protocol.md` 及发布说明一致。
- **围栏感知的超大块折叠**：`foldOversizedBlocks` 仅在围栏代码块之外按空行分块并保留原始分隔字节，小 `max_block_markdown` profile 下围栏代码块（含内部空行）整体折叠为一个占位符，不再产生孤立围栏。
- **幂等性与跨阶段不变量测试**：新增 `test/markdown-pipeline-invariants.test.mjs`，覆盖文档 reason 契约、`normalizeMarkdownForCard` 幂等性、固定种子随机表格性质测试，以及 `resolveCardHeader → normalizeMarkdownForCard → buildPureReplyPayloads` 链路中转义管道、`<br>` 与畸形表格告警的行为；同步更新 `test/markdown-normalize.test.mjs` 的旧“修补”断言。
- **版本与发布文档收口**：版本号更新至 `1.2.2`，新增 `docs/releases/v1.2.2.md`，同步 `README.md`、`docs/QUICKSTART.md`、`docs/INTEGRATIONS.md`、`docs/AGENT-ONBOARDING.md`、`docs/release-process.md` 与相关版本守卫测试；跨卡片表格分页（表头重复/整表跨 chunk 保持）明确推迟至 `v1.3.0`。

## [1.2.1] - 2026-12-29

**本次发版的主要目的（Why）。** `v1.2.0` 完成了核心路径收敛与 OIDC 自动发布，但在真实回复卡片与 CLI 使用中，围栏代码块（`` ``` `` 与 `~~~`）内部仍会被规范化器误改，畸形管道表格（缺分隔行/列数不匹配/无数据行）、显式标题与首行 heading 不一致、多个顶级 `#` 标题、内联 `--text` 字面量 `\n` 以及超长无结构散文均会静默透传而缺少告警；同时 outbox 仍存在多通道 ID 校验与 webhook 2xx 后 checkpoint 保留的边界问题。`v1.2.1` 以零静默 warnings 与 CommonMark 围栏隔离为主线完成补丁收口，保持全部既有公共 API、`FEISHU_CARD_V2_PROFILE` schema、默认 `ok: true` / exit `0` 与 `--strict` 语义不变，零新增依赖。

### 目的 → 基于该目的修改了什么（What）

- **围栏隔离基础（`#189`，PR-1）**：新增零依赖 `src/internal/markdown-fence.mjs`（`matchOpeningFence`/`isClosingFence`，兼容 CRLF），由 `src/markdown-normalize.mjs` 与 `src/reply/markdown.mjs` 共用并保持同名 re-export；在 `normalizeBacktickedUrls`、`normalizeExternalImages`、`normalizeGfm`、`normalizeTables`、`foldLongReplyBlocks`、`containsFoldedPlaceholder` 中统一按围栏隔离，围栏内原样保留。
- **表格形状告警（`#196`，PR-2）**：`WarningsSink` 改为按 `(code, reason)` 去重并支持自定义 `suggestion`；`normalizeTables` 接入 `parseDelimiterRow(next, headerCells.length)`、统一单列边界，收紧启发式误报并在围栏外非破坏性上报 `missing_data_rows`、`delimiter_column_mismatch`、`missing_delimiter_row`（不做猜测性自动补全）。
- **标题契约告警（`#197`，PR-3）**：`resolveCardHeader` 增加围栏外 ATX 扫描，非阻断输出 `TITLE_HEADING_MISMATCH` 与 `MULTIPLE_H1_HEADINGS`（正文原样保留）。
- **CLI 内联字面量换行告警（`#190`，PR-4）**：`src/reply-cli.mjs` 新增 `detectInlineLiteralEscapedNewline(opts, text)`，仅对内联 `--text` 的奇数反斜杠 `\n`/`\r\n` 输出 `LITERAL_ESCAPED_NEWLINE`（dry-run 与 live 路径均并入 `result.warnings` 并沿用 stderr 输出，不反转义正文），更新 `REPLY_USAGE` 推荐 `--text-file` / stdin `-`。
- **长无结构 Markdown 可读性告警（`#200`，PR-5）**：导出常量 `REPLY_UNSTRUCTURED_WARN_CHARS = 1800`（不修改 `FEISHU_CARD_V2_PROFILE`），在折叠完成后对围栏外无结构长散文输出 `LONG_UNSTRUCTURED_MARKDOWN`（跳过代码块、折叠占位符、标题、列表、表格、引用与分隔线）。
- **Outbox 多通道与 checkpoint 修复（`#185`、`#187`）**：在 `src/internal/identifiers.mjs` 抽出跨通道 `isValidOutboundMessageId` 并透传 `validateApproverId`；在 defer/fail/replacePending 路径单调保留 2xx 后的 `webhookDeliveredAt` checkpoint。
- **文档与发版规范收口（PR-6）**：更新 `docs/protocol.md`（完整新告警码矩阵与覆盖边界）、用户文档版本号至 `1.2.1`，新增 `docs/releases/v1.2.1.md`；首个采用 `release/v1.2.1` 隔离分支 + `backport.yml` 自动回流流程发布的补丁版本。

## [1.2.0] - 2026-12-28

**本次发版的主要目的（Why）。** `v1.1.0` 完成了 Wave 3.6 入站控制与单步闭环契约，但随着真实场景与规模增长，仓库积累了模块耦合、循环依赖、事件循环同步阻塞、无限增长的归档目录以及多处安全与一致性隐患；同时，在启动跨 IM 通道能力之前，需要先收敛核心运行时路径并确立自动化 CI/OIDC 发布基线。`v1.2.0`（「运行时稳定性与核心路径收敛」）聚合 `v1.1.0` 以来的全部 126 个提交（含收口 PR `#176`–`#183`），在保持公共 API 与 7 个 CLI / 14 个 MCP 工具向后兼容的前提下完成系统级治理。

### 目的 → 基于该目的修改了什么（What）

- **运行时稳定性与事件循环防阻塞（`#183`、`#180`、`#106`、`#132`、`#159`）**：
  - `outbox-store` 引入默认 7 天归档墓碑保留期（`AGENT_OUTBOX_TOMBSTONE_RETENTION_MS` / `FEISHU_OUTBOX_TOMBSTONE_RETENTION_MS`）、stat 校验 `.archive-summary.json`、增量热索引与 `writeFileAtomicAsync`（`#183`）；
  - `hitl-store` 新增异步 `maintainAsync()` 并接入 bridge 维护定时器（带重入保护与同步回退），消除近秒级同步阻塞（`#180`）；
  - 移除 `Atomics.wait` 阻塞，引入合并 `fs.watch` 等待代理与桥接优雅停机 / `AbortSignal` 传播（`#106`、`#132`、`#159`）。
- **核心路径可扩展性与局部状态收敛（`#182`、`#177`、`#89`、`#118`、`#137`、`#164`、`#167`、`#169`）**：
  - `hitl-store` 新增分片 `messages/` 二级索引与纯读 `findRequestIdByMessageId`，消除 `context-hint` 的 256 分片全量扫描（`#182`）；
  - `feed-dedup` 在 `decide()` 中支持默认开启的 `autoCompact` 自动压缩修订并消除重复 publish 扫描（`#177`）；
  - 完成 `hitl-store` 分片、定向查询、`outbox` 归档墓碑分区/异步 CAS/并发排空池、`inbox` 活跃/终态分离与媒体异步 I/O 池。
- **架构模块化与跨 IM 抽象底座（`#179`、`#181`、`#178`、`#171`、`#174`、`#131`、`#165`、`#170`、`#175`）**：
  - 消除全部循环依赖并强制分层矩阵检查（`check:arch`）；拆分 `mcp`、`templates`/`BaseDecisionTemplate`、`cli`、`reply`/`bridge`、`hitl-store`/`inbound-inbox`、`decision-delivery`/`config` 子模块并保持稳定 Facade；
  - 将 `decision-delivery` 反转至 `ChannelAdapter` 之上，新增 `CHANNEL_OPTIONAL_METHODS` 并透传 `validateApproverId`，为跨 IM 通道铺平契约底座（`#171`、`#174`）；
  - 统一 `import.meta.dirname`/`import.meta.filename`（`#179`）、集中标识正则与谓词至 `src/internal/identifiers.mjs`（`#181`）、统一卡片 URL 与 `escapeRejectedLabel` 清理器并消除反引号漂移（`#178`）。
- **正确性、并发与安全加固（`#90`、`#91`、`#93`、`#94`、`#114`、`#130`、`#148`、`#149`、`#154`、`#155`、`#158`、`#168`）**：
  - 零依赖脱敏模块 `secret-scrub`、fail-closed `check-leaks`、MCP 运行时路径逃逸防护、Card 2.0 Markdown 转义、入站未授权事件先鉴权再进 DedupeCache、审计日志 `0o600` 与轮转 fencing；
  - 修复 outbox 2xx 后 checkpoint 丢失与 `card_patch` 单调版本守卫、active lease 优先于 `expires_at`、`wait broker` LRU 回收、`feed-dedup` 与 `inbound-inbox` 有界 CAS 自愈。
- **CI / 发布门禁 / OIDC 工具链治理（`#162`、`#176`、`#115`、`#117`、`#151`、`#153`、`#157`）**：
  - 启用 Biome `--error-on-warnings`（已清零全部 176 条 warnings）与 TypeScript JSDoc 静态检查（`#117`、`#162`）；
  - `release-gate` `unit-tests` 阶段新增有界 TAP/spec 失败诊断输出（`#176`）与 `--offline` 参数（`#151`）；
  - 启用 Node 22–26 测试矩阵、pre-release tag 分流以及 Node 24 OIDC Trusted Publishing（`--provenance`）。

## [1.1.0] - 2026-12-23

**本次发版的主要目的（Why）。** `v1.0.0` 已冻结了可靠的出站卡片与持久入站队列基线，但用户撤回消息后仍在途/待投递的记录无法被阻止，追问无法显式关联到既有批次，`steer` 类打断缺少加速且会与普通队列争抢，卡片送达、表情收尾与入站 ACK 仍需多次调用并存在 `in_flight` 竞态；同时，飞书扫码预填应用配置的能力边界需要如实收口。`v1.1.0` 以纯增量方式补齐 Wave 3.6（`INB-001`/`INB-002`/`INB-003`）、S2 优先级调度与 Layer ② 单步卡片闭环，保持冻结的 7 个 bin、14 个 MCP 工具、既有标志/退出码与单向记录兼容，不新增运行时依赖，也不发布未经验证的自动入驻命令。

### 目的 → 基于该目的修改了什么（What）

- **入站撤回与状态机（`INB-001`）**：桥接长连接注册官方 `im.message.recalled_v1` 事件并仅做本地状态协调（不拉取/转发内容）；持久入站队列新增终态 `recalled` 与 `recalled_at`/`recall_type`/`recalled_after_dispatch`/`recall_source` 字段，按不可变修订 CAS 处理 `received`/`in_flight`/`dispatched`/`acked`/`dead_letter` 全状态转移与幂等重复事件，撤回记录不再被 claim/peek/requeue/tick/重试/补扫/富化复活；`status()`、`ackInboundMessages` 与 MCP `ack_inbound_messages` 新增 `recalled` 桶（CLI `inbox ack` 输出仍按既有形状省略该桶）。
- **出站撤回（`INB-001`）**：新增库函数与统一 CLI 子命令 `agent-lark-ui recall --message-id <id> [--json] [--env-file <path>]`，仅调用一次 `im.message.delete`、不调用 `im.message.update`、不改动 HITL 请求存储，失败返回扁平脱敏的 `FEISHU_API_ERROR`，退出码 `0`/`1`/`2` 清晰区分；无新增 bin 或 MCP 工具。
- **追问追加关联（`INB-002`）**：保持既有待处理合并、批次标识与幂等键公式不变；新批次在同一会话、同一非空 `root_id` 下可附带顶层 `append_of: { batch_id, message_ids, root_id }` 指向最近一个非撤回的既有批次，并随记录与 `peek_inbound_inbox`/`claim_inbound_batch` 返回，适配器仅在前向载荷存在时显式转发 `append_of` 与 `context_hint`；撤回导致的批次重派生只在投递前发生，已投递批次永不改写。不虚构编辑事件，不订阅 `im.message.updated_v1`。
- **投递意图、Early Flush 与优先级出队（`INB-003` + S2）**：`context_hint` 确定性新增第四个字段 `delivery_intent: 'steer' | 'queue'`（默认 `queue`；显式 @、匹配的 `related_request_id`、`/steer`、`!steer`、`/stop` 判定为 `steer`），既有字段与默认值不变；`AGENT_LARK_INBOUND_EARLY_FLUSH`（默认开启）使 `steer` 跳过合并等待窗口，`AGENT_LARK_INBOUND_APPEND_MERGE`（默认开启）控制 `append_of`；共享比较器按既有 steer 批次 → 新 steer 批次 → 既有 queue 批次 → 新 queue 批次确定性出队，预览与认领一致，认领仍为租约全有或全无，绝不抢占或重键在途批次。
- **Layer ② 单步交付与确认**：新增共享 `src/inbound-ack.mjs` 与 `agent-lark-send --ack-message-id <id> [--ack-lease-id <lease>] [--no-reaction]`，先只读预检（`ensureDir:false`、epoch-ms 时钟、对 `in_flight` 最多 2000 ms 的有界等待，不写盘），卡片发送与存储回读成功后才最后 ACK，再执行最佳努力的表情收尾；已 `acked` 目标幂等短路且不重复发卡，失败/抑制/dry-run 不 ACK；发送后 ACK 失败保持卡片已送达（退出 0）并以 `ack.ok:false` + `INBOUND_ACK_FAILED` 警告显式暴露。MCP `send_decision_card` 关闭 schema 仅新增可选 `ack_message_id`（≤256）与 `ack_lease_id`（≤128），工具总数保持 14；`agent-lark-reply` 新增 `--lease-id` 并有界等待/识别 `in_flight` 撤回标注，修复 v1.0.0 回复自动 ACK 竞态。
- **入驻能力研究边界（D2 默认仅研究）**：文档如实记录 SDK `registerApp`/`addons` 只能预填公开权限/事件/回调且依赖平台灰度、不能设置长连接/请求地址/加密等敏感项、也不能替代发布审核的结论；不发布 `agent-lark-ui onboard` 命令或二维码模块，手册保留手工控制台步骤与残余清单。权限模板 JSON 保持不变。
- **仓库文档收口（PR #48）**：归档此前已完成的规格胶囊、将本地内部设计基线收编入库并清理过期索引引用；`docs/card-previews.md` 按 v1.0.0 渲染器重新生成（同步默认 `allow_input: false` 与表格/回复卡输出）。
- **文档、兼容性与发版收口**：更新 `README.md`、`docs/QUICKSTART.md`、`docs/INTEGRATIONS.md`、`docs/AGENT-ONBOARDING.md`、`docs/protocol.md`、`.env.example` 与技能文档；明确单向兼容与降级流程（v1.1 读取 v1.0 记录；1.0 读取器不识别新 `recalled` 状态，需静默写入、导出/删除记录后在干净收件箱上回退）；版本号统一为 `1.1.0`，tarball 排除 `docs/releases/v1.1.0.md`；归档已完成规格胶囊并新增 [`docs/releases/v1.1.0.md`](docs/releases/v1.1.0.md) 记录双时区测试、tarball 清单、负向不变量兑现与待主人真租户验证清单。S1/S3 与 `--reply-to` 仍为显式非目标。

## [1.0.0] - 2026-12-21

**本次发版的主要目的（Why）。** 将 `v0.9.2` 已验证的运行时能力通过完整的
发布门禁（C1–C10）固化并首次发布到 npm registry：统一版本为 `1.0.0`，
补全 tarball 元数据与离线安装验证、CLI/MCP/Codex 隔离端到端验证与真实
租户签字，确保 `npm install -g agent-lark-ui` 可复现安装；本次不新增运行时
功能（Wave 3.6 的 INB-001/002/003 延后，不在本版本范围）。

### 目的 → 基于该目的修改了什么（What）

- 版本统一：`package.json`、`package-lock.json`、`MCP_SERVER_VERSION` 与
  全部 7 个 bin `--version`、MCP `serverInfo.version`、HTTP `User-Agent`
  统一为 `1.0.0`，并新增 `check:version` 守卫。
- 发布门禁：新增 C1–C10 门禁脚本（`scripts/release-gate/run-gate.mjs`）
  与 `check:tarball` / `check:links` / `gate:release`，覆盖 tarball 卫生、
  版本一致性、文档链接与内部词汇隔离、干净 `/tmp` 安装、离线冒烟、
  CLI onboarding、MCP stdio、隔离 `CODEX_HOME`、人工签字证据与零宿主污染。
- 文档：README/QUICKSTART/INTEGRATIONS/AGENT-ONBOARDING 切换为 npm registry
  安装（tarball 保留为回退），新增 `docs/releases/v1.0.0.md` 与
  `docs/release-process.md`。
- 详细验证日志、双时区测试结果、tarball 清单与 C1–C10 证据矩阵见
  [`docs/releases/v1.0.0.md`](docs/releases/v1.0.0.md)。

## [0.9.2] - 2026-12-21

**本次发版的主要目的（Why）。** `v0.9.1` 解决了入站消息的持久化与端到端确认，但一个新用户或新接入的 Agent 仍要自己拼凑安装文档、权限范围与配置文件，缺少可验证的上手路径；卡片点击的本地闭环仍依赖 Webhook；同时错误脱敏、投递语义、并发一致性、统一渲染通道与移动端卡片/表格自适应也缺少一次统一收口。`v0.9.2` 是 `v1.0.0` 之前三波（Wave 1–3）工作的合并发版：让 onboarding 文档、权限模板、统一 `agent-lark-ui` CLI 与无 Webhook 本地 HITL 闭环开箱可用，并完成架构冻结、可靠性/安全加固与 UX-007 自适应默认值。本版本仍是 patch 版本，不引入破坏性变更；发版准备本身只修改版本元数据、发布文档与已归档规格。

### 目的 → 基于该目的修改了什么（What）

#### 1. Wave 1 — 面向新用户与 Agent 的开箱即用文档与权限模板（PR #29 / #30）

**目的。** 降低首次接入成本，让人类与 Agent 都能在不泄露凭据、不未确认就发送消息的前提下完成安装、权限配置、试运行与排障。

**改动。**

- 重写 `README.md`，新增 `docs/QUICKSTART.md`、`docs/INTEGRATIONS.md` 与 `docs/AGENT-ONBOARDING.md`，覆盖安装/升级/卸载、飞书应用与权限、`chmod 600` 的 env 文件、`--dry-run` 离线验证、MCP 客户端（Codex / Claude Code / Cursor）接入与排障，并保留诚实的“当前限制”说明。
- 新增最小权限模板 `docs/permissions/feishu-minimal-send.json`（`im:message:send_as_bot`）与完整桥接模板 `docs/permissions/feishu-full-bridge.json`（8 个 scope）及对照表。
- `package.json#files` 纳入 `.env.example`；新增零依赖文档守护脚本 `scripts/user-docs-onboarding-guard.mjs` 与 `npm run check:docs-onboarding`（R1–R7 共 22 条规则，检查 7 个文件），并配套 47 个守护测试。
- 登记 Phase 0 规格胶囊 `onboarding-docs-and-packaging`（PR #29）。

#### 2. Wave 2 — 统一 `agent-lark-ui` CLI 与无 Webhook 本地 HITL 闭环（PR #31 / #32 / #33）

**目的。** 把散落在多个 bin 的配置、诊断与接入流程收敛为一个统一入口，并让卡片点击在没有任何 Webhook 的本地环境中也能完成闭环。

**改动。**

- 新增统一入口 `agent-lark-ui`（`init` / `doctor` / `setup` / `send` / `reply` / `bridge` / `mcp` / `help`；`inbox` 子命令由 Wave 3 Slice 1 的 PR #35 新增）与第七个 bin；全部 7 个 bin 支持动态 `--version` / `-v`（读取 `package.json`）和 `--env-file`。
- 统一 env 文件解析顺序（`--env-file` → `AGENT_ENV_FILE` → `FEISHU_ENV_FILE` → `FEISHU_BRIDGE_ENV_FILE` → `<cwd>/.env` → `<package-root>/.env`；非空进程环境变量优先）与 `AGENT_HITL_STORE` 解析；支持 `FEISHU_CHAT_ID` / `LARK_CHAT_ID` 作为默认 chat id（显式 `--chat-id` / `chat_id` 始终优先）。
- 新增 `agent-lark-ui init`（原子写入 `0600` env 文件）、只读且不回显秘密的 `doctor`、以及 `setup --client codex|claude|cursor`（预览、合并 MCP 客户端配置、可选安装 skill）。
- 新增纯本地 MCP 工具 `wait_for_decision`（总计 11 个 MCP 工具）与 `agent-lark-bridge --local-hitl`（或 `AGENT_HITL_LOCAL_ONLY=1`）：卡片点击直接提交到本地共享存储，无需 `AGENT_WEBHOOK_URL`；新增可选 `FEISHU_DOMAIN=feishu|lark`（默认 `feishu` → `open.feishu.cn`；`lark` → `open.larksuite.com`）。
- 登记 Phase 0 规格胶囊 `cli-onboarding-and-local-hitl`（PR #31）。

#### 3. Wave 3 — 架构收口、UX-007 移动端自适应与可靠性/安全加固（PR #34 / #35 / #38）

**目的。** 在功能扩张后冻结架构边界，统一错误脱敏、投递语义、卡片渲染通道与移动端自适应规则，并消除并发、重试与输入异常场景下的可靠性风险。

**改动。**

- **错误与日志安全**：新增 `src/error-redact.mjs`（封闭字段白名单 `{name,message,status,code,feishu_code}`、消息截断 500 字符、Bearer/Authorization/token/secret/已配置密钥脱敏）；入站投递与死信日志结构化（`inbound_dispatch` / `inbound_dead_letter`）；Webhook `User-Agent` 动态读取包版本；HITL store 并发 bind 收敛，不丢失处理中记录与终态。
- **Pull/Ack 与本地队列**：新增共享租约 inbox 消费者、`agent-lark-ui inbox pull|ack` 与三个 MCP inbox 工具（`peek_inbound_inbox` / `claim_inbound_batch` / `ack_inbound_messages`），MCP 工具总数达到 14；修订保留默认每个记录最新 2 份（活动租约延后清理）；网关保持 Doorbell 语义，`Idempotency-Key` 与 `batch_id` 不轮换。
- **上下文与主题批处理**：入站 payload 与 inbox 记录附带确定性 `context_hint`（`has_explicit_mention`、`thread_root_id`、`related_request_id`）；可选 `AGENT_LARK_INBOUND_BATCH_BY_ROOT=true` 按线程根分区 bridge dispatch 与 inbox peek/claim（默认 `false` 保持聊天级批处理，ACK 仍按 `message_id`）。
- **统一 L4 pipeline**：新增 `src/l4-pipeline.mjs`，对内置模板、外部模板与原始 block 表面执行统一的 validate → compose → render/fold → budget → Card 2.0 装配；每阶段从 `FEISHU_CARD_V2_PROFILE` 读取限制，异常降级为合法 fallback 元素并产生 `L4_PIPELINE_FALLBACK` 警告，不向上抛出。
- **UX-007 移动端自适应默认值**：Card 2.0 默认配置 `{ width_mode: 'fill', update_multi: true }`（不使用 `wide_screen_mode`）；原生表格默认 `row_height: 'auto'`、`row_max_height: '120px'`，按内容加权分配整数百分比列宽，超过 120 视觉宽度或 4 行（含代码围栏）的单元格走 `kv_cards`；图片 `scale_type: 'fit_horizontal'`；`metric_row` 加权列分配；长回复按 2048 字节折叠代码/附录块（`LONG_REPLY_BLOCK_FOLDED`）并按 28,672 字节安全分块。
- **MCP `feed_dedup`**：`send_decision_card` 支持显式 live-only 的 `feed_dedup`（省略时响应与磁盘写入不变；`dry_run: true` 或非法形状在编译/写盘前拒绝；抑制/合并返回 `FEED_SUPPRESSED` / `FEED_COALESCED` 警告，不含 `message_id` 且不持久化 HITL 记录）。
- 登记 Phase 0 规格胶囊 `wave3-v092-architecture-freeze-and-reliability`（PR #34）。

#### 4. 归档与版本治理

**目的。** 归档已完成规格胶囊，保持活跃规格目录干净，并把包版本与用户文档中的当前版本标识统一到 `0.9.2`。

**改动。**

- 将三个已完成胶囊 `onboarding-docs-and-packaging`、`cli-onboarding-and-local-hitl`、`wave3-v092-architecture-freeze-and-reliability` 以 `git mv` 原样归档到 `specs/archive/`：18 个文件全部为 100% 纯 `R100` 重命名；`specs/features/` 仅保留 `.gitkeep`。
- `package.json`、`package-lock.json` 根版本条目与 `src/mcp-server.mjs` 的 `MCP_SERVER_VERSION` 更新为 `0.9.2`；同步版本断言与用户文档中的当前版本/tag tarball 标识；补齐 `package-lock.json` 中 Wave 2 新增的 `agent-lark-ui` bin 条目以与 `package.json` 一致。
- 本版本无依赖变更（唯一运行时依赖仍为 `@larksuiteoapi/node-sdk ^1.46.0`，无 devDependencies），不创建 tag、不发布 npm、不修改历史 changelog 或历史发布说明。

完整的 PR/commit 清单、规格归档校验、兼容性与验证记录见 [`docs/releases/v0.9.2.md`](docs/releases/v0.9.2.md)。发版说明（Release notes）：[`docs/releases/v0.9.2.md`](docs/releases/v0.9.2.md)。

## [0.9.1] — 2026-12-20

**Why v0.9.1 exists.** `v0.9.0` hardened the outbound card pipeline, but the
inbound leg was still a fire-and-forget synchronous webhook forward inside
the WebSocket event handler. A downstream webhook that returned HTTP 200
without the agent ever acting on the message looked identical to a real
delivery (false 200); a crash or process restart between Feishu delivery and
the webhook POST lost the message, and concurrent bursts could collide with
no durable trace on disk; a user pasting ten messages produced ten sequential
webhook calls instead of one batch; and WebSocket-missed
`im.message.receive_v1` pushes had no reconciliation path. `v0.9.1` makes
inbound delivery durable and end-to-end acknowledged — a zero-dependency
local inbox with `linkSync` CAS, a persist-first raw event plus background
enrichment, coalesced per-chat batches, single-flight dispatch with stable
per-payload idempotency keys (and a fresh key after a partial ACK), explicit
E2E ACK from `agent-lark-reply`, and a per-chat watermark reconciliation
sweep behind the same inbound security gates — while clearing PR #24's
non-blocking P2 in `capBlocksAtSchemaLimit`. Every surface is strictly
opt-in: with `AGENT_LARK_INBOUND_INBOX_DIR` unset, the inbound path is
byte-for-byte unchanged. The release-prep change itself touches only version
metadata, release documentation, and the spec capsule archive; no runtime
behavior is changed.

### Reliable inbound delivery (Phase 0 spec #26, Slice 1 #27)

**Why → What.**

- **Zero-dependency durable local inbox (`src/inbound-inbox.mjs`)**: no
  SQLite, no native dependency, no new npm package — only `node:fs`,
  `node:path` and `node:crypto`. Records live as immutable hash-named
  revisions (`i-<sha256_hex(canonicalJSON([message_id]))>.r<NNNNNN>.json`,
  mode `0600`, directory `0700`) published by temp write + `fsync` +
  `linkSync` CAS with a mandatory post-link re-scan; `renameSync` is never
  used, so concurrent writers can never silently clobber each other (the
  loser gets `{ ok: false, conflict: true }`, never a lost update).
  Per-chat cursors live under `watermarks/<sha256_hex(chat_id)>.json`;
  records are capped at `INBOUND_MAX_RECORD_BYTES` (256 000 bytes) with
  bounded retention GC and orphan temp reclamation.
- **Lease state machine (`received` → `in_flight` → `dispatched` → `acked`,
  terminal `dead_letter`)**: `enqueue` is idempotent by `message_id`;
  `claimBatch` takes a fenced lease (`in_flight`), `markDispatched` runs
  only after the webhook POST returns 2xx (a crash between claim and POST
  leaves `in_flight`, recovered by lease expiry — never a false "sent"),
  non-2xx releases the claim back to `received`, and `ack` is idempotent.
  A record still `dispatched` past `AGENT_LARK_INBOUND_ACK_TIMEOUT_MS` moves
  through the explicit `requeueUnacked` transition with capped backoff; once
  `attempts > max_retries` it becomes terminal `dead_letter` with a scrubbed
  error. Delivery transitions through `linkSync` CAS; illegal transitions
  throw `INBOX_INVALID_TRANSITION`; every timestamp comes from an injected
  clock and pure reads never write.
- **Whole-envelope secret scrubbing**: `createInboundInbox` requires a
  scrubber (`INBOX_SCRUBBER_REQUIRED` otherwise) and applies it to the
  entire serialized record before every write, so the webhook URL, app
  secret and app id never land in an inbox file; oversized or corrupt
  records fail closed (`INBOX_RECORD_TOO_LARGE`, `INBOX_CORRUPT`).
- **Persist-first raw event + three-phase background enrichment**: after
  every existing inbound security gate passes, the bridge persists the RAW
  event (`raw_content` + `mentions`, `enrichment: 'pending'`) and returns
  `{ status: 'persisted' }` immediately with no network call inside the
  handler. `merge_forward` expansion and image download then run under a
  separate fenced enrichment lease (`pending` → `claimed` → `done` |
  `failed`): transient failures retry up to `max_retries`, terminal
  failures still dispatch with the raw text and a scrubbed failure note,
  and a claimed lease whose owner crashes is re-claimed on the next tick.
- **Coalesced batching + batch payload on both adapters**: rapid messages in
  one chat inside `AGENT_LARK_INBOUND_COALESCE_MS` (default 1 500 ms; `0`
  disables coalescing) merge into ONE webhook payload carrying
  `messages: [...]` alongside the backward-compatible top-level
  first-message fields; windows are per chat. The `generic` adapter carries
  `messages` unchanged; `orca-inbound` now preserves `messages[]` verbatim
  instead of dropping it during its field-by-field rebuild.
- **Single-flight dispatch + per-payload `Idempotency-Key`**: one in-flight
  batch per `chat_id` (chat B is never blocked by chat A's slow webhook) and
  the inbox owns retries (`maxRetries: 0` on the underlying
  `forwardWebhook`) so record `attempts` match actual POSTs 1:1.
  `batch_id = sha256(canonicalJSON([chat_id, ...sorted message_ids]))`
  yields `Idempotency-Key: inbound:<batch_id>`; a full-batch retry keeps the
  same key, while a partially-ACKed batch re-queues only its remaining
  unacked subset and derives a fresh key for that exact smaller payload —
  a key is never reused for changed membership. HTTP 200 leaves records
  `dispatched`, never `acked`.
- **End-to-end ACK surfaces**: `ackInboundMessages({ inbox, messageIds })`
  returns the full envelope (`acked`, `already_acked`, `received`,
  `dead_letter`, `unknown`, `errors`) with every id in exactly one bucket and
  an idempotent-success `ok`; `agent-lark-reply --ack-message-id <om_...>`
  acks without sending; `--message-id` delivery auto-acks that exact message
  when the inbox is configured (best-effort, never fails the reply;
  `--dry-run` never acks); `--ack-message-id` is mutually exclusive with
  send targets and `--dry-run`, and exits 2 with `INBOX_NOT_CONFIGURED`
  when the inbox is unset.
- **Watermark reconciliation sweep**: startup, WebSocket reconnect and
  interval sweeps call read-only `im.message.list` with per-chat cursors,
  a bounded first-cursor bootstrap look-back, and bounded paging (repeated
  `page_token` or page failure aborts that chat without advancing its
  cursor). Chat discovery is the union of the chat allowlist and persisted
  inbox chat ids. Recovered items are normalized to the WS event shape with
  their real `mentions` and re-enter the identical shared gate sequence —
  bot self-filter, empty-allowlist fail-closed, sender/chat allowlists,
  group mention, dedup. The shared mention gate bypasses only for explicit
  `chat_type === 'p2p'`; unknown `chat_type` is treated like a group and
  requires a real bot mention (fail-closed). The cursor advances only after
  that chat's enqueues succeed.
- **Backward compatibility and public surface**: with
  `AGENT_LARK_INBOUND_INBOX_DIR` unset, the bridge handler, payload shape,
  webhook call pattern and timing are unchanged. `src/index.mjs` re-exports
  `createInboundInbox`, `ackInboundMessages`, `InboundInboxError` and
  `INBOUND_MAX_RECORD_BYTES` additively. The eight
  `AGENT_LARK_INBOUND_*` keys are documented in `.env.example` and
  `README.md`.

### PR #24 non-blocking P2 cleanup

**Why → What.**

- **`src/ui-composer.mjs` `capBlocksAtSchemaLimit`**: on a `>64`-block
  overflow, non-markdown blocks (`image`, `table`, `metric_row`,
  `review_bug_matrix`, `checklist`, `diff_summary`) are preserved verbatim
  in input order instead of being silently dropped; the slot budget
  reserves both the merged collapsible and the `actions` block, keeps the
  total ≤ `MAX_BLOCKS` (64), emits the merged collapsible only when the
  overflow contains markdown, and always leaves `actions` last. When the
  non-markdown set alone exceeds the 62-slot budget, the composer fails
  closed with `CAP_OVERFLOW_NON_MARKDOWN` rather than truncating evidence.
  `validateBlocks` stays true.

### Release packaging and capsule archive

- **Pure R100 spec capsule archive.** Moved
  `specs/features/reliable-inbound-delivery/` to
  `specs/archive/reliable-inbound-delivery/` with `git mv`: all six files
  (`00-context.md`, `01-decisions.md`, `02-design.md`, `03-tasks.md`,
  `04-contract.md`, `05-evidence.md`) are byte-identical renames.
  `specs/archive/reliable-inbound-delivery/04-contract.md` keeps raw SHA-256
  `27e04669ee104723cdfa2a616de62314d078f23a768caff85af5334d641d421e`.
- **Active features directory.** `specs/features/` remains tracked and
  contains only `.gitkeep`.
- **Version bump.** `package.json`, the root entries in `package-lock.json`,
  and `MCP_SERVER_VERSION` in `src/mcp-server.mjs` now report `0.9.1`; version
  assertions in `test/security-external-template.test.mjs` were aligned.
- **No side effects.** No dependency changes (sole runtime dependency
  `@larksuiteoapi/node-sdk ^1.46.0`, no devDependencies), no runtime changes
  in release prep, no tags, no GitHub Release, and no changes to live
  services, environment files, or host registries.

## [0.9.0] — 2026-12-20

**Why v0.9.0 exists.** `v0.8.0` made the agent–human loop durable and
measurable, but the cards themselves were still hand-assembled: agents had to
guess whether Feishu's Card 2.0 limits (28 672 card bytes, 200 elements, five
native-table columns) would hold, oversized Markdown silently overflowed or
truncated, `...` code spans hid bare URLs from autolinking, and wide tables
fell back without telling the caller. Inbound, a `merge_forward` container
arrived as one opaque blob, hiding the real conversation behind it. `v0.9.0`
makes the card pipeline capability-aware and the composer deterministic —
one declarative capability profile with a budget guard that preserves buttons
by degrading content instead, four new safe semantic block types, non-blocking
Markdown normalization with structured `warnings[]`, a rule-based UI Composer
with a pluggable `ComposerAdapter` seam, and `merge_forward` auto-expansion
behind fail-closed gates. The release-prep change itself touches only version
metadata, release documentation, and the spec capsule archive; no runtime
behavior, store logic, template logic, or card rendering logic is changed.

### M2 Compositional UI Runtime (Phase 0 spec #21, Slice 1 #22, Slice 2 #24)

**Why → What.**

- **Declarative capability profile** (`src/im-capability.mjs`): the
  `FEISHU_CARD_V2_PROFILE` freezes Feishu Card 2.0 limits — `card_byte_limit`
  28 672, `element_limit` 200, `native_table_max_columns` 5,
  `native_table_max_rows` 100, `max_block_markdown` 20 000, `max_blocks` 64,
  `max_block_depth` 2 — as a data-driven profile that renderers read instead
  of scattering constants.
- **Budget-aware button-preservation guard** (`src/card-budget.mjs`):
  `measureCardBudget` / `fitsCardBudget` measure the real card (header, config
  and wrapper envelope included) and degrade on a deterministic ladder — fold
  appendices → degrade tables → strip code fences → shrink passive text —
  with a hard button-preservation invariant: action buttons survive every
  rung; an unfit path emits `CARD_BUDGET_UNFIT`.
- **UX-005 non-blocking Markdown normalization** (`src/markdown-normalize.mjs`,
  wired into `src/reply.mjs`): a thin normalizer emits six structured warnings
  — `BACKTICKED_URL`, `MALFORMED_TABLE`, `WIDE_TABLE_DEGRADED`,
  `EXTERNAL_IMAGE_UNSUPPORTED`, `GFM_NORMALIZED`, `OVERSIZED_BLOCK_FOLDED` —
  on every reply envelope while oversized blocks fold into collapsible panels
  at their placeholder position; normalization never blocks a send.
- **Four new safe semantic blocks** (`src/blocks.mjs`,
  `src/table-card.mjs`): `metric_row` (KPI values with tone + delta),
  `checklist`, `diff_summary` (key-file deltas), and `review_bug_matrix`
  (categories with auto-summed totals) extend the safe-blocks IR additively;
  the seven existing block types are untouched. Table-cell `lark_md` links
  reject `javascript:` / `data:` / `vbscript:` at cell level
  (`UNSAFE_CELL_LINK_REJECTED`).
- **Deterministic UI Composer** (`src/ui-composer.mjs`): `composeDecisionSurface`
  renders `compact` / `executive` / `detailed` layouts from pure rule tables —
  zero LLM calls, zero network, zero randomness, zero wall-clock reads in core.
- **Pluggable `ComposerAdapter` seam**: a narrow programmatic extension
  interface (sync/async) with a timeout guard (default 250 ms, `null` disables,
  hard cap 10 s), allowlist validation, and a byte-identical lossless fallback
  with exactly one non-blocking `COMPOSER_ADAPTER_FALLBACK` warning; an absent
  adapter is the normal path and emits zero warnings. No CLI flag and no MCP
  wire field expose arbitrary module loading — MCP carries
  `composer_adapter_name` (name string only, `UNKNOWN_COMPOSER_ADAPTER`
  fail-closed).
- **`pr-review` UX-006 integration** (`src/templates/pr-review.mjs`):
  `review_bug_matrix` + `review_links` are additive optional inputs;
  `layout_hint` rides the compile context (`compact` / `executive` /
  `detailed`); the budget guard is on by default; fair-share risk preservation
  keeps every risk item visible under tiny profiles.
- **CLI / MCP / Skill sync**: CLI gains exactly three flags — `--layout-hint`,
  `--capability-profile`, `--composer-timeout`; MCP `send_decision_card` gains
  `layout_hint` + `composer_adapter_name`; the public barrel re-exports
  additively; `SKILL.md` and drift-locked references stay in bounds.

### UX-003 Feishu `merge_forward` inbound auto-expansion (PR #23)

**Why → What.**

- **Post-security-gate expansion** (`src/merge-forward.mjs`): a `merge_forward`
  container is expanded via `im.message.get` only after every inbound security
  gate (sender/chat allowlists, group mention, dedup) passes — expansion
  never widens the trust boundary.
- **Recursive chronological pre-order DFS** rebuilds the tree from
  `upper_message_id` first (two-pass, so a parent appearing after its
  children still owns them), then visits children before siblings — visiting
  `[A, ContainerB, C]` yields `[A, B1, C]` and `maxMessages` selects the
  earliest leaves, never skipping a subtree.
- **Hard bounds**: `maxDepth` 3, `maxMessages` 50, `maxItemChars` 2000,
  `maxTotalChars` 12 000 (overridable via `AGENT_MERGE_FORWARD_MAX_*` config
  keys); `maxTotalChars` is strictly enforced on every branch, the truncation
  footer included, with surrogate-safe truncation and no lone surrogate halves.
- **Cycle protection and real timeouts**: a `fetched` set claims containers at
  fetch time (each fetched exactly once) and each DFS level carries its own
  copied `ancestors` set so ancestor cycles terminate; a real deadline guard
  (self-built promise + unref'd `setTimeout`, `AGENT_MERGE_FORWARD_TIMEOUT_MS`
  default 10 s) fails gracefully instead of hanging the webhook.
- **Fail-graceful fallback**: when expansion fails, the webhook still
  delivers, with the text replaced by the redacted, surrogate-safe
  `[merge_forward: 展开失败 — <reason>]` placeholder instead of the original
  message; failure reasons are secret-redacted then surrogate-safely truncated.

### Release packaging and capsule archive

- **Pure R100 spec capsule archive.** Moved
  `specs/features/compositional-ui-runtime/` to
  `specs/archive/compositional-ui-runtime/` with `git mv`: all six files
  (`00-context.md`, `01-decisions.md`, `02-design.md`, `03-tasks.md`,
  `04-contract.md`, `05-evidence.md`) are byte-identical renames.
  `specs/archive/compositional-ui-runtime/04-contract.md` keeps raw SHA-256
  `33a4fda07a70c3fe585f4e5329312af35ddd65237d1e900f9935cb6ea83d0a27`.
- **Active features directory.** `specs/features/` remains tracked and
  contains only `.gitkeep`.
- **Version bump.** `package.json`, the root entries in `package-lock.json`,
  and `MCP_SERVER_VERSION` in `src/mcp-server.mjs` now report `0.9.0`; version
  assertions in `test/security-external-template.test.mjs` were aligned.
- **No side effects.** No dependency changes (sole runtime dependency
  `@larksuiteoapi/node-sdk ^1.46.0`, no devDependencies), no tags, no GitHub
  Release, and no changes to live services, environment files, or host
  registries.

## [0.8.0] — 2026-12-19

**Why v0.8.0 exists.** Every Feishu delivery previously lived or died inside
one call: a webhook forward that threw lost the payload, a card patch without
a retry could leave a decision stuck half-patched, and there was no durable
record of what the loop actually did. At the same time, some decisions must be
decidable by exactly one named human (not anyone in the chat), and noisy
non-priority notifications can flood a chat. `v0.8.0` makes the agent–human
loop durable and measurable — a persistent lock-free outbox compensation queue
with a structured decision audit trail and metrics, a fail-closed card-level
approver allowlist, and a deterministic feed dedup/coalescing guard — while
keeping every feature strictly opt-in so unconfigured behavior stays
byte-for-byte identical to `v0.7.1`. The release-prep change itself touches
only version metadata, release documentation, and the spec capsule archive; no
runtime behavior, store logic, template logic, or card rendering logic is
changed.

### Reliability audit & governance (Slice 1)

**Why.** Every Feishu delivery previously lived or died inside one call: a
webhook forward that threw lost the payload, a card patch without a retry
could leave a decision stuck half-patched, and there was no durable record
of what the loop actually did. Slice 1 adds a persistent, lock-free
outbox compensation queue plus a structured decision audit trail with
metrics, so failures are retried and the loop becomes measurable.

- **Persistent lock-free outbox** (`src/outbox-store.mjs`): every webhook
  forward and card patch enqueues as an immutable revision file
  (`o-<hash>-rNNNNNN.json`) published by `wx` temp + `fsync` +
  `linkSync` CAS — zero lock files, zero `renameSync`; `enqueueUnique`
  is idempotent on the canonical SHA-256 tuple identity; `claimNext`
  increments `attempts` on claim and dead-letters at `max_attempts`;
  `--outbox-status` / `--outbox-drain` read and drain it.
- **Structured decision audit & metrics** (`src/audit-metrics.mjs`):
  opt-in JSONL audit log with HMAC-hashed actor identity, bounded
  rotation at 50 MB, strict salt precedence, and `reconcileFromStore`;
  `--metrics [--reconcile]` prints counts, closed-loop rate and latency
  percentiles. MCP gains the `get_decision_metrics` tool (read-only by
  default; an explicit `reconcile: true` may append missing audit records).

### Card-level authorization & feed dedup guard (v0.8.0, Slice 2)

**Why.** Some decisions must be decidable by exactly one named human
(not anyone in the chat), and noisy non-priority notifications can
flood a chat. Slice 2 adds a fail-closed card-level allowlist plus a
deterministic feed dedup/coalescing guard.

- **Card-level `allowed_approvers`** (`src/hitl-protocol.mjs`,
  `src/hitl-card.mjs`, `src/hitl-callback.mjs`): an optional
  `allowed_approvers` array of `ou_…` open_ids (max 32) attaches
  orthogonally post-compilation — CLI `--allowed-approvers`, MCP
  `send_decision_card.allowed_approvers`, and
  `sendDecisionRequest({ allowedApprovers })` all attach it before
  rendering/persistence; the 8 frozen template schemas stay untouched.
  Fail-closed callback enforcement rejects any actor not on the list
  with the fixed toast `仅指定审批人可操作此决策`, zero store writes, and
  exactly one `unauthorized_attempt` audit event (actor HMAC-hashed).
  Supersede semantics: every revision declares its own field; omitted
  reverts to open-chat approval (no silent inheritance).
- **Feed dedup/coalescing guard** (`src/feed-dedup.mjs`): optional
  `createFeedDedup` guard with a locked decide order — priority bypass
  (`approval`/`critical`) always sends, canonical key normalization
  (trim + NFC + case-sensitive, ALL C0/C1 controls including `\t` `\n`
  `\r` rejected), cooldown suppression, then chat-wide burst cap
  coalescing; atomic cross-process reservation via the same versioned
  `linkSync` CAS protocol — a shared per-chat revision file
  (`chat-<sha256>-rNNNNNN.json`) reserves one send slot for the whole
  chat BEFORE the key envelope publishes, so 4 concurrent processes
  with 4 different keys and `burstCapPerWindow: 1` yield exactly 1 send
  + 3 coalesces; snapshot-first compaction, and `FEED_SUPPRESSED` /
  `FEED_COALESCED` non-blocking `warnings[]` on every suppress/coalesce
  (`feed_suppressed` audit event emitted; CLI suppressed sends never
  claim "Sent" on stdout/log).
- **CLI feed semantics** (`src/decision-send.mjs`): the CLI
  `feedDedupKey` derives from real request semantics
  (`subject_id` + `request_id` + `kind`), NOT the bare chatId;
  `feedPriority` / `feedEventType` derive from `request.kind` so
  `kind === 'approval'` always bypasses; `--allowed-approvers` rejects
  empty segments like `ou_a,,ou_b`.
- **MCP `get_decision_metrics` hardening** (`src/mcp-server.mjs`):
  validates ALL arguments (`since`, `reconcile`) BEFORE any side effect —
  invalid args return `INVALID_TOOL_ARGUMENTS` with zero disk writes — and
  reads REAL outbox counts via a pure read-only
  `createOutboxStore({ readOnly: true }).status()` when
  `AGENT_OUTBOX_PATH` / `config.outboxPath` is configured.

## [0.7.1] — 2026-12-18

**Why v0.7.1 exists.** `agent-lark-ui` shipped three built-in scene
templates in `v0.7.0` (`pr-review`, `contract-change`, `tech-decision`),
but the operational middle of the agent–human loop still required agents
to hand-assemble raw `agent_hitl_v1` requests or stretch existing
templates into scenes they were not designed for. This minor release
completes the built-in PRD v2 business scene template set with the five
remaining templates — `execution-blocked`, `risk-authorization`,
`release-approval`, `info-request`, and `resource-coordination` — so
all eight built-in templates are first-class, externally shadowable
names are protected, Skill references stay drift-locked, and subject
binding fails closed when it overlaps a configured secret. The
release-prep change itself touches only package metadata, documentation,
and the spec capsule archive; no runtime behavior, store logic,
template logic, or card rendering logic is changed.

### Built-in high-urgency engineering operations scene templates (Slice 1)

**Why.** Operators needed pre-built approval cards for the three most
time-critical engineering operations — a blocked execution needing an unblock
plan, a high-impact production operation needing explicit risk authorization,
and a release needing gate verification plus rollback — without hand-assembling
raw `agent_hitl_v1` requests or Card JSON.

**What.**

- Added built-in `execution-blocked` (unblock plan comparison table over
  `retry_execution` / `switch_approach` / `escalate_manual` / `abort_operation`),
  `risk-authorization` (risk level, blast radius, rollback plan and compliance
  evidence over `approve_scoped` / `deny_operation` / `defer_decision`), and
  `release-approval` (verification gate table, breaking changes disclosure,
  rollout/rollback plans and acceptance evidence over `approve_release` /
  `hold_release` / `rollback_release`) single-source template modules with
  frozen `{ name, version: "1.0", description, validate, compile, getSchema }`,
  structured `MISSING_REQUIRED_EVIDENCE` / `INVALID_TEMPLATE_INPUT`
  self-healing diagnostics, Card 2.0 safe semantic blocks, and
  `allow_input: false` by default.
- Registry now exposes sorted `BUILTIN_TEMPLATE_NAMES` with all six built-ins
  (`contract-change`, `execution-blocked`, `pr-review`, `release-approval`,
  `risk-authorization`, `tech-decision`); external templates still fail closed
  with `TEMPLATE_NAME_CONFLICT` on any collision.
- CLI usage and MCP server guidance list all six built-ins; `--list-templates`,
  `--template <name> --schema` and dry-run compile work for the three new
  templates; MCP `list_decision_templates` descriptors gain the three new
  `source: builtin` entries.
- Added runtime-generated drift-locked references
  (`skills/agent-lark-ui/references/execution-blocked.json`,
  `risk-authorization.json`, `release-approval.json`) and `SKILL.md`
  progressive-disclosure sync, added
  `examples/execution-blocked-request.json` /
  `examples/risk-authorization-request.json` /
  `examples/release-approval-request.json`, and documented all three templates
  in `README.md` / `docs/protocol.md`.

### Built-in collaboration & coordination scene templates with 8-built-in registry (Slice 2)

**Why.** Operators needed pre-built approval cards for information-gathering
and cross-team resource-allocation decisions — the two most common collaboration
requests — without hand-assembling raw `agent_hitl_v1` requests or Card JSON,
and the built-in registry needed collision protection now that more names exist.

**What.**

- Added built-in `info-request` (question, missing context, usage purpose,
  existing info, default assumption and candidate choices over
  `choose_option_1` / `choose_option_2` / `reply_in_chat`) and
  `resource-coordination` (requested resource, owning team, urgency note,
  impact scope, allocation options comparison table and fallback plan over
  `approve_allocation` / `propose_alternative` / `defer_allocation`) with
  frozen `{ name, version: "1.0", description, validate, compile, getSchema }`,
  structured `MISSING_REQUIRED_EVIDENCE` / `INVALID_TEMPLATE_INPUT`
  self-healing diagnostics, Card 2.0 safe semantic blocks, and
  `allow_input: false` by default.
- Registry now exposes sorted `BUILTIN_TEMPLATE_NAMES` with all eight
  built-ins (`contract-change`, `execution-blocked`, `info-request`,
  `pr-review`, `release-approval`, `resource-coordination`,
  `risk-authorization`, `tech-decision`); external templates still fail
  closed with `TEMPLATE_NAME_CONFLICT` on any collision with the built-in
  name space.
- CLI usage and MCP server guidance list all eight built-ins; `--list-templates`,
  `--template <name> --schema` and dry-run compile work for the two new
  templates; MCP `list_decision_templates` descriptors gain the two new
  `source: builtin` entries.
- Added runtime-generated drift-locked references
  (`skills/agent-lark-ui/references/info-request.json`,
  `resource-coordination.json`) and `SKILL.md` progressive-disclosure sync
  for eight built-ins, added
  `examples/info-request-request.json` /
  `examples/resource-coordination-request.json`, and documented both
  templates in `README.md` / `docs/protocol.md`.

### Product-level reply card output consistency (`UX-004`, PR #16)

**Why.** `--format card` silently degraded to a headerless Card 2.0 reply
when the caller supplied no `--title`, so product-level reply cards were
inconsistent across agents and the fast-ACK callback test raced a
load-sensitive `<200ms` wall-clock assertion that flaked under load.

**What.**

- `--format card` never silently degrades to a headerless card: an explicit
  `--title` wins, a leading single-line ATX heading (`#`/`##`/`###`, outside
  fenced code blocks) is auto-promoted into `header.title` and stripped from
  the body, `--no-header` opts out explicitly, and otherwise the never-block
  fallback derives a clean title from the first prose line (inline Markdown
  stripped, list/quote markers and control chars removed, UTF-16-safe
  truncation to ≤40 units with `…`; fenced-code first line or
  `AGENT_LARK_DEFAULT_TITLE` / default `'通知'` otherwise) with the full body
  intact.
- Structured non-blocking `warnings[]` (`IMPLICIT_TITLE_FALLBACK` with
  `message` + `suggestion`) feed upstream Agent memory and surface in
  `buildReplyPayloads` / `deliverReply` / CLI `--json`; opt-in `--strict`
  restores the old fail-closed `MISSING_CARD_TITLE` contract.
- `--template` is allowed with an auto-promoted heading; an explicit
  `--title` strips a duplicate matching leading heading (never stripping an
  empty body); multi-chunk cards preserve the header with `(i/N)` suffixes.
- Zero-sentinel CommonMark-aware inline Markdown scanner (`stripInlineMarkdown`)
  with matching-length backtick code spans, full ASCII punctuation backslash
  escapes, and Unicode-aware `_`/`__` flanking; UTF-16 surrogate-safe
  multi-chunk title truncation never emits an unpaired surrogate.
- `test/hitl-callback.test.mjs` de-flaked: the `<200ms` wall-clock race is
  replaced by a deterministic callback-resolved-before-webhook-finished
  barrier plus a full-lifetime `try/finally` gate proof.

### Release packaging and capsule archive

- Archived the completed `remaining-scene-templates` spec capsule from
  `specs/features/` to `specs/archive/remaining-scene-templates/` as a
  byte-identical pure R100 rename of all six files (`00-context.md`,
  `01-decisions.md`, `02-design.md`, `03-tasks.md`, `04-contract.md`,
  `05-evidence.md`); `04-contract.md` keeps raw SHA-256
  `799bab4a03955d46603da757fb52f5a9708d8e327ddb700e064ef998861c81a6`.
  `specs/features/` stays tracked with only `.gitkeep`.
- Bumped `package.json`, `package-lock.json`, and `MCP_SERVER_VERSION` in
  `src/mcp-server.mjs` from `0.7.0` to `0.7.1`, and aligned version assertions
  in `test/security-external-template.test.mjs`. No dependency changes (sole
  dependency `@larksuiteoapi/node-sdk ^1.46.0`, no devDependencies), no runtime
  behavior changes, no tags, and no GitHub Release.

## v0.7.0 — 2026-12-18

**Why v0.7.0 exists.** `agent-lark-ui` had one built-in `pr-review` template,
forced agents to hand-assemble Gate 1 contract approvals and multi-option
technical decisions, and rendered locked-card timestamps in UTC only. This
minor release expands the package into a multi-scene decision UI toolkit:
built-in PRD v2 high-frequency scene templates (`contract-change` and
`tech-decision`), a safe zero-code external declarative JSON template loader
for both macOS and Linux, and host-local timezone display for locked decision
cards (`UX-002`) while persisted timestamps stay UTC ISO-8601. The release-prep
change itself touches only package metadata, documentation, and the spec
capsule archive; no runtime behavior, store logic, template logic, or card
rendering logic is changed.

### Built-in PRD v2 high-frequency scene templates and shared sanitizer (Slice 1)

**Why.** `pr-review` was the only built-in template, so high-frequency
Gate 1 contract approvals and architecture decisions still required agents to
assemble raw `agent_hitl_v1` requests or hand-built Card JSON. Template inputs,
outputs and diagnostics also needed one domain-aware scrub/control policy so
secrets cannot leak while clean URLs and JSON Schema literals stay unchanged.

**What.**

- Added built-in `contract-change` (Gate 1 contract revision approval, default
  options `approve_contract` / `revise_contract` / `reject_contract`) and
  `tech-decision` (multi-option technical trade-offs: alternatives comparison
  table, recommendation and reversibility/constraints callouts, default options
  `approve_decision` / `revise_decision` / `reject_decision`) single-source
  template modules with frozen `{ name, version: "1.0", description, validate,
  compile, getSchema }`, structured `MISSING_REQUIRED_EVIDENCE` /
  `INVALID_TEMPLATE_INPUT` self-healing diagnostics, Card 2.0 safe semantic
  blocks, and `allow_input: false` by default.
- Added the shared domain-separated sanitizer (`src/templates/sanitize.mjs`) and
  wired it through `pr-review`, both new built-ins, the registry and CLI/MCP
  boundaries: active configured secrets are scrubbed first, free text preserves
  clean URLs while redacting unsafe URL tokens, structured URLs strip
  userinfo/sensitive query and fragment parameters and nested unsafe redirects,
  schema literals preserve `$schema`/`$id`, diagnostics are single-line and
  bounded, and payloads are depth-bounded/non-mutating with disallowed control
  normalization and forbidden-key rejection.
- Registry now exposes sorted `BUILTIN_TEMPLATE_NAMES` (`contract-change`,
  `pr-review`, `tech-decision`) with `TEMPLATE_NAME_CONFLICT` on duplicate
  names, plus a frozen per-invocation `createTemplateCatalog()` overlay with
  `source: builtin|custom|external` descriptors for CLI/MCP use.
- CLI supports standalone `--list-templates` and schema/compile/dry-run/live
  send for all built-ins with sanitized diagnostic and outward payloads; MCP
  keeps its 9 tools/input schemas while descriptors gain `source`, schemas and
  compile results are sanitized, and post-sanitize request/blocks/card bounds
  fail closed (`INTERNAL_ERROR` with scrubbed message).
- Added runtime-generated drift-locked references
  (`skills/agent-lark-ui/references/contract-change.json`,
  `tech-decision.json`) and `SKILL.md` progressive-disclosure sync, added
  `examples/contract-change-request.json` / `examples/tech-decision-request.json`,
  and documented both templates in `README.md` / `docs/protocol.md`.

### Cross-platform safe external declarative JSON template loader (Slice 2 — zero-code extension)

**Why.** Operators and agents needed to add approval-card templates without
shipping JavaScript or hand-building raw Card JSON. Loading arbitrary files
safely requires a strict declarative format, bounded filesystem/TOCTOU
handling on both macOS and Linux, isolated per-call catalogs, fail-closed
collisions, and the same secret/control sanitization policy as built-ins.

**What.**

- Added a pure declarative JSON v1 external template format
  (`template_schema_version: "1.0"`) and compiler: `fields` (`string` /
  `string_list`), template strings with single-pass non-recursive `{{field}}`
  interpolation and pre-join saturated budgets, declarative `summary` /
  `callout` / `collapsible` / `divider` / `image` blocks, static options,
  `subject`, `minimal_example` compile gate, draft 2020-12 JSON Schema output,
  and compilation only into validated `agent_hitl_v1` `DecisionRequest` +
  allowlisted `src/blocks.mjs` + Card 2.0 (default `allow_input: false`,
  self-healing `MISSING_REQUIRED_EVIDENCE`) with zero code execution.
- Added strict JSON parser (`parseStrictJson`, no comments/trailing commas/
  duplicate keys/BOM/unpaired surrogates, null-prototype containers, depth 32,
  forbidden-key rejection) and cross-platform safe loader
  (`loadExternalTemplates`) for `--template-file` / `--templates-dir` /
  `AGENT_LARK_TEMPLATES_DIR`: canonical `realpathSync` root, `lstatSync`
  symlink/non-regular rejection, single `openSync(resolvedPath,
  O_RDONLY|O_NOFOLLOW|O_NONBLOCK)`, `fstatSync` type/size checks, bounded
  64 KiB fd-only reads with re-fstat and `finally` close, caps (262144 bytes
  per file, 32 depth, 1024 dir entries, 64 files), sorted basenames, atomic
  fail-fast loads, and structured scrubbed diagnostics (no absolute paths/env/
  content/secrets). Built-ins are never shadowed; collisions return
  `TEMPLATE_NAME_CONFLICT` with zero templates; catalogs are isolated.
- Wired CLI and MCP: `agent-lark-send --list-templates/--schema/--template`
  accept loader flags/env with explicit-flag precedence, last-wins repeats,
  template-mode-only guards, compact JSON loader failure output, scrubbed
  stderr line and exit 2; MCP `createMcpServer({ templateFile, templatesDir,
  env })` loads once into a per-server catalog, throws exported
  `ExternalTemplateLoadError` on fail-closed startup, and `runMcpStdio` writes
  one scrubbed stderr diagnostic with zero stdout and exit 1. Tool names/input
  schemas remain unchanged (9 tools); descriptors add `source: "external"`;
  all templates including `pr-review` compile/getSchema with active secrets and
  domain-aware sanitization.
- Exported external-loader public APIs/constants from `src/index.mjs`, updated
  `SKILL.md` within 35–50 lines with external loader tokens, and documented
  external format, flags/env, limits, security/residual risk, collision
  behavior, errors, sanitization and MCP startup in `README.md` and
  `docs/protocol.md`.

### Host-local timezone display for locked decision cards (UX-002)

**Why.** Locked decision cards displayed timestamps in UTC only, so operators
in local timezones had to convert decision and expiry times mentally and could
misread when a decision was locked.

**What.**

- Card timestamp formatting (`formatClock` and `formatStamp` in
  `src/hitl-card.mjs`) now resolves the display timezone in order: explicit
  `options.timeZone` → `AGENT_LARK_TIMEZONE` → host local timezone → UTC.
- Display uses `HH:MM` or `YYYY-MM-DD HH:MM` with `hourCycle: "h23"`
  (`00`–`23`, with ICU midnight `24` normalized to `00`); ` UTC` is appended
  only when the resolved zone is UTC, so locked cards default to host-local
  time without a suffix.
- Invalid timezones and non-parseable timestamps fail safe without throwing
  (fall back to host local time, or `--:--` for invalid input). Persisted
  store timestamps remain UTC ISO-8601; only card display changes.
- Documented `AGENT_LARK_TIMEZONE` in `.env.example` and `README.md`, and
  added timezone tests independent of the host timezone.

### Release packaging and capsule archive

- Archived the completed `scene-templates-and-external-loader` spec capsule
  from `specs/features/` to `specs/archive/` as a byte-identical pure R100
  rename of all six files (`00-context.md`, `01-decisions.md`, `02-design.md`,
  `03-tasks.md`, `04-contract.md`, `05-evidence.md`); `04-contract.md` keeps
  raw SHA-256 `d8d084a62e7bf0ece7abfc5db5d431bb2ee2c9e7b6b1b06966e579090c11c0c4`.
  `specs/features/` stays tracked with only `.gitkeep`.
- Bumped `package.json`, `package-lock.json`, and `MCP_SERVER_VERSION` in
  `src/mcp-server.mjs` from `0.6.1` to `0.7.0`, and aligned version assertions
  in `test/security-external-template.test.mjs`. No dependency changes (sole
  dependency `@larksuiteoapi/node-sdk ^1.46.0`, no devDependencies), no runtime
  behavior changes, no tags, and no GitHub Release.
- Verified: `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` 100% passing,
  `npm run check:leaks` 0 findings, `npm pack --dry-run --json` reports
  `agent-lark-ui-0.7.0.tgz` with zero `specs/` entries, `loopx-flow doctor`
  exit 0, and `loopx-flow pre-review --l0-only --json` exit 0 with 0
  violations.

## v0.6.1 — 2026-12-17

**Why v0.6.1 exists.** Two production limitations remained after v0.6.0.
First, `HitlRequestStore` serialized every request through one JSON file
guarded by POSIX userland lock/reclaim files and whole-file rewrites, so a
crash or stale lock could block writers and concurrent lifecycle transitions
could race. Second, a `resolved` decision only proved that an operator
clicked; cards, callbacks, status queries, and webhooks could not distinguish
"chosen" from "actually executed", and a downstream failure looked the same
as success. This architectural patch release eliminates POSIX userland
file-lock contention and races by moving to kernel-atomic per-request storage
(`STORE_VERSION = 2`), and closes the "clicked vs actually applied/failed"
feedback loop with tri-state execution receipts (`resolved → applied | failed`).
The release-prep change itself touches only package metadata, documentation,
and the spec capsule archive; no dependency set or production behavior is
changed outside these hardening slices.

### Lock-free per-request atomic store (`STORE_VERSION = 2`)

**Why.** POSIX userland lock, reclaim, and claim files were the source of
contention and stale-lock hazards, and a single whole-file write made
concurrent lifecycle mutations race.

**What.**

- `HitlRequestStore` (`src/hitl-store.mjs`) now stores each request as
  immutable revision files `<file>.d/r-<sha256(request_id)>.r<6-digit>.json`
  (mode `0600`, directory `0700`) published with temp file + `linkSync` CAS.
  Every publish performs a mandatory post-link highest-revision re-scan: a
  dominated lower slot returns `{ ok: false, reason: 'compacted' |
  'revision_conflict' }` and never `ok: true`. Active lifecycle writes retain
  revision slots (`r000001..r(k)`); corrupt or mismatched revisions fail closed
  with `HitlStoreError` (`/corrupt/i`).
- Removed all lock/reclaim/claim files and helpers. `processing` reservations
  are inline in the record with `lease_id`, `started_at`, and
  `lease_expires_at` (`DEFAULT_PROCESSING_LEASE_MS = 120000`); stale leases
  are reclaimed by a CAS revision, active leases return `already_processing`,
  and `commitResolved` / `rollbackPending` strictly fence on the current lease.
- Subject supersede is register-first with `subject_generation`. A new subject
  publishes unbound revision 1, allocates
  `s-<sha256(subject_id)>.g<6-digit>.json` via temp + `linkSync`, then binds
  the generation on a later revision. Bound-only `Gmax` ignores
  orphan/mismatched generation files, invalidates only records bound below the
  chosen threshold (`invalidated`, `superseded_by`), and crash-point retries
  are idempotent.
- `get` / `list` / `getStatus` are pure-read zero-write. The legacy single-file
  v1 format is read-only-import compatible and never modified; the first write
  lazily imports missing records as revision 1 with `execution: null` and
  writes a non-authoritative `.migration-v2.json` marker (`migrate()` returns
  `{ ok, imported, skipped, legacy_found }`). Corrupt legacy data fails closed
  before any import, and a dominated migration import is never counted as
  imported.
- Terminal-threshold compaction (`COMPACT_AFTER_RECORDS = 2000`;
  `COMPACT_MIN_AGE_MS = 60000`; `RESOLVED_COMPACT_MIN_AGE_MS = 86400000`)
  publishes a tombstone as the next revision and only then unlinks exact
  enumerated old slots. Tombstones are validated (envelope, filename hash,
  `record.request_id`, and group members) before any crash-cleanup unlink.
- Added exports: `COMPACTED_STATUS`, `COMPACT_AFTER_RECORDS`,
  `COMPACT_MIN_AGE_MS`, `RESOLVED_COMPACT_MIN_AGE_MS`, `isDecisionResolved`,
  alongside `STORE_VERSION = 2`, `HitlRequestStore`, `HitlStoreError`, and
  `DEFAULT_PROCESSING_LEASE_MS`.

### Tri-state execution receipts (`resolved → applied | failed`)

**Why.** A resolved decision only means the operator clicked. Downstream work
can still succeed or fail, and operators, callbacks, status queries, and
webhooks need to see the real execution outcome instead of treating every
click as success.

**What.**

- Lifecycle states are now `pending`, `processing`, `resolved`, `applied`,
  `failed`, `expired`, `invalidated`, and `cancelled`. `resolution` stays
  immutable and `decision_resolved` is true for `resolved`, `applied`, and
  `failed`.
- `HitlRequestStore` adds `recordExecution`, `markApplied`, `markFailed`, and
  `recordExecutionPatch`, and exposes `execution` (`outcome`, `summary`,
  `execution_id`, `reported_by`, `reported_at`, `card_patched_at`,
  `card_patch_error`; `null` before a receipt or on legacy records).
  Same-outcome matching `(status, execution_id)` retries are idempotent with
  zero writes; unequal ids return `execution_conflict`; opposite outcomes
  return `already_applied` / `already_failed`; non-resolved targets return
  `not_resolved`. `execution_id` is for deduplication/correlation only, not an
  authorization fence.
- Secrets are scrubbed before validation, so configured service secrets and
  built-in token/URL patterns are redacted before length or control-character
  checks.
- Added locked `renderAppliedDecisionCard` / `renderFailedDecisionCard`
  (`✅ 已执行` / `⚠️ 执行失败`, `[已执行 · <bot>] ` / `[执行失败 · <bot>] `,
  no controls, escaped/truncated text ≤ 500). Callback clicks on
  `applied` / `failed` records return the matching locked receipt card and
  toast with zero store writes, webhook forwards, or dedupe entries; late
  `commitResolved` refusals patch the receipt card instead of a resolved card.
- Added service `updateDecisionExecution` / `getDecisionStatus` and CLI flags
  `--apply <id>`, `--fail <id>`, `--status <id>`, `--summary <text>`,
  `--execution-id <id>`, and `--reported-by <label>` (with `--dry-run`
  credential-free preview, `EXECUTION_CONFLICT` mapping, and pure-read
  zero-write `--status`).
- `agent-lark-mcp` now exposes nine tools, adding `mark_decision_applied`,
  `mark_decision_failed`, and pure-read `get_decision_status` with strict
  `additionalProperties: false` schemas, credential-free `dry_run: true`, and
  scrubbed single-line error envelopes. `serverInfo.version` reports `0.6.1`.

### Release packaging and capsule archive

- Archived the completed `tri-state-receipt-and-per-request-store` spec
  capsule from `specs/features/` to `specs/archive/` as a byte-identical pure
  rename (six files, `04-contract.md` SHA-256
  `91efd6d4bfe29ce5f8cfbd08fe7e76a1131580854c60cb00d82b887dacfe9f44`), and
  added `specs/features/.gitkeep` so the active features directory stays
  tracked and empty.
- Bumped `package.json`, `package-lock.json`, and `MCP_SERVER_VERSION` from
  `0.6.0` to `0.6.1`. No runtime behavior, store logic, card rendering logic,
  dependency set, tags, or GitHub Release were changed by this release-prep
  change.
- Verified: `npm test` 549/549 passing, `npm run check:leaks` 0 findings,
  `npm pack --dry-run --json` clean with no `specs/` entries, `loopx-flow
  doctor` exit 0, and `loopx-flow pre-review --l0-only --json` exit 0 with 0
  violations.

## v0.6.0 — 2026-12-17

**Why v0.6.0 exists.** `agent-lark-ui` is being upgraded from basic HITL cards to
a self-describing, AI-native Decision UI toolkit: agents can now emit safe
semantic blocks and reusable templates (including a first-class `pr-review`
Gate 2 template) without hand-authoring Card 2.0 JSON, discover those
capabilities progressively through a concise Skill and a zero-dependency stdio
MCP server, and rely on a crash-safe decision lifecycle that locks stale
revisions and never strands a card in `processing`.

### Safe semantic blocks and reusable `pr-review` template (Slice 1)

**Why.** Raw `agent_hitl_v1` requests forced every agent to hand-author Card 2.0
JSON, and nothing prevented an approval card from being sent without the
evidence a reviewer needs to decide.

**What.**

- Added a fail-closed 7-block semantic IR (`src/blocks.mjs`): `summary`, `table`,
  `callout` (`info` / `warning` / `danger` / `success`), `collapsible`, `image`,
  `divider`, and `actions`. Unknown block types/fields, control characters,
  and nesting deeper than 2 are rejected; rendering emits only allowlisted
  Card 2.0 elements (no raw HTML or scripts). Exports `BLOCKS_SCHEMA`,
  `validateBlocks`, and `renderBlocksToElements`.
- Added a pluggable template registry (`src/templates/index.mjs`) with
  `registerTemplate`, `getTemplate`, `listTemplates`, and `compileTemplate`;
  unknown templates return structured `UNKNOWN_TEMPLATE` with the available
  names.
- Added the built-in `pr-review` v1.0 template (`src/templates/pr-review.mjs`)
  for PR Review / Gate 2 approvals. Required evidence (PR repo/number/`head_sha`,
  `verdict_summary`, `ci_status.state`) fails closed with structured
  `MISSING_REQUIRED_EVIDENCE` (`{ field, why, hint }`) so an agent can collect
  the missing evidence instead of inventing it. It compiles to safe blocks and
  a normalized `DecisionRequest` compatible with `HitlRequestStore` and the
  existing callback handler, auto-populates `subject_id` (`pr:<repo>#<number>`)
  and `subject_revision` (`head_sha`), and offers `approve_merge` / `hold`
  defaults plus a self-describing JSON Schema + minimal example.
- `agent-lark-send` now supports `--template <name>`, `--schema` (with
  `--template`), and `--blocks-schema`; all three work without credentials.
- `allow_input` now defaults to `false` for every card kind (including
  `approval`), so mobile approvals stay plain one-click callbacks without an
  input modal. Pass `allow_input: true` explicitly to opt into the desktop
  remark `form`.

### Progressive-disclosure Skill, local stdio MCP server, and channel seam (Slice 2)

**Why.** Agents previously had to read a long README to learn how to send a
card, had no machine-discoverable tool interface, and were hard-wired to the
Feishu transport.

**What.**

- Added `skills/agent-lark-ui/SKILL.md` as a concise task-routing index, with
  two drift-locked references (`references/pr-review.json` and
  `references/blocks-schema.json`) generated from the runtime schemas.
- Added `agent-lark-mcp` (`bin/agent-lark-mcp.mjs`, `src/mcp-server.mjs`): a
  zero-dependency newline-delimited JSON-RPC 2.0 stdio server exposing
  `list_decision_templates`, `get_decision_template_schema`,
  `get_ui_blocks_schema`, `send_decision_card`, `invalidate_decision_card`, and
  `cancel_decision_card`. Tool arguments are validated fail-closed
  (`INVALID_TOOL_ARGUMENTS`), requests are capped at 1 MiB per line,
  `dry_run: true` renders Card 2.0 without credentials, and logs/errors scrub
  app secrets. `serverInfo.version` now reports `0.6.0`.
- Added the fail-closed `ChannelAdapter` contract (`src/channels/index.mjs`,
  `CHANNEL_INTERFACE_VERSION = '1.0'`) covering `sendCard`, `patchCard`,
  `reply`, `addReaction`, `removeReaction`, and `completeReaction`, plus
  `defineChannelAdapter`, `assertChannelAdapter`, `createChannelRegistry`, and
  reserved `wecom` / `dingtalk` slots. `createFeishuChannel()` wraps the
  existing Feishu send/patch/reply/reaction APIs without changing behavior.

### Crash-safe decision lifecycle: revisions, terminal states, and lease (Slice 3)

**Why.** A newer PR revision left older pending cards clickable, stale or
withdrawn decisions could still be acted on, and a bridge crash during
`processing` stranded a card permanently.

**What.**

- `DecisionRequest` accepts optional `subject_id` **and** `subject_revision`.
  Sending a new revision for the same subject invalidates older pending
  requests (`invalidateSuperseded`), best-effort patches their cards to locked
  invalidated views, and reports `superseded_request_ids` in `--json` output.
- Lifecycle states are now `pending` → `processing` → `resolved` | `expired` |
  `invalidated` | `cancelled`. `invalidated` and `cancelled` are terminal,
  render zero interactive controls, and are never overwritten by `resolve`;
  a `resolved` record is never overwritten by `invalidate` or `cancel`.
  Callbacks against `invalidated`, `cancelled`, or a `subject_revision`
  mismatch fail closed and never call the webhook.
- A `processing` reservation carries a crash-recovery `lease_id` with
  `DEFAULT_PROCESSING_LEASE_MS = 120000`. Reservations older than the lease
  are reclaimed back to `pending` (including crash-left file locks), while
  active reservations keep the idempotent fast-ACK behavior. Historical v0.5.1
  store records without a `lease_id` remain readable.
- `agent-lark-send` adds `--invalidate <request_id>`, `--cancel <request_id>`,
  and optional `--reason <text>`; the MCP server exposes matching
  `invalidate_decision_card` / `cancel_decision_card` tools. Cross-process
  hot-sync now also covers the new lifecycle mutations.

### `loopx-flow` v1.2.4 workflow onboarding (PR #1, `7bde8afe`)

**Why.** The repository needed an explicit single-owner review workflow and
runtime-ignore guardrails before cutting releases.

**What.** Added `loopx-workflow.config.json`
(`schema_version: "loopx_workflow_config_v0"`, `authorization_mode: "single_owner"`,
`review.max_rounds: 3`, recorded `single_owner_risk_acceptance`) and
`.gitignore` entries for generated workflow state (`.loopx/`, `qa-acceptance/`,
`.cache/`, `*.tmp`, `*.swp`).

### Packaging and verification

- Bumped `package.json`, `package-lock.json`, and `MCP_SERVER_VERSION` from
  `0.5.1` to `0.6.0`; the lockfile now records the `agent-lark-mcp` binary
  already declared in `package.json`, and the `skills` directory is included in
  the published package.
- `npm test`: 480/480 passing; `npm run check:leaks`: 0 findings;
  `agent-lark-ui-0.6.0.tgz` packs cleanly with no governance, test, or dotfile
  assets.

## v0.5.1 — 2026-12-16

### Card 2.0 `inForm` buttons now send their callback payload

**Why.** On Feishu Card 2.0 (`schema: "2.0"`), buttons rendered inside a
`form` (for example an `approval` card with `allow_input: true`, or a
`single_choice` card with more than 4 options and a `submit_choice` button)
only set the legacy `button.value` field. Clicking them sent an empty
`action.value: {}` (`protocol: null`), so approvals and dropdown selections
could not be resolved.

**What.** Every interactive button rendered by `src/hitl-card.mjs` — inside
or outside a form, across `approval`, `single_choice` option buttons,
`single_choice` `submit_choice`, and `action_trigger` — now carries
`behaviors: [{ type: "callback", value }]` alongside `value`. Form buttons
keep `name` and `form_action_type: "submit"` for backward compatibility.
`docs/protocol.md` and `docs/card-previews.md` were updated to match.

### Bounded exponential-backoff retry for transient webhook failures

**Why.** Forwarding inbound messages to `AGENT_WEBHOOK_URL` failed and dropped
the message immediately on a transient network blip (`fetch failed`,
`ECONNRESET`, `ETIMEDOUT`, ...) or an upstream `5xx` / `429` response.

**What.** `forwardWebhook()` now retries transient failures up to
`WEBHOOK_MAX_RETRIES` times (default `2`, i.e. 3 total attempts; `0` disables
retries; accepted digits `0..5` with strict no-whitespace validation at config
load). Backoff is bounded exponential (`500ms * 2^attempt`, capped at `8s`).
Network/transport errors, HTTP `429`, and HTTP `5xx` are retried; other `4xx`
responses (`400`, `401`, `403`, `404`, ...) fail immediately without retry.
Delivery is at-least-once: every attempt for the same logical event carries a
stable `Idempotency-Key` header (inbound messages from `message_id`/`event_id`;
HITL card decisions use the strict logical identity `hitl:<request_id>`, never
`event_id`, so a retry click after rollback reuses the same key), so receivers
should deduplicate on that key. Inbound dedupe keys are released after final
forward failure so a later legitimate Feishu redelivery can recover the
message. Retry logs and errors never expose the `appSecret`, full webhook URL,
URL userinfo, short/percent-encoded query tokens, equivalent encoding variants
(any mixed percent hex case at arbitrary escape count, matched linearly;
`encodeURIComponent(decoded)`; `+`/`%20` interchange) or
secrets crossing the 300-char error-snippet boundary (the full body is scrubbed
before truncation); raw fetch errors are never attached as `WebhookError.cause`.
`forwardWebhook` accepts injectable `sleep` / `retryDelayMs` / `maxRetries` for
deterministic tests.

### Tests

- Added card-rendering tests asserting every button across all card kinds
  carries `behaviors: [{ type: "callback", value }]`.
- Added webhook retry tests for network errors, `503`, `429`, non-retryable
  `4xx`, exhausted retries, `maxRetries=0`, exponential backoff, invalid
  values, and secret-free retry logs.
- Added `WEBHOOK_MAX_RETRIES` config defaults and fail-closed validation tests.
