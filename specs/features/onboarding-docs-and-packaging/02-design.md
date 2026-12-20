# 02 — Technical Design

Feature: `onboarding-docs-and-packaging` (Wave 1, Slice A). Specification only;
implementation begins after Gate 1 approval. All required tokens, headings,
arrays and commands in this document are normative and are enforced by
`scripts/user-docs-onboarding-guard.mjs` (rules R1–R7, §8).

---

## 1. Artifact map and dependency graph

Slice A produces ten allowed paths (`04-contract.md` §5):

| Path | Kind | Depends on | Enforced by |
| --- | --- | --- | --- |
| `docs/permissions/feishu-minimal-send.json` | new JSON | §4 | R1 |
| `docs/permissions/feishu-full-bridge.json` | new JSON | §4 | R1 |
| `package.json` | edit (2 additions) | §5 | R5, R7 |
| `scripts/user-docs-onboarding-guard.mjs` | new script | §8 | itself (real-tree run) |
| `test/user-docs-onboarding-guard.test.mjs` | new test | §8 | `npm test` |
| `README.md` | rewrite | §2, §4 | R2, R3, R4, R6 |
| `docs/QUICKSTART.md` | new | §3, §4 | R2, R3, R4, R6 |
| `docs/INTEGRATIONS.md` | new | §6 | R2, R3, R4, R6 |
| `docs/AGENT-ONBOARDING.md` | new | §7 | R2, R3, R4, R6 |
| `specs/features/onboarding-docs-and-packaging/05-evidence.md` | optional edit | §9 | none |

Implementation order (also the TDD order in `03-tasks.md`):
guard + fixture tests → `package.json` → permission JSONs → README →
QUICKSTART → INTEGRATIONS → AGENT-ONBOARDING → real-tree guard wiring →
verification gate.

Nothing under `src/`, `bin/`, `package-lock.json`, `SKILL.md`, `docs/protocol.md`,
`docs/card-previews.md`, `CHANGELOG.md`, or `specs/archive/` is touched.

---

## 2. `README.md` design (A1, A7)

### 2.1 Locked section order

1. `# agent-lark-ui` — one-sentence positioning and the canonical repo /
   release links.
2. `## Why this exists — Human-Centered Information Presentation` — the
   five-layer table (§2.2) and one grounding sentence per layer tying it to a
   shipped `v0.9.1` capability. **This is the first section after the title.**
3. `## What ships in v0.9.1` — capability list (Card 2.0, eight templates,
   three-tier adaptive buttons, semantic tables, Compositional UI Runtime,
   Durable Inbound Delivery, MCP server with ten tools, six CLI bins,
   bidirectional image channel, `merge_forward` expansion, reaction
   lifecycle, resident bridge).
4. `## Install (before v1.0.0)` — honest pre-`v1.0.0` paths (§2.3).
5. `## Configure the env file` — `AGENT_ENV_FILE` / `--env-file` contract
   (§2.4).
6. `## Five-minute quick start` — installed-bin commands only (preview via
   `agent-lark-send ... --dry-run`, send via `agent-lark-send ... --chat-id`,
   `agent-lark-bridge`), and links to the four docs targets.
7. `## Documentation map` — table linking `docs/QUICKSTART.md`,
   `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`,
   `docs/permissions/feishu-minimal-send.json`,
   `docs/permissions/feishu-full-bridge.json`, `docs/protocol.md`,
   `docs/card-previews.md`, `skills/agent-lark-ui/SKILL.md`, `CHANGELOG.md`.
8. `## CLI reference` — six bins with their purpose and `--help` pointer.
9. `## MCP server` — ten tool names and a pointer to
   `docs/INTEGRATIONS.md`.
10. `## External templates (declarative JSON v1) security` — declarative
    JSON only; states the actual control-character rejection scope
    `NUL/C0/DEL` (never the literal `NUL/C0/C1`), external-template loading
    flags/env (`--list-templates`, `--template-file`, `--templates-dir`,
    `AGENT_LARK_TEMPLATES_DIR`), schema and size limits
    (`template_schema_version`, `minimal_example`, `262144`), fail-closed
    error codes and loader hardening tokens (the full 20-token invariant
    list is in §2.2.1).
11. `## Configuration` — table of the env keys from `.env.example` plus the
    reply fallback-title key `AGENT_LARK_DEFAULT_TITLE` (default `通知`; not
    present in `.env.example`), with the exact table row
    ``| `AGENT_LARK_DEFAULT_TITLE` |`` and `通知` inside this section
    (placeholders only; point at `.env.example` as the canonical template
    now shipped in the package). The heading must contain the exact prefix
    `## Configuration` because an existing test slices the README from
    `readme.indexOf('## Configuration')`.
12. `## Current limitations (v0.9.1)` — §2.5.
13. `## Repository layout`, `## Development and tests`, `## License`.
    Contributor commands use npm scripts only (`npm test`,
    `npm run check:leaks`, `npm run check:docs-onboarding`, `npm run send`,
    `npm run start`). `node bin/...` must not appear anywhere in README or
    any of the other three user docs; guard R3 rejects every occurrence.

### 2.2 Five-layer terminology block (exact)

The README must contain all ten terms in this table (order of rows locked):

| Layer | English | Chinese | Grounding in shipped capability |
| --- | --- | --- | --- |
| Problem | Attention Fragmentation | 注意力碎片化 | Agent output scatters decisions across plain-text lines and lost threads |
| Theory | Extraneous Cognitive Load | 外在认知负荷 | Unstructured long messages and flat tables raise reading and parsing cost |
| Design means | Attentional Guidance | 注意力引导 | Card 2.0 header/body hierarchy, three-tier adaptive buttons, semantic tables, eight templates, fast-ACK reaction, feed de-duplication |
| Design goal | Attentional Focus | 注意力聚焦 | Deterministic Compositional UI Runtime (`src/ui-composer.mjs`, `src/im-capability.mjs`, `src/card-budget.mjs`, `src/feed-dedup.mjs`) and Durable Inbound Delivery (`v0.9.1`) |
| Overall philosophy | Human-Centered Information Presentation | 以人为中心的信息呈现 | MCP server + CLI + bridge present decisions, status and receipts as structured UI |

Required English tokens: `Attention Fragmentation`, `Extraneous Cognitive
Load`, `Attentional Guidance`, `Attentional Focus`, `Human-Centered
Information Presentation`. Required Chinese tokens: `注意力碎片化`,
`外在认知负荷`, `注意力引导`, `注意力聚焦`, `以人为中心的信息呈现`.

Required capability tokens in README: `Card 2.0`, `Compositional UI Runtime`,
`Durable Inbound Delivery`, `MCP`, `CLI`; all eight template names —
`pr-review`, `contract-change`, `tech-decision`, `execution-blocked`,
`info-request`, `resource-coordination`, `risk-authorization`,
`release-approval`; all six bin names — `agent-lark-send`,
`agent-lark-reply`, `agent-lark-bridge`, `agent-lark-image`,
`agent-lark-table`, `agent-lark-mcp`.

Required link tokens in README: `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`,
`docs/AGENT-ONBOARDING.md`, `docs/permissions/feishu-minimal-send.json`,
`docs/permissions/feishu-full-bridge.json`.

### 2.2.1 README preservation invariants (existing out-of-scope tests)

Two existing tests outside the Slice A write scope read `README.md`; the
rewrite must keep them green without touching the test files:

1. `test/reply-card-consistency.test.mjs:1045-1051` slices README from
   `readme.indexOf('## Configuration')` and requires, in that slice, the
   exact table row ``| `AGENT_LARK_DEFAULT_TITLE` |`` and the fallback title
   `通知`. `AGENT_LARK_DEFAULT_TITLE` is absent from `.env.example`, so the
   configuration table must add it as a row explicitly (env key
   `AGENT_LARK_DEFAULT_TITLE`, default `通知`, reply fallback header title
   when no title/heading is given; also documented in `src/reply.mjs` usage).
   Guard rule `R2_CONFIG_TABLE` enforces the heading, the row, and `通知`
   within that section (heading line through the next `## ` heading or EOF).
2. `test/security-external-template.test.mjs:543-576` requires README to
   contain `NUL/C0/DEL`, forbids the literal `NUL/C0/C1`, and requires all
   20 tokens below:

```text
contract-change
tech-decision
--list-templates
--template-file
--templates-dir
AGENT_LARK_TEMPLATES_DIR
template_schema_version
minimal_example
TEMPLATE_NAME_CONFLICT
TEMPLATE_PATH_UNSAFE
INVALID_EXTERNAL_TEMPLATE
O_NOFOLLOW
O_NONBLOCK
realpathSync
fstatSync
262144
ExternalTemplateLoadError
allow_input: false
MISSING_REQUIRED_EVIDENCE
scrub
```

Guard rules `R2_TOKEN_MISSING` (for the 20 tokens and `NUL/C0/DEL`) and
`R2_FORBIDDEN_TOKEN` (for the prohibited literal `NUL/C0/C1`) enforce this.

### 2.3 Install section content (pre-`v1.0.0`)

The tag tarball URL is derived from `package.json#version` (guard R3/R6):

```text
https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz
```

The README presents, in this order:
1. **One-off run with `npx`** (no global install):
   `npx --package https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz agent-lark-send --help`
2. **Global install from the tag tarball**:
   `npm install -g https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz`
   then `agent-lark-send --help`.
3. **Clone** (for contributors / running tests):
   `git clone --branch v0.9.1 https://github.com/JustinIanAI/agent-lark-ui.git && cd agent-lark-ui && npm install && npm test`.
4. **Registry install is planned for `v1.0.0`** — the only place
   `npm install -g agent-lark-ui` may appear, on a line that also contains
   `v1.0.0` and states the package is not yet published on the npm registry.
5. **Upgrade / uninstall** pointers to `docs/QUICKSTART.md`.

Prohibited anywhere in README: `node bin/`, `cp .env.example .env`.

### 2.4 Env-file section content

- `AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env` is the one mechanism
  that works for every entrypoint (CLI, MCP, bridge).
- CLI tools that parse argv also accept `--env-file /absolute/path/to/agent-lark-ui.env`
  (explicit flag wins over `AGENT_ENV_FILE`).
- Resolution order (documented plainly): explicit `--env-file` →
  `AGENT_ENV_FILE` → `FEISHU_BRIDGE_ENV_FILE` → `FEISHU_ENV_FILE` →
  `<package-root>/.env`; **a `.env` in the current working directory is not
  read**.
- Create the file by copying the shipped template from the installed package
  (for example `$(npm root -g)/agent-lark-ui/.env.example` for a global
  install) or from the extracted tarball, then `chmod 600` it.
- `.env.example` is listed in `package.json#files` (A4), so every install path
  has it.

### 2.5 Current limitations section (A7, exact)

Heading, in both README and QUICKSTART: `## Current limitations (v0.9.1)`.

Required content (all nine tokens in each section):
1. **Not on npm yet** — `not yet published on the npm registry`; registry
   install is planned for `v1.0.0`.
2. **Local HITL completion needs the bridge** — card clicks resolve back to an
   agent only when `agent-lark-bridge` is running with a reachable
   `AGENT_WEBHOOK_URL`; there is no `wait_for_decision` MCP tool and no
   local-only bridge mode yet (Wave 2).
3. **No `FEISHU_CHAT_ID` env default** — `FEISHU_CHAT_ID` is not read by the
   runtime; pass `--chat-id` (CLI) or `chat_id` (MCP tool) explicitly (Wave 2
   may add an env default).
4. **Feishu mainland domain only** — the SDK domain is fixed to
   `sdk.Domain.Feishu` (`open.feishu.cn`); there is no `FEISHU_DOMAIN`
   override yet (Wave 2).

---

## 3. `docs/QUICKSTART.md` design (A2, A3, A7)

### 3.1 Locked headings (exact strings, in order)

```text
## Prerequisites
## Install, upgrade, and uninstall
## Feishu app and permissions
## Create the .env file
## Offline verification (--dry-run)
## Send your first live Card 2.0
## Run the bridge
## Current limitations (v0.9.1)
## Troubleshooting
```

### 3.2 Section content

- **Prerequisites**: Node.js >= 22 (`package.json#engines.node` is
  `>=22.0.0`); a Feishu self-built app with the Bot capability enabled; a
  target chat id (`oc_...` placeholder, e.g. `oc_example_chat_001`) and the
  user's `open_id` for `ALLOWED_USER_IDS`; operator access to the Feishu
  Open Platform console.
- **Install, upgrade, and uninstall**: the three pre-`v1.0.0` install paths
  from §2.3 (tarball `npx`, tarball global install, clone), with the tag URL
  present verbatim; upgrade = reinstall the newer tag tarball and restart
  long-running processes; uninstall = `npm uninstall -g agent-lark-ui` (and
  delete the operator-owned `.env` file and, if set, the runtime/inbox
  directory); note registry install planned for `v1.0.0` (the only line where
  `npm install agent-lark-ui` may appear, carrying `v1.0.0`).
- **Feishu app and permissions**: step-by-step console walkthrough:
  1. Create a self-built app; enable Bot capability; copy App ID
     (`cli_xxxxxxxxxxxxxxxx` placeholder) and App Secret
     (`your_app_secret_here` placeholder).
  2. Open **Permissions & Scopes**, import the JSON from
     `permissions/feishu-minimal-send.json` (message send APIs only) or
     `permissions/feishu-full-bridge.json` (full bridge). Template
     selection note (normative): the minimal template covers
     `im.message.create` / `im.message.reply` / `im.message.patch` (text,
     Card 2.0, tables without `--image`, decision cards) and does not cover
     image upload. `agent-lark-image` (`src/image-send.mjs:331`) and
     `agent-lark-table --image` in wide-fallback mode
     (`src/table-send.mjs:321`) call `uploadImage` → `im.image.create`
     (`src/media.mjs:646`), which requires `im:resource` (or
     `im:resource:upload`); use `feishu-full-bridge.json`, or append
     `im:resource` to the minimal template when sending images. The JSON
     shape is the Feishu console scope-import
     `{ "scopes": { "tenant": [...], "user": [] } }` shape; the permission
     file path references `docs/permissions/feishu-minimal-send.json` and
     `docs/permissions/feishu-full-bridge.json` must both appear.
  3. **Events & Callbacks**: subscribe to `im.message.receive_v1` (receive
     events over long connection) and add the `card.action.trigger` callback
     (receive callbacks over long connection); one `WSClient` handles both
     (`src/bridge.mjs:1035-1044`).
  4. Publish an app version so scopes and event subscriptions take effect.
  5. The **scope table** (§4.2) follows: one table with a row per scope ID
     (minimal vs full-bridge membership, what it grants, the official
     requirement wording, the verified `src/` call sites). The table must
     contain all eight full-bridge scope strings, both permission filenames,
     and the canonical reaction names `im:message.reactions:write_only` and
     `im:message.reactions:read`. A footnote records that
     `.env.example:130-131` still names older reaction scopes which do not
     match the official catalog and are not used by the templates; `.env.example`
     also names `im:resource` for downloads while the official row lists
     `im:message:readonly` — the full-bridge template includes both.
- **Create the `.env` file**: show an operator-owned path
  `/absolute/path/to/agent-lark-ui.env`, `cp` from the shipped `.env.example`
  (from the global package root or extracted tarball; never the bare
  `cp .env.example .env` form), then `chmod 600 /absolute/path/to/agent-lark-ui.env`,
  then fill in keys: `LARK_APP_ID`/`FEISHU_APP_ID`,
  `LARK_APP_SECRET`/`FEISHU_APP_SECRET`, `AGENT_WEBHOOK_URL` (required by the
  bridge), `ALLOWED_USER_IDS` (fail-closed allowlist), optional
  `ALLOWED_CHAT_IDS`, `AGENT_ENV_FILE`, `AGENT_LARK_INBOUND_INBOX_DIR` (v0.9.1
  Durable Inbound Delivery, opt-in; with `_COALESCE_MS`, `_ACK_TIMEOUT_MS`,
  `_MAX_RETRIES`, `_SWEEP_MS`, `_RETENTION_MS`, `_SWEEP_BOOTSTRAP_MS`,
  `_SWEEP_MAX_PAGES`). Mention `AGENT_ENV_FILE` and `--env-file`; state that
  cwd `.env` is not read.
- **Offline verification (`--dry-run`)**: state plainly that `--dry-run`
  sends nothing to Feishu and needs no network. Every normative command
  must run from any working directory for an installed package (global
  install or `npx --package`) — never a clone-relative `examples/...` path.
  Use self-contained commands (installed bin names; stdin heredocs):
  - `agent-lark-send --request - --dry-run --json <<'JSON'`, followed by a
    compact single-choice DecisionRequest JSON body and the closing `JSON`
    delimiter. The JSON is self-contained, e.g.
    `{"request_id":"req_example_001","source_bot":"assistant","goal_id":"goal_example","item_id":1,"kind":"single_choice","title":"Pick one","summary":"Pick one option.","urgency":"normal","options":[{"id":"a","label":"Option A","style":"primary"},{"id":"b","label":"Option B","style":"default"}]}`
    (verified `exit=0`, `ok:true` from a non-repo cwd).
  - `agent-lark-table --table - --dry-run --json <<'JSON'`, followed by a
    compact table spec and the closing `JSON` delimiter, e.g.
    `{"title":"Example metrics","columns":[{"name":"service","display_name":"Service"},{"name":"status","display_name":"Status"}],"rows":[{"service":"api","status":"ok"}]}`
    (verified `exit=0`, `ok:true`, `mode:"native_table"` from a non-repo
    cwd).
  - `agent-lark-reply --chat-id oc_example_chat_001 --text "hello" --dry-run --json`
    (self-contained; verified `exit=0`, `ok:true` from a non-repo cwd).
  - Optional global-install variant: the shipped sample files resolve from
    the installed package root, e.g.
    `--request "$(npm root -g)/agent-lark-ui/examples/single-choice-request.json"`
    and
    `--table "$(npm root -g)/agent-lark-ui/examples/table-native-metrics.json"`.
  - Why: `--request`/`--table` resolve paths from the current working
    directory (`src/decision-send.mjs:667`, `src/table-send.mjs:207`);
    bare `--request examples/...` / `--table examples/...` exits 2 outside a
    clone (`Request file not found: examples/single-choice-request.json`).
    Guard rule `R3_SAMPLE_PATH` forbids those clone-relative forms in the
    four user docs.
- **Send your first live Card 2.0**:
  `AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env agent-lark-send --request - --chat-id oc_example_chat_001 --json <<'JSON'`
  followed by the same compact single-choice DecisionRequest JSON body and
  the closing `JSON` delimiter (or
  `--env-file /absolute/path/to/agent-lark-ui.env`; for a global install
  the shipped sample can be referenced as
  `--request "$(npm root -g)/agent-lark-ui/examples/single-choice-request.json"`),
  what success looks like (JSON with `ok` / message id), and a pointer to
  `examples/` (resolved from the installed package root) and
  `docs/card-previews.md`.
- **Run the bridge**: `AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env agent-lark-bridge`
  with `AGENT_WEBHOOK_URL` reachable (the bridge requires it); long-connection
  WSClient; SIGINT/SIGTERM graceful shutdown; a 10-second connection hint
  (if not connected, check app credentials and long-connection event
  subscription); optional Durable Inbound Delivery via
  `AGENT_LARK_INBOUND_INBOX_DIR` (v0.9.1) and its replay/ack model; a pointer
  to `docs/INTEGRATIONS.md` for running it persistently; note that a public
  inbound webhook URL is not needed for the bridge's event/callback delivery
  (`docs/protocol.md:1136-1139`).
- **Current limitations (v0.9.1)**: identical four facts and token set as
  §2.5.
- **Troubleshooting**: at minimum these verified failure modes with causes:
  - "Env file not found" — explicit `--env-file` path does not exist.
  - Config missing credentials — neither `LARK_APP_ID`/`FEISHU_APP_ID` nor the
    secret pair is set; remember cwd `.env` is ignored, set `AGENT_ENV_FILE`.
  - Bridge exits at startup — `AGENT_WEBHOOK_URL` is required by the bridge.
  - Bridge connects but receives no messages — app not published, event
    `im.message.receive_v1` not subscribed over long connection, or missing
    receive scopes.
  - Cards send but reactions or reads fail — missing
    `im:message.reactions:write_only` / `im:message.reactions:read` or
    `im:message:readonly` / `im:message.group_msg` (group reads).
  - MCP client shows no tools — wrong `command` / `AGENT_ENV_FILE` in the
    client config; stdio server reads JSON-RPC on stdin.

---

## 4. Feishu permission templates and scope table (A3)

### 4.1 Exact JSON files

`docs/permissions/feishu-minimal-send.json`:

```json
{
  "scopes": {
    "tenant": [
      "im:message:send_as_bot"
    ],
    "user": []
  }
}
```

`docs/permissions/feishu-full-bridge.json`:

```json
{
  "scopes": {
    "tenant": [
      "im:message.group_at_msg:readonly",
      "im:message.group_msg",
      "im:message.p2p_msg:readonly",
      "im:message.reactions:read",
      "im:message.reactions:write_only",
      "im:message:readonly",
      "im:message:send_as_bot",
      "im:resource"
    ],
    "user": []
  }
}
```

Both files: LF newline at EOF, two-space indentation, no trailing comma, no
extra keys. Guard R1 pins exact parsed value and array order.

### 4.2 Scope table (normative — reproduced in `docs/QUICKSTART.md`)

Official requirement rows retrieved 2026-12-20 from the Feishu Open Platform
server docs (document paths under `https://open.feishu.cn/document/server-docs/im-v1/`):

| Scope ID | Tier | Grants | Official requirement (retrieved 2026-12-20) | Verified `src/` call sites |
| --- | --- | --- | --- | --- |
| `im:message:send_as_bot` | minimal + full | Send messages/cards as bot; reply; patch cards | `message/create`, `message/reply`: any one of `im:message`, `im:message:send_as_bot`, `im:message:send`; `message-card/patch`: any one of `im:message`, `im:message:send_as_bot`, `im:message:update` | `client.im.message.create` at `src/reply.mjs:1434`, `src/table-send.mjs:369`, `src/image-send.mjs:373`, `src/decision-send.mjs:1595`, `src/channels/feishu.mjs:177`; `client.im.message.reply` at `src/reply.mjs:1429`, `src/table-send.mjs:364`, `src/image-send.mjs:368`; `client.im.message.patch` at `src/decision-send.mjs:712`, `src/decision-send.mjs:1005`, `src/bridge.mjs:986`, `src/channels/feishu.mjs:216` |
| `im:message:readonly` | full | Read message content; read history; list chat messages | `message/get`, `message/list`: any one of `im:message`, `im:message:readonly`, `im:message.history:readonly`; group-chat reads additionally require `im:message.group_msg` | `client.im.message.get` at `src/bridge.mjs:233`, `src/bridge.mjs:628` (`merge_forward` expansion); `client.im.message.list` at `src/bridge.mjs:819` (history sweep) |
| `im:message.group_msg` | full | Read all group-chat message content/history (sensitive) | Required in addition to the read scope for group-chat `message/get` and `message/list`; also the receive scope for all group messages | Same read call sites as above (`src/bridge.mjs:233`, `:628`, `:819`) and the bridge WS receiver (`src/bridge.mjs:1035-1044`) |
| `im:message.p2p_msg:readonly` | full | Receive P2P messages over the long connection | `message/events/receive` (`im.message.receive_v1`): P2P any one of `im:message.p2p_msg`, `im:message.p2p_msg:readonly` | `sdk.WSClient` + `EventDispatcher` registering `im.message.receive_v1` at `src/bridge.mjs:1032-1044` |
| `im:message.group_at_msg:readonly` | full | Receive group messages that @ the bot | `im.message.receive_v1`: group @-bot any one of `im:message.group_at_msg`, `im:message.group_at_msg:readonly` | Same WS receiver (`src/bridge.mjs:1035-1044`) |
| `im:message.reactions:write_only` | full | Add and delete emoji reactions (fast-ACK, Done, working reaction) | `message-reaction/create`, `message-reaction/delete`: any one of `im:message`, `im:message.reactions:write_only` | `api.create` at `src/reactions.mjs:42`; `api.delete` at `src/reactions.mjs:66` |
| `im:message.reactions:read` | full | List reactions on a message | `message-reaction/list`: any one of `im:message.reactions:read`, `im:message:readonly` | `api.list` at `src/reactions.mjs:103` |
| `im:resource` | full | Upload images (`im.image.create`) for `agent-lark-image` and `agent-lark-table --image` (wide fallback); the repo also historically described it for downloads | `image/create`: any one of `im:resource`, `im:resource:upload`; `message-resource/get` lists `im:message`, `im:message:readonly`, `im:message.history:readonly` (download is covered in full-bridge by `im:message:readonly` and `im:resource`) | Upload: `uploadImage` called at `src/image-send.mjs:331` and `src/table-send.mjs:321` → `client.im.image.create` at `src/media.mjs:646`; download: `client.im.messageResource.get` at `src/media.mjs:381` |

Additional verified statements for the table footnote:
- `card.action.trigger` callback registration is a console Events & Callbacks
  setting (`src/bridge.mjs:1036`); the verified permission rows do not list a
  separate callback scope.
- `.env.example:130-131` names `im:message.reaction:write` and
  `im:message.reaction:read`; the official catalog names
  `im:message.reactions:write_only` and `im:message.reactions:read`. The new
  templates use only the canonical names; `.env.example` is outside the Slice
  A write scope and is unchanged.
- `.env.example:127` and legacy `docs/protocol.md:1136-1138` describe
  `im:resource` as the download scope; the official `message-resource/get`
  row lists the message read scopes instead (the table records both facts).
- No scope outside this table is used in either template. No scope is
  invented.

Other official document paths consulted: `message/create`, `message/reply`,
`message-card/patch`, `message/get`, `message/list`, `message/events/receive`,
`message-reaction/create`, `message-reaction/delete`, `message-reaction/list`,
`image/create`, `message-resource/get`.

---

## 5. `package.json` changes (A4, A8)

Exactly two edits, both additive, applied with minimal diff:

1. In `files` (currently lines 44–53), append `".env.example"` after
   `"LICENSE"`:

```diff
     "CHANGELOG.md",
     "README.md",
-    "LICENSE"
+    "LICENSE",
+    ".env.example"
   ],
```

2. In `scripts` (currently lines 55–61), add the guard script directly after
   `check:leaks`:

```diff
     "check:leaks": "node scripts/check-leaks.mjs",
+    "check:docs-onboarding": "node scripts/user-docs-onboarding-guard.mjs",
     "send": "node bin/agent-lark-send.mjs",
```

Frozen (must be byte-identical after the edit): `name`, `version` (`0.9.1`),
`description`, `type`, `license`, `engines`, `exports`, `bin`, `dependencies`,
all other `scripts` entries, `devDependencies` (absent), and every other key.
`files` must contain zero `specs/` entries (none is added).

---

## 6. `docs/INTEGRATIONS.md` design (A5)

### 6.1 Locked structure

```text
# Integrations
## Before you start
## Codex CLI
## Claude Code
## Cursor and other stdio MCP clients
## Install the agent skill
## Run the bridge persistently
## Troubleshooting
```

### 6.2 Required tokens (guard R2)

`codex mcp add`, `~/.codex/config.toml`, `claude mcp add`, `.mcp.json`,
`mcpServers`, `~/.cursor/mcp.json`, `AGENT_ENV_FILE`, `agent-lark-mcp`,
`agent-lark-bridge`, `systemd`, `SKILL.md`, and the current tag tarball URL
(`https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz`).

### 6.3 Content requirements

- **Before you start**: install the package (§2.3), create the env file with
  `chmod 600`, set `AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env`.
  Canonical MCP launch command (placeholder tarball current version):
  `npx --package https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz agent-lark-mcp`.
  State that `agent-lark-mcp` is a stdio JSON-RPC server (newline-delimited,
  reads stdin, writes stdout; does not parse argv), so all configuration is
  injected by the client via `env` / `-e` / `--env`.
- **Codex CLI**:
  - `codex mcp add agent-lark-ui --env AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env -- npx --package <tarball-url> agent-lark-mcp`
  - TOML form in `~/.codex/config.toml`:
    ```toml
    [mcp_servers.agent-lark-ui]
    command = "npx"
    args = ["--package", "https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz", "agent-lark-mcp"]
    env = { AGENT_ENV_FILE = "/absolute/path/to/agent-lark-ui.env" }
    ```
    (Placeholder env values only; no real paths.)
- **Claude Code**:
  - `claude mcp add --transport stdio agent-lark-ui -e AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env -- npx --package <tarball-url> agent-lark-mcp`
  - Project `.mcp.json` form with `mcpServers` → `agent-lark-ui` →
    `{ "command": "npx", "args": ["--package", "<tarball-url>", "agent-lark-mcp"], "env": { "AGENT_ENV_FILE": "/absolute/path/to/agent-lark-ui.env" } }`.
- **Cursor and other stdio MCP clients**: `~/.cursor/mcp.json` with the same
  `mcpServers` entry; note that any client that accepts a stdio server
  command, args and env map works the same way. Mention that tools are the
  ten MCP tools (`list_decision_templates`, `get_decision_template_schema`,
  `get_ui_blocks_schema`, `send_decision_card`, `invalidate_decision_card`,
  `cancel_decision_card`, `mark_decision_applied`, `mark_decision_failed`,
  `get_decision_status`, `get_decision_metrics`).
- **Install the agent skill**: copy or symlink `skills/agent-lark-ui` (its
  `SKILL.md` is the routing index) into the client's skills directory; do not
  edit `SKILL.md` in this slice.
- **Run the bridge persistently**: `agent-lark-bridge` needs
  `AGENT_ENV_FILE` and a reachable `AGENT_WEBHOOK_URL` in its environment;
  it is a long-running foreground process with graceful SIGINT/SIGTERM. Show
  (a) a generic user-level background-service pattern (supervisor / task
  runner of choice) and (b) a `systemd --user` unit example with
  `Environment=AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env` and
  `ExecStart=agent-lark-bridge`, plus `systemctl --user enable --now`. Wording
  must be OS-neutral ("on Linux with systemd"; "on macOS use your preferred
  user-level process supervisor") and must never use the repository's
  forbidden background-service daemon literal (guard R4).
- **Troubleshooting**: env file not found; missing `AGENT_ENV_FILE` in the
  client env block; bridge exits without `AGENT_WEBHOOK_URL`; no events
  received (app not published / event subscription / receive scopes);
  `node` not found on `PATH`.

---

## 7. `docs/AGENT-ONBOARDING.md` design (A6)

### 7.1 Locked structure

```text
# Agent Onboarding
## What this guide is for
## For Human
## For Agent
## Safety rules
## Expected outputs
```

### 7.2 Required tokens (guard R2)

Headings `## For Human` and `## For Agent`; tokens `FEISHU_APP_ID`,
`FEISHU_APP_SECRET`, `FEISHU_CHAT_ID`, `AGENT_ENV_FILE`, `--dry-run`,
`dry_run`, `--chat-id`, `chmod 600`, `agent-lark-send`, `agent-lark-mcp`,
the tag tarball URL; case-insensitive phrases `never echo`, `explicit
confirmation`, `not yet published on the npm registry`, `v1.0.0`,
`FEISHU_DOMAIN`. No secret-looking values (guard R4).

### 7.3 `## For Human` — copy-pasteable prompt

A single fenced block the human pastes to their agent. It must state:
- Install `agent-lark-ui` from the `v0.9.1` tag tarball URL (not from the npm
  registry; not yet published until `v1.0.0`), or use an existing clone.
- Ask me for exactly three things: my `FEISHU_APP_ID`, `FEISHU_APP_SECRET`,
  and `FEISHU_CHAT_ID` (the target chat id).
- Write the first two into `/absolute/path/to/agent-lark-ui.env` with
  `chmod 600`; never echo secrets; never commit the env file; do not put
  `FEISHU_CHAT_ID` in the env file as a runtime default (the runtime does not
  read it).
- First run a non-destructive `--dry-run` preview; then show me the exact
  live command with values redacted and wait for my explicit confirmation
  before sending anything to Feishu.
- Use `--chat-id <my chat id>` on the CLI (or `chat_id` on the MCP tool).
- Report the installed version, the dry-run result, and any `v0.9.1`
  limitations (bridge + `AGENT_WEBHOOK_URL` required for local HITL
  callbacks; no `wait_for_decision`; no `FEISHU_DOMAIN`; no `FEISHU_CHAT_ID`
  env default).

### 7.4 `## For Agent` — operating instructions

Step-by-step instructions for the agent:
1. Confirm which install mode is available (installed bin on `PATH` vs `npx`
   from the tarball URL).
2. Collect exactly the three values; do not ask for app tokens, tenant
   tokens, or admin credentials.
3. Create the env file at the operator-owned path with `chmod 600`; use
   `umask 077` or equivalent; never write it inside the repository.
4. Validate with `--dry-run` (CLI) or `dry_run: true` (MCP
   `send_decision_card`); show the JSON result.
5. Show the live command with the chat id and message id visible and the
   secret redacted; request explicit confirmation; only then run without
   `--dry-run`.
6. Never echo the secret or print file contents; when reading back config,
   report only key names and "set"/"unset".
7. If the user asks about MCP: register `agent-lark-mcp` per
   `docs/INTEGRATIONS.md` with `AGENT_ENV_FILE` in the env block.
8. If local card-click completion is needed, explain the bridge +
   `AGENT_WEBHOOK_URL` requirement and the `wait_for_decision` gap.
9. Report actual outcomes only; if a command fails, show the sanitized error
   and stop.

### 7.5 `## Safety rules` — explicit list

- Never echo, log, paste, or commit `FEISHU_APP_SECRET` or any token.
- Only ask for the three named values.
- `--dry-run` / `dry_run: true` first, always.
- Explicit human confirmation before any live Feishu send or patch.
- Do not place the env file inside a git repository; `chmod 600`.
- Do not guess chat ids or user ids.

---

## 8. Guard and tests design (A8)

### 8.1 `scripts/user-docs-onboarding-guard.mjs`

- ESM, `#!/usr/bin/env node`, imports only `node:fs`, `node:path`,
  `node:url`, `node:process`. No third-party or runtime dependencies.
- Exports `runGuard({ root, ... })` and `RULES` for tests; when executed as
  the entry module (`process.argv[1]` resolves to this file), parses argv and
  exits with the appropriate code.
- Args: `--root <dir>`, `--json`, `--help`. Unknown args → usage error on
  stderr, exit `2`.
- Default root: `path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')`.
- Reads: `package.json`, `README.md`, `docs/QUICKSTART.md`,
  `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`,
  `docs/permissions/feishu-minimal-send.json`,
  `docs/permissions/feishu-full-bridge.json`. Never writes any file. Never
  reads `.env`, home directories, or anything outside `root`.
- Output:
  - Human: one line per finding — `R<rule-code> <file>: <message>` — then
    `docs-onboarding-guard: <N> finding(s)` or `docs-onboarding-guard: OK`.
  - `--json`: `{ "ok": boolean, "root": string, "findings": [{ "rule": string, "file": string, "message": string }], "summary": { "rules": number, "filesChecked": number, "findings": number } }`.
  - Deterministic ordering: sort by `rule`, `file`, `message`; dedupe exact
    duplicates.
- Exit codes: `0` ok, `1` findings, `2` usage/internal error.

### 8.2 Rule codes and messages

| Code | Checks | Example finding message |
| --- | --- | --- |
| `R1_FILE_MISSING` | required file absent or empty | `required file is missing: docs/QUICKSTART.md` |
| `R1_JSON_INVALID` | permission JSON fails `JSON.parse` | `invalid JSON: ...` |
| `R1_SCHEMA` | root keys ≠ `["scopes"]`, scope keys ≠ `["tenant","user"]`, `user` non-empty, non-string/duplicate/pattern-invalid tenant scope | `permission template schema violation: ...` |
| `R1_SCOPE_SET` | parsed scope arrays differ from locked minimal/full arrays | `feishu-minimal-send.json tenant scopes must equal the locked minimal set` |
| `R2_TERM_MISSING` | README missing any of the 10 terminology terms | `README.md is missing terminology term: Attention Fragmentation` |
| `R2_TOKEN_MISSING` | required token/heading missing in the file where the contract requires it | `<file> is missing required token: <token>` |
| `R2_HEADING_ORDER` | the nine locked QUICKSTART `##` headings do not appear in the locked order (each heading's first occurrence index must be strictly increasing) | `docs/QUICKSTART.md locked headings are out of order: ...` |
| `R2_CONFIG_TABLE` | README lacks a line containing `## Configuration`, or the section from that line to the next `## ` heading / EOF lacks the exact pipe-delimited table row for `AGENT_LARK_DEFAULT_TITLE` or `通知` | `README.md configuration section is missing required row/text: ...` |
| `R2_FORBIDDEN_TOKEN` | README contains the literal `NUL/C0/C1` (must not overstate C1 rejection) | `README.md must not contain the literal NUL/C0/C1` |
| `R2_LIMITATIONS_MISSING` | `## Current limitations (v0.9.1)` heading absent, or required limitation token absent from that section | `<file> limitations section is missing: wait_for_decision` |
| `R3_NODE_BIN` | any `node bin/` occurrence in a user doc | `<file> contains a repository-relative 'node bin/' command` |
| `R3_CP_ENV` | bare `cp .env.example .env` form in a user doc | `<file> contains the broken bare '.env.example -> .env' copy command` |
| `R3_SAMPLE_PATH` | clone-relative sample path (`--request examples/...` or `--table examples/...`) in a user doc | `<file> contains a clone-relative examples/ path in a normative command` |
| `R3_REGISTRY_INSTALL` | line matching `npm install agent-lark-ui` or `npm install -g agent-lark-ui` lacks `v1.0.0` on the same line | `<file> has an unannotated registry install command` |
| `R3_TARBALL_URL` | current tag tarball URL missing from README or QUICKSTART (skipped when `package.json` is unreadable/invalid) | `<file> is missing the current tag tarball URL` |
| `R3_ENV_FLAG` | README lacks `AGENT_ENV_FILE` or `--env-file`; QUICKSTART lacks `AGENT_ENV_FILE` or `--env-file` | `<file> is missing required env-file token: ...` |
| `R4_FORBIDDEN` | any of the six non-path forbidden markers (assembled from fragments) | `<file> contains a forbidden repository marker` (message never prints the matched literal) |
| `R4_HOME_PATH` | the seventh `check-leaks` pattern only: absolute personal home-directory prefix (assembled from fragments); never emitted together with `R4_FORBIDDEN` for the same match | `<file> contains an absolute personal home-directory path` |
| `R4_SECRET` | Bearer token / real-looking secret / app id / chat-user-message id pattern | `<file> contains a secret-like value` |
| `R5_PACKAGING` | `package.json` unreadable/invalid, `files` missing `.env.example`, `files` contains `specs`, or `version` not semver. When `package.json` is unreadable/invalid, only `R5_PACKAGING` is emitted and dependent `R3_TARBALL_URL`, `R6_VERSION_DRIFT`, `R7_NPM_SCRIPT` checks are skipped | `package.json files must include .env.example` / `package.json files must not include specs/` / `package.json version is not valid semver` |
| `R6_VERSION_DRIFT` | `vX.Y.Z` token in a user doc not in `{v<version>, v1.0.0}` | `<file> references stale version token: v0.8.0` |
| `R7_NPM_SCRIPT` | `scripts["check:docs-onboarding"]` missing or not equal to `node scripts/user-docs-onboarding-guard.mjs` | `package.json scripts["check:docs-onboarding"] must equal "node scripts/user-docs-onboarding-guard.mjs"` |

### 8.3 Forbidden-marker assembly

The guard must not itself trip `scripts/check-leaks.mjs`. It mirrors all
seven `check-leaks` patterns by assembling each from fragments, exactly as
`scripts/check-leaks.mjs:6-16` does (two adjacent fragments joined at module
load; never a single source literal). The rules are disjoint: the six
non-path markers map to `R4_FORBIDDEN`; the absolute personal
home-directory prefix (the seventh pattern) maps to `R4_HOME_PATH` only, so
a single match produces one finding, never two. No finding message contains
the matched text; findings name only the rule code and file.

### 8.4 Per-file required-token matrix (normative)

| File | Required tokens / constraints |
| --- | --- |
| `README.md` | 5 EN + 5 ZH terms; `Card 2.0`; `Compositional UI Runtime`; `Durable Inbound Delivery`; `MCP`; `CLI`; 8 template names; 6 bin names; `docs/QUICKSTART.md`; `docs/INTEGRATIONS.md`; `docs/AGENT-ONBOARDING.md`; `docs/permissions/feishu-minimal-send.json`; `docs/permissions/feishu-full-bridge.json`; `AGENT_ENV_FILE`; `--env-file`; `## Configuration` heading with the exact pipe-delimited table row for `AGENT_LARK_DEFAULT_TITLE` and `通知` in that section; `NUL/C0/DEL`; all 20 external-template tokens (§2.2.1); never `NUL/C0/C1`; `## Current limitations (v0.9.1)` + 9 limitation tokens; current tag tarball URL; no `node bin/`; no bare `cp .env.example .env`; no `--request examples/` or `--table examples/` |
| `docs/QUICKSTART.md` | 9 locked headings in order (`R2_HEADING_ORDER`); all 8 full-bridge scope IDs; `permissions/feishu-minimal-send.json`; `permissions/feishu-full-bridge.json`; `im:message.reactions:write_only`; `im:message.reactions:read`; `im:resource` template-selection note; `chmod 600`; `AGENT_ENV_FILE`; `--env-file`; `--dry-run`; `--chat-id`; `AGENT_WEBHOOK_URL`; `ALLOWED_USER_IDS`; `AGENT_LARK_INBOUND_INBOX_DIR`; `## Current limitations (v0.9.1)` + 9 limitation tokens; current tag tarball URL; no `node bin/`; no bare `cp .env.example .env`; no `--request examples/` or `--table examples/`; normative commands self-contained or resolved from the installed package root |
| `docs/INTEGRATIONS.md` | §6.2 token list; no `node bin/`; no bare `cp .env.example .env`; no `--request examples/` or `--table examples/`; `AGENT_ENV_FILE` |
| `docs/AGENT-ONBOARDING.md` | `## For Human`; `## For Agent`; `FEISHU_APP_ID`; `FEISHU_APP_SECRET`; `FEISHU_CHAT_ID`; `AGENT_ENV_FILE`; `--dry-run`; `dry_run`; `--chat-id`; `chmod 600`; `agent-lark-send`; `agent-lark-mcp`; current tag tarball URL; case-insensitive `never echo`, `explicit confirmation`, `not yet published on the npm registry`, `v1.0.0`, `FEISHU_DOMAIN`; no `node bin/`; no bare `cp .env.example .env`; no `--request examples/` or `--table examples/` |
| both permission JSONs | exact §4.1 content; R4 hygiene scan applies |

Limitation tokens (9): `not yet published on the npm registry`, `v1.0.0`,
`agent-lark-bridge`, `AGENT_WEBHOOK_URL`, `wait_for_decision`,
`FEISHU_CHAT_ID`, `--chat-id`, `FEISHU_DOMAIN`, `open.feishu.cn`.

Limitations section extraction: from the line equal to `## Current limitations
(v0.9.1)` up to (not including) the next line starting with `## ` or EOF.

### 8.5 `test/user-docs-onboarding-guard.test.mjs`

- `node:test` + `node:assert/strict`, zero dependencies.
- A `makeValidRoot()` helper builds a temporary directory (`fs.mkdtempSync`
  under `os.tmpdir()`, cleaned in `t.after`) containing a minimal valid
  `package.json` (version `0.9.1`, `files` with `.env.example`, the guard
  script, zero `specs/`), the four Markdown docs carrying every required
  token (built from shared token constants), and the two permission JSONs in
  exact §4.1 form. The fixture docs include the `v1.0.0` registry note, the
  tag tarball URL, and the limitations sections.
- Tests (each mutates one aspect of a fresh valid root, runs the guard
  programmatically and via `node:child_process` `spawnSync` with `--json`,
  asserts exit code `1`, `ok: false`, and the expected rule code present;
  where a mutation is isolated, the test also asserts the exact sorted set
  of rule codes reported):
  1. valid root → exit 0, `ok: true`, `findings: []`.
  2. R1: each required file removed in turn → exact set `[R1_FILE_MISSING]`.
  3. R1: invalid JSON → `R1_JSON_INVALID`.
  4. R1: schema violations (extra root key, missing `user`, non-empty
     `user`, duplicate scope, invalid scope pattern) → `R1_SCHEMA`.
  5. R1: wrong minimal/full scope sets and reversed order → `R1_SCOPE_SET`.
  6. R2: each terminology category (one EN term, one ZH term, one capability
     token, one template, one bin, one link) removed → `R2_TERM_MISSING` or
     `R2_TOKEN_MISSING`.
  7. R2: each locked QUICKSTART heading removed → `R2_TOKEN_MISSING`; swapping
     two locked headings → exact set `[R2_HEADING_ORDER]`; missing
     limitations heading / each limitation token → `R2_LIMITATIONS_MISSING`.
  8. R2: INTEGRATIONS and AGENT-ONBOARDING required tokens removed
     (including the AGENT-ONBOARDING tag tarball URL) → `R2_TOKEN_MISSING`.
  9. R2 README preservation: remove `## Configuration`, the
     `AGENT_LARK_DEFAULT_TITLE` row, or `通知` from that section → exact set
     `[R2_CONFIG_TABLE]`; insert `NUL/C0/C1` → exact set
     `[R2_FORBIDDEN_TOKEN]`; remove `NUL/C0/DEL` or each of the 20
     external-template tokens → `R2_TOKEN_MISSING`.
  10. R3: `node bin/agent-lark-send.mjs` injected → `R3_NODE_BIN`; bare
      `cp .env.example .env` → `R3_CP_ENV`; `--request examples/single-choice-request.json`
      or `--table examples/table-native-metrics.json` injected →
      exact set `[R3_SAMPLE_PATH]`; unannotated
      `npm install -g agent-lark-ui` → `R3_REGISTRY_INSTALL`; annotated line
      with `v1.0.0` passes; tarball URL removed → `R3_TARBALL_URL`;
      `AGENT_ENV_FILE` removed from README or QUICKSTART, or `--env-file`
      removed from README or QUICKSTART → `R3_ENV_FLAG`.
  11. R4: each of the six non-path forbidden markers (assembled at test
      runtime from fragments) injected → exact set `[R4_FORBIDDEN]`; assert
      the finding message does not contain the matched text; the personal
      home-directory prefix (assembled) injected → exact set
      `[R4_HOME_PATH]` (never `R4_FORBIDDEN`); fake secret /
      `cli_`-with-digits / `oc_`-with-hex / Bearer string → `R4_SECRET`;
      documented placeholders pass.
  12. R5: `.env.example` removed from `files` → `R5_PACKAGING`; `specs/x`
      added to `files` → `R5_PACKAGING`; invalid version → `R5_PACKAGING`;
      unreadable/invalid `package.json` → exact set `[R5_PACKAGING]` with
      no `R3_TARBALL_URL`, `R6_VERSION_DRIFT`, or `R7_NPM_SCRIPT` finding.
  13. R6: `v0.8.0` token in a doc → `R6_VERSION_DRIFT`; `v0.9.1` and
      `v1.0.0` pass.
  14. R7: script missing or wrong value → `R7_NPM_SCRIPT`.
  15. CLI contract: `--help` exits 0; unknown arg exits 2; `--json` is
      parseable and deterministic across two runs; `--root` is honored.
  16. Real-repo integration: spawn the guard on the repository root without
      `--root` → exit 0, `ok: true` (passes only after Slice A docs land).
  17. Static hygiene of the guard and test source: neither file contains any
      literal forbidden marker or absolute personal home-directory prefix
      (checked via the same runtime-assembled patterns).
- Test-source rule: forbidden literals are never written in the test file;
  they are built with `['fragment','fragment'].join('')` at runtime.

### 8.6 Wiring

- `package.json#scripts["check:docs-onboarding"] = "node scripts/user-docs-onboarding-guard.mjs"`.
- `npm test` uses `node --test test/*.test.mjs`, so the new test file is
  picked up automatically with no script change (the only script change is
  the new `check:docs-onboarding` entry).

---

## 9. Cross-cutting documentation rules

- **Voice**: direct, present tense, second person for instructions; state
  verified facts and limitations plainly. No marketing adjectives beyond the
  terminology block; no out-of-scope business-model or product-tier
  vocabulary anywhere in the docs or capsule.
- **Placeholders only**: `/absolute/path/to/agent-lark-ui.env`,
  `cli_xxxxxxxxxxxxxxxx`, `your_app_secret_here`, `oc_example_chat_001`,
  `ou_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`, `https://open.feishu.cn`.
- **Commands**: installed bin names or `npx --package <tarball> <bin>`;
  `node bin/...` never appears in any of the four user docs (README
  included — no contributor carve-out). The README contributor section uses
  npm scripts only: `npm test`, `npm run check:leaks`,
  `npm run check:docs-onboarding`, `npm run send`, `npm run start`.
  Clone-relative `--request examples/...` / `--table examples/...` are never
  normative commands; use stdin (`-`) or the installed package root
  (`$(npm root -g)/agent-lark-ui/examples/...`).
- **Environment contract**: always `AGENT_ENV_FILE=/absolute/path/...` or
  `--env-file /absolute/path/...`; state that cwd `.env` is not read; note
  that `agent-lark-bridge` and `agent-lark-mcp` do not accept `--env-file`.
- **Version tokens**: `v0.9.1` (the current package version) and `v1.0.0`
  (the only planned-future token). No other `vX.Y.Z` tokens.
- **Links**: relative repository links; the only absolute URLs are the
  GitHub repo/tag tarball, `https://open.feishu.cn`, and the two issue/repo
  links already present in `package.json`.
- **Language**: English body with Chinese terminology terms in the README
  table; the README terms are bilingual exactly as locked in ADR-ODP-002.
- **Encoding/hygiene**: UTF-8 without BOM, LF line endings, no C0/C1 control
  characters except `\n` and `\t`, no U+FFFD, no trailing whitespace on
  lines that the guard scans (the guard does not enforce whitespace; this is
  a review convention).

---

## 10. Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| Feishu permission catalog changes after 2026-12-20 | Table records retrieval date and official doc paths; scope sets are pinned by guard R1 so a change is a deliberate contract revision |
| Stale `.env.example:130-131` reaction names confuse users | QUICKSTART footnote names the discrepancy and the canonical scopes; `.env.example` stays untouched per write scope; follow-up in Slice B/C |
| Guard becomes brittle against intentional doc rewrites | Required tokens are the minimal contract surface; prose is free; tests cover each rule in isolation |
| Guard itself leaks a forbidden marker | Fragments only, plus a dedicated source-hygiene test and `npm run check:leaks` gate |
| README rewrite drops assertions of out-of-scope tests | Preservation invariants locked in §2.2.1 and AC-23; guard `R2_CONFIG_TABLE` / `R2_FORBIDDEN_TOKEN` / `R2_TOKEN_MISSING`; out-of-scope test run V12 |
| Normative commands fail for installed users | All QUICKSTART commands are stdin-self-contained or package-root resolved; guard `R3_SAMPLE_PATH` rejects clone-relative sample paths |
| Version drift after `v0.9.1` | Guard R6 keyed to `package.json#version`; tarball URL in README/QUICKSTART must equal the current version |
| Slice A accidentally edits out-of-scope files | `04-contract.md` §5 lists exactly 10 allowed paths; verification gate checks the diff |
