# 05 — Quality & Verification Evidence

- **Feature**: `remaining-scene-templates`
- **Status**: Phase 0 spec-anchor evidence captured; **no implementation
  performed** (Gate 1 pending)
- **Branch**: `feat/remaining-scene-templates-spec`
- **Base**: `ec5778d24f39ce74cffe1febab776cd0f48cef6d` (`origin/main`,
  `v0.7.0`)
- **Date**: 2026-12-18
- **04-contract.md raw SHA-256 (Phase 0 revision)**:
  `0ae6fdb1a5a5f9a70680edf6e1c71083a8f0d8f6eaad146291016f21c480545d`

This file records only commands actually executed in this worktree and their
observed output. Phase 0 made no production code, dependency/version change,
registry write, Gate 1 approval, merge, or release.

## 1. Phase 0 scope boundary

- **Allowed files (this PR)**: exactly the six Feature Capsule files under
  `specs/features/remaining-scene-templates/`:
  `00-context.md`, `01-decisions.md`, `02-design.md`, `03-tasks.md`,
  `04-contract.md`, `05-evidence.md`.
- **Zero production changes**: no edits to `src/`, `bin/`, `test/`, `skills/`,
  `examples/`, `docs/`, `README.md`, `CHANGELOG.md`, `package.json`,
  `package-lock.json`, or `~/.loopx/registry.global.json`.
- **Gate discipline**: contract status remains `DRAFT`; LoopX goal remains
  `PENDING-GATE1-REGISTRATION`; `03-tasks.md` checkboxes remain unchecked;
  Gate 1/Gate 2 are not self-approved; PR is opened Ready for human review
  (`isDraft: false`) without merge or registry mutation.
- **Direction**: Direction B — Slice 1 high-urgency engineering operations
  templates (`execution-blocked`, `risk-authorization`, `release-approval`)
  and Slice 2 collaboration & coordination templates (`info-request`,
  `resource-coordination`) plus the final docs/SKILL sync.

## 2. Baseline evidence (pre-Phase 0, committed base `ec5778d`)

Environment: macOS (darwin 24.3.0), Node.js `v26.3.0`, npm `11.16.0`; LoopX
flow v1.2.4 executed from the read-only exported copy at
`/private/tmp/loopx-flow-v124/bin/loopx-flow`.

| Check | Command | Observed result | Status |
|---|---|---|---|
| Base commit | `git rev-parse origin/main` | `ec5778d24f39ce74cffe1febab776cd0f48cef6d` | PASS |
| Feature branch | `git branch --show-current` | `feat/remaining-scene-templates-spec` | PASS |
| Baseline tests (UTC) | `TZ=UTC npm test` | `tests 704`, `pass 704`, `fail 0`, exit `0` | PASS (baseline) |
| Registry before | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` | RECORDED |
| Baseline LoopX doctor | `/private/tmp/loopx-flow-v124/bin/loopx-flow doctor` | exit `0`; 1 non-blocking environment warning (`branch_protection_check_v0` missing for `single_owner`, `reasons:["protection_missing"]`); no blocking error | PASS (exit 0, warning noted) |
| Baseline LoopX L0 pre-review | `/private/tmp/loopx-flow-v124/bin/loopx-flow pre-review --l0-only --json` | exit `0`; `ok: true` | PASS |

## 3. Phase 0 capsule verification

| Check | Command | Observed result | Status |
|---|---|---|---|
| Contract structure | `node /private/tmp/loopx-flow-v124/lib/contract-spec.js verify --contract specs/features/remaining-scene-templates/04-contract.md --json` | `ok: true`, `goal_id: "PENDING-GATE1-REGISTRATION"`, `story_ids: []`, `zero_story: true`, `allowed_write_scopes_declared: true`, `errors: []`, 28 allowed write scope tokens | PASS |
| Contract raw hash | `shasum -a 256 specs/features/remaining-scene-templates/04-contract.md` | `0ae6fdb1a5a5f9a70680edf6e1c71083a8f0d8f6eaad146291016f21c480545d` | RECORDED |
| Tests (no production changes) | `TZ=UTC npm test` | `tests 704`, `pass 704`, `fail 0` (exit `0`) | PASS |
| Tests (Shanghai timezone) | `TZ=Asia/Shanghai npm test` | `pass 704`, `fail 0` (exit `0`) | PASS |
| Leak scan (capsule added) | `npm run check:leaks` | 0 findings | PASS |
| Pack contents | `npm pack --dry-run --json` | 0 `specs/` entries | PASS |
| Registry after | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (byte-identical to baseline) | PASS |
| LoopX doctor | `/private/tmp/loopx-flow-v124/bin/loopx-flow doctor` | exit `0`; `[i] Doctor 完成（1 项环境告警）`; warning: branch protection missing for `single_owner` (`branch_protection_check_v0.ok=false`, `reasons:["protection_missing"]`); non-blocking | PASS (exit 0, warning noted) |
| LoopX L0 pre-review | `/private/tmp/loopx-flow-v124/bin/loopx-flow pre-review --l0-only --json` | exit `0`; `{"ok": true, "status": "passed", "violations": []}` | PASS |
| Working tree scope | `git diff --name-only origin/main...HEAD` (after commit) | exactly the six capsule files under `specs/features/remaining-scene-templates/` | PASS |

### 3.1 Registry integrity

- Before Phase 0:
  `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`
- After Phase 0 capsule verification:
  `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`
- `loopx-flow doctor` and `pre-review` are read-only for this workflow and run
  from the exported v1.2.4 copy; the registry file is byte-identical.

### 3.2 Capsule contents captured

- `00-context.md` — context, verified baseline facts, source anchors, goals/
  non-goals, actors, glossary, Direction B description, Phase 0 boundary.
- `01-decisions.md` — ADR-RST-001..014 (two slices, per-template field/
  blocks/card designs, registry extension + final sync, shared sanitizer
  reuse, Phase 0 boundary).
- `02-design.md` — architecture overview, module responsibilities, shared
  conventions, exact per-template field/block/card tables, registry/CLI/MCP/
  Skill integration, compatibility matrix.
- `03-tasks.md` — Gate rules, baseline, Slice 1 tasks `S1-T1`..`S1-T5`,
  Slice 2 tasks `S2-T1`..`S2-T4`, TDD RED→GREEN→REFACTOR checklists (all
  unchecked/not started), write scopes, dependencies, AC mappings,
  traceability summary.
- `04-contract.md` — DRAFT contract with 12 structured requirements
  `REQ-RST-001..012`, Feature-level AC matrix `AC-01..AC-24`, scope/non-goals,
  allowed write scope, verification plan, dependency order, risks/review
  points; raw SHA-256
  `0ae6fdb1a5a5f9a70680edf6e1c71083a8f0d8f6eaad146291016f21c480545d`.
- `05-evidence.md` — this evidence file.

## 4. Hardened invariants locked for Codex R1

1. **100% sanitizer reuse**: all five templates route inputs, rendered cards,
   options, schemas, minimal examples, descriptors, and diagnostics through
   `src/templates/sanitize.mjs` (configured-secret-first + non-colliding
   marker reconciliation + domain-separated URL sanitization with
   `#fragment`/redirect stripping & non-URL full free-text fallback + pre-URL
   C0/C1 rejection) and `src/templates/example-safe.mjs` (compilable minimal
   examples even under active configured secrets overlapping `http`/`https`
   or `[REDACTED]`).
2. **Protocol & schema consistency**: `allow_input: false` default on all 5
   templates (Path 1); `FORBIDDEN_KEYS` recursive rejection; `UNKNOWN_FIELD`
   folded no-echo diagnostics (`'$'` or container path, zero raw key/value
   echo); `MISSING_REQUIRED_EVIDENCE` self-healing hints; bounded string/list
   lengths matching `v0.7.0` caps; per-kind `options` alignment; compilation
   strictly via `src/blocks.mjs` + `validateDecisionRequest()`.
3. **Built-in registry collision protection** automatically covers all 8
   built-in names so external declarative templates cannot shadow any of them
   (`TEMPLATE_NAME_CONFLICT`).
4. **Drift-locked Skill references**: byte-identical
   `skills/agent-lark-ui/references/<template>.json` for all 5 new
   templates, progressive disclosure index in `SKILL.md` (35–50 lines), and
   `npm pack` inclusion with ZERO `specs/` leakage.
5. **Zero open A/B ambiguities**: exact field names, required/optional
   flags, max lengths, default options, `subject_id`/`subject_revision`
   binding rules, and error codes locked across `01-decisions.md`,
   `02-design.md`, `03-tasks.md`, and `04-contract.md`.
