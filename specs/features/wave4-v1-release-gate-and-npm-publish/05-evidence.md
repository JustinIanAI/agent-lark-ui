# 05 — Phase 0 Evidence Ledger

- **Feature**: `wave4-v1-release-gate-and-npm-publish` (Wave 4, Item #66 — v1.0.0 Release Gate & First npm publish, Slice C C1–C10)
- **Phase**: Phase 0 — Contract Capsule (DRAFT; Gate 1 review and Wave 3.6 Decision Checkpoint pending)
- **Base commit**: `2453be2e38435d1611daec7ff0c84590404a71ae` (`origin/main`, `v0.9.2`)
- **Work branch**: `JustinIanAI/wave4-v1-phase0-contract`
- **Worktree**: isolated worktree of `JustinIanAI/agent-lark-ui`
- **Date**: 2026-12-21
- **Revision**: Round 1
- **Contract hash (SHA-256 of frozen `04-contract.md`)**:
  `cf8b37aff8fb3b496d7b2d39d3578b71c24a18f52347bbd2c53bc6ace767031d`

## 1. Deliverables (exactly six files, all new)

| File | Bytes | Role |
| --- | --- | --- |
| `00-context.md` | 30040 | Why Wave 4 exists, grounded baseline map at `2453be2`, C1–C10 + release overview, locked constraints, out-of-scope, dependency order, traceability index |
| `01-decisions.md` | 59050 | Frozen ADRs `ADR-W4-001`–`ADR-W4-014` (C1–C10, release gate, Wave 3.6 deferral) |
| `02-design.md` | 57105 | Implementation blueprint: shared gate library, C1–C10 checks, guard algorithms, release artifact schemas, compatibility matrix, stage map |
| `03-tasks.md` | 25846 | Planned tasks `W4-T1`–`W4-T12`, per-task steps/tests/definition of done |
| `04-contract.md` | 58472 | Requirements `REQ-W4-001`–`REQ-W4-032`, acceptance matrix `AC-01`–`AC-35`, verification plan, closed allowed write scope, Gate 1 Decision Checkpoint |
| `05-evidence.md` | (this file) | Evidence ledger |

No file outside `specs/features/wave4-v1-release-gate-and-npm-publish/` was
created or modified. `git diff --name-only origin/main...HEAD` after commit
is expected to list exactly these six paths. `package.json#version` and
`package-lock.json` remain `0.9.2`.

## 2. Baseline grounding

All capsule statements about existing code were verified against
`origin/main` at `2453be2` (`v0.9.2`) in this worktree, including:

- `package.json` (metadata, 7 `bin` entries, 2 `exports`, 9-entry `files`,
  dependency set, 7 baseline scripts), `package-lock.json` (lockfileVersion
  3, root `version` and `packages[""].version` `0.9.2`, root `bin`),
  `bin/*.mjs` (modes `0755`, shebang, version delegation), and
  `src/cli-meta.mjs`.
- `src/mcp-server.mjs` (`MCP_SERVER_VERSION` literal at line 140,
  `initialize` payload, 14 tool definitions/handlers, `toolResult`,
  `INVALID_TOOL_ARGUMENTS`, `get_decision_metrics`, `wait_for_decision`,
  inbox tool handlers, `send_decision_card` dry-run preview and live
  payload, `INBOX_NOT_CONFIGURED` envelope), `src/mcp-wait.mjs` (timeout /
  NOT_FOUND / terminal payloads), `src/mcp-cli.mjs`.
- `src/adapters/webhook.mjs:415` dynamic `agent-lark-ui/${readPackageVersion({ packageRoot })}`
  User-Agent.
- `src/cli.mjs`, `src/cli-init.mjs` (0600/0700, `ENV_FILE_EXISTS`,
  `--dry-run`, `--force`, no secret echo), `src/cli-doctor.mjs` (9 check
  names/order, `store_writable` via `accessSync`, zero writes),
  `src/cli-setup.mjs` (client defaults, canonical TOML/JSON, skill copy,
  `already_configured`, JSON fields, default command
  `path.resolve(packageRoot, 'bin', 'agent-lark-mcp.mjs')`),
  `src/cli-inbox.mjs`, `src/config.mjs`, `src/decision-send.mjs` (usage
  flags `--request`, `--template`, `--schema`, `--list-templates`,
  `--blocks-schema`, `--dry-run`, `--json`, `--store`, `--outbox-status`,
  `--metrics`), `src/reply.mjs`, `src/table-send.mjs`,
  `src/image-send.mjs`, `src/hitl-store.mjs`, `src/audit-metrics.mjs`,
  `src/inbound-inbox.mjs`, `src/index.mjs`.
- `scripts/check-leaks.mjs` (fragment-composed forbidden patterns,
  tracked/untracked scan, `.env.example` exception) and
  `scripts/user-docs-onboarding-guard.mjs` (910 lines, 22 rules R1–R7,
  baseline `v0.9.1` limitations heading, unpublished-era tokens/version
  allowlist/registry pattern, TARBALL_BASE, R5/R7 rules).
- `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`,
  `docs/AGENT-ONBOARDING.md`, `docs/protocol.md`, `docs/card-previews.md`,
  `docs/releases/v0.6.0.md`–`v0.9.2.md`, `CHANGELOG.md`,
  `skills/agent-lark-ui/SKILL.md` and 9 `references/*.json`, `examples/`
  (17 files), `.env.example`, `.gitignore`.
- `test/cli-unified.test.mjs`, `test/cli-onboarding.test.mjs`,
  `test/cli-setup.test.mjs`, `test/mcp-inbound-inbox.test.mjs`,
  `test/mcp-server.test.mjs`, `test/mcp-wait-for-decision.test.mjs`,
  `test/user-docs-onboarding-guard.test.mjs`,
  `test/security-external-template.test.mjs`, `test/skill-drift.test.mjs`,
  and the seven test files containing `0.9.2` literals (16 occurrences).
- Local Codex CLI probe with throwaway `CODEX_HOME`/`HOME` (no host config
  access): `codex mcp --help` lists `list`/`get`/`add`/`remove`/`login`/
  `logout`; `codex mcp list --json` on a temp config containing
  `[mcp_servers.agent-lark-ui]` returns one entry with
  `transport.type: 'stdio'`, `command`, `args: []`,
  `env.AGENT_ENV_FILE`; `codex mcp get agent-lark-ui --json` returns the
  same transport; `codex mcp list --json` with empty temp `CODEX_HOME`
  returns `[]`.
- `docs/middleware-architecture-and-v1-roadmap.md` does not exist in the
  working tree, `origin/main`, or any git history
  (`git log --all -- docs/middleware-architecture-and-v1-roadmap.md`
  empty); noted in `00-context.md` and scoped out.
- Baseline relative markdown link scan over the 7 user doc/skill files:
  36 relative links, 0 broken; README internal-vocab scan
  (`ADR-`, `REQ-`, `specs/`, `LoopX`, `Phase 0`, `Gate 1`, `W35-`): 0
  matches.

## 3. Phase 0 verification outputs

All commands were run in this worktree after the capsule files were written
and leak findings fixed; outputs are actual.

| Check | Command | Result |
| --- | --- | --- |
| Base alignment | `git rev-parse HEAD origin/main`; `git branch --show-current` | `HEAD` = `origin/main` = `2453be2e38435d1611daec7ff0c84590404a71ae`; branch `JustinIanAI/wave4-v1-phase0-contract` |
| Tests (UTC) | `TZ=UTC npm test` | `tests 1661`, `pass 1661`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, duration `38753.65425 ms` |
| Tests (Asia/Shanghai) | `TZ=Asia/Shanghai npm test` | `tests 1661`, `pass 1661`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, duration `37616.938041 ms` |
| Docs onboarding guard | `npm run check:docs-onboarding` | `docs-onboarding-guard: OK` |
| Leak guard | `npm run check:leaks` | `check:leaks passed: 290 files scanned, 285 tracked, 0 findings` (five untracked capsule files at scan time; sixth added after) |
| Package tarball | `npm pack --dry-run --json` | `name: agent-lark-ui`, `version: 0.9.2`, `filename: agent-lark-ui-0.9.2.tgz`, `entryCount: 115`, `filesLen: 115`, `size: 591451`, `unpackedSize: 2442693`, `shasum: 690f992d7584ecddb3ed75d4a31ed9d7e15c6ede`, `integrity: sha512-1Jr4CU7K90Q82DzzT+KCjpHsHJ3NUHWtWzY0Keh24vQV+z2VkqCKUOEsappf0F+l5EK1qUhA5r3qyz1TUrMQw==`; `specs/` entries: 0 |
| Contract hash | `shasum -a 256 specs/features/wave4-v1-release-gate-and-npm-publish/04-contract.md` | `cf8b37aff8fb3b496d7b2d39d3578b71c24a18f52347bbd2c53bc6ace767031d` |
| Restricted-vocabulary / host-path scan | case-insensitive grep over the six capsule files for forbidden literals and host home prefix | 0 matches (after replacing literal system daemon plist folder names; `check:leaks` 0 findings) |
| Scope-content review | manual read-through of the six capsule files for any content outside the technical release scope | 0 findings |
| Phase 0 scope | `git status --short` before commit | only `?? specs/features/wave4-v1-release-gate-and-npm-publish/`; `git diff --stat origin/main` empty for tracked files |

## 4. Evidence integrity notes

- The contract hash above is the SHA-256 of `04-contract.md` after all
  contract text was frozen; no edits to `04-contract.md` occur after this
  hash is recorded. (The earlier leak-guard edits to `00`–`04` happened
  before the hash was computed; the last edit to `01-decisions.md` did not
  touch `04-contract.md`.)
- Phase 0 creates no implementation code or release artifacts; there is no
  runtime behavior to demonstrate beyond the existing suite and guards
  staying green, `npm pack --dry-run` remaining unchanged at `v0.9.2`, and
  the scope diff containing only the six capsule files.
- `docs/middleware-architecture-and-v1-roadmap.md` was searched in the
  working tree and all git history and does not exist at baseline; the
  capsule explicitly does not require or create it.
- The Wave 3.6 `INB-001`/`INB-002`/`INB-003` deferral is a Gate 1 Decision
  Checkpoint (`04-contract.md` §10, `ADR-W4-014`); until the owner records
  a decision, Gate 1 approval is incomplete.
- No live Feishu calls, no `npm publish`, no merge, no tag, and no writes
  to `.loopx/registry.json` or `~/.loopx/registry.global.json` occurred in
  this Phase 0 work.
- PR URL, PR number, and final HEAD SHA are reported through the
  coordinator handoff rather than embedded self-referentially in this
  file. The Phase 0 PR is opened Ready (non-draft) and is not merged by
  the worker.

## 5. Review findings

Round 1 review has not occurred yet; findings and resolutions will be
recorded in a later revision of this ledger if Gate 1 or PR review returns
any.
