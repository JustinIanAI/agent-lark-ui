# 04 — Contract

| Field | Value |
| --- | --- |
| Contract-Status | DRAFT (Phase 0; Gate 1 approval pending) |
| Feature | `cli-onboarding-and-local-hitl` (Wave 2, Slice B1 + Slice B2) |
| Feature Branch | `feat/v1-wave2-cli-onboarding-local-hitl-spec` |
| LoopX Goal | PENDING-GATE1-REGISTRATION |
| Base Commit | `e448d16ac10173f405f8d363e15381a0baa1e629` (`origin/main`, post-PR #30, `v0.9.1`) |
| Spec Anchors | `specs/features/cli-onboarding-and-local-hitl/00-context.md`, `01-decisions.md`, `02-design.md`, `03-tasks.md` |
| Freeze Rule | Once Gate 1 approves, this file is byte-identical through Phase 0 and both implementation slices. Any change requires a new contract hash in `05-evidence.md` §6 and coordinator approval. The hash recorded in `05-evidence.md` §6 is the reference value. |

> **Authority.** `02-design.md` is normative for exact command grammars,
> resolution algorithms, JSON schemas, payload shapes, target paths and
> check names; this contract is normative for requirements, acceptance
> criteria, closed allowed write scopes and verification gates. If this
> contract and `02-design.md` ever disagree, this contract wins and the
> difference must be corrected in `02-design.md` via a contract revision.

## 1. Purpose

Wave 2 closes the gap between `agent-lark-ui` `v0.9.1`'s runtime stack and a
first-time user's onboarding experience, and completes a zero-webhook local
Codex CLI / Claude Code human-in-the-loop loop:

- **Slice B1** delivers a unified `agent-lark-ui` CLI (`init`, `doctor`,
  `setup`, `send`, `reply`, `bridge`, `mcp`, `help`), dynamic
  `--version`/`-v` across every bin, safe env-file initialization with
  `0600` permissions, presence-only diagnostics, client-specific MCP config
  generation with safe preview and skill installation, unified `.env`
  discovery (including cwd `.env`), unified `AGENT_HITL_STORE` resolution
  across bridge/send/MCP, and `FEISHU_CHAT_ID`/`LARK_CHAT_ID` default
  chat-id fallback with explicit-argument precedence.
- **Slice B2** delivers the MCP `wait_for_decision` tool, an opt-in
  `agent-lark-bridge --local-hitl` mode that commits card-button resolutions
  directly into the shared local store without requiring `AGENT_WEBHOOK_URL`
  while preserving every callback safety gate and in-place card update, and
  an optional `FEISHU_DOMAIN=feishu|lark` switch.
- **Both slices** keep `package.json#version` at `0.9.1`, add zero runtime
  dependencies, keep Wave 1's docs guard and all existing tests green (with
  only the contract-specified B2 tool-count test updates), and never echo
  secret values.

## 2. Scope

- **In scope**: Phase 0 — this six-file capsule only. Implementation (after
  Gate 1 approval) — the closed paths in §5.2 (Slice B1) and §5.3 (Slice
  B2), no more.
- **Out of scope**: any Phase 0 edit outside the six capsule files; version
  bumps; npm publishing or release preparation; new runtime/dev
  dependencies; `package-lock.json` edits; changing existing callback
  security gates; changing `send_decision_card` schema properties; changing
  the eight built-in template schemas or external-template loader; editing
  the Wave 1 capsule, `specs/archive/`, `scripts/user-docs-onboarding-guard.mjs`
  or its tests (unless a contract revision is approved); multi-account
  profiles, service installers, GUI/TUI dashboards, remote/hosted HITL
  relay; merging any PR; mutating LoopX registry or goals.
- **Phase 0 deliverable**: the six files in §5.1 committed cleanly on
  `feat/v1-wave2-cli-onboarding-local-hitl-spec` branched from
  `origin/main` at `e448d16ac10173f405f8d363e15381a0baa1e629`, pushed, and
  opened as a **Ready (non-draft)** PR against `main` (not merged).

## 3. Requirements

### REQ-CLH-001 — Unified `agent-lark-ui` CLI and bin registration (B1)

1. Add executable `bin/agent-lark-ui.mjs` and register
   `"agent-lark-ui": "bin/agent-lark-ui.mjs"` in `package.json#bin` next
   to the six existing bins (seven bins total). No other `package.json`
   field changes.
2. `agent-lark-ui` supports subcommands `init`, `doctor`, `setup`, `send`,
   `reply`, `bridge`, `mcp`, `help`, plus top-level `--version`/`-v` and
   `--help`/`-h`. No arguments prints help and exits 0; unknown command
   prints usage to stderr and exits 2.
3. Subcommands delegate to the corresponding existing library mains or new
   onboarding modules (`02-design.md` §2.1); no duplicated business logic.
4. A leading global `--env-file <path>` (or `--env-file=<path>`) is
   forwarded to subcommands that accept it; duplicate `--env-file` at the
   subcommand level exits 2.
5. Existing bin entrypoints and their `--help` behavior remain intact.

### REQ-CLH-002 — `--version` / `-v` across all bins, dynamic from `package.json` (B1)

1. All seven bins (`agent-lark-ui`, `agent-lark-send`, `agent-lark-reply`,
   `agent-lark-bridge`, `agent-lark-image`, `agent-lark-table`,
   `agent-lark-mcp`) accept `--version` and `-v` as the sole argument,
   print exactly the installed `package.json#version` string followed by a
   newline, and exit 0.
2. The version is read dynamically from `package.json` at invocation time
   (not a hard-coded literal); no env/config load, no network, and no file
   writes beyond reading package metadata occur for this path.
3. Mixed `--version` with other arguments exits 2 for bins with argument
   parsing.
4. `agent-lark-mcp --help`/`-h` prints usage and the current MCP tool names
   (dynamic from `MCP_TOOLS`) and exits 0 without waiting on stdin; unknown
   args exit 2. Zero-argument `agent-lark-mcp` executes the unchanged stdio
   server and its bin source retains the exact literal
   `process.exitCode = await runMcpStdio();` and contains neither
   `templateFile` nor `templatesDir`.

### REQ-CLH-003 — `agent-lark-ui init`: safe interactive/flag env-file creation (B1)

1. `init` creates an env file from flags or interactive TTY prompts. Default
   target is `$XDG_CONFIG_HOME/agent-lark-ui/.env` when `XDG_CONFIG_HOME` is
   set, otherwise `~/.config/agent-lark-ui/.env`; `--env-file <path>`
   overrides the target.
2. The created file has mode `0600` (strict; temp file created `0600`,
   chmodded before atomic rename). Newly created parent directories use
   mode `0700`.
3. An existing target is never overwritten without `--force`; without
   `--force`, exit 1 with `code: "ENV_FILE_EXISTS"` and zero writes. With
   `--force`, replace atomically.
4. Required values are app id and app secret; optional flags are
   `--chat-id` and `--webhook-url`. On a non-TTY with required values
   missing, fail closed with exit 2 and zero writes (no directories created).
5. Secret values are never echoed on stdout or stderr in human, JSON,
   dry-run, prompt, or error output. `--dry-run` writes nothing and creates
   no directories.
6. Written content uses `LARK_APP_ID`, `LARK_APP_SECRET`, and optional
   `FEISHU_CHAT_ID` / `AGENT_WEBHOOK_URL` only when supplied, with input
   validation per `02-design.md` §5.2.

### REQ-CLH-004 — `agent-lark-ui doctor`: presence-only read-only diagnostics (B1)

1. `doctor` supports `--env-file <path>`, `--json`, `--live`, `--help`/`-h`.
   It performs presence/format/permission checks and never echoes any
   credential, secret, webhook URL/token, or env-file value (credential
   checks report presence only, not values).
2. Required checks and deterministic order: `node_version` (Node major
   >= 22), `package_version`, `env_file`, `app_id`, `app_secret`,
   `chat_id_default`, `hitl_store`, `store_writable` (parent directory of
   resolved store path writable via read-only access check), `webhook_url`,
   and `token_probe` only when `--live` is passed.
3. JSON output object `{ ok, version, env_file, store_path, checks }` where
   each check is `{ name, status: "ok"|"warn"|"fail"|"skip", detail, hint? }`
   in the order above; human output is one line per check.
4. Exit codes: `0` when no check is `fail`; `1` when any check is `fail`;
   `2` for usage/config errors (unknown flag, missing explicit `--env-file`).
5. `doctor` writes no files and creates no directories. `--live` probes
   tenant token acquisition through the SDK (`client.auth.tenantAccessToken.internal.create`),
   never prints the token, returns `skip` when credentials are incomplete,
   and sanitizes any failure.
6. Effective credentials follow process-env-over-env-file precedence; env
   discovery follows REQ-CLH-006.

### REQ-CLH-005 — `agent-lark-ui setup`: client MCP config, preview, skill install (B1)

1. `setup --client codex|claude|cursor` generates/merges the client-specific
   MCP config: Codex TOML table `[mcp_servers.agent-lark-ui]` in
   `${CODEX_HOME:-$HOME/.codex}/config.toml`; Claude Code `.mcp.json`
   (`mcpServers.agent-lark-ui`) in `<cwd>/.mcp.json` with the equivalent
   `claude mcp add` command printed for reference; Cursor
   `mcpServers.agent-lark-ui` in `${HOME}/.cursor/mcp.json`. Each entry uses
   `command`, `args: []`, and `env: { AGENT_ENV_FILE: "<env file path>" }`
   only; no secret values are read or written. `--out <path>` overrides the
   target config path and `--command <path>` overrides the command string.
2. `--dry-run` is the safe preview: prints the exact planned paths/config/
   skill copies, writes nothing, creates no directories, executes no client
   binary, and exits 0 only when the overall plan is valid and conflict-free.
   Dry-run never masks validation errors: invalid existing client config, a
   conflicting or non-canonical `agent-lark-ui` entry, missing skill source,
   or a missing env-file path fails closed with the same exit code as without
   `--dry-run` (1, or 2 for usage/env-path errors) and zero writes;
   `--dry-run --force` previews a forced replacement and exits 0. Without
   `--dry-run`, setup performs the idempotent configuration.
3. Idempotency and safety: identical existing `agent-lark-ui` entry/block
   reports `already_configured` and rewrites nothing; a differing existing
   entry/block fails closed with `MCP_SERVER_EXISTS` (exit 1, zero writes)
   unless `--force` (which replaces only the canonical `agent-lark-ui`
   entry/block). Unrelated JSON keys/servers and TOML tables/comments are
   preserved. The Codex TOML scanner is key-path-aware: it decodes bare,
   basic-quoted and literal-quoted key segments across table headers and
   dotted/inline assignments outside comments/strings. Only the exact
   canonical bare header `[mcp_servers.agent-lark-ui]` is managed. Only a
   non-canonical declaration whose decoded key path is exactly
   `['mcp_servers']` (the container itself) or equals/extends
   `['mcp_servers','agent-lark-ui']` fails closed with `MCP_SERVER_EXISTS`
   (exit 1, zero writes), even with `--force`: quoted/dotted header variants
   (`[mcp_servers."agent-lark-ui"]`, `[ mcp_servers . 'agent-lark-ui' ]`),
   `[[mcp_servers.agent-lark-ui]]`, dotted assignments such as
   `mcp_servers.agent-lark-ui = ...` or `agent-lark-ui = ...` under
   `[mcp_servers]`, exact `[mcp_servers]` container header, inline container
   `mcp_servers = { ... }` at root, and other inline/dotted equivalents of
   the container or target entry. Unrelated sibling declarations such as
   `[mcp_servers.other]`, `[mcp_servers."other"]`,
   `[[mcp_servers.other]]`, or dotted `mcp_servers.other.command = ...`
   (decoded paths starting `['mcp_servers','<other>']`) are preserved
   byte-for-byte and never block appending the canonical block. Malformed
   header/key syntax fails closed with `INVALID_CLIENT_CONFIG` (exit 1, zero
   writes). Invalid JSON/non-object root/non-object `mcpServers` fails closed
   with `INVALID_CLIENT_CONFIG` and zero writes. Before modifying an existing
   target, create `<target>.bak` only if it does not already exist; writes
   are atomic via same-directory temp + rename; new files use mode `0600`
   and existing modes are not widened.
4. `--install-skill` copies the packaged `skills/agent-lark-ui/` contents
   (`SKILL.md` and `references/*.json`) into the client skill directory
   (`${CODEX_HOME:-$HOME/.codex}/skills/agent-lark-ui` for codex,
   `${HOME}/.claude/skills/agent-lark-ui` for claude,
   `${HOME}/.cursor/skills/agent-lark-ui` for cursor; `--skill-dir <dir>`
   overrides the exact destination), without deleting or modifying unrelated
   files in the destination and without following symlinks out of the
   package source. A valid `--dry-run` lists planned copies without writes
   and exits 0; validation/conflict errors still fail closed first with exit
   1 and zero writes.
5. Env-file path value precedence: `--env-file` → `AGENT_ENV_FILE` →
   `FEISHU_ENV_FILE` → resolved existing env file from the unified order →
   exit 2 `MISSING_ENV_FILE`.
6. Documented output/JSON/exit codes in `02-design.md` §6.7; no external
   client binary is spawned by setup.

### REQ-CLH-006 — Unified `.env` discovery across entrypoints (B1)

1. One resolver in `src/config.mjs` is used by bridge, send, reply, table,
   image, MCP, unified CLI, doctor, setup fallback and default-chat-id/store
   helpers with exact order: explicit `--env-file`/`explicitPath` (must
   exist; missing throws `ConfigError`) → `AGENT_ENV_FILE` →
   `FEISHU_ENV_FILE` → legacy `FEISHU_BRIDGE_ENV_FILE` → `<cwd>/.env` →
   legacy `<package-root>/.env`.
2. Empty/whitespace values and non-existent env-var candidate paths are
   skipped; the first existing candidate wins; `cwd` is injectable and
   defaults to `process.cwd()`. Process-env values override env-file values
   as today.
3. `agent-lark-bridge` and `agent-lark-mcp` accept `--env-file <path>` and
   `--env-file=<path>` (directly or through `agent-lark-ui bridge|mcp`);
   existing `--env-file` support in send/reply/table/image is preserved.
4. Existing legacy aliases and package-root `.env` fallback continue to
   work; no existing default test regresses.

### REQ-CLH-007 — Unified `AGENT_HITL_STORE` resolution across bridge, CLI, MCP (B1)

1. One credential-free resolver provides precedence: explicit
   `--store` / `store_path` / programmatic `serverOptions.storePath` →
   `AGENT_HITL_STORE` → `FEISHU_HITL_STORE` →
   `<package-root>/.runtime/hitl-requests.json`; values are resolved to
   absolute paths; process env wins over env file; no files or directories
   are created.
2. `agent-lark-send` uses this resolution in every store-touching branch
   (`--request` live send, `--status`, lifecycle, receipts, outbox,
   metrics/reconcile) when `--store` is omitted; explicit `--store` wins.
   Direct single-argument `parseDecisionSendArgs(argv)` behavior stays
   unchanged.
3. MCP store-backed tools (`send_decision_card`, lifecycle, status,
   receipts, metrics, and B2 `wait_for_decision`) resolve the default store
   from env/env-file (`AGENT_HITL_STORE`/`FEISHU_HITL_STORE`) when neither
   tool `store_path` nor programmatic `serverOptions.storePath` (or explicit
   configured store path) is provided; explicit overrides win in that order.
4. Bridge continues to use the same resolved store path. Credential-free
   pure-read commands work without app credentials.

### REQ-CLH-008 — Default `FEISHU_CHAT_ID` / `LARK_CHAT_ID` chat-id fallback (B1)

1. Effective default chat id is resolved from env/env file:
   `FEISHU_CHAT_ID` primary, `LARK_CHAT_ID` fallback, trimmed; empty/unset
   means none. Wherever the fallback applies (live modes below), precedence
   is: explicit argument (`--chat-id` / MCP `chat_id`) → `FEISHU_CHAT_ID` →
   `LARK_CHAT_ID` → existing required-target error. Explicit arguments are
   never overridden.
2. Fallback applies only in live target-required modes: live
   `agent-lark-send` sends without `--chat-id` (not dry-run or non-send
   modes), live `agent-lark-reply` / `agent-lark-table` / `agent-lark-image`
   when neither target option is given and `--dry-run` is not set, and MCP
   `send_decision_card` when `dry_run:false` and `chat_id` is omitted.
   **Dry-run never receives the fallback for any command**: targetless
   send/reply/table dry-run previews remain unchanged (reply/table keep
   `target: null`), image `--dry-run` still requires an explicit
   `--message-id` or `--chat-id` exactly as today, and an explicit dry-run
   target stays explicit. `--message-id` suppresses the default and existing
   exactly-one rules are unchanged.
3. Used fallback values are validated with the existing chat-id shape
   `^oc_[A-Za-z0-9_-]{3,}$`; invalid defaults fail closed with a clear error
   mentioning `FEISHU_CHAT_ID`/`LARK_CHAT_ID` without echoing the value;
   absent defaults preserve the today error messages. MCP invalid/missing
   defaults use the existing `INVALID_TOOL_ARGUMENTS` `arguments.chat_id`
   error shape.
4. `parseDecisionSendArgs`, `parseReplyArgs`, `parseTableSendArgs`,
   `parseImageSendArgs` accept an optional `{ defaultChatId }` second
   argument; direct single-argument calls preserve existing validation and
   errors. `SEND_DECISION_CARD_SCHEMA` property set is unchanged.

### REQ-CLH-009 — MCP `wait_for_decision` tool (B2)

1. Add an 11th MCP tool `wait_for_decision` with schema
   `additionalProperties:false`, required `request_id` (1–128 pattern),
   optional `store_path` (1–1024), optional integer `timeout_ms` (default
   30000, min 0, hard cap 600000), optional integer `poll_interval_ms`
   (default 500, min 10, max 5000). Out-of-range/non-integer values return
   `INVALID_TOOL_ARGUMENTS` (range errors report `arguments.timeout_ms` /
   `arguments.poll_interval_ms`) with zero store writes.
2. The tool performs pure local, credential-free, read-only polling of the
   shared `HitlRequestStore` for `request_id` using the unified store-path
   resolution (explicit `store_path` highest); it makes no network calls,
   creates no files/directories, and performs no store mutations.
3. Terminal statuses: `resolved`, `applied`, `failed`, `cancelled`,
   `invalidated`, `expired`. If `expires_at` is in the past while status is
   `pending`/`processing`, return effective `status:"expired"` with
   `expired:true` without mutating the store.
4. On terminal state return structured
   `{ ok:true, tool:"wait_for_decision", found:true, request_id, status,
   decision_resolved, resolution, execution, message_id, chat_id, created_at,
   expires_at, updated_at, timed_out:false, expired, waited_ms, poll_count }`
   immediately. On first-read missing request return immediately
   `{ ok:false, code:"NOT_FOUND", tool:"wait_for_decision", found:false,
   request_id, status:null, ..., timed_out:false, waited_ms, poll_count }`.
5. On timeout (bounded by `timeout_ms`, including `timeout_ms:0` single
   read) return `{ ok:true, timed_out:true, code:"TIMEOUT", ... }` with
   latest status fields — never `INTERNAL_ERROR`, never an MCP `isError`
   timeout. Poll interval sleeps are clamped to remaining time so the wait
   does not exceed the timeout budget; clock/sleep are injectable for
   tests. Store read failures return structured `ok:false, code:"STORE_ERROR"`
   sanitized; an internal abort signal returns `ok:false, code:"CANCELLED"`
   (programmatic only).
6. `MCP_TOOLS`, `toolHandlers`, and the initialize instructions include
   `wait_for_decision` (instruction text retains existing asserted
   substrings). `runMcpStdio` sequential-line behavior is documented; no
   concurrent stdio rework is in scope. `MCP_SERVER_VERSION` stays `'0.9.1'`.

### REQ-CLH-010 — `agent-lark-bridge --local-hitl` zero-webhook local loop (B2)

1. Bridge CLI accepts `--local-hitl` (and `agent-lark-ui bridge --local-hitl`)
   plus env `AGENT_HITL_LOCAL_ONLY` with vocabulary
   `true/1/yes/on` → true, `false/0/no/off`/empty/unset → false; any other
   non-empty value fails closed with `ConfigError`. CLI flag enables local
   mode; there is no disable flag in Wave 2.
2. In local-hitl mode `AGENT_WEBHOOK_URL` is not required; a valid webhook
   URL if also provided remains available for inbound forwarding, invalid/
   empty is ignored. Without local-hitl, missing webhook still fails closed
   with an actionable error that matches `/AGENT_WEBHOOK_URL/` and mentions
   `--local-hitl` / `AGENT_HITL_LOCAL_ONLY=1`.
3. In `createCardActionHandler`, when `localHitl` is true, after all existing
   synchronous gates and lease reservation the background task skips
   `forwardToWebhook` entirely and commits directly with
   `hitlStore.commitResolved(request_id, resolution, { lease_id })`, patches
   the card with the resolved card as usual, records the same sanitized audit
   event when configured, and does not enqueue a webhook outbox item. On
   refused commit it uses existing terminal-card refusal handling; on store
   error it logs sanitized error and uses existing rollback behavior only if
   still processing, never claiming resolved. When `localHitl` is false the
   existing webhook-then-commit path (including rollback/outbox/patch) is
   unchanged.
4. All existing callback security gates remain in force in local mode
   without weakening: operator allowlist, card-level `allowed_approvers`,
   protocol validation, `subject_revision`/state checks, expiry, dedupe,
   processing lease/stale handling, and card in-place patch semantics.
5. Inbound events (`im.message.receive_v1` / durable inbox) still require a
   webhook: in local mode with no webhook (`inboundDisabled = localHitl &&
   !config.webhookUrl`), the entire inbound path is guarded — the handler
   skips after existing gates with one sanitized warning, `dispatchChat`/
   `notify` are no-ops, no tick/sweep timers are scheduled, `runSweep` is not
   called (including on reconnect), `runInboundSweep` returns without calling
   `client.im.message.list` or writing cursors, and pre-existing durable
   inbox rows/attempt counters/cursors/dead-letter state remain byte-untouched
   on disk (no webhook forwarding to an empty URL, no outbox, no retry loop);
   startup logs one sanitized warning if an inbound inbox is configured with
   no webhook. `startBridge` passes `localHitl` from config and logs
   sanitized `local_hitl` / webhook state.
6. Default no-flag, no-env bridge behavior (callback path, ordering, retry,
   rollback, outbox, forwarding, timers, error semantics, SDK domain,
   requests, connected-log text) matches `v0.9.1`; the only default-mode
   output differences are the additive sanitized startup log fields
   (`local_hitl: false`, `feishu_domain: 'feishu'`) and the non-local
   missing-webhook error hint (still matching `/AGENT_WEBHOOK_URL/`).

### REQ-CLH-011 — Optional `FEISHU_DOMAIN=feishu|lark` (B2)

1. `loadConfig` reads `FEISHU_DOMAIN` (trimmed, lowercased; process env over
   env file); empty/unset → `'feishu'`; only `'feishu'` and `'lark'` are
   accepted; any other non-empty value throws `ConfigError` with message
   `FEISHU_DOMAIN must be one of: feishu, lark.` and never echoes secrets.
   Frozen config exposes `feishuDomain`; `describeConfig` includes safe
   `feishu_domain`.
2. A shared helper in `src/sdk.mjs` maps `'lark'` to `sdk.Domain.Lark` and
   default/`'feishu'` to `sdk.Domain.Feishu`, used by `createFeishuClient`
   and both the bridge SDK `Client` and `WSClient`. Code must not access
   `sdk.Domain.Lark` unless configured `'lark'`; explicitly configured
   `'lark'` with an SDK lacking `Domain.Lark` fails closed.
3. Bridge connected log host label is `open.feishu.cn` for `feishu`
   (unchanged default) and `open.larksuite.com` for `lark`; startup log
   includes `feishu_domain`. Partial client configs created for outbox card
   patching pass the resolved domain.
4. Unset `FEISHU_DOMAIN` behavior keeps today's `Domain.Feishu`, identical
   requests, and identical connected-log text (`open.feishu.cn`); output
   differs only by additive sanitized startup log fields (`feishu_domain:
   'feishu'`, `local_hitl`). Existing fake-SDK tests remain green.

### REQ-CLH-012 — Documentation, SKILL, protocol, and Wave 1 guard synchronization (B1/B2)

1. README, QUICKSTART, INTEGRATIONS, and AGENT-ONBOARDING are updated per
   slice (`02-design.md` §12) to describe new CLI/env/store/chat-id behavior
   truthfully (B1) and `wait_for_decision`, local-hitl, 11 tools, and
   `FEISHU_DOMAIN` truthfully (B2), removing false "not read"/"does not
   parse argv"/"no tool" limitation statements as each slice lands.
2. `scripts/user-docs-onboarding-guard.mjs` and its test file are unchanged
   in B1/B2 per the chosen strategy; all existing locked tokens, headings,
   order, limitation tokens, README `## Configuration` row
   (exact `AGENT_LARK_DEFAULT_TITLE` config-table row containing `通知`), `NUL/C0/DEL` (never
   `NUL/C0/C1`), 20 external-template tokens, `AGENT_ENV_FILE` + `--env-file`
   presence, tarball URL `.../refs/tags/v0.9.1.tar.gz`, version-token rules
   (`v0.9.1`/`v1.0.0` only), and guard script wiring remain satisfied. If
   an implementer believes a locked token cannot be stated truthfully, they
   must stop and request a contract revision rather than editing docs
   falsely or silently weakening the guard.
3. AGENT-ONBOARDING preserves the exact test-locked patterns
   (`agent-lark-send --request - --dry-run --json <<'JSON'` at least twice,
   the exact live line with
   `AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env agent-lark-send --request - --chat-id oc_example_chat_001 --json <<'JSON'`,
   "request id" present, "message id" absent, no bare
   `agent-lark-send --dry-run`, no forbidden R3 command patterns).
4. B2 updates `skills/agent-lark-ui/SKILL.md` to `Tools (11)` listing
   `wait_for_decision`, adds local-loop/`FEISHU_DOMAIN` guidance, stays
   35–50 lines, preserves all `test/skill-drift.test.mjs` required tokens,
   and leaves `references/*.json` unchanged/byte-equal to runtime schemas.
5. B2 adds additive protocol documentation for `wait_for_decision`,
   local-hitl callback commit, and `FEISHU_DOMAIN` while preserving all
   `test/security-external-template.test.mjs` protocol tokens.
6. `.env.example` edits are additive comments/optional keys only; required
   keys/placeholders, packaging inclusion, and no-secret/leak rules hold.

### REQ-CLH-013 — Test-lock compatibility and MCP tool-count updates (B1/B2)

1. B1 changes no existing test file; all existing tests (including config,
   bridge, callback, parser, MCP 10-tool, security, docs-guard, skill-drift,
   reply-card-consistency) pass unchanged. B1 keeps MCP tool count at 10.
2. B2 updates only `test/mcp-server.test.mjs` and
   `test/mcp-external-template.test.mjs` among existing tests, strictly for
   the 10 → 11 tool count, exact sorted tool-name lists gaining
   `wait_for_decision`, `others.length` 9 → 10, and titles; it adds new
   tests for the wait tool, local-hitl, domain, and loop.
3. Existing test locks remain valid: `send_decision_card` sorted schema
   properties unchanged; MCP initialize instruction substrings retained;
   `test/security-external-template.test.mjs` unchanged and passing (package
   version/dependencies/lock, `MCP_SERVER_VERSION === '0.9.1'`, README/SKILL/
   protocol tokens, SKILL lines 35–50, mcp bin regex and absence of
   `templateFile`/`templatesDir`, root export uniqueness); bridge default
   test fake SDK `Domain:{Feishu:0}` passes; parser single-arg error tests
   pass; docs guard tests pass.

### REQ-CLH-014 — Frozen version, dependency set, and package metadata (all phases)

1. `package.json#version` stays `0.9.1` in Phase 0, B1 and B2;
   `package-lock.json` is untouched; `MCP_SERVER_VERSION` stays `'0.9.1'`.
2. `dependencies` stays exactly `{ "@larksuiteoapi/node-sdk": "^1.46.0" }`;
   no `devDependencies` are added; no runtime dependency is added anywhere.
3. B1 changes `package.json` only by adding the one `agent-lark-ui` `bin`
   entry; B2 changes no package metadata. `scripts`, `files`, `exports`,
   and existing `bin` entries remain unchanged.
4. `npm pack --dry-run --json` on the final tree reports version `0.9.1`,
   zero `specs/` entries, and `.env.example` included. No publishing occurs.

### REQ-CLH-015 — Two-slice separation and closed allowed write scopes (B1/B2)

1. Slice B1 and Slice B2 are delivered as separate implementation PRs in
   order (B2 depends on B1 and is rebased onto `main` after B1 merges, or
   explicitly stacked with coordinator approval). Each slice's diff from its
   base is a subset of its closed allowed write scope in §5.2 / §5.3.
2. Files outside a slice's scope are forbidden for that slice; `04-contract.md`
   is never modified by implementation slices; `05-evidence.md` edits are
   evidence-only.
3. No implementation task edits the Wave 1 capsule, `specs/archive/`,
   `scripts/user-docs-onboarding-guard.mjs`, guard tests, or
   `package-lock.json`.

### REQ-CLH-016 — Phase 0 six-file capsule discipline and PR readiness (Phase 0)

1. Phase 0 adds exactly six files under
   `specs/features/cli-onboarding-and-local-hitl/` (`00-context.md`,
   `01-decisions.md`, `02-design.md`, `03-tasks.md`, `04-contract.md`,
   `05-evidence.md`). `git diff --name-only origin/main...HEAD` lists exactly
   those six paths; no other tracked or untracked file changes exist in the
   commit.
2. Phase 0 performs zero edits to `src/`, `bin/`, `test/`, `scripts/`,
   `docs/`, `README.md`, `package.json`, `package-lock.json`, `SKILL.md`,
   `.env.example`, `specs/features/onboarding-docs-and-packaging/`, and
   `specs/archive/`; no file is modified outside the worktree; the global
   LoopX registry file is untouched.
3. The branch `feat/v1-wave2-cli-onboarding-local-hitl-spec` is created from
   latest `origin/main` (`e448d16ac10173f405f8d363e15381a0baa1e629`),
   committed cleanly, pushed, and opened as a Ready (non-draft) GitHub PR
   against `main`; it is **not merged**.
4. `05-evidence.md` records actual command outputs for all gates below, the
   base commit, the `04-contract.md` SHA-256, the unchanged registry hash,
   the PR URL, and the final-tree verification note (the exact final
   `headRefOid` is reported in the completion message and shown on the PR
   head). Worker completion reporting occurs once after all gates pass and
   includes the PR URL, exact final `headRefOid`, contract SHA-256,
   REQ/AC/slice scope counts, and full gate outputs.

### REQ-CLH-017 — Backward compatibility and fail-closed security invariants (B1/B2)

1. All new capabilities are additive or explicit opt-in. Default bridge mode
   (no `--local-hitl`, no env flag) still requires `AGENT_WEBHOOK_URL`, still
   forwards before committing, and keeps rollback/outbox/patch behavior,
   ordering, retry, timers, SDK domain (Feishu), requests, and connected-log
   text unchanged; the only default-mode output differences are additive
   sanitized startup fields (`local_hitl`, `feishu_domain`) and the non-local
   missing-webhook error hint (still matching `/AGENT_WEBHOOK_URL/`). Existing
   env aliases/process-env precedence/explicit flags remain; existing parser
   validation and `send_decision_card` schema remain; no new tool appears in
   B1.
2. Fail-closed behaviors: invalid `FEISHU_DOMAIN`, invalid
   `AGENT_HITL_LOCAL_ONLY`, unreadable explicit `--env-file`, malformed
   client JSON/TOML conflicts, init existing file without `--force`,
   missing required init inputs on non-TTY, invalid chat ids/store args, and
   missing webhook in non-local bridge all fail with non-zero exit, actionable
   sanitized messages, and zero unintended writes.
3. Local-hitl preserves every callback security gate and refuses to commit
   unauthorized/invalid/stale/expired/duplicate actions; it never enqueues
   webhook outbox items for local resolutions and never claims resolved
   without a successful commit.
4. Existing tests locked in §13 of `02-design.md` remain green without
   edits (except the two B2 tool-count files), proving default compatibility.

### REQ-CLH-018 — Secret hygiene and zero forbidden markers (all phases)

1. Secret values (app secrets, tenant tokens, webhook tokens/URLs) never
   appear in stdout/stderr/JSON/error messages/logs/generated configs; `init`
   creates `0600` files/dirs before content; `doctor` reports presence only;
   `--live` never prints tokens; `setup` writes only the env-file path and
   never secrets; existing scrubbing utilities are reused where applicable.
2. No forbidden repository leak markers, personal filesystem home-directory
   prefixes, real chat/user ids, or real secrets appear in the capsule,
   commits, PR body, docs, configs, or tests; `npm run check:leaks` reports
   zero findings on the final tree.
3. No new external process execution (e.g., client CLIs) is introduced by
   onboarding commands; no network calls occur for `--version`, help,
   `doctor` without `--live`, `init`, `setup`, or `wait_for_decision`.

### REQ-CLH-019 — Verification gates and evidence recording (all phases)

1. Phase 0 final committed tree satisfies all §6 verification gates
   (V1–V9, V15, V16) including exactly six changed files, both timezone test
   runs at `1341/1341` pass / 0 fail, docs guard exit 0, leaks 0 findings,
   and `npm pack --dry-run --json` version `0.9.1` / 0 `specs/` entries /
   `.env.example` included.
2. Each implementation slice satisfies the applicable gates: diff within
   closed scope; `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` with 0
   failures (reporting the new totals); docs guard exit 0; leaks 0 findings;
   packaging gate; frozen contract hash; unchanged registry hash; new
   slice-specific tests; and evidence recorded accurately (no projected
   outputs).
3. Any failing gate blocks completion/claiming success; results are reported
   faithfully with actual outputs.

## 4. Acceptance Criteria

| AC | Criterion | REQs | Slice | Verification |
| --- | --- | --- | --- | --- |
| AC-01 | `agent-lark-ui` bin registered (7 bins), dispatches all 8 subcommands/help, unknown exits 2, global `--env-file` forwarded/duplicate rejected | REQ-CLH-001 | B1 | V10, V12 |
| AC-02 | `--version`/`-v` across all 7 bins prints dynamic package version exactly, exits 0 with empty env/no config/network | REQ-CLH-002 | B1 | V10, V12 |
| AC-03 | `agent-lark-mcp --help` lists dynamic tool names and exits 0 without stdin; `--version`/unknown args behavior; bin regex preserved | REQ-CLH-001, 002 | B1 | V10, V15 |
| AC-04 | `doctor` emits ordered checks JSON/human, presence-only (no secret values/URLs), correct exit 0/1/2, `--env-file` resolution | REQ-CLH-004 | B1 | V10, V12 |
| AC-05 | `doctor` performs zero writes/creates no dirs; `--live` success/fail/skip sanitized, token never printed | REQ-CLH-004, 018 | B1 | V10, V12 |
| AC-06 | `init` creates env file mode `0600`, new parent dir `0700`, exact keys, optional keys only when provided | REQ-CLH-003 | B1 | V10, V12 |
| AC-07 | `init` refuses existing without `--force` (`ENV_FILE_EXISTS` exit 1, zero writes), atomic `--force`, non-TTY missing inputs exit 2 zero-write, dry-run zero-write | REQ-CLH-003 | B1 | V10, V12 |
| AC-08 | `init` never echoes secret in human/JSON/dry-run/error; prompt path no-echo | REQ-CLH-003, 018 | B1 | V10, V12, V4 |
| AC-09 | Codex TOML setup exact/idempotent/backup/conflict/force/preview, key-path scanner rejects only container/target quoted/dotted/inline equivalents even with `--force`, preserves sibling `[mcp_servers.<other>]` tables/dotted keys byte-for-byte and appends canonical block, malformed→`INVALID_CLIENT_CONFIG`, valid dry-run exit 0 vs conflict/invalid dry-run exit 1, no secrets | REQ-CLH-005 | B1 | V10 |
| AC-10 | Claude/Cursor JSON merge preserves unrelated keys/servers; invalid JSON fail closed; conflict/invalid dry-run exit 1; `--out`; `0600` new/preserve existing modes; backup | REQ-CLH-005 | B1 | V10 |
| AC-11 | `--install-skill` cleanly copies package skill files to default/overridden dir, preserves unrelated files, valid dry-run lists only, env path only in config | REQ-CLH-005 | B1 | V10, V12 |
| AC-12 | Unified env order (explicit > `AGENT_ENV_FILE` > `FEISHU_ENV_FILE` > `FEISHU_BRIDGE_ENV_FILE` > `cwd/.env` > package root) and `--env-file` support in bridge/mcp/CLIs; process env wins | REQ-CLH-006 | B1 | V10, V14 |
| AC-13 | Unified store precedence (explicit > `AGENT_HITL_STORE` > `FEISHU_HITL_STORE` > default) across bridge/send/MCP; credential-free; MCP honors env; explicit wins | REQ-CLH-007 | B1 | V10, V14 |
| AC-14 | Default chat-id fallback in live send/reply/table/image/MCP with explicit precedence, `LARK_CHAT_ID` fallback, message-id suppress, dry-run non-injection for all four CLIs (reply/table targetless unchanged; image dry-run still needs explicit target), invalid/missing errors, schema unchanged | REQ-CLH-008 | B1 | V10, V14 |
| AC-15 | `wait_for_decision` schema/defaults/bounds validation, 11-tool listing, instructions updated, existing instruction substrings retained | REQ-CLH-009, 013 | B2 | V10, V11 |
| AC-16 | `wait_for_decision` immediate terminal payloads all terminal statuses, delayed resolution payload, effective expiry handling | REQ-CLH-009 | B2 | V10 |
| AC-17 | `wait_for_decision` timeout default/cap/zero/poll-interval clamped, structured `ok:true` timeout payload, immediate NOT_FOUND, missing store no writes, abort CANCELLED | REQ-CLH-009 | B2 | V10 |
| AC-18 | `wait_for_decision` uses shared store resolution, cross-process visibility, zero network/credentials/writes | REQ-CLH-009 | B2 | V10, V12 |
| AC-19 | Bridge `--local-hitl`/`AGENT_HITL_LOCAL_ONLY` parse/vocab/invalid fail-closed, starts without webhook, help/flags wired | REQ-CLH-010 | B2 | V10, V12 |
| AC-20 | Local callback commits resolved locally, patches card, audits as existing, no webhook/outbox, all gates preserved, refusal/error behavior correct | REQ-CLH-010, 017 | B2 | V10, V14 |
| AC-21 | Default bridge behavior/logs unchanged except additive startup fields (`local_hitl`, `feishu_domain`) and missing-webhook hint; missing webhook without local fails closed; local/no-webhook guards inbound handler, dispatch/timers/sweep and pre-seeded inbox rows untouched; webhook + local semantics correct | REQ-CLH-010, 017 | B2 | V10, V14 |
| AC-22 | `FEISHU_DOMAIN` default feishu/`sdk.Domain.Feishu`/`open.feishu.cn` connected log unchanged; lark maps both clients to `Domain.Lark`/`open.larksuite.com`; invalid fails closed; additive `feishu_domain` startup/describe safe | REQ-CLH-011 | B2 | V10, V14 |
| AC-23 | End-to-end zero-webhook local loop: live send persists pending, card click commits locally, wait returns choice, card patched, no webhook call | REQ-CLH-009, 010 | B2 | V13 |
| AC-24 | Docs updated per slice; docs guard unchanged exit 0; README config row/tokens, AGENT-ONBOARDING command patterns, limitation tokens/headings preserved | REQ-CLH-012 | B1/B2 | V3, V10 |
| AC-25 | SKILL.md (B2) 11 tools/mentions, 35–50 lines, drift tokens/references intact; protocol/security token locks and mcp bin regex preserved | REQ-CLH-012, 013 | B2 | V3, V14, V15 |
| AC-26 | B1 changes no existing tests and tool count stays 10; B2 updates only two MCP tool-count test files; all tests pass dual TZ | REQ-CLH-013 | B1/B2 | V2, V10, V11, V14 |
| AC-27 | Version `0.9.1` throughout, dependencies frozen, lock untouched, B1 adds only bin key, `npm pack` version/`specs` 0/`.env.example` included, no publish | REQ-CLH-014 | all | V5, V15 |
| AC-28 | Slices separate/ordered, diffs strictly within closed scopes; Phase 0 diff exactly six files; no out-of-scope/Wave 1/archive edits | REQ-CLH-015, 016 | all | V1, V9, V16 |
| AC-29 | No secret leakage in new commands/logs/configs; `check:leaks` 0 findings; no forbidden markers; no external client binaries | REQ-CLH-018 | B1/B2 | V4, V8, V10, V12 |
| AC-30 | Backward compatibility/default opt-in/fail-closed invariants verified; untouched existing tests pass | REQ-CLH-017 | B1/B2 | V10, V14 |
| AC-31 | Phase 0 gates: dual-TZ `1341/1341` pass/0 fail, docs guard exit 0, leaks 0, pack checks, exactly six files, contract hash + evidence recorded, registry hash unchanged | REQ-CLH-019, 016 | Phase 0 | V1–V9, V15, V16 |
| AC-32 | Ready (non-draft) PR against `main` not merged; evidence actual and accurate; single completion report with PR URL, exact final headRefOid, contract hash, counts, gate outputs | REQ-CLH-016, 019 | Phase 0 | V9, V16 |

## 5. Allowed Write Scope (closed lists)

### 5.1 Phase 0 (exactly 6 files, all new)

1. `specs/features/cli-onboarding-and-local-hitl/00-context.md`
2. `specs/features/cli-onboarding-and-local-hitl/01-decisions.md`
3. `specs/features/cli-onboarding-and-local-hitl/02-design.md`
4. `specs/features/cli-onboarding-and-local-hitl/03-tasks.md`
5. `specs/features/cli-onboarding-and-local-hitl/04-contract.md`
6. `specs/features/cli-onboarding-and-local-hitl/05-evidence.md`

Zero other files may change in Phase 0.

### 5.2 Slice B1 (32 paths: 12 new, 19 existing edits, 1 evidence-only)

New (12):
1. `bin/agent-lark-ui.mjs`
2. `src/cli.mjs`
3. `src/cli-meta.mjs`
4. `src/cli-doctor.mjs`
5. `src/cli-init.mjs`
6. `src/cli-setup.mjs`
7. `src/bridge-cli.mjs`
8. `src/mcp-cli.mjs`
9. `test/cli-unified.test.mjs`
10. `test/cli-onboarding.test.mjs`
11. `test/cli-setup.test.mjs`
12. `test/cli-config-precedence.test.mjs`

Existing edits (19):
13. `package.json` (add only `bin["agent-lark-ui"]`; version/deps/scripts/files/lock untouched)
14. `src/config.mjs`
15. `src/index.mjs`
16. `src/decision-send.mjs`
17. `src/reply.mjs`
18. `src/table-send.mjs`
19. `src/image-send.mjs`
20. `src/mcp-server.mjs` (env/store/chat-id runtime only; tool count stays 10)
21. `bin/agent-lark-send.mjs`
22. `bin/agent-lark-reply.mjs`
23. `bin/agent-lark-bridge.mjs`
24. `bin/agent-lark-image.mjs`
25. `bin/agent-lark-table.mjs`
26. `bin/agent-lark-mcp.mjs`
27. `README.md`
28. `docs/QUICKSTART.md`
29. `docs/INTEGRATIONS.md`
30. `docs/AGENT-ONBOARDING.md`
31. `.env.example`

Evidence-only (1):
32. `specs/features/cli-onboarding-and-local-hitl/05-evidence.md` (append/update evidence; never edit `04-contract.md`)

Explicitly forbidden in B1: `scripts/user-docs-onboarding-guard.mjs`,
`test/user-docs-onboarding-guard.test.mjs`, `test/skill-drift.test.mjs`,
`test/security-external-template.test.mjs`, `test/mcp-server.test.mjs`,
`test/mcp-external-template.test.mjs`, any other existing test file,
`package-lock.json`, `SKILL.md`, `docs/protocol.md`, `specs/features/onboarding-docs-and-packaging/`,
`specs/archive/`.

### 5.3 Slice B2 (24 paths: 5 new, 18 existing edits, 1 evidence-only)

> **Owner Gate 1 amendment (2026-12-20T23:26:38Z).** Owner approval
> `gate1_amend_pr33_b2_scope_v1` (`choice: approve_contract_amend_a`) added
> path 23, `test/cli-config-precedence.test.mjs`, scoped to the 2-line
> `MCP_TOOLS.length` 10->11 count/comment alignment only with zero production
> changes. `04-contract.md` itself is amended solely for this approved 1-file
> test-count alignment in PR #33; all other scope and contract terms remain
> unchanged.

New (5):
1. `src/mcp-wait.mjs`
2. `test/mcp-wait-for-decision.test.mjs`
3. `test/bridge-local-hitl.test.mjs`
4. `test/feishu-domain.test.mjs`
5. `test/local-hitl-loop.test.mjs`

Existing edits (18):
6. `src/config.mjs`
7. `src/sdk.mjs`
8. `src/bridge.mjs`
9. `src/hitl-callback.mjs`
10. `src/mcp-server.mjs`
11. `src/bridge-cli.mjs`
12. `src/decision-send.mjs`
13. `src/index.mjs`
14. `skills/agent-lark-ui/SKILL.md`
15. `README.md`
16. `docs/QUICKSTART.md`
17. `docs/INTEGRATIONS.md`
18. `docs/AGENT-ONBOARDING.md`
19. `docs/protocol.md`
20. `.env.example`
21. `test/mcp-server.test.mjs` (tool-count/name/title updates + new wait-tool coverage only)
22. `test/mcp-external-template.test.mjs` (tool-count/name parity only)
23. `test/cli-config-precedence.test.mjs` (2-line `MCP_TOOLS.length` 10->11 count/comment alignment only; zero production changes)

Evidence-only (1):
24. `specs/features/cli-onboarding-and-local-hitl/05-evidence.md` (evidence-only)

Explicitly forbidden in B2: `package.json`, `package-lock.json`,
`bin/*`, `scripts/user-docs-onboarding-guard.mjs`,
`test/user-docs-onboarding-guard.test.mjs`, `test/skill-drift.test.mjs`,
`test/security-external-template.test.mjs`, all other existing test files,
`skills/agent-lark-ui/references/*`, `specs/features/onboarding-docs-and-packaging/`,
`specs/archive/`.

> **Overlap note.** `src/config.mjs`, `src/mcp-server.mjs`,
> `src/decision-send.mjs`, `src/index.mjs`, `src/bridge-cli.mjs`, the four
> docs, `.env.example`, and `05-evidence.md` appear in both slice lists by
> design. Because B2 is prepared after B1 merges (or stacked on B1), B2's
> diff against its base must still be a subset of §5.3; no B1-only file may
> appear in a B2 diff, and no B2-only behavior may be backported into B1.

## 6. Verification plan

| ID | Gate | Command / check | Expected |
| --- | --- | --- | --- |
| V1 | Diff scope | `git diff --name-only origin/main...HEAD` (Phase 0) / slice base (B1/B2) | Phase 0 exactly the six §5.1 paths; slices subset of §5.2/§5.3 |
| V2 | Tests, UTC | `TZ=UTC npm test` | Phase 0: 1341/1341 pass, 0 fail; slices: 0 fail and reported higher totals |
| V3 | Tests, Asia/Shanghai | `TZ=Asia/Shanghai npm test` | Same pass/fail counts as V2; zero timezone flakiness |
| V4 | Docs guard | `npm run check:docs-onboarding` | exit 0, zero findings; guard/tests unmodified |
| V5 | Leaks guard | `npm run check:leaks` | exit 0, 0 findings |
| V6 | Packaging | `npm pack --dry-run --json` | version `0.9.1`; 0 `specs/` entries; `.env.example` included |
| V7 | Contract hash | `shasum -a 256 specs/features/cli-onboarding-and-local-hitl/04-contract.md` | Matches `05-evidence.md` §6; unchanged in slices |
| V8 | Registry hash | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` unchanged |
| V9 | PR state | `gh pr view`/API or git remote checks | Ready (non-draft), base `main`, head `feat/v1-wave2-cli-onboarding-local-hitl-spec`, state OPEN not merged |
| V10 | Slice unit/integration tests | `node --test` on new test files from `03-tasks.md` | All pass; cover every AC in §4, including sibling `[mcp_servers.<other>]` TOML preservation with canonical append and `MISSING_ENV_FILE` exit 2 |
| V11 | Tool-count lock updates | diff of `test/mcp-server.test.mjs` / `test/mcp-external-template.test.mjs` (B2) | Only allowed 10→11/name/title changes; B1 has no test edits |
| V12 | Secret/fs-mode/JSON checks | New tests scanning outputs for sentinel secrets, `stat` modes, snapshot dirs, JSON schema assertions | Zero secret appearances; `0600`/`0700`; zero unintended writes |
| V13 | End-to-end local loop | `node --test test/local-hitl-loop.test.mjs` (B2) | Zero-webhook loop passes, forward spy 0 calls, card patched |
| V14 | Compatibility locks | Existing config/bridge/callback/parser/MCP/security/skill/docs-guard tests | Pass unchanged except B2's two allowed tool-count test files |
| V15 | Static/package hygiene | neutral vocabulary scan over changed files; `node -e` package metadata checks; `wc -l SKILL.md`; bin mode/shebang checks | No forbidden vocabulary/markers; version/deps/bin-only change; SKILL 35–50 lines; bins executable |
| V16 | Evidence & review closure | Review `05-evidence.md` against actual command outputs and diff | Actual, not projected; hash, PR URL, commit, gate outputs recorded |

## 7. Guard and compatibility checks (explicit)

### 7.1 `scripts/user-docs-onboarding-guard.mjs` (Wave 1 docs guard)

- The guard is invoked by `npm run check:docs-onboarding` and checks rules
  R1–R7 over README, QUICKSTART, INTEGRATIONS, AGENT-ONBOARDING, permission
  JSONs and `package.json` (`scripts/user-docs-onboarding-guard.mjs:14-39`,
  constants at `:77-165`, rule wiring `:486+`). **Neither the guard nor its
  test file is edited in B1/B2** under this contract.
- B1/B2 doc edits must preserve:
  - `README_TOKENS` (including the six existing bin names, eight template
    names, doc links, 20 external-template tokens, `NUL/C0/DEL`,
    `--list-templates`, `--template-file`, `--templates-dir`,
    `AGENT_LARK_TEMPLATES_DIR`, `template_schema_version`, etc.);
  - `QUICKSTART_HEADINGS` in exact order: `## Prerequisites`,
    `## Install, upgrade, and uninstall`, `## Feishu app and permissions`,
    `## Create the .env file`, `## Offline verification (--dry-run)`,
    `## Send your first live Card 2.0`, `## Run the bridge`,
    `## Current limitations (v0.9.1)`, `## Troubleshooting`;
  - `LIMITATION_TOKENS` inside the limitations section of both README and
    QUICKSTART: `not yet published on the npm registry`, `v1.0.0`,
    `agent-lark-bridge`, `AGENT_WEBHOOK_URL`, `wait_for_decision`,
    `FEISHU_CHAT_ID`, `--chat-id`, `FEISHU_DOMAIN`, `open.feishu.cn`;
    keep them truthfully phrased after each slice (B1: B2 items remain
    limitations, FEISHU_CHAT_ID default noted accurately; B2: default bridge
    still needs webhook (`--local-hitl` + `wait_for_decision` opt-in),
    `FEISHU_DOMAIN` default `feishu`/`open.feishu.cn`, package still not on
    npm);
  - README `## Configuration` section invariant from
    `test/reply-card-consistency.test.mjs:1045-1058`: exact table row
    `AGENT_LARK_DEFAULT_TITLE` config-table row whose cells are
    `` `AGENT_LARK_DEFAULT_TITLE` `` and `Fallback reply title (default 通知).`
    (or a row starting with that variable and containing `通知`),
    never fenced, within the section starting at `## Configuration`;
  - `R3` command rules: no bare `node bin/...` in user docs, no bare
    `cp .env.example .env`, no clone-relative `--request examples/`/
    `--table examples/`, any `npm install agent-lark-ui` line must carry
    `v1.0.0`, tarball URL
    `https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz`
    must remain present, `AGENT_ENV_FILE` and `--env-file` must remain in
    both README and QUICKSTART;
  - `R4` hygiene: no forbidden repository markers, no personal home
    directory prefixes, no secret-like values; documented placeholders
    (`cli_xxxxxxxxxxxxxxxx`, `your_app_secret_here`, `oc_example_chat_001`,
    `/absolute/path/to/agent-lark-ui.env`) stay intact;
  - `R5`/`R6`/`R7`: `files` includes `.env.example`, no `specs` entry,
    semver version `0.9.1`, version tokens limited to `v0.9.1`/`v1.0.0`,
    `scripts["check:docs-onboarding"]` unchanged;
  - `test/user-docs-onboarding-guard.test.mjs:1374-1390` AGENT-ONBOARDING
    assertions: no case-insensitive `message id`; `request id` present; at
    least two dry-run heredoc blocks matching
    `/agent-lark-send --request - --dry-run --json <<'JSON'\r?\n\s*(\{[^\r\n]+\})\r?\n\s*JSON/g`;
    exact live line
    `/AGENT_ENV_FILE=\/absolute\/path\/to\/agent-lark-ui\.env agent-lark-send --request - --chat-id oc_example_chat_001 --json <<'JSON'/`;
    no bare `agent-lark-send --dry-run` before the heredoc; no added
    `node bin/`/clone-relative examples/registry-install patterns.
- Risk: B1 removes "cwd `.env` is not read" and "bridge/mcp don't accept
  `--env-file`" statements; these are NOT guard-locked tokens, only prose in
  the current docs, so truthful updates pass. B1/B2 limitation updates are
  the only guard-sensitive area and are handled by keeping all nine tokens
  present in the limitations sections per above. If a future reviewer
  requires removing a limitation token entirely, that is a contract revision
  (guard + fixture test sync), not a silent slice edit.

### 7.2 "check-skill-drift" clarification and skill/protocol locks

- There is **no** `scripts/check-skill-drift.mjs` in the repository. Skill
  drift is enforced by:
  - `test/skill-drift.test.mjs`: `skills/agent-lark-ui/SKILL.md` line count
    must be 35–50 (`:18-19`), must contain the required token list
    (`:21-49`, 28 tokens including template references and
    `--schema` flags), and every `references/<template>.json` and
    `references/blocks-schema.json` must deep-equal the runtime schema and
    byte-equal `JSON.stringify(schema, null, 2) + '\n'` (`:54-106`).
  - `test/security-external-template.test.mjs:512-600` checks SKILL.md
    lines 35–50 and required tokens (`--template-file`, `--templates-dir`,
    `AGENT_LARK_TEMPLATES_DIR`, `TEMPLATE_NAME_CONFLICT`, etc.), README
    tokens and `NUL/C0/DEL`/`NUL/C0/C1`, protocol token list, package
    metadata, and the `bin/agent-lark-mcp.mjs` literal
    `/process\.exitCode = await runMcpStdio\(\);/` plus absence of
    `templateFile`/`templatesDir`.
- B1 leaves `SKILL.md`, references, and protocol untouched. B2 edits only
  `SKILL.md` (keeping 35–50 lines, all required tokens, references
  unchanged) and `docs/protocol.md` additively (keeping all security-test
  tokens); it does not touch `test/skill-drift.test.mjs`.

### 7.3 MCP tool-surface locks

- B1 keeps exactly 10 tools; `test/mcp-server.test.mjs` tool-list/count
  assertions and `test/mcp-external-template.test.mjs` remain untouched.
- B2 adds `wait_for_decision` (11 tools) and updates only the count/name
  assertions listed in `02-design.md` §11 (`test/mcp-server.test.mjs:72-125,
  492, 565-572, 1096-1118, 1551`; `test/mcp-external-template.test.mjs:605-632`).
- `SEND_DECISION_CARD_SCHEMA` properties (`allowed_approvers`, `chat_id`,
  `composer_adapter_name`, `dry_run`, `input`, `layout_hint`, `request`,
  `store_path`, `template`) remain exactly as asserted by
  `test/mcp-server.test.mjs:1530-1550`; chat-id defaulting is runtime-only.
- `MCP_SERVER_VERSION` remains `'0.9.1'`; initialize instruction existing
  substrings (`mark_decision_applied`, `mark_decision_failed`,
  `get_decision_status`, `/not execution success/i`) remain.

### 7.4 Other existing-test locks

- `test/config.test.mjs` precedence/legacy cases (`:74-103`), redaction, and
  requireWebhook tests remain green; new env order adds `cwd/.env` and
  accepts `cwd` injection; existing fixture roots have no interfering `.env`.
- `test/bridge.test.mjs:445-503` fake SDK has `Domain:{Feishu:0}`; domain
  helper must not read `Domain.Lark` unless configured `'lark'`; default
  wiring/domain/behavior unchanged.
- Parser direct-call error tests (`test/reply.test.mjs:83-93`,
  `test/table-send.test.mjs:196-212`, `test/image-send.test.mjs:117-155`,
  decision-send tests) stay green because defaults are applied only in
  `main` via optional parser parameter; single-arg calls unchanged.
- `test/user-docs-onboarding-guard.test.mjs:1225-1240` repository metadata
  assertions: version `0.9.1`, `.env.example` in `files`, no `specs`,
  guard script wiring, dependencies frozen, `pkg.bin['agent-lark-send']`
  intact; adding `agent-lark-ui` bin key is allowed (not an exact-map
  assertion).
- `test/examples.test.mjs` existing `--help` behavior unchanged for
  send/reply/table/image.

## 8. Task order and dependencies

1. **Phase 0 (complete in this deliverable)**: author six capsule files,
   verify gates V1–V9/V15/V16, commit, push, open Ready PR, record evidence.
2. **Slice B1** (after Gate 1 approval): S1-T1 → S1-T2 → S1-T3 → S1-T4 →
   S1-T5 → S1-T6 → S1-T7 → S1-T8 → S1-T9 → S1-T10. T1–T4 establish shared
   meta/config resolution tested first; T5/T6/T7 build commands on it;
   T8 wires the unified bin/dispatcher and package metadata; T9 syncs docs;
   T10 verifies and opens the B1 PR.
3. **Slice B2** (after B1 merge or approved stack): S2-T1 → S2-T2 → S2-T3 →
   S2-T4 → S2-T5 → S2-T6 → S2-T7 → S2-T8 → S2-T9. T1 domain and T2 pure
   wait module can be developed in parallel logically but tests must precede
   implementation; T3 integrates wait tool + test updates; T4/T5/T6 build
   local-hitl config/callback/bridge; T7 proves the zero-webhook loop; T8
   syncs skill/docs; T9 verifies and opens the B2 PR.

## 9. Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| Docs guard fails after removing stale "cwd not read"/"does not parse argv"/limitation claims | Keep guard/tests unchanged; audit every locked token/heading/limitation token against `02-design.md` §12 before commit; run guard + guard/security tests in each slice; preserve AGENT-ONBOARDING exact command patterns |
| MCP tool-count tests fail when adding `wait_for_decision` | Only B2 adds the tool; update exactly the two test files/lines listed; foreign-template parity test proves both servers still match; B1 keeps 10 |
| `bin/agent-lark-mcp.mjs` refactor breaks security regex or stdio behavior | Keep exact `process.exitCode = await runMcpStdio();` literal on zero-arg path; no `templateFile`/`templatesDir`; run real stdio spawn test |
| Env-order change breaks legacy tests/users | Preserve `FEISHU_BRIDGE_ENV_FILE` and package-root fallback; inject `cwd`; keep process env override; run existing config tests unchanged |
| Store resolution changes break MCP/CLI explicit handling or credential-free reads | Single pure helper; explicit `--store`/`store_path`/programmatic `storePath` highest; no `loadConfig` in helper; credentials never required; existing fallback tests |
| Chat-id fallback changes parser errors or MCP schema | Fallback only in `main`/runtime with optional parser param; single-arg parser calls unchanged; `send_decision_card` schema untouched; explicit wins; dry-run/message-id cases specified |
| `wait_for_decision` blocks MCP stdio line loop | Bounded max 600 s (default 30 s), documented sequential loop, short-timeout guidance, injectable clock/sleep, no concurrent rework |
| Local-hitl weakens callback security or changes default bridge behavior | Local branch placed strictly after existing gates/lease; `localHitl` false default preserves callback path/ordering/retry/rollback/outbox/forwarding/timers/requests/connected-log behavior (only additive sanitized startup fields `local_hitl`/`feishu_domain` and the non-local missing-webhook hint differ); dedicated gate-preservation matrix tests; outbox/forward spies assert zero local enqueues/forwards |
| TOML editing without dependency corrupts Codex config | Key-path-aware line scanner decoding bare/basic-quoted/literal-quoted headers and dotted/inline assignments; canonical bare block only; only container `['mcp_servers']`/target `['mcp_servers','agent-lark-ui']` non-canonical equivalents fail closed even with `--force`; sibling `[mcp_servers.<other>]` tables/dotted keys byte-preserved and canonical block appended; conflict fail-closed + `--force`; backup; tests cover comments/sibling/quoted-dotted-inline variants/idempotency |
| Secret leakage in new CLI outputs or `--live` probe | Presence-only doctor; init atomic `0600`/no-echo; setup writes only env path; sanitization + sentinel-secret tests across modes; check:leaks gate |
| DNS/network/credential dependency in wait tool | Pure local store reads only; empty-env/no-SDK tests; fetch spy asserting no calls; missing store returns not-found without creating files |
| Workspace/global-state violation or version/dependency drift | Run every gate on final committed tree; verify `git diff --name-only` against closed scopes; check package metadata/deps/lock; check registry hash; never edit outside worktree |

## 10. Non-negotiables

1. Phase 0 writes exactly six files under
   `specs/features/cli-onboarding-and-local-hitl/`; zero edits elsewhere;
   branch from `origin/main` at `e448d16ac10173f405f8d363e15381a0baa1e629`;
   Ready non-draft PR against `main`; **never merge**.
2. `package.json#version` stays `0.9.1`; no new runtime dependencies; no
   `package-lock.json` change; only B1 adds the one `agent-lark-ui` `bin`
   key.
3. Zero secret values/leaks, zero forbidden repository markers, zero
   personal home-directory paths, and zero non-technical product/business
   vocabulary in capsule files, commits, docs, or PR body.
4. Closed allowed write scopes per §5 are absolute; `04-contract.md` is
   frozen once Gate 1 approves; evidence updates only in `05-evidence.md`.
5. All existing callback security gates remain in force; local-hitl is
   opt-in and default webhook behavior stays unchanged; no tool/schema
   regression.
6. Wave 1 docs guard, skill drift locks, MCP tool-count/schema locks,
   security tests, and parser/config/bridge defaults remain green in every
   phase/slice.
7. All gates must run on the final committed tree and their actual outputs
   recorded; never claim a passing gate without running it; do not start
   unrelated work after completion.
8. Zero mutations outside the worktree; global LoopX registry hash stays
   `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`.
