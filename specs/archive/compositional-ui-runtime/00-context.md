# 00 — Context & Problem Framing

- **Feature**: `compositional-ui-runtime`
- **Repository**: `JustinIanAI/agent-lark-ui`
- **Base commit**: `26f44286e3faa28df3d094fa956d073c705a30a1` (`origin/main`, `v0.8.0`)
- **Spec branch**: `feat/v090-compositional-ui-runtime-spec`
- **Phase**: Phase 0 — Spec Anchor (DRAFT; Gate 1 human approval pending)
- **Date**: 2026-12-19
- **Direction**: Direction C — compositional UI runtime (`v0.9.0`): a data-driven
  `ImCapabilityProfile` + budget-aware button-preservation guard + UX-005
  non-blocking thin normalization with structured `warnings[]` + four new safe
  semantic blocks (incl. UX-006 `review_bug_matrix`) + a deterministic UI
  Composer with a pluggable `ComposerAdapter` extension interface (Slice 1 +
  Slice 2), on top of the shipped `v0.8.0` Card 2.0 renderer, safe semantic
  blocks IR, three-tier adaptive table renderer, `agent_hitl_v1` protocol, and
  the v0.8.0 outbox/audit/authorization/feed-guard stack.

> **Phase 0 boundary.** This capsule is specification only. It ships zero
> production code changes, does not bump the package version (`MCP_SERVER_VERSION`
> stays `0.8.0`), does not register or mutate LoopX goals, does not touch the
> live registry file, and does not self-approve Gate 1 or Gate 2. Exactly six
> files under `specs/features/compositional-ui-runtime/` are added.

## 1. Why this feature exists

`agent-lark-ui` `v0.8.0` already ships a hardened compositional card pipeline:

- the safe semantic blocks IR (`src/blocks.mjs`) — exactly **7** block types
  (`summary`, `table`, `callout`, `collapsible`, `image`, `divider`,
  `actions`), fail-closed validation, `MAX_BLOCKS = 64`,
  `MAX_BLOCK_DEPTH = 2`, `MAX_BLOCK_MARKDOWN = 20_000`, zero raw HTML/script;
- the three-tier adaptive table renderer (`src/table-card.mjs`) —
  `native_table` (≤ 5 columns, every cell ≤ 32 visual units, no newline),
  `kv_cards`, `wide_fallback`, with `NATIVE_TABLE_MAX_COLUMNS = 5` and
  `NATIVE_TABLE_MAX_CELL_VISUAL_WIDTH = 32` hardcoded in the module;
- the `agent_hitl_v1` protocol (`src/hitl-protocol.mjs`) with strict field
  validation, `subject_id`/`subject_revision` binding, `allowed_approvers`
  (v0.8.0), and 10 MCP tools;
- Card 2.0 rendering (`src/hitl-card.mjs`) with the three-tier adaptive button
  layout (`horizontal` / `vertical` / `row_split`), and the non-blocking
  `warnings[]` surface in `src/reply.mjs` (already carrying
  `IMPLICIT_TITLE_FALLBACK` and v0.8.0 `FEED_SUPPRESSED` / `FEED_COALESCED`);
- the `pr-review` template (`src/templates/pr-review.mjs`) with self-healing
  evidence validation and the `blocks[]` compile path;
- the v0.8.0 reliability stack: outbox compensation queue, audit log +
  `computeDecisionMetrics`, card-level authorization, and the feed
  dedup/coalescing guard.

What is missing is **UI composability, capability-awareness, and card-budget
resilience** — the parts of the pipeline that must not silently drop content,
silently break interactive controls, or silently assume one IM vendor's limits:

1. **Every card limit is hardcoded.** The byte ceiling a Feishu Card 2.0 body
   can carry, the element count ceiling, the native table column/row/visual
   width ceilings, the supported Markdown subset, and the collapsible/link/
   button/form capabilities live as scattered magic numbers (5 columns, 32
   visual units, 20 000 markdown chars, 64 blocks). A second IM target cannot
   be supported without editing the renderers, and nothing today can answer
   "does this card still fit after degradation?" — there is no
   `fitsCardBudget` postcondition anywhere in the tree (verified: zero
   `ImCapability`/`capabilityProfile`/`fitsCardBudget`/`card-budget`
   references in `src/`, `bin/`, or `test/`).
2. **Oversized content is dropped or exploded, never folded.** When a compiled
   card overflows the IM byte/element budget, today the template either
   truncates (`pr-review` truncates `verdict_summary`/detail at fixed char
   counts) or emits a card Feishu rejects. There is no progressive
   degradation ladder (fold appendices → degrade tables to single Markdown →
   strip code-fence wrappers → shrink body text) and — critically — no
   invariant that the interactive decision buttons, form controls, and exact
   unmutated callback values survive every degradation step.
3. **Markdown normalization is absent from the send path.** Raw Markdown that
   Feishu renders poorly (a literal URL wrapped in backticks, a malformed
   pipe table, an external `<img>` tag, `<br>` tags, GFM task-list checkboxes)
   reaches the card with today's best-effort behavior: a malformed table's
   surplus cells are MERGED into the last cell by `normalizeTableRow`
   (`src/reply.mjs:1021-1028`, never truncated), a >5-column table is
   auto-degraded to `wide_fallback` by `src/table-card.mjs:734` (not
   rejected), and nothing unwraps backticked URLs, drops `<img>` tags, or
   normalizes GFM checkboxes — and no step emits a structured warning for any
   of it. There is no thin, non-blocking normalizer that emits structured
   warnings while never blocking delivery (verified: zero `BACKTICKED_URL` /
   `MALFORMED_TABLE` / `GFM_NORMALIZED` / `OVERSIZED_BLOCK_FOLDED` handling in
   `src/`).
4. **Four review-shaped semantic blocks are missing.** A PR review card cannot
   render a KPI strip (`metric_row`), a pass/fail verification list
   (`checklist`), a diff summary with auto-collapsible overflow
   (`diff_summary`), or the UX-006 bug matrix (category | P0 | P1 | P2 |
   total, auto-summed total column and total row, clickable review-round
   links) — the last one additionally needs safe-protocol `lark_md` table
   cell links in `table-card.mjs` (today a `markdown` data_type cell renders
   plain text only, and `javascript:`/`data:` URLs are not explicitly rejected
   at cell level).
5. **Layout is template-authored, not runtime-composed.** Which blocks appear,
   in which order, at which density is frozen inside each template's
   `buildBlocks`. There is no deterministic composer that can re-shape a
   decision surface for `compact` / `executive` / `detailed` audiences, and no
   clean extension seam for a future IM-specific composer — every layout change
   means editing template code.

### 1.1 The five gaps (grounded in the current tree)

1. **No capability model** — `src/im-capability.mjs` does not exist; the only
   "capability" strings in `src/` are SDK feature flags inside
   `src/sdk.mjs`. All IM limits are inline constants in `blocks.mjs` /
   `table-card.mjs` / `hitl-card.mjs`.
2. **No budget guard** — `src/card-budget.mjs` does not exist; no module
   measures a rendered card against a byte/element budget or preserves
   interactive controls while folding content (verified: zero `fitsCardBudget`
   references).
3. **No thin normalizer** — `src/markdown-normalize.mjs` does not exist;
   `parseMarkdownSegments` in `src/reply.mjs` splits tables/HRs but performs no
   URL/table/GFM normalization and emits no UX-005 warnings.
4. **Blocks stop at 7** — `BLOCK_TYPES` is frozen at 7 (`src/blocks.mjs:15`),
   pinned by `test/blocks.test.mjs:73` ("exactly the 7 safe blocks"),
   `test/cli-template.test.mjs:86` (`oneOf.length === 7`), and the
   `references/blocks-schema.json` drift lock in `test/skill-drift.test.mjs`.
5. **No composer / adapter seam** — `src/ui-composer.mjs` does not exist; there
   is no `composeDecisionSurface(input, { profile, layoutHint, adapter,
   timeoutMs })` and no allowlisted block[] contract for pluggable adapters
   (verified: zero `ComposerAdapter` / `composeDecisionSurface` references).

## 2. What v0.9.0 delivers

Two independently reviewable vertical slices, each TDD, each gated by this
contract:

1. **Slice 1 — Capability Profile + Budget Guard + UX-005 Normalization + 4
   Semantic Blocks.** A declarative data-driven `ImCapabilityProfile`
   (`src/im-capability.mjs`) shipping the built-in `feishu_card_v2` profile
   only (zero empty stub adapters for other IMs); a budget-aware
   button-preservation guard (`src/card-budget.mjs`) with the hard invariant
   that under ANY byte/element overflow the ladder folds appendices →
   degrades tables → strips code-fence wrappers → shrinks body text while
   100% preserving interactive decision buttons, form controls, and exact
   unmutated callback values, with zero unpaired UTF-16 surrogates and a
   verified `fitsCardBudget` postcondition; UX-005 non-blocking thin
   normalization (`src/markdown-normalize.mjs`) emitting structured
   `warnings[]` (`BACKTICKED_URL`, `MALFORMED_TABLE`, `WIDE_TABLE_DEGRADED`,
   `EXTERNAL_IMAGE_UNSUPPORTED`, `GFM_NORMALIZED`, `OVERSIZED_BLOCK_FOLDED`)
   that never blocks delivery; and four new safe semantic blocks
   (`metric_row`, `checklist`, `diff_summary`, `review_bug_matrix` — the last
   implementing UX-006 with auto-summed totals and safe-protocol `lark_md`
   table cell links in `table-card.mjs`, rejecting `javascript:`/`data:`).
2. **Slice 2 — Deterministic UI Composer + Adapter + Integration Sync.** A
   pure deterministic rule-based composer (`src/ui-composer.mjs`)
   `composeDecisionSurface(input, { profile, layoutHint, adapter, timeoutMs })`
   with `layoutHint` ∈ `compact` | `executive` | `detailed`, zero LLM calls in
   core, deterministic output; a pluggable `ComposerAdapter` extension
   interface (sync or async `compose(input, profile)` returning allowlisted
   `blocks[]`) with a strict timeout guard, allowlist schema validation, and
   100% lossless fallback to the deterministic composer plus a non-blocking
   warning on explicit-adapter timeout/error/invalid output (an absent
   adapter runs the deterministic composer with ZERO warnings); the
   `pr-review` UX-006
   integration (additive optional `review_bug_matrix` + `review_links`
   fields, backward compatible); and the final CLI / MCP / `SKILL.md` /
   references / docs / tests sync.

## 3. Constraints carried from v0.8.0 (locked, non-negotiable)

- **Safe-blocks IR freeze stays additive.** `BLOCK_TYPES` grows from 7 to 11
  by ADDING four types; the existing 7 types, their fields, validation
  semantics, and rendering are byte-for-byte unchanged. `MAX_BLOCKS`,
  `MAX_BLOCK_DEPTH`, `MAX_BLOCK_MARKDOWN` stay as-is; the new types must fit
  inside them.
- **Determinism.** The composer core is pure and deterministic: no LLM calls,
  no `Math.random`, no wall-clock reads outside the injected clock, output
  reproducible from `(input, profile, layoutHint)` alone, target < 5 ms for a
  typical decision surface.
- **Never block delivery.** UX-005 normalization and every degradation step
  are non-blocking: a warning is emitted, the delivery proceeds, and only a
  structurally invalid card fails closed (existing `UsageError` /
  `BlocksValidationError` contracts).
- **Button preservation is an invariant, not a heuristic.** Under ANY budget
  pressure the interactive decision surface (buttons, form controls, exact
  callback values) is preserved 100%; only passive content is folded.
- **Backward compatibility.** Existing templates, the 8 frozen built-in
  template schemas, raw `agent_hitl_v1` requests, the 10 MCP tools, CLI flags,
  and the shipped test suite keep working unchanged; new surfaces are
  additive and injectable.
- **No new runtime dependency; no version bump inside the slices.**
  `specs/` stays out of the npm tarball; leak scan stays at 0 findings;
  `MCP_SERVER_VERSION` and `package.json` stay `0.8.0` until the separate
  release-prep commit.

## 4. Out of scope

- Any adapter implementation for an IM other than Feishu Card 2.0 — M2 ships
  the `feishu_card_v2` profile ONLY; other IMs are future work behind the
  same extension interface (zero empty stub adapters).
- Changes to the external declarative template loader format beyond accepting
  the four new block types in `blocks[]`.
- Store/lifecycle/receipt semantics, callback protocol, outbox/audit/
  authorization/feed-guard internals (v0.8.0 surfaces are consumers, not
  subjects, of this feature).
- Gate 1/Gate 2 self-approval, LoopX registry mutation, merge, or release in
  Phase 0.
