# 00 — Context & Problem Framing

- **Feature**: `cli-onboarding-and-local-hitl`
- **Repository**: `JustinIanAI/agent-lark-ui`
- **Base commit**: `e448d16ac10173f405f8d363e15381a0baa1e629` (`origin/main`, post-PR #30, `v0.9.1`)
- **Spec branch**: `feat/v1-wave2-cli-onboarding-local-hitl-spec`
- **Phase**: Phase 0 — Spec Anchor (DRAFT; Gate 1 approval pending)
- **Date**: 2026-12-20
- **Revision**: Round 1 initial capsule
- **Direction**: Wave 2 — CLI onboarding and local Codex HITL loop, split into
  **Slice B1** (one-command CLI + unified env/store/chat-id defaults) and
  **Slice B2** (`wait_for_decision`, `agent-lark-bridge --local-hitl`,
  optional `FEISHU_DOMAIN`). `package.json#version` stays `0.9.1`; the
  dependency set stays frozen to `@larksuiteoapi/node-sdk` only.

> **Phase 0 boundary.** This capsule is specification only. It ships zero
> production code, test, script, documentation, packaging, or version changes
> outside the six files under `specs/features/cli-onboarding-and-local-hitl/`.
> It does not bump the package version (stays `0.9.1`), does not change
> `dependencies`, does not register or mutate LoopX goals, does not touch the
> global registry file, does not modify the Wave 1 capsule or archive, and
> does not self-approve Gate 1 or Gate 2. Exactly six files are added by
> Phase 0.

## 1. Why this feature exists

`agent-lark-ui` `v0.9.1` ships the runtime pieces an external agent needs for
a complete human-in-the-loop decision loop — Card 2.0 decision cards, eight
built-in templates, external declarative JSON v1 templates, a local stdio MCP
server with ten tools, six CLI bins, a WebSocket long-connection bridge, the
fast-ACK callback handler, the durable `agent_hitl_v1` request store, and
Durable Inbound Delivery. What it does not yet ship is the **front door and
the local closed loop**:

1. **There is no single onboarding entrypoint.** Six bins exist in
   `package.json#bin` (`agent-lark-send`, `agent-lark-reply`,
   `agent-lark-bridge`, `agent-lark-image`, `agent-lark-table`,
   `agent-lark-mcp`), but there is no unified `agent-lark-ui` command with
   `init`, `doctor`, `setup`, `send`, `reply`, `bridge`, `mcp`, and `help`.
   A new user must copy env templates and hand-edit each MCP client config.
2. **No bin reports its version.** Invoking `--version` or `-v` on the
   existing bins is not handled centrally and does not read the installed
   `package.json`; `agent-lark-mcp` is a bare stdio loop with no
   `--version`/`--help` and no argv handling (`bin/agent-lark-mcp.mjs`).
3. **Env discovery is inconsistent.** `resolveEnvFilePath`
   (`src/config.mjs:114-141`) resolves explicit path → `AGENT_ENV_FILE` →
   `FEISHU_BRIDGE_ENV_FILE` → `FEISHU_ENV_FILE` → `<package-root>/.env`.
   A `.env` in the current working directory is not read
   (`README.md:105-109`, `docs/QUICKSTART.md:128+`). `agent-lark-bridge` and
   `agent-lark-mcp` do not accept `--env-file`; the bridge bin calls
   `loadConfig()` with no arguments (`bin/agent-lark-bridge.mjs:16`) and the
   MCP bin never parses argv (`docs/INTEGRATIONS.md:35-39`).
4. **The HITL store path is not unified.** `loadConfig` resolves
   `AGENT_HITL_STORE` / `FEISHU_HITL_STORE` into `hitlStorePath`
   (`src/config.mjs:441-444`), but the send CLI defaults `store` to the
   hard-coded `DEFAULT_STORE_PATH` (`src/decision-send.mjs:57-60, 299`) and
   applies `path.resolve(options.store)` in each branch
   (`src/decision-send.mjs:1815, 1845, 1973, 2126, 2757, 2813`), so
   `agent-lark-send --status`/outbox reads and sends ignore
   `AGENT_HITL_STORE` unless `--store` is passed. The MCP server resolves
   `storePath` as `args.store_path ?? serverOptions.storePath ??
   DEFAULT_STORE_PATH` (`src/mcp-server.mjs:1492, 1617, 1728, 1778` and the
   send path around `:1367`), so `agent-lark-mcp` also ignores
   `AGENT_HITL_STORE`. Only the bridge honors it today.
5. **No default chat target.** `FEISHU_CHAT_ID` / `LARK_CHAT_ID` are not
   read; `agent-lark-send` live sends require `--chat-id` in argument
   parsing (around `src/decision-send.mjs:635`), `agent-lark-reply`,
   `agent-lark-table`, and `agent-lark-image` require one of
   `--message-id`/`--chat-id`, and MCP `send_decision_card` rejects a missing
   `chat_id` when `dry_run:false` (`src/mcp-server.mjs:1272-1282`).
6. **The local HITL loop requires a webhook.** `agent-lark-bridge` requires
   `AGENT_WEBHOOK_URL` at startup (`loadConfig()` defaults
   `requireWebhook:true`, `src/config.mjs:382`), and the callback handler
   forwards every accepted click to the webhook before committing the
   resolution (`src/hitl-callback.mjs:343-430`). There is no
   `agent-lark-bridge --local-hitl` mode that commits card-click resolutions
   directly to the shared local `AGENT_HITL_STORE` after all existing safety
   gates and patches the card in place, and no MCP `wait_for_decision` tool
   for a local Codex CLI / Claude Code agent to await the human's choice.
7. **Mainland Feishu domain is hard-coded.** Both the bridge SDK `Client`
   (`src/bridge.mjs:895`) and `WSClient` (`src/bridge.mjs:1042`) and
   `createFeishuClient` (`src/sdk.mjs:54`) hard-code
   `domain: sdk.Domain.Feishu`; there is no optional `FEISHU_DOMAIN` switch
   for the international Lark domain, and the connected log hard-codes
   `open.feishu.cn` (`src/bridge.mjs:1047`).
8. **Any runtime change must stay inside Wave 1's documentation guard.**
   `scripts/user-docs-onboarding-guard.mjs` locks README/QUICKSTART tokens,
   the nine QUICKSTART headings in order, the
   `## Current limitations (v0.9.1)` heading plus nine limitation tokens,
   `AGENT_ENV_FILE`/`--env-file` presence, version-drift rules, and
   packaging (`files` includes `.env.example`, no `specs`). The skill index
   is length- and token-locked by `test/skill-drift.test.mjs` and
   `test/security-external-template.test.mjs` (35–50 lines). Existing tests
   assert the current **10** MCP tools, the exact `send_decision_card`
   property set, and the literal
   `/process\.exitCode = await runMcpStdio\(\);/` wiring in
   `bin/agent-lark-mcp.mjs`. All of these must remain green in every slice.

## 2. What Wave 2 delivers

### Slice B1 — One-command CLI and unified configuration defaults

- New `bin/agent-lark-ui.mjs` registered in `package.json#bin` as
  `"agent-lark-ui": "bin/agent-lark-ui.mjs"`, dispatching subcommands
  `init`, `doctor`, `setup`, `send`, `reply`, `bridge`, `mcp`, `help`.
- `--version` / `-v` on **all** bins (`agent-lark-ui`, `agent-lark-send`,
  `agent-lark-reply`, `agent-lark-bridge`, `agent-lark-image`,
  `agent-lark-table`, `agent-lark-mcp`), reading the installed
  `package.json#version` dynamically (no hard-coded literal, no config load,
  no network).
- `agent-lark-ui doctor`: presence-only diagnostics (Node >= 22, env-file
  resolution, `LARK_APP_ID`/`FEISHU_APP_ID`, `LARK_APP_SECRET`/`FEISHU_APP_SECRET`,
  `FEISHU_CHAT_ID`/`LARK_CHAT_ID`, `AGENT_HITL_STORE`, `AGENT_WEBHOOK_URL`
  presence, store-directory writability, optional `--live` token probe),
  `--json`, never echoing secret values, zero writes.
- `agent-lark-ui init`: interactive TTY or flag-driven env-file creation with
  strict `0600` file permissions (`0700` parent dir), never overwriting an
  existing file unless `--force`, fail-closed zero-write for missing values
  in a non-TTY, never echoing secrets to stdout/stderr.
- `agent-lark-ui setup --client codex|claude|cursor [--install-skill]
  [--dry-run]`: idempotent client-specific MCP configuration generation and
  safe preview (`--dry-run` writes/executes nothing, exits 0 only for valid
  conflict-free plans, and fails closed on conflicts/invalid config), backup of
  modified existing config files, no secret values in generated configs, and
  clean copy of `skills/agent-lark-ui/` for `--install-skill` without
  touching unrelated files.
- Unified `.env` discovery across `bridge`, `send`, `reply`, `mcp`, and the
  unified CLI: explicit `--env-file` → `AGENT_ENV_FILE` →
  `FEISHU_ENV_FILE` → legacy `FEISHU_BRIDGE_ENV_FILE` → `cwd/.env` →
  legacy `<package-root>/.env`, implemented once in `src/config.mjs` and
  reused by every entrypoint (including new `--env-file` support on
  `agent-lark-bridge` and `agent-lark-mcp`).
- Unified HITL store resolution across bridge, send CLI, and MCP:
  explicit `--store` / `store_path` → `AGENT_HITL_STORE` →
  `FEISHU_HITL_STORE` → `<package-root>/.runtime/hitl-requests.json`.
- `FEISHU_CHAT_ID` / `LARK_CHAT_ID` default chat-id fallback when an
  explicit `--chat-id` / `chat_id` is omitted, while an explicit argument
  always wins; existing errors when neither is available are preserved.
- Documentation updates for the new CLI and env behavior that keep the Wave 1
  guard and existing tests green.

### Slice B2 — Local HITL closed loop and domain switch

- MCP `wait_for_decision` tool: pure-local, credential-free polling of the
  shared `AGENT_HITL_STORE` for `request_id` until a terminal status
  (`resolved`, `applied`, `failed`, `cancelled`, `invalidated`, `expired`)
  or timeout, with a strict hard timeout cap (default 30000 ms, hard cap
  600000 ms, configurable poll interval, structured payload, never
  `INTERNAL_ERROR` for timeout, no network calls).
- `agent-lark-bridge --local-hitl` (and `AGENT_HITL_LOCAL_ONLY=1` equivalent):
  Feishu WebSocket card-callback listener that does **not** require
  `AGENT_WEBHOOK_URL`; accepted card clicks pass every existing safety gate
  and commit directly into the shared `AGENT_HITL_STORE` (`commitResolved`),
  patch the Feishu card in place as usual, and enable the zero-webhook local
  loop `send_decision_card` → human clicks → bridge local commit →
  `wait_for_decision` returns the choice. Default no-flag bridge behavior
  (callback ordering, retry, rollback, outbox, forwarding, timers, SDK
  domain, requests, connected-log text) stays compatible; the only output
  differences are additive sanitized startup fields (`local_hitl`,
  `feishu_domain`) and the non-local missing-webhook error hint (still
  matching `/AGENT_WEBHOOK_URL/`). Missing webhook without local-hitl fails
  closed with an actionable error.
- Optional `FEISHU_DOMAIN=feishu|lark`: default `feishu` preserves
  `sdk.Domain.Feishu` (`open.feishu.cn`); `lark` selects `sdk.Domain.Lark`
  for all SDK client creation (`createFeishuClient`, bridge `Client` and
  `WSClient`); invalid values fail closed at config load.
- Documentation, `SKILL.md`, and MCP tool-count test updates for the 11th
  tool and local loop, staying inside the Wave 1 docs guard and skill
  length/token locks.

## 3. Locked constraints

- **Phase 0 writes exactly six files** under
  `specs/features/cli-onboarding-and-local-hitl/`:
  `00-context.md`, `01-decisions.md`, `02-design.md`, `03-tasks.md`,
  `04-contract.md`, `05-evidence.md`.
- **No Phase 0 edits** to `src/`, `bin/`, `test/`, `scripts/`, `docs/`,
  `README.md`, `package.json`, `package-lock.json`, `SKILL.md`, `.env.example`,
  `specs/features/onboarding-docs-and-packaging/`, or `specs/archive/`.
- **Version frozen at `0.9.1`** in Phase 0 and both implementation slices;
  the version bump belongs to a later wave.
- **Zero new runtime dependencies**: `dependencies` remains exactly
  `{ "@larksuiteoapi/node-sdk": "^1.46.0" }`; `devDependencies` stays
  absent; no parser libraries for TOML/JSON are added.
- **No secrets or forbidden repository markers** anywhere in the capsule,
  commits, or PR body; `scripts/check-leaks.mjs` must report zero findings.
- **No personal filesystem paths** in tracked content or documentation.
- **No changes outside the worktree** — the main checkout, other workspaces,
  and the global LoopX registry file are read-only; the registry file's
  SHA-256 must stay unchanged.
- **PR is Ready (non-draft) and must not be merged** by the worker.

## 4. Out of scope

- Any code, test, doc, script, packaging, or version change in Phase 0.
- npm publishing, release preparation, or version bump (`0.9.1` stays).
- New runtime dependencies or replacing the hand-written JSON-Schema
  validation / MCP stdio implementation with third-party libraries.
- Changing existing callback security gates (allowlist, protocol,
  `subject_revision`, state checks, dedupe, processing lease, card-level
  `allowed_approvers`) or their fast-ACK behavior; local-hitl reuses them.
- Changing `send_decision_card` input schema properties (the property set is
  test-locked); only its runtime chat-id defaulting changes.
- Changing the eight built-in template schemas or the external-template
  loader/format.
- Rewriting the Wave 1 docs guard rules; B1/B2 docs stay within the existing
  locked tokens/headings, or (if an implementer cannot preserve a locked
  token truthfully) the contract records the exact guard-sync procedure in
  `02-design.md` §12 and `04-contract.md` §7. The chosen baseline is to
  preserve the guard unchanged.
- Multi-account profiles, daemon/service installers, GUI/TUI dashboards, or
  remote/hosted HITL relay.
- Editing `specs/archive/` or the Wave 1 capsule.
- Merging the PR or mutating LoopX registry/goals.

## 5. Two-slice split and dependency

| Aspect | Slice B1 | Slice B2 |
| --- | --- | --- |
| Product surface | `agent-lark-ui` CLI (`init`, `doctor`, `setup`, `send`, `reply`, `bridge`, `mcp`, `help`), `--version`/`-v` on every bin, unified env/store/chat-id defaults | `wait_for_decision` MCP tool, `agent-lark-bridge --local-hitl`, optional `FEISHU_DOMAIN` |
| Shared modules | `src/config.mjs`, `src/mcp-server.mjs`, bins, docs | `src/config.mjs`, `src/sdk.mjs`, `src/bridge.mjs`, `src/hitl-callback.mjs`, `src/mcp-server.mjs`, docs/skill |
| Risk profile | CLI surface, permissions, write-safety, env/store precedence | Callback semantics, async polling, domain switch, MCP tool surface |
| New runtime dependencies | none | none |

- B1 and B2 are **separate PRs** (two implementation PRs preferred). B2 is
  branched from B1's merged HEAD (or stacked on B1 when both are open) and
  must be rebased onto `main` after B1 merges. When B2 starts, B1's closed
  write scope is frozen except for evidence updates recorded per the B1
  contract.
- B1 is independently useful and shippable: it makes configuration honest
  and discoverable, even before the local closed loop lands.
- B2 depends on B1 for: unified env-file resolution on bridge/mcp, unified
  `AGENT_HITL_STORE` resolution in the MCP server (so `wait_for_decision`
  and `agent-lark-send` see the same store as the bridge), the
  `src/bridge-cli.mjs` argv extraction (`--env-file`, `--local-hitl`), and
  the `src/mcp-cli.mjs` argv handling. No B2 behavior is silently backported
  into B1.
- Closed Allowed Write Scopes for Phase 0, B1 and B2 are defined in
  `04-contract.md` §5 with exact path counts; any file outside a slice's
  scope is out of bounds for that slice.
