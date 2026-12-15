# agent-lark-ui

> Feishu / Lark human-in-the-loop decision UI toolkit for AI agents — adaptive
> Card 2.0 decision cards, desktop + mobile three-tier adaptive buttons
> (including owner-selected A1 row-split), a fast-ACK callback loop that never
> trips `200672`, a cross-process hot-sync store, CLI senders and a WebSocket
> bridge.
>
> 面向飞书 / Lark AI Agent 的人机决策 UI 工具包：自适应 Card 2.0 决策卡、桌面端与移动端三级自适应按钮布局（含 A1 左说明右短按钮行拆分）、fast-ACK 杜绝 `200672` 回调超时、跨进程热同步状态存储、CLI 与长连接桥接。

- Node.js **≥ 22** (ESM, zero extra runtime dependencies beyond the official `@larksuiteoapi/node-sdk`)
- Single WebSocket long connection for both `im.message.receive_v1` and `card.action.trigger`
- Fail-closed allowlists by default
- Wire protocol `agent_hitl_v1` (legacy `orca_hitl_v1` callback values accepted)
- MIT licensed

## Why `agent-lark-ui` exists

AI agents are great at producing work, but asking a human to make a decision
inside Feishu/Lark chat is still painful in practice:

| Pain point | What `agent-lark-ui` does |
| --- | --- |
| **Plain-text walls** — agents dump Markdown into chat and wait for "yes". | One canonical `DecisionRequest` renders a structured **Card 2.0** (`approval`, `single_choice`, `action_trigger`) with long details folded into a `collapsible_panel`. |
| **Squashed desktop & mobile buttons** — side-by-side columns clip long labels on desktop, and Mobile buttons ellipsize single-line text after ~14–16 CJK chars. | Three-tier adaptive layout: A1 `row_split` whenever any option has a `description` or a label > 28 visual units (left multi-line markdown `weight: 4` + right short `width: "default"` button, `hr` separated); otherwise `<= 2` short labels (`<= 20` units) use one horizontal flow `column_set`; `3–4` options or labels 21–28 units stack as direct `width: "fill"` buttons; `> 4` options use a `select_static` form. |
| **`200672` callback timeouts** — Feishu kills card callbacks after ~3s if the handler awaits slow work. | The callback handler **fast-ACKs synchronously** (<50ms) with a locked processing card and delivers to your webhook in the background. |
| **Double clicks & duplicate deliveries** — race conditions cause duplicate actions. | Atomic store transitions (`pending → processing → resolved / pending`), event dedupe and a single-winner `beginProcessing` guarantee one delivery per decision. |
| **CLI / bridge state desync** — a one-shot CLI sends a card, the resident bridge never sees it. | `HitlRequestStore` hot-syncs from disk using an inode/size/mtime fingerprint, merging requests written by other processes. |
| **Agent-runtime lock-in** | Generic structured webhook payloads by default, with an optional `orca-inbound` adapter for pick-field automations. |

## Architecture

```text
Your Agent / CLI
   │  DecisionRequest JSON (approval | single_choice | action_trigger)
   ├─► bin/agent-lark-send.mjs ──► HitlRequestStore (.runtime/hitl-requests.json)
   │            │
   │            └─► Feishu/Lark im.message.create (Card 2.0)
   │
   └─► bin/agent-lark-bridge.mjs (single WSClient long connection)
                 ├─ im.message.receive_v1 ─► webhook adapter ─► AGENT_WEBHOOK_URL
                 └─ card.action.trigger
                        ├─ sync (<50ms): allowlist → protocol → state → beginProcessing
                        │                → return { toast, locked processing card }
                        └─ background: forward webhook → commitResolved / rollbackPending
                                       → patch card to locked resolved / retryable card
```

## Quick Start

```bash
npm install agent-lark-ui   # or clone and run: npm install
cp .env.example .env
# fill in LARK_APP_ID, LARK_APP_SECRET, AGENT_WEBHOOK_URL, ALLOWED_USER_IDS
chmod 600 .env
```

Preview a card without calling Feishu:

```bash
node bin/agent-lark-send.mjs \
  --request examples/single-choice-request.json \
  --dry-run --json
```

Send it to a chat:

```bash
node bin/agent-lark-send.mjs \
  --chat-id oc_example_chat_001 \
  --request examples/single-choice-request.json \
  --json
```

Start the resident bridge (message forwarding + card callbacks):

```bash
node bin/agent-lark-bridge.mjs
```

### Feishu/Lark Developer Console checklist

1. Create a self-built app at [open.feishu.cn](https://open.feishu.cn/app) (or
   Lark international equivalent).
2. Enable **Bot** capability.
3. Under **Events & Callbacks → Event Subscription**, choose **long connection**
   and add `im.message.receive_v1`.
4. Under **Events & Callbacks → Callback Configuration**, add the **card
   callback interaction** (`card.action.trigger`) and choose **receive callbacks
   over long connection**. One `WSClient` handles both.
5. Under **Permissions**, grant `im:message:readonly` plus the send/reply
   permissions used by `agent-lark-reply`.
6. Create and publish an app version so the event/callback configuration takes
   effect.
7. Send a message to the bot, copy the logged `sender_open_id`, and add it to
   `ALLOWED_USER_IDS` (an empty allowlist is fail-closed).

Full details, payload shapes and rollout steps: [`docs/protocol.md`](./docs/protocol.md).

## CLI

### `agent-lark-send` — send a DecisionRequest as Card 2.0

```sh
agent-lark-send --request examples/approval-request.json --chat-id oc_example_chat_001 --json
agent-lark-send --request examples/single-choice-request.json --dry-run --json
```

Options: `--request <path|->`, `--chat-id <oc_...>`, `--store <path>`,
`--env-file <path>`, `--dry-run`, `--json`, `--help`.

### `agent-lark-reply` — send or reply with text / Markdown card

```sh
agent-lark-reply --message-id om_example_msg_001 --text-file report.md --format card --json
printf 'deploy finished' | agent-lark-reply --chat-id oc_example_chat_001 --text-file - 
```

Options: `--message-id <om_...>` or `--chat-id <oc_...>`, `--text` or
`--text-file <path|->`, `--format <text|card>`, `--env-file`, `--json`, `--help`.
Oversized text is chunked safely on line boundaries.

### `agent-lark-bridge` — resident long-connection bridge

```sh
node bin/agent-lark-bridge.mjs
```

Handles `im.message.receive_v1` forwarding and `card.action.trigger` card
decisions over one WebSocket connection.

## SDK API

```js
import {
  normalizeDecisionRequest,
  renderDecisionCard,
  HitlRequestStore,
  createCardActionHandler,
  loadConfig,
  forwardWebhook,
} from 'agent-lark-ui';

const request = normalizeDecisionRequest({
  request_id: 'req_release_001',
  source_bot: 'assistant',
  kind: 'approval',
  title: '批准发布 v1.2.0',
  summary: '发布前检查已通过，等待你的批准。',
  detail_markdown: '### 变更摘要\n- ...',
});

const cardJson = renderDecisionCard(request); // Feishu Card 2.0 JSON
```

Key exports:

- Protocol: `PROTOCOL_VERSION`, `LEGACY_PROTOCOL_VERSION`, `SUPPORTED_PROTOCOLS`,
  `validateDecisionRequest`, `assertValidDecisionRequest`,
  `normalizeDecisionRequest`, `buildActionValue`, `parseActionValue`
- Rendering: `renderDecisionCard`, `renderProcessingDecisionCard`,
  `renderResolvedDecisionCard`, `renderExpiredDecisionCard`, `headerTemplateFor`
- Adaptive button layout: `measureVisualWidth`, `resolveButtonLayoutMode`
  (`'horizontal' | 'vertical' | 'row_split'`), `shouldStackButtonsVertically`,
  `HORIZONTAL_BUTTON_MAX_COUNT` (`2`),
  `HORIZONTAL_BUTTON_MAX_VISUAL_WIDTH` (`20`),
  `MOBILE_BUTTON_MAX_VISUAL_WIDTH` (`28`)
- State: `HitlRequestStore`
- Callback: `createCardActionHandler`
- Bridge & config: `startBridge`, `createIncomingHandler`, `loadConfig`,
  `describeConfig`
- Webhook adapters: `forwardWebhook`, `formatWebhookPayload`,
  `resolveWebhookAdapter`, `buildIncomingMessagePayload`, plus the
  `agent-lark-ui/adapters/orca-inbound` subpath

## Webhook adapters

Set `AGENT_WEBHOOK_FORMAT`:

- `generic` *(default)* — posts the clean structured `agent_hitl_v1` event.
  Card decisions include `event_type`, `protocol`, `request_id`, `source_bot`,
  `goal_id`, `item_id`, `choice_id`, `choice_label`, `choice_payload`,
  `input_text`, `operator_open_id`, `event_id`, `triggered_at`.
- `orca-inbound` — augments card decisions with `sender_open_id`, `chat_id`,
  `message_id`, `root_id` and a readable `text` summary, and maps incoming
  messages to the flat pick-field shape. All structured `agent_hitl_v1` fields
  remain present.

## Configuration

| Variable | Purpose |
| --- | --- |
| `LARK_APP_ID` / `FEISHU_APP_ID` | App ID (either name works; `LARK_*` preferred). |
| `LARK_APP_SECRET` / `FEISHU_APP_SECRET` | App Secret. |
| `AGENT_WEBHOOK_URL` | Required for the bridge; POST target for events and decisions. |
| `AGENT_WEBHOOK_FORMAT` | `generic` (default) or `orca-inbound`. |
| `ALLOWED_USER_IDS` | Fail-closed comma-separated operator `open_id` allowlist (`FEISHU_ALLOWED_OPEN_IDS` fallback). |
| `ALLOWED_CHAT_IDS` | Optional chat allowlist; empty allows all chats. |
| `AGENT_GROUP_REQUIRE_MENTION` | Group messages must mention the bot (default `true`). |
| `AGENT_ACK_EMOJI` | Optional best-effort acknowledgement reaction. |
| `AGENT_TARGET_LABEL` | Target label on processing / retry cards (default `Agent`). |
| `AGENT_HITL_STORE` | Decision store path (default `.runtime/hitl-requests.json`). |
| `AGENT_ENV_FILE` | Explicit env file path (legacy `FEISHU_BRIDGE_ENV_FILE` / `FEISHU_ENV_FILE` accepted). |
| `LOG_LEVEL` | `debug` \| `info` \| `warn` \| `error` \| `silent`. |

## Repository layout

```text
agent-lark-ui/
├── bin/
│   ├── agent-lark-bridge.mjs     # resident WSClient bridge
│   ├── agent-lark-reply.mjs      # text / Markdown card reply CLI
│   └── agent-lark-send.mjs       # send a DecisionRequest as Card 2.0
├── src/
│   ├── hitl-protocol.mjs         # agent_hitl_v1 schema + legacy alias
│   ├── hitl-card.mjs             # Card 2.0 adaptive renderer
│   ├── hitl-store.mjs            # atomic cross-process hot-sync store
│   ├── hitl-callback.mjs         # fast-ACK card.action.trigger engine
│   ├── decision-send.mjs         # send CLI implementation
│   ├── reply.mjs                 # reply CLI implementation
│   ├── bridge.mjs                # WSClient wiring + inbound handler
│   ├── config.mjs                # .env parsing + validation
│   ├── messages.mjs / dedupe.mjs / logger.mjs / sdk.mjs
│   ├── adapters/
│   │   ├── webhook.mjs           # generic webhook transport + registry
│   │   └── orca-inbound.mjs      # optional pick-field adapter
│   └── index.mjs                 # public exports
├── test/                         # node:test suites
├── docs/
│   ├── protocol.md               # full protocol, callback and rollout spec
│   └── card-previews.md          # generated Card 2.0 JSON previews
├── examples/                     # synthetic DecisionRequest JSONs
├── scripts/check-leaks.mjs       # deterministic zero-leak audit
├── .env.example
├── LICENSE
└── README.md
```

## Tests

```sh
npm test
npm run check:leaks
```

The suite uses Node's built-in `node:test` runner and covers protocol validation
(including optional option `description` / `button_label`), Card 2.0 rendering
and the desktop/mobile three-tier adaptive button layout (`horizontal` flow for
`<= 2` short labels; `vertical` `width: "fill"` for `3-4` options or 21–28u
labels; A1 `row_split` left-markdown/right-short-button rows for any
`description` or labels > 28u; `select_static` for `> 4`), atomic store
transitions and cross-process hot-sync, fast-ACK timing (<200ms against a 5s
webhook), rollback/retry, strict Feishu callback responses, webhook adapters,
both CLIs and all examples (including `examples/long-options-row-split.json`).

## License

MIT © 2026 JustinIanAI
