# 04 — Contract

| Field | Value |
| --- | --- |
| Contract-Status | DRAFT (Phase 0; Gate 1 approval pending) |
| Feature | `onboarding-docs-and-packaging` (Wave 1, Slice A) |
| Feature Branch | `feat/v1-wave1-onboarding-docs-spec` |
| LoopX Goal | PENDING-GATE1-REGISTRATION |
| Base Commit | `2a650d8a31e3fd0b1196a94ea6a204aace14e75d` (`origin/main`, tag `v0.9.1`) |
| Spec Anchors | `specs/features/onboarding-docs-and-packaging/00-context.md`, `01-decisions.md`, `02-design.md`, `03-tasks.md` |
| Freeze Rule | Once Gate 1 approves, this file is byte-identical through Slice A. Any change requires a new contract hash in `05-evidence.md` §6 and coordinator approval. The hash recorded in `05-evidence.md` §6 is the reference value. |

> **Authority.** `02-design.md` is normative for exact tokens, headings,
> JSON contents and rule codes; this contract is normative for requirements,
> acceptance criteria, the allowed write scope and verification gates. If
> this contract and `02-design.md` ever disagree, this contract wins and the
> difference must be corrected in `02-design.md` via a contract revision.

## 1. Purpose

Wave 1, Slice A fixes the front door of `agent-lark-ui` without touching
runtime behavior: a README that leads with the five-layer Human-Centered
Information Presentation vocabulary and tells the truth about pre-`v1.0.0`
installs; a complete `docs/QUICKSTART.md` with verified Feishu permission
templates and a scope table; a `docs/INTEGRATIONS.md` for Codex CLI, Claude
Code, Cursor and generic stdio MCP clients; a safe copy-pasteable
`docs/AGENT-ONBOARDING.md`; `.env.example` shipped in the npm tarball; an
honest `## Current limitations (v0.9.1)` section in both entry docs; and a
zero-dependency `check:docs-onboarding` guard with tests so none of this can
silently regress.

## 2. Scope

- **In scope**: the ten allowed paths in §5.
- **Out of scope**: all `src/` and `bin/` changes, dependency changes,
  version bumps, publishing, release preparation, CLI/MCP/bridge behavior
  changes, `.env.example` content edits, `SKILL.md` edits, edits to
  `docs/protocol.md` / `docs/card-previews.md` / `CHANGELOG.md` /
  `specs/archive/`, other `specs/features/` capsules, LoopX registry
  mutation, merging.
- **Phase 0 deliverable**: this six-file capsule committed on the feature
  branch at the base commit above, pushed, and opened as a Ready PR to
  `main` (not merged).

## 3. Requirements

### REQ-ODP-001 — README rewrite (A1)

`README.md` is rewritten so that:
1. The first substantive section after the title leads with the five-layer
   terminology: all five English terms (`Attention Fragmentation`,
   `Extraneous Cognitive Load`, `Attentional Guidance`, `Attentional Focus`,
   `Human-Centered Information Presentation`) and all five Chinese terms
   (`注意力碎片化`, `外在认知负荷`, `注意力引导`, `注意力聚焦`,
   `以人为中心的信息呈现`), each grounded in shipped `v0.9.1` capabilities.
2. Capabilities are stated with the concrete tokens: `Card 2.0`, eight
   templates (`pr-review`, `contract-change`, `tech-decision`,
   `execution-blocked`, `info-request`, `resource-coordination`,
   `risk-authorization`, `release-approval`), `Compositional UI Runtime`,
   `Durable Inbound Delivery`, `MCP`, `CLI`, and the six bins
   (`agent-lark-send`, `agent-lark-reply`, `agent-lark-bridge`,
   `agent-lark-image`, `agent-lark-table`, `agent-lark-mcp`).
3. Install paths are honest for pre-`v1.0.0`: current tag tarball
   `https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz`,
   `npx --package <tarball>`, global install from the tarball, and clone;
   any registry install line must carry `v1.0.0`.
4. Environment setup teaches `AGENT_ENV_FILE` and `--env-file`, states that
   a `.env` in the current directory is not read, and never uses bare
   `cp .env.example .env`.
5. Every user command uses installed bin names or `npx --package`; zero
   `node bin/` occurrences.
6. Links to `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`,
   `docs/AGENT-ONBOARDING.md`, `docs/permissions/feishu-minimal-send.json`
   and `docs/permissions/feishu-full-bridge.json`.
7. Carries the honest limitations section per REQ-ODP-007.
8. Preserves the README invariants asserted by existing out-of-scope tests
   (those test files may not be modified in Slice A):
   - a heading line containing `## Configuration` (use `## Configuration`),
     and within the section starting at that heading (up to the next `## `
     heading or EOF) the exact table row ``| `AGENT_LARK_DEFAULT_TITLE` |``
     and the fallback title text `通知`. `AGENT_LARK_DEFAULT_TITLE` is not in
     `.env.example`; document it explicitly as the reply fallback-title env
     key with default `通知` (test source:
     `test/reply-card-consistency.test.mjs:1045-1051`);
   - the literal `NUL/C0/DEL` (state the actual control-character rejection
     scope) and never the literal `NUL/C0/C1` (do not overstate C1
     rejection);
   - all 20 external-template tokens asserted by
     `test/security-external-template.test.mjs:543-576`: `contract-change`,
     `tech-decision`, `--list-templates`, `--template-file`,
     `--templates-dir`, `AGENT_LARK_TEMPLATES_DIR`,
     `template_schema_version`, `minimal_example`,
     `TEMPLATE_NAME_CONFLICT`, `TEMPLATE_PATH_UNSAFE`,
     `INVALID_EXTERNAL_TEMPLATE`, `O_NOFOLLOW`, `O_NONBLOCK`, `realpathSync`,
     `fstatSync`, `262144`, `ExternalTemplateLoadError`,
     `allow_input: false`, `MISSING_REQUIRED_EVIDENCE`, `scrub`.

### REQ-ODP-002 — `docs/QUICKSTART.md` (A2)

New `docs/QUICKSTART.md` with the nine locked headings in order
(`## Prerequisites`, `## Install, upgrade, and uninstall`,
`## Feishu app and permissions`, `## Create the .env file`,
`## Offline verification (--dry-run)`,
`## Send your first live Card 2.0`, `## Run the bridge`,
`## Current limitations (v0.9.1)`, `## Troubleshooting`) covering Node >= 22
and Feishu self-built app prerequisites; the three pre-`v1.0.0` install
paths with upgrade/uninstall; Feishu app setup, scope import from both JSON
files, event/callback configuration and the scope table (REQ-ODP-003); env
file creation with `chmod 600` and `AGENT_ENV_FILE`; offline `--dry-run`
checks; the first live Card 2.0 send with `--chat-id`; bridge quickstart
with `AGENT_WEBHOOK_URL` and optional `AGENT_LARK_INBOUND_INBOX_DIR`; the
limitations section per REQ-ODP-007; and troubleshooting.

All normative commands in `docs/QUICKSTART.md` must run from any working
directory for an installed package (global install or `npx --package`):
request/table input is either self-contained via stdin (`--request -` /
`--table -` with a heredoc) or resolved from the installed package root
(`$(npm root -g)/agent-lark-ui/examples/...` for a global install; the files
are shipped via `package.json#files`). Clone-relative `examples/...` paths
(`--request examples/...`, `--table examples/...`) are never used as
normative commands and are rejected by guard rule `R3_SAMPLE_PATH`.

### REQ-ODP-003 — Feishu permission templates and scope table (A3)

1. `docs/permissions/feishu-minimal-send.json` parses to exactly
   `{"scopes":{"tenant":["im:message:send_as_bot"],"user":[]}}`.
2. `docs/permissions/feishu-full-bridge.json` parses to exactly
   `{"scopes":{"tenant":["im:message.group_at_msg:readonly","im:message.group_msg","im:message.p2p_msg:readonly","im:message.reactions:read","im:message.reactions:write_only","im:message:readonly","im:message:send_as_bot","im:resource"],"user":[]}}`
   (ascending order; `user` empty).
3. `docs/QUICKSTART.md` contains a scope table with one row per full-bridge
   scope (plus minimal membership noted), the official requirement wording
   retrieved 2026-12-20, and verified `src/` call-site citations for every
   scope (`src/reply.mjs:1429,1434`, `src/table-send.mjs:364,369`,
   `src/image-send.mjs:368,373`, `src/decision-send.mjs:712,1005,1595`,
   `src/channels/feishu.mjs:177,216`, `src/bridge.mjs:233,628,819,986,1035-1044`,
   `src/reactions.mjs:42,66,103`, `src/media.mjs:381,646`).
4. Canonical scope names only; no invented scope; discrepancy footnote for
   `.env.example:130-131` (`im:message.reaction:write`/`im:message.reaction:read`
   are stale; canonical names are `im:message.reactions:write_only` /
   `im:message.reactions:read`) and `.env.example:127` (`im:resource` vs the
   official download row).
5. `docs/QUICKSTART.md` states the template selection rule accurately:
   `feishu-minimal-send.json` covers the outbound message APIs
   (`im.message.create`, `im.message.reply`, `im.message.patch`: text,
   Card 2.0, tables without `--image`, decision cards) and does NOT cover
   image upload. `agent-lark-image` and `agent-lark-table --image` (wide
   fallback) upload via `im.image.create` (`src/image-send.mjs:331`,
   `src/table-send.mjs:321`, `src/media.mjs:646`) and require `im:resource`
   (or `im:resource:upload`): use `feishu-full-bridge.json`, or append
   `im:resource` to the minimal template when image sending is needed.

### REQ-ODP-004 — `.env.example` packaging (A4)

`package.json#files` includes `.env.example`; contains zero `specs/` (or
`specs/...`) entries; `package.json#version` remains `0.9.1`. `npm pack --dry-run --json`
lists `.env.example` and zero `specs/` paths.

### REQ-ODP-005 — `docs/INTEGRATIONS.md` (A5)

New `docs/INTEGRATIONS.md` with copy-pasteable, placeholder-only
configuration for Codex CLI (`codex mcp add` and `~/.codex/config.toml`),
Claude Code (`claude mcp add` and `.mcp.json`), Cursor and generic stdio
MCP clients (`mcpServers`, `~/.cursor/mcp.json`), skill installation
(`skills/agent-lark-ui`, `SKILL.md`), and persistent bridge operation
(`agent-lark-bridge` with `AGENT_ENV_FILE` and `AGENT_WEBHOOK_URL`,
OS-neutral wording, `systemd --user` example). Every client config carries
`AGENT_ENV_FILE`; the MCP command is `agent-lark-mcp` (via `npx --package`
or installed bin), never `node bin/`. No forbidden daemon literal, no
personal home path, no secret-looking value.

### REQ-ODP-006 — `docs/AGENT-ONBOARDING.md` (A6)

New `docs/AGENT-ONBOARDING.md` with locked headings `## For Human` and
`## For Agent` and copy-pasteable prompts: asks only for `FEISHU_APP_ID`,
`FEISHU_APP_SECRET`, `FEISHU_CHAT_ID`; `never echo` rule for secrets;
writes the operator-owned env file with `chmod 600`; runs non-destructive
`--dry-run` / `dry_run: true` first; obtains `explicit confirmation` before
any live Feishu send; passes `--chat-id` (CLI) or `chat_id` (MCP); states
the `v1.0.0` registry plan and the `FEISHU_DOMAIN` / bridge limitations;
contains no secret-like values.

### REQ-ODP-007 — Honest current limitations (A7)

`README.md` and `docs/QUICKSTART.md` each contain a section headed exactly
`## Current limitations (v0.9.1)` (to the next `## ` heading or EOF)
containing all nine tokens: `not yet published on the npm registry`,
`v1.0.0`, `agent-lark-bridge`, `AGENT_WEBHOOK_URL`, `wait_for_decision`,
`FEISHU_CHAT_ID`, `--chat-id`, `FEISHU_DOMAIN`, `open.feishu.cn`, stating
the four verified facts: unpublished until `v1.0.0`; local HITL completion
needs the bridge + reachable webhook until Wave 2 adds `wait_for_decision`
and a local-only mode; `FEISHU_CHAT_ID` is not an env default and must be
passed as `--chat-id` / `chat_id`; the SDK domain is fixed to
`open.feishu.cn` until Wave 2 adds `FEISHU_DOMAIN`.

### REQ-ODP-008 — Documentation onboarding guard, tests, npm script (A8)

1. `scripts/user-docs-onboarding-guard.mjs` exists; zero-dependency ESM
   importing only `node:fs`, `node:path`, `node:url`, `node:process`;
   supports `--root <dir>`, `--json`, `--help`; exit codes 0/1/2;
   deterministic sorted/deduped findings; rule codes R1–R7 per
   `02-design.md` §8; forbidden markers assembled from fragments, never
   literal; never writes files or reads outside `root`. Rule codes include
   `R2_HEADING_ORDER` (the nine QUICKSTART headings in order),
   `R2_CONFIG_TABLE` / `R2_FORBIDDEN_TOKEN` (README preservation
   invariants), `R3_SAMPLE_PATH` (no clone-relative sample paths),
   `R3_ENV_FLAG` (README and QUICKSTART each need `AGENT_ENV_FILE` and
   `--env-file`), and the split `R4_FORBIDDEN` (six non-path forbidden
   markers) / `R4_HOME_PATH` (absolute personal home-directory prefix only,
   no double report). When `package.json` is unreadable or invalid,
   `R5_PACKAGING` is emitted and the dependent `R3_TARBALL_URL`,
   `R6_VERSION_DRIFT`, `R7_NPM_SCRIPT` checks are skipped.
2. `test/user-docs-onboarding-guard.test.mjs` exists; uses `node:test` and
   `node:assert/strict`; builds isolated fixture roots; covers valid-root
   pass, every rule code's failure modes, placeholder pass-through, CLI
   contract, static source hygiene, and the real-repo pass; discovered by
   `npm test`.
3. `package.json#scripts["check:docs-onboarding"]` equals
   `node scripts/user-docs-onboarding-guard.mjs`; `npm run check:docs-onboarding`
   exits 0 on the completed Slice A tree.

### REQ-ODP-009 — Slice A verification gates

On the committed Slice A tree: `TZ=UTC npm test` and
`TZ=Asia/Shanghai npm test` both pass with 0 failures; `npm run check:leaks`
reports 0 findings; `npm pack --dry-run --json` lists `.env.example` and 0
`specs/` entries; `npm run check:docs-onboarding` reports OK; `package.json#version`
is `0.9.1`; the LoopX registry file hash is unchanged from the Phase 0
baseline; the capsule contract hash is unchanged.

### REQ-ODP-010 — Slice A write-scope and package freeze discipline

Slice A touches only the ten paths in §5. In `package.json` only `files`
(add `.env.example`) and `scripts` (add `check:docs-onboarding`) change;
`version`, `dependencies`, `bin`, `exports` and all other keys are frozen.
`src/`, `bin/`, `package-lock.json`, `SKILL.md`, `.env.example` (content)
and `04-contract.md` are untouched. `05-evidence.md` may receive evidence
updates only.

### REQ-ODP-011 — Phase 0 capsule discipline

Phase 0 changes exactly the six capsule files under
`specs/features/onboarding-docs-and-packaging/` versus `origin/main`
(`2a650d8a...`); nothing else is modified; `package.json#version` stays
`0.9.1`. Capsule files contain no forbidden repository marker, no personal
home-directory path, no secret-like value, no out-of-scope business-model
or product-tier vocabulary (including in meta-lists: capsule files never
enumerate those terms literally; describe the scan neutrally, e.g. "8
case-insensitive patterns"); UTF-8 without BOM, LF endings, no U+FFFD or
control bytes other than `\n` and `\t`. `scripts/check-leaks.mjs` reports 0
findings on the committed tree.

## 4. Acceptance criteria matrix

| AC | Statement | REQ | Verified by |
| --- | --- | --- | --- |
| AC-01 | README leads with the five-layer terminology (5 EN + 5 ZH terms) grounded in shipped `v0.9.1` capabilities (Card 2.0, 8 templates, 6 bins, Compositional UI Runtime, Durable Inbound Delivery, MCP, CLI) | REQ-ODP-001 | Guard R2; S1-T8; manual read |
| AC-02 | README install/env section uses the current tag tarball URL, `npx --package`, global tarball install, clone, annotated `v1.0.0` registry note, `AGENT_ENV_FILE` + `--env-file`; zero `node bin/`, zero bare `cp .env.example .env`; links all four doc targets | REQ-ODP-001, REQ-ODP-007 | Guard R2/R3/R6 (including README `AGENT_ENV_FILE` and `--env-file`); S1-T8 |
| AC-03 | QUICKSTART contains the nine locked headings in order (`R2_HEADING_ORDER`) and covers prerequisites, install/upgrade/uninstall, Feishu app + permissions, `.env` with `chmod 600`, `--dry-run`, first live send, bridge, limitations, troubleshooting; every normative command is self-contained (stdin heredoc) or resolves from the installed package root, with no clone-relative `examples/...` path (`R3_SAMPLE_PATH`) | REQ-ODP-002 | Guard R2/R3; S1-T9 |
| AC-04 | Both permission JSONs exist, parse, match the exact schema and the locked scope arrays (minimal 1, full 8 sorted, `user: []`) | REQ-ODP-003 | Guard R1; S1-T7 |
| AC-05 | QUICKSTART scope table lists all 8 full-bridge scopes, minimal membership, canonical reaction scopes, official requirement wording, verified `src/` call-site citations, the `.env.example` discrepancy footnote, and the template selection note (minimal covers message APIs only; `agent-lark-image` and `agent-lark-table --image` upload needs `im:resource`) | REQ-ODP-003 | Guard R2; S1-T9; manual read |
| AC-06 | `package.json#files` includes `.env.example`, zero `specs/` entries, version `0.9.1`; `npm pack --dry-run --json` confirms | REQ-ODP-004 | Guard R5; `npm pack` gate; S1-T6 |
| AC-07 | INTEGRATIONS covers Codex CLI, Claude Code, Cursor/generic stdio MCP, skill install, persistent bridge with required tokens, placeholder paths, OS-neutral wording, no forbidden daemon literal | REQ-ODP-005 | Guard R2/R4; S1-T10 |
| AC-08 | AGENT-ONBOARDING has `## For Human` and `## For Agent`, asks only 3 values, never-echo, `--dry-run`/`dry_run` first, explicit confirmation before live send, `--chat-id`, `chmod 600`, current tag tarball URL, no secret-like values | REQ-ODP-006 | Guard R2 (incl. tag tarball URL)/R4; S1-T11 |
| AC-09 | `## Current limitations (v0.9.1)` exists in README and QUICKSTART with all 9 limitation tokens covering the 4 verified facts | REQ-ODP-007 | Guard R2; S1-T8, S1-T9 |
| AC-10 | Guard is zero-dependency, supports `--root`/`--json`/`--help`, exits 0/1/2, emits deterministic sorted JSON, rule codes R1–R7 | REQ-ODP-008 | Guard tests; S1-T1 |
| AC-11 | Guard R1 catches missing files, invalid JSON, schema violations, wrong scope sets | REQ-ODP-008 | Guard tests; S1-T2 |
| AC-12 | Guard R2 catches missing terminology, required tokens/headings, QUICKSTART heading order (`R2_HEADING_ORDER`), README configuration-table and control-character invariants (`R2_CONFIG_TABLE`, `R2_FORBIDDEN_TOKEN`), and limitations | REQ-ODP-008 | Guard tests; S1-T3 |
| AC-13 | Guard R3 catches `node bin/`, bare `cp .env.example .env`, unannotated registry install, missing tarball URL, missing `AGENT_ENV_FILE`/`--env-file` in README and QUICKSTART, and clone-relative `--request examples/` / `--table examples/` (`R3_SAMPLE_PATH`) | REQ-ODP-008 | Guard tests; S1-T4 |
| AC-14 | Guard R4 catches the six non-path forbidden markers (`R4_FORBIDDEN`), the absolute personal home-directory prefix (`R4_HOME_PATH`, no overlap or double report) and secret-like patterns; placeholders pass; guard/test source contain no literal forbidden markers | REQ-ODP-008 | Guard tests; S1-T4; `check:leaks` |
| AC-15 | Guard R5/R6/R7 catch packaging violations, version drift and npm-script violations; unreadable/invalid `package.json` yields exactly `R5_PACKAGING` with dependent checks skipped | REQ-ODP-008 | Guard tests; S1-T5 |
| AC-16 | Guard test suite covers every rule in isolated fixture roots, the CLI contract, static source hygiene, and the real-repo pass; `npm test` discovers it | REQ-ODP-008 | `npm test`; S1-T1..T5, S1-T12 |
| AC-17 | `package.json#scripts["check:docs-onboarding"]` equals `node scripts/user-docs-onboarding-guard.mjs`; `npm run check:docs-onboarding` exits 0 | REQ-ODP-008 | Guard R7; gate; S1-T6, S1-T12 |
| AC-18 | Slice A gates: dual-TZ `npm test` all pass, `check:leaks` 0, `npm pack` `.env.example` present + 0 `specs/`, guard OK, version `0.9.1`, registry SHA unchanged | REQ-ODP-009 | §6 gates; S1-T12 |
| AC-19 | Slice A diff confined to the 10 allowed paths; `04-contract.md` byte-identical; no `src/`/`bin/`/`package-lock.json`/`SKILL.md` edits | REQ-ODP-010, REQ-ODP-011 | `git diff --name-only`; gate |
| AC-20 | Package freeze: version `0.9.1`; `dependencies`/`bin`/`exports` unchanged; only `files` and `scripts` additions | REQ-ODP-010 | `git diff package.json`; gate |
| AC-21 | Phase 0 diff is exactly the six capsule files vs `origin/main`; nothing else modified; no version bump | REQ-ODP-011 | `git diff --name-only origin/main...HEAD`; gate |
| AC-22 | Capsule hygiene: zero forbidden markers, personal paths, secret-like strings, out-of-scope business-model vocabulary (including in meta-lists); UTF-8/LF; no U+FFFD or stray control bytes; `check:leaks` 0 | REQ-ODP-011 | `npm run check:leaks`; vocabulary scan; byte scan; gate |
| AC-23 | README preserves existing out-of-scope test invariants: `## Configuration` heading, exact table row for `AGENT_LARK_DEFAULT_TITLE` and `通知` in that section, `NUL/C0/DEL` present, `NUL/C0/C1` absent, all 20 external-template tokens present; `test/reply-card-consistency.test.mjs` and `test/security-external-template.test.mjs` pass unchanged | REQ-ODP-001 | Guard R2 (`R2_CONFIG_TABLE`, `R2_FORBIDDEN_TOKEN`, `R2_TOKEN_MISSING`); S1-T8; out-of-scope test run (V12) |

## 5. Allowed write scope

> The ten paths below are the complete write scope for Wave 1, Slice A.
> Everything else is out of scope. In particular, do not modify `src/`,
> `bin/`, `test/` other than the one new guard test file, `package-lock.json`,
> `SKILL.md`, `.env.example` (content), `docs/protocol.md`,
> `docs/card-previews.md`, `CHANGELOG.md`, or `specs/archive/`. During Slice
> A, this contract file (`04-contract.md`) must remain byte-identical; only
> `05-evidence.md` may be updated with evidence. Phase 0 itself has already
> written the six capsule files listed below and nothing else.

- `README.md` — full rewrite for A1 and A7 (terminology, honest install, env contract, limitations, links).
- `docs/QUICKSTART.md` — new operator quickstart for A2, A3 and A7.
- `docs/INTEGRATIONS.md` — new MCP and bridge integration guide for A5.
- `docs/AGENT-ONBOARDING.md` — new human/agent onboarding prompts for A6.
- `docs/permissions/feishu-minimal-send.json` — new minimal outbound-send permission template for A3.
- `docs/permissions/feishu-full-bridge.json` — new full-bridge permission template for A3.
- `package.json` — only append `.env.example` to `files` and add `scripts["check:docs-onboarding"]` for A4 and A8; version `0.9.1` and all other keys frozen.
- `scripts/user-docs-onboarding-guard.mjs` — new zero-dependency docs onboarding guard for A8.
- `test/user-docs-onboarding-guard.test.mjs` — new `node:test` suite for the guard for A8.
- `specs/features/onboarding-docs-and-packaging/05-evidence.md` — optional evidence updates only; `04-contract.md` stays byte-identical.

## 6. Verification plan

Run on the committed tree of each phase (Phase 0: capsule commit; Slice A:
slice commit); every command's actual output is recorded in `05-evidence.md`.

| # | Command | Expected |
| --- | --- | --- |
| V1 | `git diff --name-only origin/main...HEAD` | Phase 0: exactly the 6 capsule paths. Slice A: exactly the 10 allowed paths. |
| V2 | `TZ=UTC npm test` | 0 failures; pass count equals baseline (1294) in Phase 0; baseline + new guard tests in Slice A |
| V3 | `TZ=Asia/Shanghai npm test` | Same pass count, 0 failures |
| V4 | `npm run check:leaks` | 0 findings |
| V5 | `npm pack --dry-run --json` | zero `specs/` entries; Slice A: `.env.example` present |
| V6 | `shasum -a 256 specs/features/onboarding-docs-and-packaging/04-contract.md` | equals the hash recorded in `05-evidence.md` §6 |
| V7 | `shasum -a 256` of the LoopX registry file | equals the Phase 0 baseline exact value recorded in `05-evidence.md` |
| V8 | `npm run check:docs-onboarding` (Slice A) | exit 0, `docs-onboarding-guard: OK` |
| V9 | `node -e` frozen-key check: `version`, `dependencies`, `bin`, `exports` vs `origin/main` | identical except the two allowed additions |
| V10 | `loopx-flow pre-review --l0-only` (only if `loopx-flow` is on `PATH`) | record output; if absent, record "not found" |
| V11 | Capsule vocabulary scan: 8 case-insensitive business-model / product-tier patterns over the 6 capsule files and the PR body | 0 hits (meta-lists included) |
| V12 | Slice A only: `node --test test/reply-card-consistency.test.mjs test/security-external-template.test.mjs` (out-of-scope tests, unmodified) | all pass, confirming AC-23 README preservation invariants |

## 7. Task order and dependencies

| Order | Task | Depends on | Primary artifacts |
| --- | --- | --- | --- |
| 1 | S1-T1 | — | guard skeleton, fixture harness |
| 2 | S1-T2 | S1-T1 | R1 rules and tests |
| 3 | S1-T3 | S1-T1 | R2 rules and tests |
| 4 | S1-T4 | S1-T1 | R3, R4 rules and tests |
| 5 | S1-T5 | S1-T1 | R5, R6, R7 rules and tests |
| 6 | S1-T6 | S1-T1 | `package.json` two additions |
| 7 | S1-T7 | S1-T2 | permission JSONs |
| 8 | S1-T8 | S1-T2..T5 | `README.md` |
| 9 | S1-T9 | S1-T2..T5, S1-T7 | `docs/QUICKSTART.md` |
| 10 | S1-T10 | S1-T2..T5 | `docs/INTEGRATIONS.md` |
| 11 | S1-T11 | S1-T2..T5 | `docs/AGENT-ONBOARDING.md` |
| 12 | S1-T12 | all | real-tree test, gate outputs, `05-evidence.md` §8 |

## 8. Assumptions, risks, and mitigations

| Item | Type | Handling |
| --- | --- | --- |
| Official Feishu permission catalog changes after 2026-12-20 | assumption | Table records retrieval date and doc paths; scope arrays pinned by R1; change requires contract revision |
| `.env.example:130-131` stale reaction scope names | known gap | Documented in QUICKSTART footnote and evidence; not edited (out of write scope) |
| `.env.example:127` `im:resource` vs official download row | known gap | Full-bridge includes `im:resource` and `im:message:readonly`; documented in footnote |
| Guard source tripping `check:leaks` | risk | Fragment-assembled patterns + source-hygiene test + `check:leaks` gate |
| Future version bump (`v0.10.x` / `v1.0.0`) | risk | Guard R6 keyed to `package.json#version`; R3 tarball URL derived from it; only `v1.0.0` is an allowed extra token |
| Accidental out-of-scope edit | risk | §5 closed 10-path list + V1/V9 gates |
| Guard test count not known until written | assumption | Phase 0 baseline is 1294; Slice A records the actual post-change count (must be > 1294, 0 failures) |
| `loopx-flow` may be unavailable | assumption | V10 is conditional; absence recorded, no substitute claimed |

## 9. Non-negotiables (restated for verifiers)

1. No runtime behavior change; no new dependency; no version bump; `version`
   stays `0.9.1`.
2. No forbidden repository marker, personal home-directory path, real
   secret/ID, or out-of-scope business-model vocabulary anywhere in the
   capsule, the docs, the guard, the tests, or the PR body.
3. No writes outside the worktree; no edits to the main checkout, other
   workspaces, or the LoopX registry file; no merge; no Gate 1 / Gate 2
   self-approval.
4. `04-contract.md` is frozen at Gate 1; its SHA-256 is recorded in
   `05-evidence.md` §6.
