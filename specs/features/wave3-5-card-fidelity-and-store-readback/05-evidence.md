# 05 — Phase 0 Evidence Ledger

- **Feature**: `wave3-5-card-fidelity-and-store-readback` (Wave 3.5, Item #63)
- **Phase**: Phase 0 — Spec Anchor (DRAFT; fresh Gate 1 approval pending; prior
  Gate 1 card invalidated by owner-approved Item 6 addition)
- **Base commit**: `ec6efb7c19337e9bda2bcb8fb23c2fd8e43ccead` (`origin/main`, v0.9.2)
- **Work branch**: `JustinIanAI/wave3-5-phase0-contract`
- **Worktree**: isolated worktree of `JustinIanAI/agent-lark-ui`
- **Date**: 2026-12-21
- **Revision**: Round 3 — Items 1–6 (Item 6 = `UX-008` table column-width
  non-linear damping + floor/cap; sole Round 3 review P2 finding resolved)
- **Contract hash (SHA-256 of frozen `04-contract.md`)**:
  `5983dea397cd0dddd0aba83713e96d38632343a036c85275b85ac50e11e60ff0`

## 1. Deliverables (exactly six files, all new)

| File | Bytes | Role |
| --- | --- | --- |
| `00-context.md` | 24067 | Problem framing, grounded baseline map (including UX-008 width baseline), scope, constraints, six-item traceability index |
| `01-decisions.md` | 42570 | Frozen ADRs `ADR-W35-001`–`ADR-W35-011` |
| `02-design.md` | 62599 | Implementation blueprint for all six items, including §7 UX-008 algorithm/examples/regressions |
| `03-tasks.md` | 21255 | Planned tasks `W35-T1`–`W35-T10` (incl. UX-008) and traceability |
| `04-contract.md` | 45681 | Requirements `REQ-W35-001`–`REQ-W35-020`, AC matrix `AC-01`–`AC-20`, scope, verification, allowed write scope |
| `05-evidence.md` | (this file) | Evidence ledger |

No file outside `specs/features/wave3-5-card-fidelity-and-store-readback/` was
created or modified. `git diff --name-only origin/main...HEAD` after commit is
expected to list exactly these six paths.

## 2. Baseline grounding

All capsule statements about existing code were verified against
`origin/main` at `ec6efb7` (`v0.9.2`) in this worktree, including:
`src/templates/pr-review.mjs` (states, top-level fields, URL validation,
review-matrix/link validation, header template, compile paths, warning
sanitization, option schema), `src/blocks.mjs` (`review_bug_matrix` validation,
schema, renderer), `src/im-capability.mjs` (`FEISHU_CARD_V2_PROFILE`, cell
profile predicate), `src/table-card.mjs` (mode resolution constants,
`maxVisualWidthForColumn` at `:824-838`, `resolveColumnWidths` at `:850-914`,
`resolveTableLayoutMode`/`renderTableElements` fallback to `kv_cards`),
`src/ui-composer.mjs` (evidence collapsible, matrix slotting, core block
order), `src/l4-pipeline.mjs` (warning whitelist and sanitization),
`src/reply.mjs` (header templates, UX-004 resolution, flags, `buildCardContent`
JSON-string return, `buildReplyPayloads`, `deliverReply`, main),
`src/hitl-card.mjs` (button constants, visual width, layout mode, header
mapping, option button, row-split label, controls, render),
`src/hitl-protocol.mjs` (option fields, normalization, `allow_input`),
`src/hitl-callback.mjs` (`choice_payload`), template modules and
`src/templates/external-template.mjs` (option schemas/keys),
`src/decision-send.mjs` (CLI flags/usage/parsing, store resolution,
`sendDecisionRequest` validation return semantics, failure envelope),
`src/channels/feishu.mjs` (allowed keys, forwarding), `src/config.mjs`
(env-file and store resolution, `loadConfig`), `src/hitl-store.mjs` (store
version, API, record shape top-level `request_id` and nested
`request: structuredClone(request)`), `src/bridge.mjs` (store construction),
`src/mcp-server.mjs` (tool schema, store resolver, send handler, warning
merge, failure mapping), `src/index.mjs`, and existing tests including
`test/table-card.test.mjs` (exact auto width assertions at `:529-627`,
explicit-width forwarding at `:683-734`), `test/templates-pr-review.test.mjs`,
`test/blocks.test.mjs`, `test/blocks-new-types.test.mjs`,
`test/cli-template.test.mjs`, `test/hitl-protocol.test.mjs`,
`test/hitl-card.test.mjs`, `test/mcp-server.test.mjs`,
`test/mcp-feed-dedup.test.mjs`, `test/cli-config-precedence.test.mjs`, and
`test/skill-drift.test.mjs`.

UX-008 baseline checks were run directly against `src/table-card.mjs`:
3-column max-width pattern `25:6:100` → `['19%','5%','76%']`; 5-column
pattern `28:2:2:2:4` → `['74%','5%','5%','5%','11%']`; four-column
`nativeSpec` test fixture → `['37%','25%','19%','19%']`. A repository-wide
test search confirmed only `test/table-card.test.mjs` asserts exact auto table
percentages. Existing table-width wording was verified in
`README.md:64-72`, `docs/protocol.md:136,171-183`, `docs/QUICKSTART.md:238-244`,
`docs/INTEGRATIONS.md:206-207`, `docs/AGENT-ONBOARDING.md:143-145`, and
`skills/agent-lark-ui/SKILL.md:38` (T8 updates these).

## 3. Phase 0 verification outputs

All commands were run in this worktree after the Round 3 UX-008 capsule
edits; outputs are actual.

| Check | Command | Result |
| --- | --- | --- |
| Tests (UTC) | `TZ=UTC npm test` | `tests 1636`, `pass 1636`, `fail 0`, `skipped 0`, `todo 0`, duration `37627.392875 ms` |
| Tests (Asia/Shanghai) | `TZ=Asia/Shanghai npm test` | `tests 1636`, `pass 1636`, `fail 0`, `skipped 0`, `todo 0`, duration `37522.19025 ms` |
| Docs onboarding guard | `npm run check:docs-onboarding` | `docs-onboarding-guard: OK` |
| Leak guard | `npm run check:leaks` | `check:leaks passed: 279 files scanned, 279 tracked, 0 findings` |
| Package tarball | `npm pack --dry-run --json` | `name: agent-lark-ui`, `version: 0.9.2`, `fileCount: 115`, `specsFiles: []` |
| Contract verifier | Portable `loopx-flow` contract verifier (`contract-spec verify --contract specs/features/wave3-5-card-fidelity-and-store-readback/04-contract.md --json` from the installed `loopx-flow` package) | `ok: true`, `goal_id: ""`, `zero_story: true`, `allowed_write_scopes_declared: true`, `allowed_write_scope_count: 78`, `errors: []` |
| `loopx-flow` availability | installed `loopx-flow` package CLI (`loopx-flow --help`) | `loopx-flow v1.2.4` help rendered (usage and commands listed) |
| Branch / base | `git rev-parse HEAD`; `git branch --show-current` | pre-commit HEAD `e16c6fe344a2f7a66050658eb75cdf973ebadb37`; `JustinIanAI/wave3-5-phase0-contract` |
| Restricted vocabulary / host-path scan | case-insensitive grep over the six capsule files for restricted vocabulary, personal identifiers, host service names, and host-local tool paths | 0 matches |

## 4. Evidence integrity notes

- The contract hash above is the SHA-256 of `04-contract.md` after all contract
  text was frozen; no edits to `04-contract.md` occur after this hash is
  recorded.
- This evidence ledger was updated after the Round 2 fixed addition of Item 6
  (`UX-008`) and the Round 3 regression-scope correction (unreachable `A > 1`
  forced-over-cap fixture removed; reachable `A = 1` over-cap and `A > 1`
  tight-budget fixtures locked); it changes no source, test, configuration, or
  contract text after freeze.
- The owner-approved addition of Item 6 invalidated the prior Gate 1 card;
  fresh Gate 1 review/approval is required before implementation.
- Phase 0 creates no implementation code, so there is no runtime behavior to
  demonstrate beyond the existing suite staying green and the structural
  contract verifier returning `ok:true`.
- Global LoopX registry state is environment-specific and is not used as a PR
  gate and not recorded as evidence here; only the portable contract verifier
  and `loopx-flow` availability are part of the reproducible verification.
- PR URL, PR number, and final HEAD SHA are reported through the coordinator
  handoff rather than embedded self-referentially in this file.
- The Phase 0 PR is opened Ready (non-draft) and is not merged by the worker;
  fresh Gate 1 approval remains with the reviewer/coordinator.

## 5. Round 1 review findings resolution

All 10 findings from the Round 1 review (`P0=0, P1=4, P2=6`) remain resolved in
the capsule:

- P1-1: `04-contract.md` §7 adds `test/blocks.test.mjs`,
  `test/cli-template.test.mjs`, and `test/mcp-feed-dedup.test.mjs`; also
  verified and aligned `test/blocks-new-types.test.mjs`,
  `test/mcp-server.test.mjs`, and `test/cli-config-precedence.test.mjs`
  assertions in `03-tasks.md` and `02-design.md` §8 (formerly §7; §7 is now
  UX-008).
- P1-2: `02-design.md` §6.1/§6.2 put feed-dedup strictly before Store path
  preflight/register, matching `04-contract.md` and `01-decisions.md`.
- P1-3: readback uses actual store fields `record.request_id` and
  `record.request?.request_id`; `request_id_mismatch` is in the closed reason
  enum across `01-decisions.md`, `02-design.md`, and `04-contract.md`.
- P1-4: `buildCardContent` keeps its JSON-string return; additive
  `buildCardContentWithMeta` returns `{content, warnings}`, and
  `buildReplyPayloads().warnings` / `deliverReply().warnings` carry the
  conflict warning.
- P2-5: custom-profile undersized cells are deterministic: layout delegates to
  `renderTableElements`, resolves to `kv_cards` (never forced `table`), and
  emits `REVIEW_MATRIX_CELL_WIDTH_EXCEEDED`.
- P2-6: ADR and design agree on multi-line-syntactic/collapsed rendered
  `module`/`summary` and exclusion of `files` from detector scoring.
- P2-7: aggregator pseudocode uses explicit per-severity accumulators and
  row/category shapes matching the described input.
- P2-8: invalid-intent error modes are closed per API: helper/render throw
  `RangeError`, `sendDecisionRequest` returns `{ok:false,error:{...}}` before
  feed/Store/render/send.
- P2-9: `diff_stats_only` token set covers `12 lines changed`,
  `12 insertions, 3 deletions`, and standard `git diff --stat` variants.
- P2-10: verification references are portable (no host-local temp path), and
  unrelated global registry noise was removed from the ledger.

## 6. Item 6 (`UX-008`) addition — owner-approved scope expansion

On 2026-12-21 the owner approved adding a 6th mandatory requirement,
`UX-008` (table dynamic column-width non-linear damping + floor/cap), to
Wave 3.5. The prior Gate 1 card is invalidated and this capsule is revised in
place within the same six Phase 0 files; no source, test, docs, package, or
version file is changed in Phase 0 (`0.9.2` unchanged; suite still 1636 tests).

- **Contract/design/ADR/task:** `04-contract.md` adds `REQ-W35-019`
  (algorithm) and `REQ-W35-020` (locked regression tests), `AC-19`/`AC-20`;
  `01-decisions.md` adds `ADR-W35-011` and updates ADR counts/qualifiers;
  `02-design.md` adds §7 with normative pseudocode, worked examples, and
  regression matrix (compatibility matrix becomes §8); `03-tasks.md` adds
  `W35-T10` and updates T8/T9 dependencies and definition of done;
  `00-context.md` adds Item 6 baseline/problem/deliverable/traceability.
- **Write scope:** `04-contract.md` §7 adds `src/table-card.mjs` and
  `test/table-card.test.mjs` (allowed write-scope count `76 → 78`; only
  `test/table-card.test.mjs` asserts exact auto table percentages); §9
  narrows `src/table-card.mjs` to `resolveColumnWidths` + JSDoc only (layout
  tiers/selection, validation, renderers, exports, profile limits unchanged).
  Docs/skill width wording is assigned to T8 (`docs/protocol.md`, `README.md`,
  `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`,
  `docs/AGENT-ONBOARDING.md`, `skills/agent-lark-ui/SKILL.md`).
- **Frozen algorithm:** auto columns only use
  `weight = Math.pow(Math.min(Math.max(1, maxVisualWidth), 48), 0.65)` (empty or
  zero/negative visual width → effective width `1`, weight `1`); explicit
  `width` strings stay verbatim and valid explicit `%` widths reserve
  `R = Math.min(99, E)`; auto budget `B = Math.max(A, 100 - R)`; nominal
  floor/cap is selected by **total table column count `N`** (`1:[100,100]`,
  `2:[20,80]`, `3:[16,58]`, `4:[14,55]`, `5:[12,52]`, `N>5:[1,100]`);
  effective bounds `floorEff = min(F_N, B/A)`, `capEff = max(C_N, B/A)` close
  tight (`B < F_N*A`, reachable for `A > 1`) and forced over-cap
  (`B > C_N*A`, reachable only at `A = 1` because `C_N >= 52` and for `A >= 2`,
  `C_N*A >= 52A > max(A, 100) >= B`) mixed explicit/auto cases via equal `B/A`
  splits with `floor/ceil` index tie; nominal cases use
  bounded water-filling `Σ clamp(λ*weight_i, floorEff, capEff) = B` and
  deterministic largest-remainder integer rounding (remainder desc, lower
  column index asc) so auto integers are `1..100`, strictly sum to `B`, and
  stay in `[F_N, C_N]` when feasible.
- **Mandatory regression locks:** 3-column check table `25:6:100` (all
  `16%..58%`, strict sum `100%`; deterministic `['33%','16%','51%']`);
  5-column review matrix `28:2:2:2:4` (col0 `<=52%` within `44%..52%` around
  expected `44–48%`, cols1–4 `>=12%`, strict sum `100%`; deterministic
  `['50%','12%','12%','12%','14%']`); mixed explicit `%` + auto; tight
  `autoBudget` for `A > 1` (`55%` + four auto → auto budget `45`, split
  `12/11/11/11`; and 3-column `80%` + two auto → `B = 20 < 16*2 = 32`,
  `['80%','10%','10%']`, auto sum `20`); forced over-cap at its only reachable
  size `A = 1` (`4 × 1%` + auto → auto `96%`; no `A > 1` over-cap fixture is
  required because it is mathematically unreachable); 1/2/4-column
  tables; empty/zero-width columns; 4-column `nativeSpec` existing expectation
  updates `['37%','25%','19%','19%']` → `['33%','25%','21%','21%']`, while
  equal/mixed/`120px`/all-explicit/overflow assertions and explicit-width
  forwarding remain unchanged.
- **Compatibility qualifier:** UX-008 is the single intentional global
  presentation change: legacy block structure/copy/validation/warnings/links
  and explicit widths stay byte-identical, while auto native-table percentages
  (including legacy review matrices) follow the new algorithm.

### Round 3 review fix (`P2=1`)

The Round 3 review verified all UX-008 arithmetic (`25:6:100` →
`33/16/51`, `28:2:2:2:4` → `50/12/12/12/14`, 78 scopes, zero contradictions)
with `P0=0 / P1=0 / P2=1`. The sole P2 finding was that the mandated
forced-over-cap `A > 1` regression was mathematically unreachable because
`C_N >= 52` implies `C_N*A >= 52A > max(A, 100) >= B` for `A >= 2`. The
capsule now removes that unreachable requirement across `00-context.md`,
`01-decisions.md`, `02-design.md`, `03-tasks.md`, `04-contract.md`, and this
ledger: reachable forced over-cap is tested at `A = 1` (`4 × 1%` + one auto →
auto `96%`), and `A > 1` closure is tested by reachable tight-budget fixtures
including 3-column explicit `80%` + two auto (`B = 20 < 16*2 = 32` →
`['80%','10%','10%']`, auto sum `20`). No source, test, configuration, or
version file changed; the `04-contract.md` hash above is recomputed and
re-pinned after the edit.

## 7. Post-edit confirmation

After writing this file, the following were re-run:

- `npm run check:leaks`
- portable `loopx-flow` contract verifier (`contract-spec verify --contract specs/features/wave3-5-card-fidelity-and-store-readback/04-contract.md --json`)
- restricted-vocabulary / host-path scan over all six capsule files
- `git status --short` and, after commit, `git diff --name-only origin/main...HEAD`

Actual outputs are reported in the worker handoff and summarized in §3 above;
the expected final state is: leak guard 0 findings, contract verifier
`ok:true` with the hash of `04-contract.md` unchanged, scan 0 matches, and
exactly six added capsule paths in the diff against `origin/main`.
