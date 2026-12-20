# agent-lark-ui

Feishu / Lark human-in-the-loop decision UI toolkit for AI agents: adaptive
Card 2.0 decision cards, adaptive buttons and tables, CLI senders, a WebSocket
bridge, and a local stdio MCP server.

- Repository: <https://github.com/JustinIanAI/agent-lark-ui>
- Releases: <https://github.com/JustinIanAI/agent-lark-ui/releases>

## Why this exists — Human-Centered Information Presentation

Agent output arrives as plain chat text: decisions get lost between lines,
long messages raise parsing cost, and nothing guides the reader to the
decision that needs an answer. `agent-lark-ui` applies one five-layer
vocabulary to the problem, and every layer is grounded in a capability that
already ships in `v0.9.1`.

| Layer | English | Chinese | Grounding in shipped `v0.9.1` capability |
| --- | --- | --- | --- |
| Problem | Attention Fragmentation | 注意力碎片化 | Agent output scatters decisions across plain-text lines and lost threads |
| Theory | Extraneous Cognitive Load | 外在认知负荷 | Unstructured long messages and flat tables raise reading and parsing cost |
| Design means | Attentional Guidance | 注意力引导 | Card 2.0 header/body hierarchy, three-tier adaptive buttons, semantic tables, eight templates, fast-ACK reaction, feed de-duplication |
| Design goal | Attentional Focus | 注意力聚焦 | Deterministic Compositional UI Runtime (`src/ui-composer.mjs`, `src/im-capability.mjs`, `src/card-budget.mjs`, `src/feed-dedup.mjs`) and Durable Inbound Delivery (`v0.9.1`) |
| Overall philosophy | Human-Centered Information Presentation | 以人为中心的信息呈现 | MCP server + CLI + bridge present decisions, status and receipts as structured UI |

- **Attention Fragmentation** is the problem: an agent's decision request, status
  and receipt are scattered across plain-text chat lines and lost threads.
  `agent-lark-send` turns one `DecisionRequest` into a structured **Card 2.0**
  card instead of prose.
- **Extraneous Cognitive Load** is the theory: unstructured long messages and
  flat tables raise the reading and parsing cost. The adaptive table renderer
  and semantic blocks format evidence deterministically.
- **Attentional Guidance** is the design means: Card 2.0 header/body hierarchy,
  three-tier adaptive buttons, semantic tables, the eight built-in templates,
  fast-ACK reactions and feed de-duplication steer the reader to the choice.
- **Attentional Focus** is the design goal: the deterministic Compositional UI
  Runtime (`src/ui-composer.mjs`, `src/im-capability.mjs`,
  `src/card-budget.mjs`, `src/feed-dedup.mjs`) plus Durable Inbound Delivery
  (`v0.9.1`, `src/inbound-inbox.mjs`) keep decisions and replies ordered.
- **Human-Centered Information Presentation** is the overall philosophy: the
  MCP server, the six CLI entrypoints and the resident bridge present every
  decision, status and receipt as structured UI.

## What ships in v0.9.1

- **Card 2.0** decision cards for `approval`, `single_choice` and
  `action_trigger` requests, with three-tier adaptive buttons and semantic
  tables (`native_table`, `kv_cards`, `wide_fallback`).
- **Eight built-in templates**: `pr-review`, `contract-change`,
  `tech-decision`, `execution-blocked`, `info-request`,
  `resource-coordination`, `risk-authorization`, `release-approval`.
- **Compositional UI Runtime**: deterministic composition
  (`src/ui-composer.mjs`), capability profiles (`src/im-capability.mjs`),
  card budgets (`src/card-budget.mjs`) and feed de-duplication
  (`src/feed-dedup.mjs`).
- **Durable Inbound Delivery** (`v0.9.1`): opt-in local inbox
  (`src/inbound-inbox.mjs`) with per-chat coalescing, idempotent dispatch and
  acknowledgement.
- **MCP server**: local stdio JSON-RPC server exposing ten tools.
- **CLI**: six bins — `agent-lark-send`, `agent-lark-reply`,
  `agent-lark-bridge`, `agent-lark-image`, `agent-lark-table`,
  `agent-lark-mcp`.
- A bidirectional image channel, `merge_forward` expansion, a best-effort
  reaction lifecycle, and a resident WebSocket bridge.

## Install (before v1.0.0)

The package is **not yet published on the npm registry**. Use one of the
tag-tarball paths below:

1. **One-off run with `npx`** (no global install):

   ```sh
   npx --package https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz agent-lark-send --help
   ```

2. **Global install from the tag tarball**:

   ```sh
   npm install -g https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz
   agent-lark-send --help
   ```

3. **Clone** (for contributors and running the test suite):

   ```sh
   git clone --branch v0.9.1 https://github.com/JustinIanAI/agent-lark-ui.git && cd agent-lark-ui && npm install && npm test
   ```

4. **Registry install is planned for `v1.0.0`** — the package is not yet published on the npm registry, so `npm install -g agent-lark-ui` will only work after `v1.0.0` is published.

Upgrade by reinstalling a newer tag tarball and restarting long-running
processes; uninstall with `npm uninstall -g agent-lark-ui`. See
[`docs/QUICKSTART.md`](docs/QUICKSTART.md) for the full upgrade and uninstall
steps.

## Configure the env file

`AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env` is the one mechanism that
works for every entrypoint: CLI, MCP and bridge.

- CLI tools that parse argv also accept
  `--env-file /absolute/path/to/agent-lark-ui.env`; an explicit flag wins over
  `AGENT_ENV_FILE`.
- Resolution order: explicit `--env-file` → `AGENT_ENV_FILE` →
  `FEISHU_BRIDGE_ENV_FILE` → `FEISHU_ENV_FILE` → `<package-root>/.env`.
- **A `.env` file in the current working directory is not read.**
- `agent-lark-bridge` and `agent-lark-mcp` do not parse argv and do not accept
  `--env-file`; inject `AGENT_ENV_FILE` through the environment.
- `.env.example` ships inside the package. Copy the template from the
  installed package and lock it down:

  ```sh
  cp "$(npm root -g)/agent-lark-ui/.env.example" /absolute/path/to/agent-lark-ui.env
  chmod 600 /absolute/path/to/agent-lark-ui.env
  ```

Fill in `LARK_APP_ID` (or `FEISHU_APP_ID`), `LARK_APP_SECRET` (or
`FEISHU_APP_SECRET`), `AGENT_WEBHOOK_URL` (required by the bridge) and
`ALLOWED_USER_IDS` (fail-closed allowlist). Never commit the env file, and
keep its permissions at `chmod 600`.

## Five-minute quick start

Preview a Card 2.0 decision card offline (`--dry-run` sends nothing to Feishu
and needs no network):

```sh
agent-lark-send --request - --dry-run --json <<'JSON'
{"request_id":"req_example_001","source_bot":"assistant","goal_id":"goal_example","item_id":1,"kind":"single_choice","title":"Pick one","summary":"Pick one option.","urgency":"normal","options":[{"id":"a","label":"Option A","style":"primary"},{"id":"b","label":"Option B","style":"default"}]}
JSON
```

Send the same card to a chat:

```sh
AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env agent-lark-send --request - --chat-id oc_example_chat_001 --json <<'JSON'
{"request_id":"req_example_001","source_bot":"assistant","goal_id":"goal_example","item_id":1,"kind":"single_choice","title":"Pick one","summary":"Pick one option.","urgency":"normal","options":[{"id":"a","label":"Option A","style":"primary"},{"id":"b","label":"Option B","style":"default"}]}
JSON
```

Preview a table card:

```sh
agent-lark-table --table - --dry-run --json <<'JSON'
{"title":"Example metrics","columns":[{"name":"service","display_name":"Service"},{"name":"status","display_name":"Status"}],"rows":[{"service":"api","status":"ok"}]}
JSON
```

Start the resident bridge (it requires `AGENT_WEBHOOK_URL`):

```sh
AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env agent-lark-bridge
```

For a global install, the shipped sample files resolve from the installed
package root, for example
`--request "$(npm root -g)/agent-lark-ui/examples/single-choice-request.json"`
or `--table "$(npm root -g)/agent-lark-ui/examples/table-native-metrics.json"`.

Start here:

- [`docs/QUICKSTART.md`](docs/QUICKSTART.md) — install, Feishu permissions,
  `.env`, dry-run, first live send, bridge, limitations and troubleshooting.
- [`docs/INTEGRATIONS.md`](docs/INTEGRATIONS.md) — Codex CLI, Claude Code,
  Cursor and generic stdio MCP clients, skill installation, persistent bridge.
- [`docs/AGENT-ONBOARDING.md`](docs/AGENT-ONBOARDING.md) — copy-pasteable
  prompts for a human and for an agent.
- [`docs/permissions/feishu-minimal-send.json`](docs/permissions/feishu-minimal-send.json)
  — minimal outbound message-send permission template.
- [`docs/permissions/feishu-full-bridge.json`](docs/permissions/feishu-full-bridge.json)
  — full-bridge permission template.

## Documentation map

| Document | Purpose |
| --- | --- |
| [`docs/QUICKSTART.md`](docs/QUICKSTART.md) | Operator quickstart from install to first live card and the bridge |
| [`docs/INTEGRATIONS.md`](docs/INTEGRATIONS.md) | MCP client configuration, skill install, persistent bridge operation |
| [`docs/AGENT-ONBOARDING.md`](docs/AGENT-ONBOARDING.md) | Safe human/agent onboarding prompts |
| [`docs/permissions/feishu-minimal-send.json`](docs/permissions/feishu-minimal-send.json) | Importable minimal Feishu scope template |
| [`docs/permissions/feishu-full-bridge.json`](docs/permissions/feishu-full-bridge.json) | Importable full-bridge Feishu scope template |
| [`docs/protocol.md`](docs/protocol.md) | Full wire protocol, callback and rollout specification |
| [`docs/card-previews.md`](docs/card-previews.md) | Generated Card 2.0 JSON previews |
| [`skills/agent-lark-ui/SKILL.md`](skills/agent-lark-ui/SKILL.md) | Progressive-disclosure routing index for agents |
| [`CHANGELOG.md`](CHANGELOG.md) | Release history |

## CLI reference

| Bin | Purpose |
| --- | --- |
| `agent-lark-send` | Send or preview a `DecisionRequest` as Card 2.0; compile built-in and external templates; manage lifecycle and execution receipts |
| `agent-lark-reply` | Send or reply with text or Card 2.0 Markdown, with optional working→done reaction transition |
| `agent-lark-bridge` | Resident WebSocket long-connection bridge for `im.message.receive_v1` forwarding and `card.action.trigger` callbacks |
| `agent-lark-image` | Upload and send an image message or Card 2.0 `img` embed |
| `agent-lark-table` | Render and send a three-tier adaptive Card 2.0 table |
| `agent-lark-mcp` | Local stdio MCP server entrypoint (newline-delimited JSON-RPC 2.0) |

The argv-parsing CLIs print usage with `--help` (for example
`agent-lark-send --help`). `agent-lark-bridge` reads its configuration from the
environment and the env file, and `agent-lark-mcp` speaks JSON-RPC over
stdin/stdout without parsing argv.

## MCP server

`agent-lark-mcp` exposes ten local tools:

- `list_decision_templates`
- `get_decision_template_schema`
- `get_ui_blocks_schema`
- `send_decision_card`
- `invalidate_decision_card`
- `cancel_decision_card`
- `mark_decision_applied`
- `mark_decision_failed`
- `get_decision_status`
- `get_decision_metrics`

See [`docs/INTEGRATIONS.md`](docs/INTEGRATIONS.md) for copy-pasteable Codex
CLI, Claude Code, Cursor and generic stdio MCP client configuration, always
with `AGENT_ENV_FILE` in the client env block.

## External templates (declarative JSON v1) security

External templates are pure declarative JSON — no JavaScript, `eval`, dynamic
import or raw Card JSON. They load only in template modes (`--list-templates`,
`--template-file`, `--templates-dir`, and the `AGENT_LARK_TEMPLATES_DIR`
environment fallback):

- Format v1 is marked by `template_schema_version: "1.0"` and requires
  `template`, `version`, `description`, `title_template`, `summary_template`,
  `fields`, `blocks` and a compiling `minimal_example`. Caps: template strings
  ≤ 20000 UTF-16 code units and ≤ 64 placeholders; `string_list` ≤ 20 items;
  input/render caps 262144 chars; external files ≤ 262144 bytes.
- External templates compile through `validateDecisionRequest()` and the
  allowlisted block renderer only. They default to `allow_input: false` and
  fail closed with `MISSING_REQUIRED_EVIDENCE` when required evidence is
  absent.
- Unknown or forbidden keys, reserved input field names, raw `actions`/`table`
  blocks, `payload` options and raw Card/HTML bypasses fail with
  `INVALID_EXTERNAL_TEMPLATE`.
- Atomic loading: collisions with built-ins, registered templates or duplicate
  external names return `TEMPLATE_NAME_CONFLICT` with zero templates loaded.
- Path hardening returns `TEMPLATE_PATH_UNSAFE` for NUL/C0/DEL controls
  (U+0000–U+001F, U+007F), `..` segments, path escapes, final leaf/root
  symlinks and non-regular files (FIFOs, devices, sockets). The canonical root
  uses `realpathSync`, entries are checked with `lstatSync`, candidates are
  opened once with `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`, size/type are checked with
  `fstatSync`, and reads are bounded 64 KiB chunks from that fd only. C1
  controls (U+0080–U+009F) are not rejected as path characters.
- Loader failures throw `ExternalTemplateLoadError` in MCP startup and print
  scrubbed diagnostics; descriptors, schemas, examples, compile results and
  errors are sanitized with active secrets and clean `http(s)` URLs are
  preserved. Clean, deterministic `scrub` rules keep diagnostics single-line.

## Configuration

`.env.example` is the canonical template shipped in the package; copy it to
your operator-owned path (see the env-file section above) and keep it at
`chmod 600`. Placeholders are shown only; never commit real credentials.

| Variable | Purpose |
| --- | --- |
| `AGENT_LARK_DEFAULT_TITLE` | Fallback Card 2.0 header title for `agent-lark-reply --format card` replies that have neither `--title` nor a leading heading (default `通知`; not in `.env.example`). An invalid value falls through to `通知`. |
| `LARK_APP_ID` / `FEISHU_APP_ID` | App ID (either name works; `cli_xxxxxxxxxxxxxxxx` placeholder). |
| `LARK_APP_SECRET` / `FEISHU_APP_SECRET` | App Secret (placeholder `your_app_secret_here`). |
| `AGENT_WEBHOOK_URL` | Required for the bridge; POST target for events and decisions. |
| `AGENT_WEBHOOK_FORMAT` | `generic` (default) or `orca-inbound`. |
| `WEBHOOK_MAX_RETRIES` | Retries for transient webhook failures (network errors, HTTP `429`/`5xx`); integer `0..5`, default `2`. |
| `ALLOWED_USER_IDS` | Fail-closed comma-separated operator `open_id` allowlist (`FEISHU_ALLOWED_OPEN_IDS` fallback). |
| `ALLOWED_CHAT_IDS` | Optional chat allowlist; empty allows all chats. |
| `AGENT_GROUP_REQUIRE_MENTION` | Group messages must mention the bot (default `true`). |
| `FEISHU_ACK_EMOJI` / `AGENT_ACK_EMOJI` | Working reaction on accepted messages (default `OnIt`; `none`/`off`/`false` disables). |
| `FEISHU_DONE_EMOJI` / `AGENT_DONE_EMOJI` | Completion reaction after a `--message-id` reply (default `DONE`; `none`/`off`/`false` disables). |
| `AGENT_TARGET_LABEL` | Target label on processing / retry cards (default `Agent`). |
| `AGENT_LARK_TIMEZONE` | Optional IANA timezone for timestamps displayed on decision cards; defaults to the host local timezone. |
| `AGENT_HITL_STORE` | Decision store path (default `.runtime/hitl-requests.json`). |
| `AGENT_MEDIA_ENABLED` | Download inbound message images (default `true`). |
| `AGENT_MEDIA_DIR` | Media cache directory (default `.runtime/media`). |
| `AGENT_MEDIA_MAX_BYTES` / `MEDIA_MAX_BYTES` | Max inbound download size in bytes (default `10485760`). |
| `AGENT_MEDIA_UPLOAD_MAX_BYTES` | Max outbound upload size in bytes (default `10485760`). |
| `AGENT_MEDIA_TTL_MS` / `MEDIA_TTL_MS` | Media cache TTL in ms (default `86400000`). |
| `AGENT_MEDIA_MAX_FILES` / `MEDIA_MAX_FILES` | Max cached media files (default `200`). |
| `AGENT_MERGE_FORWARD_MAX_DEPTH` | merge_forward nesting depth cap (default `3`). |
| `AGENT_MERGE_FORWARD_MAX_MESSAGES` | Max expanded leaf messages (default `50`). |
| `AGENT_MERGE_FORWARD_MAX_ITEM_CHARS` | Per-message char cap (default `2000`). |
| `AGENT_MERGE_FORWARD_MAX_TOTAL_CHARS` | Whole transcript char cap, footer included (default `12000`). |
| `AGENT_MERGE_FORWARD_TIMEOUT_MS` | Total deadline shared by expansion API calls (default `10000`). |
| `AGENT_LARK_INBOUND_INBOX_DIR` | Opt-in durable inbound inbox directory; unset keeps the direct-forward path. |
| `AGENT_LARK_INBOUND_COALESCE_MS` | Same-chat burst window in ms (default `1500` when the inbox is on; `0` disables coalescing). |
| `AGENT_LARK_INBOUND_ACK_TIMEOUT_MS` | End-to-end ACK timeout in ms (default `60000`; `0` disables retry). |
| `AGENT_LARK_INBOUND_MAX_RETRIES` | Additional dispatch attempts after the first (default `5`). |
| `AGENT_LARK_INBOUND_SWEEP_MS` | Watermark sweep interval in ms (default `60000`). |
| `AGENT_LARK_INBOUND_RETENTION_MS` | Acked-record GC window in ms (default `86400000`). |
| `AGENT_LARK_INBOUND_SWEEP_BOOTSTRAP_MS` | First-cursor look-back in ms (default `86400000`). |
| `AGENT_LARK_INBOUND_SWEEP_MAX_PAGES` | Max `im.message.list` pages per chat per sweep (default `20`). |
| `AGENT_ENV_FILE` | Explicit env file path (legacy `FEISHU_BRIDGE_ENV_FILE` / `FEISHU_ENV_FILE` accepted); CLI tools also accept `--env-file`. |
| `LOG_LEVEL` | `debug` \| `info` \| `warn` \| `error` \| `silent`. |
| `AGENT_LARK_TEMPLATES_DIR` | External template directory used when no explicit template flag is present (template modes only). |

## Current limitations (v0.9.1)

- **Not on npm yet.** The package is `not yet published on the npm registry`;
  registry installation is planned for `v1.0.0`. Until then, install from the
  `v0.9.1` tag tarball or a clone.
- **Local HITL completion needs the bridge.** Card clicks resolve back to an
  agent only when `agent-lark-bridge` is running with a reachable
  `AGENT_WEBHOOK_URL`. There is no `wait_for_decision` MCP tool and no
  local-only bridge mode yet; Wave 2 adds them.
- **No `FEISHU_CHAT_ID` env default.** `FEISHU_CHAT_ID` is not read by the
  runtime; pass `--chat-id` (CLI) or `chat_id` (MCP tool) explicitly. Wave 2
  may add an env default.
- **Feishu mainland domain only.** The SDK domain is fixed to
  `sdk.Domain.Feishu` (`open.feishu.cn`); there is no `FEISHU_DOMAIN` override
  yet. Wave 2 adds `FEISHU_DOMAIN`.

## Repository layout

```text
agent-lark-ui/
├── bin/                          # CLI entrypoints and the stdio MCP server
├── docs/
│   ├── QUICKSTART.md
│   ├── INTEGRATIONS.md
│   ├── AGENT-ONBOARDING.md
│   ├── permissions/
│   │   ├── feishu-minimal-send.json
│   │   └── feishu-full-bridge.json
│   ├── protocol.md
│   └── card-previews.md
├── examples/                     # synthetic DecisionRequest, TableSpec and Markdown samples
├── scripts/
│   ├── check-leaks.mjs
│   └── user-docs-onboarding-guard.mjs
├── skills/agent-lark-ui/SKILL.md
├── src/
├── test/
├── .env.example
├── LICENSE
└── README.md
```

## Development and tests

```sh
npm test
npm run check:leaks
npm run check:docs-onboarding
```

The suite uses Node's built-in `node:test` runner. Contributor shortcuts use
npm scripts only: `npm test`, `npm run check:leaks`,
`npm run check:docs-onboarding`, `npm run send`, and `npm run start`.

## License

MIT © 2026 JustinIanAI
