# 00 — Context & Problem Framing

- **Feature**: `onboarding-docs-and-packaging`
- **Repository**: `JustinIanAI/agent-lark-ui`
- **Base commit**: `2a650d8a31e3fd0b1196a94ea6a204aace14e75d` (`origin/main`, tag `v0.9.1`)
- **Spec branch**: `feat/v1-wave1-onboarding-docs-spec`
- **Phase**: Phase 0 — Spec Anchor (DRAFT; Gate 1 human approval pending)
- **Date**: 2026-12-20
- **Revision**: Round 2 revision — Round 1 review findings closed (2 P1 + 7 P2); Round 2 stale-text nits closed (4 P2); contract hash unchanged at `3629621f...`
- **Direction**: Wave 1 — Slice A (onboarding docs, 5-layer terminology,
  Feishu permission templates, `.env.example` packaging, zero-dependency docs
  onboarding guard). Documentation and packaging metadata only — zero runtime
  code changes; `package.json#version` stays `0.9.1`.

> **Phase 0 boundary.** This capsule is specification only. It ships zero
> production code, test, script, documentation, or packaging changes. It does
> not bump the package version (stays `0.9.1`), does not publish to any
> package registry, does not register or mutate LoopX goals, does not touch
> the live registry file, and does not self-approve Gate 1 or Gate 2. Exactly
> six files under `specs/features/onboarding-docs-and-packaging/` are added.

## 1. Why this feature exists

`agent-lark-ui` `v0.9.1` ships a mature runtime stack: adaptive Card 2.0
decision cards, three-tier adaptive buttons and tables, a deterministic
Compositional UI Runtime (`src/ui-composer.mjs`, `src/im-capability.mjs`,
`src/card-budget.mjs`, `src/feed-dedup.mjs`), eight built-in templates, a
zero-dependency local stdio MCP server with ten tools, six CLI bins, a
WebSocket long-connection bridge, a bidirectional image channel, `merge_forward`
expansion, a best-effort reaction lifecycle, and — new in `v0.9.1` — Durable
Inbound Delivery (`src/inbound-inbox.mjs`, opt-in via
`AGENT_LARK_INBOUND_INBOX_DIR`).

What a new user, a new external agent, or a new reviewer meets first is not
that stack — it is the front door, and the front door is broken or misleading:

1. **The first Quick Start command fails.** `npm view agent-lark-ui` returns
   `E404` (verified 2026-12-20): the package is not published on the npm
   registry, yet `README.md:55` opens with `npm install agent-lark-ui`.
2. **The second Quick Start command fails.** `README.md:56` says
   `cp .env.example .env`, but `package.json#files` (`package.json:44-53`)
   omits `.env.example`, so `npm pack` never ships it. A globally installed
   package has no `.env.example` to copy.
3. **Quick Start commands only work from a clone.** `README.md:64-89` uses
   repository-relative `node bin/agent-lark-send.mjs`,
   `node bin/agent-lark-table.mjs` and `node bin/agent-lark-bridge.mjs` as
   user-facing commands. A user who installed the package globally has
   `agent-lark-send`, `agent-lark-table`, `agent-lark-bridge` on `PATH` — not
   `bin/` in the current directory.
4. **The README does not lead with the product's design philosophy.** The
   roadmap baseline (`docs/middleware-architecture-and-v1-roadmap.md`, v1.1
   §1 and §5) fixes a five-layer human-centered vocabulary — Attention
   Fragmentation → Extraneous Cognitive Load → Attentional Guidance →
   Attentional Focus → Human-Centered Information Presentation — that the
   repository's outward expression must adopt consistently. The current
   README leads with a feature list (Card 2.0, tables, fast-ACK) and never
   states the problem, the theory, the means, the goal, or the philosophy.
5. **There are no onboarding or integration guides.** `docs/` contains only
   `protocol.md`, `card-previews.md` and `docs/releases/`. There is no
   `docs/QUICKSTART.md`, no `docs/INTEGRATIONS.md`, no
   `docs/AGENT-ONBOARDING.md`, and no `docs/permissions/` directory.
6. **Feishu permission guidance is incomplete and partly non-canonical.**
   `README.md:102-104`, `.env.example:126-131` and `docs/protocol.md:1136-1138`
   name only `im:message:readonly`, `im:resource`,
   `im:message.reaction:read` and `im:message.reaction:write`, and describe
   send/reply scopes only as "the send/reply permissions used by
   `agent-lark-reply`". Against the official Feishu Open Platform permission
   catalog (retrieved 2026-12-20): the reaction scopes are
   `im:message.reactions:write_only` (add/delete) and
   `im:message.reactions:read` (list); outbound message APIs are covered by
   `im:message:send_as_bot` (any one of `im:message`, `im:message:send_as_bot`,
   `im:message:send` for create/reply; any one of `im:message`,
   `im:message:send_as_bot`, `im:message:update` for card patch); inbound
   `im.message.receive_v1` push needs the per-chat-type receive scopes; and
   reading group-chat message content/history needs the sensitive
   `im:message.group_msg` scope. There is no importable permission JSON
   template at all.
7. **Environment discovery is surprising and undocumented.** `loadConfig`
   resolves the env file only from explicit `--env-file` (CLI tools only) →
   `AGENT_ENV_FILE` → `FEISHU_BRIDGE_ENV_FILE` → `FEISHU_ENV_FILE` →
   `<packageRoot>/.env` (`src/config.mjs:114-141`). It never reads
   `process.cwd()/.env`, and `agent-lark-bridge` / `agent-lark-mcp` accept no
   `--env-file` flag (`bin/agent-lark-bridge.mjs:16` calls `loadConfig()`;
   `src/mcp-server.mjs:2129-2242` `runMcpStdio` consumes stdin only). Users
   must be told to configure `AGENT_ENV_FILE` explicitly.
8. **Known `v0.9.1` boundaries are nowhere stated.** Local Codex / Claude
   card-click completion requires a resident `agent-lark-bridge` plus a
   reachable `AGENT_WEBHOOK_URL` (there is no `wait_for_decision` tool and no
   local-only bridge mode; `src/mcp-server.mjs` exposes the ten existing
   tools), `FEISHU_CHAT_ID` is not an environment variable consumed anywhere
   (`chat_id` must be passed as `--chat-id` or MCP `chat_id`), and the SDK
   domain is hard-coded to `sdk.Domain.Feishu` (`src/sdk.mjs:54`,
   `src/bridge.mjs:895`, `src/bridge.mjs:1042`) with no `FEISHU_DOMAIN`.
9. **There is no documentation regression guard.** `scripts/` contains only
   `check-leaks.mjs`; `package.json#scripts` has no `check:docs-onboarding`.

The 2026-12-20 onboarding / installability audit
(`agent-lark-ui-onboarding-install-audit-20261220.md`) scores documentation
"copy-and-run" quality at 3/10 and records these gaps as B1, B2, B8, B9, B10
and B12, with Slice A deliverables A1–A8 as the immediate, zero-runtime-risk
remedy.

## 2. What Wave 1 (Slice A) delivers

One documentation-and-packaging slice, TDD, gated by this contract:

- **A1 — `README.md` rewrite**: leads with the five-layer Human-Centered
  Information Presentation vocabulary (English + Chinese), grounded in the
  concrete shipped capabilities (Card 2.0, eight templates, Compositional UI
  Runtime, Durable Inbound Delivery, MCP/CLI); honest pre-`v1.0.0` install
  paths (GitHub tag tarball `v0.9.1`, `npx --package <tarball>`, git clone);
  explicit `AGENT_ENV_FILE` / `--env-file`; zero broken `cp .env.example`
  or `node bin/...` user commands; links to `docs/QUICKSTART.md`,
  `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md` and `docs/permissions/`.
  The rewrite preserves the existing out-of-scope test assertions on README
  (`test/reply-card-consistency.test.mjs:1045-1051` and
  `test/security-external-template.test.mjs:543-576`): the `## Configuration`
  heading with the exact `AGENT_LARK_DEFAULT_TITLE` table row and `通知`,
  `NUL/C0/DEL` (never `NUL/C0/C1`), and all 20 external-template tokens.
- **A2 — `docs/QUICKSTART.md`**: prerequisites (Node >= 22, Feishu self-built
  app), install / upgrade / uninstall, Feishu app and permission setup, `.env`
  creation with `chmod 600`, offline `--dry-run` verification, first live
  Card 2.0 send, bridge quickstart (including opt-in Durable Inbound
  Delivery), current limitations, troubleshooting. Normative commands are
  self-contained (stdin heredocs via `--request -` / `--table -`) or resolve
  from the installed package root (`$(npm root -g)/agent-lark-ui/...`), never
  clone-relative `examples/...` paths.
- **A3 — `docs/permissions/feishu-minimal-send.json` and
  `docs/permissions/feishu-full-bridge.json` + scope table**: two Feishu
  console permission JSON templates in the `{ "scopes": { "tenant": [...],
  "user": [] } }` shape, plus an exact scope table in `docs/QUICKSTART.md`
  mapping every scope to the real SDK call sites in `src/` and the official
  permission requirement. Every scope is verified; nothing is invented. The
  minimal template covers message-send APIs only; image upload
  (`agent-lark-image`, `agent-lark-table --image`) needs `im:resource`, as
  the template selection note states.
- **A4 — `.env.example` packaging**: add `.env.example` to
  `package.json#files` so `npm pack` ships it; `package.json#version` stays
  `0.9.1`; zero `specs/` entries in the tarball.
- **A5 — `docs/INTEGRATIONS.md`**: copy-pasteable integration guides for
  Codex CLI (`codex mcp add` + TOML), Claude Code (`claude mcp add` +
  `.mcp.json`), Cursor / generic stdio MCP clients, plus persistent bridge
  operation in OS-neutral background-service wording, with placeholder-only
  paths and `AGENT_ENV_FILE`.
- **A6 — `docs/AGENT-ONBOARDING.md`**: copy-pasteable **For Human** and
  **For Agent** onboarding prompts. The agent asks only for
  `FEISHU_APP_ID`, `FEISHU_APP_SECRET`, `FEISHU_CHAT_ID`; never echoes
  secrets in chat, logs, or command output; runs non-destructive `--dry-run`
  checks first; and asks for explicit human confirmation before sending any
  live Feishu message.
- **A7 — Honest current limitations**: a dedicated
  `## Current limitations (v0.9.1)` section in both `README.md` and
  `docs/QUICKSTART.md` stating the four verified `v0.9.1` boundaries: not yet
  published on the npm registry until `v1.0.0`; local Codex / Claude HITL
  callbacks require the bridge plus a reachable webhook until Wave 2 adds
  `wait_for_decision` and a local-only mode; `FEISHU_CHAT_ID` is passed via
  CLI/tool arguments (`--chat-id` / `chat_id`), not as an environment
  default; the SDK defaults to the Feishu mainland domain (`open.feishu.cn`)
  until Wave 2 adds `FEISHU_DOMAIN`.
- **A8 — `scripts/user-docs-onboarding-guard.mjs` +
  `test/user-docs-onboarding-guard.test.mjs` + `package.json`
  `check:docs-onboarding`**: a zero-dependency Node guard script and
  `node:test` suite enforcing required files and permission JSON schemas,
  terminology and honest-limitations sections, heading order, README
  preservation invariants, zero broken user commands (including
  clone-relative sample paths), zero personal paths or secret patterns,
  `.env.example` in `package.json#files`, version-drift consistency against
  `package.json#version`, and the npm script wiring.

## 3. Constraints carried from `v0.9.1` (locked, non-negotiable)

- **Zero runtime behavior change.** Slice A edits no file under `src/` or
  `bin/`, adds no dependency, and changes no CLI flag, MCP tool, wire
  payload, env key default, or store behavior. `test/` gains exactly one new
  guard test file.
- **Closed write scope.** Slice A may create or edit exactly the ten files in
  §5 of `04-contract.md`. `04-contract.md` itself stays byte-identical during
  Slice A; only `05-evidence.md` may be updated with evidence.
- **Version and package freeze.** `package.json#version` stays `0.9.1`;
  `dependencies`, `bin`, `exports` and every existing script stay frozen.
  Only two `package.json` changes are allowed: appending `.env.example` to
  `files`, and adding `"check:docs-onboarding": "node scripts/user-docs-onboarding-guard.mjs"`
  to `scripts`.
- **Grounded, not invented.** Every scope ID, every API name and every
  cited call site must come from the current tree or the official Feishu
  documentation retrieved during Phase 0; the stale reaction scope names in
  `.env.example:130-131` are recorded as a discrepancy and never copied into
  new documentation.
- **Safe documentation.** User-facing docs use placeholder credentials, IDs
  and paths only; never a personal home directory path, a real chat/user ID,
  a real app secret, or the repository's forbidden marker vocabulary
  (`scripts/check-leaks.mjs:8-16`). Background service guidance is written in
  OS-neutral terms.
- **Zero-dependency guard.** The guard imports only `node:fs`, `node:path`,
  `node:url` and `node:process`; it performs no network I/O, reads no
  credentials, and is deterministic. Its source (and its test source) never
  contains a literal forbidden marker — patterns are assembled from
  fragments, the exact technique `scripts/check-leaks.mjs:6-16` already uses.
- **No version bump inside the slice.** Release preparation and any version
  change are Wave 4 work, not Slice A.

## 4. Out of scope

- Any CLI ergonomics code: unified `agent-lark-ui` entrypoint, `--version`,
  `--help`, `doctor`, `init`, `setup --client`, skill auto-install (Slice B1).
- Environment or store discovery code changes: cwd `.env` lookup, bridge /
  MCP `--env-file`, `AGENT_HITL_STORE` alignment for CLI/MCP, default chat id
  (Slice B1).
- Local HITL completion without a webhook: MCP `wait_for_decision`,
  bridge local-only mode (Slice B2).
- Optional Lark international domain: `FEISHU_DOMAIN` (Slice B2).
- Correcting the stale reaction scope names inside `.env.example:130-131`
  (not in the Slice A write scope; documented as a known discrepancy and
  left for a follow-up doc fix).
- Release gates, package-metadata guard, tarball install E2E, CI workflows,
  publishing to npm, changelog entries, release notes (Slice C / Wave 4).
- Editing `docs/protocol.md`, `docs/card-previews.md`, `skills/agent-lark-ui/SKILL.md`,
  `CHANGELOG.md`, `specs/archive/`, or any other capsule under `specs/features/`.
- Gate 1 / Gate 2 self-approval, LoopX registry mutation, merge, or release
  in Phase 0.
