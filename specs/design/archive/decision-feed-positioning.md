# 飞书卡片交互实践 → 人的决策信息流：产品定位演进存档

> 状态：历史研究归档（2026-12-16），仅用于追溯产品定位演进，不作为当前设计依据。
> 说明：本文为产品定位讨论的整理存档；来源会话链接与个人称呼已移除，正文、表格与代码保持原貌。

---

## 核心结论速览

这段讨论完成了一次产品定位的连续收敛，共四次调整。每一次都是因为上一版定位撞上了更强的既有玩家或更清晰的边界。

| 阶段 | 定位 | 被推翻/修正的原因 | 收敛后的动作 |
|---|---|---|---|
| 起点 | 多 IM 消息适配（Agent-Human Interaction Middleware） | 飞书/企微/钉钉不只提供消息，还有文档、审批、待办、日历 | 消息通道与协作能力分开建模 |
| 第一次 | Agent Collaboration Middleware（多协作平台能力编排） | 与 Composio / Nango / Arcade / Pipedream / Zapier 高度重叠 | 放弃通用连接器、认证、工具发现与执行 |
| 第二次 | Agent Collaboration Runtime（人工决策与交互运行时） | 项目负责人指出真正要解决的是"人的决策效率"，不是 Agent 侧的执行与协作 | 中心从 Agent 执行过程移到人的决策过程 |
| 最终 | Human Decision Feed（面向人的 Agent 决策信息流基础设施） | 单纯把卡片放进 IM Feed 不构成护城河（Slack Activity Feed / 飞书 Feed 已具备） | 沉淀决策上下文模型、证据组织、呈现策略 |

**一句话定位**：Agent 负责执行，IM 负责触达，产品负责让人看懂、判断和反馈。

**产品边界**：做"跨 Agent 厂商的决策上下文协议 + 决策材料聚合与呈现 + 人的反馈闭环"；不做 Agent Runtime、通用 SaaS 工具平台、通用审批流引擎、企业组织权限中心。

---

## 第一轮：从多 IM 适配到多协作平台能力编排

**提问（14:41）**

如果我要充分发挥它的能力，并将其重新抽象为我能调用的能力，应该如何处理？同样这些能力，可能出现飞书会话、存至腾讯文档中等跨IM的处理逻辑

**追问（14:45）**

企业微信、钉钉是否有类似的SDK？基于这些调研来重新设计架构

**回答**

这次架构需要从“多 IM 消息适配”进一步调整为 **多协作平台能力编排**。

原因是：飞书、企业微信、钉钉不仅提供即时通信，还分别提供文档、审批、任务、日历、会议等协作能力。未来一个 Agent 的完整工作流可能是：

- 在飞书群里发起决策请求；
- 通过企业微信通知负责人；
- 将分析报告保存到腾讯文档；
- 在钉钉待办中创建跟进事项；
- 最后把处理结果回传给原始 Agent 会话。

这已经不是简单的 IM Provider 抽象，而是需要把 **消息通道、协作工具、内容存储和决策流程** 分开建模。

我会重点核查三家平台的官方 SDK/API 能力，再据此重新划定架构边界。尤其要避免把“有 API”误认为“有可直接复用的统一 SDK”。

### 一、调研结论：企业微信和钉钉都有官方 SDK，但能力组织方式不同

结论不是三家平台都有一个完全对等的 `channel-sdk-node`。

它们的开放能力分布在不同 SDK、OpenAPI、CLI 和业务插件中。尤其企业微信，已经出现了一个值得关注的变化：**官方团队不仅提供消息通道 SDK，还在提供面向 Agent 的企业办公能力工具集。**

#### 1. 企业微信：有官方 Node.js Bot SDK，而且有更完整的 Agent 工具生态



    ****WeCom****

    官方开发组织：WecomTeam
    [WecomTeam GitHub](https://github.com/WecomTeam)


我查到三个特别值得关注的项目：

| 项目 | 类型 | 核心能力 | 对我们架构的价值 |
|---|---|---|---|
| [aibot-node-sdk](https://github.com/WecomTeam/aibot-node-sdk) | 官方 Node.js SDK | WebSocket、消息收发、流式回复、模板卡片、事件回调、媒体处理 | WeCom Channel Provider |
| [wecom-cli](https://github.com/WecomTeam/wecom-cli) | 官方 CLI | 消息、邮件、文档、表格、待办、日程、会议、微盘、通讯录 | 企业办公工具适配 |
| [wecom-openclaw-plugin](https://github.com/WecomTeam/wecom-openclaw-plugin) | 官方 OpenClaw 插件 | Channel 接入、Agent 路由、企业办公 Skills | Agent Runtime 集成参考 |

其中，`@wecom/aibot-node-sdk` 已经提供：

- WebSocket 长连接、心跳、断线重连；
- 文本、图片、文件、语音等消息收发；
- 流式回复；
- 模板卡片及卡片更新；
- 卡片按钮事件和用户反馈事件；
- 文件解密、媒体上传；
- 同一 `req_id` 的回复串行处理。

这些能力与飞书 `channel-sdk-node` 的定位比较接近。

但更值得关注的是 `wecom-cli`。

它覆盖的不只是聊天，还包括：

- 在线文档的创建、读取、追加和覆盖；
- 在线表格、智能表格；
- 待办的创建、更新、分派和完成；
- 日程和会议管理；
- 微盘文件；
- 邮件与通讯录。

企业微信官方的 OpenClaw 插件将这些能力封装成工具和 Skills，已经体现出从 IM Channel 向企业办公能力扩展的方向。

**我的判断：企业微信是目前非常适合验证我们“IM + 企业协作工具”架构的第二个平台。**

但要区分：`aibot-node-sdk` 是 Node.js SDK，`wecom-cli` 是 Rust CLI，OpenClaw 插件是集成层。不能把三者当成一个统一 SDK 使用。

#### 2. 钉钉：官方提供 Stream SDK + OpenAPI SDK，互动卡片能力尤其值得关注



    ****DingTalk****

    官方开发组织：open-dingtalk
    [open-dingtalk GitHub](https://github.com/open-dingtalk)


钉钉官方 SDK 不是单一包，而是明确分成两类：

| SDK | 主要职责 | 关键能力 |
|---|---|---|
| [dingtalk-stream-sdk-nodejs](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs) | 实时事件通道 | Stream 长连接、事件订阅、机器人消息、卡片回调 |
| [OpenAPI SDK](https://open-dingtalk.github.io/developerpedia/docs/develop/sdk/overview/) | 服务端业务 API | 通讯录、审批、互动卡片、考勤等业务接口 |

官方文档明确说明：Stream SDK 主要处理实时事件推送，完整的服务端 API 则通过 OpenAPI SDK 提供。

钉钉还有一个值得我们重点研究的能力：

重要架构启发 **互动卡片高级版支持跨场域投放。**

不只是 IM 群聊和机器人单聊，还包括协作和文档场域。卡片通过 `openSpaceId`、`openDeliverModels` 等参数指定投放位置。

这说明钉钉已经在平台层面把卡片从“聊天消息”扩展成了“协作场景中的交互界面”。

对我们的设计有直接启发：

**交互界面不应该被绑定到 IM 会话。它可以出现在消息、文档、协作空间等不同场域。**

---

#### 3. 三个平台的能力对比

以下是基于官方仓库和开发文档的能力范围判断，不代表每种能力在所有企业版本、应用类型和授权条件下均可用。

| 能力领域 | 飞书 | 企业微信 | 钉钉 |
|---|---|---|---|
| Node.js 消息通道 SDK | 有 | 有 | 有 |
| WebSocket / Stream | 有 | 有 | 有 |
| Webhook | 有 | 有 | 有 |
| 消息归一化 | Channel SDK | Bot SDK | Stream SDK |
| 流式回复 | 有 | 有 | 需结合具体消息/卡片 API |
| 交互卡片 | Card 2.0 | 模板卡片 | 互动卡片普通版/高级版 |
| 卡片回调 | 有 | 有 | 有 |
| 文档交互 | 云文档评论等 | 文档、智能文档等 | 卡片可投放文档场域 |
| 待办、日程、会议 | OpenAPI | 官方 CLI / OpenAPI | OpenAPI |
| Agent 集成参考 | Channel SDK | 官方 OpenClaw 插件 | Stream SDK / Agent 生态 |
| 企业办公 Skills / CLI | 需自行封装 | 官方 `wecom-cli` | 需自行封装或使用相关工具 |

参考：[飞书 Channel SDK](https://github.com/larksuite/channel-sdk-node)、[企业微信 Bot SDK](https://github.com/WecomTeam/aibot-node-sdk)、[钉钉 Stream SDK](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs)。

这里有一个重要发现：

**三家平台的能力不应该只抽象成 IM Provider，而应该至少分成 Channel Provider 和 Collaboration Provider。**

否则，我们会把消息通道、文档存储、待办和审批全部塞进一个越来越臃肿的 `IMProvider` 接口。

#### 4. 特别说明：腾讯文档与企业微信文档不是同一个产品

这个地方需要提前划清边界。

- 腾讯文档：`docs.qq.com`
- 企业微信文档：`doc.weixin.qq.com`

它们不是同一个文档服务，也不能假设企业微信的文档 API 就能直接操作腾讯文档。

腾讯文档企业版官方介绍提供 API 和文档中台集成能力；另外，腾讯云 MCP 市场也已经出现腾讯文档 MCP，支持创建、查询、编辑多种在线文档。

因此，未来应该独立设计：

`TencentDocs Provider`

而不是把它作为 `WeCom Provider` 的一个子模块。

这也是我们应该采用能力级抽象，而不是平台级大一统抽象的原因。

### 二、重新定义产品：不是 Multi-IM Middleware，而是 Agent Collaboration Middleware

基于这次调研，我建议修正此前的产品定位。

此前：

> Agent-Human Interaction Middleware：连接 Agent Runtime 与 IM 平台。

现在应该升级为：

> **Agent Collaboration Middleware：连接 Agent、人员和企业协作系统，将 Agent 的协作意图转化为跨平台、跨工具、可追踪的协作操作。**

这是一个更大的产品边界。

原因是 Agent 的协作请求不一定都通过 IM 完成。

例如：

- 人需要审批：通过飞书卡片完成。
- 人需要阅读报告：保存到腾讯文档，再通过企业微信通知。
- 人需要跟进任务：在钉钉创建待办。
- Agent 需要会议上下文：读取会议纪要。
- 人需要修改报告：直接在文档中评论，再将评论反馈给 Agent。

这些操作可能发生在不同产品中，但属于同一个 Agent Execution 的协作上下文。

因此，产品的核心对象不应该再是 Message，而应该是 **Collaboration Interaction**。

#### 三、核心架构：从 Provider 抽象升级为 Capability Provider

我建议把整个系统分成五个核心层次。

```mermaid
flowchart TB
    subgraph AGENT["L1 · Agent Runtime"]
        A1["Codex / Claude Code"]
        A2["OpenClaw / Orca"]
        A3["Custom Agent"]
    end

    subgraph ACCESS["L2 · Agent Access"]
        B1["SDK"]
        B2["CLI"]
        B3["MCP Server"]
        B4["HTTP / Webhook"]
    end

    subgraph CORE["L3 · Collaboration Middleware"]
        C1["Collaboration API"]
        C2["Interaction Protocol"]
        C3["Interaction Runtime"]
        C4["Context & Correlation"]
        C5["Identity & Authorization"]
        C6["Policy & Routing Engine"]
        C7["State / Receipt / Audit"]
        C8["Capability Registry"]
    end

    subgraph EXECUTION["L4 · Capability Execution"]
        D1["Interaction Orchestrator"]
        D2["Message Renderer"]
        D3["Decision Renderer"]
        D4["Document Processor"]
        D5["Task / Calendar Processor"]
        D6["Workflow Executor"]
    end

    subgraph PROVIDERS["L5 · Capability Providers"]
        P1["Feishu Channel"]
        P2["WeCom Channel"]
        P3["DingTalk Channel"]
        P4["Tencent Docs"]
        P5["Feishu Docs"]
        P6["WeCom Docs"]
        P7["DingTalk Collaboration"]
    end

    subgraph PLATFORMS["External Collaboration Platforms"]
        X1["飞书"]
        X2["企业微信"]
        X3["钉钉"]
        X4["腾讯文档"]
    end

    AGENT --> ACCESS
    ACCESS <--> CORE
    CORE --> EXECUTION
    C8 --> C6
    C6 --> D1
    D1 --> EXECUTION
    EXECUTION <--> PROVIDERS
    P1 <--> X1
    P2 <--> X2
    P3 <--> X3
    P4 <--> X4
    P5 <--> X1
    P6 <--> X2
    P7 <--> X3

    X1 -. "用户交互事件" .-> P1
    X2 -. "用户交互事件" .-> P2
    X3 -. "用户交互事件" .-> P3
    P1 -. "标准化事件" .-> CORE
    P2 -. "标准化事件" .-> CORE
    P3 -. "标准化事件" .-> CORE
```

这里有一个关键的架构决策：

**L5 不应该以平台为唯一划分维度，而应该以平台提供的能力为划分维度。**

例如：

```text
Feishu
├── Channel Provider
├── Document Provider
├── Task Provider
├── Calendar Provider
└── Meeting Provider

WeCom
├── Channel Provider
├── Document Provider
├── Todo Provider
├── Calendar Provider
├── Meeting Provider
└── Drive Provider

DingTalk
├── Channel Provider
├── Interactive Card Provider
├── Task Provider
├── Approval Provider
└── Document Surface Provider

Tencent
└── Tencent Docs Provider
```

这样，当一个 Agent 要求“创建报告并通知负责人”时，不必关心这些操作分别来自哪家厂商。

---

### 四、最重要的抽象：把协作能力拆成四类，而不是一个 IM API

我建议将底层能力划分为四个领域。

#### 1. Communication：通信能力

解决 Agent 如何与人进行双向通信。

包括：

| 原子能力 | 说明 |
|---|---|
| `message.send` | 发送消息 |
| `message.reply` | 回复消息 |
| `message.update` | 更新消息 |
| `message.delete` | 删除消息 |
| `message.stream` | 流式输出 |
| `message.react` | 表情反馈 |
| `message.subscribe` | 订阅消息事件 |
| `message.attach` | 附加图片、文件 |

对应：

- 飞书 `@larksuite/channel`
- 企业微信 `@wecom/aibot-node-sdk`
- 钉钉 `dingtalk-stream`

这些底层 SDK 应该尽可能直接复用，而不是重新实现。

#### 2. Interaction：人机交互能力

解决 Agent 如何让人参与决策。

| 原子能力 | 说明 |
|---|---|
| `interaction.present` | 展示结构化信息 |
| `interaction.progress` | 进度展示和更新 |
| `interaction.approve` | 审批、授权 |
| `interaction.choose` | 单选、多选 |
| `interaction.input` | 收集文本或结构化输入 |
| `interaction.feedback` | 收集反馈 |
| `interaction.handoff` | 请求人工接管 |
| `interaction.wait` | 等待决策结果 |

这一层由我们自己建设。

底层 SDK 负责接收卡片点击和消息回复；我们负责将它们转化为统一的决策结果。

#### 3. Workspace：企业协作能力

这是本次架构调整新增的重要领域。

| 原子能力 | 说明 |
|---|---|
| `document.create` | 创建文档 |
| `document.read` | 读取文档 |
| `document.append` | 追加内容 |
| `document.update` | 修改文档 |
| `document.comment` | 添加或读取评论 |
| `task.create` | 创建待办 |
| `task.assign` | 分配待办 |
| `task.complete` | 完成待办 |
| `calendar.create` | 创建日程 |
| `meeting.schedule` | 预约会议 |
| `meeting.transcript.read` | 获取会议转写 |

注意：不是每家平台都支持每一种操作。

我们需要在能力注册中心记录每个 Provider 的实际能力、授权要求和限制。

#### 4. Orchestration：跨平台协作编排

这层是未来产品真正产生复合价值的地方。

例如：

```text
Agent 要求生成并提交一份技术方案
          │
          ▼
     创建腾讯文档
          │
          ▼
     写入技术方案
          │
          ▼
     设置文档访问权限
          │
          ▼
     通过飞书发送审批卡片
          │
          ▼
       等待审批
          │
          ├── 拒绝 → 将意见反馈给 Agent
          │
          └── 批准
                │
                ▼
          在钉钉创建跟进待办
                │
                ▼
          将结果返回 Agent
```

这已经不是消息转发，而是一个跨系统协作流程。

但我不建议直接把它做成一个通用工作流引擎。

应该只负责执行由 Agent 提交的协作计划、管理步骤状态、处理失败补偿和交互回执。复杂业务流程仍由外部 Agent Runtime 或工作流引擎负责。

---

### 五、重新设计核心数据模型

这一层决定未来接入多少平台时，架构是否会失控。

我建议至少定义以下五个核心对象。

| 对象 | 职责 | 示例 |
|---|---|---|
| `ExecutionContext` | Agent 执行上下文 | Codex 正在处理 PR #152 |
| `CollaborationRequest` | 一次协作请求 | 请求负责人审批 |
| `CapabilityInvocation` | 一次底层能力调用 | 在飞书创建卡片 |
| `ResourceReference` | 跨平台资源引用 | 腾讯文档 URL |
| `InteractionReceipt` | 交互及执行回执 | 用户批准、Agent 已收到 |

##### 1. ExecutionContext

```typescript
interface ExecutionContext {
  executionId: string;
  runtime: string;
  agentId: string;

  taskRef?: string;
  objectiveRef?: string;

  correlationId: string;
  metadata?: Record<string, unknown>;
}
```

它解决跨 IM、跨文档、跨任务的上下文关联。

例如，飞书卡片、腾讯文档、钉钉待办都可以关联到同一个 `executionId`。

##### 2. CollaborationRequest

```typescript
interface CollaborationRequest {
  requestId: string;
  executionId: string;

  intent:
    | "notify"
    | "present"
    | "approve"
    | "choose"
    | "request_input"
    | "handoff"
    | "feedback";

  target: {
    principal?: string;
    channel?: string;
    resource?: string;
  };

  payload: Record<string, unknown>;

  constraints?: {
    timeout?: number;
    requireHumanResponse?: boolean;
    authorizedPrincipals?: string[];
  };
}
```

这个对象描述 Agent 的协作意图，而不是底层平台的消息结构。

##### 3. CapabilityInvocation

```typescript
interface CapabilityInvocation {
  invocationId: string;
  requestId: string;

  capability: string;

  provider: string;
  accountId: string;

  input: Record<string, unknown>;

  status:
    | "PENDING"
    | "RUNNING"
    | "SUCCEEDED"
    | "FAILED";

  result?: Record<string, unknown>;
}
```

例如：

```json
{
  "invocationId": "inv_001",
  "requestId": "req_001",
  "capability": "document.create",
  "provider": "tencent-docs",
  "accountId": "enterprise-main",
  "status": "SUCCEEDED",
  "result": {
    "resourceId": "doc_123",
    "url": "https://docs.qq.com/..."
  }
}
```

##### 4. ResourceReference

这个对象尤其重要。

因为我们未来会遇到大量跨平台资源：

- 飞书消息；
- 企业微信文档；
- 腾讯文档；
- 钉钉待办；
- 会议纪要；
- 图片和附件。

统一资源引用应该保留平台原生身份，而不是试图把所有资源 ID 强行归一化。

```typescript
interface ResourceReference {
  resourceId: string;

  provider: string;
  resourceType: string;

  nativeId: string;
  url?: string;

  accountId: string;
  permissions?: string[];

  metadata?: Record<string, unknown>;
}
```

例如：

```text
ResourceReference
  provider = tencent-docs
  resourceType = document
  nativeId = doc_xxx
  url = https://docs.qq.com/...
```

这样 Agent 可以引用文档，飞书卡片可以展示链接，后续也能通过对应 Provider 更新文档。

---

### 六、跨 IM、跨文档的典型业务流程应该怎么执行？

以你提出的“飞书会话、存至腾讯文档”为例。

```mermaid
sequenceDiagram
    participant A as Agent
    participant M as Collaboration Middleware
    participant F as Feishu Provider
    participant T as Tencent Docs Provider
    participant H as Human

    A->>M: 提交协作请求
    M->>T: document.create
    T-->>M: Document ResourceReference
    M->>T: document.append
    T-->>M: 写入成功
    M->>F: interaction.approve
    F->>H: 发送审批卡片（附文档链接）
    H->>F: 点击批准
    F->>M: CardAction Event
    M->>M: 校验身份、权限、幂等性
    M->>M: 决策状态 RESOLVED
    M-->>A: 返回审批结果
    A->>M: 报告执行完成
    M->>F: 更新原审批卡片
```

这个流程有三个关键点：

**第一，文档创建与消息发送是两个独立能力调用。**

不应该要求一个 IM Provider 同时承担文档存储。

**第二，文档链接是跨系统协作的资源引用。**

它不属于飞书消息，也不属于腾讯文档内部的业务状态，而是一个可被多个系统引用的资源。

**第三，整个流程必须支持部分失败。**

例如腾讯文档创建成功，但飞书消息发送失败。

此时不能简单回滚已经创建的文档，而应该：

1. 保存文档资源引用；
2. 标记审批通知失败；
3. 按策略重试；
4. 超过重试上限后返回 Agent；
5. 允许 Agent 继续处理或重新发起。

因此，跨平台执行应采用持久化步骤记录和 Saga 式补偿机制，而不是假设多个平台之间存在分布式事务。

---

### 七、Provider SPI 应该怎么设计？

我建议不要设计一个巨大的 `IMProvider`，而是采用分领域接口。

```typescript
interface CapabilityProvider {
  providerId: string;
  accountId: string;

  getCapabilities(): Promise<CapabilityDescriptor[]>;
}

interface ChannelProvider extends CapabilityProvider {
  sendMessage(input: SendMessageInput): Promise<MessageReceipt>;

  updateMessage(
    ref: ResourceReference,
    input: UpdateMessageInput
  ): Promise<MessageReceipt>;

  subscribe(
    handler: IncomingEventHandler
  ): Promise<Unsubscribe>;
}

interface InteractionProvider extends CapabilityProvider {
  present(input: PresentInput): Promise<InteractionReceipt>;

  requestDecision(
    input: DecisionInput
  ): Promise<InteractionReceipt>;

  updateInteraction(
    ref: ResourceReference,
    input: UpdateInteractionInput
  ): Promise<void>;
}

interface DocumentProvider extends CapabilityProvider {
  create(input: CreateDocumentInput): Promise<ResourceReference>;

  read(ref: ResourceReference): Promise<DocumentContent>;

  append(
    ref: ResourceReference,
    content: DocumentContent
  ): Promise<void>;

  update(
    ref: ResourceReference,
    content: DocumentContent
  ): Promise<void>;
}

interface TaskProvider extends CapabilityProvider {
  create(input: CreateTaskInput): Promise<ResourceReference>;

  assign(
    ref: ResourceReference,
    assignees: string[]
  ): Promise<void>;

  complete(ref: ResourceReference): Promise<void>;
}
```

注意，这里的接口是架构目标，不是要求每个 Provider 都实现全部方法。

如果企业微信支持文档创建、钉钉支持卡片投放到文档场域，那么它们可以分别注册对应能力。

如果某个平台不支持 `document.update`，就不注册该能力，不能伪装成支持。

#### Capability Registry

我建议能力注册中心不只是记录 `true / false`。

还需要描述：

```typescript
interface CapabilityDescriptor {
  capabilityId: string;

  providerId: string;
  accountId: string;

  supported: boolean;

  constraints?: {
    maxPayloadSize?: number;
    supportedFormats?: string[];
    callbackMode?: string[];
    rateLimit?: number;
  };

  requirements?: {
    permissions: string[];
    identityType?: string;
  };

  fallbackCapabilities?: string[];
}
```

它的职责包括：

- 查询能力；
- 检查权限；
- 匹配 Provider；
- 选择账号；
- 执行降级；
- 处理平台限制；
- 记录调用结果。

这比单纯的 `getCapabilities()` 更接近一个真正可运行的多平台能力系统。

---

### 八、最值得关注的一个架构问题：不要把跨平台协作和跨平台路由混为一谈

这两个概念需要分开。

**跨平台协作（Cross-platform Collaboration）**

指一个业务过程使用多个平台的不同能力。

例如：

```text
腾讯文档创建报告
       ↓
飞书请求审批
       ↓
钉钉创建待办
```

**跨平台路由（Cross-platform Routing）**

指同一个交互请求可以被投递到不同的平台。

例如：

```text
请求负责人审批
       ↓
根据身份、策略、可用能力
       ├── 飞书
       ├── 企业微信
       └── 钉钉
```

两者虽然有关联，但实现逻辑不同。

前者需要流程执行、资源关联和补偿机制。

后者需要用户身份映射、渠道选择、权限验证和决策去重。

我建议先建设跨平台协作能力，再建设智能路由。

否则，一开始就做多 IM 自动切换，容易出现重复通知、重复审批和决策冲突。

---

### 九、重新规划产品路线


    M1 · 基础重构
    **从 agent-lark-ui 进化为 Collaboration Core**

    - 统一 Interaction Protocol
    - Request State Machine
    - Capability Registry
    - ResourceReference
    - Interaction Receipt
    - 保留现有 Fast-ACK、Card 2.0、表格渲染能力

    目标：Agent 不再直接依赖飞书 API。



    M2 · 多平台 Channel
    **接入飞书、企业微信、钉钉**

    - 复用飞书 `@larksuite/channel`
    - 复用企业微信 `@wecom/aibot-node-sdk`
    - 复用钉钉 Stream SDK + OpenAPI SDK
    - 统一消息事件和决策回调

    目标：同一交互请求可以在三个 IM 中执行。



    M3 · 企业协作 Provider
    **扩展文档、待办、日历、会议**

    - Tencent Docs Provider
    - Feishu Docs Provider
    - WeCom Workspace Provider
    - DingTalk Collaboration Provider

    目标：一个 Agent Execution 可以引用、创建和操作跨平台资源。



    M4 · 协作编排
    **跨平台协作流程**

    - 多步骤执行
    - 持久化执行记录
    - Saga 补偿
    - 失败恢复
    - 跨平台审计

    目标：Agent 能发起完整的跨系统协作过程。



    M5 · 智能协作路由
    **按人、场景和能力选择协作入口**

    - 人员身份映射
    - IM 渠道策略
    - 多账号路由
    - 超时升级
    - 多渠道容灾
    - 决策冲突处理

    目标：Agent 只描述协作意图，系统决定如何触达人。


### 十、我对这次架构调整的最终判断

这次调研让我认为，原先的架构还需要做一次重要升级。

| 原来的思路 | 调整后的思路 |
|---|---|
| 多 IM 适配 | 多协作平台适配 |
| IM Provider | Capability Provider |
| 统一消息协议 | 统一协作协议 |
| 卡片渲染 | 多场域交互呈现 |
| Agent 发消息 | Agent 发起协作意图 |
| 消息回执 | 交互回执 + 资源引用 + 执行回执 |
| 单次交互 | 跨系统协作过程 |

但我不建议把它做成一个庞大的企业自动化平台。

它的核心仍然应该是 Agent 协作，而不是替代企业现有的 OA、文档系统、任务管理系统。

**我认为最有价值的产品边界是：**

> Agent 负责思考和执行，企业协作平台提供人员、通信和业务资源，Agent Collaboration Middleware 负责把 Agent 的协作意图转换为跨系统的可靠协作行为，并将结果反馈给 Agent。

这也意味着 `agent-lark-ui` 不应该简单地继续扩展为 `agent-im-ui`，而应该逐步演进为一个更高层的协作基础设施。

#### 十一、下一步有一个需要先确定的关键问题

在进入正式架构 PRD 前，我认为需要确定产品的资源管理边界：

**你希望这个中间件只操作用户已经授权的企业协作平台，还是也要承担统一的企业身份、人员映射、资源目录和权限管理？**

我的建议是第一阶段采用前者：

- 连接各平台已有企业账号；
- 维护 Provider 账号和授权凭证；
- 读取必要的用户身份映射；
- 由原平台负责资源权限；
- 中间件负责交互级授权、审计和执行记录。

不要在第一阶段重建企业组织架构和统一权限中心。这会显著扩大产品边界，而且容易与飞书、企业微信、钉钉已有的组织权限体系冲突。

等跨平台协作闭环验证成立后，再决定是否需要独立的企业身份与资源目录服务。

---

## 第二轮：Composio 赛道冲击下的重新定位

**提问（14:54）**

如果做成这个现有竞品太多了，之前调研的compisio好像就是类似的产品，提供任意互联网产品的对接服务

**回答**

你的判断是对的，而且这会直接影响我们是否应该继续按之前的方向做产品。

我认为需要重新审视上一轮提出的 **Agent Collaboration Middleware**：如果继续把它定义为“连接 Agent 与各种互联网产品，统一提供工具调用、认证、执行和协作能力”，那确实已经进入 Composio 等产品的核心竞争范围。

但这里有一个更重要的判断：

**我们可能不应该再做一个连接所有互联网产品的 Agent Integration Platform。**

应该先弄清楚 Composio 已经做到哪里，以及它没有解决什么问题，再决定我们的产品边界。

#### 一、Composio 已经不是简单的 API 连接器



    ****Composio****

    官网：[composio.dev](https://composio.dev/) · GitHub：[ComposioHQ/composio](https://github.com/ComposioHQ/composio)


截至目前，Composio 已经从早期的第三方工具集成平台，发展成面向 Agent 的工具接入和执行基础设施。

它的核心能力包括：

| 能力 | Composio 的实现 |
|---|---|
| 应用连接 | 大量第三方应用 Toolkit |
| 工具发现 | 根据 Agent 意图动态搜索工具 |
| 认证授权 | OAuth、API Key、用户级账号连接 |
| 凭证管理 | 管理凭证、Token 刷新，避免暴露给 Agent |
| 工具执行 | 统一执行不同应用的 Action |
| Agent 接入 | SDK、MCP、CLI、框架适配器 |
| 事件触发 | Triggers，监听外部应用事件 |
| 执行环境 | Sandbox，支持在连接账号上下文中运行代码 |
| 企业治理 | 身份、策略、审计和权限治理能力 |

官方文档目前展示了 1,500+ 应用接入能力，GitHub 仓库介绍则使用了 2,000+ Toolkits 的表述。具体数字会随目录和统计口径变化，不宜作为架构判断依据。

它甚至提供了我们上一轮计划建设的部分能力：

- Agent 通过 MCP 获取工具。
- Agent 根据任务动态发现需要的工具。
- 不同用户使用各自授权的第三方账号。
- Agent 调用工具后获得执行结果。
- 外部事件可以触发 Agent。
- 多种 Agent Framework 可以复用同一套集成能力。

这意味着，上一轮架构中的以下模块已经有非常强的竞品重叠：

- Capability Registry
- Provider Connector
- Authentication & Authorization
- Tool Discovery
- Tool Execution
- MCP Adapter
- Trigger/Event Adapter
- Sandbox

如果我们重新开发这些模块，实际上是在重复建设 Composio 已经投入大量资源建设的产品。

#### 二、Composio 以及相关竞品已经形成一个独立赛道

不能只看 Composio，还需要看它周围的产品。




      ****Nango****

      [官网](https://www.nango.dev/) · [GitHub](https://github.com/NangoHQ/nango)

      强调开发者可控的集成代码、认证管理、Webhook 和数据同步。适合希望掌握连接器实现的团队。






      ****Pipedream****

      [官网](https://pipedream.com/)

      提供大量 API 集成、认证和工作流执行能力，也支持面向 Agent 的 Connect 产品。






      ****Arcade.dev****

      [官网](https://www.arcade.dev/)

      更强调 Agent 执行工具时的用户授权和权限控制。






      ****Zapier****

      [官网](https://zapier.com/)

      通过 Zapier MCP 将大量应用操作能力暴露给 Agent，优势是应用生态和非开发者工作流。



它们的侧重点不同，但都在争夺一个位置：

**成为 Agent 访问外部软件和执行外部操作的统一入口。**

Composio、Nango、Arcade、Pipedream 和 Zapier 的产品定位及差异可以参考各自官方文档。

#### 三、那么我们之前的产品规划，究竟有多少与它们重叠？

我把上一轮架构重新拆开。

| 原规划模块 | 与 Composio 的重叠 | 我的判断 |
|---|---|---|
| 多平台 Connector | 极高 | 不应该重复建设 |
| MCP / SDK / CLI | 极高 | 应复用现有生态 |
| OAuth / 凭证管理 | 极高 | 不应该自建通用认证平台 |
| Capability Registry | 高 | 不需要重新建设通用工具目录 |
| Tool Discovery | 极高 | 直接复用成熟产品 |
| Tool Execution | 极高 | 不应该成为核心产品 |
| Trigger / Event | 高 | 优先复用现有能力 |
| Agent 与 IM 通信 | 中 | Channel SDK 已经有成熟实现 |
| 人工审批与决策 | 部分重叠 | 需要进一步明确差异 |
| 长期等待与状态恢复 | 部分重叠 | 需要验证竞品实现深度 |
| 跨渠道交互呈现 | 较低 | 可能形成差异化 |
| Agent Execution 与人工决策关联 | 较低 | 值得深入研究 |
| 人工决策结果回传与应用确认 | 较低 | 值得深入研究 |
| 面向研发 Agent 的协作交互 | 可能较低 | 有垂直场景价值 |

这里我想修正此前一个判断：

**Capability Registry 不应该是我们重新建设的核心模块。**

通用应用工具的发现、连接和调用，应该尽可能交给 Composio、Nango 这样的产品。

我们应该研究的是：Agent 与人之间的协作，是否存在这些产品没有充分解决的基础设施问题。

---

#### 四、重新寻找产品差异化：Agent 的工具调用和 Agent 的人机协作不是同一个问题

这是我认为最值得深入的分界线。

先看两个典型场景。

##### 场景 A：Agent 操作外部软件

用户要求：

> 帮我读取今天的邮件，整理项目进展，然后更新 Jira。

Agent 的执行过程：

```text
Agent
  │
  ├── 查询 Gmail
  │
  ├── 分析邮件
  │
  ├── 更新 Jira
  │
  └── 返回结果
```

这里的核心问题是：

- 如何连接 Gmail？
- 如何授权？
- 如何调用 Jira？
- 如何执行 API？
- 如何处理失败？

这是 Composio 的核心业务。

##### 场景 B：Agent 需要人参与协作

用户要求：

> 帮我完成这个 PR，但合并前必须经过技术负责人审批。

Agent 的执行过程：

```text
Agent Execution
      │
      ▼
完成代码修改
      │
      ▼
提交 PR
      │
      ▼
需要人工决策
      │
      ▼
创建人工决策请求
      │
      ▼
通知技术负责人
      │
      ▼
等待人工审批
      │
      ├── 拒绝：携带意见返回 Agent
      │
      └── 批准：Agent 继续执行
                    │
                    ▼
              验证合并结果
                    │
                    ▼
              返回执行回执
```

这里的核心问题不是 API 连接，而是：

- 什么情况下 Agent 应该请求人？
- 应该请求谁？
- 请求中需要携带哪些上下文？
- 人通过哪个渠道参与？
- 多个人是否可以同时处理？
- 是否需要多人审批？
- 人的决策如何与 Agent Execution 关联？
- Agent 是否真正接收并应用了决策？
- Agent 崩溃后，等待中的请求如何恢复？
- 人的反馈如何进入下一轮 Agent 推理？

这属于另一类基础设施问题。

Composio 的文档确实提供工具执行、用户授权和策略治理能力，但这些不等同于一个完整的 Agent-Human 协作运行时。是否已有更深入的审批、等待和恢复能力，还需要专门验证，不能仅凭产品定位断言它完全没有。

#### 五、我建议把产品重新收窄到一个明确方向

  建议重新定位
  **Agent Collaboration Runtime**
  **面向长时间运行、多 Agent 协作的人工决策与交互基础设施。**

  它不负责让 Agent 连接所有互联网产品，而是负责 Agent 在执行过程中，如何可靠地向人请求协作、获得决策，并将决策结果重新注入执行过程。

这意味着我们不再把“连接多少个平台”作为产品价值，而把下面五个能力作为核心。

##### 1. Collaboration Protocol：协作协议

让 Agent 通过统一语义表达协作需求。

```typescript
type CollaborationIntent =
  | "notify"
  | "request_approval"
  | "request_choice"
  | "request_input"
  | "request_handoff"
  | "request_review"
  | "report_progress";
```

这不是简单的消息 API，而是 Agent 与人的协作意图协议。

##### 2. Decision Runtime：决策运行时

负责：

- 决策请求持久化；
- 状态机；
- 幂等；
- 并发决策；
- 超时；
- 撤销；
- 重试；
- 崩溃恢复；
- 决策结果投递；
- Agent 应用结果确认。

这一层应该成为产品的技术核心。

##### 3. Human Routing：人工参与者路由

例如：

```text
需要技术审批
      │
      ▼
查找目标审批人
      │
      ▼
判断其可用渠道
      │
      ├── 飞书
      ├── 企业微信
      └── 钉钉
      │
      ▼
投递审批请求
```

这里不是把同一条消息广播到三个 IM，而是基于人员身份、授权关系、策略和渠道可达性，选择合适的交互入口。

##### 4. Interaction Surface：多场域交互界面

这才是飞书、企业微信、钉钉等 SDK 的价值所在。

不仅可以在 IM 里交互，还可以：

- 在 IM 卡片里审批；
- 在文档中评论；
- 在会议中确认；
- 在任务系统中处理；
- 在移动端完成补充输入。

不过，这一层需要区分交互入口和决策权威：文档评论可以作为反馈输入，但不能自动等价于正式审批，除非对应策略明确授权。

##### 5. Execution Feedback：执行反馈

这是我认为非常重要、也容易被忽略的能力。

人的审批结果并不代表 Agent 已经执行成功。

必须明确区分：

```text
Decision Received
       ↓
Decision Delivered
       ↓
Decision Applied
       ↓
Execution Completed
```

例如，技术负责人已经批准 PR 合并，但 Agent 还没有执行合并。

此时交互请求可以是 `RESOLVED`，但 Agent Execution 仍然是 `WAITING_FOR_RESUME` 或 `RUNNING`，不能混为一谈。

---

#### 六、调整后的架构：Composio 作为外部能力层，而不是竞争对手

```mermaid
flowchart TB
    subgraph AGENT["Agent Runtime"]
        A1["Codex"]
        A2["Claude Code"]
        A3["Orca / OpenClaw"]
        A4["Custom Agent"]
    end

    subgraph EXT["External Integration Infrastructure"]
        C1["Composio"]
        C2["Nango / Custom MCP"]
        C3["Platform Native SDKs"]
    end

    subgraph CORE["Our Product: Agent Collaboration Runtime"]
        R1["Collaboration Protocol"]
        R2["Decision Runtime"]
        R3["Human Routing"]
        R4["Execution Context"]
        R5["Receipt & Audit"]
        R6["Recovery & Resume"]
    end

    subgraph SURFACE["Interaction Surface"]
        S1["Feishu Channel"]
        S2["WeCom Channel"]
        S3["DingTalk Channel"]
        S4["Document / Review Surface"]
    end

    subgraph HUMAN["Human"]
        H1["Approver"]
        H2["Reviewer"]
        H3["Operator"]
    end

    AGENT <-->|"工具调用"| EXT
    AGENT <-->|"协作请求 / 决策结果"| CORE
    CORE <--> SURFACE
    SURFACE <--> HUMAN
    EXT -.->|"提供连接和业务操作能力"| AGENT
```

这里的边界非常明确：

| 领域 | 由谁负责 |
|---|---|
| Agent 调用 Gmail、Jira、Notion 等工具 | Composio / Nango |
| Agent 调用企业内部 API | 自有 MCP / API |
| 飞书、企业微信、钉钉底层通信 | 官方 Channel SDK |
| 人工审批和交互请求 | 我们的 Collaboration Runtime |
| 决策状态、恢复、回执 | 我们的 Collaboration Runtime |
| Agent 是否恢复执行 | Agent Runtime |
| 跨 Agent 的任务分配 | 外部 Agent Orchestrator |

需要注意，Composio 并不是我们系统中所有外部能力的必经网关。对于官方 Channel SDK 或特定企业内部系统，直接接入可能更合适。

---

#### 七、但我还想提出一个更尖锐的问题：这个产品是否值得独立存在？

我的判断是：**值得研究，但目前还不足以证明它一定值得独立开发成一个产品。**

原因是人工审批本身并不新鲜。

GitHub PR Review、Jira Approval、飞书审批、企业微信审批、钉钉审批，都能完成某种形式的人工决策。

我们必须证明的是：

> 当 Agent 变成长期运行、多 Agent 并行、跨工具执行的主体之后，传统协作系统是否无法可靠地处理 Agent 的人工介入需求？

如果答案是肯定的，产品空间才成立。

我建议用三个真实工程问题来验证：

| 验证问题 | 需要证明的能力 |
|---|---|
| Agent 在多个 Worktree 并行工作，需要不同人员分别审批，如何避免决策错配？ | Execution 关联与决策隔离 |
| Agent 请求人工审批后，运行环境重启，如何恢复等待中的请求？ | 持久化状态与恢复 |
| 人在飞书点击批准，但 Agent 没有收到结果，如何避免重复审批或错误继续执行？ | 投递保证、幂等与应用回执 |

这三个问题都来自 Agent 长时间运行、多任务并行和异步协作的真实工程环境，不是为了创造新概念而创造新功能。

特别是第三个问题，传统 IM 的消息已读、卡片回调成功，并不能证明 Agent 已经应用了决策。

---

#### 八、我建议暂时停止扩展上一轮的产品路线

先不要做：

- 通用互联网产品连接器；
- 通用 OAuth 管理；
- 通用工具发现；
- 通用 API 执行引擎；
- 通用企业工作流引擎；
- 自建企业通讯录和权限中心。

这些领域已有成熟竞品。

先验证一个更小、但更明确的产品：

**让任何 Agent Runtime 都能发起人工协作请求，让任何支持的交互渠道都能完成决策，并保证结果可靠地回到原始 Execution。**

这会让现有 `agent-lark-ui` 的价值更清晰：

- 保留已有的飞书 Card 2.0、Fast-ACK、DecisionRequest 和 Request Store。
- 逐步抽象 Channel SPI，接入企业微信和钉钉。
- 增加 Agent Execution 关联和决策回执。
- 不建设通用 Connector Catalog。
- 需要文档、任务或其他 SaaS 操作时，直接集成 Composio 或平台原生 API。

**我认为真正值得下注的不是“让 Agent 能操作所有互联网产品”，而是“让 Agent 在需要人的时候，能够可靠地找到人、与人协作，并继续完成任务”。**

这两个方向的产品边界、研发投入和竞品格局完全不同。

下一步最有价值的是做一份 Composio、Arcade、Nango 与我们设想的 Collaboration Runtime 的逐项能力矩阵，尤其验证它们在人工决策生命周期、异步恢复和 Agent Execution 关联上的真实实现深度。

---

## 第三轮：收敛到"人的决策信息流"

**提问（15:01）**

更多的应该是借助IM天然的Feed信息流模式，为人在决策过程中所需要的信息做呈现，提升人的决策效率、降低人在决策过程中资料获取的成本；让Agent更好的为人服务，让不同厂商的Agent尽可能的沉淀在自身的业务流程内，Agent本身的执行效率和Agent侧的Feed流，都属于Agent厂商需要考虑的事，我们主要解决人这一侧的信息流呈现问题

**回答**

这个定位比前面讨论的 `Agent Collaboration Runtime` 更准确，也更有产品边界。

你真正要解决的不是 **Agent 如何调用工具、如何协作、如何管理任务**，而是：

**当 Agent 把一个需要人参与的事项交给人时，如何利用 IM 天然的信息流和交互能力，把完成决策所需的信息组织好、呈现好，让人以更低的信息获取成本完成判断，并把决策结果交还给 Agent。**

这里有一个关键转变：产品的中心不是 Agent 的执行过程，而是人的决策过程。

Agent 厂商继续负责 Agent Runtime、任务编排、执行状态、Agent 侧 Feed；你提供的是一个跨 Agent 厂商、跨 IM 平台的 **Human Decision Feed（人的决策信息流）**。这个英文名称是对产品能力的描述，不是行业标准产品类别。

#### 1. 产品应该围绕“决策信息流”设计，而不是围绕“审批”设计

审批只是决策信息流中的一种场景。人的决策需求远不止点击同意或拒绝：

| 人的决策需求 | Agent 应提供的信息 | 人的交互 |
|---|---|---|
| 判断是否可以交付 | PR、Diff、测试结果、Review 意见、验收标准 | Approve / Request Changes |
| 判断技术方案 | 备选方案、ADR、影响范围、成本与风险 | 选择方案、补充意见 |
| 判断异常如何处理 | 异常上下文、历史处理记录、影响对象、建议动作 | 选择处置策略 |
| 判断是否需要介入 | 当前进度、阻塞原因、已尝试方案、待决事项 | 接管、指导、继续委托 |
| 判断是否授权操作 | 操作目标、具体变更、权限范围、回滚方式 | 授权、拒绝、限定范围 |

核心不是把更多消息推送给人，而是把**做出判断所需的信息，压缩成一个可以直接决策的上下文**。

这也意味着产品不能只做卡片渲染。它需要解决三个问题：

1. **信息聚合**：从 Agent 提供的上下文以及关联资源中，组织决策所需的材料。
2. **信息编排**：按决策任务组织信息，突出结论、差异、风险和待确认项，而不是简单堆砌链接。
3. **信息交互**：让人能在 Feed 中完成判断、追问、补充约束，并将结构化结果返回给 Agent。

#### 2. IM Feed 是交付界面，不是产品的全部

IM 的天然优势是：人已经在里面工作，消息具有到达性，卡片可以承载结构化内容，交互结果也能通过回调返回。

但要注意一个产品边界：

**Feed 负责让人发现和处理决策事项，决策工作区负责让人看清楚复杂信息。**

不能期待一张 IM 卡片承载所有信息。特别是研发场景：

- PR 摘要可以直接展示在 Feed。
- 核心 Diff 可以展示关键片段，完整 Diff 跳转 GitHub。
- 测试结果展示失败项和验证范围，详细日志按需展开。
- 多方案比较可以在卡片中展示摘要，复杂 ADR 跳转文档。
- 历史决策可以作为上下文引用，不必每次重复推送。

  **一个决策事项的典型呈现**

    **PR #218：是否允许合并？**
    待决策

  由 Agent 提交 · 关联 Goal：统一交付验证协议

  **Agent 的判断摘要**

  核心实现已完成，单元测试通过，但集成验证存在一个未覆盖的异常分支。

  **决策所需证据**
  - 通过 单元测试：128/128
  - 通过 独立代码评审：2 轮
  - 待确认 异常分支的集成测试覆盖
  - 关联材料 PR Diff、验证报告、ADR

  **Agent 建议**

  暂不合并。建议补充异常分支测试后重新验证。




      **查看证据**


      **要求补充验证**


      **确认合并**


  *示意界面：重点是决策信息结构，不代表某个 IM 的实际组件规范。*

这个例子中，真正有价值的不是三个按钮，而是 Agent 已经把人需要阅读的材料、需要判断的问题和建议行动组织在一起。

#### 3. 这和 Composio 的边界在哪里？

Composio 的核心是让 Agent 获得外部应用的工具、认证和执行能力；它也已经支持工具执行前的 Human Approval，并通过 MCP elicitation 等机制请求用户授权。

所以不能把“人机审批”当成差异化能力。

你要做的差异在于：

| 维度 | Composio 侧重点 | 你要做的侧重点 |
|---|---|---|
| 核心用户 | Agent 开发者 | Agent 使用者、业务决策者 |
| 核心问题 | Agent 如何连接和调用外部工具 | 人如何低成本理解并处理 Agent 提交的事项 |
| 核心对象 | Tool、Session、Connection、Execution | 决策事项、决策上下文、信息材料、人的反馈 |
| 人机交互 | 授权工具执行 | 阅读、比较、判断、追问、反馈 |
| 主要价值 | 扩展 Agent 的行动能力 | 提升人的决策效率 |

这里还有一个值得注意的信号：Slack 已经在其消息元数据和 Activity Feed 体系中支持结构化事件、Agent-to-human 工作流，以及可直接操作的审批交互；飞书也有 Feed 开放能力，能够把重要信息做成更丰富的消息流卡片。

这说明你的方向有平台基础，但也说明**单纯把卡片放进 IM Feed，不构成护城河**。

#### 4. 真正值得构建的核心能力

我建议把产品拆成四个能力层，而不是继续按 IM 厂商划分功能。


    **Decision Context · 决策上下文**

    Agent 提交什么事项、为什么需要人判断、判断需要哪些证据、有哪些选项、Agent 有什么建议。


    ↓


    **Information Composition · 信息组织**

    聚合关联材料，生成摘要、差异对比、风险提示、证据索引，按决策复杂度选择展示形式。


    ↓


    **Feed Presentation · 信息流呈现**

    通过飞书、企微、钉钉等 IM 的原生消息流、卡片、表格、附件等能力呈现。


    ↓


    **Human Feedback · 人的反馈**

    收集决定、补充意见、追问、修改约束，并将结构化结果返回发起事项的 Agent。


其中，我认为最值得投入的是前两层。

IM Provider 适配是必要的基础设施，但不是核心产品价值。人的反馈闭环也必须有，但不应该把它做成另一个 Agent 工作流引擎。

##### 4.1 决策上下文标准化

不同厂商的 Agent 不应该为了接入你的产品而改变自身的执行架构。它们只需要在需要人参与时，提交一份标准化的决策上下文。

例如：

```yaml
decision:
  id: DEC-2026-001
  type: pr_review
  title: 是否允许 PR #218 合并？

  summary:
    problem: 集成测试覆盖存在缺口
    recommendation: request_changes

  evidence:
    - type: github_pr
      ref: https://github.com/org/repo/pull/218
    - type: test_report
      ref: https://example.com/test-report/218
    - type: adr
      ref: https://example.com/adr/0012

  options:
    - id: approve
      label: 允许合并
    - id: request_changes
      label: 要求补充测试
    - id: reject
      label: 拒绝方案

  response:
    required: true
    allow_comment: true
```

这只是示意结构，不是已经定义好的协议。

这里有一个重要设计原则：**Agent 提供业务判断上下文，你负责把它变成人容易理解和处理的信息。**

不要要求 Agent 把所有原始材料都塞进请求里，也不要要求 Agent 预先生成某个 IM 的卡片 JSON。

##### 4.2 决策材料的按需获取与组织

我认为这是产品最有机会建立差异化的地方。

例如，一个 PR 合并决策可能关联：

- GitHub PR、Commits、Diff、Review；
- CI/CD 测试报告；
- Issue 和 Goal；
- ADR、设计文档；
- 历史决策及其结果。

人不应该为了做一个决定，在五个系统之间来回切换。

产品可以根据决策类型，自动组织这些材料：

| 信息组织能力 | 作用 |
|---|---|
| 结论摘要 | 快速理解为什么需要决策 |
| 证据聚合 | 减少跨系统查找 |
| 差异呈现 | 快速识别方案或版本变化 |
| 风险提取 | 突出可能影响决策的关键问题 |
| 历史关联 | 避免重复讨论已经决定过的问题 |
| 深度展开 | 允许人查看原始证据，避免只相信 Agent 的总结 |

但这里需要设定可信度边界：Agent 生成的摘要是观点，原始 PR、测试报告和评审记录才是证据。产品不能把两者混为一谈。

##### 4.3 Feed 信息管理

我认为不能把 Feed 理解成简单的消息推送。它应该具备一些面向人的信息管理能力：

- 待我决策：需要我采取行动的事项。
- 等待他人：我发起或关注、但当前不需要我处理的事项。
- 已处理：已经完成决策的事项。
- 重要更新：已有决策事项发生变化，需要重新关注。
- 关联事项：同一个业务目标或项目下的相关决策。

注意，这些是产品内部的信息组织视图，不意味着要自己开发一个完整的消息客户端。优先利用 IM 原生 Feed、卡片和消息交互能力。

---

#### 5. 对现有 agent-lark-ui 的影响

这意味着现有项目的定位需要调整，但不需要推倒重来。

| 现有能力 | 新定位 |
|---|---|
| Card 2.0 Renderer | Feed Presentation Provider |
| DecisionRequest | Decision Context 的交互载体 |
| Fast-ACK Callback | Human Feedback 的可靠接收 |
| Request Store | 决策事项状态存储 |
| Image / Table | 决策材料呈现组件 |
| WebSocket Bridge | IM 事件接入适配器 |
| Orca Adapter | Agent Runtime 接入适配器 |

后续应该新增的核心能力：

1. **Decision Context Schema**：定义 Agent 如何提交决策事项。
2. **Evidence Resolver**：根据资源引用获取、整理决策材料。
3. **Decision Composer**：根据事项类型和信息复杂度组织内容。
4. **Feed Publisher**：统一向不同 IM 发布信息。
5. **Feedback Adapter**：将人的决策和补充信息返回原始 Agent。

其中 Evidence Resolver 不应演变成 Composio 的替代品。优先支持少数高价值数据源，例如 GitHub、CI 报告和文档系统，必要时复用已有连接器。

#### 6. 我建议的产品边界

应该做

- 跨 Agent 厂商的统一决策上下文协议。
- 决策所需资料的聚合、摘要、比较和展示。
- 基于 IM 原生 Feed 的多渠道信息呈现。
- 人的决策、反馈、追问和补充约束。
- 决策事项的去重、状态追踪和更新提醒。
- 原始证据可追溯，决策结果可回传。

不应该做

- Agent Runtime 和 Agent 执行调度。
- Agent 之间的任务分发与协作。
- Agent 侧的任务 Feed。
- 通用 SaaS 工具调用平台。
- 通用审批流引擎。
- 企业级流程编排和组织权限管理平台。
- 再造一个独立 IM 或完整协作工作台。

#### 7. 产品差异化需要验证什么？

我认为目前最关键的不是继续增加功能，而是验证下面三个假设：

**假设一：决策信息组织能显著降低人的信息获取成本。**

同样一个 PR Review 任务，原来需要人打开 GitHub、CI、ADR 等多个页面，使用产品后能否在 IM 中直接理解大部分关键问题？

**假设二：不同 Agent 厂商可以共享同一套人的决策界面。**

无论请求来自 Codex、Claude Code、Orca，还是其他企业 Agent，人的处理方式是否一致？是否可以做到 Agent 厂商不需要深度集成？

**假设三：IM 原生 Feed 足以承载大多数决策任务。**

简单决策直接在卡片完成，复杂决策通过关联材料或扩展工作区完成。是否能减少人切换系统的次数，而不是制造更多消息噪音？

另外有一个竞争风险必须正视：Slack 已经在探索 Activity Feed、结构化消息和 Agent-to-human 工作流，飞书也已经提供 Feed 卡片能力。 因此，如果产品只是统一封装不同 IM 的卡片 API，长期很容易被 IM 平台本身覆盖。

真正需要沉淀的是跨 Agent 的决策上下文模型、跨系统证据组织能力，以及面向人的信息呈现策略。

---

**我的最终判断：这个产品应该从“Agent 协作中间件”收敛为“面向人的 Agent 决策信息流基础设施”。**

我会把它的核心价值概括为：

> Agent 负责执行，IM 负责触达，产品负责让人看懂、判断和反馈。

这比做一个通用 Agent Collaboration Platform 更聚焦，也更符合你现有 `agent-lark-ui` 的技术积累。

下一步最值得做的，是先定义一套完整的 **Decision Context Schema + 决策材料组织模型**，再用 PR Review、技术方案选择、异常处置三个真实研发场景验证它，而不是先扩展更多 IM Provider。

---

If you want, I can:

- 继续描述IM Feed价值
- 举例说明信息聚合与编排
- 探讨信息交互的关键设计

---

## 附录：对话中引用的链接（去重）

以下为分享数据中的引用链接，已去除图片占位与追踪参数，按出现顺序去重。

- https://viasocket.com/discovery/compare/best-integration-layers-for-ai-agents
- https://daehnhardt.com/blog/2026/10/09/composio-alternatives-mcp-integration-platforms/
- https://github.com/easy-wx/qq-doc/blob/main/README.md
- https://apps.apple.com/cn/app/%E9%92%89%E9%92%89-ai%E6%97%B6%E4%BB%A3%E7%9A%84%E5%B7%A5%E4%BD%9C%E6%96%B9%E5%BC%8F/id1435447041?mt=12
- https://cloud.tencent.com/document/product/1323/133503
- https://dingtalk.apifox.cn/doc-3537963
- https://cloud.tencent.cn/document/product/1759/138126
- https://www.nango.dev/
- https://main.qcloudimg.com/raw/document/product/pdf/1663_83955_cn.pdf#page=7
- https://cloud.tencent.com.cn/product/tdb
- https://github.com/ComposioHQ/composio/blob/next/docs/content/docs/quickstart.mdx
- https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs
- https://www.arcade.dev/
- https://github.com/composiohq/composio
- https://github.com/WecomTeam
- https://open-dingtalk.github.io/developerpedia/docs/learn/card/intro/
- https://composio.dev/enterprise
- https://github.com/larksuite/channel-sdk-python/releases
- https://github.com/WecomTeam/wecom-openclaw-plugin
- https://github.com/larksuite/channel-sdk-node/blob/main/README.zh.md
- https://cloud.tencent.com/document/api/1759/138126
- https://docs.composio.dev/docs
- https://qinglian.tencent.com/apps/details/doc/
- https://docs.slack.dev/messaging/creating-interactive-messages/
- https://open.larkoffice.com/document/im-v2/overview
- https://github.com/larksuite/channel-sdk-node
- https://s.apifox.cn/apidoc/docs-site/467052/api-142252940
- https://cloud.tencent.com/product/tdb
- https://www.npmjs.com/package/%40wecom/aibot-node-sdk
- https://cloud.tencent.cn/document/product/1301/126222
- https://developer.cloud.tencent.cn/mcp/server/11803
- https://open-dingtalk.github.io/developerpedia/docs/develop/sdk/overview/
- https://github.com/open-dingtalk
- https://github.com/ComposioHQ/composio
- https://docs.qq.com/
- https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs/blob/main/README.md
- https://docs.composio.dev/
- https://www.g2.com/products/nango/reviews
- https://composio.dev/
- https://zapier.com/
- https://cloud.tencent.com.cn/document/api/1759/105058
- https://imopen.dingtalk.com/imopen_first/imopen_feature
- https://pipedream.com/apps/demandbase
- https://docs.composio.dev/docs/governance/approvals
- https://www.tencent.com/zh-cn/products/tencent-docs/
- https://github.com/WecomTeam/wecom-cli
- https://docs.composio.dev/docs/quickstart
- https://docs.composio.dev/docs/sessions-via-mcp
- https://github.com/WecomTeam/aibot-node-sdk
- https://github.com/NangoHQ/nango
- https://apptopia.com/ios/app/1087897068/about
- https://docs.composio.dev/docs/governance/approvals?cta_placement=developers-faq-docs
- https://docs.slack.dev/messaging/message-metadata/
- https://main.qcloudimg.com/raw/document/debug/product/pdf/1301_58512_cn.pdf#page=188
- https://pypi.org/project/qq-doc/
- https://pipedream.com/
- https://github.com/larksuite/node-sdk/blob/main/docs/channel.md
- https://docs.composio.dev/docs/sessions-vs-direct-execution
- https://www.php.cn/faq/2222563.html
- https://cloud.tencent.com/document/product/1759/138126
- https://www.gasup.ai/
- https://docs.composio.dev/docs/quickstart?cta_placement=developers-close-docs
- https://slack.com/help/articles/19693583638803-Get-your-work-done-from-the-Activity-view
- https://s.apifox.cn/apidoc/docs-site/406014/doc-417793
- https://open.dingtalk.com/document/development/ai-card-template
- https://cloud.tencent.cn/document/product/1759/121473
- https://github.com/larksuite/channel-sdk-java
- https://github.com/larksuite/node-sdk/blob/main/README.md
- https://composio.dev/blog/secure-openclaw-moltbot-clawdbot-setup
- https://github.com/ComposioHQ/composio/blob/next/skills/composio/references/platform.md
- https://docs.slack.dev/interactivity/
- https://dingtalk.apifox.cn/doc-3546886
- https://github.com/go-sphere/wecom-bot-api/blob/master/API.md
- https://finance.yahoo.com/news/arcade-dev-authors-core-mcp-220100723.html
- https://github.com/ComposioHQ/composio/blob/next/skills/composio/references/for-you.md
- https://cloud.tencent.com/document/product/1759/105058
