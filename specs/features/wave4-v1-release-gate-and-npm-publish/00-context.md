# 00 — Context & Problem Framing

- **Feature**: `wave4-v1-release-gate-and-npm-publish` (Wave 4, Item #66 — v1.0.0 Release Gate & First npm publish, Slice C C1–C10)
- **Repository**: `JustinIanAI/agent-lark-ui`
- **Base commit**: `2453be2e38435d1611daec7ff0c84590404a71ae` (`origin/main`, post-PR #41, `v0.9.2`)
- **Spec branch**: `JustinIanAI/wave4-v1-phase0-contract`
- **Phase**: Phase 0 — Contract Capsule (DRAFT; Gate 1 review and decision checkpoint pending)
- **Date**: 2026-12-21
- **Revision**: Round 2 (Round 1 independent review fixes)
- **Direction**: Wave 4 — promote `v0.9.2` to `v1.0.0` through a complete release gate:
  (1) package metadata and tarball hygiene guards, (2) single-source version consistency
  from `0.9.2` to `1.0.0`, (3) user documentation and anti-drift gates for the
  published-on-npm era, (4) clean isolated `/tmp` tarball install E2E, (5) offline
  tarball smoke verification with network blocked, (6) isolated CLI onboarding E2E,
  (7) MCP stdio E2E against the installed package, (8) isolated `CODEX_HOME` local
  Codex CLI MCP smoke, (9) owner live Feishu tenant sign-off, and (10) a zero host
  pollution gate; followed by a release and first `npm publish` gate under Human
  Gate 2 and `bot:发版运维官` execution.

> **Phase 0 boundary.** This capsule is specification only. It adds exactly six
> documents under `specs/features/wave4-v1-release-gate-and-npm-publish/` and
> changes zero source, test, script, packaging, lockfile, version, or user-doc
> files. `package.json#version` and `package-lock.json` stay frozen at `0.9.2`.
> Runtime dependencies stay frozen to `@larksuiteoapi/node-sdk` only; there are
> no devDependencies. It does not merge any PR, does not tag or publish, does not
> write `.loopx/registry.json` or `~/.loopx/registry.global.json`, and does not
> self-approve Gate 1 or Gate 2. Wave 3.6 (`INB-001`, `INB-002`, `INB-003`) is
> deferred by default and is an explicit Gate 1 Decision Checkpoint in
> `01-decisions.md` (`ADR-W4-014`) and `04-contract.md` (`REQ-W4-028`).

## 1. Why Wave 4 exists

`v0.9.2` (base `2453be2`) is feature-complete for the `v1.0.0` runtime: eight
built-in decision templates, Card 2.0 composition and L4 pipeline, Wave 3.5
`review_rounds[]` aggregation / `LOW_SIGNAL_SUMMARY` / header `intent` /
button attenuation / canonical store resolution with readback, durable inbound
Pull/Ack, unified CLI (`init`, `doctor`, `setup`, `send`, `reply`, `inbox`,
`bridge`, `mcp`), and a 14-tool MCP stdio server. What remains before a first
`npm publish` is not a new feature slice; it is a release gate. The baseline
leaves ten concrete release-readiness gaps:

1. **Package metadata and tarball hygiene are asserted only by incidental test
   fixtures.** `test/cli-unified.test.mjs` pins `PKG.scripts`, `PKG.files`,
   `PKG.version === '0.9.2'`, and README tokens, but there is no dedicated
   guard that validates the full publish metadata (`repository`, `homepage`,
   `bugs`, `license`, `engines`, `exports`, `bin` 7 entries, `keywords`, no
   `private`, no `publishConfig`, dependency freeze) and the `npm pack`
   manifest allowlist (required entries present, forbidden `test/`, `specs/`,
   `scripts/`, `.env`, `.runtime/`, `.loopx/`, secrets absent, size ceilings).
2. **Version has two independent literals and vulnerable surfaces.**
   `package.json#version` and `package-lock.json` root versions are `0.9.2`;
   `src/mcp-server.mjs:140` exports `MCP_SERVER_VERSION = '0.9.2'` as a
   separate literal. Seven test files contain 17 literal occurrences of
   `0.9.2` in assertions or fixtures. There is no single version-consistency guard that fails closed
   when package, lockfile, MCP constant, all seven bin `--version` outputs,
   MCP `initialize.serverInfo.version`, HTTP `User-Agent`, CHANGELOG, release
   notes, and user docs drift apart.
3. **User docs and the onboarding guard still describe the unpublished
   `v0.9.2` era.** `README.md` has `## Install (before v1.0.0)` and
   `## What ships in v0.9.2`; `docs/QUICKSTART.md`,
   `docs/INTEGRATIONS.md`, and `docs/AGENT-ONBOARDING.md` say the package is
   `not yet published on the npm registry` and point at the `v0.9.2` tag
   tarball. `scripts/user-docs-onboarding-guard.mjs` hard-codes that era:
   `QUICKSTART_HEADINGS` and `LIMITATIONS_HEADING` use
   `## Current limitations (v0.9.1)`, `LIMITATION_TOKENS` requires the
   unpublished phrase and `v1.0.0` future tense, `ONBOARDING_PHRASES` also
   requires the unpublished phrase, `REGISTRY_INSTALL_PATTERN` only accepts
   a registry line annotated with `v1.0.0`, and version allowlisting is
   ``new Set([`v${version}`, 'v1.0.0'])``. Left unchanged, the guard blocks
   the published docs while also letting stale unpublished wording ship.
4. **There is no clean-room tarball install proof.** `npm pack --dry-run`
   was verified at baseline (115 entries, `v0.9.2`, zero `specs/`, `test/`,
   `scripts/`), but no gate packs a real `.tgz`, installs it into a fresh
   `/tmp` prefix isolated from the repository and its `node_modules`, and
   proves all seven declared bins resolve and print the package version.
5. **There is no offline tarball smoke.** Nothing proves the installed
   package's local-only surfaces (CLI help, template dry-run rendering,
   structured validation errors, local `HitlRequestStore` readback) work
   with the network blocked and with zero Feishu credentials.
6. **CLI onboarding is tested in-process only.** `test/cli-onboarding.test.mjs`
   and `test/cli-setup.test.mjs` call `runDoctor`/`runInit`/`runSetup` in
   process with fake streams. No E2E spawns the installed `agent-lark-ui`
   binary against isolated temp directories and proves: `doctor` presence-only
   with zero secret echo, `init` file mode `0600` / parent `0700` and
   `ENV_FILE_EXISTS` refusal, and `setup --client codex|claude|cursor
   --install-skill` idempotency (second run `already_configured`,
   byte-identical, mtime unchanged, dry-run writes nothing).
7. **MCP stdio is not exercised over a real pipe against the installed
   package.** In-process `createMcpServer` tests cover the 14 tools, but no
   gate spawns installed `agent-lark-mcp`, drives newline-delimited JSON-RPC
   over stdin/stdout, checks `initialize.serverInfo.version`, `tools/list`
   schema completeness, deterministic local tool calls, `wait_for_decision`
   timeout contract, `get_decision_metrics` against an isolated store, and
   the three inbound inbox tools including `INBOX_NOT_CONFIGURED`.
8. **No isolated Codex CLI MCP smoke exists.** `agent-lark-ui setup --client
   codex` writes `$CODEX_HOME/config.toml` (`[mcp_servers.agent-lark-ui]`),
   and the local Codex CLI exposes `codex mcp list --json` and
   `codex mcp get agent-lark-ui --json`, but no gate runs setup into a
   throwaway `CODEX_HOME` and reads the server back through the Codex CLI
   without touching the host `~/.codex`, and there is no deterministic
   skip/require rule when the Codex binary is absent in CI.
9. **Owner live Feishu tenant sign-off is not a formal gate.** Card 2.0 live
   delivery, interactive callback zero `200672`, Wave 3.5 `pr-review` card
   fidelity plus built-in store readback, and busy-period Pull drain
   zero-loss via `agent-lark-ui inbox pull|ack` and the MCP inbound tools
   need an owner-executed, sanitized-evidence sign-off on an immutable
   release tarball before publish. `docs/releases/v1.0.0.md` must be
   excluded from the packed tarball so the sign-off evidence commit does
   not change the published artifact bytes.
10. **There is no host pollution proof.** No gate snapshots and proves that
    the automated E2E never reads, creates, or modifies `~/.codex`,
    `~/.claude`, `~/.cursor`, a live Feishu `.env`, the live HITL store,
    host service-manager plists (`~/Library/LaunchAgents`,
    the macOS system daemon plist directory under `~/Library`, `~/.config/systemd/user`), or the LoopX
    registry files.

The release gate must also produce and enforce the release artifacts:
strict **Why → What** `CHANGELOG.md`, `docs/releases/v1.0.0.md` (release
summary, C1–C10 evidence matrix, dual-TZ test results, tarball manifest,
upgrade notes from `v0.9.2`), a `docs/release-process.md` with the
`npm publish --dry-run` pre-flight checklist and rollback/deprecation
protocol, and a strict Human Gate 2 / `bot:发版运维官` execution boundary.

## 2. Grounded baseline map (read from `origin/main` at `2453be2`)

| Area | Current source (verified) | Relevant baseline facts |
| --- | --- | --- |
| Package manifest | `package.json` | `name: agent-lark-ui`, `version: 0.9.2`, `type: module`, `license: MIT`, `author: JustinIanAI`, `repository`/`homepage`/`bugs` point at `github.com/JustinIanAI/agent-lark-ui`, 11 `keywords`, `engines.node: >=22.0.0`; no `private`, no `publishConfig`; runtime dependency only `@larksuiteoapi/node-sdk ^1.46.0`; no devDependencies. |
| Package entry contract | `package.json` | `files: ["src","bin","docs","examples","skills","CHANGELOG.md","README.md","LICENSE",".env.example"]` (9 entries at baseline; Wave 4 Phase 1 appends `"!docs/releases/v1.0.0.md"` as the 10th entry so C9 release-note evidence edits never alter tarball bytes; npm `files` negation verified by a throwaway-package probe); `exports: {".":"./src/index.mjs","./adapters/orca-inbound":"./src/adapters/orca-inbound.mjs"}`; `bin` has 7 entries (all mode 0755, shebang `#!/usr/bin/env -S node --`): `agent-lark-ui` → `bin/agent-lark-ui.mjs`, `agent-lark-send`, `agent-lark-reply`, `agent-lark-bridge`, `agent-lark-image`, `agent-lark-table`, `agent-lark-mcp` (the last six use `./bin/...`). |
| Package scripts | `package.json` | `test`: `node --test test/*.test.mjs`; `check:leaks`: `node scripts/check-leaks.mjs`; `check:docs-onboarding`: `node scripts/user-docs-onboarding-guard.mjs`; `send`: `node bin/agent-lark-send.mjs`; `reply`: `node bin/agent-lark-reply.mjs`; `table`: `node bin/agent-lark-table.mjs`; `start`: `node bin/agent-lark-bridge.mjs`. No `check:version`, `check:tarball`, `check:links`, or `gate:release`. |
| Lockfile | `package-lock.json` | `lockfileVersion: 3`; root `version` and `packages[""].version` are both `0.9.2`; root `packages[""].bin` mirrors the 7 bins; only dependency tree entry is `@larksuiteoapi/node-sdk`. |
| Version readers / bins | `src/cli-meta.mjs`, `bin/*.mjs` | Binaries dynamically read `package.json` via `readPackageVersion`, `isSoleVersionFlag`, `writeVersion`; `agent-lark-send/reply/image/table` handle `--version`/`-v` in the bin; `agent-lark-bridge` delegates `runBridgeCli`; `agent-lark-mcp` delegates `runMcpStdio`/`handleMcpCli`; `agent-lark-ui` delegates `runAgentLarkUi`. |
| MCP version literal | `src/mcp-server.mjs:140` | `export const MCP_SERVER_VERSION = '0.9.2'` is an independent literal. `initialize` returns `serverInfo: { name: MCP_SERVER_NAME ('agent-lark-ui'), version: MCP_SERVER_VERSION }`, echoes `protocolVersion` (default `2024-11-05`), `capabilities: { tools: { listChanged: false } }`. Phase 1 must update this literal and a guard must lock it to `package.json#version`. |
| HTTP `User-Agent` | `src/adapters/webhook.mjs:415` | `user-agent: \`agent-lark-ui/${readPackageVersion({ packageRoot })}\`` — already dynamic, no literal; guard proves it stays derived from `package.json`. |
| Version literals in tests | seven test files, 17 literal occurrences (verified; `grep -RIno '0\\.9\\.2' test` = 17) | `test/cli-unified.test.mjs:75,206,256` (3); `test/mcp-inbound-inbox.test.mjs:119` (1); `test/cli-config-precedence.test.mjs:310` (1); `test/user-docs-onboarding-guard.test.mjs:1100,1109,1117,1225,1227` (5); `test/cli-setup.test.mjs:47` (1); `test/cli-onboarding.test.mjs:43,139` (2); `test/security-external-template.test.mjs:498,509,510,511` (4). `test/cli-unified.test.mjs` also asserts exact `PKG.scripts`, exact `PKG.files`, all 7 bins, and README/QUICKSTART/INTEGRATIONS/AGENT-ONBOARDING tarball URLs for `PKG.version`. |
| History allowed to keep old versions | `CHANGELOG.md`, `docs/releases/v0.6.0.md` … `v0.9.2.md`, `specs/archive/**`, `specs/features/wave3-5-*` | Historical sections must stay untouched by the version bump; the consistency guard excludes these paths from stale-version findings. |
| Leak guard | `scripts/check-leaks.mjs` | Zero-dep ESM; forbidden patterns composed from fragments (real chat/user id fragments, personal username, host home prefix, one legacy product name, one host service-manager keyword, and one host process suffix); skips `.env.example`; scans tracked + untracked files; flags tracked `.env*`/`.runtime`; exit 1 on findings; baseline output `check:leaks passed: 285 files scanned, 285 tracked, 0 findings`. Capsule prose must avoid those literals. |
| Onboarding docs guard | `scripts/user-docs-onboarding-guard.mjs` | 910 lines, zero-dep (only `node:fs/path/url/process`), exports `RULES` (22 baseline rules R1–R7: `R1_FILE_MISSING`, `R1_JSON_INVALID`, `R1_SCHEMA`, `R1_SCOPE_SET`, `R2_TERM_MISSING`, `R2_TOKEN_MISSING`, `R2_HEADING_ORDER`, `R2_CONFIG_TABLE`, `R2_FORBIDDEN_TOKEN`, `R2_LIMITATIONS_MISSING`, `R3_NODE_BIN`, `R3_CP_ENV`, `R3_SAMPLE_PATH`, `R3_REGISTRY_INSTALL`, `R3_TARBALL_URL`, `R3_ENV_FLAG`, `R4_FORBIDDEN`, `R4_HOME_PATH`, `R4_SECRET`, `R5_PACKAGING`, `R6_VERSION_DRIFT`, `R7_NPM_SCRIPT`), `runGuard({ root })`, CLI `--root/--json/--help`, exit 0/1/2. R1 checks 7 files: `package.json`, `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`, `docs/permissions/feishu-minimal-send.json`, `docs/permissions/feishu-full-bridge.json`. R5 requires `.env.example` in `files` and no `specs/`. R7 requires `scripts["check:docs-onboarding"]` exact string. Heading/limitations failures emit `R2_LIMITATIONS_MISSING` (there is no separate heading rule ID); stale-version failures emit `R6_VERSION_DRIFT`. Baseline 0.9.2-era constants include `QUICKSTART_HEADINGS` with `## Current limitations (v0.9.1)`, `LIMITATIONS_HEADING = '## Current limitations (v0.9.1)'`, `LIMITATION_TOKENS = ['not yet published on the npm registry','v1.0.0','agent-lark-bridge','AGENT_WEBHOOK_URL','wait_for_decision','FEISHU_CHAT_ID','--chat-id','FEISHU_DOMAIN','open.feishu.cn']`, `ONBOARDING_PHRASES = ['never echo','explicit confirmation','not yet published on the npm registry','v1.0.0','FEISHU_DOMAIN']`, `REGISTRY_INSTALL_PATTERN = /\\bnpm\\s+install\\s+(?:-g\\s+)?agent-lark-ui\\b/` with a line accepted only when it contains `v1.0.0`, version allowlist ``new Set([`v${version}`, 'v1.0.0'])``, and `TARBALL_BASE = 'https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v'`. Wave 4 adds `R2_UNPUBLISHED_CLAIM` to `RULES` (23 rules total). |
| User docs baseline | `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`, `skills/agent-lark-ui/SKILL.md` | README headings `## Install (before v1.0.0)`, `## What ships in v0.9.2`, `## Current limitations (v0.9.2)`; unpublished wording and `v0.9.2` tarball commands at README:16,18,23,39,45,148,156,162,169,178,509,513; QUICKSTART:23,28,34,41,328,387,421,425,456; INTEGRATIONS:12,38,90,98,115,128,157,237,364; AGENT-ONBOARDING:10,22,57,75,157,198,203. `SKILL.md`, `docs/protocol.md`, and `docs/card-previews.md` contain zero `0.9.2` literals. 36 relative markdown links across 7 user docs; 0 broken at baseline. README has 0 matches for `ADR-`, `REQ-`, `specs/`, `LoopX`, `Phase 0`, `Gate 1`, `W35-`. |
| Release notes / changelog | `docs/releases/v0.9.2.md`, `CHANGELOG.md` | Release notes structure: title, Release date, Base commit provenance, `## Why this release exists`, release scope PR table, Highlights by wave, Compatibility notes, Upgrade notes numbered, Verification list, final no-secrets note. CHANGELOG intro: each release leads with **Why** and **What**; `## Unreleased`, then `## [0.9.2] - 2026-12-21` with `**本次发版的主要目的（Why）。**` and `### 目的 → 基于该目的修改了什么（What）`. No `docs/releases/v1.0.0.md` yet. |
| CLI onboarding | `src/cli.mjs`, `src/cli-init.mjs`, `src/cli-doctor.mjs`, `src/cli-setup.mjs` | `agent-lark-ui` subcommands `init`, `doctor`, `setup`, `send`, `reply`, `inbox`, `bridge`, `mcp`, `help`; global `--env-file`. With an explicit missing `--env-file`, `agent-lark-ui doctor --env-file <missing> --json` catches `ConfigError` before checks and exits `2` with empty stdout and one human stderr line `agent-lark-ui doctor: Env file not found: <path>` (no JSON). With an existing env file, `doctor --json` returns JSON `{ok,version,env_file,store_path,checks}` with checks in order: `node_version`, `package_version`, `env_file`, `app_id`, `app_secret`, `chat_id_default`, `hitl_store`, `store_writable`, `webhook_url` (+ `token_probe` only with `--live`); an existing empty env file exits `1` with `ok:false` and `app_id`/`app_secret` fail; a configured sentinel env exits `0`; `store_writable` only calls `accessSync` on the nearest existing ancestor (zero writes); exit 0 if no `fail` else 1. `init` writes atomically `0600` in a `0700` dir, refuses existing target without `--force` with `ENV_FILE_EXISTS` (JSON, exit 1), supports `--dry-run`, never echoes the secret. `setup --client codex|claude|cursor` requires `--client`, defaults `--command` to `path.resolve(packageRoot, 'bin', 'agent-lark-mcp.mjs')`, writes canonical `[mcp_servers.agent-lark-ui]` TOML (codex) or `mcpServers["agent-lark-ui"]` JSON (claude/cursor) with `command`, `args: []`, `env: { AGENT_ENV_FILE }`, mode `0600`, returns JSON `{ ok, client, status, dry_run, config_path, config_changed, backup_path, skill_path, skill_files, mcp_command }`; second run status `already_configured`; `--install-skill` copies `SKILL.md` plus sorted `references/*.json` to `$CODEX_HOME/skills/agent-lark-ui`, `~/.claude/skills/agent-lark-ui`, or `~/.cursor/skills/agent-lark-ui` with dir mode `0700`. |
| Inbox CLI | `src/cli-inbox.mjs` | `agent-lark-ui inbox pull [--chat-id <id>] [--peek|--claim] [--limit <n>] [--json] [--env-file <path>]` (default peek, read-only; peek 1..500 default 50; claim 1..50 default 1); `inbox ack --message-id <id>... [--lease-id <lease_id>] [--json]` (1..500 ids, idempotent lease-fenced); env `AGENT_LARK_INBOUND_INBOX_DIR`; missing config exit 2 `INBOX_NOT_CONFIGURED`. |
| Send/reply/table/image CLI | `src/decision-send.mjs`, `src/reply.mjs`, `src/table-send.mjs`, `src/image-send.mjs` | `agent-lark-send`: `--request <path|->` (not required with `--schema`, `--blocks-schema`, `--list-templates`, lifecycle flags), `--template <name>`, `--dry-run`, `--json`, `--list-templates`, `--schema`, `--blocks-schema`, `--store <path>`, `--env-file <path>`, `--metrics`, `--outbox-status`. Observed CLI output shapes: `--list-templates --json` → `{ok:true,templates:[8 names]}`; `--template <name> --schema` → `{template,schema_version:'1.0',json_schema,minimal_example}` with no `ok` envelope; `--blocks-schema` → bare JSON Schema `{$schema,$id,title,description,type:'array',maxItems,items,$defs}` with no `ok` envelope; template dry-run (`--template <name> --request <example> --dry-run --json`) → `{ok:true,dry_run:true,request_id,card_schema:'2.0',template,blocks,card}` with `card.schema:'2.0'` and no `message_id`; invalid template input returns exit `2`, stdout `{ok:false,code:'MISSING_REQUIRED_EVIDENCE',template,missing:[{field,why,hint}]}`, stderr one human line; raw invalid `DecisionRequest` returns exit `2` stderr only (no JSON). `examples/release-approval-request.json` is template input and requires `--template release-approval`. `agent-lark-reply --format card --title ... --text ... --dry-run --json` → `{ok:true,dry_run:true,target:null,format:'card',chunks,warnings,card_schema:'2.0',payloads:[{msg_type:'interactive',content:'<Card 2.0 JSON string>'}]}`. `agent-lark-table --table examples/table-native-metrics.json --dry-run --json` → `{ok:true,dry_run:true,mode:'native_table',requested_mode:'auto',table,target:null,card_schema:'2.0',card,message}`. `agent-lark-image`: `--image <path>`, requires `--chat-id` or `--message-id` even with `--dry-run` (documented limitation); not used in C5. |
| MCP server | `src/mcp-server.mjs`, `src/mcp-wait.mjs`, `src/mcp-cli.mjs` | Newline-delimited JSON-RPC 2.0 over stdio; methods `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`. 14 tools exactly: `list_decision_templates`, `get_decision_template_schema`, `get_ui_blocks_schema`, `send_decision_card`, `invalidate_decision_card`, `cancel_decision_card`, `mark_decision_applied`, `mark_decision_failed`, `get_decision_status`, `get_decision_metrics`, `wait_for_decision`, `peek_inbound_inbox`, `claim_inbound_batch`, `ack_inbound_messages`. `toolResult(payload)` returns `{ content: [{ type:'text', text: JSON.stringify(payload) }], structuredContent: payload, isError: payload?.ok === false }`. `list_decision_templates` → `{ ok:true, templates }` (8 built-ins); `get_decision_template_schema` → `{ ok:true, ...schema }` or `{ ok:false, code:'UNKNOWN_TEMPLATE', available_templates }`; `get_ui_blocks_schema` → `{ ok:true, blocks_schema }`; `send_decision_card` dry-run → `{ ok:true, dry_run:true, template, request_id, card_schema:'2.0', request, card, blocks?, warnings? }`; `get_decision_metrics` → `{ tool:'get_decision_metrics', counts_by_state, closed_loop_rate, response_latency_ms, execution_latency_ms, outbox, unauthorized_attempts, ... }`; invalid `since` → `{ ok:false, code:'INVALID_TOOL_ARGUMENTS', tool, errors }` before any write. `wait_for_decision` timeout → `{ ok:true, timed_out:true, code:'TIMEOUT', found, ... }`; missing → `{ ok:false, code:'NOT_FOUND', found:false, timed_out:false, ... }`; resolved seed returns `{ok:true,found:true,timed_out:false,status:'resolved',decision_resolved:true,resolution:{choice_id:'approve',...},...}`. `send_decision_card` validation of invalid template input returns `{ok:false,code:'MISSING_REQUIRED_EVIDENCE',template,missing:[{field,why,hint}]}` with `isError:true`; canonical input property is `input` (`request` is an alias only). Inbox tools missing config → `{ ok:false, code:'INBOX_NOT_CONFIGURED', tool, message }` with zero writes; configured peek → `{ ok:true, configured:true, mode:'peek', batches, total_batches, truncated }` with batch fields `chat_id,batch_id,state,claimable,message_ids,message_count,records`; claim → `{ ok:true, configured:true, mode:'claim', batches, claimed_count }` with batch fields `chat_id,batch_id,lease_id,lease_expires_at,records`; ack → envelope `{ok,acked,already_acked,received,in_flight,dead_letter,unknown,errors}` + `{ mode:'ack', configured:true }`. Records seeded with distinct chat ids (`oc_gate_sentinel_0001`, `oc_gate_sentinel_0002`) and completed enrichment form two claimable groups; wrong lease on an `in_flight` record returns `INBOX_LEASE_MISMATCH` and leaves state unchanged; re-ack of an `acked` record returns `already_acked` without lease validation. |
| Public API exports | `src/index.mjs` | Exports include `HitlRequestStore`, `HitlStoreError`, `STORE_VERSION` (2), `MCP_SERVER_NAME`, `MCP_SERVER_VERSION`, `MCP_TOOLS`, `createMcpServer`, `runMcpStdio`, `waitForDecision`, `computeDecisionMetrics`, `createInboundInbox`, `createConfiguredInbox`, `peekInboundQueue`, `claimInboundQueue`, `ackInboundQueue`, `createOutboxStore`, `BLOCKS_SCHEMA`, `validateBlocks`, `FEISHU_CARD_V2_PROFILE`, `INTENT_KINDS`, `headerTemplateForIntent`. |
| Bundled skill | `skills/agent-lark-ui/SKILL.md`, `references/*.json` | 10 files: `SKILL.md` (49 lines; `test/skill-drift.test.mjs` locks 35–50 lines and required tokens) plus 9 references (8 template schemas + `blocks-schema.json`) deep-equal to runtime schemas. Zero `0.9.2` literals. |
| Docs set | `docs/**` | `docs/AGENT-ONBOARDING.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/protocol.md`, `docs/card-previews.md`, `docs/permissions/*.json` (2), `docs/releases/v0.6.0.md`–`v0.9.2.md` (8). `docs/middleware-architecture-and-v1-roadmap.md` does **not** exist in the working tree, `origin/main`, or any git history (`git log --all -- docs/middleware-architecture-and-v1-roadmap.md` empty). |
| Examples | `examples/` | 17 files: 14 JSON requests/tables (`pr-review-request.json`, `release-approval-request.json`, `table-native-metrics.json`, `table-wide-matrix.json`, `table-long-comparison.json`, etc.) plus `reply-card2-markdown.md`; all packed in the tarball. |
| Environment template | `.env.example` | 177 lines documenting credentials, webhook, local HITL, `FEISHU_DOMAIN`, access control, reactions, logging, paths (`AGENT_ENV_FILE`, `AGENT_HITL_STORE`), default chat, media, durable inbox (`AGENT_LARK_INBOUND_INBOX_DIR`, batch/root, coalesce, ack timeout, max retries, sweep, retention). Included in `files`; skipped by `check-leaks`. |
| Repository automation | `.gitignore`, repo root | No `.github/` workflows exist at baseline; `.gitignore` ignores `/.loopx/`, `.env`, `.env.*` (except `.env.example`), `.runtime/`, logs. Release gate must be local/CI-agnostic Node scripts run through npm scripts, not GitHub Actions. |
| Baseline verification | actual commands run at `2453be2` in this worktree | `TZ=UTC npm test`: 1661 tests, 1661 pass, 0 fail. `TZ=Asia/Shanghai npm test`: 1661 pass, 0 fail. `npm run check:docs-onboarding`: `docs-onboarding-guard: OK`. `npm run check:leaks`: 285 files scanned, 285 tracked, 0 findings. `npm pack --dry-run --json`: `agent-lark-ui@0.9.2`, `agent-lark-ui-0.9.2.tgz`, 115 entries, packed 591451 bytes, unpacked 2442693 bytes, shasum `690f992d7584ecddb3ed75d4a31ed9d7e15c6ede`, zero `specs/`/`test/`/`scripts/` entries. |

## 3. What Wave 4 delivers — Slice C C1–C10 plus release gate

| Slice | Capability | Gate class | Primary future artifacts (closed list in `04-contract.md` §7) |
| --- | --- | --- | --- |
| C1 | Package metadata & tarball hygiene | Automated, static | `scripts/tarball-hygiene-guard.mjs`, `test/tarball-hygiene-guard.test.mjs`, `package.json` (`files` 10-entry negation `!docs/releases/v1.0.0.md`, final 11-script set; task ownership in `03-tasks.md`; atomic release-prep commit with C2+C3) |
| C2 | Version consistency `0.9.2` → `1.0.0` across package, lockfile, 7 bins, MCP server, HTTP `User-Agent`, CHANGELOG, release notes | Automated, static + runtime | `scripts/version-consistency-guard.mjs`, `test/version-consistency-guard.test.mjs`, `package.json`, `package-lock.json`, `src/mcp-server.mjs` (`MCP_SERVER_VERSION` only), version-literal tests, `CHANGELOG.md`, `docs/releases/v1.0.0.md` (atomic release-prep commit with C1+C3) |
| C3 | User documentation & anti-drift gates | Automated, static | `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`, `scripts/user-docs-onboarding-guard.mjs`, `test/user-docs-onboarding-guard.test.mjs`, new `scripts/docs-link-guard.mjs`, `test/docs-link-guard.test.mjs` (atomic release-prep commit with C1+C2) |
| C4 | Clean `/tmp` tarball install E2E | Automated, isolated | `scripts/release-gate/checks/c4-tarball-install.mjs` (wired in `run-gate.mjs`) |
| C5 | Offline tarball smoke verification | Automated, isolated, network-blocked | `scripts/release-gate/checks/c5-offline-smoke.mjs`, `scripts/release-gate/lib/network-block.cjs` |
| C6 | CLI onboarding E2E in isolated temp dirs | Automated, isolated | `scripts/release-gate/checks/c6-cli-onboarding.mjs` |
| C7 | MCP stdio E2E against installed package | Automated, isolated | `scripts/release-gate/checks/c7-mcp-stdio.mjs`, `scripts/release-gate/lib/mcp-client.mjs` |
| C8 | Isolated `CODEX_HOME` local Codex CLI MCP smoke | Automated, isolated, skip/require | `scripts/release-gate/checks/c8-codex-cli.mjs` |
| C9 | Owner live Feishu tenant sign-off | Manual owner gate, immutable release tarball | `docs/releases/v1.0.0.md` C9 evidence block (excluded from npm tarball), `docs/release-process.md`, `gate:release --stage c9 --check-evidence` |
| C10 | Zero host pollution gate | Automated, pre/post invariant | `scripts/release-gate/lib/host-snapshot.mjs`, `scripts/release-gate/lib/host-guard.cjs`, `scripts/release-gate/checks/c10-host-pollution.mjs`, `run-gate.mjs` wrapper |
| Release | CHANGELOG Why→What, release notes, publish pre-flight, Gate 2 / `bot:发版运维官` boundary, rollback protocol, Wave 3.6 checkpoint | Gate + human execution | `CHANGELOG.md`, `docs/releases/v1.0.0.md`, `docs/release-process.md`, `scripts/release-gate/checks/release-docs.mjs` |

Wave 4 introduces **zero new runtime features, zero new MCP tools (count
stays 14), zero new card kinds, zero protocol/store schema changes, zero
config precedence changes, and zero new dependencies**. The only runtime
source change is the `MCP_SERVER_VERSION` literal in `src/mcp-server.mjs`
plus the version string in `package.json`/`package-lock.json`; everything
else is scripts, tests, documentation, and release artifacts.

## 4. Locked constraints

- **Phase 0 is documentation-only.** Exactly six files under
  `specs/features/wave4-v1-release-gate-and-npm-publish/`; zero
  `src/`, `bin/`, `test/`, `scripts/`, `package.json`,
  `package-lock.json`, `docs/`, `skills/`, `examples/`, or `.env.example`
  changes.
- **Version freeze in Phase 0.** `package.json#version`,
  `package-lock.json`, `MCP_SERVER_VERSION`, all tests, and all docs remain
  `0.9.2` until the Phase 1 release-prep atomic boundary (`W4-T2` +
  `W4-T3` + `W4-T4`, one commit) bumps version, package metadata/scripts,
  and docs together.
- **Dependency freeze.** Runtime dependency only `@larksuiteoapi/node-sdk
  ^1.46.0`; no devDependencies; Node.js `>=22.0.0`; ESM only; all gate and
  guard scripts use Node builtins only (`node:fs`, `node:path`, `node:os`,
  `node:url`, `node:process`, `node:child_process`, `node:crypto`,
  `node:assert`, `node:test`).
- **No production behavior change.** v1.0.0 runtime semantics equal v0.9.2
  observables except version strings (`1.0.0`) and updated documentation.
- **No secrets, no host identifiers.** Sentinel-only fixtures; `check:leaks`
  forbidden literals never appear in committed files or generated reports;
  `doctor`/CLI/MCP/gate output never echo credentials; `docs/releases/v1.0.0.md`
  contains redacted placeholders only.
- **No direct registry writes from workers.** Neither Phase 0 nor Phase 1
  workers write `.loopx/registry.json` or `~/.loopx/registry.global.json`.
- **No merge, tag, GitHub Release, live service change, or `npm publish` by
  workers.** Those are `bot:发版运维官` actions after Human Gate 2 approval.
- **No Wave 3.6 pull-in without an explicit Gate 1 decision.** INB-001
  (Message Recall), INB-002 (Message Append), INB-003 (Priority Interrupt /
  Steer) are deferred by default.
- **No content outside the technical release scope** in capsule files, docs,
  release notes, commit messages, or PR body.

## 5. Out of scope

- Wave 3.6 `INB-001` / `INB-002` / `INB-003` (deferred; see
  `01-decisions.md` `ADR-W4-014` and `04-contract.md` `REQ-W4-028`).
- New runtime features, templates, card kinds, MCP tools, protocol versions,
  store schema versions, or config keys.
- Dependency additions, devDependencies, build steps, bundlers, TypeScript,
  or lint tooling.
- GitHub Actions workflow creation (no `.github/` exists at baseline; the
  gate is a local/CI-agnostic npm script).
- Publishing to any registry other than the public npm registry for
  `agent-lark-ui`, or publishing under any other name.
- Host service-manager unit changes, live environment file edits, or live
  tenant configuration changes outside the owner-executed upgrade under
  Gate 2.
- Editing historical release notes (`docs/releases/v0.6.0.md`–`v0.9.2.md`),
  historical `CHANGELOG.md` sections, or archived specs to retrofit `1.0.0`.
- `docs/middleware-architecture-and-v1-roadmap.md` (does not exist at base;
  Wave 4 does not create or require it).

## 6. Dependency and implementation order

Single Phase 1 implementation PR (or an ordered sequence preserving gates)
executes `W4-T1` → `W4-T12` in `03-tasks.md`. Every task or atomic boundary
listed below ends green; `W4-T2`, `W4-T3`, and `W4-T4` are one atomic
release-prep commit boundary (no commit that applies only one of them is
valid), and `W4-T11` → `W4-T12` is strictly one-way (no circular evidence
or approval dependency):

1. **W4-T1** gate foundation: sandbox/exec/network-block/host-snapshot/
   host-guard (complete frozen path-keyed fs/fs.promises surface plus
   runtime parity reflection `C10_HOST_GUARD_SURFACE_DRIFT` and dedicated
   safe glob pattern validation covering `string | string[]`, brace
   alternatives, `**`/`..`, `options.cwd`, bounded pre-scan, and
   post-match canonical checks)/MCP client libs and `run-gate.mjs`
   skeleton.
2–4. **W4-T2 + W4-T3 + W4-T4 (one atomic commit)** C1 tarball hygiene
   guard + tests + `package.json` metadata (`files` 10-entry negation
   `!docs/releases/v1.0.0.md`, all four new scripts added to the 11-script
   final set, all four targets existing at this boundary) and matching
   `test/cli-unified.test.mjs` metadata + version/docs assertions; C2
   version consistency guard + release-prep bump to `1.0.0` (package,
   lockfile, `MCP_SERVER_VERSION`, all 17 hard-coded test literals across 7
   test files, `CHANGELOG.md`, `docs/releases/v1.0.0.md` heading skeleton);
   C3 user docs update, onboarding guard published-era rewrite, docs link
   guard, and tests. C1's `docs/release-process.md` required-entry rule is
   conditional on the file existing in the working tree, so the boundary is
   green with the file absent before W4-T11 and requires it packed once
   W4-T11 creates it.
5. **W4-T5** C4 clean `/tmp` tarball install E2E check.
6. **W4-T6** C5 offline smoke check.
7. **W4-T7** C6 CLI onboarding E2E check.
8. **W4-T8** C7 MCP stdio E2E check.
9. **W4-T9** C8 isolated Codex CLI smoke check.
10. **W4-T10** C10 host pollution snapshot/guard self-test (full guarded
    surface + parity reflection + safe glob negative vectors + env-leak
    cases) and C9 evidence check wiring.
11. **W4-T11** `docs/release-process.md`, structurally complete
    `docs/releases/v1.0.0.md` shell (all required headings;
    `<!-- W4-T12:PENDING -->` markers in measured sections; C9 `PENDING`;
    no measured evidence or approved-SHA values), `CHANGELOG.md` Why→What
    finalization, `release-docs` check implementation (including
    sanitization and placeholder checks), and only a non-publishing
    structural `npm publish --dry-run --access public` manifest check.
12. **W4-T12** full verification: dual-TZ tests, all guards,
    `release-docs --final`, all-offline release gate, populate measured
    automated evidence in `docs/releases/v1.0.0.md` (replacing every
    `<!-- W4-T12:PENDING -->` marker), define `H1`, and perform the Phase 1
    scope/diff audit. The fresh-pack SHA equality check against the
    C9-signed/Gate 2-approved tarball runs post-`H1`/pre-publish by the
    operator and is re-verified on `H2` by `c9-evidence --final`.

Immutable artifact model after W4-T12: `docs/releases/v1.0.0.md` is excluded
from the npm tarball by the `package.json#files` negation. The C9 release
artifact is the tarball built from source HEAD `H1` (the Phase 1 source HEAD
after W4-T12); `H1`'s commit SHA is recorded in the handoff and later in the
`H2` C9 block, not embedded in `H1`'s own release notes because a commit
cannot contain its own SHA. C9 owner live sign-off runs against that
tarball. Sanitized C9 evidence is then committed as `H2`, which changes only
the excluded `docs/releases/v1.0.0.md`; because that file is not packed,
`H2` packs to byte-identical tarball bytes (npm pack determinism verified).
Automated gates re-run on `H2`, `gate:release --stage c9 --check-evidence
--final --expect-tarball-sha256 <H1 sha>` freshly packs current HEAD and
asserts its SHA-256 equals the C9-signed and `--expect-tarball-sha256`
value, and Human Gate 2 approves `H1`, `H2`, the `H2` tree SHA, and the
approved tarball SHA-256 for execution by `bot:发版运维官`. Post-`H1`
pre-publish, the operator enforces fresh-pack SHA equality with the
C9-signed/Gate 2-approved tarball. Tag `v1.0.0` and publish use those exact
approved tarball bytes; there is no self-hash loop and no alternate
artifact.

## 7. Traceability index

| Slice | Requirements | Acceptance criteria | Planned tasks |
| --- | --- | --- | --- |
| C1 | `REQ-W4-001`–`003` | `AC-01`–`AC-03` | `W4-T2` (atomic with `W4-T3` and `W4-T4`) |
| C2 | `REQ-W4-004`–`007` | `AC-04`–`AC-07` | `W4-T3` (atomic with `W4-T2` and `W4-T4`) |
| C3 | `REQ-W4-008`–`010` | `AC-08`–`AC-10` | `W4-T4` (atomic with `W4-T2` and `W4-T3`) |
| C4 | `REQ-W4-011`–`012` | `AC-11`–`AC-12` | `W4-T5` |
| C5 | `REQ-W4-013`–`014` | `AC-13`–`AC-14` | `W4-T6` |
| C6 | `REQ-W4-015`–`017` | `AC-15`–`AC-17` | `W4-T7` |
| C7 | `REQ-W4-018`–`020` | `AC-18`–`AC-21` | `W4-T8` |
| C8 | `REQ-W4-021` | `AC-22` | `W4-T9` |
| C9 | `REQ-W4-022` | `AC-23` | `W4-T10`, `W4-T11`, Gate 2 |
| C10 | `REQ-W4-023` | `AC-24`–`AC-25` | `W4-T1`, `W4-T10` (full path-keyed surface + runtime parity reflection + dedicated glob pattern safety rule) |
| Release gate | `REQ-W4-024`–`028` | `AC-26`–`AC-30` | `W4-T11` → `W4-T12` (one-way; release-note evidence populated in `W4-T12`) |
| Harness & regression | `REQ-W4-029`–`032` | `AC-31`–`AC-35` | `W4-T1`–`W4-T12` |
