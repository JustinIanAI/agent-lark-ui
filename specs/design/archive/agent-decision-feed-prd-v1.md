> ⚠️ **已废弃，勿作为设计依据。** 本版成稿于 2026-12-16 方向修正之前，已被 [`../agent-decision-experience-prd-v2.md`](../agent-decision-experience-prd-v2.md) 取代。
> 出入详情见 [`prd-design-intent-gap-analysis.md`](prd-design-intent-gap-analysis.md)。本文件仅作漂移过程留档。
>
> 存档说明：本文为用户提供的《PRD：面向人的 Agent 决策信息流基础设施》V1.0（产品需求草案），于 2026-12-16 存档。
> 定位来源：与 `decision-feed-positioning.md` 记录的最终收敛定位一致（Human Decision Feed）。
> 协议提案：`agent_decision_v1`（新），现有 `agent_hitl_v1` 继续兼容。
>
> **⚠️ 废弃标记（2026-12-16 追加）：** 本版生成于 19:30 设计修正之前，固化了被否定的方案（自建连接层、仅静态卡片、无 Workspace 分层）。**已被 `agent-decision-experience-prd-v2.md` 取代，勿再作为设计依据。** 本文件仅保留用于追溯漂移过程；协议、兼容与现有项目演进资料已平移至 v2 文末附录。详见 `prd-design-intent-gap-analysis.md`。

# PRD：面向人的 Agent 决策信息流基础设施

**产品代号：** Agent Decision Feed  
**文档版本：** V1.0  
**文档状态：** 产品需求草案  
**基础项目：** `agent-lark-ui`  
**核心协议提案：** `agent_decision_v1`

---

# 1. 产品概述

## 1.1 产品背景

随着 Coding Agent、Agent Runtime 和多 Agent 协作系统逐步进入企业研发流程，Agent 已经能够承担越来越多的需求分析、方案设计、代码开发、测试验证和交付工作。

但在实际研发过程中，仍然存在大量需要人参与的决策：

- 技术方案需要负责人选择。
- Contract 发生变化需要重新确认。
- Agent 遇到阻塞需要人指导。
- 涉及高风险操作需要人工授权。
- PR、Feature 或 Release 需要负责人确认交付。
- 多个 Goal 发生资源冲突需要协调。

目前这些信息通常分散在 GitHub、CI/CD、技术文档、Agent 会话和各种研发管理工具中。

人需要主动打开多个系统、查找相关材料、理解 Agent 的执行上下文，再做出判断。

这使得 Agent 虽然提高了执行效率，却没有同步降低人的决策成本。

另一方面，飞书、企业微信、钉钉等 IM 平台已经成为企业人员日常工作的主要信息入口，天然具备消息 Feed、交互卡片、通知和移动端触达能力。

因此，可以利用 IM 原生的信息流能力，构建一个专门服务于人的 Agent 决策信息呈现层。

## 1.2 产品定位

**面向人的 Agent 决策信息流基础设施。**

产品位于 Agent Runtime 与人的 IM 工作入口之间，负责将 Agent 提交的决策事项及其关联材料组织成易于理解、核验和交互的信息流。

产品不负责 Agent 如何执行任务，而是负责 Agent 需要人参与时，人如何高效获取信息并完成决策。

核心价值：

1. 降低人获取决策资料的成本。
2. 降低人理解 Agent 执行上下文的成本。
3. 提高人的决策效率和决策质量。
4. 让不同厂商的 Agent 可以复用统一的人的决策界面。
5. 尽可能让 Agent 沉淀在各自原有的业务流程和 Runtime 中，而不要求 Agent 厂商改变自身执行架构。

## 1.3 产品核心理念

> Agent 负责执行，IM 负责触达，产品负责让人看懂、判断和反馈。

产品不追求接管 Agent 的全部工作，而是专注于人的一侧：

- Agent 侧的执行效率由 Agent 厂商负责。
- Agent 侧的任务 Feed 由 Agent 厂商负责。
- Agent 的任务编排和状态管理由 Agent Runtime 负责。
- 人的决策信息组织和跨 IM 呈现由本产品负责。

---

# 2. 产品目标与边界

## 2.1 产品目标

| 目标 | 说明 |
|---|---|
| 统一决策上下文 | 不同 Agent 使用统一协议提交需要人参与的事项 |
| 降低信息获取成本 | 自动组织决策所需的背景、证据、分析和关联材料 |
| 提升决策效率 | 让人尽可能在 IM 中完成理解、判断和反馈 |
| 多 IM 呈现 | 利用不同 IM 的原生 Feed、交互卡片和消息能力 |
| 可靠反馈闭环 | 将人的决策准确返回原始 Agent 执行上下文 |
| 可追溯 | 保留决策内容、证据版本、人的反馈和回传记录 |

## 2.2 非目标

以下能力不属于本产品的建设范围：

| 非目标 | 责任归属 |
|---|---|
| Agent Runtime 和任务调度 | Agent 厂商或 Runtime |
| Agent 间任务分发和协作 | Agent Runtime |
| Agent 侧任务 Feed | Agent 厂商 |
| 通用 SaaS 工具调用平台 | Composio、Nango 等连接器平台 |
| 通用工作流编排引擎 | 业务流程平台或 Agent Runtime |
| 通用企业审批流引擎 | 企业 BPM / OA |
| 企业组织和权限管理中心 | 企业身份与权限系统 |
| 独立 IM 或完整协作工作台 | 不属于本产品范围 |

产品可以通过连接器获取决策材料，但不应演变为通用 SaaS API 集成平台。

## 2.3 核心用户

| 用户角色 | 典型身份 | 核心需求 |
|---|---|---|
| 决策者 | CTO、研发负责人、技术负责人 | 快速理解上下文并做出判断 |
| 执行负责人 | Tech Lead、项目负责人 | 确认方案、处理阻塞、调整范围 |
| 授权者 | 系统管理员、环境负责人 | 对高风险操作进行授权 |
| Agent 开发者 | Agent Runtime 开发团队 | 将决策事项接入统一信息流 |
| 平台集成者 | 企业 AI 架构师、平台工程师 | 适配 IM 和业务材料来源 |

---

# 3. 核心产品模型

## 3.1 两类信息流

产品必须明确区分信息通知和决策请求。

### A. Feed Event：信息通知

Agent 告诉人发生了什么，不一定需要人立即操作。

典型场景：

- Goal 执行进展。
- PR 合入通知。
- Feature 完成交付。
- Release 发布结果。
- Agent Runtime 异常。
- 重要材料发生变化。

特点：

- 以信息呈现为主。
- 不要求必须有人的决策结果。
- 可以通过摘要、状态、资源链接展示。
- 允许根据重要程度设置通知策略。

### B. Decision Request：决策请求

Agent 明确需要人进行判断、选择、授权或补充信息。

典型场景：

- 技术方案选择。
- Contract 变更确认。
- 执行阻塞处置。
- 高风险操作授权。
- PR Review。
- 发布放行。
- 资源与优先级协调。

特点：

- 必须明确需要人做什么决定。
- 必须提供足够的决策上下文。
- 必须定义可选操作和反馈要求。
- 必须能够将人的决定返回原始 Agent Runtime。
- 必须保留完整的决策记录。

**产品原则：不是所有 Agent 消息都应该变成决策卡片。**

只有确实需要人参与时才创建 Decision Request，其余情况应该尽可能以低干扰的信息通知呈现。

## 3.2 核心数据对象

产品围绕以下对象构建。

| 对象 | 说明 |
|---|---|
| Decision Context | 一项决策的完整语义上下文 |
| Decision Subject | 人需要判断的业务对象 |
| Evidence | 支撑决策的证据材料 |
| Assessment | Agent 对问题的分析和建议 |
| Decision Option | 人可以选择的决策选项 |
| Decision Response | 人提交的结构化反馈 |
| Delivery Receipt | 决策结果向 Agent Runtime 的投递记录 |
| Agent Acknowledgement | Agent 对反馈的接收和应用确认 |
| Feed Event | 不需要人立即决策的信息事件 |
| Presentation | 针对目标 IM 生成的呈现内容 |

其中必须明确区分：

- Agent 的分析结论不等于客观事实。
- Evidence 才是可核验的决策依据。
- Decision Response 表示人的决定，不表示 Agent 已经执行。
- Delivery Receipt 表示反馈投递状态，不表示业务流程已经完成。

---

# 4. 卡片设计体系

产品不应该为每个业务场景开发一套独立 Renderer。

建议将卡片抽象为四种通用 Presentation Pattern，再由业务场景提供对应的信息内容。

## 4.1 四种通用卡片模板

### A. Information Card：信息卡

适用：

- 执行进展。
- 重要变化。
- 交付结果。
- 异常通知。

信息结构：

1. 事件标题。
2. 来源 Agent。
3. 关联 Goal / Feature / PR 等业务对象。
4. 状态摘要。
5. 关键变化。
6. 关联材料入口。
7. 必要时提供查看详情操作。

设计要求：

- 首屏优先展示事件结论。
- 不强制提供决策按钮。
- 相同事项的更新尽量聚合，避免重复推送。
- 重要状态变化可以重新触达用户。

### B. Comparison Card：比较卡

适用：

- 技术方案选择。
- 资源优先级协调。
- 多种处理策略选择。

信息结构：

1. 决策问题。
2. 背景和约束。
3. 多个备选方案。
4. 各方案的关键差异。
5. Agent 推荐及推荐理由。
6. 风险和影响。
7. 决策选项。
8. 补充意见入口。

设计要求：

- 多个方案必须并列呈现。
- 尽量使用表格表达关键差异。
- 推荐方案必须说明理由。
- 不得将 Agent 推荐直接视为人的决定。
- 支持要求补充方案或提出其他意见。

### C. Intervention Card：介入卡

适用：

- 执行阻塞。
- 异常处置。
- 风险授权。
- 人工接管。

信息结构：

1. 问题标题和严重程度。
2. 当前执行上下文。
3. 阻塞或异常原因。
4. Agent 已经尝试的操作。
5. 已获得的排查证据。
6. 剩余可行路径。
7. 风险和影响范围。
8. 人的介入选项。
9. 授权范围和有效期（适用时）。

设计要求：

- 突出为什么需要人介入。
- 说明 Agent 已经做过什么，避免人重复排查。
- 原始日志和详细材料按需展开。
- 授权必须明确操作对象、范围、有效期和限制。
- 人工接管与授权 Agent 继续执行必须是不同操作。

### D. Gate Card：门禁卡

适用：

- PR Review。
- Contract 确认。
- Feature 验收。
- Release 放行。

信息结构：

1. 当前需要通过的 Gate。
2. 关联业务对象和版本。
3. 验收条件。
4. 验证证据。
5. 未满足项。
6. 风险和影响。
7. Agent 建议。
8. 人的决策选项。

设计要求：

- 验收条件必须明确。
- 每个关键结论应有对应证据。
- 通过、未通过、未验证必须区分。
- 决策必须绑定对应的业务对象版本。
- 版本或证据变化时，需要重新评估原决策是否有效。

---

# 5. 研发场景与卡片需求

## 5.1 场景一：PR Review 决策

**场景类型：** Decision Request  
**Presentation Pattern：** Gate  
**优先级：** P0  
**现状：** 已有初步卡片雏形，作为现有能力保留和演进。

### 业务背景

Agent 完成代码开发、自动化测试和独立评审后，需要负责人确认是否允许进入下一步交付流程。

现有 PR Review 卡片已经能够呈现：

- Goal、Item 等上下文。
- PR 合并进展。
- 多个 Slice 的完成情况。
- 完整方案和 Diff 详情入口。
- 多种收尾方案。
- 补充意见。
- 结构化选项回传。

### 卡片信息结构

1. 待决策标题和来源 Agent。
2. Goal、Item、Feature、PR 等关联信息。
3. 当前 PR 或多个 Slice 的合并进展。
4. Agent 的收尾建议。
5. 完整方案 / Diff 详情。
6. 可选处置方案。
7. 备注输入。
8. 结构化决策按钮。

### 功能要求

| 编号 | 功能 | 要求 |
|---|---|---|
| PR-01 | 决策上下文 | 支持 Goal、Item、PR、Feature 等关联信息 |
| PR-02 | 进展摘要 | 支持多个 PR / Slice 的合并状态 |
| PR-03 | 材料展开 | 支持完整方案、Diff、验证报告等内容入口 |
| PR-04 | 多方案选择 | 支持多个处置方案，不局限于批准和拒绝 |
| PR-05 | 备注输入 | 支持用户提交补充意见 |
| PR-06 | 版本绑定 | 决策绑定 PR Head SHA 等对象版本 |
| PR-07 | 失效处理 | PR 关键版本变化后重新评估决策有效性 |
| PR-08 | 回传 | 将人的选择和备注返回原始 Agent Runtime |

### 决策选项示例

- 允许合并。
- 要求修改。
- 拒绝当前方案。
- 暂缓决定。
- 归档并清理临时 Worktree。
- 暂不归档，继续结束任务试用。
- 归档并准备正式发版。

具体选项由业务场景决定，不应该写死在通用 Renderer 中。

## 5.2 场景二：技术方案决策

**场景类型：** Decision Request  
**Presentation Pattern：** Comparison  
**优先级：** P0

### 业务背景

Agent 在需求分析、架构设计或技术实现过程中，发现多个可行方案，需要负责人确认技术路线。

典型情况：

- 技术架构选择。
- 接口设计方式选择。
- 数据存储模型选择。
- 资源引用方式选择。
- 多种实现路径的取舍。

### 卡片信息结构

1. 决策问题。
2. 业务背景和目标。
3. 当前技术约束。
4. 方案 A、B、C 的描述。
5. 关键维度对比表。
6. 各方案优缺点。
7. Agent 推荐方案及理由。
8. 风险和潜在影响。
9. 相关 ADR、架构图和技术文档。
10. 人的选择及补充意见。

### 功能要求

| 编号 | 功能 | 要求 |
|---|---|---|
| TECH-01 | 多方案展示 | 支持 2 个及以上方案 |
| TECH-02 | 方案对比 | 支持结构化表格和差异摘要 |
| TECH-03 | 推荐理由 | 展示 Agent 推荐方案及理由 |
| TECH-04 | 风险提示 | 展示每个方案的主要风险 |
| TECH-05 | 证据关联 | 支持 ADR、架构图、技术文档等 |
| TECH-06 | 自定义反馈 | 支持要求补充方案或提出新方案 |
| TECH-07 | 结构化选择 | 将选择结果和补充意见返回 Agent |

### 示例决策选项

- 选择方案 A。
- 选择方案 B。
- 选择方案 C。
- 要求补充方案。
- 暂缓决定。

## 5.3 场景三：Contract 变更决策

**场景类型：** Decision Request  
**Presentation Pattern：** Gate / Comparison  
**优先级：** P0

### 业务背景

在 LoopX 等目标驱动研发流程中，Contract 已经确认并冻结，但 Agent 在执行过程中发现原始目标、范围、验收条件或约束可能需要调整。

例如：

- 原验收条件无法满足。
- 实现需要增加新的接口约束。
- 发现遗漏的边界条件。
- 原定 Scope 与上游依赖冲突。
- 原方案存在无法接受的技术风险。

### 卡片信息结构

1. 当前 Goal / Feature / Contract 信息。
2. 原始 Contract 摘要。
3. Agent 发现的问题。
4. 原 Contract 与建议修改内容的差异。
5. 变更原因。
6. 对 Scope、接口、实现和测试的影响。
7. 工作量和交付时间影响。
8. 相关 ADR 和验证材料。
9. 人的变更决策。

### 功能要求

| 编号 | 功能 | 要求 |
|---|---|---|
| CONTRACT-01 | 原始内容 | 展示当前生效的 Contract |
| CONTRACT-02 | 差异比较 | 展示原内容与建议修改内容 |
| CONTRACT-03 | 变更原因 | 说明为什么需要变更 |
| CONTRACT-04 | 影响分析 | 展示对 Scope、接口、测试和交付的影响 |
| CONTRACT-05 | 变更选择 | 支持接受、拒绝、重新讨论 |
| CONTRACT-06 | 版本追踪 | 记录原始 Contract Revision 和变更提议 |
| CONTRACT-07 | 回传 | 将决策反馈返回原始 Runtime |

### 决策选项示例

- 接受变更，更新 Contract。
- 不接受，按原 Contract 执行。
- 重新讨论变更范围。
- 暂缓决定。

### 重要边界

产品负责呈现变更和收集决策，不负责直接修改 LoopX 的权威状态。

只有通过对应的 Contract 修改流程和必要的 Gate，变更才正式生效。

## 5.4 场景四：执行阻塞与异常处置

**场景类型：** Decision Request  
**Presentation Pattern：** Intervention  
**优先级：** P0

### 业务背景

Agent 在自主执行过程中遇到无法继续的问题，但存在多个可能的处理方向，需要人提供指导、授权或接管。

典型情况：

- 集成测试持续失败。
- 外部依赖异常。
- Agent 无法定位问题。
- 环境资源不可用。
- 多次尝试后仍然无法解决。
- 执行过程需要额外信息或人工判断。

### 卡片信息结构

1. 阻塞标题和严重程度。
2. 关联 Goal、Feature、PR、Todo 等。
3. 当前执行阶段。
4. 阻塞原因。
5. 已完成的排查。
6. Agent 已尝试的操作。
7. 相关错误摘要和日志入口。
8. 剩余可行路径。
9. Agent 推荐的处理方式。
10. 人的介入选项。

### 功能要求

| 编号 | 功能 | 要求 |
|---|---|---|
| BLOCK-01 | 阻塞摘要 | 简洁说明为什么无法继续 |
| BLOCK-02 | 执行上下文 | 展示当前 Goal、Todo、执行阶段 |
| BLOCK-03 | 尝试记录 | 展示 Agent 已尝试的处理方式 |
| BLOCK-04 | 错误证据 | 支持日志、测试报告和错误链接 |
| BLOCK-05 | 处理建议 | 展示 Agent 建议的后续路径 |
| BLOCK-06 | 人工接管 | 支持转为人工处理 |
| BLOCK-07 | 继续执行 | 支持人给出指导后返回 Agent |
| BLOCK-08 | 授权范围 | 对涉及权限的操作明确范围和有效期 |

### 决策选项示例

- 授权 Agent 重建临时测试环境并重试。
- 指定人工排查环境。
- 暂停当前 Todo，继续其他工作。
- 提供补充信息。
- 人工接管。

### 重要边界

阻塞处置不等于任务调度。

产品只负责把阻塞信息呈现给人并收集反馈，是否暂停、重试、切换 Agent 或调整执行计划，由原始 Agent Runtime 决定。

## 5.5 场景五：风险与例外授权

**场景类型：** Decision Request  
**Presentation Pattern：** Intervention  
**优先级：** P1

### 业务背景

Agent 已经知道如何继续执行，但操作可能突破当前权限、资源或安全边界，需要人进行授权。

典型情况：

- 修改共享测试环境。
- 清理共享资源。
- 执行不可逆操作。
- 修改受保护配置。
- 访问敏感资源。
- 执行超出当前授权范围的操作。

### 卡片信息结构

1. 需要授权的操作。
2. 操作目标和资源范围。
3. 操作原因。
4. 预计影响。
5. 风险等级。
6. 回滚方式。
7. 授权范围。
8. 授权有效期。
9. 人的授权决定。

### 功能要求

| 编号 | 功能 | 要求 |
|---|---|---|
| RISK-01 | 操作说明 | 明确展示 Agent 拟执行的具体操作 |
| RISK-02 | 资源范围 | 明确操作对象和影响范围 |
| RISK-03 | 风险说明 | 展示可能影响及风险等级 |
| RISK-04 | 回滚方案 | 支持展示回滚或恢复措施 |
| RISK-05 | 限定授权 | 支持限定环境、资源和操作范围 |
| RISK-06 | 授权期限 | 支持一次性或限时授权 |
| RISK-07 | 授权记录 | 记录授权人、授权范围和时间 |
| RISK-08 | 反馈回传 | 将授权结果返回原始 Runtime |

### 决策选项示例

- 允许执行，仅限当前测试环境。
- 允许执行，并限定时间窗口。
- 拒绝，改用隔离环境。
- 要求提供更详细的风险评估。

### 重要边界

人的授权不应自动转换成永久权限。

实际权限校验和操作执行仍由目标系统及 Agent Runtime 负责。

## 5.6 场景六：发布与交付决策

**场景类型：** Decision Request  
**Presentation Pattern：** Gate  
**优先级：** P0

### 业务背景

多个 PR、Feature 或验证任务已经完成，需要负责人判断当前交付是否满足放行条件。

与单个 PR Review 不同，发布与交付决策需要聚合多个来源的证据。

### 卡片信息结构

1. Release / Feature 标识。
2. 当前版本。
3. 交付范围。
4. PR 合并情况。
5. 自动化测试结果。
6. 独立评审结果。
7. 验收条件完成情况。
8. 文档和变更日志状态。
9. 未满足项和风险。
10. Agent 的发布建议。
11. 人的放行决策。

### 功能要求

| 编号 | 功能 | 要求 |
|---|---|---|
| RELEASE-01 | 交付范围 | 展示本次 Release / Feature 包含的内容 |
| RELEASE-02 | 多 PR 聚合 | 汇总关联 PR 的交付状态 |
| RELEASE-03 | 验证汇总 | 汇总测试、Review 和验收结果 |
| RELEASE-04 | 未满足项 | 突出尚未满足的交付条件 |
| RELEASE-05 | 证据追溯 | 支持跳转原始验证报告和交付材料 |
| RELEASE-06 | 放行决策 | 支持放行、暂缓和取消 |
| RELEASE-07 | 版本绑定 | 决策绑定具体 Release Candidate |
| RELEASE-08 | 结果反馈 | 将人的放行结果返回原始 Runtime |

### 决策选项示例

- 确认发布。
- 暂缓发布，补齐材料。
- 取消本次 Release。
- 要求重新验证。

### 重要边界

发布放行、实际部署和部署完成是不同事件。

本产品只负责呈现发布决策及其反馈，不负责实际发布和部署执行。

## 5.7 场景七：资源与优先级协调

**场景类型：** Decision Request  
**Presentation Pattern：** Comparison  
**优先级：** P2

### 业务背景

多个 Agent 或 Goal 同时争用资源，或者任务优先级发生冲突，需要人做出协调决定。

典型情况：

- 多个 Goal 争用同一个测试环境。
- 多个 Agent 争用模型 Token 配额。
- 高优先级任务需要打断低优先级任务。
- 依赖变化导致原有执行顺序需要调整。

### 卡片信息结构

1. 冲突资源。
2. 关联 Goal / Agent。
3. 当前资源使用状态。
4. 各任务的业务优先级。
5. 等待时间和预计耗时。
6. 对交付目标的影响。
7. 可行的资源分配方案。
8. Agent 推荐方案。
9. 人的协调决定。

### 功能要求

| 编号 | 功能 | 要求 |
|---|---|---|
| RESOURCE-01 | 冲突识别 | 展示资源冲突及相关任务 |
| RESOURCE-02 | 状态汇总 | 展示当前资源占用和等待情况 |
| RESOURCE-03 | 影响分析 | 展示对 Goal 和交付时间的影响 |
| RESOURCE-04 | 方案比较 | 展示不同资源分配策略 |
| RESOURCE-05 | 结构化决策 | 支持优先级调整和资源分配选择 |
| RESOURCE-06 | 反馈回传 | 将协调结果返回原始 Runtime |

### 重要边界

本产品不实现资源调度器。

资源分配、任务暂停、Agent 切换和执行顺序调整仍由 Runtime 或业务系统执行。

---

# 6. Feed Event 信息通知场景

除决策请求外，还需要支持低干扰的信息通知。

## 6.1 执行进展卡

**用途：** 让负责人了解 Agent 当前工作进度。

建议内容：

- Goal / Feature。
- 当前执行阶段。
- 已完成工作。
- 正在执行的工作。
- 下一步计划。
- 关键阻塞或风险。
- 关联 PR / 文档入口。

要求：

- 支持阶段性更新。
- 避免每个 Todo 都生成独立消息。
- 支持同一业务事项的消息更新或聚合。
- 默认不要求人进行操作。

## 6.2 重要变化卡

**用途：** 告知人重要业务对象或决策依据发生变化。

典型事件：

- PR 新 Commit。
- Contract 发生变更。
- CI 结果发生变化。
- Review 新增重要 Finding。
- 依赖项状态变化。
- 决策依据失效。

要求：

- 标明变化前后的差异。
- 指向发生变化的业务对象。
- 如果影响已有决策，需要提示重新评估。
- 避免无意义的重复通知。

## 6.3 交付结果卡

**用途：** 告知人某项研发工作已经完成。

典型事件：

- PR 已合并。
- Feature 已完成。
- Goal 已达成。
- Release 已发布。
- 验收任务已完成。

要求：

- 展示交付对象。
- 展示最终结果。
- 提供实际交付证据。
- 区分 Agent 报告完成与系统实际状态确认。

## 6.4 异常通知卡

**用途：** 告知人 Agent 或相关系统发生异常。

典型事件：

- Agent Runtime 崩溃。
- Runtime 离线。
- 反馈投递失败。
- 外部依赖异常。
- 决策请求即将过期。
- 决策材料不可访问。

要求：

- 展示异常级别。
- 展示异常对象和影响范围。
- 展示当前恢复状态。
- 必要时提供人工处理入口。
- 不将所有异常都升级为决策请求。

---

# 7. Decision Context 协议设计

## 7.1 协议目标

不同厂商的 Agent 不需要理解飞书、企微、钉钉的卡片结构，只需要提交统一的 Decision Context。

产品根据决策上下文和目标 IM 的能力生成对应的 Presentation。

建议第一版协议名称：

`agent_decision_v1`

该名称为本项目的协议提案，不代表已有行业标准。

原有 `agent_hitl_v1` 继续作为旧版交互协议兼容。

## 7.2 核心结构

第一版 Decision Context 包含八个一级对象：

| 对象 | 字段职责 |
|---|---|
| `identity` | 决策事项唯一标识、版本、幂等键、时间 |
| `origin` | 发起 Agent、Runtime 和 Execution |
| `subject` | 人需要判断的业务对象 |
| `context` | 目标、背景、约束、验收条件 |
| `assessment` | Agent 分析、推荐、风险和发现 |
| `evidence` | 决策依据和外部资源引用 |
| `decision` | 决策问题、可选项和反馈要求 |
| `lifecycle` | 有效期、更新、取消、失效策略 |

## 7.3 协议示例

```json
{
  "protocol": "agent_decision_v1",

  "identity": {
    "decision_id": "dec_pr_218_001",
    "revision": 1,
    "created_at": "2026-12-16T10:00:00Z",
    "expires_at": "2026-12-17T10:00:00Z",
    "idempotency_key": "repo-a-pr-218-head-abc123"
  },

  "origin": {
    "provider": "orcas",
    "agent_id": "pr-review-agent",
    "runtime_instance_id": "runtime-001",
    "execution_id": "exec-20261216-001",
    "callback_ref": "agent-session://exec-20261216-001"
  },

  "subject": {
    "type": "pull_request",
    "title": "完善决策上下文协议",
    "resource": {
      "provider": "github",
      "uri": "https://github.com/org/repo/pull/218"
    },
    "attributes": {
      "repository": "org/repo",
      "number": 218,
      "head_sha": "abc123",
      "base_sha": "def456"
    }
  },

  "context": {
    "request_reason": "代码评审完成，需要负责人确认是否可以交付。",
    "objective": "建立统一决策上下文协议",
    "acceptance_criteria": [
      "协议能够表达决策背景和证据",
      "决策结果能够返回原始执行上下文"
    ],
    "constraints": [
      "不能绕过现有 PR Review 规则"
    ]
  },

  "assessment": {
    "summary": "核心实现已完成，但集成测试覆盖仍有缺口。",
    "recommendation": {
      "choice_id": "request_changes",
      "reason": "当前证据不足以支持直接合并。"
    },
    "findings": [
      {
        "severity": "high",
        "title": "异常分支缺少集成测试",
        "evidence_ids": ["ev_test_001"]
      }
    ]
  },

  "evidence": [
    {
      "evidence_id": "ev_pr_001",
      "type": "pull_request",
      "title": "PR #218",
      "source": {
        "provider": "github",
        "uri": "https://github.com/org/repo/pull/218"
      },
      "observed_at": "2026-12-16T09:50:00Z",
      "revision_ref": "abc123"
    },
    {
      "evidence_id": "ev_test_001",
      "type": "test_report",
      "title": "集成测试报告",
      "source": {
        "provider": "ci",
        "uri": "https://ci.example.com/runs/123"
      },
      "observed_at": "2026-12-16T09:45:00Z",
      "summary": "42 项通过，1 项未覆盖，0 项失败。",
      "revision_ref": "abc123"
    }
  ],

  "decision": {
    "type": "pr_review",
    "question": "是否允许该 PR 进入下一步交付流程？",
    "choices": [
      {
        "id": "approve",
        "label": "批准"
      },
      {
        "id": "request_changes",
        "label": "要求修改"
      },
      {
        "id": "reject",
        "label": "拒绝"
      },
      {
        "id": "defer",
        "label": "暂缓决定"
      }
    ],
    "input": {
      "comment": {
        "enabled": true,
        "required_for": [
          "request_changes",
          "reject"
        ]
      }
    }
  },

  "lifecycle": {
    "on_subject_change": "invalidate",
    "on_evidence_change": "notify",
    "allow_reopen": true
  }
}
```

以上为协议示例，正式实施时需要补充 JSON Schema、字段约束、兼容性规则和安全校验。

## 7.4 证据引用模型

Evidence 应支持：

- 外部资源 URI。
- 资源 Provider。
- 资源标题。
- 摘要。
- 观察时间。
- 版本引用。
- 与决策发现的关联。
- 可选的快照或内容 Hash。

第一阶段优先采用外部资源引用，不要求系统全量复制外部资料。

需要注意：

Agent 提供的摘要属于 Agent 观点，原始资源才是证据来源。

系统应明确区分两者，并尽可能保留原始材料访问入口。

---

# 8. Decision Response 与反馈闭环

## 8.1 Decision Response

人的决策需要以独立结构化对象返回。

建议结构：

```json
{
  "protocol": "agent_decision_v1",
  "decision_id": "dec_pr_218_001",
  "revision": 1,
  "response_id": "resp_001",

  "actor": {
    "id": "user_001",
    "provider": "feishu"
  },

  "result": {
    "choice_id": "request_changes",
    "comment": "请补充重复回调场景的集成测试。",
    "additional_constraints": [
      "验证重复回调不会产生重复决策"
    ]
  },

  "basis": {
    "subject_revision": "abc123",
    "evidence_revision": 1
  },

  "submitted_at": "2026-12-16T10:20:00Z"
}
```

## 8.2 反馈状态分离

必须分别维护决策状态、反馈投递状态和 Agent 确认状态。

### Decision State

- `pending`：等待人决策。
- `submitted`：人已提交决策。
- `expired`：超过有效期。
- `cancelled`：发起方取消。
- `invalidated`：当前决策依据已失效。

### Delivery State

- `pending`：等待反馈投递。
- `delivered`：反馈已送达 Agent Runtime。
- `failed`：投递失败，等待重试。

### Agent Acknowledgement

- `pending`：等待 Agent 确认。
- `received`：Agent 已接收反馈。
- `applied`：Agent 已将反馈应用到执行过程。

不能将这些状态合并成单一 `resolved`。

例如：

人的决定已经提交，但 Agent Runtime 离线，此时应该显示：

“决策已提交，等待 Agent 接收。”

不能显示“Agent 已批准”或“任务已完成”。

## 8.3 可靠回传要求

- 决策结果必须持久化后再确认接收。
- 支持幂等回传。
- 支持失败重试。
- 防止重复点击产生重复逻辑决策。
- 支持 Runtime 重启后恢复待投递反馈。
- 保留投递记录和 Agent 确认记录。
- 支持决策超时和取消。
- 不允许旧版本决策覆盖新版本决策。

---

# 9. 决策版本与失效机制

决策需要绑定具体业务对象及其版本。

例如 PR Review：

1. Agent 提交 PR #218，Head SHA 为 `abc123`。
2. 人查看 Feed 并批准。
3. Agent 或开发者提交新 Commit，Head SHA 变为 `xyz789`。
4. 原批准不应该自动应用到新代码版本。

建议维护三个独立版本：

| 版本 | 含义 |
|---|---|
| Decision Revision | 决策上下文版本 |
| Subject Revision | 被决策业务对象的版本 |
| Evidence Revision | 当前证据集合版本 |

## 9.1 失效策略

| 变化 | 建议处理 |
|---|---|
| PR Head SHA 变化 | 原决策失效，重新决策 |
| PR Base SHA 变化 | 重新评估有效性 |
| CI 结果变化 | 更新证据，必要时重新决策 |
| 新增重要 Review Finding | 更新证据并通知决策人 |
| PR 被关闭或合并 | 取消未完成决策 |
| Contract 版本变化 | 重新评估原决策 |
| Agent Runtime 退出 | 保留决策记录，标记反馈回传异常 |

具体失效策略由业务场景决定，不应所有 Evidence 更新都强制让决策失效。

---

# 10. 系统架构要求

## 10.1 总体架构

```text
                  Agent Runtime
          ┌──────────┼──────────┐
          │          │          │
        Orca       Codex      Other Agent
          │          │          │
          └──────────┼──────────┘
                     │
              Decision Context
                     │
          ┌──────────────────────┐
          │ Decision Context API │
          └──────────────────────┘
                     │
          ┌──────────────────────┐
          │ Context Validation   │
          │ Evidence Resolver    │
          │ Decision Composer    │
          └──────────────────────┘
                     │
          ┌──────────────────────┐
          │  Decision Runtime    │
          │  Request Store       │
          │  State Management    │
          │  Delivery / Receipt  │
          └──────────────────────┘
                     │
          ┌──────────────────────┐
          │  Feed Publisher      │
          └──────────────────────┘
                     │
          ┌──────────┼──────────┐
          │          │          │
        Feishu    WeCom      DingTalk
          │          │          │
          └──────────┼──────────┘
                     │
                   Human
                     │
              Decision Response
                     │
              Agent Runtime
```

## 10.2 核心模块

### Decision Context API

职责：

- 接收不同 Agent 提交的 Decision Context。
- 验证协议和字段。
- 维护决策事项唯一标识。
- 处理版本更新。
- 接收 Decision Response。

### Evidence Resolver

职责：

- 识别 Evidence 类型。
- 验证资源引用。
- 按需获取外部材料。
- 生成材料摘要或展示数据。
- 维护证据版本和来源。
- 提供原始资源跳转入口。

边界：

不建设通用 SaaS 连接器平台。

优先支持研发决策中高价值的资源类型，例如 GitHub PR、CI 测试报告、ADR 和技术文档。

### Decision Composer

职责：

- 根据业务场景组织决策信息。
- 选择适合的 Presentation Pattern。
- 生成摘要、差异、风险和证据结构。
- 根据 IM 能力适配布局。
- 对复杂材料提供展开或外部访问入口。

### Decision Runtime

职责：

- 管理决策请求状态。
- 管理请求去重和幂等。
- 管理人的反馈。
- 管理回传和重试。
- 记录 Receipt。
- 处理过期、取消和失效。
- 支持服务重启后的状态恢复。

### Feed Publisher

职责：

- 将 Presentation 转换为目标 IM 的原生消息或卡片。
- 管理不同 IM 的消息更新能力。
- 处理消息发送和更新失败。
- 管理渠道特有的卡片限制。
- 记录消息投递结果。

### Feedback Adapter

职责：

- 接收 IM 回调。
- 校验用户身份和操作权限。
- 将交互转换为标准 Decision Response。
- 交给 Decision Runtime 持久化和回传。

---

# 11. 现有 agent-lark-ui 的演进要求

现有 `agent-lark-ui` 已具备较多可复用能力，不应该推倒重来。

## 11.1 现有能力复用

| 现有能力 | 后续定位 |
|---|---|
| Card 2.0 Renderer | Feed Presentation Provider |
| DecisionRequest | Decision Context 的旧版交互载体 |
| Fast-ACK Callback | Human Feedback 可靠接收 |
| Request Store | 决策请求状态存储 |
| Adaptive Table | 决策比较和证据展示 |
| Image Support | 架构图、截图和其他视觉证据 |
| WebSocket Bridge | IM 事件接入 |
| Orca Adapter | Agent Runtime 接入适配 |

## 11.2 演进原则

1. 保持现有 `agent_hitl_v1` 向后兼容。
2. 新增 `agent_decision_v1`，不直接破坏现有请求格式。
3. 先建立协议层，再增加 Composer。
4. 现有 Card 2.0 Renderer 尽可能作为底层呈现能力复用。
5. 不将业务场景判断写死在 Feishu Renderer 中。
6. 将 IM 特有能力封装在 Provider 中。
7. 保持 Agent Runtime 与 IM Provider 解耦。

## 11.3 需要重点补充的能力

- Decision Context Schema。
- Evidence Reference Schema。
- Decision Response Schema。
- Decision Composer。
- Presentation Pattern。
- Decision Revision。
- Subject Revision Binding。
- Evidence Revision。
- Delivery Receipt。
- Agent Acknowledgement。
- Feed Event。
- 多 IM Provider SPI。

---

# 12. 非功能需求

## 12.1 可靠性

- 决策请求必须持久化。
- 回调必须支持幂等。
- 重复点击不得产生重复逻辑决策。
- 回传失败必须能够恢复。
- Runtime 重启后不得丢失未完成决策。
- IM 回调应采用快速 ACK，耗时操作异步处理。

## 12.2 安全性

- 严格校验 IM 用户身份。
- 决策操作必须执行授权校验。
- 不允许仅凭卡片中的请求 ID 执行敏感操作。
- 外部 Evidence URI 必须防止未经授权的资源访问。
- 对敏感信息进行访问控制和脱敏。
- 对高风险授权保留完整审计记录。

## 12.3 可追溯性

必须能够追踪：

- 决策由哪个 Agent 发起。
- 关联哪个 Runtime 和 Execution。
- 决策对象是什么。
- 人当时看到的证据版本是什么。
- 谁做出了决定。
- 做出了什么决定。
- 反馈是否送达 Agent。
- Agent 是否确认并应用反馈。

## 12.4 IM 适配性

- 支持桌面端和移动端。
- 支持不同 IM 的卡片交互限制。
- 支持长文本折叠。
- 支持表格自适应。
- 支持图片和外部资源链接。
- 复杂材料不应强行塞进卡片。
- 在目标 IM 不支持某种展示形式时，应提供合理降级。

## 12.5 信息质量

- 首屏必须突出决策问题和关键结论。
- Agent 建议与原始证据必须区分。
- 不得将未验证内容标记为通过。
- 不得丢失关键数据或截断关键信息。
- 复杂材料必须保留原始证据入口。
- 不能为了减少卡片长度而隐藏关键风险。

---

# 13. 版本规划

## M1：统一决策上下文协议

目标：让不同 Agent 能以统一格式提交决策事项。

交付内容：

- `agent_decision_v1` 协议草案。
- Decision Context Schema。
- Decision Response Schema。
- Evidence Reference Schema。
- PR Review 场景示例。
- 协议校验和向后兼容机制。

验收标准：

- 至少一个现有 Agent Runtime 能够提交标准 Decision Context。
- 不依赖 IM 厂商的原生卡片 JSON。
- 能够正确接收和返回结构化决策。

## M2：决策材料组织

目标：降低人的信息获取成本。

交付内容：

- Evidence Resolver 基础能力。
- Evidence 来源和版本管理。
- Decision Composer。
- 四种 Presentation Pattern。
- 技术方案、阻塞处置、Contract 变更和发布决策示例。

验收标准：

- 可以将同一 Decision Context 组织为不同的卡片布局。
- Agent 推荐与原始证据能够清晰区分。
- 复杂材料能够按需展开。
- 关键证据可以追溯到原始资源。

## M3：可靠反馈闭环

目标：保证人的决策能够可靠返回原始 Agent Runtime。

交付内容：

- Decision Response。
- Decision State。
- Delivery State。
- Agent Acknowledgement。
- 幂等、重试、恢复机制。
- Decision Revision 和失效机制。

验收标准：

- 重复点击不会产生重复逻辑决策。
- Agent Runtime 离线后可以恢复未投递反馈。
- 人的决定与 Agent 执行状态相互独立。
- 可以完整追踪决策与回传记录。

## M4：多 IM Provider

目标：实现跨 IM 的人的决策信息呈现。

交付内容：

- Feishu Provider 完整适配。
- WeCom Provider。
- DingTalk Provider。
- 统一 Feed Publisher。
- Provider 能力声明和降级策略。

验收标准：

- 同一个 Decision Context 能够在多个 IM 中呈现。
- 不需要 Agent Runtime 理解各 IM 的卡片结构。
- 人的反馈能够统一转换为 Decision Response。

---

# 14. 第一阶段范围与优先级

第一阶段不追求场景数量，而是验证不同类型的信息组织能力。

| 场景 | Pattern | 优先级 | 当前状态 |
|---|---|---|---|
| PR Review | Gate | P0 | 已有雏形 |
| 技术方案决策 | Comparison | P0 | 待设计 |
| Contract 变更 | Gate / Comparison | P0 | 待设计 |
| 执行阻塞处置 | Intervention | P0 | 待设计 |
| 发布与交付决策 | Gate | P0 | 待设计 |
| 风险与例外授权 | Intervention | P1 | 后续建设 |
| 资源与优先级协调 | Comparison | P2 | 后续建设 |

Feed Event 第一阶段支持：

- 执行进展卡。
- 重要变化卡。
- 交付结果卡。
- 异常通知卡。

其中，Feed Event 的去重、聚合和更新机制应优先于复杂的个性化信息流排序。

---

# 15. 产品验收指标

产品价值不能仅以卡片数量、支持的 IM 数量或 API 调用次数衡量。

建议从以下维度评估。

## 15.1 决策效率

| 指标 | 衡量内容 |
|---|---|
| 决策耗时 | 从人首次看到决策事项到提交决定的时间 |
| 材料获取次数 | 人为完成决策主动打开外部系统的次数 |
| 信息切换次数 | 人在不同系统间切换的次数 |
| 决策一次完成率 | 无需二次追问即可完成决策的比例 |

## 15.2 信息质量

| 指标 | 衡量内容 |
|---|---|
| 证据完整率 | 关键决策结论是否具备对应证据 |
| 证据可追溯率 | 证据是否可以访问原始来源 |
| 关键信息遗漏率 | 决策后发现卡片遗漏关键背景或风险的比例 |
| 版本一致性 | 决策对象版本与实际执行对象版本一致的比例 |

## 15.3 系统可靠性

| 指标 | 衡量内容 |
|---|---|
| 决策回传成功率 | 人的决定成功送达 Agent Runtime 的比例 |
| 重复决策率 | 因重复回调产生重复逻辑决策的比例 |
| 状态一致性 | Decision、Delivery、Agent Ack 状态的一致性 |
| 恢复成功率 | Runtime 或服务重启后未完成事项的恢复比例 |

## 15.4 使用体验

| 指标 | 衡量内容 |
|---|---|
| 无效通知比例 | 不需要用户关注或处理的消息比例 |
| 决策卡片完成率 | 用户收到决策卡后完成处理的比例 |
| 用户主动跳转率 | 为获取关键材料而离开 IM 的比例 |
| 重复通知比例 | 同一事项被重复推送的比例 |

具体目标值应在真实研发团队试运行后确定，不在缺乏基线数据时预设虚假的量化目标。

---

# 16. 明确不做的设计

为了避免产品边界逐步膨胀，以下设计不纳入当前路线：

1. 不做 Agent Runtime。
2. 不做 Agent 侧任务 Feed。
3. 不做通用任务管理系统。
4. 不做通用工作流引擎。
5. 不做通用 SaaS 工具调用平台。
6. 不做通用企业审批平台。
7. 不做独立 IM 客户端。
8. 不要求 Agent 厂商为了接入而改变原有业务流程。
9. 不要求所有决策材料都复制到本系统。
10. 不将所有 Agent 事件都转化为需要人点击的卡片。

---

# 17. 核心产品原则总结

本产品的核心不是把 Agent 的消息转发给人，而是把人做出判断所需的信息组织好。

最终需要形成以下能力：

- **统一接入：** 不同厂商的 Agent 使用统一 Decision Context 协议。
- **信息组织：** 将背景、判断、证据、差异和风险组织成易于理解的内容。
- **Feed 呈现：** 利用飞书、企微、钉钉等 IM 的原生信息流能力触达用户。
- **结构化交互：** 让人完成选择、授权、补充意见和追问。
- **可靠反馈：** 将人的决定准确返回原始 Agent Runtime。
- **过程可追溯：** 记录决策依据、对象版本、反馈和执行确认。

产品最终要验证的是：

> 一个不了解飞书、企业微信或钉钉的 Agent，只需要提交统一的 Decision Context，就能让人在自己熟悉的 IM 中，以较低的信息获取成本完成高质量决策。

这才是产品跨 Agent 厂商、跨 IM 平台存在的核心价值。
