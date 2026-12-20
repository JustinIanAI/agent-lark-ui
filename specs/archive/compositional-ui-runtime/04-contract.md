# 04 — Feature Contract

- **Contract-Status**: DRAFT (pending human Gate 1 approval; NOT self-approved)
- **Feature**: `compositional-ui-runtime`
- **Feature Branch**: `feat/v090-compositional-ui-runtime-spec` (Phase 0 spec
  PR); implementation branches derived from approved Gate 1 contract per
  LoopX workflow
- **LoopX Goal**: `PENDING-GATE1-REGISTRATION`
- **Base Commit**: `26f44286e3faa28df3d094fa956d073c705a30a1` (`origin/main`,
  `v0.8.0`)
- **Protocol Versions**: `agent_hitl_v1` (legacy alias `orca_hitl_v1`
  unchanged); Card schema `2.0`; safe blocks IR v2 (7 → 11 types)
- **Spec Anchors**: `specs/features/compositional-ui-runtime/00-context.md`,
  `01-decisions.md` (ADR-CU-001..012), `02-design.md`, `03-tasks.md`,
  `05-evidence.md`
- **Revision**: Phase 0 initial draft (2026-12-19); Round 1 + Round 2 + Round 3
  revisions closing Codex review findings (R3: `src/index.mjs` added to the
  Slice 2 write scope, absent-adapter wording unified, six tiny residuals closed)
- **Freeze Rule**: This contract is DRAFT and non-binding for implementation
  until a human reviewer approves Gate 1. After approval, any change to
  requirements, acceptance criteria, public error codes/shapes, limits,
  security invariants, scope, or allowed write scope requires an explicit
  contract revision and fresh approval. Implementation must not self-approve
  Gate 1, write to `~/.loopx/registry.global.json`, merge, or release.

## 1. Summary & Technical Requirement

Deliver `agent-lark-ui` `v0.9.0` compositional UI runtime in two
independently reviewable slices on top of `v0.8.0`:

1. **Slice 1 — Capability Profile + Budget Guard + UX-005 Normalization + 4
   Semantic Blocks**: a declarative data-driven `ImCapabilityProfile`
   (`src/im-capability.mjs`) shipping the built-in `feishu_card_v2` profile
   ONLY (zero empty stub adapters for other IMs); a budget-aware
   button-preservation guard (`src/card-budget.mjs`) enforcing that under ANY
   byte/element overflow the ladder folds appendices → degrades tables →
   strips code-fence wrappers → shrinks passive body text while 100%
   preserving interactive decision buttons, form controls, and exact
   unmutated callback values, with zero unpaired UTF-16 surrogates and a
   verified `fitsCardBudget` postcondition; UX-005 non-blocking thin
   normalization (`src/markdown-normalize.mjs`) emitting structured
   `warnings[]` (`BACKTICKED_URL`, `MALFORMED_TABLE`, `WIDE_TABLE_DEGRADED`,
   `EXTERNAL_IMAGE_UNSUPPORTED`, `GFM_NORMALIZED`,
   `OVERSIZED_BLOCK_FOLDED`) that never blocks delivery; and four new safe
   semantic blocks (`metric_row`, `checklist`, `diff_summary`,
   `review_bug_matrix` — the last implementing UX-006 with auto-summed total
   column and total row plus safe-protocol `lark_md` table cell links in
   `table-card.mjs`, rejecting `javascript:`/`data:`).
2. **Slice 2 — Deterministic UI Composer + Adapter + Integration Sync**: a
   pure deterministic rule-based composer (`src/ui-composer.mjs`)
   `composeDecisionSurface(input, { profile, layoutHint, adapter,
   timeoutMs })` with `layoutHint` ∈ `compact` | `executive` | `detailed`,
   zero LLM calls in core, deterministic output; a pluggable
   `ComposerAdapter` extension interface (sync or async `compose(input,
   profile)` returning allowlisted `blocks[]`) with strict timeout guard,
   allowlist schema validation, and 100% lossless fallback to the
   deterministic composer plus a non-blocking warning on explicit-adapter
   timeout/error/invalid output (an absent adapter runs the deterministic
   composer with ZERO warnings — REQ-CU-009 / AC-18 / AC-19); the
   `pr-review` UX-006 integration
   (additive optional `review_bug_matrix` + `review_links` fields,
   backward compatible); and the final CLI / MCP / `SKILL.md` / references /
   docs / tests sync.

This is a **Technical Requirement** contract (zero user stories).
Implementation is gated by this document and the ADRs in `01-decisions.md`;
all work is TDD as specified in `03-tasks.md`.

## 2. Structured Requirements (`REQ-CU-*`)

### REQ-CU-001 — Declarative data-driven ImCapabilityProfile
(`src/im-capability.mjs`)

Provide `src/im-capability.mjs` exporting `ImCapabilityProfile`,
`createImCapabilityProfile`, and `FEISHU_CARD_V2_PROFILE`:

- `createImCapabilityProfile(input)` validates, deep-freezes, and returns a
  profile; unknown fields rejected (`UNKNOWN_FIELD`), control characters
  rejected (`INVALID_CONTENT`), and every limit range-checked
  (`card_byte_limit` 1..1_000_000, `element_limit` 1..10_000,
  `native_table_max_columns` 1..20, `native_table_max_rows` 1..10_000,
  `native_table_max_cell_visual_width` 1..200, `max_block_markdown`
  1..100_000, `max_blocks` 1..512, `max_block_depth` 1..4).
- The single built-in profile is `FEISHU_CARD_V2_PROFILE` with the locked
  values: `profile_id: 'feishu_card_v2'`, `card_byte_limit: 28672`,
  `element_limit: 200`, `native_table_max_columns: 5`,
  `native_table_max_rows: 100` (consumed by the budget guard's table-row
  rung of REQ-CU-003 — AC-04 pins that consumption; the matrix renderer
  reads `native_table_max_columns` for its native-table column ceiling via
  REQ-CU-005/REQ-CU-006 — the two fields are distinct limits, not the
  same one),
  `native_table_max_cell_visual_width: 32`,
  `max_block_markdown: 20_000`, `max_blocks: 64`, `max_block_depth: 2`,
  `collapsible_supported: true`, `link_supported: true`,
  `button_supported: true`, `form_supported: true`,
  `markdown_cell_links_supported: true`, `allowed_block_types` = exactly
  the 11 block types, and a non-empty frozen `supported_markdown_subset`
  containing `link`, `autolink`, `pipe_table`, `fence`, `emoji`.
- **M2 ships ONLY the feishu_card_v2 profile** — zero empty stub adapters
  for other IMs; a second IM is a future data change plus adapter wiring.
- The profile is the ONLY source of card limits: every UX-005 normalization
  threshold, budget-guard limit, table-renderer limit, and composer
  allowlist reads from the injected profile with ZERO hardcoded magic
  numbers in the consuming modules (source-level assertion in tests).
- The module is pure data + pure validators: importing it performs zero I/O.

### REQ-CU-002 — Budget measurement (`src/card-budget.mjs`)

Provide `measureCardBudget(card, profile)` and `fitsCardBudget(card,
profile)`:

- `measureCardBudget` returns `{ byte_length, element_count, over_budget,
  bytes_over, elements_over }`; `byte_length` is the UTF-8 JSON byte length
  of the card (`Buffer.byteLength(JSON.stringify(card), 'utf8')` — bytes,
  not UTF-16 code units); `element_count` counts body elements recursively
  through `collapsible_panel.elements`, `form.elements`, and
  `column_set.columns[].elements` — the real Card 2.0 `column_set` shape
  that `buttonRow`/`buildRowSplitElements` in `src/hitl-card.mjs` emit
  (`columns: [{ tag: 'column', elements: [...] }]`); there is no
  `columns[].fields` anywhere in the shipped tree, and counting
  `columns[].elements` is what makes the element_limit include the decision
  buttons inside every `column_set`.
- `fitsCardBudget(card, profile)` is `true` iff `byte_length <=
  profile.card_byte_limit && element_count <= profile.element_limit`.

### REQ-CU-003 — Budget-aware button-preservation guard
(`src/card-budget.mjs`)

Provide `degradeCardBudget(card, profile)` returning `{ card,
applied_rungs: string[], warnings: object[] }`:

- The ladder applies in order and STOPS at the first rung whose output
  satisfies `fitsCardBudget`: (1) fold trailing `collapsible_panel` appendix
  panels (passive content only) into one note; (2) degrade `table` elements
  with `columns.length > profile.native_table_max_columns` OR
  `rows.length > profile.native_table_max_rows` (or over cell visual width)
  to a single Markdown element — the profile's `native_table_max_rows` IS
  consumed here; (3) strip code-fence wrapper lines from Markdown content,
  keeping fenced body text inline; (4) shrink passive body `markdown` text
  with a trailing `…`.
- **Hard invariant — button preservation**: at EVERY rung the decision
  surface is untouched: every `button`, `form`, `input`, `select_static`
  element and every `value` / `behaviors[].value` callback payload remains
  byte-identical to the pre-degradation snapshot (deep-equal asserted in
  tests for every rung, including pathological inputs whose button labels
  alone exceed the byte budget).
- **Postcondition**: the returned card satisfies `fitsCardBudget(card,
  profile) === true`, OR the result carries exactly one
  `{ code: 'CARD_BUDGET_UNFIT', message, suggestion, bytes_over,
  elements_over }` warning — the rung-4 output (the closest fit) is returned
  with the residual overage stated in the warning; an over-limit card is
  never emitted SILENTLY and never dropped.
- **Surrogate safety**: every text trim is pair-aware — a cut boundary
  landing on a high surrogate (0xD800–0xDBFF) backs off one code point; the
  output contains zero unpaired UTF-16 surrogates and zero U+FFFD (asserted
  on CJK and emoji inputs).
- Purity: the input card is cloned before mutation; the caller's object is
  never aliased or mutated.

### REQ-CU-004 — UX-005 non-blocking thin normalization
(`src/markdown-normalize.mjs`)

Provide `normalizeMarkdownForCard(markdown, { profile, warnings } = {})`
returning `{ text, warnings: object[], folded: object[] }` and never
throwing on content:

- Return shape (locked): `text` is the normalized Markdown (the function
  is a Markdown→Markdown transform — it never produces Card JSON);
  `warnings` is BOTH filled into the caller's `warnings` sink in place AND
  returned; `folded` carries one `{ placeholder, content, chars }` per
  oversized block — the placeholder `<!-- folded: N chars -->` replaces the
  block in `text` and the renderer layer turns each entry into a native
  `collapsible_panel` (the normalizer owns the decision and the content;
  the renderer owns the element — this split keeps the normalizer pure and
  reachable from both the reply path and the blocks path).
- `BACKTICKED_URL`: a raw `https://`/`http://` URL wrapped in backticks
  (`` `https://x` ``) unwraps to the bare URL; backticked non-URLs stay
  verbatim. Detection parses the backtick span FIRST and requires an
  `http(s)://` URL inside SECOND.
- `MALFORMED_TABLE`: pipe-table rows whose cell count differs from the
  header row are repaired to the header count — short rows PAD with `''`;
  long rows MERGE the surplus cells into the last cell joined by ` | `
  (today's `normalizeTableRow` semantics in `src/reply.mjs`, preserved —
  never truncate, so the reply path's table behavior does not silently
  change); the warning records the malformation.
- `WIDE_TABLE_DEGRADED`: a pipe table with more columns than
  `profile.native_table_max_columns` is kept as Markdown (warned) rather
  than rejected.
- `EXTERNAL_IMAGE_UNSUPPORTED`: ANY `<img …>` tag is dropped entirely
  (Feishu Card 2.0 embeds images only via `img_key` elements, so no
  external image URL of ANY scheme can render). Detection matches the TAG
  first (`<img\b[^>]*>`) — scheme-independent; the tag is dropped and the
  warning records what was there.
- `GFM_NORMALIZED`: `<br>` / `<br/>` → newline; `- [x]` → `- ✅ `; `- [ ]`
  → `- ⬜ `; plain list items untouched.
- `OVERSIZED_BLOCK_FOLDED`: a single Markdown block over
  `profile.max_block_markdown` folds — placeholder in `text`, content in
  `folded[]` (content preserved — never truncated). Reachable by direct
  call (tests call it with a >`max_block_markdown` string), on the reply
  path (pre-chunk text with a huge single block), and on the blocks path
  (external template `markdown` fields are normalized before
  `validateBlocks` sees them).
- Every fix emits a structured warning `{ code, message, suggestion,
  count }` deduped per code with bounded counts; warnings integrate into
  the existing non-blocking `warnings[]` surface of `src/reply.mjs`.
- **Shared panel helper (Round 3 P2-3 lock)**: `src/markdown-normalize.mjs`
  additionally exports `foldedEntriesToPanelElements(folded)` → one native
  `collapsible_panel` element per `folded[]` entry (`{ placeholder, content,
  chars }`), order preserved, `expanded: false`, header title reading the
  folded char count, body carrying `content` verbatim. Both integration
  paths (§3.1 reply / §3.2 blocks of 02-design) consume this single helper.
- **Never blocks delivery**: the function returns text + warnings for any
  input; only pre-existing `UsageError` / `BlocksValidationError` /
  `ReplyError` contracts fail closed.

### REQ-CU-005 — Four new safe semantic blocks (`src/blocks.mjs`)

`BLOCK_TYPES` grows 7 → 11 additively in schema order (the 7 existing
names first, then `metric_row`, `checklist`, `diff_summary`,
`review_bug_matrix`); the existing 7 types' fields, validation, and
rendering are byte-for-byte unchanged:

- `metric_row`: `{ items: [{ label, value, delta?, tone? }] }`, 2–4 items
  (`METRIC_ROW_MAX_ITEMS = 4`), label ≤ 200 (`METRIC_ROW_LABEL_MAX = 200`),
  value ≤ 200 (`METRIC_ROW_VALUE_MAX = 200`), delta ≤ 64
  (`METRIC_ROW_DELTA_MAX = 64`), `tone ∈ info|warning|danger|success`;
  renders one `column_set` flow row, or a Markdown strip when a value
  exceeds `METRIC_ROW_VALUE_FALLBACK_VISUAL_WIDTH = 32` visual units
  (the strip fallback threshold — mirrored from 02 §2.5).
- `checklist`: `{ items: [{ id, label, state }] }`, ≤ 20 items
  (`CHECKLIST_MAX_ITEMS = 20`), `id ≤ 64`
  (`CHECKLIST_ITEM_ID_MAX = 64`), `label ≤ 200`
  (`CHECKLIST_ITEM_LABEL_MAX = 200`), `state ∈ pass|fail|warn|pending`;
  renders a Markdown list with ✅/❌/⚠️/⬜ prefixes and `hr` separation
  when > 4 items.
- `diff_summary`: `{ files, added, deleted, key_files[], details? }`,
  counts non-negative integers, `key_files` ≤ 20
  (`DIFF_SUMMARY_MAX_KEY_FILES = 20`), each `key_files[].file ≤ 200`
  (`DIFF_SUMMARY_KEY_FILE_MAX = 200`); renders a summary line + key-files
  list; `details` over the profile block budget auto-folds into a collapsed
  `collapsible_panel`.
- `review_bug_matrix` (UX-006): `{ categories: [{ category, p0, p1, p2 }],
  review_links?: [{ label, url }] }`, ≤ 12 categories
  (`REVIEW_BUG_MATRIX_MAX_CATEGORIES = 12`), `category ≤ 200`
  (`MATRIX_CATEGORY_MAX = 200`), cells non-negative integers;
  `review_links[].label ≤ 200` (`REVIEW_LINK_LABEL_MAX = 200`),
  `review_links[].url ≤ 2000` (`REVIEW_LINK_URL_MAX = 2000`);
  renders a table (native when ≤ `profile.native_table_max_columns`, else
  kv_cards) with an **auto-summed total column** (Σ per severity) and
  **auto-summed total row** (Σ per category) derived from the validated
  cells — sums are never caller-supplied; `review_links` render as
  safe-protocol clickable links.
- Every new type validates fail-closed: unknown fields `UNKNOWN_FIELD`,
  control chars `INVALID_CONTENT`, bounds `INVALID_LENGTH`, enums
  `INVALID_CONTENT`; `validateBlocks` rejects unknown types unchanged.
- `BLOCKS_SCHEMA.$defs.block.oneOf` gains the four refs (count 11).

### REQ-CU-006 — Safe-protocol `lark_md` table cell links
(`src/table-card.mjs`)

- A `markdown`-typed cell whose value matches the full `[label](url)`
  span (any scheme inside the parentheses) renders as native `lark_md`
  cell text ONLY when `url` passes the existing URL discipline:
  `new URL()` parse, scheme `http:`/`https:` only, trimmed, ≤ 2000 chars,
  no control characters, no whitespace/backtick/bracket characters.
  Detection parses the span FIRST and decides the scheme SECOND — a
  design that regex-filters for `https?://` first would never see a
  `javascript:` URL to reject.
- `javascript:`, `data:`, `vbscript:`, and any other scheme are REJECTED:
  the cell renders as escaped plain text (label only, URL dropped) and the
  rejection is pushed onto the caller's `warnings` sink as
  `{ code: 'UNSAFE_CELL_LINK_REJECTED', message, suggestion, cell_path }`
  — the channel exists and is typed; no unsafe scheme ever reaches a
  rendered cell.
- Link rendering is gated on the profile:
  `profile.markdown_cell_links_supported === false` renders plain text even
  for safe URLs.
- Ordinary `text` cells and `options` pills are unchanged.
- Exact signature (Round 2 lock): `renderTableElements(tableSpec,
  { profile, warnings } = {})` — the first parameter is the existing
  `tableSpec`; the optional last argument carries `{ profile, warnings }`.

### REQ-CU-007 — UX-005 integration into `src/reply.mjs`

- `buildReplyPayloads` (card format) runs `normalizeMarkdownForCard` on the
  effective text before `parseMarkdownSegments`, with a warnings sink; the
  returned UX-005 warnings are appended to the existing `warnings[]` on
  every result envelope (payload, dry-run result, live result).
- Delivery is never blocked; the normalizer cannot throw on content.
- Existing reply tests pass unchanged; only appended cases are added.
- **`folded[] → collapsible_panel` wiring (Round 2 P2-5 lock)**: after
  normalization, `buildReplyPayloads` substitutes each `folded[]` entry's
  placeholder segment with a native `collapsible_panel` element
  (`expanded: false`, header title reading the folded char count, body
  carrying the content verbatim) at the placeholder's position in the
  segment stream — order preserved, 1:1 placeholder↔entry, placeholders
  never span chunk boundaries.

### REQ-CU-008 — Deterministic UI Composer core (`src/ui-composer.mjs`)

Provide `composeDecisionSurface(input, { profile = FEISHU_CARD_V2_PROFILE,
layoutHint = 'detailed', adapter = null, timeoutMs = 250 } = {})` returning
`{ blocks, warnings, source }`:

- `layoutHint` ∈ `compact` | `executive` | `detailed` (closed enum);
  invalid values fail closed with `INVALID_LAYOUT_HINT`.
- The core is pure and deterministic: given `(input, profile, layoutHint)`
  the output `blocks[]` is a deterministic function; zero LLM calls, zero
  network, zero `Math.random`, zero wall-clock reads in core; composing
  twice yields deep-equal output; a representative surface composes in
  well under 5 ms (measured and asserted).
- Rule tables choose block ORDER and DENSITY: `compact` = summary →
  metric_row (when KPI evidence) → actions (passive evidence folded);
  `executive` = summary → CI callout → metric_row → actions (review/risks/
  evidence in one collapsible); `detailed` = summary → CI callout → review
  callout → checks table → risks callout(s) → metric_row → review_bug_matrix
  → evidence collapsible(s) → images → tables → actions (reproduces
  today's `buildBlocks` sequence exactly).
- Core output passes `validateBlocks` and the profile's
  `allowed_block_types` allowlist.

### REQ-CU-009 — Pluggable ComposerAdapter extension interface

- Adapter shape: `{ name: string (≤ 64), compose(input, profile) →
  blocks[] | Promise<blocks[]> }`; invoked ONLY when supplied.
- **Timeout guard**: async adapters race `timeoutMs` (default 250 ms);
  on timeout the core output is used; sync adapters run inline (not timed).
  Locked semantics (Round 2 P2-7): `timeoutMs === null` disables the guard
  for that invocation; any other non-positive or non-finite value (`0`,
  negative, `NaN`) is treated as the default 250 ms — a wedged adapter can
  never race a zero/negative budget; the guard is hard-capped at
  **10 000 ms** — any larger explicit value is clamped to the cap.
- **Allowlist validation**: adapter output MUST pass `validateBlocks`, be
  non-empty, and contain only types in `profile.allowed_block_types`;
  otherwise the output is rejected.
- **Absent adapter is the NORMAL path (zero warnings)**: when no adapter
  is supplied (the default for every existing caller), the composer runs
  the deterministic core and returns `{ blocks, warnings: [], source:
  'core' }` — no `COMPOSER_ADAPTER_FALLBACK`, no `adapter` field.
- **Lossless fallback**: on timeout, thrown error, or invalid/empty output
  from an EXPLICIT adapter, the composer returns the deterministic core
  blocks VERBATIM (byte-identical) plus exactly one non-blocking warning
  `{ code: 'COMPOSER_ADAPTER_FALLBACK', reason: 'timeout' | 'error' |
  'invalid_output', adapter }`. The fallback never merges, reorders, or
  partially applies adapter output.

### REQ-CU-010 — pr-review UX-006 integration (additive, backward compatible)

- `TOP_LEVEL_FIELDS` and `PR_REVIEW_JSON_SCHEMA.properties` gain exactly
  two optional properties: `review_bug_matrix`
  (`{ categories: [{ category, p0, p1, p2 }] }`) and `review_links`
  (`[{ label, url }]`); `required` is unchanged; existing inputs validate
  identically. `layout_hint` is NOT among them (BLOCK-4 lock): it never
  enters the template input JSON or the schema — it arrives via the compile
  context (`compilePrReviewInput(input, { layoutHint })` reusing the
  existing second `context` argument, default `detailed`), because
  `validateInternal` rejects unknown top-level keys today and an
  input-field `layout_hint` would force a third schema property.
- Malformed matrix/link evidence fails closed through the template's
  structured `errors` report (reusing the new block validators).
- `buildBlocks` is replaced by `composeDecisionSurface(prepared, {
  profile, layoutHint })` where `layoutHint` comes from the compile
  context (CLI `--layout-hint` / MCP `layout_hint` flow through it); the
  `detailed` rule table reproduces today's block sequence exactly, so the
  two existing block-sequence assertions in
  `test/templates-pr-review.test.mjs` pass unchanged and existing inputs
  compile byte-identically.
- Absent `review_bug_matrix` / `review_links` → neither block appears.
- **Default guard activation**: `compilePrReviewInput` runs
  `degradeCardBudget` on the rendered card BY DEFAULT (`applyBudgetGuard`
  defaults true; `applyBudgetGuard: false` in the compile context returns
  the raw over-budget card for debugging). The default path is asserted by
  tests — an over-budget input comes back fitting or carrying
  `CARD_BUDGET_UNFIT` without any opt-in flag.

### REQ-CU-011 — CLI exposure (`src/decision-send.mjs`)

- New optional flags: `--layout-hint <compact|executive|detailed>`,
  `--capability-profile <name>` (default `feishu_card_v2`;
  unknown names fail closed), `--composer-timeout <ms>` — validated
  fail-closed (exit 2 before any Feishu call) and threaded into template
  compile; usage text documents all three. **The CLI public flag set is
  EXACTLY these three (Round 2 P1-2 lock)**: there is NO
  `--composer-adapter` flag — a flag naming an adapter would be arbitrary
  module loading from a command-line string; the `ComposerAdapter` seam is
  a programmatic JS/ESM extension point only (registerComposerAdapter at
  startup, adapters passed by reference). A host embedding the library may
  register adapters before invoking `main`; the shipped CLI binary exposes
  no adapter surface.
- `bin/agent-lark-send.mjs` is a thin shim over `main` and needs no edit.

### REQ-CU-012 — MCP exposure (`src/mcp-server.mjs`)

- `SEND_DECISION_CARD_SCHEMA` gains exactly two additive optional
  top-level properties: `layout_hint` (enum of the three values) and
  `composer_adapter_name` (string, max 64, naming a programmatically
  registered adapter); the other 9 tool schemas stay unchanged; the tool
  count stays 10; no existing tool changes name, input shape, or behavior.
- **Adapter exposure boundary**: the `ComposerAdapter` is a programmatic
  JS/ESM extension point — hosts register adapters once at startup
  (`registerComposerAdapter({ name, compose })` in
  `src/ui-composer.mjs`) and pass them by reference. MCP over JSON-RPC
  cannot carry JS functions (JSON Schema cannot describe `compose`), so
  the wire carries the NAME only: the server resolves `composer_adapter_name`
  against its registry — unknown name → fail-closed
  `UNKNOWN_COMPOSER_ADAPTER` structured error; absent → the normal core
  path with zero warnings. The CLI has NO adapter flag (P1-2 lock): a
  named-adapter resolution surface exists only for host processes that
  register adapters programmatically; the shipped CLI flag set is
  `--layout-hint` / `--capability-profile` / `--composer-timeout` only.
- `get_ui_blocks_schema` serializes `BLOCKS_SCHEMA` and therefore exposes
  the four new block defs automatically.
- `dry_run` previews compose + guard without credentials.

### REQ-CU-015 — External-template acceptance of the four new block types
(`src/templates/external-template.mjs`, Slice 1; Round 2 P1-1 lock)

- The module's hardcoded 5-type `BLOCK_TYPES` allowlist and
  `BLOCK_ALLOWED_KEYS` map grow additively with the four new types — the
  same names, same schema order, same fields, same bounds, same enums, and
  same fail-closed codes as the built-in IR (REQ-CU-005), validated by
  DELEGATING to the built-in per-type validators (one implementation, two
  entry points — an external template cannot smuggle a looser bound past
  the IR).
- The four new types support `when_field` gating exactly like the
  existing 5 external types (absent field → block skipped, not an error).
- `actions` stays FORBIDDEN for external templates (external templates
  never emit decision controls; the compiler generates the action row).
- An unknown external block type still fails closed `UNKNOWN_BLOCK_TYPE`;
  the existing `UNKNOWN_BLOCK_TYPE` / `FORBIDDEN_BLOCK_TYPE` assertions
  stay green.
- External `markdown` fields are normalized by
  `normalizeMarkdownForCard` BEFORE `validateBlocks` sees them (an
  oversized external markdown field folds before validation).
- Test surface: `test/external-template-format.test.mjs` appends acceptance
  cases (per-type compile, `when_field` gating, unknown field/type
  rejection, `actions` still forbidden); the module's existing 5-type
  behavior is byte-for-byte unchanged.

### REQ-CU-013 — Final docs / SKILL / references / tests sync (Slice 2)

- `skills/agent-lark-ui/SKILL.md` gains route rows for the four new blocks
  and the composer flags within the locked 35–50 line bound and the
  existing drift-lock token set (`test/skill-drift.test.mjs` green).
- `skills/agent-lark-ui/references/blocks-schema.json` regenerates from
  `BLOCKS_SCHEMA` (11 types) and `references/pr-review.json` from the
  updated template schema; both stay drift-locked deep-equal and byte-
  formatted.
- README + docs document `--layout-hint`, `--capability-profile`,
  `review_bug_matrix`, `review_links`.
- Exactly three test files change expectations intentionally:
  `test/blocks.test.mjs` (7 → 11 types), `test/cli-template.test.mjs`
  (`oneOf.length` 7 → 11), and the appended-case files named in §5; all
  other existing tests pass WITHOUT edit — that is the backward-
  compatibility proof.

### REQ-CU-014 — Backward compatibility, packaging & Phase 0 discipline

- With no adapter, no `layout_hint`, and no new input fields, every
  existing input compiles to byte-identical cards; the 7 existing block
  types, the 8 frozen built-in template schemas, raw `agent_hitl_v1`
  requests, the 10 MCP tools, and existing CLI flags behave unchanged.
- Store/lifecycle/receipt/callback/outbox/audit/authorization/feed-guard
  semantics are untouched (v0.8.0 surfaces are consumers here).
- No new runtime dependency; no package version bump inside the slices
  (`MCP_SERVER_VERSION` and `package.json` stay `0.8.0` until the separate
  release-prep commit).
- Warnings are bounded (deduped per code, capped counts) and non-blocking;
  adapter timeouts are hard-capped at 10 000 ms (REQ-CU-009).
- `src/index.mjs` (public barrel) re-exports the new runtime modules
  additively — `FEISHU_CARD_V2_PROFILE` / `createImCapabilityProfile`,
  `measureCardBudget` / `fitsCardBudget` / `degradeCardBudget`,
  `normalizeMarkdownForCard`, `composeDecisionSurface` /
  `registerComposerAdapter` — because that file is the published public
  surface and the modules must be importable by library hosts (the
  adapter seam's only realistic consumer). Re-exports are additive: every
  existing export is unchanged, so existing importers are unaffected. The
  file is added to the Slice 2 write scope in §5 (Round 3 P1-1 lock: the
  file IS a required source edit — it cannot live outside the allowed
  write scope while §8 forbids touching any file outside it). The
  re-export step is task S2-T5b in `03-tasks.md`; the module's existing
  exports are byte-for-byte unchanged.
- `specs/` excluded from the npm tarball (`npm pack --dry-run --json`
  shows 0 `specs/` entries); leak scan 0 findings.
- Phase 0 adds exactly the six capsule files under
  `specs/features/compositional-ui-runtime/` and touches none of `src/`,
  `bin/`, `test/`, `package.json`, `package-lock.json`, `README.md`,
  `CHANGELOG.md`, `skills/`, or `~/.loopx/registry.global.json`.

## 3. Acceptance Criteria (AC 矩阵 / Feature-level AC)

| AC | Criterion | Slice |
|---|---|---|
| AC-01 | `createImCapabilityProfile` validates/range-checks/freezes (including `native_table_max_rows` 1..10_000); `FEISHU_CARD_V2_PROFILE` pins `card_byte_limit 28672`, `element_limit 200`, `native_table_max_columns 5`, `native_table_max_rows 100`, `native_table_max_cell_visual_width 32`, `max_block_markdown 20000`, `max_blocks 64`, `max_block_depth 2`, the five capability booleans true, and `allowed_block_types` = exactly 11 types; module import is I/O-free | 1 |
| AC-02 | Every consuming module (normalizer, guard, table renderer, composer) reads the profile-governed limits from the injected profile — the source-level assertion covers the profile-governed table limits (`native_table_max_columns`, `native_table_max_rows`, `native_table_max_cell_visual_width`, `max_block_markdown`), not unrelated renderer constants such as `MAX_CELL_TEXT_LENGTH`/`MAX_PAGE_SIZE` | 1 |
| AC-03 | `measureCardBudget` reports UTF-8 byte length + recursive element count through the real `column_set.columns[].elements` shape (decision buttons inside every `column_set` counted); `fitsCardBudget` flips with a synthetic profile limit (limits come from the profile) | 1 |
| AC-04 | The degrade ladder stops at the first fitting rung (fold appendix collapsibles → degrade wide/over-long tables incl. `native_table_max_rows` → strip code fences → shrink passive markdown) and never emits an over-limit card silently — `CARD_BUDGET_UNFIT` warning (with residual `bytes_over`/`elements_over`) on the unfit path | 1 |
| AC-05 | Button-preservation invariant: every rung preserves all `button`/`form`/`input`/`select_static` elements and exact `value`/`behaviors[].value` callback payloads byte-identically (deep-equal snapshot), including pathological inputs | 1 |
| AC-06 | Zero unpaired UTF-16 surrogates and zero U+FFFD in degraded output (pair-aware trims asserted on CJK + emoji inputs); input card never mutated | 1 |
| AC-07 | UX-005 normalizer emits all six locked warnings (`BACKTICKED_URL`, `MALFORMED_TABLE`, `WIDE_TABLE_DEGRADED`, `EXTERNAL_IMAGE_UNSUPPORTED`, `GFM_NORMALIZED`, `OVERSIZED_BLOCK_FOLDED`) with `{ code, message, suggestion, count }` entries, deduped and bounded | 1 |
| AC-08 | Normalization never blocks delivery (returns text + warnings for any input) and integrates into `src/reply.mjs` `warnings[]` on every envelope; an oversized single block folds — the reply payload's card contains a native `collapsible_panel` at the placeholder's position (header reads the folded char count, body carries the content verbatim) via the shared `foldedEntriesToPanelElements` helper; existing reply tests pass unchanged | 1 |
| AC-09 | `BLOCK_TYPES`/`BLOCKS_SCHEMA` list exactly 11 types in schema order; the 7 existing types validate and render byte-for-byte unchanged; the three count-pinning tests are the only intentional expectation edits | 1 |
| AC-10 | `metric_row` (2–4 items, column_set or Markdown fallback), `checklist` (4 states, hr separation > 4 items), `diff_summary` (summary + key_files + auto-fold details) validate fail-closed and render allowlisted elements only | 1 |
| AC-11 | `review_bug_matrix` renders with auto-summed total column AND total row derived from validated cells (never caller-supplied); ≤ 12 categories; native table when ≤ profile columns else kv_cards | 1 |
| AC-12 | Safe-protocol `lark_md` cell links render ONLY for http(s) URLs passing the existing URL discipline; `javascript:`/`data:`/`vbscript:`/other schemes rejected (label-only render + structured warning); profile gating honored | 1 |
| AC-13 | Ordinary `text` cells and `options` pills unchanged; existing `test/table-card.test.mjs` passes without edit | 1 |
| AC-14 | Slice 1 verification: both timezone runs green; leak scan 0; pack 0 `specs/`; doctor exit 0; pre-review 0 violations; registry SHA-256 unchanged; Slice 1 touches no composer/adapter surfaces | 1 |
| AC-15 | Slice 1 write scope matches §5 exactly (verifier-clean) | 1 |
| AC-16 | `composeDecisionSurface` core is deterministic (double-compose deep-equal), zero LLM/network/random/wall-clock, < 5 ms on a representative surface, output passes `validateBlocks` + profile allowlist | 2 |
| AC-17 | `layoutHint` closed enum (`compact`/`executive`/`detailed`); invalid → `INVALID_LAYOUT_HINT`; `detailed` reproduces today's pr-review block sequence exactly | 2 |
| AC-18 | Adapter seam: absent → core verbatim with ZERO warnings (the normal path); valid sync/async adapter output used; timeout → `reason: 'timeout'` fallback; throw → `reason: 'error'`; invalid/empty/disallowed → `reason: 'invalid_output'` — never merged or partial | 2 |
| AC-19 | Fallback output is byte-identical to the no-adapter output (deep-equal) and carries exactly one `COMPOSER_ADAPTER_FALLBACK` warning (`reason: timeout\|error\|invalid_output` only — never `absent`); sync adapters run inline untimed | 2 |
| AC-20 | pr-review UX-006: `review_bug_matrix` + `review_links` are additive optional input fields; absent → byte-identical compile; malformed evidence fails closed via the structured `errors` report; schema gains exactly +2 optional properties (`layout_hint` NOT among them — it arrives via the compile context), `required` unchanged | 2 |
| AC-21 | CLI `--layout-hint` / `--capability-profile` / `--composer-timeout` validated fail-closed (exit 2 before Feishu) and threaded into the compile context; usage text documents all three; the CLI public flag set is EXACTLY these three — NO `--composer-adapter` flag (P1-2 lock: the ComposerAdapter seam is programmatic JS/ESM only) | 2 |
| AC-22 | MCP `send_decision_card` gains exactly `layout_hint` + `composer_adapter_name` optional properties (the wire carries the adapter NAME — a JS function cannot cross JSON-RPC); other 9 tool schemas deep-equal unchanged; tool count stays 10; unknown adapter name → `UNKNOWN_COMPOSER_ADAPTER`; `get_ui_blocks_schema` exposes the four new block defs | 2 |
| AC-23 | `SKILL.md` stays within 35–50 lines and its drift-lock token set; `references/blocks-schema.json` + `references/pr-review.json` regenerate drift-locked deep-equal; README/docs document the new surface | 2 |
| AC-24 | Slice 2 verification: both timezone runs green; leak scan 0; pack 0 `specs/`; doctor exit 0; pre-review 0 violations; registry SHA-256 unchanged; `git diff` lists exactly the Slice 2 write scope | 2 |
| AC-25 | Slice 2 write scope matches §5 exactly (verifier-clean) | 2 |
| AC-26 | Composer pipeline order locked: validate evidence → compose (core or validated adapter with lossless fallback on explicit-adapter failure only) → render → guard ON BY DEFAULT (`applyBudgetGuard: false` only for raw debug) → Card 2.0 | 2 |
| AC-27 | No adapter + no `layout_hint` + no new input fields → byte-identical cards for every existing input (backward-compatibility proof via unedited suites) | 2 |
| AC-28 | Phase 0 discipline: exactly six capsule files; nothing else moves; versions stay 0.8.0 | 0 |
| AC-29 | External-template acceptance: the four new block types compile from external templates with the same fields/bounds/enums as the built-in IR (delegated validation), honor `when_field` gating, keep `actions` FORBIDDEN, keep the existing `UNKNOWN_BLOCK_TYPE`/`FORBIDDEN_BLOCK_TYPE` assertions green, and normalize external `markdown` before validation; `test/external-template-format.test.mjs` carries the appended cases; the module's existing 5-type behavior is byte-for-byte unchanged | 1 |

## 4. Scope & Non-goals

- **In scope**: the four new modules; the four new block types; safe
  `lark_md` cell links; the reply-path normalization integration; the
  deterministic composer + adapter seam; the pr-review UX-006 integration;
  CLI/MCP additive exposure; the SKILL/references/docs/tests sync; the
  tests named in §5.
- **Out of scope**: any adapter implementation for an IM other than
  Feishu Card 2.0 (zero empty stubs in M2); changes to the external
  declarative loader format beyond accepting the four new block types;
  store/lifecycle/receipt/callback/outbox/audit/authorization/feed-guard
  internals; LLM-assisted composition in core; version bumps inside the
  slices; LoopX registry mutation; Gate 1/Gate 2 self-approval;
  merge/release in Phase 0.

## 5. Allowed write scope (implementation slices)

> Note on existing test files: `test/blocks.test.mjs` and
> `test/cli-template.test.mjs` grow their block-count assertions from 7 to
> 11 in Slice 1 (the ONLY intentional expectation-list updates in Slice 1).
> `test/reply-card2.test.mjs` and `test/reply.test.mjs` only ever gain
> appended test cases. `test/table-card.test.mjs` is ZERO-edit (BLOCK-2
> lock): every safe-link and rejection case lives in the NEW
> `test/table-card-links.test.mjs`. `test/external-template-format.test.mjs`
> gains appended acceptance cases for the four new external block types
> (its existing `UNKNOWN_BLOCK_TYPE`/`FORBIDDEN_BLOCK_TYPE` assertions stay
> green). `test/skill-drift.test.mjs` needs NO edit (references regenerate
> from runtime sources and the drift test deep-equals them).

- Slice 1: `src/im-capability.mjs`, `src/card-budget.mjs`,
  `src/markdown-normalize.mjs`, `src/blocks.mjs`, `src/table-card.mjs`,
  `src/reply.mjs`, `src/templates/external-template.mjs`,
  `test/im-capability.test.mjs`,
  `test/card-budget.test.mjs`, `test/markdown-normalize.test.mjs`,
  `test/blocks-new-types.test.mjs`, `test/table-card-links.test.mjs`,
  `test/blocks.test.mjs`, `test/cli-template.test.mjs`,
  `test/reply-card2.test.mjs`, `test/reply.test.mjs`,
  `test/external-template-format.test.mjs`.
- Slice 2: `src/ui-composer.mjs`, `src/templates/pr-review.mjs`,
  `src/decision-send.mjs`, `src/mcp-server.mjs`, `src/index.mjs`,
  `skills/agent-lark-ui/SKILL.md`,
  `skills/agent-lark-ui/references/blocks-schema.json`,
  `skills/agent-lark-ui/references/pr-review.json`, `README.md`,
  `docs/protocol.md`, `test/ui-composer.test.mjs`,
  `test/ui-composer-adapter.test.mjs`,
  `test/templates-pr-review.test.mjs`, `test/cli-template.test.mjs`,
  `test/mcp-server.test.mjs`, `test/skill-drift.test.mjs`.

## 6. Verification plan

Each slice, before merge:

1. RED tests written and confirmed failing before implementation,
   including the button-preservation invariant tests (every rung,
   pathological inputs), the surrogate-safety tests (CJK/emoji), the
   UX-005 six-code warning tests, the safe-link rejection tests
   (`javascript:`/`data:`/`vbscript:`), and the adapter fallback matrix
   (absent-zero-warnings, timeout/error/invalid_output).
2. `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` full green.
3. `npm run check:leaks` 0 findings.
4. `npm pack --dry-run --json` 0 `specs/` entries.
5. `loopx-flow doctor` exit 0.
6. `loopx-flow pre-review --l0-only --json` exit 0, 0 violations.
7. `~/.loopx/registry.global.json` SHA-256 unchanged
   (`9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`).
8. Code review approval.

Phase 0 additionally runs, on the final committed tree:

- `contract-spec.js verify` on this `04-contract.md` → `ok: true`,
  `0 errors`, every write-scope entry a real file path.
- Character hygiene scan of all six capsule files: zero `U+FFFD`,
  zero raw NUL/C0/C1 control bytes other than `\n`/`\t`.
- `shasum -a 256` of this `04-contract.md` recorded in `05-evidence.md`
  and the PR body.
- `git diff --name-only origin/main...HEAD` → exactly the six capsule
  files.

## 7. Dependency order

Gate 1 approval → S1-T1 → S1-T2 → S1-T3 → S1-T4 → S1-T5 → S1-T6 (Slice 1
gate) → S2-T1 → S2-T2 → S2-T3 → S2-T4 → S2-T5 (Slice 2 gate). Slice 2 must
not start before Slice 1 is green.

## 8. Risks & review points

- **Write-scope completeness**: every file the slices will touch is
  enumerated in §5, including the three count-pinning test files and the
  drift-locked references; any further file an implementation slice must
  touch requires a contract revision before the slice starts.
- **Button preservation (hard invariant)**: review must confirm the
  decision-controls snapshot deep-equal test exists for every rung and
  that no degradation path rewrites `value`/`behaviors[].value` payloads.
- **Surrogate safety**: review must confirm pair-aware trims and the
  zero-unpaired-surrogate assertion on CJK/emoji inputs.
- **UX-005 never-block**: review must confirm the normalizer cannot throw
  on content and that warnings are bounded/deduped.
- **Safe links**: review must confirm `new URL()` + scheme allowlist is the
  single enforcement point and that `javascript:`/`data:` never render.
- **Determinism**: review must confirm zero LLM/network/random/wall-clock
  in the composer core and the double-compose deep-equal test.
- **Adapter containment**: review must confirm the timeout guard,
  allowlist validation, and byte-identical lossless fallback (never merged).
- **Backward compatibility**: no adapter + no `layout_hint` + no new
  fields must reproduce existing cards byte-for-byte; the unedited suites
  are the regression floor.
- **Phase 0 discipline**: exactly six capsule files; nothing else moves.
