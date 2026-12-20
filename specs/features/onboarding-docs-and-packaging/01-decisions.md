# 01 — Architecture Decision Records

Scope: Wave 1, Slice A (`onboarding-docs-and-packaging`). Every decision below
is frozen for the slice unless Gate 1 review reopens it. Decisions marked
"locked" restate a constraint from the Phase 0 task brief and are not open to
renegotiation inside the slice.

---

## ADR-ODP-001 — Documentation-only slice with a frozen package version

**Status**: Accepted (locked)

**Context**: The package is at `v0.9.1`, unpublished on the npm registry, and
the runtime behavior is stable and covered by 1,294 tests. The onboarding
gaps are documentation, permission metadata and packaging-hygiene gaps.

**Decision**:
- Slice A changes no file under `src/` or `bin/`, adds no dependency, and
  alters no default, flag, MCP tool, or wire payload.
- `package.json#version` remains `0.9.1`; `dependencies`, `bin`, `exports`
  and all existing scripts stay frozen.
- The only `package.json` changes are (a) appending `".env.example"` to
  `files` and (b) adding `"check:docs-onboarding": "node scripts/user-docs-onboarding-guard.mjs"`
  to `scripts`.
- The one new test file is `test/user-docs-onboarding-guard.test.mjs`,
  which is a documentation-contract test, not runtime coverage.

**Rejected**:
- *Bundle runtime fixes (cwd `.env`, `--version`, `doctor`) in this slice* —
  these are Slice B1/B2 code work with their own tests, contracts and release
  gates; mixing them would widen the review surface and endanger the version
  freeze.
- *Bump to `0.10.0`* — no runtime change justifies a minor bump; the version
  change belongs to release preparation (Wave 4).

**Consequence**: Reviewers can verify the slice from diff shape alone (ten
allowed paths, two `package.json` lines). Any runtime regression would have
to come from the test runner discovering the new test file, not from changed
runtime code.

---

## ADR-ODP-002 — Canonical bilingual five-layer terminology

**Status**: Accepted (locked by roadmap v1.1 §1 and §5)

**Context**: The repository needs one outward-facing design vocabulary that
connects the problem, the theory, the design means, the design goal and the
overall philosophy. The roadmap fixes the English and Chinese terms.

**Decision**: `README.md` opens with a five-row bilingual mapping table using
exactly these terms (English and Chinese both present):

| Layer | English | Chinese |
| --- | --- | --- |
| Problem | Attention Fragmentation | 注意力碎片化 |
| Theory | Extraneous Cognitive Load | 外在认知负荷 |
| Design means | Attentional Guidance | 注意力引导 |
| Design goal | Attentional Focus | 注意力聚焦 |
| Overall philosophy | Human-Centered Information Presentation | 以人为中心的信息呈现 |

Each row must be grounded in a shipped `v0.9.1` capability, not an
aspiration:
- **Attention Fragmentation** ← scattered agent output across plain-text
  chat lines, missing decisions, stale status.
- **Extraneous Cognitive Load** ← unstructured long messages, flat tables,
  no decision affordance.
- **Attentional Guidance** ← Card 2.0 header/body hierarchy, three-tier
  adaptive buttons, semantic tables, `pr-review` and the other seven
  templates, fast-ACK reaction, feed de-duplication.
- **Attentional Focus** ← the deterministic Compositional UI Runtime
  (`src/ui-composer.mjs`, `src/im-capability.mjs`, `src/card-budget.mjs`,
  `src/feed-dedup.mjs`) plus Durable Inbound Delivery (`v0.9.1`) that keeps
  decisions and replies ordered.
- **Human-Centered Information Presentation** ← the combined MCP server
  (ten tools) and CLI entrypoints that let any agent present decisions as
  structured UI instead of prose.

The guard (`scripts/user-docs-onboarding-guard.mjs`, rule R2) enforces that
all ten terms are present in `README.md`.

**README preservation invariants (existing out-of-scope tests)**: two test
files outside the Slice A write scope read `README.md` and must continue to
pass unchanged after the rewrite:
1. `test/reply-card-consistency.test.mjs:1045-1051` slices README from
   `readme.indexOf('## Configuration')` and requires the exact table row
   ``| `AGENT_LARK_DEFAULT_TITLE` |`` and the fallback title `通知` after
   that heading. `AGENT_LARK_DEFAULT_TITLE` does not exist in `.env.example`,
   so the configuration table must include it explicitly as the reply
   fallback-title env key (default `通知`; see `src/reply.mjs` usage).
2. `test/security-external-template.test.mjs:543-576` requires README to
   contain `NUL/C0/DEL` (actual rejection scope), forbids the literal
   `NUL/C0/C1` (do not overstate C1 rejection), and requires all 20 tokens:
   `contract-change`, `tech-decision`, `--list-templates`,
   `--template-file`, `--templates-dir`, `AGENT_LARK_TEMPLATES_DIR`,
   `template_schema_version`, `minimal_example`, `TEMPLATE_NAME_CONFLICT`,
   `TEMPLATE_PATH_UNSAFE`, `INVALID_EXTERNAL_TEMPLATE`, `O_NOFOLLOW`,
   `O_NONBLOCK`, `realpathSync`, `fstatSync`, `262144`,
   `ExternalTemplateLoadError`, `allow_input: false`,
   `MISSING_REQUIRED_EVIDENCE`, `scrub`.

README therefore carries a dedicated "External templates (declarative JSON
v1) security" section and a `## Configuration` section; guard R2 enforces
these invariants through `R2_CONFIG_TABLE`, `R2_FORBIDDEN_TOKEN`, and
`R2_TOKEN_MISSING`.

**Rejected**:
- *English-only terminology* — the roadmap baseline is bilingual and the
  primary user community is bilingual.
- *Lead with a feature list and mention the philosophy later* — this is the
  exact failure mode the audit flagged; the philosophy must be the first
  substantive section after the title/badges.

**Consequence**: Terminology drift in README is a guard failure. Other docs
may use the terms, but only `README.md` is contractually required to carry
all ten.

---

## ADR-ODP-003 — Honest pre-`v1.0.0` install paths

**Status**: Accepted (locked by A1/A7)

**Context**: `npm view agent-lark-ui` returns `E404`; there is a GitHub
release and tag `v0.9.1` on `JustinIanAI/agent-lark-ui` but no registry
package. Any Quick Start that begins with `npm install agent-lark-ui` is a
broken promise.

**Decision**:
- Primary install path in README and QUICKSTART: the GitHub tag tarball
  `https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz`
  (the version token is derived from `package.json#version`, enforced by the
  guard's R3/R6 rules).
- Secondary paths: `npx --package https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz agent-lark-send ...`,
  and `git clone --branch v0.9.1 https://github.com/JustinIanAI/agent-lark-ui.git`.
- Registry commands (`npm install agent-lark-ui` / `npm install -g agent-lark-ui`)
  may appear only inside an explicit "planned for `v1.0.0`, currently
  unpublished" note where the same line contains the `v1.0.0` token. The
  guard (R3) rejects an unannotated registry install line.
- After any install, user commands are the installed bin names
  (`agent-lark-send`, `agent-lark-reply`, `agent-lark-bridge`, `agent-lark-mcp`,
  `agent-lark-image`, `agent-lark-table`) or `npx --package <tarball> <bin>` —
  never `node bin/...`.
- Prefer `npx`/global install for users; prefer a clone only when they want
  to run the test suite or contribute.

**Rejected**:
- *Tell users to wait for `v1.0.0`* — the software is usable today from the
  tag tarball.
- *Use `npm link` from a clone as the primary path* — it mutates the global
  npm prefix and is surprising for new users.

**Consequence**: The guard's R3 rule makes reverting to `npm install agent-lark-ui`
as an unqualified first step a hard failure.

---

## ADR-ODP-004 — Environment-file discovery is documented, not changed

**Status**: Accepted (locked by "zero runtime edits")

**Context**: `resolveEnvFilePath` in `src/config.mjs:114-141` resolves, in
order: explicit `--env-file` (CLI tools that parse it) → `AGENT_ENV_FILE` →
`FEISHU_BRIDGE_ENV_FILE` → `FEISHU_ENV_FILE` → `<packageRoot>/.env`. It never
reads a `.env` from the current working directory. `agent-lark-bridge` and
`agent-lark-mcp` accept no `--env-file` flag (`bin/agent-lark-bridge.mjs:16`,
`src/mcp-server.mjs:2129-2242`).

**Decision**:
- Documentation (README, QUICKSTART, INTEGRATIONS, AGENT-ONBOARDING) teaches
  the single reliable mechanism: set `AGENT_ENV_FILE` to an absolute path of
  a `.env` file you own, e.g. `/absolute/path/to/agent-lark-ui.env`, or pass
  `--env-file /absolute/path/to/agent-lark-ui.env` to the CLI tools that
  accept it (`agent-lark-send`, `agent-lark-reply`, `agent-lark-table`,
  `agent-lark-image`, and the decision-card CLI via `src/decision-send.mjs`).
- Docs state explicitly that placing `.env` in the current directory has no
  effect.
- Docs show `.env` creation with `chmod 600` on the file.
- No code or default changes are made in Slice A; cwd lookup and a bridge/MCP
  `--env-file` flag are recorded as Slice B1 follow-ups.

**Rejected**:
- *Document `cp .env.example .env` inside the package root* — it only applies
  to a clone, not to a global/tarball install, and `packageRoot` is under npm
  prefix ownership in a global install; writing there is a bad habit.
- *Teach only `--env-file`* — `agent-lark-bridge` and `agent-lark-mcp` do
  not accept it, so it would immediately fail for the MCP integration path.

**Consequence**: Every guide uses the placeholder path convention
`/absolute/path/to/agent-lark-ui.env` and `AGENT_ENV_FILE`; the guard's R4
rule rejects absolute personal home-directory paths.

---

## ADR-ODP-005 — Two least-privilege Feishu permission templates in SDK `AppAddons.scopes` shape

**Status**: Accepted

**Context**: Feishu's console import format (and the repository's own
`AppAddons.scopes` typing in `@larksuiteoapi/node-sdk`) uses a
`{ "scopes": { "tenant": [...], "user": [...] }, "events": {...}, "callbacks": {...} }`
shape. The SDK type at
`node_modules/@larksuiteoapi/node-sdk/types/index.d.ts:321984-321990` declares
`scopes: { tenant?: string[]; user?: string[] }` (inside
`interface AppAddons` at `:321972-322004`). The audit asks for two
importable templates: a minimal outbound-send set and a full-bridge set.

**Decision**: Ship exactly two JSON files under `docs/permissions/`:

1. `docs/permissions/feishu-minimal-send.json`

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

2. `docs/permissions/feishu-full-bridge.json`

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

Properties locked by contract and guard (R1):
- Root object has exactly the key `scopes`; `scopes` has exactly the keys
  `tenant` and `user`; `user` is always `[]`; `tenant` is a non-empty array
  of unique strings matching `^im:[a-z0-9_.:]+$`; both templates are sorted
  in ascending ASCII order.
- The runtime uses only the tenant (app/bot) identity token, so no user
  scope is requested.
- `feishu-minimal-send.json` covers the outbound message APIs only
  (`im.message.create`, `im.message.reply`, `im.message.patch`: text,
  Card 2.0, tables without `--image`, decision cards) — all covered by
  `im:message:send_as_bot` per the official permission requirements retrieved
  2026-12-20. It does **not** cover image upload: `agent-lark-image`
  (`src/image-send.mjs:331`) and `agent-lark-table --image` in wide-fallback
  mode (`src/table-send.mjs:321`) call `uploadImage` → `client.im.image.create`
  (`src/media.mjs:646`), whose official requirement is `im:resource` or
  `im:resource:upload`. Users who send images must use
  `feishu-full-bridge.json` or append `im:resource` to the minimal template;
  QUICKSTART states this explicitly.
- `feishu-full-bridge.json` adds: inbound WS receive scopes
  (`im:message.p2p_msg:readonly`, `im:message.group_at_msg:readonly`,
  `im:message.group_msg`), message read/history (`im:message:readonly`),
  reaction add/remove/list (`im:message.reactions:write_only`,
  `im:message.reactions:read`), and media upload/download (`im:resource`).
- No `events` or `callbacks` blocks are included: the repo has no template
  for them, and the QUICKSTART table tells the operator to add
  `im.message.receive_v1` under Events and `card.action.trigger` under
  Callbacks in the console (matching `WSClient` registration in
  `src/bridge.mjs`).

**Rejected**:
- *Single "everything" template* — violates least privilege for send-only
  users and hides which scope supports which feature.
- *Include `im:message`* — a broad umbrella scope that grants read and write
  across message APIs; the narrower set is sufficient and auditable.
- *Include `im:message.group_msg` in the minimal set* — the minimal template
  is outbound-only and needs no read scope.
- *Separate template per feature* — unnecessary matrix; two tiers match the
  documented capability split (send-only vs full bridge).

**Consequence**: The guard pins the exact arrays. Any scope addition requires
a contract revision and a guard update in the same change.

---

## ADR-ODP-006 — Scope provenance: official catalog first, verified call sites second

**Status**: Accepted

**Context**: Existing docs disagree with the official permission catalog.
The audit and the task require that no scope be invented and that every
scope be mapped to the real SDK call sites.

**Decision**:
- Each scope in the two templates is sourced from the official Feishu Open
  Platform documentation (`.md` document endpoints retrieved 2026-12-20;
  URLs listed in `02-design.md` §4.3), matched to a concrete call site in
  `src/`.
- The scope table in `docs/QUICKSTART.md` has one row per scope (plus a
  "capability → call site" sub-table), and records the official
  "any one of" requirement notes.
- **Known discrepancies recorded, not silently fixed**:
  - `.env.example:130-131` names `im:message.reaction:read` and
    `im:message.reaction:write`; the official catalog names
    `im:message.reactions:read` and `im:message.reactions:write_only`. The
    new docs use only the canonical names. `.env.example` is outside the
    Slice A write scope and stays untouched; the discrepancy is noted in
    `05-evidence.md` and in QUICKSTART's scope table footnote.
  - `.env.example:127` and legacy `docs/protocol.md:1136` name `im:resource`
    for message resource download; the official `message-resource/get`
    requirement lists `im:message`, `im:message:readonly` or
    `im:message.history:readonly`. The full-bridge template includes both
    `im:resource` (upload via `im.image.create`) and `im:message:readonly`
    (download via `im.messageResource.get`), so the template covers the
    call site regardless of which reading is current.
- `im.message.group_msg` is flagged in the QUICKSTART table as a sensitive
  scope and required for reading group-chat content/history.

**Rejected**:
- *Copy the names from `.env.example`* — two of them do not exist in the
  official catalog and the import would silently fail.
- *Fix `.env.example` in Slice A* — out of the allowed write scope; would
  violate the ten-path contract and the scope-freeze.

**Consequence**: The permission JSONs and scope table are independently
verifiable against the official docs; the stale `.env.example` comments are
a bounded, documented follow-up rather than a hidden inconsistency.

---

## ADR-ODP-007 — Ship `.env.example` through `package.json#files`

**Status**: Accepted (locked by A4)

**Context**: `package.json#files` is
`["src","bin","docs","examples","skills","CHANGELOG.md","README.md","LICENSE"]`.
`.env.example` is missing, so `npm pack` omits it and the README's historical
`cp .env.example .env` cannot work for any installed copy. The slice is
forbidden from editing `.env.example` itself (it is not in the write scope),
so the packaging fix must be purely additive in `package.json`.

**Decision**:
- Append `".env.example"` to `package.json#files` (at the end of the array,
  zero other entries changed, zero `specs/` entries).
- The guard (R5) asserts `files` includes `.env.example`, contains no entry
  matching `^specs(?:/|$)`, and that `package.json#version` is valid semver.
- Docs describe copying from an installed package as
  `cp "$(npm root -g)/agent-lark-ui/.env.example" /absolute/path/to/agent-lark-ui.env`
  (or from the extracted tarball/clone) followed by `chmod 600`; the stale
  two-argument `cp .env.example .env` form is forbidden by guard R3.

**Rejected**:
- *Rename `.env.example` to `docs/env.example`* — breaks the conventional
  filename and the existing references; also `docs/` is packaged already,
  but the convention matters for discoverability.
- *Add a `postinstall` copy script* — writes outside the package and is a
  supply-chain anti-pattern.

**Consequence**: `npm pack --dry-run --json` lists `.env.example` at the
package root and zero `specs/` paths.

---

## ADR-ODP-008 — Integration guide uses real client commands and placeholder-only paths

**Status**: Accepted (locked by A5)

**Context**: External agents (Codex CLI, Claude Code, Cursor and generic
stdio MCP clients) need exact, copy-pasteable configuration. The MCP server
is launched as the installed bin `agent-lark-mcp` or via
`npx --package <tarball> agent-lark-mcp`. It does not parse argv (its stdio
loop reads JSON-RPC from stdin; `src/mcp-server.mjs:2129-2242`), so
environment injection comes from the client's env block, with
`AGENT_ENV_FILE` pointing at the operator's `.env`.

**Decision**: `docs/INTEGRATIONS.md` covers, with exact required tokens:
1. **Codex CLI**: `codex mcp add agent-lark-ui --env AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env -- npx --package https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz agent-lark-mcp`,
   and the equivalent `~/.codex/config.toml` `[mcp_servers.agent-lark-ui]` table with `command`, `args`, and `env = { AGENT_ENV_FILE = "..." }`.
2. **Claude Code**: `claude mcp add --transport stdio agent-lark-ui -e AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env -- npx --package <tarball> agent-lark-mcp`,
   and the project `.mcp.json` with `{ "mcpServers": { "agent-lark-ui": { "command": "npx", "args": [...], "env": { "AGENT_ENV_FILE": "..." } } } }`.
3. **Cursor / generic stdio MCP**: `~/.cursor/mcp.json` with the same
   `mcpServers` entry; a generic JSON snippet for other clients.
4. **Skill installation**: copy or symlink `skills/agent-lark-ui` into the
   client's skill directory; `SKILL.md` stays the routing index.
5. **Persistent bridge**: `agent-lark-bridge` must run as a long-lived
   process with `AGENT_ENV_FILE` and `AGENT_WEBHOOK_URL` in its environment.
   Provide a generic "user-level background service" pattern plus a
   `systemd --user` unit example, with neutral wording that works on macOS
   and Linux. Never use the repository's forbidden background-service daemon
   literal; the guard's R4 rule rejects it.

All paths are placeholders (`/absolute/path/to/...`) and all credentials are
placeholders. The guard (R2) requires the tokens `codex mcp add`,
`~/.codex/config.toml`, `claude mcp add`, `.mcp.json`, `mcpServers`,
`~/.cursor/mcp.json`, `AGENT_ENV_FILE`, `agent-lark-mcp`, `agent-lark-bridge`,
`systemd`, `SKILL.md`, and `https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz`
(current version) in `docs/INTEGRATIONS.md`.

**Rejected**:
- *Document `node bin/agent-lark-mcp.mjs` as the MCP command* — breaks for
  installed users and is forbidden by R3.
- *Recommend a single OS-specific daemon manager as the only option* — the
  project is OS-neutral; macOS users get the same guidance without a
  forbidden literal.
- *Add client-specific config files to the repo* — none is requested and
  none is in scope.

**Consequence**: A user with any of the three clients can copy one block and
have a working MCP server whose env file is explicit and outside the
package.

---

## ADR-ODP-009 — Agent onboarding prompt safety rules

**Status**: Accepted (locked by A6)

**Context**: Users will paste an onboarding prompt to an autonomous coding
agent. The agent must be able to set up `agent-lark-ui` while never leaking
credentials, never sending live messages without consent, and never guessing
chat IDs or routes.

**Decision**: `docs/AGENT-ONBOARDING.md` contains two copy-pasteable
sections with locked headings `## For Human` and `## For Agent`, plus a
"Safety rules" subsection. The **For Agent** prompt instructs the agent to:
- Ask the human for exactly three values and nothing else:
  `FEISHU_APP_ID`, `FEISHU_APP_SECRET`, `FEISHU_CHAT_ID`.
- Write them to the operator-owned env file (e.g.
  `/absolute/path/to/agent-lark-ui.env`) with `chmod 600`, never into a
  repository-tracked file, never into shell history, and never into chat
  messages or logs.
- Verify configuration without sending anything first: every
  `agent-lark-send` / `agent-lark-reply` / `agent-lark-table` /
  `agent-lark-image` invocation supports `--dry-run` (plus `--json`); the
  MCP `send_decision_card` tool supports `dry_run` (`src/mcp-server.mjs`).
- Ask for explicit human confirmation before any live Feishu send, and show
  the exact command (with values redacted) that will be executed.
- Pass the chat target as `--chat-id` on the CLI or `chat_id` on the MCP
  tool — never assume an environment variable named `FEISHU_CHAT_ID` is
  read by the runtime (it is not; `src/config.mjs` does not define it).
- Report actual outcomes only: installed version, dry-run result, and any
  limitations from the `v0.9.1` list.
- Never echo `FEISHU_APP_SECRET` (or any token) in chat, logs, files outside
  the env file, or command output; use `never echo` / redaction language in
  the prompt.

Guard (R2) requires: headings `## For Human` and `## For Agent`; tokens
`FEISHU_APP_ID`, `FEISHU_APP_SECRET`, `FEISHU_CHAT_ID`, `AGENT_ENV_FILE`,
`--dry-run`, `dry_run`, `--chat-id`, `chmod 600`, `agent-lark-send`,
`agent-lark-mcp`, the current tag tarball URL
(`https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz`);
case-insensitive phrases `never echo`, `explicit confirmation`, `not yet
published on the npm registry`, `v1.0.0`, `FEISHU_DOMAIN`. R4 enforces no
secret-looking values in this file.

**Rejected**:
- *Ask the agent to paste credentials back for verification* — direct
  credential exposure.
- *Let the agent send a test message as the first step* — a live message to
  a potentially wrong chat is an outward-facing side effect; `--dry-run`
  exists for this.
- *Ask the agent to discover the chat ID automatically* — the runtime has
  no lookup API; the human supplies it.

**Consequence**: The onboarding prompt is safe to paste into an agent with
shell access; every live side effect is gated on human confirmation.

---

## ADR-ODP-010 — Honest limitations section is a locked, duplicated contract

**Status**: Accepted (locked by A7)

**Context**: Several real `v0.9.1` boundaries are undocumented and have
already misled onboarding:
1. Not on npm until `v1.0.0`.
2. Local Codex/Claude HITL card-click completion requires a resident
   `agent-lark-bridge` and a reachable `AGENT_WEBHOOK_URL`; there is no
   `wait_for_decision` MCP tool and no local-only bridge mode (Wave 2).
3. `FEISHU_CHAT_ID` is not an env key; `--chat-id` / `chat_id` is required.
4. SDK domain is hard-coded to `sdk.Domain.Feishu` (`open.feishu.cn`) in
   `src/sdk.mjs:54`, `src/bridge.mjs:895`, `src/bridge.mjs:1042`; no
   `FEISHU_DOMAIN` env override until Wave 2.

**Decision**: Both `README.md` and `docs/QUICKSTART.md` carry a section with
the exact heading `## Current limitations (v0.9.1)` (section runs to the next
`## ` heading or EOF). The section must contain these tokens (guard R2):
`not yet published on the npm registry`, `v1.0.0`, `agent-lark-bridge`,
`AGENT_WEBHOOK_URL`, `wait_for_decision`, `FEISHU_CHAT_ID`, `--chat-id`,
`FEISHU_DOMAIN`, `open.feishu.cn`.

The section states each limitation as a present-tense fact with the current
behavior and the planned Wave 2 / `v1.0.0` change.

**Rejected**:
- *Put limitations only in README* — users arrive via QUICKSTART and
  integration docs; both entry points must carry the facts.
- *Soften the wording ("may not be available")* — imprecise warnings caused
  the original audit gaps; the facts are known and must be stated directly.

**Consequence**: Any removal or wording regression of these four facts fails
the guard; Wave 2 features must update the heading version and the guard
together with a contract revision.

---

## ADR-ODP-011 — Zero-dependency onboarding guard with deterministic rule IDs

**Status**: Accepted (locked by A8)

**Context**: `scripts/check-leaks.mjs` is the precedent: a pure-Node ESM
script that scans the repo, prints findings, and exits non-zero on failure.
The docs contract needs the same enforcement so onboarding regressions are
caught in `npm test` and CI.

**Decision**:
- Add `scripts/user-docs-onboarding-guard.mjs` (`#!/usr/bin/env node`, ESM,
  imports only `node:fs`, `node:path`, `node:url`, `node:process`; no deps,
  no network, no shell, no credential reads beyond placeholder detection).
- CLI interface:
  - `node scripts/user-docs-onboarding-guard.mjs` — scan repo root (derived
    from `import.meta.url`, two levels up).
  - `--root <dir>` — scan an arbitrary fixture root (used by tests).
  - `--json` — print `{ ok, root, findings: [{ rule, file, message }], summary }`
    to stdout; default prints human-readable lines.
  - `--help` — usage.
- Exit codes: `0` = no findings; `1` = findings; `2` = usage / internal
  error.
- Findings are sorted by `(rule, file, message)` and deduplicated; JSON
  output is deterministic for a given tree.
- The guard source (and its test source) never contains literal forbidden
  markers; regexes are assembled from fragments exactly like
  `scripts/check-leaks.mjs:6-16` — e.g. `new RegExp(['laun','chd'].join(''), 'i')`
  is written with fragments and never a full literal in one string. (This
  ADR intentionally does not spell any forbidden marker inline, so the
  capsule itself stays leak-clean.)
- Rules R1–R7 are defined in `02-design.md` §7 and frozen in `04-contract.md`.

**Rejected**:
- *Add an npm dependency (markdown parser, schema validator)* — violates
  the repo's zero-extra-dependency posture and the task's zero-dependency
  requirement.
- *Put the checks in `test/` only* — a standalone `npm run check:docs-onboarding`
  is needed for CI and for authors to run before committing.
- *Extend `scripts/check-leaks.mjs`* — that script is outside the slice's
  write scope and serves a different purpose (repository-wide leak scan).

**Consequence**: `npm run check:docs-onboarding` can be wired into CI later
without changes; tests exercise the guard against synthetic fixture trees
plus the real repo.

---

## ADR-ODP-012 — Guard rule set (R1–R7) and version-drift policy

**Status**: Accepted

**Context**: The A8 requirement lists seven enforcement areas. They must be
independently testable and produce stable rule codes.

**Decision**: The guard implements exactly these rules; each finding carries
one of these codes:

- **R1 — Required files and permission schema.** All six required artifacts
  exist and are non-empty: `README.md`, `docs/QUICKSTART.md`,
  `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`,
  `docs/permissions/feishu-minimal-send.json`,
  `docs/permissions/feishu-full-bridge.json`. Both JSON files parse, match
  the exact `{scopes:{tenant:string[],user:[]}}` schema, and equal the locked
  scope arrays from ADR-ODP-005.
- **R2 — Terminology, required sections, and honest limitations.**
  `README.md` contains all 5 English + 5 Chinese terms, the capability
  tokens, the required links, the `## Configuration` heading, the exact
  `AGENT_LARK_DEFAULT_TITLE` row and `通知` inside that section
  (`R2_CONFIG_TABLE`), `NUL/C0/DEL`, all 20 external-template tokens, and
  never `NUL/C0/C1` (`R2_FORBIDDEN_TOKEN`). `docs/QUICKSTART.md` contains
  the nine locked `##` headings in order (`R2_HEADING_ORDER`), all eight
  full-bridge scope IDs, both permission file references, `chmod 600`,
  `AGENT_LARK_INBOUND_INBOX_DIR`, and `ALLOWED_USER_IDS`.
  `docs/INTEGRATIONS.md` contains the tokens in ADR-ODP-008.
  `docs/AGENT-ONBOARDING.md` contains the headings/tokens in ADR-ODP-009
  (including the tag tarball URL). Both `README.md` and
  `docs/QUICKSTART.md` contain the `## Current limitations (v0.9.1)`
  heading and all limitation tokens from ADR-ODP-010.
- **R3 — Broken-command prevention.** Across the four Markdown docs: no
  `node bin/` command; no `cp .env.example .env` form; no clone-relative
  sample path (`--request examples/...` or `--table examples/...` →
  `R3_SAMPLE_PATH`); every line matching `npm install agent-lark-ui` or
  `npm install -g agent-lark-ui` also contains `v1.0.0`; `README.md` and
  `docs/QUICKSTART.md` contain the tag tarball URL for
  `package.json#version`; `README.md` and `docs/QUICKSTART.md` each contain
  both `AGENT_ENV_FILE` and `--env-file` (`R3_ENV_FLAG`).
- **R4 — Path and secret hygiene.** Across the four Markdown docs and the
  two permission JSONs, with no overlap or double report: six non-path
  forbidden markers mirrored from `scripts/check-leaks.mjs` (real chat-id
  fragment, real user-id fragment, personal username, legacy router name,
  legacy background-service daemon name, bundle-id fragment) are
  `R4_FORBIDDEN`; the seventh `check-leaks` pattern, the absolute personal
  home-directory prefix, is `R4_HOME_PATH` only; plus `R4_SECRET` for bare
  `Bearer <token>`, real-looking app secret assignment, real-looking `cli_`
  app id, and real-looking `oc_` / `ou_` / `om_` identifier. Documented
  placeholders (`cli_xxxxxxxxxxxxxxxx`, `your_app_secret_here`,
  `oc_example_chat_001`, `/absolute/path/to/...`) pass.
- **R5 — Packaging hygiene.** `package.json` parses; `files` is an array
  containing `.env.example`; no `files` entry matches `^specs(?:/|$)`;
  `version` is valid semver. If `package.json` is unreadable or invalid,
  emit `R5_PACKAGING` and skip the dependent `R3_TARBALL_URL`,
  `R6_VERSION_DRIFT`, and `R7_NPM_SCRIPT` checks.
- **R6 — Version drift.** Across the four Markdown docs, every `vX.Y.Z`
  token is either `v<package.json#version>` or `v1.0.0`; any other version
  token is `R6_VERSION_DRIFT`. (The planned-future token `v1.0.0` is the
  only allowed exception; Wave 2 updates both the docs and this rule.)
- **R7 — npm script wiring.** `package.json#scripts["check:docs-onboarding"]`
  equals exactly `node scripts/user-docs-onboarding-guard.mjs`.

**Rejected**:
- *One generic "docs check failed" rule* — untestable and unactionable.
- *Hard-code `0.9.1` inside the guard* — version-agnostic via
  `package.json#version` is what prevents drift; `0.9.1` is checked by the
  Slice A verification gate, not by the guard.
- *Warn instead of fail for R4* — a secret or personal path in docs is a
  hard failure.

**Consequence**: `test/user-docs-onboarding-guard.test.mjs` builds a valid
fixture root, asserts the expected rule code is present for each mutation,
and asserts the exact sorted set of rule codes where the mutation is
isolated (for example, an unreadable/invalid `package.json` yields exactly
`R5_PACKAGING` because dependent checks are skipped; a personal
home-directory path yields `R4_HOME_PATH` only, never `R4_FORBIDDEN`), plus
the real-repo pass case.
