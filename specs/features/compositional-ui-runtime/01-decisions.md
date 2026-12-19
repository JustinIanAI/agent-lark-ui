# 01 — Architecture Decisions (ADR-CU-001..ADR-CU-012)

- **Feature**: `compositional-ui-runtime`
- **Status**: DRAFT (pending human Gate 1 approval; NOT self-approved)
- **Base**: `26f44286e3faa28df3d094fa956d073c705a30a1` (`v0.8.0`)

Every decision below is locked with a deterministic choice and the reason it
was chosen over the rejected alternative. No unresolved alternatives remain.

## ADR-CU-001 — Split v0.9.0 into two cohesive vertical slices: capability+budget+blocks first, composer+integration second

**Decision.** Slice 1 delivers the data-driven `ImCapabilityProfile`
(`feishu_card_v2`), the budget-aware button-preservation guard, UX-005 thin
normalization with `warnings[]`, and the four new safe semantic blocks
(incl. UX-006 `review_bug_matrix` + safe `lark_md` table cell links). Slice 2
delivers the deterministic UI Composer + pluggable `ComposerAdapter`, the
`pr-review` UX-006 integration, and the final CLI/MCP/SKILL/references/docs/
tests sync.

**Rejected.** A single slice mixing profile, guard, normalizer, blocks,
composer, and sync: the composer consumes the profile, the budget guard, and
the new blocks — review would be unanchored (six unrelated subsystems in one
diff), and a composer defect found late would block already-shipped block
work. Also rejected: composer-first — `composeDecisionSurface` cannot emit
`metric_row`/`checklist`/`diff_summary`/`review_bug_matrix` blocks that do not
exist yet.

**Consequence.** Slice 2 depends on Slice 1's profile, guard, normalizer, and
block types. Slice 2 must not start before Slice 1 is green.

## ADR-CU-002 — Capability is a declarative data-driven profile, not an interface with per-IM implementations

**Decision.** `src/im-capability.mjs` exports `ImCapabilityProfile` as a
validated, frozen, plain-data schema plus `createImCapabilityProfile(input)`
and the single built-in `FEISHU_CARD_V2_PROFILE`. The profile is the ONLY
source of card limits: `card_byte_limit` (28672), `element_limit` (200),
`native_table_max_columns` (5), `native_table_max_rows` (100),
`native_table_max_cell_visual_width` (32), the supported Markdown subset
(`supported_markdown_subset`), and the capability booleans
(`collapsible_supported`, `link_supported`, `button_supported`,
`form_supported`, `markdown_cell_links_supported`). Every consumer
(UX-005 normalizer, budget guard, table renderer integration, composer)
reads limits FROM the profile with zero hardcoded magic numbers.

**Rejected.** (a) A `CapabilityAdapter` interface with one implementation
per IM and empty stubs for the others: M2 has exactly one real IM target, so
N−1 empty stubs are dead code that pretends to be an extension surface. (b)
Keeping the constants inline in `table-card.mjs`/`blocks.mjs` and "passing a
profile" only at the edges: the renderers would still branch on hardcoded
numbers, so the profile would be documentation, not the source of truth. (c)
Deriving the profile at runtime from Feishu API responses: card limits are
static contract facts, not discovery data; runtime derivation adds failure
modes to a pure-render pipeline.

**Consequence.** Adding a second IM later is a data change (a new frozen
profile object) plus adapter wiring, with zero renderer edits; today every
limit has exactly one home, and tests can pin the profile values directly.

## ADR-CU-003 — The budget guard is a pure post-render measure-and-degrade pass with a hard button-preservation invariant

**Decision.** `src/card-budget.mjs` exports the pure functions
`measureCardBudget(card, profile)`, `fitsCardBudget(card, profile)`, and
`degradeCardBudget(card, profile)` (no factory wrapper). It measures a
RENDERED Card 2.0 against the profile's `card_byte_limit` (UTF-8 JSON byte
length of the card) and `element_limit` (count of body elements, recursively
through `collapsible_panel.elements`, `form.elements`, and
`column_set.columns[].elements` — the real Card 2.0 `column_set` shape
`buttonRow`/`buildRowSplitElements` emit in `src/hitl-card.mjs`). When over
budget it applies the locked degradation ladder in order, STOPPING at the
first rung that fits:

1. fold trailing `collapsible_panel` appendix panels (last-first) into a
   single "附录已折叠" note — passive content only;
2. degrade `table` elements with `columns.length >
   profile.native_table_max_columns` OR `rows.length >
   profile.native_table_max_rows` (or over cell visual width) to a single
   Markdown pipe-table rendering (the `kv_cards`-style plain text) — the
   profile's `native_table_max_rows` IS consumed at this rung (Round 2
   P2-1 lock: the rung condition is three-way, not two-way);
3. strip code-fence wrapper lines (```-delimited fences) from Markdown
   content, keeping fenced body text inline;
4. shrink passive body `markdown` text (proportional trim with ellipsis,
   never touching button labels, form placeholders, or callback values).

The invariant: at EVERY rung the decision surface is untouched — buttons,
`form`/`input`/`select_static` controls, and every `behaviors[].value` /
`value` callback payload remain byte-identical; only passive content moves.
Output is re-measured and MUST satisfy `fitsCardBudget(card, profile) ===
true` (postcondition); if no rung fits, the guard returns the rung-4 output
plus a structured `CARD_BUDGET_UNFIT` warning (the rung-4 output is the
best-effort closest fit — the warning states the residual
`bytes_over`/`elements_over` so the caller knows it is still over; the
card is never emitted SILENTLY over budget, and never dropped either).
Zero unpaired UTF-16 surrogates: every trim slice is surrogate-pair-aware
(a trailing high surrogate `0xD800–0xDBFF` without its low partner is
never produced — chunk boundaries back off one code point, mirroring the
existing `chunkMarkdown` guard in `src/templates/pr-review.mjs`).

**Rejected.** (a) Pre-render budget planning inside each template: templates
would each re-implement folding, and the plan could not see the final JSON
byte length (escaping, element wrapping change sizes after render). (b)
Hard-truncating the whole card at the byte limit: cuts buttons mid-label and
corrupts callback JSON. (c) Dropping the overflow content silently: the
operator loses evidence with no signal. (d) Byte-length measured in UTF-16
code units: Feishu's limit is bytes; CJK content would be misjudged by 2×.
(e) Naive `text.slice(0, n)` shrinking: can slice between a surrogate pair
and emit U+FFFD-ladden invalid JSON — the pair-aware back-off is mandatory.

**Consequence.** The guard is a pure function over a rendered card; the
postcondition is machine-checkable (`fitsCardBudget === true` or an explicit
`CARD_BUDGET_UNFIT` warning), and the button-preservation invariant is
testable by deep-comparing the decision-controls subtree before/after.

## ADR-CU-004 — UX-005 normalization is thin, non-blocking, and emits structured warnings[] — Strategy B

**Decision.** `src/markdown-normalize.mjs` exports
`normalizeMarkdownForCard(markdown, { profile, warnings })` — a pure,
never-throwing-on-content pass that returns
`{ text, warnings: object[], folded: object[] }`:

- `text` — the normalized Markdown (same input type as the input; the
  function is a Markdown→Markdown transform, it never produces Card JSON);
- `warnings` — the structured UX-005 warning entries
  `{ code, message, suggestion, count }` (the caller's `warnings` sink
  array is filled in place AND returned, so both styles of caller work);
- `folded` — a NEW locked field: when `OVERSIZED_BLOCK_FOLDED` fires, the
  oversized Markdown chunk is REPLACED in `text` by a placeholder line
  `<!-- folded: N chars -->` AND the full oversized content is returned in
  `folded[]` as `{ placeholder, content, chars }`. The renderer layer
  (`parseMarkdownSegments` consumers) turns each `folded[]` entry into a
  native `collapsible_panel` — the normalizer owns the DECISION and the
  content, the renderer owns the element. (A normalizer that returned raw
  Card JSON would break its Markdown→Markdown contract and its reachability
  from both the reply path and the blocks path; splitting decision/content
  from rendering keeps it pure and reachable both ways.)

The normalizer normalizes only what Feishu renders poorly, and every fix
is recorded as a structured warning entry `{ code, message, suggestion,
count }`:

- `BACKTICKED_URL` — a raw `https://`/`http://` URL wrapped in backticks
  (`` `https://x` ``) is unwrapped to a bare URL (Feishu autolinks bare
  URLs; the backtick wrapper suppresses the link). Detection parses the
  backtick span first and then requires the inner text to be an
  `http(s)://` URL — a backticked non-URL stays verbatim;
- `MALFORMED_TABLE` — a pipe table whose header/body rows disagree on column
  count is repaired to the header column count. The repair is PAD-ONLY for
  short rows (a row with FEWER cells than the header gains `''` cells);
  a row with MORE cells than the header keeps today's v0.8.0 semantics —
  the surplus cells are MERGED into the last cell joined by ` | ` (the
  existing `normalizeTableRow` behavior in `src/reply.mjs`, preserved so the
  reply path's table behavior does not silently change); the warning is
  emitted because the table was malformed, not because cells were dropped;
- `WIDE_TABLE_DEGRADED` — a pipe table with more columns than
  `profile.native_table_max_columns` is kept as Markdown (the Card 2.0
  native table path would reject it) and warned;
- `EXTERNAL_IMAGE_UNSUPPORTED` — ANY `<img …>` tag is dropped entirely
  (Feishu Card 2.0 embeds images only via `img_key` elements, so no
  external image URL of ANY scheme — `http(s)`, `data:`, `file:`, or a
  scheme-less relative path — can be rendered). Detection matches the
  TAG first (`<img\b[^>]*>`), then the URL is irrelevant: the tag is
  dropped and the warning records what was there;
- `GFM_NORMALIZED` — `<br>` / `<br/>` → newline, and GFM task-list markers
  `- [x]`/`- [ ]` → `✅`/`⬜` emoji prefixes (Feishu does not render GFM task
  lists);
- `OVERSIZED_BLOCK_FOLDED` — a single Markdown block over
  `profile.max_block_markdown` (read from the profile) is folded: the
  placeholder line replaces it in `text` and the content moves to
  `folded[]` (see the return shape above).

Delivery is NEVER blocked: the function returns text plus warnings; the
caller (`src/reply.mjs` send paths, `src/blocks.mjs` compile path) appends
them to the existing non-blocking `warnings[]` surface (which already
carries `IMPLICIT_TITLE_FALLBACK` and v0.8.0 `FEED_*` entries). Only
structurally invalid input fails closed through the existing
`UsageError`/`BlocksValidationError` contracts.

**Rejected.** (a) Fail-closed on malformed Markdown (Strategy A): a stray
unclosed table would block a real agent reply — the never-block product
rule (UX-004 precedent in `src/reply.mjs`) wins. (b) Silent auto-fix: the
operator never learns their Markdown was rewritten. (c) A full CommonMark
parser: over-engineering for a thin normalizer; only the six listed
constructs are touched, everything else passes through verbatim. (d)
Normalizing inside `parseMarkdownSegments`: that splitter's job is segment
extraction, and mixing mutation with parsing would break the table/HR
segment tests; a separate pass keeps both pure.

**Consequence.** Every UX-005 fix is observable, countable, and testable;
the send path stays non-blocking; and the profile drives the table/block
limits used by the normalizer (zero magic numbers).

## ADR-CU-005 — Four new block types extend the safe-blocks IR additively; the 7 existing types are untouched

**Decision.** `BLOCK_TYPES` grows 7 → 11 by adding `metric_row`,
`checklist`, `diff_summary`, `review_bug_matrix`. Each gets fail-closed
validation (unknown fields rejected, control chars rejected, bounded
lengths) and renders only allowlisted Card 2.0 elements:

- `metric_row` — 2–4 `{ label, value, delta?, tone? }` KPI items rendered as
  one `column_set` flow row (or Markdown strip when a value is too long);
- `checklist` — `{ items: [{ id, label, state }] }` with
  `state ∈ pass|fail|warn|pending` rendered as a Markdown list with
  ✅/❌/⚠️/⬜ prefixes (and per-state `hr` separation when > 4 items);
- `diff_summary` — `{ files, added, deleted, key_files[], details? }`
  rendered as a compact summary line + `key_files` list, with `details`
  auto-folded into a collapsed `collapsible_panel` when the rendered length
  exceeds the profile's block budget;
- `review_bug_matrix` (UX-006) — `{ categories: [{ category, p0, p1, p2 }] }`
  rendered as a table with an AUTO-SUMMED total column and total row
  (`合计`), plus optional `review_links: [{ label, url }]` rendered as
  clickable safe-protocol links.

The three count-pinning tests are updated intentionally and ONLY for the
count (`test/blocks.test.mjs:73` 7 → 11 with the 4 new names in schema
order; `test/cli-template.test.mjs:86` `oneOf.length` 7 → 11; the
`references/blocks-schema.json` drift lock regenerates from `BLOCKS_SCHEMA`
— the drift test itself needs no edit because it deep-equals runtime
output).

**Rejected.** (a) Rendering the four new types as plain `markdown` blocks
only: `review_bug_matrix` then cannot produce a real native table with
auto-summed totals, and `metric_row` loses the KPI-strip layout UX-006 asks
for. (b) Editing the existing 7 types' fields: breaks the frozen IR
contract and the shipped suites. (c) Adding the types only to
`pr-review` and not to `BLOCK_TYPES`: external templates could not use
them, and `validateBlocks` would reject the very blocks the template emits.

**External-template write scope (BLOCK-1 lock).** Real v0.8.0
`src/templates/external-template.mjs:59` hardcodes its own 5-type
`BLOCK_TYPES` allowlist (`summary`, `callout`, `collapsible`, `divider`,
`image`) and its `BLOCK_ALLOWED_KEYS` map; blocks outside it fail closed
`UNKNOWN_BLOCK_TYPE` at `:1120`. "Four new types are first-class for
external templates" therefore REQUIRES editing that module: its
`BLOCK_TYPES`/`BLOCK_ALLOWED_KEYS` grow additively with the four new types
(external-template blocks gain `when_field` gating like the existing 5, and
`metric_row`/`checklist`/`diff_summary`/`review_bug_matrix` accept the same
fields the built-in IR accepts, minus `actions` which stays FORBIDDEN —
external templates never emit decision controls, the compiler generates
them). The full design (allowlisted fields per new type, `when_field`
semantics, nested validation, and the module's compile-path wiring) is
`02-design.md` §2.7 (Round 2 P1-1 lock — the ADR is the decision, §2.7 is
the behavior contract); the task is S1-T4b in `03-tasks.md`; the REQ/AC
live in REQ-CU-015 / AC-29 of `04-contract.md`. The module is added to the
Slice 1 write scope in `04-contract.md` §5, alongside
`test/external-template-format.test.mjs` (appended acceptance cases for the
four new external block types; the existing
`UNKNOWN_BLOCK_TYPE`/`FORBIDDEN_BLOCK_TYPE` assertions stay green).

**Consequence.** The IR stays fail-closed and allowlisted; the four new
types are first-class for built-in AND external templates; the three
test edits are the only intentional expectation-list changes in Slice 1.

## ADR-CU-006 — Safe-protocol lark_md table cell links live in table-card.mjs, rejecting javascript:/data: at cell level

**Decision.** `table-card.mjs` cell rendering gains explicit support for
safe-protocol Markdown links inside `markdown`-typed cells: a cell value of
the form `[label](url)` renders as native `lark_md` text in the table cell
(authentic Card 2.0 table `markdown` cell text) ONLY when `url` is
`http:`/`https:` after `new URL()` validation, trimmed, ≤ 2000 chars, no
control chars, no whitespace/backtick/bracket characters (the existing
`UNSAFE_MARKDOWN_URL_RE` discipline from `src/templates/pr-review.mjs`).
`javascript:`, `data:`, `vbscript:`, and any other scheme are REJECTED —
the cell is rendered as escaped plain text (label only, URL dropped) and a
structured cell-level warning is emitted by the normalizer path; the table
never renders an unsafe scheme. Link support is gated on the profile:
`markdown_cell_links_supported === false` renders plain text.

**Rejected.** (a) Allowing any scheme the SDK accepts: `javascript:` in a
card is an injection surface, and Feishu's lark_md link grammar is
http(s)-only in practice. (b) Silently dropping the whole cell: loses the
label text the reviewer wrote. (c) Putting link support in `blocks.mjs`
only: `review_bug_matrix` renders through `table-card.mjs`
(`buildNativeTableElement`), so the renderer is the single place both
table paths (block IR and pr-review matrix) get safe links. (d) Regex-only
URL validation: `new URL()` is the existing, tested discipline
(`isHttpUrl` in pr-review); a second regex would drift from it.

**Detection order (BLOCK-7 lock).** Both the normalizer's
`EXTERNAL_IMAGE_UNSUPPORTED` rule and the cell-link rule PARSE FIRST and
decide scheme SECOND: the normalizer matches the `<img …>` TAG (any
attributes, any scheme — the tag is dropped regardless), and the cell rule
matches the full `[label](url)` span (any scheme inside the parentheses)
and only then runs `new URL()` + the http(s) allowlist. A design that
regex-filters for `https?://` first would never see a `javascript:` URL to
reject — the dangerous input would pass through verbatim.

**Warning channel (BLOCK-7 lock).** `renderTableElements` gains an
optional LAST parameter `{ profile, warnings }` (absent = today's
one-argument behavior, byte-identical): when a cell link is rejected, the
renderer pushes `{ code: 'UNSAFE_CELL_LINK_REJECTED', message, suggestion,
cell_path }` onto the caller's `warnings` array in place. The blocks IR
path (`renderBlocksToElements`) passes its caller's sink through;
`review_bug_matrix` compile diagnostics collect the same entries into the
template's structured `errors` report. The channel exists, is typed, and
is testable — no silent rejection.

**Consequence.** UX-006 review-round links are clickable AND safe; the
renderer is the single enforcement point for both table paths; profile
gating keeps a future non-link IM honest; every rejection is observable.

## ADR-CU-007 — The composer is a pure deterministic rule-based core with layoutHint; zero LLM calls in core

**Decision.** `src/ui-composer.mjs` exports
`composeDecisionSurface(input, { profile, layoutHint = 'detailed', adapter = null, timeoutMs = 250 })`.
The core is pure: given `(input, profile, layoutHint)` the output blocks[]
is a deterministic function — rule tables choose block ORDER and DENSITY
per layoutHint (`compact`: summary + KPI + actions, appendices folded;
`executive`: summary + callout + KPI + actions, risks collapsed; `detailed`:
today's full layout with all evidence slots expanded), zero `Math.random`,
zero network, zero LLM calls, no wall-clock reads; a typical surface
composes in well under 5 ms (measured, asserted in tests). `input` is the
template-prepared evidence shape (the `prepared` object pr-review already
produces); the composer never re-validates template evidence — it composes
blocks from what the template validated.

**Rejected.** (a) An LLM-assisted composer in core: nondeterministic, latency-
and cost-bearing, and un-reviewable against a byte budget — the core must
be reproducible in CI. (b) Letting the composer validate template input:
double validation diverges from the template's self-healing
`MISSING_REQUIRED_EVIDENCE` contract. (c) layoutHint as free-form strings:
the three values are a closed enum, invalid values fail closed with
`INVALID_LAYOUT_HINT`.

**Consequence.** The composer is testable to the millisecond, diffable, and
composable with the budget guard (compose → render → guard, in that order).

## ADR-CU-008 — ComposerAdapter is a narrow extension interface with timeout guard, allowlist validation, and lossless fallback

**Decision.** `ComposerAdapter` is a duck-typed object:
`{ name: string, compose(input, profile) → blocks[] | Promise<blocks[]> }`.
`composeDecisionSurface` invokes the adapter ONLY when one is supplied:

1. **timeout guard** — an async adapter is raced against `timeoutMs`
   (default 250 ms); on timeout the core falls back. The semantics are
   locked (Round 2 P2-7): `timeoutMs === null` disables the guard for that
   single invocation (the adapter's own latency is the caller's contract);
   any other non-positive or non-finite value (`0`, negative, `NaN`,
   absent-with-no-explicit-null) is treated as the default 250 ms — a
   wedged adapter can never be raced with a zero/negative budget; sync
   adapters always run inline and are never timed. The guard is hard-capped
   at **10 000 ms**: any `timeoutMs` above the cap is clamped down to the
   cap, so an explicit huge value cannot hold a send open indefinitely
   (the cap is asserted in tests).
2. **allowlist validation** — the adapter's returned `blocks[]` MUST pass
   `validateBlocks` (the same fail-closed IR validator) AND the block-type
   allowlist derived from the profile (`allowed_block_types` in the
   profile; the `feishu_card_v2` profile allows all 11 types); any invalid
   block fails the adapter output;
3. **lossless fallback** — on timeout, thrown error, or invalid/empty
   output, the composer uses the deterministic core output VERBATIM
   (byte-identical blocks[]) and appends exactly one non-blocking warning
   `{ code: 'COMPOSER_ADAPTER_FALLBACK', reason:
   'timeout'|'error'|'invalid_output', adapter: name }` to the composer
   result's `warnings[]`. The fallback NEVER mutates or partially merges
   adapter output.
4. **absent adapter is the NORMAL path and emits ZERO warnings (BLOCK-5
   lock)** — when no adapter is supplied (the default for every existing
   caller), the composer runs the deterministic core and returns
   `{ blocks, warnings: [], source: 'core' }`: no `COMPOSER_ADAPTER_FALLBACK`,
   no `adapter` field. The warning exists ONLY for an EXPLICIT adapter that
   fails; emitting it on the default path would put a fallback warning on
   every ordinary card send and break existing `warnings`-exact assertions.

**Rejected.** (a) Throwing on adapter failure: an optional extension seam
must not break the decision send — the feature is additive, the core is the
guarantee. (b) Merging adapter blocks with core blocks: partial merge could
duplicate the actions block or drop the budget guard's assumptions. (c)
Trusting adapter output without `validateBlocks`: an adapter bug would emit
unallowlisted elements into a card. (d) No timeout: one wedged adapter
hangs every send; the guard is mandatory for async, and sync adapters run
inline (their latency is the caller's contract).

**Consequence.** Third parties can extend layout per IM/tenant behind a
two-method interface, the shipped path is byte-identical when no adapter is
configured, and every fallback is observable in `warnings[]`.

## ADR-CU-009 — The composer runs compose → render → guard, and the pr-review template adopts it additively

**Decision.** Slice 2 wires the composer into `src/templates/pr-review.mjs`
as the block-composition step: `compilePrReviewInput` validates evidence
exactly as today, then calls `composeDecisionSurface(prepared, {
profile: FEISHU_CARD_V2_PROFILE, layoutHint })` to produce blocks[], then
renders + guards. **`layoutHint` arrives via the compile CONTEXT, never as a
template input field (BLOCK-4 lock)**: `layout_hint` is NOT added to
`TOP_LEVEL_FIELDS` and NOT added to `PR_REVIEW_JSON_SCHEMA` — template input
JSON keeps validating identically (`validateInternal` rejects unknown
top-level keys today, so an input-field `layout_hint` would force a third
schema property and break the "+2 properties / existing inputs validate
identically" lock). Instead the CLI (`--layout-hint`) and MCP (`layout_hint`
argument) pass `layout_hint` through the compile context
(`compilePrReviewInput(input, { layoutHint })` — the existing second
`context` argument, which already carries `secrets`); the default is
`detailed`. Backward compatibility: with no layout hint and no adapter the
output blocks[] for existing inputs are the SAME ORDER and CONTENT as
today's `buildBlocks` (the `detailed` rule table reproduces the current
sequence exactly: summary → CI callout → review callout → checks table →
risks callout(s) → evidence collapsible(s) → images → tables → actions); the
two existing block-sequence assertions in
`test/templates-pr-review.test.mjs` (`['summary','callout','actions']` and
the 9-type sequence) keep passing unchanged. New additive optional INPUT
fields: `review_bug_matrix` (`{ categories: [{ category, p0, p1, p2 }] }`)
and `review_links` (`[{ label, url }]`), rendered via the new blocks when
present, ignored-when-absent otherwise; the schema (`PR_REVIEW_JSON_SCHEMA`)
gains exactly these two optional properties and nothing else.

**Rejected.** (a) Replacing `buildBlocks` outright before the rule table
reproduces today's output: the shipped suites would churn and reviewers could
not distinguish additive change from rewrite. (b) Letting the composer
choose `review_bug_matrix` presence from `checks` data: the matrix is
UX-006 evidence the caller supplies; auto-deriving bug counts from check
names would fabricate data. (c) Bumping `PR_REVIEW_SCHEMA_VERSION` for two
optional additive fields: minor-schema bumps break every pinned reference;
additive optional properties are backward compatible by construction. (d)
Putting `layout_hint` in the template input JSON (the pre-review draft's
choice): it would require a third schema property, contradict the +2 lock,
and leak a render-time concern into the evidence contract — the compile
context is the correct channel because it is where `secrets` already flows.

**Consequence.** pr-review becomes the reference consumer of the composer;
existing cards are byte-identical; UX-006 lands through the template's own
contract; the schema diff is two optional properties; the layout hint is a
host concern, not evidence.

## ADR-CU-010 — CLI and MCP expose the composer and profile additively, without breaking existing tools

**Decision.** CLI (`src/decision-send.mjs`): new optional flags
`--layout-hint <compact|executive|detailed>` (validated fail-closed,
exit 2 before any Feishu call), `--capability-profile <name>` (defaults to
`feishu_card_v2`; unknown names fail closed), and `--composer-timeout <ms>`
on the template path; usage text documents all three. MCP
(`src/mcp-server.mjs`): `send_decision_card`'s schema gains exactly two
additive optional top-level properties — `layout_hint` (enum of the three
values) and `composer_adapter_name` (string, max 64, naming a
programmatically registered adapter) — while the other 9 tool schemas stay
unchanged and the tool count stays 10; `get_ui_blocks_schema` output grows
with the four new block defs (it serializes `BLOCKS_SCHEMA`, so it follows
automatically). No existing MCP tool changes name, input shape, or behavior;
`dry_run` previews compose and guard without credentials.

**Adapter exposure boundary (P2 lock).** The `ComposerAdapter` is a
PROGRAMMATIC JS/ESM extension point: a host process registers adapters once
at startup (`registerComposerAdapter({ name, compose })` in
`src/ui-composer.mjs`, a small name→adapter map; duplicate names fail closed)
and passes them into `composeDecisionSurface(input, { adapter })` by
reference. MCP over JSON-RPC CANNOT pass JS functions — JSON Schema cannot
describe `compose`, and serializing one would be meaningless — so the MCP
tool takes `composer_adapter_name: string` ONLY, and the server resolves the
name against its registered adapter map: unknown name → fail-closed
`UNKNOWN_COMPOSER_ADAPTER` structured error; no registry entry → the normal
core path (zero warnings). **The shipped v0.9.0 CLI has NO adapter surface at
all** (Round 2 P1-2 lock, Round 3 P2-1 cleanup): no `--composer-adapter` flag,
no adapter-naming argument, and therefore no named-adapter resolution or
exit-2 branch anywhere in the CLI — arbitrary module loading from a
command-line string is rejected outright (a flag would let any operator name
any module path). The CLI's complete public flag set is exactly
`--layout-hint`, `--capability-profile`, and `--composer-timeout`. The
adapter seam is reachable from the CLI only by a host that embeds
`agent-lark-ui` as a library, registers adapters programmatically at startup
(`registerComposerAdapter`), and passes them by reference into
`composeDecisionSurface` — that host never goes through the CLI flag parser.
Wire schemas therefore describe the NAME for MCP only; the function never
crosses a process boundary.

**Rejected.** (a) A new MCP tool `compose_decision_surface`: the surface is
reachable through `send_decision_card` (which already owns template compile
+ send + dry-run); a separate tool duplicates the pipeline and grows the
tool list for one flag-shaped capability. (b) Changing the 10-tool list:
v0.8.0 just grew it 9 → 10; growing it again for an additive parameter
would churn `test/mcp-server.test.mjs` twice in one release. (c) Passing
adapter CODE through MCP arguments: adapters are host-side JS objects; MCP
carries the REQUEST for a named adapter, the host binds it — the wire
schema describes the seam, it does not serialize implementations.

**Consequence.** Both entrypoints expose the new runtime additively; the
only MCP schema diff is two optional properties on one tool; CLI usage
text is the operator surface.

## ADR-CU-011 — The final sync touches SKILL.md within its drift-lock bounds, regenerates drift-locked references, and updates the enumerated tests

**Decision.** Slice 2's sync updates `skills/agent-lark-ui/SKILL.md`
(route rows for the four new blocks + composer flags, staying within the
locked 35–50 line bound and the existing drift-lock token set so
`test/skill-drift.test.mjs` stays green), regenerates
`skills/agent-lark-ui/references/blocks-schema.json` (runtime-generated
from `BLOCKS_SCHEMA`, drift-locked deep-equal) and
`references/pr-review.json` (two new optional schema properties), updates
README/docs usage for `--layout-hint` / `--capability-profile` /
`review_bug_matrix` / `review_links`, and updates exactly the enumerated
test files: `test/blocks.test.mjs` (7 → 11 types), `test/cli-template.test.mjs`
(oneOf 7 → 11), `test/templates-pr-review.test.mjs` (appended UX-006 cases;
the two existing sequence assertions unchanged),
`test/mcp-server.test.mjs` (appended additive cases only), plus the new test
files named in `04-contract.md` §5. No other test file changes.

**SKILL.md line headroom (P2 lock).** The shipped file is 47 lines against
the 35–50 bound — only 3 lines of headroom — so the four new route rows are
MERGED into existing rows rather than appended: the four block names are
added to the existing "Any other or custom card" row's schema pointer and a
single compact "UX-006 review matrix / KPI / checklist / diff blocks"
row replaces what would otherwise be four rows; the composer flags ride
inside the existing "CLI" paragraph as one clause. Net line delta ≤ +2,
ending at ≤ 49 lines; `test/skill-drift.test.mjs` stays green with zero
edits to the drift test itself.

**`test/table-card.test.mjs` rule (BLOCK-2 lock).** That file is ZERO-edit
(AC-13): every safe-link and rejection case lives in the NEW
`test/table-card-links.test.mjs`; the shipped three-tier renderer cases in
`test/table-card.test.mjs` must pass without touching a single line. The
pre-review draft's "appended cases in `test/table-card.test.mjs`" phrasing
is withdrawn everywhere in the capsule.

**Rejected.** (a) Hand-editing the reference JSONs: they are runtime-generated
and drift-locked by deep-equal; hand edits would fail the drift test and
drift from `BLOCKS_SCHEMA`/the template schema on the next regeneration. (b)
Editing `SKILL.md` beyond the line bound: the bound is a product constraint
(progressive disclosure), not a suggestion. (c) Touching unrelated suites to
"keep them green": every existing test must pass WITHOUT edit except the
three enumerated count pins — that is the backward-compatibility proof.

**Consequence.** The sync surface is closed and enumerated; the drift locks
prove docs match runtime; the three count pins are the only intentional
expectation edits.

## ADR-CU-012 — Phase 0 is a pure six-file spec anchor; slices preserve compatibility, packaging, and registry discipline

**Decision.** Phase 0 adds exactly the six capsule files under
`specs/features/compositional-ui-runtime/` and touches none of `src/`,
`bin/`, `test/`, `package.json`, `package-lock.json`, `README.md`,
`CHANGELOG.md`, `skills/`, or `~/.loopx/registry.global.json`.
Implementation slices keep `npm pack --dry-run --json` at 0 `specs/`
entries, leak scan at 0 findings, both timezone test runs green (993/993 at
base), and the registry SHA-256 unchanged. Retention/budget hygiene:
degraded/folded content is never persisted (the guard is render-time only),
warnings are bounded arrays, and adapter timeouts are hard-capped so a
misbehaving extension cannot hold a send open.

**Default guard activation (P2 lock).** The budget guard is ON by default
on every v0.9.0 render path that renders a CARD: `compilePrReviewInput`
runs `degradeCardBudget(card, profile)` after rendering (the profile is
always available — the built-in one), and the CLI/MCP template paths
inherit that default; `--capability-profile <name>` selects the profile,
it does not opt in/out of the guard. The `src/reply.mjs` send path does
NOT run the budget guard (it renders Markdown segments, not a measured
Card 2.0 body — the normalizer's folding is its degradation surface; the
guard is a card-level post-render pass, per ADR-CU-003). A caller that
needs the RAW over-budget card (debugging) passes `applyBudgetGuard: false`
in the compile context. The default is tested: a >28672-byte pr-review
input is asserted to come back fitting (or carrying `CARD_BUDGET_UNFIT`)
on the DEFAULT path, not only under an explicit opt-in — otherwise the
guard would exist only in unit tests and never fire in production.

**Rejected.** Touching production code during Phase 0 (specs must be
reviewable before implementation exists), mutating the registry from any
slice (Gate 1 human approval gates registration), and unbounded warning
arrays (a pathological Markdown input could emit one warning per line and
bloat the payload — warnings are deduped by code with a bounded count).

**Consequence.** The contract verifier, character hygiene, and hash evidence
in `05-evidence.md` are the Phase 0 acceptance surface.
