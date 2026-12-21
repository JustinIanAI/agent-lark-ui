# 00 — Context & Problem Framing

- **Feature**: `wave3-5-card-fidelity-and-store-readback` (Wave 3.5, Item #63)
- **Repository**: `JustinIanAI/agent-lark-ui`
- **Base commit**: `ec6efb7c19337e9bda2bcb8fb23c2fd8e43ccead` (`origin/main`, post-PR #39, `v0.9.2`)
- **Spec branch**: `JustinIanAI/wave3-5-phase0-contract`
- **Phase**: Phase 0 — Spec Anchor (DRAFT; fresh Gate 1 approval pending)
- **Date**: 2026-12-21
- **Revision**: Round 2 — Item 6 (`UX-008`) added after owner-approved scope
  expansion; the prior Gate 1 card is invalidated and a fresh Gate 1 review is
  required.
- **Direction**: Wave 3.5 — six additive, backward-compatible card fidelity,
  safety, and table-legibility improvements over the `v0.9.2` baseline:
  (1) structured `review_rounds[]` auto-aggregation into a Card 2.0 native
  five-column matrix, (2) structured collapsible plan/module details plus a
  deterministic `LOW_SIGNAL_SUMMARY` detector, (3) semantic header `intent`
  across CLI, programmatic API and MCP, (4) mobile-safe button copy attenuation
  and option-level recommendation with `allow_input: false` default parity,
  (5) unified Store resolution with post-write readback verification on live
  decision-card sends, and (6) `UX-008` table dynamic column-width non-linear
  damping with column-count-aware floor/cap and deterministic mixed
  explicit/auto closure.

> **Phase 0 boundary.** This capsule is specification only. It adds exactly six
> documents under `specs/features/wave3-5-card-fidelity-and-store-readback/`
> and changes zero source, test, script, doc, packaging, or version files.
> `package.json#version` stays `0.9.2`; dependencies stay frozen to
> `@larksuiteoapi/node-sdk` only. It does not touch running services, the host
> system service manager, any external repository checkout, or any global
> registry file, and it does not self-approve Gate 1. The owner-approved
> addition of Item 6 invalidates the previous Gate 1 card; only a fresh Gate 1
> approval of this revised capsule authorizes implementation.

## 1. Why Wave 3.5 exists

`v0.9.2` already ships the eight-template card runtime, the L4 pipeline,
`review_bug_matrix` / `review_links` evidence blocks, the three-tier adaptive
button renderer, `allow_input: false` subtraction defaults, and the durable
`HitlRequestStore` with `registerAndSupersede`. Wave 3.5 closes six concrete
fidelity, safety, and table-legibility gaps that remain visible in that
baseline:

1. **Review history is manual and lossy.** `pr-review` accepts a manual
   `review_bug_matrix.categories[]` snapshot, but has no structured
   `review_rounds[]` input that deterministically computes cumulative
   discovered counts, per-round resolved counts, and terminal remaining
   defects, and renders a native five-column table plus a prose summary whose
   numbers are proven equal to the table rows. The existing matrix renderer
   (`src/blocks.mjs` `renderReviewBugMatrix`, lines 848–910) hard-codes a
   five-row page size (`page_size: 5`) and a total row that sums categories;
   it is not a round-delta aggregator and does not enforce
   `page_size >= rowCount`.
2. **Plan and per-module change evidence is unstructured, and low-signal
   summaries pass silently.** `pr-review` currently accepts only free-form
   `diff_summary` / `evidence_markdown`, rendered inside a single collapsible
   by `evidenceCollapsibleBlocks` (`src/ui-composer.mjs:320`). A caller can
   pass only a bare URL, only raw diff stats (`+N -M`, `N files changed`), or
   trivial/empty text with no warning.
3. **Header color is a raw color string.** `agent-lark-reply` accepts only
   `--template <color>` (`src/reply.mjs:52`, `:572`), while decision cards
   derive colors from kind/urgency (`headerTemplateFor`,
   `src/hitl-card.mjs:165`) or template-specific logic
   (`prReviewHeaderTemplate`, `src/templates/pr-review.mjs:1424`). There is no
   semantic `intent` vocabulary (`success|info|warning|error`) mapped through
   `ImCapabilityProfile`, and there is no defined precedence against a raw
   `--template` color or interaction with the `UX-004` header fallback.
4. **Option-level recommendation and mobile copy safety are incomplete.**
   `OPTION_FIELDS` (`src/hitl-protocol.mjs:59`) accepts `id`, `label`, `style`,
   `payload`, `description`, and `button_label` — but not `recommended`.
   `row_split` already moves long labels/descriptions into a left markdown
   body column and shortens the right button
   (`resolveButtonLayoutMode` / `rowSplitButtonLabel`,
   `src/hitl-card.mjs:124`, `:456`), yet an explicit `button_label` up to 32
   characters is used verbatim (up to 32 visual units, above the 28-unit mobile
   ceiling) and there is no single locked contract covering the 28-unit
   threshold, full-description body placement, and callback-value integrity.
5. **Store resolution and send verification are not one contract.** The
   canonical resolver `resolveHitlStorePath` (`src/config.mjs:253`) implements
   `explicit path > AGENT_HITL_STORE > FEISHU_HITL_STORE >
   <packageRoot>/.runtime/hitl-requests.json`, but `agent-lark-send` also keeps
   an independent `DEFAULT_STORE_PATH` (`src/decision-send.mjs:66`), the MCP
   server layers its own `resolveStorePath` (`src/mcp-server.mjs:1011`), and
   `startBridge` constructs its store from `config.hitlStorePath`
   (`src/bridge.mjs:1026`). `sendDecisionRequest`
   (`src/decision-send.mjs`) persists after the remote Feishu call and only
   reports `STORE_PERSIST_FAILED` with `persisted:false` on a write throw; it
   performs no post-write readback and does not lock or reconcile an orphaned
   live card. A persist or readback failure must never be reported as success.
6. **Native-table auto column widths are still linear and uncapped.** The
   baseline `resolveColumnWidths` (`src/table-card.mjs:850-914`) splits the
   remaining budget proportionally to raw `Math.max(1, maxVisualWidth)`
   weights (no non-linear damping, no per-column floor, no per-column cap).
   Wide text columns dominate narrow status/numeric columns: a 3-column
   check table whose max visual widths are `25:6:100` renders roughly
   `19%:5%:76%` (the narrow middle column falls below a readable floor), and
   a 5-column review matrix whose widths are `28:2:2:2:4` renders roughly
   `74%:5%:5%:5%:11%` (the category column exceeds a safe cap and the four
   numeric columns are squeezed). Existing exact auto-width assertions live
   in `test/table-card.test.mjs`; no other test file asserts exact auto
   table percentages.

## 2. Grounded baseline map (read from `origin/main` at `ec6efb7`)

| Area | Current source (verified) | Relevant baseline facts |
| --- | --- | --- |
| `pr-review` input | `src/templates/pr-review.mjs:93` `TOP_LEVEL_FIELDS`, `:57` `PR_REVIEW_STATES` | Fields include `diff_summary`, `evidence_markdown`, `review_bug_matrix`, `review_links`; no `review_rounds`, `plan_summary`, `change_highlights`. |
| `pr-review` matrix validation | `src/templates/pr-review.mjs:1303` `validateReviewBugMatrix`, `:1351` `validateReviewLinks` | Delegates to `validateBlocks`; `review_links` without matrix emits `REVIEW_LINKS_WITHOUT_MATRIX` (`:1284`). |
| `pr-review` compile | `src/templates/pr-review.mjs:1432` `buildReviewCard`, `:1568` warnings, `:1728` `compilePrReviewInput`, `:1741` `compilePrReviewInputAsync` | Compiles to safe semantic blocks through `ui-composer`, renders through `renderL4Blocks`, sanitizes warnings with `sanitizeL4Warnings`. |
| `pr-review` header | `src/templates/pr-review.mjs:1424` `prReviewHeaderTemplate` | Status/urgency-derived template; no intent override. |
| Safe blocks | `src/blocks.mjs:848` `renderReviewBugMatrix` (`:881` `page_size: 5`, `:882` `row_height: 'low'`), `BLOCKS_SCHEMA` (`:1408` `review_bug_matrix`, `:1475` `page_size 1..10`), `src/im-capability.mjs:211-226` profile | `FEISHU_CARD_V2_PROFILE` defaults: `native_table_max_columns: 5`, `native_table_max_cell_visual_width: 120`, `native_table_max_cell_lines: 4`, `allowed_block_types` includes `review_bug_matrix` only for matrices. |
| Table renderer | `src/table-card.mjs:25-26` exported constants, `:59` `MAX_PAGE_SIZE=10`, `:60` `DEFAULT_ROW_HEIGHT='auto'`, `resolveNormalizedMode` (~`:919`) | `native_table` iff ≤ profile columns and every cell passes the shared `tableCellExceedsProfile` predicate (`src/im-capability.mjs:289`); otherwise `kv_cards`/`wide_fallback`. |
| Table column widths | `src/table-card.mjs:824-838` `maxVisualWidthForColumn`, `:850-914` `resolveColumnWidths`, `test/table-card.test.mjs:529-627` width assertions | Baseline: explicit `width` strings preserved; valid explicit `%` sum reserves budget capped at `99`; auto budget `Math.max(autoCount, 100 - reservedPercent)`; linear weights `Math.max(1, maxVisualWidth)`; raw shares → integer largest remainder. Four-column `nativeSpec` expects `['37%','25%','19%','19%']`; equal 3-column expects `['34%','33%','33%']`; explicit widths `120px`/`50%`/`60%` are forwarded verbatim. No floor/cap/damping and no mixed-budget under/over-cap closure. |
| Composer | `src/ui-composer.mjs:320` `evidenceCollapsibleBlocks`, `:351` `reviewBugMatrixBlock`, `composeCoreBlocks` (~`:525`) | `detailed` puts matrix before evidence collapsible; `executive` folds review/risks/evidence into one collapsible; `compact` keeps summary → metric_row → actions. |
| Warning pipeline | `src/l4-pipeline.mjs:39` `L4_WARNING_WHITELIST` (`code, message, suggestion, reason, adapter, bytes_over, elements_over, bytes, chars, kind, count, field, why, hint, stage, limit, cell_path`), `:104` `sanitizeL4Warnings` | Existing whitelist already carries `code`, `reason`, `field`, `message`, `suggestion`; no new key is required for `LOW_SIGNAL_SUMMARY`. |
| Reply header | `src/reply.mjs:52` `REPLY_HEADER_TEMPLATES`, `:454` `resolveCardHeader`, `:557` `REPLY_USAGE`, `:1478` `buildCardContent`, `:1772` `deliverReply` | `--template <color>` default `blue`; `--no-header` rejects title/template; UX-004 Strategy B fallback derives a title and emits `IMPLICIT_TITLE_FALLBACK`; `--strict` fails closed `MISSING_CARD_TITLE`. |
| Decision card header/buttons | `src/hitl-card.mjs:15` `HEADER_TEMPLATES`, `:41-43` button constants (`HORIZONTAL_BUTTON_MAX_COUNT=2`, `HORIZONTAL_BUTTON_MAX_VISUAL_WIDTH=20`, `MOBILE_BUTTON_MAX_VISUAL_WIDTH=28`), `:104` `measureVisualWidth`, `:124` `resolveButtonLayoutMode`, `:165` `headerTemplateFor`, `:406` `optionButton`, `:456` `rowSplitButtonLabel`, `:468` `buildRowSplitElements`, `:665` `renderDecisionCard` | `row_split` triggered by any non-empty description or any label visual width > 28; body left column shows full label/description; right button uses `button_label` verbatim or `⭐ 选 ①`/`选 ①`; callback `value` and `behaviors[0].value` carry `choice_id: option.id`. |
| HITL protocol | `src/hitl-protocol.mjs:59` `OPTION_FIELDS`, `normalizeOptions` (`:196`), `:664` allow_input type check, `:714` `allow_input: input.allow_input ?? false` | Omitted `allow_input` normalizes to `false`; option `recommended` is currently an `UNKNOWN_FIELD`; `payload` is preserved and surfaced as `choice_payload` on resolution (`src/hitl-callback.mjs:886`). |
| Templates / external option schemas | `src/templates/pr-review.mjs:1816` option schema (`button_label`), `src/templates/external-template.mjs:119` `OPTION_ALLOWED_KEYS` | Options schema currently lists no `recommended`; all eight built-ins and external templates flow through `validateDecisionRequest`. |
| Send CLI | `src/decision-send.mjs:72` `DECISION_SEND_USAGE`, `:162` `VALUE_FLAGS`, `:359` `parseDecisionSendArgs`, `:1906-1930` store resolution, `:1560-1780` `sendDecisionRequest` | `--template <name>` is a template name, not a header color; `--store` explicit or `resolveHitlStorePath`; live `sendDecisionRequest` sends via Feishu then `registerAndSupersede`; persist throw returns `{ok:false, persisted:false, error:{code:'STORE_PERSIST_FAILED'}}`. |
| Feishu channel | `src/channels/feishu.mjs:239` `sendDecisionCard` allowed keys, `:280` forwarding | Forwards `request, chatId, storePath, card, now, feed*`; no `intent` option yet. |
| Store | `src/config.mjs:253` `resolveHitlStorePath`, `:118` `resolveEnvFilePath`, `:650` `loadConfig.hitlStorePath`, `src/hitl-store.mjs` `HitlRequestStore` (`STORE_VERSION=2`) | Store resolution order: explicit > `AGENT_HITL_STORE` > `FEISHU_HITL_STORE` > package default; env-file order: explicit > `AGENT_ENV_FILE` > `FEISHU_ENV_FILE` > `FEISHU_BRIDGE_ENV_FILE` > `<cwd>/.env` > `<package>/.env`; process env wins over file. |
| MCP | `src/mcp-server.mjs:151` `SEND_DECISION_CARD_SCHEMA` (10 properties), `:1011` `resolveStorePath`, `:1904` send handler, `:1997-2007` failure mapping | `send_decision_card` has `template, input, request, chat_id, dry_run, store_path, allowed_approvers, layout_hint, composer_adapter_name, feed_dedup`; no `intent`; compiled warnings reach dry-run and live payloads; `persisted:false` fields already surfaced. |

## 3. What Wave 3.5 delivers (all six items)

1. **`review_rounds[]` auto-aggregation and native matrix.**
   `pr-review` gains an optional top-level `review_rounds[]`. Each record is
   strictly `{ round, verdict, p0, p1, p2, resolved, url }` where `p0/p1/p2`
   are non-negative integer discovered counts for that round, `resolved` is a
   per-severity resolved map `{ p0, p1, p2 }` of non-negative integers, and
   `url` is a validated `http(s)` URL. A deterministic aggregator computes
   cumulative discovered counts, per-round resolved counts, and terminal
   remaining counts; renders a five-column Card 2.0 native table
   (`缺陷类别 | P0 | P1 | P2 | 合计`) with per-round discovered rows,
   per-round resolved rows, and a final terminal remaining row; emits an
   auto-generated prose summary whose numbers are 100% equal to the table row
   sums; and renders per-round links as native markdown `[label](url)` without
   backticks. Cells stay within `NATIVE_TABLE_MAX_CELL_VISUAL_WIDTH` and
   `page_size >= rowCount` so the table remains `native_table` and never
   silently degrades to `kv_cards`. Absent `review_rounds` preserves the
   existing `review_bug_matrix` / `review_links` behavior byte-for-byte.
2. **Structured collapsible details + `LOW_SIGNAL_SUMMARY`.**
   `pr-review` gains optional `plan_summary` (human-readable plan points) and
   `change_highlights[]` (per-module changes), rendered inside the existing
   evidence collapsible(s) alongside legacy `diff_summary` /
   `evidence_markdown`. A deterministic detector emits non-blocking
   `LOW_SIGNAL_SUMMARY` warnings when supplied detail fields contain only bare
   URLs, only raw diff line/file counts, or trivial/empty text, with explicit
   false-positive safeguards and propagation through compile results, CLI
   dry-run/live JSON, and MCP dry-run/live responses without breaking valid
   callers.
3. **Semantic header `intent`.**
   A pure `Intent` (`success | info | warning | error`) is mapped through
   `ImCapabilityProfile.intent_header_templates` (defaults `success→green`,
   `info→blue`, `warning→orange`, `error→red`) and exposed as `--intent` on
   CLI (`agent-lark-reply`, `agent-lark-send`), programmatic API options, and
   the MCP `send_decision_card` input. Invalid intent fails closed; explicit
   intent takes precedence over raw `--template`/kind/template-derived header
   colors with deterministic conflict handling; reply interaction with
   `UX-004` title fallback, `--strict`, and `--no-header` is pinned.
4. **Button copy attenuation, recommendation, and default parity.**
   `allow_input: false` default parity is locked across CLI, programmatic API,
   templates, external templates, and MCP `send_decision_card` (only explicit
   `allow_input: true` opts into the remark form). Options accept optional
   `recommended: boolean`; the first `recommended: true` option in input order
   is deterministically highlighted with primary style (later flags do not
   override). When any option label visual width exceeds
   `MOBILE_BUTTON_MAX_VISUAL_WIDTH = 28`, the full label and description are
   sunk into the structured `row_split` body column, the button keeps a
   concise mobile label (`button_label` only if within 28 visual units, else
   `⭐ 选 ①`/`选 ①`), and `choice_id`/callback `value` and stored `payload`
   remain 100% intact.
5. **Unified Store resolution + send readback.**
   All live send surfaces resolve the default Store through the single
   canonical order `explicit > AGENT_HITL_STORE > FEISHU_HITL_STORE >
   <packageRoot>/.runtime/hitl-requests.json` with the existing env-file order.
   Inside live `sendDecisionRequest`, after Feishu returns `message_id` and
   `registerAndSupersede` writes the record, a post-write readback against the
   target Store verifies the record exists, `status === 'pending'`, and
   `message_id` matches the sent card. Persist or readback failure fails fast
   with a structured error; any best-effort orphan-card invalidation is
   reported as failure, never as success.
6. **`UX-008` table dynamic column-width damping + floor/cap.**
   `resolveColumnWidths` allocates auto columns only with a non-linear damped
   weight `Math.pow(Math.min(max(1, maxVisualWidth), 48), 0.65)` (empty or
   zero/negative visual width → effective width `1`, weight `1`), while every
   explicit `width` string stays verbatim. Column-count-aware nominal bounds
   are selected by **total table column count** `N` (not auto count):
   `1 → [100,100]`, `2 → [20,80]`, `3 → [16,58]`, `4 → [14,55]`,
   `5 → [12,52]` (custom-profile `N > 5 → [1,100]`). Effective bounds close
   over mixed explicit/auto budgets via
   `floorEff = min(F_N, B / A)` and `capEff = max(C_N, B / A)` where `A` is
   the auto count and `B = max(A, 100 - min(99, explicitPercentSum))`; tight
   (`B < F_N*A`, reachable for `A > 1`) and forced-over-cap (`B > C_N*A`,
   reachable only at `A = 1` under the frozen bounds because for `A >= 2`,
   `C_N*A >= 52A > max(A,100) >= B`) cases split `B/A` equally so the
   algorithm never deadlocks, never emits `0%`/negative widths, and preserves
   `1..100` integer percentages. Bounded water-filling shares solve
   `Σ clamp(λ*weight_i, floorEff, capEff) = B`, then deterministic
   largest-remainder integer rounding (remainder descending, lower column
   index ascending) makes final auto percentages sum strictly to `B`.
   Regression tests locked in `test/table-card.test.mjs` cover the 3-column
   `25:6:100` check table, the 5-column `28:2:2:2:4` review matrix, mixed
   explicit+auto, tight `A > 1` budgets (including 3-column explicit `80%` +
   2 auto with `B=20 < 16*2=32` → `['80%','10%','10%']`), reachable `A=1`
   over-cap (`4×1% + 1 auto` → `96%`), 1/2/4-column tables, and
   empty/zero-width columns.

## 4. Locked constraints

- **Phase 0 capsule only.** Exactly six new files under
  `specs/features/wave3-5-card-fidelity-and-store-readback/`; no edits to
  `src/`, `bin/`, `test/`, `scripts/`, `package.json`, `README.md`,
  `CHANGELOG.md`, docs, examples, skills, or any file outside this directory.
- **Backward compatibility.** All new inputs are optional and additive.
  Legacy `review_bug_matrix`, `review_links`, `diff_summary`,
  `evidence_markdown`, reply `--template`, decision headers without intent,
  option objects without `recommended`, external templates, stored requests,
  callback protocol `agent_hitl_v1`, and warning key whitelist remain intact.
  Existing valid callers that omit optional fields (including the existing
  `pr-review` minimal input) emit zero new warnings and identical card
  structure/content. The one intentional global presentation change is
  `UX-008`: auto native-table column percentages now follow the damped
  floor/cap algorithm (including tables emitted by legacy review blocks),
  while every explicit `width` remains verbatim and table layout selection,
  validation, warnings, and block structure are unchanged.
- **Fail-closed on invalid new inputs.** Invalid `review_rounds` records,
  invalid URLs, conflicting `review_rounds` + `review_bug_matrix`, invalid
  `plan_summary` / `change_highlights`, invalid `intent`, non-boolean
  `recommended`, and invalid `allow_input` fail closed with structured
  errors and no remote call for live sends.
- **No restricted vocabulary or leaked identifiers.** No sales, licensing, or
  go-to-market wording; no personal or host identifiers, absolute home paths,
  host service-manager names, or registry references in capsule files, commit
  messages, or PR body.
- **No host pollution.** No running service interaction, no host service
  manager changes, no global registry edits, and no writes outside the
  isolated worktree.
- **Evidence discipline.** All verification outputs recorded in
  `05-evidence.md` are actual command outputs from this worktree; the PR is
  opened Ready (non-draft) and never self-merged.

## 5. Out of scope

- Any implementation, test, docs, snapshot, version, or dependency change in
  this Phase 0 PR.
- Version bump, release notes, tagging, or publishing.
- New npm dependencies, new MCP tools (tool count stays 14; only additive
  `send_decision_card.intent`), new card kinds, or protocol version change.
- Remotion, new rendering libraries, non-Feishu IM adapters, or changes to
  `table-card.mjs` layout tiers/selection, validation, renderers, or profile
  limits. Item 6 changes only auto column-width allocation in
  `resolveColumnWidths` (plus its JSDoc and tests/docs).
- Changing existing `review_bug_matrix` structural semantics (total
  column/total row, `page_size: 5`, `row_height: 'low'`) for legacy callers;
  its auto column percentages do move to `UX-008` with every other native
  table, while explicit widths stay verbatim.
- Host system service management, external checkout edits, or global registry
  edits.

## 6. Dependency and implementation order

Phase 0 capsule (this PR) → fresh Gate 1 approval → single implementation slice in
the dependency order frozen in `03-tasks.md` and `04-contract.md`: (T1)
`review_rounds` schema/aggregation/block/table; (T2) structured details +
`LOW_SIGNAL_SUMMARY`; (T3) profile intent mapping + reply/decision/MCP
surfaces; (T4) `recommended` + `allow_input` parity; (T5) button attenuation;
(T6) canonical Store resolution; (T7) readback + orphan failure semantics;
(T10) `UX-008` table column-width damping/floor/cap; (T8) docs/skill/schema
snapshot sync; (T9) full regression gates. T1–T5 are independent of T6–T7
except shared docs/tests; T10 is independent of T1–T7 except the 5-column
matrix width assertions and shared docs, and must land before T8 docs and T9
gates; all must land green before the implementation PR is opened.

## 7. Six-item traceability index

| Item | Requirement IDs | ADRs | Primary source surfaces |
| --- | --- | --- | --- |
| 1. `review_rounds[]` matrix | `REQ-W35-001`–`REQ-W35-004` | `ADR-W35-002`, `ADR-W35-003` | `src/templates/pr-review.mjs`, `src/blocks.mjs`, `src/ui-composer.mjs`, `src/im-capability.mjs`, `src/index.mjs` |
| 2. Structured details + low-signal | `REQ-W35-005`–`REQ-W35-008` | `ADR-W35-004`, `ADR-W35-005` | `src/templates/pr-review.mjs`, `src/ui-composer.mjs`, `src/decision-send.mjs`, `src/mcp-server.mjs` |
| 3. Semantic header intent | `REQ-W35-009`–`REQ-W35-011` | `ADR-W35-006` | `src/im-capability.mjs`, `src/reply.mjs`, `src/hitl-card.mjs`, `src/decision-send.mjs`, `src/channels/feishu.mjs`, `src/mcp-server.mjs` |
| 4. Buttons / recommendation / defaults | `REQ-W35-012`–`REQ-W35-014` | `ADR-W35-007`, `ADR-W35-008` | `src/hitl-protocol.mjs`, `src/hitl-card.mjs`, `src/templates/*.mjs`, `src/templates/external-template.mjs` |
| 5. Store resolution + readback | `REQ-W35-015`–`REQ-W35-017` | `ADR-W35-009` | `src/config.mjs`, `src/decision-send.mjs`, `src/mcp-server.mjs`, `src/bridge.mjs`, `src/channels/feishu.mjs` |
| 6. `UX-008` table column widths | `REQ-W35-019`–`REQ-W35-020` | `ADR-W35-011` | `src/table-card.mjs`, `test/table-card.test.mjs`, docs/skill wording in `03-tasks.md` T8 |
