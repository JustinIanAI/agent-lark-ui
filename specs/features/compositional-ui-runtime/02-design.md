# 02 — Design

- **Feature**: `compositional-ui-runtime`
- **Base**: `26f44286e3faa28df3d094fa956d073c705a30a1` (`v0.8.0`)
- **Slices**: Slice 1 (profile + budget guard + UX-005 normalizer + 4 blocks),
  Slice 2 (composer + adapter + pr-review integration + sync)
- **Revision**: Phase 0 initial draft (2026-12-19)

## 1. Architecture overview

Four new modules, three integration surfaces, one extension seam:

```
src/im-capability.mjs   declarative ImCapabilityProfile + FEISHU_CARD_V2_PROFILE
src/card-budget.mjs     measureCardBudget / fitsCardBudget / degradeCardBudget (button-preserving)
src/markdown-normalize.mjs  UX-005 thin normalizer + structured warnings[]
src/ui-composer.mjs     composeDecisionSurface (deterministic core) + ComposerAdapter seam

integration surfaces:
  src/blocks.mjs         +4 block types (metric_row, checklist, diff_summary, review_bug_matrix)
  src/table-card.mjs     safe-protocol lark_md cell links + matrix totals + profile reads
  src/reply.mjs          UX-005 normalization pass on card send paths + warnings[] append
  src/templates/pr-review.mjs  composer adoption + review_bug_matrix/review_links (Slice 2)
  bin/agent-lark-send.mjs / src/decision-send.mjs   --layout-hint / --capability-profile flags
  src/mcp-server.mjs     2 additive optional properties on send_decision_card
  skills/agent-lark-ui/SKILL.md + references/*.json  drift-locked sync
```

Everything is additive. The 7 existing block types, the 8 frozen template
schemas, the 10 MCP tools, and the shipped suites behave byte-for-byte when
the new surfaces are unused.

## 2. Module responsibilities

### 2.1 `src/im-capability.mjs` (Slice 1) — declarative profile (ADR-CU-002)

- `createImCapabilityProfile(input)` validates and deep-freezes a profile;
  unknown fields rejected, control chars rejected, every limit range-checked.
- The single built-in `FEISHU_CARD_V2_PROFILE` (frozen):

```js
{
  profile_id: 'feishu_card_v2',
  im: 'feishu',
  card_scheme: '2.0',
  card_byte_limit: 28672,              // Feishu Card 2.0 body byte ceiling
  element_limit: 200,                  // body element count ceiling
  native_table_max_columns: 5,        // == today's NATIVE_TABLE_MAX_COLUMNS
  native_table_max_rows: 100,
  native_table_max_cell_visual_width: 32, // == today's 32-unit rule
  max_block_markdown: 20_000,         // == MAX_BLOCK_MARKDOWN
  max_blocks: 64,                      // == MAX_BLOCKS
  max_block_depth: 2,                  // == MAX_BLOCK_DEPTH
  supported_markdown_subset: ['atx_heading', 'bold', 'italic', 'inline_code',
                             'link', 'autolink', 'unordered_list',
                             'ordered_list', 'blockquote', 'fence', 'pipe_table',
                             'emoji'],
  supported_elements: ['markdown', 'table', 'collapsible_panel', 'img', 'hr',
                       'button', 'form', 'input', 'select_static', 'column_set'],
  collapsible_supported: true,
  link_supported: true,
  button_supported: true,
  form_supported: true,
  markdown_cell_links_supported: true,
  allowed_block_types: ['summary', 'table', 'callout', 'collapsible', 'image',
                        'divider', 'actions', 'metric_row', 'checklist',
                        'diff_summary', 'review_bug_matrix'],
}
```

- Pure data + pure validators: no I/O, no SDK import. Tests pin each value
  (`card_byte_limit === 28672`, `element_limit === 200`, the 32-unit cell
  rule, etc.) so a silent constant drift fails CI.

### 2.2 `src/card-budget.mjs` (Slice 1) — measure + degrade ladder (ADR-CU-003)

- `measureCardBudget(card, profile)` → `{ byte_length, element_count,
  over_budget: boolean, bytes_over: number, elements_over: number }`.
  `byte_length` = `Buffer.byteLength(JSON.stringify(card), 'utf8')`;
  `element_count` counts body elements recursively
  (`collapsible_panel.elements`, `form.elements`,
  `column_set.columns[].fields`).
- `fitsCardBudget(card, profile)` → `true` iff
  `byte_length <= card_byte_limit && element_count <= element_limit`.
- `degradeCardBudget(card, profile)` → `{ card, applied_rungs: string[],
  warnings: object[] }` — the four-rung ladder, last-first folding:

```
rung 1  fold trailing collapsible_panel appendix panels (passive only)
rung 2  degrade over-wide/over-long native tables to single Markdown
rung 3  strip code-fence wrapper lines from markdown content
rung 4  shrink passive markdown text (pair-aware trim + '…')
stop at the first rung whose output satisfies fitsCardBudget
if none fits: return rung-4 output + { code: 'CARD_BUDGET_UNFIT' } warning
```

- **Button-preservation invariant (machine-checked)**: a deep snapshot of the
  decision-controls subtree (every `button`/`form`/`input`/`select_static`
  element and its `value`/`behaviors[].value`) is taken BEFORE degradation;
  after degradation it must deep-equal the snapshot. Tests assert this for
  every rung and for pathological inputs (button labels longer than the byte
  budget, CJK content, emoji content).
- **Surrogate safety**: every text trim checks the boundary code point; a
  trailing high surrogate (0xD800–0xDBFF) backs the cut off by one code point;
  output is asserted free of unpaired surrogates and U+FFFD.
- Pure functions only: the card object is cloned before mutation; the input
  is never aliased.

### 2.3 `src/markdown-normalize.mjs` (Slice 1) — UX-005 thin normalizer (ADR-CU-004)

- `normalizeMarkdownForCard(markdown, { profile, warnings } = {})` →
  `{ text, folded_blocks: number }`; never throws on content.
- Detection rules (each emits its structured warning, deduped by code with a
  bounded count per code):

```
BACKTICKED_URL      /`(https?:\/\/[^\s`]+)`/  → bare URL
MALFORMED_TABLE     pipe rows whose cell count != header cell count
                    → repair to header count (pad with '' / truncate)
WIDE_TABLE_DEGRADED a repaired/kept pipe table with columns.length
                    > profile.native_table_max_columns → keep as Markdown
EXTERNAL_IMAGE_UNSUPPORTED  <img[^>]+src=["']https?:\/\/[^"']+["'][^>]*>
                    → drop the tag entirely
GFM_NORMALIZED     <br\s*\/?> → '\n'; ^- [x] → '✅ ', ^- [ ] → '⬜ '
OVERSIZED_BLOCK_FOLDED a single block over profile.max_block_markdown
                    → fold into a native collapsible_panel (passive only)
```

- `warnings[]` entries: `{ code, message, suggestion, count }` — the same
  shape family as `IMPLICIT_TITLE_FALLBACK_WARNING` in `src/reply.mjs`, so the
  existing `warnings[]` surface consumes them unchanged.
- The normalizer runs BEFORE `parseMarkdownSegments` on the card send paths
  in `src/reply.mjs` (and is available to `src/blocks.mjs` compile-time
  callers); it never blocks: return value + warnings, delivery proceeds.

### 2.4 `src/ui-composer.mjs` (Slice 2) — deterministic core + adapter seam (ADR-CU-007/008)

- `composeDecisionSurface(input, { profile = FEISHU_CARD_V2_PROFILE,
  layoutHint = 'detailed', adapter = null, timeoutMs = 250 } = {})` →
  `{ blocks, warnings: object[], source: 'core' | 'adapter', adapter_name? }`.

```
1. validate layoutHint ∈ {compact, executive, detailed} else INVALID_LAYOUT_HINT
2. if adapter == null → core blocks, source 'core'
3. else invoke adapter.compose(input, profile):
     - sync result → validate immediately
     - promise → race against timeoutMs; timeout → fallback
     - validateBlocks(passed) && types ⊆ profile.allowed_block_types
       && non-empty → use adapter blocks, source 'adapter'
     - anything else (throw / timeout / invalid / empty) →
       core blocks VERBATIM + one { code: 'COMPOSER_ADAPTER_FALLBACK',
       reason } warning, source 'core'
```

- Core rule tables per layoutHint (deterministic, no branching on content
  beyond the evidence slots that exist):

```
compact      summary → metric_row (if KPI evidence) → actions
             (callouts/tables/collapsibles/images folded away)
executive    summary → CI callout → metric_row → actions
             (review/risks/evidence collapsed into one collapsible)
detailed     summary → CI callout → review callout → checks table →
             risks callout(s) → metric_row (if KPI) → review_bug_matrix
             (if matrix evidence) → evidence collapsible(s) → images →
             tables → actions      (== today's buildBlocks order)
```

- Zero LLM calls, zero `Math.random`, zero wall-clock in core; determinism
  asserted by composing twice and deep-equaling; < 5 ms measured on a
  representative surface (perf assertion in tests, generous bound).

### 2.5 `src/blocks.mjs` extension (Slice 1) — four new block types (ADR-CU-005)

- `BLOCK_FIELDS` gains the four field sets; `BLOCK_TYPES` grows to 11 in
  schema order (the 7 existing names first, then `metric_row`, `checklist`,
  `diff_summary`, `review_bug_matrix`); `BLOCKS_SCHEMA.$defs.block.oneOf`
  gains the four refs.
- Validation: unknown fields rejected; control chars rejected; bounded
  lengths (`METRIC_ROW_MAX_ITEMS = 4`, `CHECKLIST_MAX_ITEMS = 20`,
  `DIFF_SUMMARY_MAX_KEY_FILES = 20`, `REVIEW_BUG_MATRIX_MAX_CATEGORIES = 12`);
  enum checks (`metric_row.tone`,
  `checklist.items[].state ∈ pass|fail|warn|pending`,
  `diff_summary` counts non-negative integers, matrix cells non-negative
  integers).
- Rendering (allowlisted elements only):

```
metric_row      column_set flow row of 2–4 KPI items; value too long →
                Markdown strip fallback
checklist      Markdown list ✅/❌/⚠️/⬜ by state; > 4 items → hr-separated
diff_summary   summary line (files/+add/−del) + key_files list; details over
               profile block budget → collapsed collapsible_panel
review_bug_matrix  table (native when ≤ profile.native_table_max_columns
               else kv_cards) with AUTO-SUMMED total column + total row;
               review_links → safe-protocol clickable links row
```

### 2.6 `src/table-card.mjs` extension (Slice 1) — safe links + totals (ADR-CU-006)

- `markdown`-typed cells: a value matching `^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$`
  after the existing URL discipline (`new URL()`, http/https only, ≤ 2000,
  no control/whitespace/backtick/bracket chars) renders as native `lark_md`
  cell text; `javascript:`/`data:`/`vbscript:`/other schemes are rejected —
  the cell renders as escaped plain text (label only) and the normalizer
  records the rejection; nothing unsafe ever reaches a cell.
- `review_bug_matrix` totals: the renderer computes the total column
  (Σ per severity) and total row (Σ per category) from validated integer
  cells — sums are derived, never caller-supplied, so they cannot disagree
  with the matrix.
- Table limits read from the injected profile in the matrix path; the
  existing three-tier heuristics stay for ordinary TableSpecs (their
  constants are now read from `FEISHU_CARD_V2_PROFILE` with the same
  values, so behavior is unchanged).

## 3. Integration design

### 3.1 `src/reply.mjs` (Slice 1)

`buildReplyPayloads` (card format) runs `normalizeMarkdownForCard` on the
effective text before `parseMarkdownSegments`, passing a `warnings` sink;
the returned warnings are appended to the existing `warnings[]` on every
result envelope (payload, dry-run result, live result). Delivery is never
blocked: the normalizer cannot throw on content; only pre-existing
`UsageError`/`ReplyError` contracts still fail closed. The `warnings[]`
shape stays `{ code, message, suggestion }` — UX-005 entries add `count`.

### 3.2 `src/blocks.mjs` compile path (Slice 1)

External template compile and `pr-review` may opt into normalization +
budget guard per compiled card: `renderBlocksToElements(blocks, {
normalize = false, profile = FEISHU_CARD_V2_PROFILE })` (new optional
second argument; existing one-argument calls are byte-identical). When
`normalize` is true the guard runs on the rendered card and its
`CARD_BUDGET_*` warnings are returned alongside elements. The default
(off) preserves every existing caller.

### 3.3 `src/templates/pr-review.mjs` (Slice 2)

`TOP_LEVEL_FIELDS` + `PR_REVIEW_JSON_SCHEMA.properties` gain exactly
`review_bug_matrix` and `review_links` (both optional; validation reuses
the new block validators so malformed matrix/link evidence fails closed
with the template's structured `errors` report). `buildBlocks` is replaced
by `composeDecisionSurface(prepared, { profile, layoutHint })`; the
`detailed` rule table reproduces today's block sequence exactly, so the two
existing sequence assertions pass unchanged. `compilePrReviewInput` then
renders the composed blocks and (opt-in) runs the budget guard.

### 3.4 CLI (Slice 2)

`src/decision-send.mjs`: `--layout-hint`, `--capability-profile`,
`--composer-timeout <ms>` — validated fail-closed (exit 2 before any
Feishu call), threaded into template compile; usage text documents all
three. `bin/agent-lark-send.mjs` is the thin shim over `main` and needs no
edit.

### 3.5 MCP (Slice 2)

`SEND_DECISION_CARD_SCHEMA` gains exactly two additive optional top-level
properties (`layout_hint` enum, `composer_adapter` object seam); the other
9 tool schemas stay unchanged; tool count stays 10. `get_ui_blocks_schema`
serializes `BLOCKS_SCHEMA` and therefore exposes the four new block defs
automatically. `dry_run` previews compose + guard without credentials.

### 3.6 Docs & skill sync (Slice 2)

`SKILL.md` gains route rows for the four new blocks and the composer flags
within the 35–50 line bound and the existing drift-lock token set;
`references/blocks-schema.json` and `references/pr-review.json` regenerate
from runtime sources (drift-locked deep-equal); README + docs document the
new flags and blocks.

## 4. Slice 1 — task design detail

### 4.1 Budget degradation state machine (locked ladder)

```
rendered card ──measure──► over budget?
   │ no  ──► pass through unchanged (zero warnings)
   │ yes
   ├─ rung 1: fold trailing appendix collapsibles ──measure──► fits? done
   ├─ rung 2: degrade wide/long tables to Markdown ──measure──► fits? done
   ├─ rung 3: strip code-fence wrappers ──measure──► fits? done
   └─ rung 4: shrink passive markdown (pair-aware) ──measure──► fits? done
        none fits ──► rung-4 output + CARD_BUDGET_UNFIT warning (never silent)
```

Invariant at every rung: decision-controls snapshot deep-equal before/after;
zero unpaired surrogates; `fitsCardBudget` true OR explicit unfitness
warning.

### 4.2 UX-005 warning contract (locked codes)

`BACKTICKED_URL`, `MALFORMED_TABLE`, `WIDE_TABLE_DEGRADED`,
`EXTERNAL_IMAGE_UNSUPPORTED`, `GFM_NORMALIZED`, `OVERSIZED_BLOCK_FOLDED`,
`CARD_BUDGET_UNFIT` (guard), `COMPOSER_ADAPTER_FALLBACK` (composer, Slice 2).
Each entry: `{ code, message, suggestion, count? }`; deduped per code with a
bounded per-code count; never blocks delivery.

### 4.3 New-block validation matrix (locked)

| Block | Required | Bounded | Enum | Renders |
|---|---|---|---|---|
| `metric_row` | `items` (2–4) | 4 items; label ≤ 200; value ≤ 200; delta ≤ 64 | `tone ∈ info\|warning\|danger\|success` | `column_set` or Markdown strip |
| `checklist` | `items` | 20 items; label ≤ 200 | `state ∈ pass\|fail\|warn\|pending` | Markdown list + per-state marks |
| `diff_summary` | `files`, `added`, `deleted` | key_files ≤ 20; details ≤ profile block budget | counts non-negative ints | summary line + key_files + optional collapsible |
| `review_bug_matrix` | `categories` | 12 categories; cells non-negative ints | — | native table (≤ profile cols) else kv, auto totals + links |

## 5. Slice 2 — task design detail

### 5.1 Composer pipeline (locked order)

```
template evidence validated (unchanged)
  → composeDecisionSurface(prepared, { profile, layoutHint, adapter, timeoutMs })
      core rule table OR validated adapter blocks (with lossless fallback)
  → renderBlocksToElements(blocks)
  → (opt-in) degradeCardBudget(card, profile)
  → Card 2.0
```

### 5.2 Adapter contract (locked)

- shape `{ name: string (≤ 64), compose(input, profile) → blocks[] | Promise }`;
- sync adapters run inline; async adapters race `timeoutMs` (default 250);
- output MUST pass `validateBlocks` AND the profile's `allowed_block_types`
  allowlist AND be non-empty;
- any failure → core blocks verbatim + one `COMPOSER_ADAPTER_FALLBACK`
  warning (`reason: absent|timeout|error|invalid_output`);
- the composer NEVER merges, reorders, or partially applies adapter output.

### 5.3 pr-review UX-006 integration (locked)

- `review_bug_matrix` optional input: `{ categories: [{ category, p0, p1, p2 }] }`
  → `review_bug_matrix` block with auto-summed totals;
- `review_links` optional input: `[{ label, url }]` → safe-protocol clickable
  links rendered in the matrix block (URLs validated http/https; unsafe
  schemes dropped at cell level with a warning, labels preserved);
- absent → neither block appears; existing inputs compile byte-identically;
- schema gains exactly the two optional properties (`PR_REVIEW_JSON_SCHEMA`
  diff is +2 properties, `required` unchanged).

## 6. Security & hygiene invariants

- Zero unsafe schemes in cards: `javascript:`/`data:`/`vbscript:` never
  render in a table cell, a link, or a matrix; `new URL()` + scheme allowlist
  is the single enforcement point.
- Zero unpaired UTF-16 surrogates in any degraded output: pair-aware trims
  asserted by tests on CJK/emoji inputs.
- Zero raw HTML/script: the four new blocks render only allowlisted Card 2.0
  elements; `validateBlocks` stays fail-closed on unknown types/fields.
- Warnings are bounded and non-blocking: deduped per code, capped counts,
  never throw on content.
- Adapter timeouts are hard-capped; a wedged extension cannot hold a send.
- `specs/` excluded from the npm tarball; no new runtime dependency.
- Backward compatibility: no adapter + no `layout_hint` + no new input
  fields → byte-identical cards for every existing input.
