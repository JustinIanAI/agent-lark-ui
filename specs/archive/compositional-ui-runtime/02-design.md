# 02 — Design

- **Feature**: `compositional-ui-runtime`
- **Base**: `26f44286e3faa28df3d094fa956d073c705a30a1` (`v0.8.0`)
- **Slices**: Slice 1 (profile + budget guard + UX-005 normalizer + 4 blocks),
  Slice 2 (composer + adapter + pr-review integration + sync)
- **Revision**: Phase 0 initial draft (2026-12-19); Round 1 + Round 2 +
  Round 3 revisions (R3: `folded` is an options-object FIELD of the
  two-argument guarded renderer)

## 1. Architecture overview

Four new modules, three integration surfaces, one extension seam:

```
src/im-capability.mjs   declarative ImCapabilityProfile + FEISHU_CARD_V2_PROFILE
src/card-budget.mjs     measureCardBudget / fitsCardBudget / degradeCardBudget (button-preserving)
src/markdown-normalize.mjs  UX-005 thin normalizer + structured warnings[] + folded[]
src/ui-composer.mjs     composeDecisionSurface (deterministic core) + ComposerAdapter seam

integration surfaces:
  src/blocks.mjs         +4 block types (metric_row, checklist, diff_summary, review_bug_matrix)
  src/table-card.mjs     safe-protocol lark_md cell links + matrix totals + profile reads
  src/reply.mjs          UX-005 normalization pass on card send paths + warnings[] append
  src/templates/pr-review.mjs  composer adoption + review_bug_matrix/review_links (Slice 2)
  src/templates/external-template.mjs  +4 external block types (Slice 1, BLOCK-1)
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
  `column_set.columns[].elements` — the real Card 2.0 `column_set` shape
  that `buttonRow`/`buildRowSplitElements` in `src/hitl-card.mjs` emit;
  there is no `columns[].fields` anywhere in the shipped tree). The count
  therefore includes the decision buttons inside every `column_set`, which
  is what makes the element_limit meaningful for the button-preservation
  invariant.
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
  `{ text, warnings: object[], folded: object[] }` — never throws on
  content. `warnings` is BOTH filled into the caller's sink array in place
  AND returned; `folded` carries `{ placeholder, content, chars }` per
  oversized block (the placeholder `<!-- folded: N chars -->` replaces the
  block in `text`; the renderer layer turns each entry into a native
  `collapsible_panel`).
- Detection rules (each emits its structured warning, deduped by code with a
  bounded count per code). PARSE FIRST, decide scheme SECOND:

```
BACKTICKED_URL      backtick span first, then inner text must be
                    http(s):// → unwrap to bare URL; non-URL stays verbatim
MALFORMED_TABLE     pipe rows whose cell count != header cell count:
                    short rows PAD with ''; long rows MERGE surplus cells
                    into the last cell joined by ' | ' (today's
                    normalizeTableRow semantics — preserved, never truncate)
WIDE_TABLE_DEGRADED a pipe table with columns.length
                    > profile.native_table_max_columns → keep as Markdown
EXTERNAL_IMAGE_UNSUPPORTED  <img\b[^>]*>  (the TAG, any scheme/any
                    attributes) → drop the tag entirely
GFM_NORMALIZED     <br\s*\/?> → '\n'; ^- [x] → '✅ ', ^- [ ] → '⬜ '
OVERSIZED_BLOCK_FOLDED a single block over profile.max_block_markdown
                    → placeholder in text + content into folded[]
```

- `warnings[]` entries: `{ code, message, suggestion, count }` — the same
  shape family as `IMPLICIT_TITLE_FALLBACK_WARNING` in `src/reply.mjs`, so the
  existing `warnings[]` surface consumes them unchanged.
- The normalizer runs BEFORE `parseMarkdownSegments` on the card send paths
  in `src/reply.mjs` (and is available to `src/blocks.mjs` compile-time
  callers); it never blocks: return value + warnings, delivery proceeds.
- Reachability of `OVERSIZED_BLOCK_FOLDED`: the normalizer is a pure
  Markdown→Markdown function callable directly (tests call it with a
  >`max_block_markdown` string and assert the `folded[]` entry); on the reply
  path the pre-chunk text can exceed the per-block budget when a single
  paragraph is huge (chunking splits at 8000 chars but a single logical block
  between headings can be longer); on the blocks path, external template
  `markdown` fields are validated AFTER normalization, so a caller-supplied
  oversized field is folded before `validateBlocks` ever sees it.

### 2.4 `src/ui-composer.mjs` (Slice 2) — deterministic core + adapter seam (ADR-CU-007/008)

- `composeDecisionSurface(input, { profile = FEISHU_CARD_V2_PROFILE,
  layoutHint = 'detailed', adapter = null, timeoutMs = 250 } = {})` →
  `{ blocks, warnings: object[], source: 'core' | 'adapter', adapter_name? }`.

```
1. validate layoutHint ∈ {compact, executive, detailed} else INVALID_LAYOUT_HINT
2. if adapter == null → core blocks, source 'core', ZERO warnings
   (absent adapter is the normal path — BLOCK-5 lock)
3. else invoke adapter.compose(input, profile):
     - sync result → validate immediately
     - promise → race against timeoutMs; timeout → fallback
     - validateBlocks(passed) && types ⊆ profile.allowed_block_types
       && non-empty → use adapter blocks, source 'adapter'
     - anything else (throw / timeout / invalid / empty) →
       core blocks VERBATIM + one { code: 'COMPOSER_ADAPTER_FALLBACK',
       reason: 'timeout'|'error'|'invalid_output' } warning, source 'core'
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
  `DIFF_SUMMARY_MAX_KEY_FILES = 20`, `REVIEW_BUG_MATRIX_MAX_CATEGORIES = 12`,
  `CHECKLIST_ITEM_ID_MAX = 64`, `CHECKLIST_ITEM_LABEL_MAX = 200`,
  `DIFF_SUMMARY_KEY_FILE_MAX = 200`, `MATRIX_CATEGORY_MAX = 200`,
  `REVIEW_LINK_LABEL_MAX = 200`, `REVIEW_LINK_URL_MAX = 2000`,
  `METRIC_ROW_VALUE_FALLBACK_VISUAL_WIDTH = 32` — a `metric_row` item whose
  value exceeds 32 visual units renders the Markdown strip fallback instead of
  the `column_set`); enum checks (`metric_row.tone`,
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

- Exact signature (Round 2 P2-8 lock): `renderTableElements(tableSpec,
  { profile, warnings } = {})` — the first parameter is the `tableSpec`
  (the existing name), NOT `blocks`; the optional last argument is
  `{ profile, warnings }` (absent = today's behavior, byte-identical).
- `markdown`-typed cells: match the FULL `[label](url)` span FIRST (any
  scheme inside the parentheses), then run the existing URL discipline
  (`new URL()`, http/https only, ≤ 2000, no
  control/whitespace/backtick/bracket chars): a passing URL renders as
  native `lark_md` cell text; a FAILING scheme (`javascript:`/`data:`/
  `vbscript:`/anything else) renders as escaped plain text (label only, URL
  dropped) and the rejection is pushed onto the caller's `warnings` sink as
  `{ code: 'UNSAFE_CELL_LINK_REJECTED', message, suggestion, cell_path }`
  (BLOCK-7 lock — the channel exists; nothing unsafe ever reaches a cell).
- `review_bug_matrix` totals: the renderer computes the total column
  (Σ per severity) and total row (Σ per category) from validated integer
  cells — sums are derived, never caller-supplied, so they cannot disagree
  with the matrix.
- Table limits read from the injected profile in the matrix path; the
  existing three-tier heuristics stay for ordinary TableSpecs (their
  constants are now read from `FEISHU_CARD_V2_PROFILE` with the same
  values, so behavior is unchanged).

### 2.7 `src/templates/external-template.mjs` extension (Slice 1) — four
new external block types (ADR-CU-005 external-template lock, Round 2 P1-1)

Real v0.8.0 hardcodes a 5-type allowlist; Slice 1 grows it additively:

- `BLOCK_TYPES` gains the same four names in the same schema order as
  `src/blocks.mjs` (`metric_row`, `checklist`, `diff_summary`,
  `review_bug_matrix`); the existing 5 external types, their fields, and
  their rendering are byte-for-byte unchanged.
- `BLOCK_ALLOWED_KEYS` gains the four field sets, IDENTICAL to the
  built-in IR field sets in §2.5 (same bounds, same enums, same
  fail-closed codes) — external templates get exactly the same validation
  the built-in IR gets, so a malicious external template cannot smuggle a
  looser bound past the IR.
- `actions` stays FORBIDDEN for external templates (external templates
  never emit decision controls — the compiler generates the action row
  after compile; this is unchanged by the four new types).
- `when_field` gating: the four new types support `when_field` exactly
  like the existing 5 external types (a block renders only when the named
  top-level field is present and non-empty; absent → the block is
  skipped, not an error).
- Nested validation reuses the built-in validators from `src/blocks.mjs`
  (the external module delegates per-type validation to the IR validators
  — one implementation, two entry points) — so `metric_row` items, matrix
  cells, and checklist states are validated by the SAME code that
  validates them in the built-in path.
- Compile-path wiring: external `markdown` fields are normalized by
  `normalizeMarkdownForCard` BEFORE `validateBlocks` sees them (the
  reachability note in §2.3); the four new types render through the same
  allowlisted renderers as the built-in path.
- Test surface: `test/external-template-format.test.mjs` appends acceptance
  cases — each new type compiles from an external template (fields +
  `when_field` gating), an unknown external type still fails closed
  `UNKNOWN_BLOCK_TYPE`, and `actions` in an external block still fails
  closed `FORBIDDEN_BLOCK_TYPE` (both existing assertions stay green).

## 3. Integration design

### 3.1 `src/reply.mjs` (Slice 1)

`buildReplyPayloads` (card format) runs `normalizeMarkdownForCard` on the
effective text before `parseMarkdownSegments`, passing a `warnings` sink;
the returned warnings are appended to the existing `warnings[]` on every
result envelope (payload, dry-run result, live result). Delivery is never
blocked: the normalizer cannot throw on content; only pre-existing
`UsageError`/`ReplyError` contracts still fail closed. The `warnings[]`
shape stays `{ code, message, suggestion }` — UX-005 entries add `count`.

**`folded[] → collapsible_panel` wiring (Round 2 P2-5 lock).** The
reply path consumes the normalizer's `folded[]` entries as follows: after
`normalizeMarkdownForCard` returns, `buildReplyPayloads` walks `folded[]`
in order and, for each entry `{ placeholder, content, chars }`, replaces
the `placeholder` line inside the already-split segment stream with a
native `collapsible_panel` element (`{ tag: 'collapsible_panel',
expanded: false, header: { title: { tag: 'plain_text',
content: '展开 ' + chars + ' 字符' } }, elements: [ one `markdown`
element carrying `content` ] }`) appended at the position where the
placeholder segment sat. The placeholder is a Markdown comment, so
`parseMarkdownSegments` emits it as a plain segment — the wire-up step
finds each placeholder segment by exact string match and substitutes the
element in place (order preserved: folded blocks appear where they were,
not appended at the end). Placeholder-vs-folded ownership is 1:1: every
`folded[]` entry's `placeholder` string appears exactly once in `text`,
so the substitution is unambiguous and total. Chunk-span note: a
placeholder never spans a chunk boundary because the normalizer emits it
as a single line inside the block it replaced; `folded[]` entries belong
to the segment that contained their placeholder, so a huge single block
folds whole even when chunking later splits surrounding paragraphs.

### 3.2 `src/blocks.mjs` compile path (Slice 1)

`renderBlocksToElements` keeps its ONE-argument signature
byte-identical (it returns `object[]` — changing the return shape would
break every existing caller). The guard/normalize surface is a SEPARATE
exported function: `renderBlocksToElementsGuarded(blocks, {
profile = FEISHU_CARD_V2_PROFILE, applyBudgetGuard = true, warnings = [] })
→ { elements: object[], warnings: object[] }` (BLOCK-7 P2 lock — no
invented return shape on the frozen function). It renders, optionally
normalizes block markdown first, then runs `degradeCardBudget` when
`applyBudgetGuard` is true, collecting `CARD_BUDGET_*` / UX-005 /
`UNSAFE_CELL_LINK_REJECTED` warnings into the returned array. Existing
one-argument callers are untouched; guarded callers (the pr-review compile
path, external template compile) opt in explicitly — the guarded call is
the ONLY way blocks-path callers reach the guard; the plain one-argument
`renderBlocksToElements` never guards (frozen signature, frozen behavior).

**`folded[]` on the blocks path (Round 3 P2-3 lock)**: `folded` is a
FIELD of the second (options) argument — not a third argument. The full
signature is `renderBlocksToElementsGuarded(blocks, {
profile = FEISHU_CARD_V2_PROFILE, applyBudgetGuard = true, warnings = [],
folded = [] })` — a TWO-argument function; `folded` defaults to `[]`. When
the normalizer (run inside the guarded call when block markdown is
normalized) emits `folded[]` entries, each entry's placeholder inside the
rendered element stream is replaced by the same `collapsible_panel` element
construction as §3.1 (shared helper exported from
`src/markdown-normalize.mjs`: `foldedEntriesToPanelElements(folded)` →
`collapsible_panel` elements, one per entry, order preserved). The guarded
caller passes its own `folded` sink through the options object; callers
that never fold get the default empty array and zero panel elements
(byte-identical to today).

### 3.3 `src/templates/pr-review.mjs` (Slice 2)

`TOP_LEVEL_FIELDS` + `PR_REVIEW_JSON_SCHEMA.properties` gain exactly
`review_bug_matrix` and `review_links` — and ONLY those (BLOCK-4 lock:
`layout_hint` is NOT a template input field; it arrives via the compile
context: `compilePrReviewInput(input, { layoutHint })` reuses the existing
second `context` argument alongside `secrets`, default `detailed`). Both
new input fields are optional; validation reuses the new block validators
so malformed matrix/link evidence fails closed with the template's
structured `errors` report. `buildBlocks` is replaced by
`composeDecisionSurface(prepared, { profile, layoutHint })`; the
`detailed` rule table reproduces today's block sequence exactly, so the two
existing sequence assertions pass unchanged. `compilePrReviewInput` then
renders the composed blocks and runs the budget guard ON BY DEFAULT
(`applyBudgetGuard` defaults true; `applyBudgetGuard: false` in the
compile context returns the raw over-budget card for debugging).

### 3.4 CLI (Slice 2)

`src/decision-send.mjs`: `--layout-hint`, `--capability-profile`,
`--composer-timeout <ms>` — validated fail-closed (exit 2 before any
Feishu call), threaded into template compile; usage text documents all
three. **The CLI public flag set is EXACTLY these three (Round 2 P1-2
lock)**: there is NO `--composer-adapter` flag — a CLI flag that names an
adapter would be arbitrary module loading from a command-line string, and
the `ComposerAdapter` seam is a programmatic JS/ESM extension point only
(ADR-CU-010's adapter exposure boundary). A host that embeds
`agent-lark-ui` as a library registers adapters via
`registerComposerAdapter` at startup and passes them by reference; the
shipped CLI binary exposes no adapter surface. `bin/agent-lark-send.mjs`
is the thin shim over `main` and needs no edit.

### 3.5 MCP (Slice 2)

`SEND_DECISION_CARD_SCHEMA` gains exactly two additive optional top-level
properties (`layout_hint` enum, `composer_adapter_name` string naming a
programmatically registered adapter — MCP over JSON-RPC cannot carry JS
functions, so the wire carries the NAME only); the other 9 tool schemas
stay unchanged; tool count stays 10. The server resolves
`composer_adapter_name` against its adapter registry: unknown name →
fail-closed `UNKNOWN_COMPOSER_ADAPTER` structured error; absent → the
normal core path with zero warnings. `get_ui_blocks_schema` serializes
`BLOCKS_SCHEMA` and therefore exposes the four new block defs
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
`UNSAFE_CELL_LINK_REJECTED` (table-cell link rejection, REQ-CU-006),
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
      core rule table OR validated adapter blocks (lossless fallback on
      explicit-adapter failure only; absent adapter = normal core path)
  → renderBlocksToElementsGuarded(blocks, { profile, applyBudgetGuard = true })
      renders + guards ON BY DEFAULT (applyBudgetGuard: false for raw debug)
  → Card 2.0
```

### 5.2 Adapter contract (locked)

- shape `{ name: string (≤ 64), compose(input, profile) → blocks[] | Promise }`;
  adapters are registered programmatically (`registerComposerAdapter`) and
  passed by reference — never serialized across a wire;
- sync adapters run inline; async adapters race `timeoutMs` (default 250);
- output MUST pass `validateBlocks` AND the profile's `allowed_block_types`
  allowlist AND be non-empty;
- **absent adapter** → core blocks verbatim, `source: 'core'`, ZERO warnings
  (the normal default path — BLOCK-5 lock);
- explicit-adapter failure (timeout / throw / invalid / empty) → core blocks
  verbatim + one `COMPOSER_ADAPTER_FALLBACK` warning
  (`reason: timeout|error|invalid_output`);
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
