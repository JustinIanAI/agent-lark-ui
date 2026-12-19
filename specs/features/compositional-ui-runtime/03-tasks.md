# 03 — Tasks

- **Feature**: `compositional-ui-runtime`
- **Base**: `26f44286e3faa28df3d094fa956d073c705a30a1` (`v0.8.0`)
- **Method**: TDD — every task writes RED tests first, confirms they fail,
  then implements GREEN, then verifies. Slice 2 must not start before
  Slice 1 tasks `S1-T1`..`S1-T6` are complete and green.
- **Revision**: Phase 0 initial draft (2026-12-19); Round 1 revision
  (2026-12-19) closing Codex Round 1 findings BLOCK-1..7 + P2s: external
  template write scope added (BLOCK-1); `test/table-card.test.mjs` locked
  zero-edit with all link cases in the new file (BLOCK-2); element counting
  fixed to the real `column_set.columns[].elements` (BLOCK-3); `layout_hint`
  moved to the compile context, out of the input schema (BLOCK-4); absent
  adapter emits zero warnings (BLOCK-5); normalizer return shape locked to
  `{ text, warnings, folded }` with the renderer owning the panel (BLOCK-6);
  tag-first/scheme-second detection + the `UNSAFE_CELL_LINK_REJECTED`
  warning channel (BLOCK-7); traceability table corrected; scope counts
  aligned to the verifier. Round 2 revision (2026-12-19) closing Codex
  Round 2 findings: external-template behavior contract completed across
  02 §2.7 / S1-T4b / REQ-CU-015 / AC-29 (P1-1); CLI adapter flag removed —
  the ComposerAdapter seam is programmatic JS/ESM only, CLI public flags
  are exactly `--layout-hint` / `--capability-profile` /
  `--composer-timeout` (P1-2); `native_table_max_rows` added to ADR-CU-003
  rung 2; field bounds mirrored into REQ-CU-005; `folded[] →
  collapsible_panel` wiring specified (§3.1/§3.2) with a task + test;
  traceability table fully corrected to real REQ/AC IDs; timeoutMs semantics
  and 10 000 ms hard cap locked; `renderTableElements(tableSpec, …)`
  signature stated; `src/index.mjs` re-export decision recorded. Round 3
  cleanup (2026-12-19): `src/index.mjs` added to the Slice 2 write scope
  (task S2-T5b; scope now 17 + 16 − 1 shared = 32); traceability corrected
  (S1-T7 → AC-14/AC-15, S2-T5 → AC-23/AC-27, S2-T5b → AC-25); S1-T1
  matrix citation corrected to S1-T4 with the distinct
  `native_table_max_columns` field; folded[] is an OPTIONS-OBJECT FIELD
  of the two-argument guarded renderer, not a third argument.

## Slice 1 — ImCapabilityProfile + Budget Guard + UX-005 Normalization + 4 Semantic Blocks

### S1-T1 — `src/im-capability.mjs` declarative capability profile

- **Depends on**: nothing (new module).
- [ ] **RED — write** `test/im-capability.test.mjs` covering:
  - `createImCapabilityProfile` accepts the built-in shape and deep-freezes
    it; unknown fields rejected (`UNKNOWN_FIELD`); control chars rejected;
    each limit range-checked (`card_byte_limit` 1..1_000_000,
    `element_limit` 1..10_000, `native_table_max_columns` 1..20,
    `native_table_max_rows` 1..10_000 (the range test the Round 1 review
    flagged as missing), `native_table_max_cell_visual_width` 1..200,
    `max_block_markdown` 1..100_000, `max_blocks` 1..512, `max_block_depth`
    1..4);
  - `FEISHU_CARD_V2_PROFILE` pins the locked values: `card_byte_limit ===
    28672`, `element_limit === 200`, `native_table_max_columns === 5`,
    `native_table_max_rows === 100` (pinned per the Round 1 review; consumed
    by the budget guard's table-row rung — S1-T2; the matrix renderer reads
    `native_table_max_columns` — its column ceiling — via S1-T4), 
    `native_table_max_cell_visual_width === 32`,
    `max_block_markdown === 20000`, `max_blocks === 64`,
    `max_block_depth === 2`, `collapsible_supported === true`,
    `link_supported === true`, `button_supported === true`,
    `form_supported === true`, `markdown_cell_links_supported === true`,
    `allowed_block_types` lists exactly the 11 block types;
  - `supported_markdown_subset` is a non-empty frozen array containing
    `link`, `autolink`, `pipe_table`, `fence`;
  - profile is pure data: importing the module performs zero I/O (no fs,
    no network) — asserted by module-load side-effect-free test.
- [ ] **RED — confirm** the tests fail (module does not exist).
- [ ] **GREEN — implement** `src/im-capability.mjs` per §2.1 of
  `02-design.md`; export `ImCapabilityProfile` (validation error class),
  `createImCapabilityProfile`, `FEISHU_CARD_V2_PROFILE`.
- [ ] **Verify**: `node --test test/im-capability.test.mjs` green.

### S1-T2 — `src/card-budget.mjs` measure + button-preserving degrade ladder

- **Depends on**: S1-T1.
- [ ] **RED — write** `test/card-budget.test.mjs` covering:
  - `measureCardBudget` on a small card: `byte_length` equals the UTF-8 JSON
    byte length, `element_count` counts body elements recursively through
    `collapsible_panel`/`form`/`column_set`, `over_budget` false;
  - `fitsCardBudget` true under budget, false when `card_byte_limit` is
    lowered via a synthetic profile (limits come FROM the profile — a test
    profile with `card_byte_limit: 100` flips the verdict);
  - **rung 1**: a card with trailing `collapsible_panel` appendix panels
    over budget folds the trailing passive panels into one note and fits;
  - **rung 2**: an over-wide native `table` (columns >
    `profile.native_table_max_columns`) degrades to a single Markdown
    element and fits; an over-long native `table` (rows >
    `profile.native_table_max_rows`) likewise degrades to Markdown and fits
    (the profile's `native_table_max_rows` IS consumed — the Round 1 review
    flagged it as orphaned; this rung test pins the consumption);
  - **rung 3**: fenced code (` ```js ` wrappers) in passive markdown is
    stripped (body text kept inline) and fits;
  - **rung 4**: passive markdown shrinks with a trailing `…` and fits;
  - **button-preservation invariant**: for EVERY rung and a pathological
    input (button labels longer than the byte budget), the deep snapshot of
    all `button`/`form`/`input`/`select_static` elements and their
    `value`/`behaviors[].value` is deep-equal before/after degradation;
  - **surrogate safety**: CJK + emoji content degrades to output with zero
    unpaired surrogates and zero U+FFFD (assert every code point pair);
  - **unfit path**: a card that cannot fit any rung returns the rung-4
    (closest-fit) output plus exactly one `CARD_BUDGET_UNFIT` warning that
    carries the residual `bytes_over`/`elements_over`, never an over-limit
    card emitted silently and never a dropped card;
  - purity: the input card object is not mutated (deep-equal before/after).
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** `src/card-budget.mjs` per §2.2.
- [ ] **Verify**: green.

### S1-T3 — `src/markdown-normalize.mjs` UX-005 thin normalizer

- **Depends on**: S1-T1.
- [ ] **RED — write** `test/markdown-normalize.test.mjs` covering ALL of:
  - `BACKTICKED_URL`: `` `https://example.com/a` `` unwraps to the bare
    URL; warning entry `{ code: 'BACKTICKED_URL', message, suggestion,
    count }` emitted; `http://` variants behave identically; a backticked
    non-URL stays verbatim;
  - `MALFORMED_TABLE`: a pipe table whose body row has fewer cells than the
    header pads to the header count; a body row with MORE cells MERGES the
    surplus into the last cell joined by ` | ` (today's `normalizeTableRow`
    semantics, preserved — never truncate); the table still parses as a
    table segment; one warning per distinct repair;
  - `WIDE_TABLE_DEGRADED`: a 7-column pipe table (over
    `profile.native_table_max_columns`) is kept as Markdown and warned;
  - `EXTERNAL_IMAGE_UNSUPPORTED`: ANY `<img …>` tag is dropped entirely —
    `<img src="https://x/y.png" alt="z">`, `<img src="data:...">`,
    `<img src="img_key">` (non-http), and a scheme-less `<img src="/local/p.png">`
    all drop with the same warning; no `<img` remains in output (tag-first
    detection, scheme-independent);
  - `GFM_NORMALIZED`: `<br>` and `<br/>` → newline; `- [x] done` →
    `- ✅ done`; `- [ ] todo` → `- ⬜ todo`; plain `- item` untouched; one
    `GFM_NORMALIZED` warning covering both transforms;
  - `OVERSIZED_BLOCK_FOLDED`: a single block over
    `profile.max_block_markdown` folds — the return carries
    `{ text, warnings, folded }` where `folded[0]` is
    `{ placeholder, content, chars }`, the placeholder
    `<!-- folded: N chars -->` replaces the block in `text`, and the content
    is preserved verbatim (not truncated); the renderer layer turns the entry
    into a native `collapsible_panel`;
  - **never blocks**: every input returns `{ text, warnings, folded }` — no
    throw on any malformed Markdown (unclosed fence, lone pipe, CRLF,
    control chars pass through or are handled by existing contracts);
  - warnings are deduped per code with bounded counts; empty input yields
    empty text and zero warnings.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** `src/markdown-normalize.mjs` per §2.3.
- [ ] **Verify**: green; zero wall-clock dependence.

### S1-T4 — Four new safe semantic blocks in `src/blocks.mjs`

- **Depends on**: S1-T1.
- [ ] **RED — write** `test/blocks-new-types.test.mjs` covering:
  - `BLOCK_TYPES` lists exactly the 11 types in schema order (7 existing
    first, then `metric_row`, `checklist`, `diff_summary`,
    `review_bug_matrix`); `BLOCKS_SCHEMA.$defs.block.oneOf.length === 11`;
  - `metric_row`: 2–4 items render one `column_set` flow row; 1 item →
    `INVALID_LENGTH`; 5 items → `INVALID_LENGTH`; unknown field →
    `UNKNOWN_FIELD`; control chars → `INVALID_CONTENT`; oversized value →
    Markdown strip fallback;
  - `checklist`: states render ✅/❌/⚠️/⬜; unknown state →
    `INVALID_CONTENT`; 21 items → `INVALID_LENGTH`; > 4 items → `hr`
    separation between groups;
  - `diff_summary`: summary line contains files/added/deleted counts;
    `key_files` rendered; `details` over the profile block budget auto-
    folds into a collapsed `collapsible_panel`; negative counts →
    `INVALID_CONTENT`;
  - `review_bug_matrix`: renders a native table when ≤
    `profile.native_table_max_columns`, else kv_cards; **auto-summed total
    column** (Σ p0/p1/p2 per category) and **auto-summed total row** (Σ per
    severity) are derived from cells and asserted exact; 13 categories →
    `INVALID_LENGTH`;
  - `validateBlocks` still rejects unknown types and unknown fields on the
    new types (fail-closed unchanged).
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** the four block validators + renderers per
  §2.5; update `BLOCK_TYPES`, `BLOCK_FIELDS`, `BLOCKS_SCHEMA` additively.
- [ ] **Verify**: green; the existing `test/blocks.test.mjs` 7-type
  assertions are updated to 11 (the only intentional edit in that file).

### S1-T4b — Four new block types in the EXTERNAL template loader
(`src/templates/external-template.mjs`, Round 2 P1-1)

- **Depends on**: S1-T4.
- [ ] **RED — write** appended cases in `test/external-template-format.test.mjs`
  covering:
  - an external template whose `blocks[]` uses `metric_row` /
    `checklist` / `diff_summary` / `review_bug_matrix` compiles — the
    rendered card contains the new block's allowlisted elements; each new
    type honors `when_field` gating exactly like the existing 5 external
    types (absent field → block skipped, not an error);
  - the four new types accept the SAME fields as the built-in IR (§2.5
    bounds/enums reused verbatim — one validator implementation, two entry
    points); an unknown field on a new external type fails closed
    `UNKNOWN_FIELD`; control chars fail closed `INVALID_CONTENT`;
  - `actions` in an external block still fails closed
    `FORBIDDEN_BLOCK_TYPE` (external templates never emit decision
    controls) — the existing assertion stays green;
  - an unknown external block type still fails closed
    `UNKNOWN_BLOCK_TYPE` — the existing assertion stays green;
  - external `markdown` fields are normalized by
    `normalizeMarkdownForCard` BEFORE `validateBlocks` sees them (an
    oversized external markdown field folds before validation).
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** per §2.7: extend the module's `BLOCK_TYPES` /
  `BLOCK_ALLOWED_KEYS` additively, delegate per-type validation to the
  built-in IR validators, wire normalization before validation.
- [ ] **Verify**: green; the module's existing 5-type behavior is
  byte-for-byte unchanged.

### S1-T5 — Safe-protocol `lark_md` cell links in `src/table-card.mjs`

- **Depends on**: S1-T1, S1-T4.
- [ ] **RED — write** `test/table-card-links.test.mjs` (the NEW file —
  `test/table-card.test.mjs` stays ZERO-edit per AC-13/BLOCK-2) covering:
  - a `markdown` cell `[查看 Review](https://github.com/a/b/pull/1)` renders
    native `lark_md` cell text with the link intact;
  - `javascript:alert(1)` in a cell is REJECTED: cell renders escaped plain
    text (label only), the URL never appears in the rendered output, and the
    rejection is pushed onto the caller's `warnings` sink as
    `{ code: 'UNSAFE_CELL_LINK_REJECTED', message, suggestion, cell_path }`
    (the channel exists — BLOCK-7; the renderer's first parameter is
    `tableSpec` per §2.6 — the test calls
    `renderTableElements(tableSpec, { profile, warnings })`); `data:text/html,...` likewise;
  - `vbscript:` and scheme-less `//host/path` likewise rejected;
  - a URL over 2000 chars, with control chars, whitespace, or backticks is
    rejected (label-only render);
  - profile gating: a profile with `markdown_cell_links_supported: false`
    renders the cell as plain text even for a safe URL;
  - ordinary `text` cells and `options` pills are unchanged (backward
    compatibility); existing `test/table-card.test.mjs` passes without a
    single edit.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** cell link support + scheme rejection + the
  optional `{ profile, warnings }` last parameter per §2.6.
- [ ] **Verify**: green.

### S1-T6 — UX-005 integration into `src/reply.mjs` send paths

- **Depends on**: S1-T2, S1-T3.
- [ ] **RED — write** tests (extend `test/reply-card2.test.mjs` and
  `test/reply.test.mjs` with appended cases): a card-format reply whose
  text contains a backticked URL + a malformed table + `<br>` + a GFM
  checkbox normalizes before segment parsing and returns the UX-005
  warnings in the payload/dry-run/live `warnings[]` envelopes; delivery
  still succeeds (`ok: true`); a clean text yields zero UX-005 warnings;
  an oversized single block folds — the reply payload's card contains a
  native `collapsible_panel` element at the placeholder's position whose
  header reads the folded char count and whose body carries the content
  verbatim (the `folded[] → collapsible_panel` wiring of §3.1).
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** the normalization pass in
  `buildReplyPayloads` per §3.1 (warnings appended to every envelope).
- [ ] **Verify**: green; existing reply tests unchanged and passing.

### S1-T7 — Slice 1 verification & review gate

- **Depends on**: S1-T1..S1-T6.
- [ ] RED tests confirmed failing before each implementation (evidence in
  `05-evidence.md`).
- [ ] `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` full green
  (993 baseline + new tests).
- [ ] `npm run check:leaks` 0 findings.
- [ ] `npm pack --dry-run --json` 0 `specs/` entries.
- [ ] `loopx-flow doctor` exit 0; `loopx-flow pre-review --l0-only --json`
  exit 0, 0 violations.
- [ ] `~/.loopx/registry.global.json` SHA-256 unchanged.
- [ ] Code review approved before merge. Slice 1 must not touch the
  composer/adapter surfaces (Slice 2 scope).

## Slice 2 — Deterministic UI Composer + Adapter + Integration Sync

### S2-T1 — `src/ui-composer.mjs` deterministic core

- **Depends on**: Slice 1 green.
- [ ] **RED — write** `test/ui-composer.test.mjs` covering:
  - `composeDecisionSurface(input)` with no options returns the
    `detailed` rule-table blocks for a representative pr-review-shaped
    input; the sequence is deterministic (compose twice → deep-equal);
  - `layoutHint: 'compact'` returns summary → metric_row (when KPI
    evidence) → actions and folds callouts/tables/collapsibles; `executive`
    returns summary → CI callout → metric_row → actions with review/risks/
    evidence in ONE collapsible; invalid layoutHint →
    `INVALID_LAYOUT_HINT` fail-closed;
  - zero LLM/network/random in core (source-level assertion: no
    `fetch`/`Math.random`/LLM imports in the module);
  - determinism + perf: composing a representative surface twice is
    deep-equal and completes well under the asserted millisecond bound
    (< 5 ms per compose on the CI box);
  - core output passes `validateBlocks` and the profile's
    `allowed_block_types`.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** the core per §2.4/§5.1.
- [ ] **Verify**: green.

### S2-T2 — `ComposerAdapter` seam with timeout guard + allowlist + fallback

- **Depends on**: S2-T1.
- [ ] **RED — write** `test/ui-composer-adapter.test.mjs` covering:
  - absent adapter → core blocks verbatim, `source: 'core'`, zero warnings;
  - a valid sync adapter returning allowlisted blocks → `source:
    'adapter'`, adapter blocks used verbatim;
  - an async adapter racing `timeoutMs`: a fast adapter wins; a slow
    adapter (beyond timeout) falls back to core blocks verbatim + exactly
    one `{ code: 'COMPOSER_ADAPTER_FALLBACK', reason: 'timeout' }` warning;
  - an adapter that throws → `reason: 'error'` fallback;
  - an adapter returning invalid blocks (unknown type), empty blocks, or
    disallowed types (not in `profile.allowed_block_types`) →
    `reason: 'invalid_output'` fallback — never merged, never partial;
  - fallback output is byte-identical to the no-adapter output
    (deep-equal);
  - `timeoutMs: 0` with a sync adapter still runs it inline (sync adapters
    are not timed);
  - async adapter with `timeoutMs: 0` / negative / `NaN` → treated as the
    default 250 ms (a wedged adapter can never race a zero/negative
    budget); `timeoutMs: null` disables the guard for that invocation;
    `timeoutMs: 999_999` clamps to the 10 000 ms hard cap (asserted).
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** the adapter seam per §2.4/§5.2.
- [ ] **Verify**: green.

### S2-T3 — pr-review UX-006 integration (additive optional fields)

- **Depends on**: S1-T4, S1-T5, S2-T1.
- [ ] **RED — write** tests (extend `test/templates-pr-review.test.mjs`
  with appended cases):
  - `review_bug_matrix: { categories: [{ category: '内存泄漏', p0: 1, p1: 2, p2: 3 }, ...] }`
    compiles to a `review_bug_matrix` block whose rendered table has the
    auto-summed total column and total row (asserted exact);
  - `review_links: [{ label: 'R1', url: 'https://github.com/a/b/pull/1#review-1' }]`
    renders clickable safe-protocol links; a `javascript:` link is dropped
    at cell level with the label preserved and an `UNSAFE_CELL_LINK_REJECTED`
    warning collected;
  - absent fields → neither block appears and the compiled blocks are
    byte-identical to today (the two existing sequence assertions still
    pass unchanged);
  - malformed matrix evidence (negative counts, 13 categories, unknown
    field) fails closed with the template's structured `errors` report;
  - `PR_REVIEW_JSON_SCHEMA` gains exactly the two optional properties
    (`review_bug_matrix`, `review_links`) — `layout_hint` is NOT among them
    (BLOCK-4 lock: it arrives via the compile context, never the input
    schema); `required` unchanged; a minimal existing input validates
    identically;
  - `layout_hint` via compile context: `compilePrReviewInput(input, {
    layoutHint: 'compact' })` composes the compact surface while the input
    JSON stays unchanged; default `detailed` reproduces today's order;
  - default guard activation: an over-budget input comes back fitting or
    carrying `CARD_BUDGET_UNFIT` on the DEFAULT path (no opt-in flag), and
    `applyBudgetGuard: false` returns the raw over-budget card.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** per §3.3/§5.3: additive fields, composer adoption
  with `detailed` reproducing today's order, layout hint via context, guard
  on by default.
- [ ] **Verify**: green; existing pr-review tests unchanged and passing.

### S2-T4 — CLI + MCP additive exposure

- **Depends on**: S2-T1, S2-T3.
- [ ] **RED — write** tests (extend `test/cli-template.test.mjs` and
  `test/mcp-server.test.mjs` with appended cases):
  - CLI `--layout-hint compact --template pr-review --request … --dry-run`
    composes the compact surface (the flag flows through the compile
    context — the request JSON is unchanged); `--layout-hint bogus` exits 2
    before any Feishu call with a fail-closed message; `--capability-profile
    feishu_card_v2` accepted, unknown profile name fails closed;
    `--composer-timeout 500` threaded into the compose call; the CLI flag
    set is EXACTLY these three — `--composer-adapter` is NOT a flag
    (P1-2 lock: no arbitrary module loading; the adapter seam is
    programmatic JS/ESM only, exercised by `test/ui-composer-adapter.test.mjs`
    through `registerComposerAdapter` + a by-reference adapter);
  - MCP `send_decision_card` accepts `layout_hint` (enum) and
    `composer_adapter_name` (string naming a programmatically registered
    adapter — the wire carries the NAME, never a JS function) as additive
    optional top-level properties; an unknown adapter name fails closed
    `UNKNOWN_COMPOSER_ADAPTER`; absent → the normal core path with zero
    warnings; the other 9 tool schemas deep-equal unchanged; tool count
    stays 10; `get_ui_blocks_schema` exposes the four new block defs.
- [ ] **RED — confirm** failure.
- [ ] **GREEN — implement** per §3.4/§3.5.
- [ ] **Verify**: green.

### S2-T5 — Final SKILL.md / references / docs / tests sync

- **Depends on**: S2-T1..S2-T4; Slice 1 green.
- [ ] `skills/agent-lark-ui/SKILL.md` gains route rows for the four new
  blocks + composer flags within 35–50 lines and the existing drift-lock
  token set (`test/skill-drift.test.mjs` green).
- [ ] `references/blocks-schema.json` regenerates from `BLOCKS_SCHEMA`
  (11 types) and `references/pr-review.json` from the updated template
  schema (drift-locked deep-equal, byte-format preserved).
- [ ] README + docs document `--layout-hint`, `--capibility-profile`
  (`--capability-profile`), `review_bug_matrix`, `review_links`.
- [ ] `test/blocks.test.mjs` updated 7 → 11 (S1-T4), `test/cli-template.test.mjs`
  `oneOf` 7 → 11 (S1-T4) — the ONLY intentional expectation-list edits.
- [ ] **RED — confirm** the drift/token tests fail before the sync, pass
  after.
- [ ] **Verify**: full suite green in both timezones.

### S2-T5b — Public-barrel re-exports (`src/index.mjs`, Round 3 P1-1)

- **Depends on**: S1-T1..S1-T7, S2-T1..S2-T5 (all new modules exist).
- [ ] `src/index.mjs` gains ADDITIVE re-export entries for the new runtime
  surface: `FEISHU_CARD_V2_PROFILE` / `createImCapabilityProfile` /
  `ImCapabilityProfile` (from `src/im-capability.mjs`),
  `measureCardBudget` / `fitsCardBudget` / `degradeCardBudget` (from
  `src/card-budget.mjs`), `normalizeMarkdownForCard` (from
  `src/markdown-normalize.mjs`), `composeDecisionSurface` /
  `registerComposerAdapter` (from `src/ui-composer.mjs`). Every existing
  export stays byte-for-byte unchanged (backward compatibility: existing
  importers see no diff beyond the added lines).
- [ ] **RED — confirm** a test importing the new names from `src/index.mjs`
  fails before the edit, passes after (module surface assertion).
- [ ] **GREEN — implement** the additive re-export block.
- [ ] **Verify**: green; `git diff` of `src/index.mjs` is purely additive
  (zero deletions of existing exports).

### S2-T6 — Slice 2 verification & review gate

- **Depends on**: S2-T1..S2-T5.
- [ ] `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` full green.
- [ ] `npm run check:leaks` 0 findings.
- [ ] `npm pack --dry-run --json` 0 `specs/` entries.
- [ ] `loopx-flow doctor` exit 0; `loopx-flow pre-review --l0-only --json`
  exit 0, 0 violations.
- [ ] `~/.loopx/registry.global.json` SHA-256 unchanged.
- [ ] `git diff --name-only origin/main...HEAD` lists exactly the Slice 2
  write scope (no Slice 1 files re-touched beyond the enumerated shared
  ones).
- [ ] Code review approved before merge.

## Task → requirement traceability (fully corrected per the Round 2 review — every REQ/AC ID below exists in 04-contract.md)

| Task | Requirement | Acceptance criteria |
|---|---|---|
| S1-T1 | REQ-CU-001 | AC-01, AC-02 |
| S1-T2 | REQ-CU-002, REQ-CU-003 | AC-03, AC-04, AC-05, AC-06 |
| S1-T3 | REQ-CU-004 | AC-07, AC-08 |
| S1-T4 | REQ-CU-005 | AC-09, AC-10, AC-11 |
| S1-T4b | REQ-CU-015 | AC-29 |
| S1-T5 | REQ-CU-006 | AC-12, AC-13 |
| S1-T6 | REQ-CU-007 | AC-08, AC-14 |
| S1-T7 | REQ-CU-014 | AC-14, AC-15 (Slice 1 gate) |
| S2-T1 | REQ-CU-008 | AC-16, AC-17 |
| S2-T2 | REQ-CU-009 | AC-18, AC-19 |
| S2-T3 | REQ-CU-010 | AC-20, AC-26 |
| S2-T4 | REQ-CU-011, REQ-CU-012 | AC-21, AC-22 |
| S2-T5 | REQ-CU-013 | AC-23, AC-27 |
| S2-T5b | REQ-CU-014 | AC-25 (public-barrel re-export) |
| S2-T6 | REQ-CU-014 | AC-24, AC-27, AC-28 |
