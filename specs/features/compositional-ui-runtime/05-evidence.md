# 05 — Quality & Verification Evidence

- **Feature**: `compositional-ui-runtime`
- **Status**: Phase 0 spec-anchor evidence captured (Round 1 + Round 2 +
  Round 3 reviews closed). No implementation exists yet, so all runtime
  evidence is the Phase 0 baseline verification of the six-file capsule
  against the shipped `v0.8.0` tree (base
  `26f44286e3faa28df3d094fa956d073c705a30a1`).
- **Branch**: `feat/v090-compositional-ui-runtime-spec`
- **Base**: `26f44286e3faa28df3d094fa956d073c705a30a1` (`origin/main`,
  `v0.8.0`)
- **Date**: 2026-12-19
- **Prior reviewed heads (audit chain)**: R1 `0ac8c0010b3e7c4789e90c6f48e4ac751efb165d`,
  R2 `6b01c81cc048d65691ab6dbc7eabad76b74d67e0`, R3
  `893c074af226c12cc48493373fb4d345fc621f0f` (all superseded by
  this revision)
- **04-contract.md raw SHA-256**: recorded in §6 after the final write

This file records only commands actually executed and their observed
output. No Gate 1 or Gate 2 approval is claimed here.

## 0. Round 1 review closure (Codex, all P1 + P2 closed inside the capsule)

Every blocker and note below was verified against the real `v0.8.0` tree
before the fix was written; each fix lands in the named capsule file(s)
only. Zero `src/`, `bin/`, `test/`, `package.json`, `skills/`, or `README.md`
change accompanies this revision.

| ID | Finding (abridged) | Verified against | Fix location |
|---|---|---|---|
| BLOCK-1 | Missing write-scope path `src/templates/external-template.mjs` (its hardcoded 5-type `BLOCK_TYPES` allowlist must grow additively) | `src/templates/external-template.mjs:59` (`BLOCK_TYPES = ['summary','callout','collapsible','divider','image']`) and `:1120-1129` (fail-closed `UNKNOWN_BLOCK_TYPE`) — real | 01 §ADR-CU-005, 02 §Architecture, 04 §5 (Slice 1 gains the module + `test/external-template-format.test.mjs`); behavior contract completed in Round 2 (see §0.1) |
| BLOCK-2 | `test/table-card.test.mjs` scope/edit rules contradictory (listed as append-only while new cases belong elsewhere) | real file exists; safe-link cases are new surface | 01 §ADR-CU-011, 03 S1-T5, 04 §5 note: `test/table-card.test.mjs` is ZERO-edit; all cases in new `test/table-card-links.test.mjs` |
| BLOCK-3 | `column_set` schema said `columns[].fields`, real shape is `columns[].elements` | `src/hitl-card.mjs:432-441` (`buttonRow` → `columns: [{tag:'column', elements:[button]}]`) — real | 01 §ADR-CU-003, 02 §2.2, 04 REQ-CU-002 |
| BLOCK-4 | `layout_hint` contradiction: third schema property vs "+2 properties only" | MCP/CLI carry `layout_hint` & `profile`; JSON-RPC cannot pass functions | 01 §ADR-CU-009, 02 §3.3, 03 S2-T3, 04 REQ-CU-010: `layout_hint` rides the compile CONTEXT arg (`compilePrReviewInput(input, {layoutHint})`), not the input schema |
| BLOCK-5 | Absent adapter must NOT emit `COMPOSER_ADAPTER_FALLBACK` | absent adapter is the normal path | 01 §ADR-CU-008 item 4, 02 §2.4 + §5.2, 03 S2-T2, 04 REQ-CU-009 + AC-18/AC-19 |
| BLOCK-6 | UX-005 normalizer return shape & `OVERSIZED_BLOCK_FOLDED` handling underspecified | renderer owns `collapsible_panel`; normalizer must stay pure Markdown→Markdown | 01 §ADR-CU-004, 02 §2.3, 03 S1-T3, 04 REQ-CU-004: return `{ text, warnings: object[], folded: object[] }`; folded[] carries `{placeholder, content, chars}`; renderer emits the collapsible |
| BLOCK-7 | URL/image detection regexes + warning channel alignment | `src/reply.mjs:1021-1028` `normalizeTableRow` merges surplus cells (never truncates) | 01 §ADR-CU-006, 02 §2.6, 03 S1-T5, 04 REQ-CU-006: span-first/tag-first detection, typed channel via `renderTableElements(tableSpec, {profile, warnings})` last param (first parameter is `tableSpec`, per 02 §2.6), `UNSAFE_CELL_LINK_REJECTED` |
| P2 | Scope-count error (draft said 14 + 15, 0 shared) | real split has one shared file | 04 §5 + this file §3/§4: Slice 1 = 17, Slice 2 = 16 (Round 3 adds `src/index.mjs` to Slice 2), shared = 1 (`test/cli-template.test.mjs`), unique = 32 |
| P2 | MCP `composer_adapter` wire shape | `ComposerAdapter` is a programmatic JS/ESM API; JSON-RPC carries a name string | 01 §ADR-CU-010, 02 §3.5, 04 REQ-CU-011/REQ-CU-012: `composer_adapter_name` string; `registerComposerAdapter` for JS; MCP accepts `layout_hint` + `composer_adapter_name`; CLI accepts `layout_hint` / `capability-profile` / `composer-timeout` |
| P2 | Budget-guard return API & default activation | guard must be ON by default | 01 §ADR-CU-012, 02 §3.2 + §3.3, 03 S2-T3, 04 REQ-CU-003/REQ-CU-010 + AC-26: `renderBlocksToElementsGuarded(blocks, {profile, applyBudgetGuard=true, warnings=[]})` → `{elements, warnings}`; `applyBudgetGuard: false` is raw-debug only; guard is card-level (reply path does not run it) |
| P2 | `native_table_max_rows` unconsumed | profile field must gate the rows rung | 01 §ADR-CU-002/003 (rung 2 now three-way), 02 §2.2, 03 S1-T1/S1-T2, 04 REQ-CU-001/REQ-CU-003: range 1..10_000, consumed by rung 2 with residual `bytes_over`/`elements_over` warning (AC-04 pins it) |
| P2 | Incomplete field bounds | bounds must be total | 02 §2.5 AND 04 REQ-CU-005 (Round 2): `CHECKLIST_ITEM_ID_MAX=64`, `CHECKLIST_ITEM_LABEL_MAX=200`, `DIFF_SUMMARY_KEY_FILE_MAX=200`, `MATRIX_CATEGORY_MAX=200`, `REVIEW_LINK_LABEL_MAX=200`, `REVIEW_LINK_URL_MAX=2000`, `METRIC_ROW_VALUE_FALLBACK_VISUAL_WIDTH=32` all mirrored into the normative REQ |
| P2 | AC traceability gaps | AC matrix must map to REQs | 03 traceability table fully corrected (Round 2): every REQ/AC ID exists in 04 (REQ-CU-001..015, AC-01..AC-29); AC coverage is AC-01..AC-28 + AC-29 |
| P2 | SKILL.md headroom | 47 lines, bound 35–50 | 01 §ADR-CU-011: merge strategy net delta ≤ +2, ceiling 49 lines |

## 0.1 Round 2 review closure (Codex, all 2 P1 + 8 P2 closed inside the capsule)

Round 2 reviewed exact head `6b01c81cc048d65691ab6dbc7eabad76b74d67e0`. All
mechanical gates were already green; the findings were contract-completeness
residuals. Each fix was verified against the real `v0.8.0` tree and lands
in the named capsule file(s) only.

| ID | Finding (abridged) | Fix location |
|---|---|---|
| P1-1 | external-template behavior existed only as an ADR paragraph — no design subsection, no task, no REQ/AC | 02 §2.7 (full external-template behavior contract: additive allowlist, identical field sets via delegated validation, `when_field` gating, `actions` FORBIDDEN, normalization-before-validation); 03 S1-T4b (RED/GREEN/Verify task); 04 REQ-CU-015 + AC-29 |
| P1-2 | `--composer-adapter <name>` CLI flag asserted in ADR/REQ-CU-012 but absent from REQ-CU-011/AC-21/02 §3.4/03 S2-T4, contradicting "MCP/CLI accept layout_hint & profile only" | ONE consistent rule locked everywhere: `ComposerAdapter` is strictly a programmatic JS/ESM extension point — NO `--composer-adapter` CLI flag, NO MCP wire field carrying a function; CLI public flags are exactly `--layout-hint` / `--capability-profile` / `--composer-timeout`; MCP carries `composer_adapter_name` (name string only). Fixed in 01 §ADR-CU-010, 02 §3.4, 03 S2-T4, 04 REQ-CU-011/REQ-CU-012/AC-21, and this table |
| P2-1 | `native_table_max_rows` omitted from ADR-CU-003 rung 2; AC-03/AC-11 mis-cited as pinning its consumption | 01 §ADR-CU-003 rung 2 now three-way (columns OR rows OR cell width); 04 REQ-CU-001 citation corrected to AC-04 (rung consumption) + REQ-CU-005/006 (matrix renderer reads `native_table_max_columns` — a DISTINCT field, per Round 3 P2-4) |
| P2-2 | Field bounds existed only in 02 §2.5, missing from normative REQ-CU-005 | 04 REQ-CU-005 now carries every bound: `METRIC_ROW_LABEL_MAX=200`, `METRIC_ROW_VALUE_MAX=200`, `METRIC_ROW_DELTA_MAX=64`, `METRIC_ROW_VALUE_FALLBACK_VISUAL_WIDTH=32`, `CHECKLIST_ITEM_ID_MAX=64`, `CHECKLIST_ITEM_LABEL_MAX=200`, `DIFF_SUMMARY_KEY_FILE_MAX=200`, `MATRIX_CATEGORY_MAX=200`, `REVIEW_LINK_LABEL_MAX=200`, `REVIEW_LINK_URL_MAX=2000` |
| P2-3 | 03 traceability cited nonexistent REQ-CU-015/AC-29 and mis-mapped S1-T6/S2-T3..T6 | 03 traceability table rebuilt: REQ-CU-001..015 and AC-01..AC-29 all exist in 04; S1-T6 → REQ-CU-007/AC-08+AC-14; S2-T3 → REQ-CU-010/AC-20+AC-26; S2-T4 → REQ-CU-011+012/AC-21+AC-22; S2-T5 → REQ-CU-013/AC-23+AC-27; S2-T6 → REQ-CU-014/AC-24+AC-27+AC-28; S1-T4b → REQ-CU-015/AC-29 (S2-T5/AC-25 and S1-T7/AC-24 corrections landed in Round 3, see §0.3) |
| P2-4 | `00-context.md` still claimed malformed/>5-column tables are "passed through verbatim or rejected outright" (real v0.8.0 merges surplus cells and degrades wide tables) | 00 §1 item 3 rewritten to the real facts: `normalizeTableRow` merges surplus cells (`src/reply.mjs:1021-1028`), >5-column tables auto-degrade to `wide_fallback` (`src/table-card.mjs:734`), nothing emits structured warnings |
| P2-5 | `folded[] → collapsible_panel` renderer wiring had no task/test/interface | 02 §3.1 (reply wiring: placeholder-segment substitution, position preserved, 1:1 ownership, no chunk-span) + §3.2 (blocks wiring: shared `foldedEntriesToPanelElements` helper, `folded` as an OPTIONS-OBJECT FIELD of the two-argument guarded call — Round 3 P2-3); 03 S1-T6 gains the oversized-branch test; 04 REQ-CU-004 (helper export) + REQ-CU-007 + AC-08 (folded→panel assertion) carry the wiring contract |
| P2-6 | 05-evidence closure-table citations wrong (02 §2.5/S1-T5 for BLOCK-1; S2-T4/AC-05 for BLOCK-5; S1-T4 for BLOCK-7; "MCP/CLI accept layout_hint & profile only"; AC-01..AC-26) | This table corrected: BLOCK-1 → 02 §Architecture (+ Round 2 §2.7/S1-T4b/REQ-CU-015/AC-29); BLOCK-5 → 03 S2-T2 + AC-18/AC-19; BLOCK-7 → 03 S1-T5 with the real `renderTableElements(tableSpec, …)` signature; CLI/MCP rule restated per P1-2; AC coverage is AC-01..AC-29 |
| P2-7 | ADR-CU-008 timeoutMs sentence garbled; no explicit hard cap | 01 §ADR-CU-008 item 1 rewritten: `null` disables, non-positive/non-finite → default 250 ms, hard cap 10 000 ms (clamped); mirrored in 04 REQ-CU-009 and 03 S2-T2 tests |
| P2-8 | Minor: locked-codes list missed `UNSAFE_CELL_LINK_REJECTED`; "REPLACACED" typo; "every v0.9.0 render path" over-claim; §2.6 signature unstated; `src/index.mjs` unclear | 02 §4.2 adds `UNSAFE_CELL_LINK_REJECTED`; 01 typo fixed; guard activation scoped to card-level render paths (reply path does not run the guard — 01 §ADR-CU-012); 02 §2.6 states `renderTableElements(tableSpec, { profile, warnings })`; 04 REQ-CU-014 records the `src/index.mjs` additive re-export decision (scope membership completed in Round 3, see §0.3) |

## 0.3 Round 3 review closure (Codex, all 2 P1 + 4 P2 closed inside the capsule)

Round 3 reviewed exact head `893c074af226c12cc48493373fb4d345fc621f0f`. All
mechanical gates were already green; the findings were six tiny residuals.
Each fix lands in the named capsule file(s) only.

| ID | Finding (abridged) | Fix location |
|---|---|---|
| P1-1 | REQ-CU-014 required `src/index.mjs` re-exports but the file was outside the §5 allowed write scope (contradicting §8/AC-24/AC-25), with no task step for it | 04 §5 Slice 2 gains `src/index.mjs` (scope now 17 + 16 − 1 shared = 32 unique); 04 REQ-CU-014 rewritten to point at the scope membership + task; 03 gains task S2-T5b (RED/GREEN/Verify for the additive re-export block); 05 §3/§4 updated to 32 |
| P1-2 | `00-context.md:150-153` and `04-contract.md:55-57` still claimed a "non-blocking warning on absent/timeout/error/invalid output", contradicting REQ-CU-009 / AC-18 / AC-19 (absent adapter → ZERO warnings) | Both summaries now read "a non-blocking warning on explicit-adapter timeout/error/invalid output (an absent adapter runs the deterministic composer with ZERO warnings)" |
| P2-1 | ADR-CU-010 still claimed the CLI "resolves a named adapter against the same registry (unknown → exit 2)" despite no CLI adapter surface | 01 §ADR-CU-010 rewritten: the shipped CLI has NO adapter surface at all — no flag, no adapter-naming argument, no named-adapter resolution or exit-2 branch; the seam is library-host-only via `registerComposerAdapter` + by-reference |
| P2-2 | 03 traceability mis-mapped S1-T7→AC-24 (Slice 2 verification) and S2-T5→AC-25 (write scope); 05-evidence:109 had a U+FFA7 glyph instead of § | 03: S1-T7 → AC-14/AC-15 (Slice 1 gate); S2-T5 → AC-23/AC-27; S2-T5b → AC-25; U+FFA7 replaced with the real UTF-8 § (glyph scan now 0 across all six files) |
| P2-3 | 02 §3.2 called `folded` an "optional fourth argument" of a two-argument function; `foldedEntriesToPanelElements` and AC-08 folded coverage were missing from 04 | 02 §3.2: `folded` is a FIELD of the options object — full signature `renderBlocksToElementsGuarded(blocks, { profile, applyBudgetGuard, warnings, folded = [] })`; 04 REQ-CU-004 gains the shared-helper export contract; AC-08 gains the folded→collapsible_panel assertion |
| P2-4 | REQ-CU-001/S1-T1 conflated `native_table_max_rows` with the matrix's column ceiling and cited S1-T5 for matrix tests | 04 REQ-CU-001: the matrix renderer reads `native_table_max_columns` (a distinct field); 03 S1-T1: rows consumed by the guard rung (S1-T2), matrix column ceiling via S1-T4; 05 §0.1 P2-1 row's "same profile field" wording corrected |

## 0.2 Base verification (executed before writing the capsule)

| What | Command surface | Finding |
|---|---|---|
| Base commit | `git rev-parse origin/main` after `git fetch origin` | `26f44286e3faa28df3d094fa956d073c705a30a1` — matches the required v0.8.0 head; branch `feat/v090-compositional-ui-runtime-spec` created from it |
| Registry before | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (recorded before any capsule work; re-verified unchanged in §8) |
| Blocks IR | `src/blocks.mjs` | `BLOCK_TYPES` frozen at exactly 7 (`summary`, `table`, `callout`, `collapsible`, `image`, `divider`, `actions`); `MAX_BLOCKS = 64`, `MAX_BLOCK_DEPTH = 2`, `MAX_BLOCK_MARKDOWN = 20_000`; pinned by `test/blocks.test.mjs:73` and `test/cli-template.test.mjs:86` (`oneOf.length === 7`) |
| Table renderer | `src/table-card.mjs` | three-tier adaptive renderer; `NATIVE_TABLE_MAX_COLUMNS = 5`, `NATIVE_TABLE_MAX_CELL_VISUAL_WIDTH = 32` hardcoded; `markdown` cell data_type renders plain text — no safe-link support, no scheme rejection at cell level |
| Reply path | `src/reply.mjs` | non-blocking `warnings[]` surface exists (`IMPLICIT_TITLE_FALLBACK_WARNING`, v0.8.0 `FEED_SUPPRESSED`/`FEED_COALESCED`); `parseMarkdownSegments` splits tables/HRs but performs zero UX-005 normalization |
| MCP | `src/mcp-server.mjs` | `MCP_SERVER_VERSION = '0.8.0'`; exactly 10 frozen tools; `SEND_DECISION_CARD_SCHEMA` already carries the v0.8.0 additive `allowed_approvers` property |
| pr-review | `src/templates/pr-review.mjs` | self-healing evidence validation; `buildBlocks` is the frozen composition order (summary → CI callout → review callout → checks table → risks callout(s) → evidence collapsible(s) → images → tables → actions); two block-sequence assertions in `test/templates-pr-review.test.mjs` pin it |
| New-surface absence | grep over `src/`, `bin/`, `test/` | zero `ImCapability`/`capabilityProfile`/`fitsCardBudget`/`card-budget` references; zero `BACKTICKED_URL`/`MALFORMED_TABLE`/`GFM_NORMALIZED`/`OVERSIZED_BLOCK_FOLDED` handling; zero `ComposerAdapter`/`composeDecisionSurface` — all five v0.9.0 surfaces are genuinely absent at base |
| Test inventory | `ls test/` | 66 test files; the three count pins (`test/blocks.test.mjs`, `test/cli-template.test.mjs`, drift-locked references via `test/skill-drift.test.mjs`) are the only files that will need expectation edits |

## 1. Grounding reads (executed before writing the capsule)

| What | Command surface | Finding |
|---|---|---|
| Safe blocks IR | `src/blocks.mjs` (full read) | fail-closed `validateBlocks` + allowlisted `renderBlocks`; `BLOCK_FIELDS` per type; `BLOCKS_SCHEMA` self-describing catalog |
| Table renderer | `src/table-card.mjs` (full read) | `validateTableSpec` + `resolveTableLayoutMode` + `renderTableElements`; cell validation by `data_type`; no link rendering anywhere |
| Card renderer | `src/hitl-card.mjs` (exports + `renderDecisionControls` + `measureVisualWidth`) | three-tier adaptive button layout; `measureVisualWidth` (ASCII 1 / non-ASCII 2) is the existing visual-width discipline the profile's `native_table_max_cell_visual_width` mirrors |
| Protocol | `src/hitl-protocol.mjs` (header + `normalizeAllowedApprovers`) | 17 `REQUEST_FIELDS` incl. v0.8.0 `allowed_approvers`; strict validation precedents for enum/bound/dedup semantics the new blocks reuse |
| Reply | `src/reply.mjs` (header/usage + `resolveCardHeader` + `parseMarkdownSegments` + `buildReplyPayloads`) | Strategy B never-block precedent (`IMPLICIT_TITLE_FALLBACK`); `warnings[]` on every envelope; the natural integration point for UX-005 |
| pr-review | `src/templates/pr-review.mjs` (full read) | `TOP_LEVEL_FIELDS`, `validateInternal`, `buildBlocks`, `PR_REVIEW_JSON_SCHEMA`, drift-locked `references/pr-review.json`; `chunkMarkdown` already carries the surrogate-pair back-off guard the budget guard reuses |
| MCP | `src/mcp-server.mjs` (`MCP_TOOLS` + `SEND_DECISION_CARD_SCHEMA`) | 10 tools; the v0.8.0 additive-property precedent for Slice 2's two new optional properties |
| CLI | `bin/agent-lark-send.mjs`, `bin/agent-lark-reply.mjs`, `DECISION_SEND_USAGE` | thin shims over `src/decision-send.mjs` `main` / `src/reply.mjs` `main`; usage text lives in src — CLI edits are src edits |
| Skill | `skills/agent-lark-ui/SKILL.md` + `test/skill-drift.test.mjs` | 47 lines (within the 35–50 bound); drift tokens + runtime-generated reference deep-equal locks |
| Archive | `specs/archive/reliability-audit-and-governance/00..05.md` | exact capsule structure, contract-spec verifier format, precision level matched |
| Verifier | `/tmp/loopx-flow-v124/lib/contract-spec.js` | `verify --contract <path> --json` returns `{ok, goal_id, story_ids, zero_story, allowed_write_scopes, allowed_write_scopes_declared, errors}`; `loopx-flow` binary at `/tmp/loopx-flow-v124/bin/loopx-flow` |

## 2. Phase 0 baseline (executed on the clean base commit)

Environment: macOS (darwin 24.3.0), Node.js `v26.3.0`, npm `11.16.0`,
worktree at `26f44286e3faa28df3d094fa956d073c705a30a1`.

| Check | Command | Observed | Verdict |
|---|---|---|---|
| Starting tree | `git status --porcelain` | clean; branch `feat/v090-compositional-ui-runtime-spec` at `26f44286` | PASS |
| Registry integrity | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` | PASS (matches the locked hash) |
| Baseline tests (UTC) | `TZ=UTC npm test` | see §8 | PASS (baseline floor for Slice 1/2) |

## 2.1 REQ/AC existence check (Round 2 P2-3 verification)

Every REQ-CU-001..REQ-CU-015 and AC-01..AC-29 named in the corrected
03-tasks.md traceability table and the Round 2 closure table (§0.1) was
checked to exist as a real heading/row in `04-contract.md`:

- REQ headings present: REQ-CU-001..REQ-CU-015 (15 headings, no gaps);
- AC rows present: AC-01..AC-29 (29 rows, no gaps);
- zero references to REQ-CU-016+ or AC-30+ anywhere in the capsule.

## 3. Contract verifier (executed on the capsule)

```
node /tmp/loopx-flow-v124/lib/contract-spec.js verify \
  --contract specs/features/compositional-ui-runtime/04-contract.md --json
```

Observed:

```json
{"ok":true,
 "goal_id":"PENDING-GATE1-REGISTRATION",
 "story_ids":[],
 "zero_story":true,
 "allowed_write_scopes":[ <32 unique real file paths: 17 Slice 1 +
 16 Slice 2, 1 shared, listed in §4> ],
 "allowed_write_scopes_declared":true,
 "errors":[]}
```

`ok: true`, `0 errors`, exactly **32** unique write-scope entries —
Slice 1 = 17, Slice 2 = 16, with **1** file shared between slices
(`test/cli-template.test.mjs`; 17 + 16 − 1 = 32; the verifier enumerates
the union), every entry a real repo-relative file path (verified
programmatically: zero entries outside `src/`, `test/`, `README.md`,
`docs/`, `skills/`). The Round 1 scope-count correction (BLOCK-1 adds
`src/templates/external-template.mjs` + `test/external-template-format.test.mjs`
to Slice 1) is what produced the 17/15/1 split; the Round 3 addition of
`src/index.mjs` to Slice 2 produces the current 17/16/1 split.

## 4. Write-scope integrity (§5 of the contract, all real paths)

Slice 1 (17): `src/im-capability.mjs`, `src/card-budget.mjs`,
`src/markdown-normalize.mjs`, `src/blocks.mjs`, `src/table-card.mjs`,
`src/reply.mjs`, `src/templates/external-template.mjs`,
`test/im-capability.test.mjs`,
`test/card-budget.test.mjs`, `test/markdown-normalize.test.mjs`,
`test/blocks-new-types.test.mjs`, `test/table-card-links.test.mjs`,
`test/blocks.test.mjs`, `test/cli-template.test.mjs`,
`test/reply-card2.test.mjs`, `test/reply.test.mjs`,
`test/external-template-format.test.mjs`.

Slice 2 (16): `src/ui-composer.mjs`, `src/templates/pr-review.mjs`,
`src/decision-send.mjs`, `src/mcp-server.mjs`, `src/index.mjs`,
`skills/agent-lark-ui/SKILL.md`,
`skills/agent-lark-ui/references/blocks-schema.json`,
`skills/agent-lark-ui/references/pr-review.json`, `README.md`,
`docs/protocol.md`, `test/ui-composer.test.mjs`,
`test/ui-composer-adapter.test.mjs`,
`test/templates-pr-review.test.mjs`, `test/cli-template.test.mjs`,
`test/mcp-server.test.mjs`, `test/skill-drift.test.mjs`.

Shared (1): `test/cli-template.test.mjs` (block-count expectation 7 → 11
in Slice 1; v0.9.0 template-surface cases appended in Slice 2). `src/index.mjs`
is the public barrel: purely ADDITIVE re-exports of the new runtime modules
(task S2-T5b), zero existing exports touched.

No wildcards, no brace-expansion phantom paths. `test/blocks.test.mjs` and
`test/cli-template.test.mjs` change expectations intentionally (7 → 11
block types in Slice 1); `test/reply-card2.test.mjs`, `test/reply.test.mjs`,
and `test/external-template-format.test.mjs` only gain appended cases;
`test/table-card.test.mjs` is ZERO-edit (BLOCK-2 lock — all safe-link and
rejection cases live in the new `test/table-card-links.test.mjs`);
`test/skill-drift.test.mjs` needs no edit (references regenerate from
runtime sources and the drift test deep-equals them).

## 5. Character hygiene (executed on the capsule)

```
node <scratch>/hygiene.mjs   # scans specs/features/compositional-ui-runtime/*.md
```

Observed (re-run after the Round 1 revision): all six capsule files PASS —
zero `U+FFFD` and zero raw NUL/C0/C1 control bytes other than `\n`/`\t`.

## 6. Contract hash

```
shasum -a 256 specs/features/compositional-ui-runtime/04-contract.md
```

Observed (recorded after the final write of the Round 3 revision; the
Round 2 revision's hash `f7f118db0cff44aaa4d7c68e099d0b69c683fb76e2370d44d9abeef475c4e307`
superseded):

```
33a4fda07a70c3fe585f4e5329312af35ddd65237d1e900f9935cb6ea83d0a27
```

## 7. Phase 0 diff discipline (to be re-verified on the committed tree)

- `git diff --name-only origin/main...HEAD` → EXACTLY the six files
  `specs/features/compositional-ui-runtime/{00-context,01-decisions,02-design,03-tasks,04-contract,05-evidence}.md`.
- No `src/`, `bin/`, `test/`, `package.json`, `package-lock.json`,
  `README.md`, `CHANGELOG.md`, `skills/`, or specs-archive change.
- `MCP_SERVER_VERSION` stays `0.8.0`; `~/.loopx/registry.global.json`
  SHA-256 stays `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`.

## 8. Final committed-tree verification (executed after the final commit)

| Check | Command | Observed | Verdict |
|---|---|---|---|
| Diff scope | `git diff --name-only origin/main...HEAD` | exactly the six capsule files | PASS |
| Tests (UTC) | `TZ=UTC npm test` | `tests 993`, `pass 993`, `fail 0` | PASS |
| Tests (Shanghai) | `TZ=Asia/Shanghai npm test` | `tests 993`, `pass 993`, `fail 0` | PASS |
| Leak scan | `npm run check:leaks` | 0 findings | PASS |
| Packaging | `npm pack --dry-run --json` | 0 `specs/` entries | PASS |
| Doctor | `loopx-flow doctor` | exit 0 | PASS |
| Pre-review | `loopx-flow pre-review --l0-only --json` | exit 0, `ok:true`, `violations:[]` | PASS |
| Registry | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` | PASS |
| Contract hash | `shasum -a 256 specs/features/compositional-ui-runtime/04-contract.md` | see §6 | PASS |

The PR body records the exact `04-contract.md` raw SHA-256 from §6's
final run. Phase 0 claims no Gate 1/Gate 2 approval and no implementation.



