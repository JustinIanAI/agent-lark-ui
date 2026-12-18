# 05 — Quality & Verification Evidence

- **Feature**: `remaining-scene-templates`
- **Status**: Phase 0 spec-anchor evidence captured; **Round 1 revision
  committed** (closing Codex Round 1 findings P1 write-scope/test conflict,
  P2 subject_id bounds, P2 REQ traceability, P2 comparison-table aggregate
  limit, P3 Slice 2 CLI/MCP sync scope); **Round 2 revision committed**
  (closing Codex Round 2 findings: Slice 2 overview write scope sync,
  comparison-table aggregate rule in ADRs + TDD tests, REQ-RST-011 gate AC
  alignment, §5 prose cleanup); **Round 3 revision committed** (closing Codex Round 3 findings: exact template-literal formula markup in 01/02/04, U+FFA7 encoding corruptions, R2 heading update); **no implementation performed** (Gate 1 pending)
- **Branch**: `feat/remaining-scene-templates-spec`
- **Base**: `ec5778d24f39ce74cffe1febab776cd0f48cef6d` (`origin/main`,
  `v0.7.0`)
- **Date**: 2026-12-18
- **04-contract.md raw SHA-256 (Round 3 revision)**:
  `799bab4a03955d46603da757fb52f5a9708d8e327ddb700e064ef998861c81a6`
- **Prior Phase 0 hash (superseded)**:
  `0ae6fdb1a5a5f9a70680edf6e1c71083a8f0d8f6eaad146291016f21c480545d`
- **Round 1 revision hash (superseded)**:
  `aa2a84f11aa27fe76435ea2c1bce006f688cc9dcdb64ada234cafd3f65ea55cc`
- **Round 2 revision hash (superseded)**:
  `a52f1fbfe8e368980ce4ab3223969a3b15b76bfed3d25db22f352f2565f96dd8`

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

## 3. Phase 0 capsule verification (initial draft, superseded by §4)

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
  allowed write scope (including the five existing hardcoded-list test files
  and both CLI/MCP files in both slices), verification plan, dependency order,
  risks/review points; raw SHA-256 recorded in §4.
- `05-evidence.md` — this evidence file.

## 4. Round 1 revision closure (Codex findings P1–P3)

Codex Round 1 exact-head review (`9fab37714f0b2dc416419458f2f8548c0fd694c9`)
returned `REQUEST_CHANGES`; all findings closed in this revision:

| Finding | Closure |
|---|---|
| P1 — allowed write scope vs. green-test gate conflict | The five existing test files that hardcode the three-name built-in list (`test/templates-pr-review.test.mjs`, `test/template-catalog.test.mjs`, `test/mcp-external-template.test.mjs`, `test/review-round1.test.mjs`, `test/review-round2.test.mjs`) are added to the allowed write scope of **both** slices in `04-contract.md` §5 and `03-tasks.md` (Slice 1: three→six names; Slice 2: six→eight names; list-expectation updates only, all other assertions intact). `02-design.md` §2 module table now enumerates them explicitly instead of the vague `test/*`. |
| P2 — `subject_id` bounds inconsistency | Unified across `01-decisions.md`, `02-design.md`, and `04-contract.md` with single exact values and derivations: `execution-blocked` ≤ **146** (18+128), `risk-authorization` ≤ **147** (19+128), `release` ≤ **193** (8+120+1+64), `info-request` ≤ **141** (13+128), `resource-coordination` ≤ **150** (22+128). `00-context.md` glossary synced. |
| P2 — REQ traceability | `02-design.md`/`03-tasks.md` anchors corrected to `REQ-RST-001..012` (nonexistent 013/014 citations removed). `03-tasks.md` traceability summary now maps `REQ-RST-009..012`: REQ-RST-009/010 owned by S1-T4 (Slice 1 portion) and S2-T3 (final sync); REQ-RST-011/012 declared cross-cutting binding invariants of every template task and both verification gates. |
| P2 — comparison-table aggregate limit | Locked in `01-decisions.md` (ADR-RST-003/011), `02-design.md` §4.3/§8.3, and `04-contract.md` REQ-RST-001/REQ-RST-008: per option, `prosCell.length + consCell.length > MAX_TABLE_CELL_CHARS (10_000)` fails closed with `INVALID_TEMPLATE_INPUT` `{field:'unblock_options'\|'allocation_options', code:'INVALID_LENGTH'}` **during input validation** (not compile stage), mirroring `tech-decision.mjs`; per-cell ~5,029 chars at maximum input stays below `MAX_CELL_TEXT_LENGTH = 10_000`, so the aggregate check is the binding guard. |
| P3 — Slice 2 CLI/MCP sync scope | `src/decision-send.mjs` and `src/mcp-server.mjs` are now in the write scope of **both** slices (locked in ADR-RST-012 §9, `02-design.md` §9.2/§9.3, `03-tasks.md` S1-T4/S2-T3, `04-contract.md` §5): Slice 1 writes usage text/descriptor guidance for the first three templates; Slice 2 performs the final sync covering all five; no functional CLI/MCP behavior changes. |
| P3 — wording tightening | ADR-RST-013 §3 now defers exact per-field bounds to the `02-design.md` field tables (single-line ≤ 64–1000, multiline ≤ 1000–20000 per field; only `evidence_markdown` is 20000); `00-context.md` glossary uses the locked field name `operation.id`. |

## 4b. Round 2 revision closure (Codex findings)

Codex Round 2 exact-head review returned 4 findings; all closed in this
revision:

| Finding | Closure |
|---|---|
| Slice 2 overview write scope stale | `03-tasks.md` Slice 2 overview now lists `src/decision-send.mjs` (final usage-text sync) and `src/mcp-server.mjs` (final descriptor-guidance sync) plus the five hardcoded-list test files, matching S2-T3 and `04-contract.md` §5 exactly. |
| Comparison-table aggregate rule missing/inconsistent | Locked in `01-decisions.md` (ADR-RST-003 §3b and ADR-RST-011 §3b), `02-design.md` §4.3/§8.3, and `04-contract.md` REQ-RST-001/REQ-RST-008 + §8: per option, `prosCell.length + consCell.length > MAX_TABLE_CELL_CHARS (10_000)` fails closed with `INVALID_TEMPLATE_INPUT` `{field:'unblock_options'\|'allocation_options', code:'INVALID_LENGTH'}` **during input validation** (not compile stage), mirroring `tech-decision.mjs`; the contradictory §8 render-error bullet was replaced. TDD failure-path tests added to S1-T1 and S2-T2 RED checklists. |
| REQ-RST-011 gate AC misalignment | Both slice gates now list AC-13/AC-14 (`03-tasks.md` Slice 1 gate: AC-01..AC-14, AC-19, AC-20; Slice 2 gate: AC-11, AC-12, AC-13, AC-14, AC-21..AC-24), matching the cross-cutting claim in the traceability summary and `04-contract.md` AC matrix ("all" slices for AC-13/AC-14). |
| §5 prose pollutes contract-spec scopes | `04-contract.md` §5 prose converted to blockquote lines (parser skips `>`-prefixed lines); `contract-spec.js verify` now extracts exactly **32** real scope tokens (Slice 1 + Slice 2 real paths only), zero prose-polluted entries; `ok: true`. Nested-backtick rendering fixed in `02-design.md` §4.3 and `04-contract.md` REQ-RST-001. |

## 5. Hardened invariants (locked through Codex R3)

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

## 6. Round 1 revision verification (clean final tree)

| Check | Command | Observed result | Status |
|---|---|---|---|
| Contract structure | `node /private/tmp/loopx-flow-v124/lib/contract-spec.js verify --contract specs/features/remaining-scene-templates/04-contract.md --json` | `ok: true`, `goal_id: "PENDING-GATE1-REGISTRATION"`, `story_ids: []`, `zero_story: true`, `allowed_write_scopes_declared: true`, `errors: []`, 42 allowed write scope tokens | PASS (Round 1) |
| Contract raw hash | `shasum -a 256 specs/features/remaining-scene-templates/04-contract.md` | `aa2a84f11aa27fe76435ea2c1bce006f688cc9dcdb64ada234cafd3f65ea55cc` | RECORDED (superseded by §7) |
| Tests (UTC) | `TZ=UTC npm test` | `tests 704`, `pass 704`, `fail 0` (exit `0`) | PASS |
| Tests (Shanghai) | `TZ=Asia/Shanghai npm test` | `tests 704`, `pass 704`, `fail 0` (exit `0`) | PASS |
| Leak scan | `npm run check:leaks` | 0 findings | PASS |
| Pack contents | `npm pack --dry-run --json` | 65 files, 0 `specs/` entries | PASS |
| Registry after revision | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (byte-identical to baseline) | PASS |
| LoopX doctor | `/private/tmp/loopx-flow-v124/bin/loopx-flow doctor` | exit `0`; 1 non-blocking branch-protection warning; no blocking error | PASS (exit 0, warning noted) |
| LoopX L0 pre-review | `/private/tmp/loopx-flow-v124/bin/loopx-flow pre-review --l0-only --json` | exit `0`; `{"ok": true, "status": "passed", "violations": []}` | PASS |
| Working tree scope | `git diff --name-only origin/main...HEAD` (after commit) | exactly the six capsule files under `specs/features/remaining-scene-templates/` | PASS |

Registry integrity holds across the Round 1 revision: before, during, and after
all capsule edits the registry SHA-256 remains
`9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`.

## 7. Round 2 revision verification (clean final tree)

| Check | Command | Observed result | Status |
|---|---|---|---|
| Contract structure | `node /private/tmp/loopx-flow-v124/lib/contract-spec.js verify --contract specs/features/remaining-scene-templates/04-contract.md --json` | `ok: true`, `goal_id: "PENDING-GATE1-REGISTRATION"`, `story_ids: []`, `zero_story: true`, `allowed_write_scopes_declared: true`, `errors: []`, **32** allowed write scope tokens (zero prose-polluted entries) | PASS |
| Contract raw hash | `shasum -a 256 specs/features/remaining-scene-templates/04-contract.md` | `a52f1fbfe8e368980ce4ab3223969a3b15b76bfed3d25db22f352f2565f96dd8` | RECORDED |
| Tests (UTC) | `TZ=UTC npm test` | `tests 704`, `pass 704`, `fail 0` (exit `0`) | PASS |
| Tests (Shanghai) | `TZ=Asia/Shanghai npm test` | `tests 704`, `pass 704`, `fail 0` (exit `0`) | PASS |
| Leak scan | `npm run check:leaks` | 0 findings | PASS |
| Pack contents | `npm pack --dry-run --json` | 65 files, 0 `specs/` entries | PASS |
| Registry after revision | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (byte-identical to baseline) | PASS |
| LoopX doctor | `/private/tmp/loopx-flow-v124/bin/loopx-flow doctor` | exit `0`; 1 non-blocking branch-protection warning; no blocking error | PASS (exit 0, warning noted) |
| LoopX L0 pre-review | `/private/tmp/loopx-flow-v124/bin/loopx-flow pre-review --l0-only --json` | exit `0`; `{"ok": true, "status": "passed", "violations": []}` | PASS |
| Working tree scope | `git diff --name-only origin/main...HEAD` (after commit) | exactly the six capsule files under `specs/features/remaining-scene-templates/` | PASS |

Registry integrity holds across the Round 2 revision: before, during, and after
all capsule edits the registry SHA-256 remains
`9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`.

## 8. Round 3 revision closure (Codex findings)

Codex Round 3 exact-head review (`703cb2bb0f7cbd86442cb7fc00c60c9f1ce1ae92`)
returned `REQUEST_CHANGES`; all findings closed in this revision:

| Finding | Closure |
|---|---|
| P2 — locked aggregate formula written with broken expression in `02`/`04` | `02-design.md` §4.3 and `04-contract.md` REQ-RST-001 now state the exact expression as a fenced `js` code block matching `tech-decision.mjs` verbatim: ``pros.map((item) => `- ${item}`).join('\n')`` — template literal (interpolating) + single-backslash newline join; the double-quoted non-interpolating `"- ${item}"` and literal `"\\n"` (which produced 108 chars, not ~5,029) are gone. The ~5,029-char derivation is now explicitly tied to this exact expression. |
| P3 — broken nested-backtick markup in `01` | `01-decisions.md` ADR-RST-003 §3b now uses the same fenced `js` code block for the expression instead of nested single backticks; identical expression across `01`/`02`/`04`. |
| P3 — U+FFA7 encoding corruptions in `05` | All three literal U+FFA7 (HALFWIDTH HANGUL LETTER TIKEUT) characters replaced with `§` (`05-evidence.md` status line, closure table, verification table); zero U+FFA7 chars remain across all six capsule files (verified by scan). |
| P3 — stale R2 wording | §5 heading now reads "Hardened invariants (locked through Codex R3)". |

## 9. Round 3 revision verification (clean final tree)

| Check | Command | Observed result | Status |
|---|---|---|---|
| Contract structure | `node /private/tmp/loopx-flow-v124/lib/contract-spec.js verify --contract specs/features/remaining-scene-templates/04-contract.md --json` | `ok: true`, `goal_id: "PENDING-GATE1-REGISTRATION"`, `story_ids: []`, `zero_story: true`, `allowed_write_scopes_declared: true`, `errors: []`, **32** allowed write scope tokens (zero prose-polluted entries) | PASS |
| Contract raw hash | `shasum -a 256 specs/features/remaining-scene-templates/04-contract.md` | `799bab4a03955d46603da757fb52f5a9708d8e327ddb700e064ef998861c81a6` | RECORDED |
| U+FFA7 scan | `node -e` check over all six capsule files (`s.includes("\uffa7")` per file) | `ZERO_UFFA7_OK` — 0 in all six files | PASS |
| Tests (UTC) | `TZ=UTC npm test` | `tests 704`, `pass 704`, `fail 0` (exit `0`) | PASS |
| Tests (Shanghai) | `TZ=Asia/Shanghai npm test` | `tests 704`, `pass 704`, `fail 0` (exit `0`) | PASS |
| Leak scan | `npm run check:leaks` | 0 findings | PASS |
| Pack contents | `npm pack --dry-run --json` | 65 files, 0 `specs/` entries | PASS |
| Registry after revision | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (byte-identical to baseline) | PASS |
| LoopX doctor | `/private/tmp/loopx-flow-v124/bin/loopx-flow doctor` | exit `0`; 1 non-blocking branch-protection warning; no blocking error | PASS (exit 0, warning noted) |
| LoopX L0 pre-review | `/private/tmp/loopx-flow-v124/bin/loopx-flow pre-review --l0-only --json` | exit `0`; `{"ok": true, "status": "passed", "violations": []}` | PASS |
| Working tree scope | `git diff --name-only origin/main...HEAD` (after commit) | exactly the six capsule files under `specs/features/remaining-scene-templates/` | PASS |

Registry integrity holds across the Round 3 revision: before, during, and after
all capsule edits the registry SHA-256 remains
`9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`.

## 10. Round 4 revision closure (Codex findings)

Codex Round 4 exact-head review confirmed every technical fix passed, with
one literal-character slip: two literal U+FFA7 characters remained in this
file's prose (Round 3 closure table row and the U+FFA7 scan row). Closed:
both descriptions now write U+FFA7 in ASCII; the literal codepoint is never
embedded anywhere in the six capsule files. Verified:
`node -e` scan over all six files prints `ZERO_UFFA7_OK`.
`04-contract.md` untouched in this revision (raw SHA-256 unchanged:
`799bab4a03955d46603da757fb52f5a9708d8e327ddb700e064ef998861c81a6`).

## 11. Slice 1 implementation evidence (PR #13)

Implementation of Slice 1 built-in templates `execution-blocked`,
`risk-authorization`, `release-approval` + drift-locked references + CLI/MCP/test
sync on branch `feat/remaining-templates-slice1-ops` (base `32067d0`,
PR #13, initially opened at head `2c0b307`, then security-fix head
`e97a4fd`, then Round 1 review-fix head `e97a4fd` + this revision).

### 11.1 Codex Round 1 review closure (all findings closed via strict TDD)

Codex Round 1 verdict REQUEST_CHANGES at head `e97a4fd` raised four
findings; all closed on the clean tree with red-then-green tests:

1. **P1 `risk-authorization` subject_id re-binding secret bypass (closed).**
   Root cause: the re-binding only checked `subject_id.includes('[REDACTED]')`
   and re-wrote the raw id, so (a) a configured secret overlapping the fixed
   prefix (e.g. `risk-authorization:`, `authorization:`, `risk-`) was
   re-introduced verbatim into `request.subject_id` and
   `blocks[actions].request.subject_id`; (b) a configured secret colliding
   with the default marker (e.g. `RED`, `[REDACTED]`) made the marker check
   fail, skipping re-binding and degrading `subject_id` to `risk-[REMOVED]`.
   Fix: re-binding now triggers whenever the sanitized `subject_id` differs
   from the locked `risk-authorization:<operation.id>` binding; the re-bound
   id is scrubbed against configured secrets (fail closed
   `SECRET_IN_SUBJECT` on overlap); and the full assembled subject_id is
   checked for configured-secret overlap (fail closed). Marker collisions
   re-bind correctly again. Tests:
   `test('RA subject_id re-binding: prefix-overlapping secrets fail closed
   and marker collisions still rebind')` (RED before fix: prefix secret
   compiled with `ok:true` and leaked; GREEN after).

2. **P2 `release-approval` card header (closed).** Implementation and test
   now emit the locked `[Release Approval · <source_bot>] <title>` header
   (`src/templates/release-approval.mjs` buildCard) instead of
   `[Release · ...]`. Test assertion updated in lockstep.

3. **P2 required-array error envelope (closed).** `attempted_steps`
   (`execution-blocked`) and `breaking_changes` (`release-approval`) are
   required evidence per frozen contract; field-level wrong-type (and
   blank/over-limit) input now returns `MISSING_REQUIRED_EVIDENCE` with a
   `missing[]` entry instead of `INVALID_TEMPLATE_INPUT`. Implementation:
   wrong-type branch pushes `missingEntry(...)`; item-level failures remain
   `INVALID_TEMPLATE_INPUT` errors. Tests updated in both suites.

4. **P3 direct-helper template-field scrubbing (closed).**
   `validateRiskAuthorizationInput` success output and
   `sanitizeDiagnostics` now scrub the fixed `template` field through
   `sanitizeTemplatePayload`/`sanitizeTemplateDiagnostic`, satisfying
   REQ-RST-011 for direct helper callers (registry/CLI/MCP paths were
   already scrubbed by the outer payload sanitizer).

### 11.2 Verification on the clean tree (Round 1 revision)

| Check | Command | Observed | Status |
|---|---|---|---|
| Tests (UTC) | `TZ=UTC npm test` | 727 tests, 727 pass, 0 fail | PASS |
| Tests (Asia/Shanghai) | `TZ=Asia/Shanghai npm test` | 727 tests, 727 pass, 0 fail | PASS |
| Leak scan | `npm run check:leaks` | 154 files scanned, 154 tracked, 0 findings | PASS |
| Skill references | `node -e` byte-compare vs `getSchema()` | all 6 references byte-identical (regenerated after fixes) | PASS |
| Pack contents | `npm pack --dry-run --json` | new templates/references/examples included, 0 `specs/` entries | PASS |
| Frozen capsule 00–04 | `git diff origin/main -- <file>` | zero diff; `04-contract.md` SHA-256 `799bab4a03955d46603da757fb52f5a9708d8e327ddb700e064ef998861c81a6` | PASS |
| Registry | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` | PASS |
| Versions | `package.json` / `MCP_SERVER_VERSION` | `0.7.0` unchanged | PASS |

Frozen capsule integrity holds across this revision: `00`–`04` remain
byte-identical to the merged capsule; only `05-evidence.md` (this file) is
updated, as the capsule allows.
