> 存档说明：Agent Decision Experience PRD v2（原版日期 2026-12-16），收编自本地设计文档；来源会话链接与个人称呼已移除，正文保持原貌。
> 状态：产品方向基线。`archive/agent-decision-feed-prd-v1.md` 生成于方向修正之前，已被本版取代，勿再作为设计依据。
>
> 版本关系：产品方向由 Human Decision Feed 演进为 Human Decision Experience；本版为最新基线。上一版 `agent-decision-feed-prd-v1.md` 保留追溯，不再作为设计依据。
> 附录说明（2026-12-16 追加）：正文逐字保留，未作改动。文末附录 A/B/C 为过渡保留内容，摘自上一版，仅供追溯协议、兼容与现有项目演进依据；其中与 19:30 设计修正冲突的部分已逐条标注，**不可照搬**。

# Agent Decision Experience
## 面向 Agent 的人类决策交互层 PRD

**文档版本：** V1.0  
**文档状态：** 产品方向基线  
**产品形态：** 开源项目 + 可扩展运行时  
**核心定位：** Human Decision Experience  
**工作名称：** Agent Decision Experience（名称待定）

---

# 1. 产品背景与定位

## 1.1 背景

随着 Coding Agent、业务 Agent 和多 Agent 协作系统逐步进入企业工作流程，Agent 正在承担越来越多的执行工作。

但在实际运行中，Agent 并不能完全替代人的判断。

例如：

- Agent 完成代码开发后，需要人进行 PR Review 和合并决策。
- Agent 制定技术方案后，需要人比较方案并确认最终选择。
- Agent 修改 Contract 后，需要人确认变更是否符合原有约束。
- Agent 执行高风险操作前，需要人授权。
- Agent 遇到执行阻塞时，需要人提供信息、选择处理路径。
- Agent 完成阶段性交付后，需要人检查证据并决定是否进入下一阶段。

这些场景有一个共同特点：

**Agent 已经具备执行能力，但在某些关键节点仍然需要人参与判断。**

目前常见的处理方式是：

1. Agent 通过 IM 发送一条消息。
2. 人收到通知后，打开 GitHub、文档、CI 等其他系统。
3. 人在多个系统之间获取材料、理解背景、比较方案。
4. 人返回 IM，通过回复或按钮表达决定。
5. Agent 再接收结果并继续执行。

这种方式的问题并不只是缺少一张交互卡片，而是人的决策过程仍然需要承担大量的信息获取和上下文切换成本。

## 1.2 产品定位

本产品定位为：

**面向 Agent 的人类决策交互层（Human Decision Experience Layer），利用 IM 原生信息流和交互能力，将 Agent 提交的决策事项、材料和交互意图组织成适合人的决策界面，帮助人更高效地理解、比较、判断和反馈。**

产品不负责 Agent 的执行效率，也不负责 Agent 自身的任务信息流。

Agent Runtime、Agent 厂商和业务系统继续负责：

- Agent 任务调度。
- Agent 执行状态管理。
- Agent 上下文获取。
- 第三方应用连接。
- Agent 内部 Feed。
- 多 Agent 协作。
- 业务流程编排。

本产品只聚焦于人这一侧：

- 人需要关注什么？
- 人需要了解什么？
- 人需要查看哪些材料？
- 如何组织这些材料？
- 如何帮助人比较不同方案？
- 如何让人快速、准确地完成决策？
- 如何将人的决定可靠地反馈给原始 Agent？

## 1.3 核心产品目标

核心战略目标：

**让人在通过 IM 参与 Agent 决策时，比传统桌面端操作更加方便、高效，甚至在部分决策场景中超越电脑端体验。**

具体目标：

| 目标 | 说明 |
|---|---|
| 降低信息获取成本 | 减少人在多个应用之间切换、查找和整理材料的时间 |
| 提升信息理解效率 | 根据决策任务组织内容，而不是简单堆叠消息和链接 |
| 提升决策效率 | 让人能够快速理解问题、比较方案、核验依据并表达决定 |
| 降低决策错误 | 保证决策事项、材料、版本和交互对象之间的关联正确 |
| 提升 IM 使用体验 | 充分利用 IM 原生 Feed、卡片和交互能力 |
| 适配不同 Agent | 不绑定某个 Agent Runtime 或 Agent 厂商 |
| 持续优化呈现方式 | 支持模板式 UI、组合式 UI 和生成式 UI |

## 1.4 产品设计原则

1. **IM First**：优先使用 IM 原生 Feed 和交互能力。
2. **Human Decision First**：所有能力围绕人的信息理解和决策效率设计。
3. **No Connector Platform**：不建设通用第三方应用连接平台。
4. **Decision Context First**：统一决策语义，不绑定具体 Agent 或 IM。
5. **UI Strategy Agnostic**：模板、组合式 UI 和生成式 UI 都是平等的呈现策略。
6. **Native Before Custom**：优先使用 IM 厂商原生能力和服务。
7. **Workspace Optional**：独立 Workspace 是可选承载方式，不是默认前提。
8. **Open UI Runtime**：开源版本不人为限制 UI 生成和扩展能力。
9. **Progressive Disclosure**：先展示决策所需的关键信息，再按需展开细节。
10. **Decision Integrity**：任何决策都必须明确其对象、材料版本、操作者和结果。

---

# 2. 产品边界

## 2.1 本产品负责什么

| 能力 | 说明 |
|---|---|
| Decision Context | 接收和组织 Agent 提交的决策事项、材料、选项及交互意图 |
| Decision Feed | 将待决策事项以适合 IM 信息流的方式呈现 |
| UI Composer | 根据决策内容生成适合当前场景的 UI |
| Template Renderer | 提供可复用的标准决策模板 |
| Compositional UI | 支持通过基础组件动态组合界面 |
| Generative UI | 支持根据决策任务动态生成交互界面 |
| IM Capability Adapter | 将统一 UI 描述转换为不同 IM 支持的原生交互形式 |
| Interaction Runtime | 管理交互请求状态、回调、幂等、反馈和恢复 |
| Optional Workspace | 为复杂内容提供可选的 Web 或其他工作区承载方式 |

## 2.2 本产品不负责什么

| 不负责的能力 | 归属 |
|---|---|
| Agent 任务调度 | Agent Runtime |
| Agent 执行状态和内部 Feed | Agent 厂商或 Agent Runtime |
| 多 Agent 协作编排 | Agent Runtime |
| Agent 上下文检索 | Agent Runtime 或业务系统 |
| 通用 SaaS Connector | Composio、Nango 等第三方工具 |
| OAuth 和第三方应用授权管理 | 第三方连接平台或原始应用 |
| 通用 API 执行引擎 | 第三方工具或业务系统 |
| 企业工作流引擎 | 企业现有工作流系统 |
| 通用文档管理系统 | 原始文档平台 |
| 通用任务管理系统 | Agent Runtime 或业务系统 |

### 重要边界

本产品不主动连接 GitHub、飞书文档、腾讯文档等应用以获取全部数据。

当决策材料来自其他应用时，优先由 Agent、用户已有工具或第三方连接平台获取，再将决策所需内容提交给本产品。

例如：

- Agent 通过 GitHub API 获取 PR Diff。
- Agent 通过 Composio 获取某个 SaaS 应用的数据。
- Agent 通过 MCP 获取飞书文档内容。
- 用户直接通过 IM 上传文件或图片。
- Agent 将必要材料、摘要、来源和版本信息提交给本产品。

本产品消费这些已经准备好的决策上下文，并负责组织呈现。

**不因为需要展示 GitHub Diff，就建设 GitHub Connector；不因为需要展示腾讯文档内容，就建设腾讯文档连接平台。**

---

# 3. 用户与核心使用角色

## 3.1 用户角色

### 决策者

需要在 IM 中参与 Agent 决策的人。

典型角色：

- 企业管理者。
- CTO、技术负责人。
- 研发负责人。
- 项目负责人。
- 业务负责人。
- 需要审核和授权的业务人员。

核心需求：

- 快速了解待决策事项。
- 获取决策所需材料。
- 比较不同方案。
- 发现风险和遗漏。
- 在合适的时机完成决策。
- 不必频繁切换多个系统。

### Agent / Agent Runtime

向人发起决策请求的执行主体。

核心需求：

- 将决策事项提交给本产品。
- 提供决策背景和必要证据。
- 指定需要人的交互类型。
- 接收人的决策结果。
- 根据决策结果继续自己的业务流程。

Agent 不需要了解每个 IM 厂商的卡片 JSON、组件结构和回调协议。

### IM 平台

提供消息触达和交互承载能力。

例如：

- 飞书。
- 企业微信。
- 钉钉。

本产品利用其原生能力，为人提供一致的决策体验。

---

# 4. 核心产品模型

产品以 Decision Context 为核心输入，以 UI Composer 为呈现决策中心，以 Interaction Runtime 为交互执行基础。

## 4.1 Decision Request

Decision Request 是一次需要人参与的决策交互请求。

它不等同于 Agent Task，也不代表 Agent 任务已经暂停或结束。

主要字段：

| 字段 | 说明 |
|---|---|
| request_id | 决策请求唯一标识 |
| execution_ref | 原始 Agent 执行实例引用 |
| source_agent | 发起请求的 Agent 标识 |
| title | 决策事项标题 |
| summary | 决策摘要 |
| decision_type | 决策类型 |
| priority | 优先级 |
| deadline | 可选的决策期限 |
| context | 决策上下文 |
| evidence | 决策材料 |
| options | 可选的决策选项 |
| interaction | 交互定义 |
| presentation | 可选的 UI 呈现提示 |
| target | 目标 IM 或会话 |
| created_at | 创建时间 |
| expires_at | 过期时间 |

## 4.2 Decision Context

Decision Context 描述人做出判断所需要的信息。

主要组成：

### Background

问题背景、当前状态、目标和约束。

### Assessment

Agent 对当前问题的分析：

- 发现的问题。
- 分析结论。
- 风险。
- 推荐意见。
- 不确定性。

### Evidence

支撑判断的材料。

Evidence 可以是：

- 文本。
- Markdown。
- 代码片段。
- Git Diff。
- 图片。
- 表格。
- 文件。
- URL。
- 日志片段。
- 测试报告。
- 文档章节。
- 架构图。

Evidence 不要求全部由本产品获取，也不要求全部存储在本产品中。

### Options

需要人选择的方案。

每个 Option 可以包含：

- 方案名称。
- 方案描述。
- 优势。
- 风险。
- 影响。
- 推荐程度。
- 相关证据。

### Constraints

决策约束：

- 是否允许修改方案。
- 是否允许自由文本反馈。
- 是否需要二次确认。
- 是否存在决策期限。
- 是否必须由指定角色操作。

## 4.3 Evidence Model

Evidence 是决策材料的统一描述对象。

建议字段：

| 字段 | 说明 |
|---|---|
| evidence_id | 材料唯一标识 |
| type | text、markdown、code、diff、image、table、file、url 等 |
| title | 材料名称 |
| summary | 材料摘要 |
| content | 可直接呈现的内容载荷 |
| source | 原始来源信息 |
| version | 版本或内容标识 |
| observed_at | 获取或观察时间 |
| access_hint | 访问要求或限制提示 |
| related_to | 关联的 Finding、Option 或 Context |

### Evidence 来源策略

采用内容和引用并存的混合模式：

1. **Inline Evidence**：直接提交内容，适合代码片段、摘要、日志、图片等。
2. **Referenced Evidence**：只提交引用和访问地址，适合完整文档、原始 PR 等。
3. **Snapshot Evidence**：提交不可变快照，适合必须绑定具体版本的决策。
4. **User-provided Evidence**：用户通过 IM 提交的文件、图片和链接。

产品需要明确区分：

- 原始材料。
- Agent 对材料的摘要。
- Agent 对材料的分析。
- 不可验证的外部引用。

不能将 Agent 摘要伪装成原始证据。

### 版本与可信度

关键 Evidence 应尽可能提供：

- 来源。
- 版本或 Commit SHA。
- 内容 Hash。
- 获取时间。
- 是否为快照。
- 是否能够验证原始来源。

当材料版本发生变化时，应根据决策类型判断是否需要重新确认。

例如，PR Review 绑定的 Head SHA 发生变化后，原有 Review 结论不能自动视为对新版本有效。

---

# 5. Decision Feed 设计

## 5.1 产品目标

Decision Feed 是人参与 Agent 工作的主要入口。

它不是 Agent 任务管理看板，也不是新的企业消息中心。

它负责把需要人关注和处理的决策事项，以适合 IM 信息流的方式呈现。

## 5.2 Feed 消息类型

| 类型 | 说明 | 是否需要人操作 |
|---|---|---|
| Decision Required | 需要人做出明确决定 | 是 |
| Review Required | 需要人审查材料或结果 | 是 |
| Approval Required | 需要人授权或批准 | 是 |
| Choice Required | 需要人在多个选项中选择 | 是 |
| Information Required | Agent 需要人补充信息 | 是 |
| Progress Update | Agent 提交阶段性进展 | 否 |
| Decision Result | 人的决策结果反馈 | 否 |
| Execution Feedback | Agent 对决策结果的处理反馈 | 否 |

## 5.3 Feed 信息组织

每条 Feed 至少应包含：

- 发起者。
- 决策标题。
- 当前需要完成的事情。
- 决策摘要。
- 优先级或时效性。
- 关键材料提示。
- 当前交互状态。
- 进入详细内容的入口。

不能将所有材料都堆叠在消息正文中。

应采用渐进式信息披露：

1. 首屏展示核心问题和需要人的动作。
2. 展开区域展示分析、风险和关键证据。
3. 复杂内容进入更适合的原生承载页面或可选 Workspace。
4. 原始材料仍保留来源引用和访问入口。

## 5.4 Feed 生命周期

Feed 的生命周期由 Interaction Runtime 管理，而不是由 IM 消息是否存在来决定。

消息被删除、撤回或无法更新，不意味着决策请求已经完成。

需要区分：

- 消息投递状态。
- 决策请求状态。
- 用户交互状态。
- 决策结果反馈状态。

---

# 6. UI Runtime：三种呈现策略

这是产品最核心的差异化能力之一。

产品不应以静态模板作为 UI 架构边界，而应支持三种呈现策略。

## 6.1 Template-based UI：模板式 UI

通过标准化模板快速呈现高频场景。

适用：

- PR Review。
- 方案选择。
- 风险授权。
- Contract 变更。
- Release 放行。
- 执行阻塞。
- 信息补充。

特点：

- 结构固定。
- 内容动态填充。
- 交互行为明确。
- 测试容易。
- 跨 IM 适配相对容易。

模板是快速推广和建立标准使用体验的手段，不是产品最终能力的上限。

## 6.2 Compositional UI：组合式 UI

由基础 UI 组件动态组合页面。

基础组件建议包括：

| 类别 | 组件 |
|---|---|
| 内容 | Text、Markdown、Code、Image、File、Link |
| 数据 | Table、KeyValue、Chart、Metric |
| 布局 | Stack、Grid、Split、Tabs、Accordion |
| 决策 | OptionSelector、Approval、Checkbox、Radio |
| 反馈 | CommentInput、TextArea、Rating |
| 证据 | EvidenceList、DiffViewer、FindingList |
| 状态 | Status、Progress、Timeline、Badge |

组件库应允许扩展，不应把所有业务场景写死在核心代码中。

组合式 UI 的核心目标：

- 避免每个新场景都开发一个完整模板。
- 允许 Agent 和 Runtime 根据材料结构组织页面。
- 保持 UI 结构可验证、可测试、可适配。

## 6.3 Generative UI：生成式 UI

根据当前决策任务、材料和用户交互需求，动态生成适合当前场景的 UI。

例如：

### PR Review

根据代码和 Review Findings 动态生成：

- Diff 对照。
- Finding 定位。
- 代码上下文展开。
- 关联测试结果。
- 逐项反馈。

### 技术方案决策

根据方案材料动态生成：

- 多方案对比。
- 架构图。
- 成本和风险矩阵。
- 关键约束差异。
- 方案细节展开。

### Contract 变更

根据原始版本和修改版本动态生成：

- 原文与修改内容对照。
- 字段级 Diff。
- 影响范围。
- 关联代码和测试。
- 逐项确认。

GenUI 的目标不是让卡片更漂亮，而是根据当前决策任务，动态选择最合适的信息结构和交互方式。

## 6.4 UI 生成主体

支持两种方式：

| 方式 | 说明 |
|---|---|
| Agent-authored UI | Agent 根据业务上下文直接提供 UI 描述 |
| Runtime-assisted UI | Agent 只提供 Decision Context，由 UI Runtime 自动生成呈现结构 |

两种方式共用同一套 UI IR 和组件体系。

Agent 不需要直接生成飞书、企微或钉钉的原生卡片 JSON。

## 6.5 UI 生成优先级

推荐默认策略：

1. 优先复用已有成熟模板。
2. 模板不适合时，使用组合式 UI。
3. 复杂决策任务使用生成式 UI。
4. 生成失败或目标 IM 能力不足时，降级为可用的标准呈现。

不应为了使用 GenUI 而强行生成动态界面。

## 6.6 UI IR：统一中间表示

引入 Decision UI IR，作为 Agent、Runtime 和不同 IM 之间的 UI 中间表示。

示例：

```json
{
  "schema_version": "1.0",
  "mode": "composed",
  "layout": {
    "type": "split",
    "children": [
      {
        "type": "code_diff",
        "source": "evidence.diff_001"
      },
      {
        "type": "finding_list",
        "source": "assessment.findings"
      }
    ]
  },
  "actions": [
    {
      "id": "approve",
      "label": "批准",
      "semantic": "decision.approve"
    },
    {
      "id": "request_changes",
      "label": "要求修改",
      "semantic": "decision.request_changes"
    }
  ]
}
```

UI IR 应具备：

- 版本化 Schema。
- 组件类型声明。
- 布局描述。
- 数据引用。
- 交互 Action 声明。
- 能力约束。
- 可访问性和移动端适配提示。
- 安全策略。

UI IR 不允许直接执行任意 HTML、JavaScript 或未经审核的脚本。

---

# 7. IM Native Adapter

## 7.1 设计目标

充分利用不同 IM 平台原生提供的能力。

产品不应假设所有 IM 都具有相同的组件和交互能力。

IM Adapter 的职责是：

- 描述目标 IM 的能力。
- 将 UI IR 转换为目标 IM 支持的内容。
- 管理消息发送和更新。
- 处理原生交互回调。
- 处理不同平台的限制。
- 在能力不足时执行降级。

## 7.2 IM Capability Model

建议统一描述以下能力：

| 能力 | 说明 |
|---|---|
| Rich Text | 富文本 |
| Markdown | Markdown |
| Image | 图片展示 |
| File | 文件展示和下载 |
| Table | 表格 |
| Card | 交互卡片 |
| Form | 表单 |
| Button | 按钮 |
| Multi-action | 多动作交互 |
| Accordion | 折叠内容 |
| Tabs | 标签页 |
| Chart | 图表 |
| Streaming | 流式内容 |
| Message Update | 消息更新 |
| Callback | 交互回调 |
| WebView | Web 页面承载 |
| Mini App | 小程序或应用容器 |

实际支持情况由各 IM Adapter 的能力声明决定。

不能假设某个能力在所有平台上都可用。

## 7.3 能力映射与降级

例如：

| UI 需求 | 原生支持 | 不支持时 |
|---|---|---|
| 多列布局 | 原生布局 | 转换为纵向布局 |
| 大型表格 | 原生表格 | 转为 Key-Value 卡片或分页 |
| Tabs | 原生标签 | 转为多个折叠区 |
| 代码 Diff | 无原生 Diff 时 | 代码片段 + 原始来源入口 |
| 复杂图表 | 原生图表或图片 | 图片快照 |
| 复杂表单 | 原生表单 | 分步交互 |
| 复杂页面 | 原生应用容器 | 可选 Workspace |

降级必须保持决策语义，不应仅仅追求视觉一致。

## 7.4 首批 IM 支持

第一阶段建议：

1. 飞书。
2. 企业微信。
3. 钉钉。

飞书作为首个完整适配平台，充分利用现有 `agent-lark-ui` 项目能力。

其他 IM 逐步实现 Adapter，不应为了追求平台数量而降低交互可靠性。

---

# 8. Decision Workspace：可选的内容承载方式

## 8.1 设计原则

独立 Workspace 不是产品默认入口。

优先级：

1. IM 原生卡片。
2. IM 厂商原生文档、应用容器、小程序等。
3. 独立 Workspace。

只有当 IM 原生能力和厂商原生服务无法满足复杂决策需求时，才需要使用统一 Workspace。

## 8.2 Workspace 适用场景

- 大型代码 Diff。
- 多份文档并排比较。
- 复杂架构图和交互图。
- 多个 Evidence 的关联展示。
- 大型表格和数据分析。
- 复杂的动态 UI。
- 需要持续编辑和多轮交互的决策任务。

## 8.3 Workspace 接口

Workspace 应被抽象为一种 Presentation Target。

建议支持：

- `IM_NATIVE`
- `VENDOR_NATIVE`
- `EXTERNAL_WORKSPACE`

Workspace 不拥有 Agent Task，也不承担通用文档管理职责。

## 8.4 服务依赖

应将内容承载与交互状态解耦：

- Content Delivery：内容如何访问和呈现。
- Interaction Callback：用户如何提交交互结果。
- Decision Runtime：决策请求状态如何管理。

即使内容托管在第三方平台，Interaction Runtime 仍然可以独立运行。

## 8.5 开源版本策略

开源版本优先：

- 使用 IM 原生能力。
- 使用 IM 厂商提供的原生内容服务。
- 支持外部 URL 和用户提供的材料。
- 暴露 Workspace 接口。
- 允许用户自行部署独立 Workspace。

不要求开源版本必须提供统一 Workspace 托管服务。

---

# 9. Interaction Runtime

## 9.1 设计目标

Interaction Runtime 负责决策交互的可靠性，不负责 Agent 任务执行。

必须区分：

- Decision Request 状态。
- IM 消息投递状态。
- 人的交互状态。
- 决策结果反馈状态。
- Agent 对决策结果的处理状态。

## 9.2 状态模型

建议 Decision Request 状态：

```text
CREATED
   |
   v
PENDING
   |
   v
PROCESSING
   |
   +------> RESOLVED
   |
   +------> EXPIRED
   |
   +------> CANCELLED
```

必要时允许 PROCESSING 回退到 PENDING，但必须具备明确的恢复条件。

### 状态定义

| 状态 | 说明 |
|---|---|
| CREATED | 请求已创建 |
| PENDING | 等待人处理 |
| PROCESSING | 正在处理交互 |
| RESOLVED | 已收到并确认人的决策 |
| EXPIRED | 请求已过期 |
| CANCELLED | 请求被发起方取消 |

RESOLVED 只代表交互层已经收到并确认人的决定。

它不代表：

- Agent 已经收到结果。
- Agent 已经应用结果。
- Agent 任务已经完成。
- 业务操作已经成功。

## 9.3 决策反馈链路

建议明确以下阶段：

```text
Human Decision
      |
      v
Decision Received
      |
      v
Decision Persisted
      |
      v
Decision Delivered
      |
      v
Agent Applied
      |
      v
Execution Continued
```

各阶段含义：

| 阶段 | 说明 |
|---|---|
| Decision Received | 收到人的交互结果 |
| Decision Persisted | 结果已可靠持久化 |
| Decision Delivered | 结果已发送给 Agent Runtime |
| Agent Applied | Agent Runtime 已确认应用结果 |
| Execution Continued | Agent 后续执行状态由 Agent Runtime 自行管理 |

## 9.4 可靠性要求

必须支持：

- 请求唯一标识。
- 回调幂等。
- 重复点击防护。
- 并发操作控制。
- 决策结果持久化。
- 消息投递失败重试。
- 超时处理。
- 请求取消。
- 进程重启恢复。
- PROCESSING 状态恢复。
- 交互结果审计。

## 9.5 人的交互方式

至少支持：

- 批准。
- 拒绝。
- 单选。
- 多选。
- 文本反馈。
- 修改意见。
- 信息补充。
- 确认后执行。
- 暂缓。
- 逐项确认。

具体交互方式由 Decision Request 声明，UI Runtime 决定如何呈现。

---

# 10. 核心业务场景与卡片设计要求

场景设计不再从固定模板出发，而是遵循：

**业务场景 → 决策任务 → 所需信息 → 最优交互 → UI 呈现方式。**

## 10.1 PR Review

### 决策任务

判断当前 PR 是否满足合并要求。

### 关键材料

- PR 标题和描述。
- Branch 和 Commit SHA。
- Diff。
- Review Findings。
- CI 测试结果。
- 关联 ADR。
- 相关代码上下文。

### IM Feed 首屏

- PR 标题。
- Agent 评审结论。
- 高风险 Finding 数量。
- 测试状态。
- 当前需要人的动作。
- 查看完整材料入口。

### 详细交互

根据内容复杂度选择：

- Finding 列表。
- 代码片段。
- Diff 对照。
- Finding 与代码行关联。
- 测试报告展开。
- 关联 ADR 查看。
- 原始 GitHub PR 跳转。

### 人的操作

- 批准。
- 要求修改。
- 暂缓。
- 补充 Review 意见。

### 版本要求

决策必须绑定被 Review 的 Commit SHA。

Head SHA 变化时，应明确提示原有决策可能失效。

### UI 推荐

组合式 UI 为基础，复杂 Diff 场景使用 GenUI 或可选 Workspace。

## 10.2 技术方案决策

### 决策任务

从多个技术方案中选择一个符合目标和约束的方案。

### 关键材料

- 方案说明。
- 架构图。
- 技术约束。
- 性能数据。
- 成本估算。
- 风险分析。
- 依赖关系。
- Agent 推荐结论。

### IM Feed 首屏

- 当前需要解决的问题。
- Agent 推荐方案。
- 方案数量。
- 核心差异。
- 主要风险。
- 决策入口。

### 详细交互

- 多方案对比。
- 架构图展示。
- 关键指标对比。
- 风险矩阵。
- 技术细节展开。
- 原始方案文档跳转。

### 人的操作

- 选择方案。
- 要求补充分析。
- 修改约束。
- 暂缓决策。

### UI 推荐

优先 GenUI，模板式 UI 作为降级方案。

## 10.3 Contract 变更

### 决策任务

确认 Contract 变更是否合理，以及是否接受新版本。

### 关键材料

- 原始 Contract。
- 修改后的 Contract。
- 变更 Diff。
- 影响分析。
- 相关 PR。
- 测试报告。
- 关联 ADR。

### IM Feed 首屏

- 变更对象。
- 变更摘要。
- 影响范围。
- 主要风险。
- Agent 建议。

### 详细交互

- 原文与新版本对照。
- 字段级 Diff。
- 影响范围展示。
- 关联代码查看。
- 测试覆盖情况。
- 逐项确认。

### 人的操作

- 接受变更。
- 拒绝变更。
- 要求修改。
- 要求补充验证。

### UI 推荐

组合式 UI + GenUI。

## 10.4 执行阻塞

### 决策任务

当 Agent 无法继续执行时，让人选择后续处理路径。

### 关键材料

- 阻塞原因。
- 失败步骤。
- 错误日志。
- 已尝试操作。
- 当前状态。
- 可选解决方案。
- 各方案影响。

### IM Feed 首屏

- 阻塞事项。
- 阻塞时间。
- 影响范围。
- 已尝试方案。
- 需要人的动作。

### 详细交互

- 执行时间线。
- 错误日志展开。
- 方案对比。
- 风险说明。
- 相关截图。

### 人的操作

- 选择解决方案。
- 提供信息。
- 授权重试。
- 终止当前操作。
- 转交人工处理。

### UI 推荐

组合式 UI。

## 10.5 风险授权

### 决策任务

判断是否允许 Agent 执行某个具有风险的操作。

### 关键材料

- 操作内容。
- 影响范围。
- 目标对象。
- 风险等级。
- 回滚方案。
- 预计结果。
- 不执行的后果。

### IM Feed 首屏

- 操作名称。
- 风险等级。
- 影响对象。
- 关键风险。
- 授权期限。

### 详细交互

- 操作步骤。
- 影响范围。
- 风险清单。
- 回滚方式。
- 权限范围。

### 人的操作

- 授权。
- 拒绝。
- 限定授权范围。
- 要求补充信息。

### UI 推荐

模板式 UI 为主，高风险场景可使用组合式 UI。

## 10.6 Release 放行

### 决策任务

判断当前交付是否满足发布条件。

### 关键材料

- PR 列表。
- Commit。
- CI 结果。
- 测试报告。
- 验收证据。
- 未解决问题。
- Release Notes。
- 回滚计划。

### IM Feed 首屏

- Release 版本。
- 交付范围。
- 测试结果。
- 未解决风险。
- Agent 推荐结论。

### 详细交互

- 交付清单。
- 测试结果汇总。
- 失败项展开。
- 风险对照。
- 发布计划。
- 回滚方案。

### 人的操作

- 放行。
- 拒绝。
- 要求补充验证。
- 延迟发布。

### UI 推荐

模板式 UI + 组合式 UI。

## 10.7 信息补充

### 决策任务

Agent 缺少必要信息，需要人补充。

### 关键材料

- 当前问题。
- 缺失信息。
- 为什么需要。
- 信息使用目的。
- 已有信息。
- 可选回答方式。

### IM Feed 首屏

- Agent 当前需要什么。
- 缺失原因。
- 最简回答入口。

### 详细交互

根据问题动态生成：

- 文本输入。
- 单选。
- 多选。
- 日期。
- 文件上传。
- 图片上传。
- 结构化表单。

### 人的操作

提交信息、上传材料或选择选项。

### UI 推荐

模板式 UI + 动态表单。

## 10.8 资源协调

### 决策任务

帮助人判断资源如何分配、优先级如何调整。

### 关键材料

- 资源使用情况。
- 当前任务。
- 等待队列。
- 影响范围。
- 资源成本。
- 可选调整方案。

### IM Feed 首屏

- 当前资源冲突。
- 影响对象。
- 需要人决定的事项。

### 详细交互

- 资源对比。
- 时间线。
- 优先级调整。
- 影响分析。

### 人的操作

- 选择资源分配方案。
- 调整优先级。
- 延迟任务。
- 取消任务。

### UI 推荐

组合式 UI 或 GenUI。

---

# 11. 产品架构

## 11.1 总体架构

```text
                 Agent Runtime
                       |
                       |
             Decision Context API
                       |
             +---------v---------+
             | Decision Context  |
             |                   |
             | Request           |
             | Assessment        |
             | Evidence          |
             | Options           |
             | Interaction       |
             +---------+---------+
                       |
             +---------v---------+
             |    UI Composer    |
             |                   |
             | Template          |
             | Composition       |
             | Generative UI     |
             +---------+---------+
                       |
             +---------v---------+
             |    UI Runtime     |
             |                   |
             | UI IR             |
             | Component Registry|
             | Schema Validation |
             | Action Binding    |
             +---------+---------+
                       |
             +---------v---------+
             | IM Capability     |
             | Adapter           |
             +---------+---------+
                       |
             +---------v---------+
             | IM Native Feed    |
             |                   |
             | Feishu            |
             | WeCom             |
             | DingTalk          |
             +---------+---------+
                       |
                      Human
                       |
             +---------v---------+
             | Interaction       |
             | Runtime           |
             +---------+---------+
                       |
                Decision Result
                       |
                 Agent Runtime
```

## 11.2 核心模块

### Decision Context API

负责接收 Agent 提交的决策请求。

### UI Composer

负责决定采用模板、组合式 UI 还是生成式 UI。

### UI Runtime

负责 UI IR 验证、组件解析、布局渲染、交互绑定和安全控制。

### Component Registry

维护可用组件及其能力声明。

### IM Capability Adapter

负责不同 IM 平台的能力映射和降级。

### Interaction Runtime

负责请求状态、交互回调、结果持久化和可靠反馈。

### Optional Workspace Adapter

负责将复杂内容交给可选的原生或独立 Workspace 承载。

---

# 12. 技术与安全要求

## 12.1 UI 安全

- 不允许未经审核的任意 HTML / JavaScript 执行。
- 组件必须来自注册组件库或受控扩展。
- Action 必须声明语义和参数 Schema。
- 敏感操作必须经过服务端授权。
- UI 不能绕过原始业务系统的权限控制。
- UI 生成结果必须经过 Schema 验证。
- UI 生成失败时必须有安全降级方案。

## 12.2 证据安全

- 明确材料来源。
- 明确材料版本。
- 明确材料是否为快照。
- 不将 Agent 摘要冒充原始材料。
- 对敏感材料支持脱敏。
- 不因 Agent 有访问权限就默认决策人有访问权限。
- 对外部 URL 和文件进行安全处理。

## 12.3 交互安全

- 每个 Decision Request 具备唯一 ID。
- 每次交互具备幂等标识。
- 防止重复点击和并发决策。
- 敏感操作支持二次确认。
- 支持请求过期和取消。
- 记录操作者和决策时间。
- 交互结果可靠持久化。
- 支持异常恢复和审计。

## 12.4 可观测性

至少记录：

- Request 创建时间。
- Feed 投递时间。
- 用户打开时间（平台允许时）。
- 用户首次交互时间。
- 决策提交时间。
- 决策结果持久化时间。
- 决策结果投递时间。
- Agent 确认接收时间。
- UI 渲染失败和降级记录。
- IM 回调失败和重试记录。

---

# 13. 非功能性要求

| 类别 | 要求 |
|---|---|
| 可扩展性 | 新增 Agent 不需要修改核心交互逻辑 |
| 可扩展性 | 新增 IM 通过 Adapter 实现 |
| 可扩展性 | 新增 UI 组件不需要修改所有模板 |
| 兼容性 | UI IR 必须版本化 |
| 可靠性 | 决策结果必须先持久化，再确认成功 |
| 幂等性 | 重复回调不能产生重复决策 |
| 恢复能力 | 进程重启后能够恢复未完成的交互 |
| 安全性 | UI 和 Action 必须经过校验 |
| 可观测性 | 关键交互链路可追踪 |
| 移动端体验 | 优先适配手机屏幕和单手操作 |
| 可访问性 | 重要信息不能仅依赖颜色表达 |
| 降级能力 | 不支持复杂 UI 的 IM 仍能完成核心决策 |

性能目标应在具体 IM 平台和部署环境验证后确定，不以未经测试的统一响应时间作为承诺。

---

# 14. 开源项目范围

## 14.1 开源核心能力

开源版本应具备完整的核心交互能力，不因商业化考虑人为限制技术能力。

| 模块 | 开源范围 |
|---|---|
| Decision Context | 完整开放 |
| Evidence Model | 完整开放 |
| Decision Feed | 完整开放 |
| Template Renderer | 完整开放 |
| Compositional UI | 完整开放 |
| Generative UI Runtime | 开放核心运行时和扩展机制 |
| UI IR | 完整开放 |
| Component Registry | 完整开放 |
| IM Capability Adapter | 完整开放 |
| Interaction Runtime | 完整开放 |
| Workspace Interface | 完整开放 |
| Workspace Adapter | 支持社区和第三方扩展 |

## 14.2 开源版本的实现原则

1. 不限制 UI 组件数量。
2. 不限制模板扩展。
3. 不限制生成式 UI 的使用。
4. 不强制使用某个模型供应商。
5. 不强制使用统一 Workspace。
6. 不强制使用某个第三方连接平台。
7. 不强制将数据托管在产品指定的云服务中。

## 14.3 商业化暂不纳入本期设计

当前阶段不以商业化边界反向限制开源架构。

模型服务、托管服务、企业级 Workspace、治理能力等后续可以独立演进，但不作为当前核心产品设计的约束。

---

# 15. 版本规划

## M1：Decision Interaction Core

目标：建立 Agent 与人之间的标准决策交互链路。

交付：

- Decision Request。
- Decision Context。
- Evidence Model。
- Interaction Runtime。
- 基础决策交互。
- 飞书 Adapter。
- 基础模板 Renderer。
- 幂等、持久化和恢复。

验收：

- Agent 可以提交决策请求。
- 人可以通过 IM 完成决策。
- Agent 能可靠收到结果。
- 进程重启不会导致未完成请求丢失。
- 重复回调不会导致重复决策。

## M2：Adaptive UI Runtime

目标：让 UI 不再依赖固定模板。

交付：

- UI IR。
- Component Registry。
- Compositional UI。
- 基础布局组件。
- 基础数据和决策组件。
- UI Schema 验证。
- IM 能力映射。
- UI 降级机制。

验收：

- 同一个 Decision Context 可以生成不同组合布局。
- 新场景不必开发完整的新模板。
- 不同 IM 能力不足时可以降级。
- Action 与决策语义保持一致。

## M3：Generative UI

目标：支持根据决策任务动态生成 UI。

交付：

- Agent-authored UI。
- Runtime-assisted UI。
- GenUI 生成流程。
- 生成结果校验。
- 安全组件白名单。
- 生成失败降级。
- 生成式 UI 与模板共存。

验收：

- 同一个场景可以采用模板和 GenUI 两种方式。
- GenUI 可以根据不同材料组织不同布局。
- 生成的 Action 仍使用统一决策语义。
- 不允许生成未经授权的执行代码。
- 生成失败不影响基本决策能力。

## M4：Multi-IM & Advanced Presentation

目标：扩大 IM 覆盖范围，优化复杂决策体验。

交付：

- 企业微信 Adapter。
- 钉钉 Adapter。
- 更完整的 IM Capability Model。
- 原生 Workspace 承载适配。
- 可选独立 Workspace。
- 跨 IM 交互体验一致性。
- 高复杂度材料展示。

验收：

- 相同 Decision Context 能在多个 IM 中完成核心决策。
- 不同平台的能力差异能够被正确处理。
- Workspace 不是核心决策链路的强制依赖。

---

# 16. 产品效果评估

产品不能仅以支持多少种 IM、多少种模板、多少个组件作为成功标准。

核心指标应该围绕人的决策效率。

## 16.1 核心指标

| 指标 | 定义 |
|---|---|
| Decision Completion Time | 从决策请求送达至人完成决策的时间 |
| Context Acquisition Time | 人获取决策所需材料的时间 |
| Context Switching Count | 完成一次决策所需切换的应用数量 |
| First-view Decision Rate | 首屏信息足够支持决策的请求比例 |
| Evidence Access Success Rate | 决策材料成功访问的比例 |
| Decision Abandonment Rate | 已发起但未完成的决策请求比例 |
| UI Fallback Rate | 生成式或组合式 UI 降级到简单呈现的比例 |
| Decision Error Rate | 因材料错误、版本不一致或交互对象错误导致的问题比例 |

## 16.2 关键体验指标

需要重点验证：

1. 人是否能够在 IM 中直接完成简单决策？
2. 人是否能够在不离开 IM 的情况下查看大部分必要材料？
3. 人是否减少了在 GitHub、文档、CI 等系统之间的切换？
4. GenUI 是否比固定模板更快地帮助人理解复杂问题？
5. 移动端是否能够完成原本需要电脑端的决策操作？
6. 生成式 UI 是否降低了信息理解成本，而不是增加了阅读负担？

## 16.3 核心对照实验

选择相同的决策任务，对比三种方式：

- 传统 IM 消息 + 外部链接。
- 标准静态决策卡片。
- 动态组合式 / 生成式 UI。

记录：

- 完成时间。
- 应用切换次数。
- 关键材料查看情况。
- 决策正确性。
- 用户主观认知负担。

只有当动态 UI 在真实任务中表现更好，才应该扩大其使用范围。

---

# 17. 首批验收场景

第一阶段建议优先验证三个研发场景：

| 场景 | 核心验证目标 |
|---|---|
| PR Review | 代码材料、Diff、Finding 和测试结果的决策呈现 |
| Contract 变更 | 原文、修改内容、影响分析和测试证据的关联呈现 |
| 技术方案决策 | 多方案、架构图、约束和风险的动态组织 |

原因：

- 这三个场景具有较高的信息密度。
- 材料来源和内容类型差异明显。
- 能够验证模板、组合式 UI 和 GenUI 的实际价值。
- 与 Coding Agent 的日常研发流程高度相关。
- 可以用真实研发任务测量决策效率。

第一阶段不追求覆盖所有企业业务场景，而是先验证产品最核心的能力。

---

# 18. 最终产品定义

本产品不是一个通用应用连接平台，不是 Agent Runtime，也不是新的工作流引擎。

它是一个面向 Agent 的人类决策交互层。

它利用 IM 原生信息流作为主要触达和交互入口，通过统一的 Decision Context、Adaptive UI Runtime 和 Interaction Runtime，将 Agent 提交的决策事项组织成适合人的信息和交互界面。

它不要求 Agent 使用某个特定平台，不要求所有材料都进入自己的存储系统，也不要求所有复杂内容都进入独立 Workspace。

它同时支持模板式 UI、组合式 UI 和生成式 UI。

它的核心价值不是让 Agent 能够发送更多消息，而是：

**让人更容易获取决策所需的信息，更快理解复杂问题，更准确地做出判断，并以最少的操作将决定反馈给 Agent。**

最终目标：

**让 IM 从 Agent 的消息通知渠道，演进为人参与 Agent 工作的高效决策界面。**

---

# 附录（2026-12-16 追加，仅供追溯，非设计基线）

> 本附录由上一版 `agent-decision-feed-prd-v1.md` 平移而来，按"并存 + 补附录"的处置方式保留。
> **注意：正文第 1–18 章是本 PRD 的唯一设计基线。以下三节是历史工程资料，不参与产品定义；凡与正文冲突处，以正文为准。**

## 附录 A：`agent_decision_v1` 协议设计（上一版提案，已被本版取代）

上一版定义了八对象协议，本版改为 Decision Request + Decision Context + Evidence Model + UI IR 的组合，未定义协议版本号。

| 对象 | 上一版字段职责 |
|---|---|
| `identity` | 决策事项唯一标识、版本、幂等键、时间 |
| `origin` | 发起 Agent、Runtime 和 Execution |
| `subject` | 人需要判断的业务对象 |
| `context` | 目标、背景、约束、验收条件 |
| `assessment` | Agent 分析、推荐、风险和发现 |
| `evidence` | 决策依据和外部资源引用 |
| `decision` | 决策问题、可选项和反馈要求 |
| `lifecycle` | 有效期、更新、取消、失效策略 |

配套的 Decision Response 独立对象、Decision / Delivery / Agent Acknowledgement 三态分离、以及四个版本（Decision / Subject / Evidence / Response），上一版均有定义。本版第 9 章保留了状态模型与反馈链路，但改用 CREATED/PENDING/PROCESSING/RESOLVED/EXPIRED/CANCELLED 状态机。

**保留理由**：`invalidated`（决策依据失效）状态在上一版显式定义，本版状态机未列出；PR Head SHA 变化导致旧决策失效的处理在两版场景章节都有要求。实现失效机制时可回看上一版第 9 章。

**不要照搬的部分**：上一版 Evidence Resolver 含"按需获取外部材料""GitHub PR / CI 报告 / ADR 等高价值资源"。这与正文第 2 章"不主动连接 GitHub、飞书文档、腾讯文档"直接冲突，属于 19:30 被否定的连接层设计。

## 附录 B：`agent_hitl_v1` 兼容与现有 agent-lark-ui 能力复用

上一版明确要求保持现有 `agent_hitl_v1` 向后兼容、新增协议不破坏现有请求格式。本版正文未提兼容策略，但第 7.4 节指定飞书为首个完整适配平台并复用现有项目能力。

现有代码基线（来自 `docs/protocol.md` 与 `README.md`，2026-12-16 核对）：

| 现有能力 | 上一版定位 | 本版可对应模块 |
|---|---|---|
| Card 2.0 Renderer | Feed Presentation Provider | IM Capability Adapter / Template Renderer |
| DecisionRequest | Decision Context 旧版交互载体 | Decision Request（第 4.1 节） |
| Fast-ACK Callback | Human Feedback 可靠接收 | Interaction Runtime（第 9 章） |
| Request Store | 决策请求状态存储 | Interaction Runtime（第 9 章） |
| Adaptive Table | 决策比较和证据展示 | Compositional UI（第 6.2 节 Table 组件） |
| Image Support | 架构图、截图视觉证据 | Evidence Model（第 4.3 节 image 类型） |
| WebSocket Bridge | IM 事件接入 | IM Native Adapter（第 7 章） |
| Orca Adapter | Agent Runtime 接入适配 | Decision Context API（第 11.2 节） |

现有协议要点：`agent_hitl_v1` 为主协议，兼容旧版 `orca_hitl_v1`；fast-ACK <50ms；幂等键 `hitl:<request_id>`；at-least-once 投递；`HitlRequestStore` 跨进程热同步。

**保留理由**：本版未定义 Decision Request 到现有 `DecisionRequest` 的字段映射，也未定义兼容策略。M1 落地时若直接替换协议，现有发送、渲染、回调全链路会断。

## 附录 C：首批场景优先级与范围（上一版口径，已被本版取代）

上一版第一阶段列 7 个场景：PR Review、技术方案决策、Contract 变更、执行阻塞处置、发布与交付决策为 P0；风险授权 P1；资源协调 P2。本版第 17 章首批验收收敛为 3 个：PR Review、Contract 变更、技术方案决策。

**保留理由**：执行阻塞、发布放行、风险授权、资源协调在本版第 10 章仍有完整场景设计，只是未列入首批验收。若后续扩展第一阶段范围，上一版的功能编号（PR-01…08、BLOCK-01…08、RELEASE-01…08 等）可作为需求条目参考。

**两版的共同点**：定位内核一致（人侧聚焦、IM First、不做 Runtime / 连接器 / 审批流），产品边界无实质冲突。差异集中在 UI 形态、Workspace 承载、连接层策略——这正是 19:30 修正的三件事，本版正文已按修正后原则重写。
