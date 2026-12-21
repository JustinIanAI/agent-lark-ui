# 03 — Implementation Tasks (W35-T1 … W35-T10)

> **Status: planned (not executed in Phase 0).** This PR ships documentation
> only. Tasks below are executed only after fresh Gate 1 approval of this
> revised `04-contract.md` (the prior Gate 1 card is invalidated by the
> owner-approved Item 6 addition), in the order given, inside the closed
> Allowed Write Scope of `04-contract.md` §7. Each task must keep all existing
> gates green.

## Task summary and traceability

| Task | Requirement IDs | Primary files | Tests (new or extended) | Depends on |
| --- | --- | --- | --- | --- |
| W35-T1 `review_rounds` schema, aggregation, block, native table | `REQ-W35-001`–`004`, `REQ-W35-018` | `src/templates/pr-review.mjs`, `src/blocks.mjs`, `src/ui-composer.mjs`, `src/im-capability.mjs`, `src/index.mjs` | new `test/pr-review-rounds.test.mjs`; extend `test/blocks-new-types.test.mjs`, `test/blocks.test.mjs`, `test/cli-template.test.mjs`, `test/templates-pr-review.test.mjs`, `test/ui-composer.test.mjs` | — |
| W35-T2 structured details + `LOW_SIGNAL_SUMMARY` | `REQ-W35-005`–`008` | `src/templates/pr-review.mjs`, `src/ui-composer.mjs`, `src/templates/sanitize.mjs` (if needed), `src/decision-send.mjs`, `src/mcp-server.mjs` | new `test/pr-review-summary-signal.test.mjs`; extend `test/templates-pr-review.test.mjs`, `test/ui-composer.test.mjs`, `test/decision-send.test.mjs`, `test/mcp-server.test.mjs` | — |
| W35-T3 semantic header `intent` | `REQ-W35-009`–`011` | `src/im-capability.mjs`, `src/reply.mjs`, `src/hitl-card.mjs`, `src/decision-send.mjs`, `src/channels/feishu.mjs`, `src/mcp-server.mjs`, `src/index.mjs` | new `test/header-intent.test.mjs`; extend `test/im-capability.test.mjs`, `test/reply.test.mjs`, `test/reply-card2.test.mjs`, `test/hitl-card.test.mjs`, `test/mcp-server.test.mjs`, `test/mcp-feed-dedup.test.mjs`, `test/cli-config-precedence.test.mjs` | — |
| W35-T4 `recommended` + `allow_input` parity | `REQ-W35-012`, `REQ-W35-013` | `src/hitl-protocol.mjs`, `src/hitl-card.mjs`, `src/templates/external-template.mjs`, eight built-in template modules, `src/templates/sanitize.mjs` (if needed), `src/index.mjs` | new `test/decision-option-recommended.test.mjs`; extend `test/hitl-protocol.test.mjs`, `test/hitl-card.test.mjs`, template tests, `test/external-template-compile.test.mjs` | — |
| W35-T5 mobile button copy attenuation | `REQ-W35-014` | `src/hitl-card.mjs` | new `test/decision-button-attenuation.test.mjs`; extend `test/hitl-card.test.mjs` | W35-T4 |
| W35-T6 canonical Store resolution | `REQ-W35-015` | `src/config.mjs`, `src/decision-send.mjs`, `src/mcp-server.mjs`, `src/bridge.mjs`, `src/channels/feishu.mjs`, `src/index.mjs` | new `test/store-resolution-readback.test.mjs` (resolution half); extend `test/config.test.mjs`, `test/cli-config-precedence.test.mjs`, `test/bridge-local-hitl.test.mjs`, `test/mcp-server.test.mjs` | — |
| W35-T7 readback verification + orphan failure semantics | `REQ-W35-016`, `REQ-W35-017` | `src/decision-send.mjs`, `src/channels/feishu.mjs`, `src/mcp-server.mjs` | new `test/store-resolution-readback.test.mjs` (readback half); extend `test/decision-send.test.mjs`, `test/mcp-server.test.mjs`, `test/channels.test.mjs`, `test/local-hitl-loop.test.mjs` | W35-T6 |
| W35-T10 UX-008 table column-width damping + floor/cap | `REQ-W35-019`, `REQ-W35-020` | `src/table-card.mjs` | extend `test/table-card.test.mjs` (update existing exact auto percentage; add UX-008 regressions) | — (coordinate with W35-T1 5-column matrix assertions and W35-T8 docs) |
| W35-T8 docs, skill, derived snapshots | `REQ-W35-018` | `docs/protocol.md`, `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`, `skills/agent-lark-ui/SKILL.md`, nine `skills/agent-lark-ui/references/*.json` | `test/skill-drift.test.mjs`; `npm run check:docs-onboarding` | W35-T1–T7, W35-T10 |
| W35-T9 full regression gates and evidence | `REQ-W35-018` | — (verification only) | all tests, both timezones, `check:leaks`, `check:docs-onboarding`, `npm pack --dry-run` | W35-T1–T8, W35-T10 |

## W35-T1 — `review_rounds[]` schema, aggregation, native matrix

**Requirements:** `REQ-W35-001` (strict validation), `REQ-W35-002`
(deterministic aggregation), `REQ-W35-003` (native five-column matrix, prose
sum equality, links), `REQ-W35-004` (legacy compatibility).

**Steps:**
1. Add `review_rounds` to `TOP_LEVEL_FIELDS` and schema in
   `src/templates/pr-review.mjs`; implement strict validation and structured
   error codes from `02-design.md` §2.1; enforce the prefix invariant and
   mutual exclusion with `review_bug_matrix`.
2. Implement and export `aggregateReviewRounds` and
   `renderReviewRoundMatrix` in `src/blocks.mjs`; add `review_round_matrix`
   to block allowlist, `BLOCKS_SCHEMA`, and
   `FEISHU_CARD_V2_PROFILE.allowed_block_types` in `src/im-capability.mjs`.
3. Render summary markdown + native table + `**评审链接**` markdown without
   backticks; `page_size = rows.length`, `row_height: 'low'`, `mode` omitted;
   always delegate layout to `renderTableElements`/`resolveTableLayoutMode`
   (default profile → `native_table`/`tag:'table'`; undersized custom profile
   → resolved `kv_cards` elements + `REVIEW_MATRIX_CELL_WIDTH_EXCEEDED`
   warning, never a forced `table`); update exact block-count assertions in
   `test/blocks.test.mjs`, `test/blocks-new-types.test.mjs`, and
   `test/cli-template.test.mjs` from 11 to 12 blocks.
4. Add `reviewRoundMatrixBlock` and slotting in `src/ui-composer.mjs`;
   compile must never emit both matrix blocks.
5. Export public helpers/constants via `src/index.mjs`.

**Tests/evidence:** `test/pr-review-rounds.test.mjs` covers valid 1–4 rounds
(unsorted input sorts), every validation error code, prefix invariant at
round 1 and cumulative rounds, conflict with `review_bug_matrix`,
`review_links` co-existence, rendered table columns/labels/total column,
default-profile `tag === 'table'` and
`resolveTableLayoutMode === 'native_table'`, undersized custom-profile
deterministic `kv_cards` + `REVIEW_MATRIX_CELL_WIDTH_EXCEEDED` warning,
admitting custom profile `native_table`, `page_size === rowCount`, prose
numbers equal row sums, markdown link format without backticks, unsafe URL
defense, and byte-identical legacy structure/schema/warnings output when
`review_rounds` is absent (rendered auto native-table widths follow UX-008 /
`REQ-W35-019`). For the five-column matrix, assert UX-008 auto-width bounds
and strict sum (`col0 12..52`, numeric columns `>=12`, sum `100`) rather than
legacy exact percentages.
`test/blocks.test.mjs`, `test/blocks-new-types.test.mjs`, and
`test/cli-template.test.mjs` block-list assertions update to 12 safe blocks
including `review_round_matrix`.

## W35-T2 — Structured collapsible details and `LOW_SIGNAL_SUMMARY`

**Requirements:** `REQ-W35-005`–`008`.

**Steps:**
1. Add `plan_summary`, `change_highlights` validation and normalization in
   `src/templates/pr-review.mjs`.
2. Extend `evidenceCollapsibleBlocks` in `src/ui-composer.mjs` with ordered
   `### 实施计划` / `### 模块变更亮点` sections ahead of legacy sections;
   preserve title, chunking, caps, and layout hints.
3. Implement `detectLowSignalSummary` pure helper per `02-design.md` §3.3;
   attach warnings in canonical field order through `guardWarnings` and
   `sanitizeL4Warnings` (existing whitelist keys only).
4. Fix CLI live result to merge `compiled.warnings` in
   `src/decision-send.mjs`; print sanitized `[warn] LOW_SIGNAL_SUMMARY: ...`
   lines on stderr in non-JSON human mode without changing exit code or
   blocking send.
5. Confirm MCP dry-run and live responses carry compiled warnings; keep
   `FEED_*` envelopes unchanged.

**Tests/evidence:** `test/pr-review-summary-signal.test.mjs` covers schema
errors (types, blanks, limits, `files` path rules, multi-line `module`/`summary`
rendered collapsed), render ordering, chunking boundary, no-collapsible when
all absent, all four detector reasons including `12 lines changed`,
`12 insertions, 3 deletions`, and full `git diff --stat` variants, boundary
samples (URL + prose safe, diff stats + prose safe, `change_highlights` with
`files` not scored, 4 vs 5 visible code points, placeholder set, fenced code,
CJK short prose), canonical warning order, minimal input zero warnings, CLI
dry-run/live JSON + stderr, MCP dry-run/live.

## W35-T3 — Semantic header `intent`

**Requirements:** `REQ-W35-009`–`011`.

**Steps:**
1. Add `intent_header_templates` to `ImCapabilityProfile` and defaults;
   export `INTENT_KINDS` and `headerTemplateForIntent` from
   `src/im-capability.mjs` and `src/index.mjs`.
2. Add `--intent` to `agent-lark-reply`, precedence vs `--template`,
   `INTENT_OVERRIDES_HEADER_TEMPLATE`, `--format text`/`--no-header` rejection,
   UX-004 isolation, multi-chunk color, and programmatic options in
   `src/reply.mjs`; keep `buildCardContent` returning a JSON string, add
   exported `buildCardContentWithMeta` returning `{content, warnings}`, and
   wire conflict warnings through `buildReplyPayloads().warnings` and
   `deliverReply().warnings`.
3. Add `intent` to `renderDecisionCard` (throws `RangeError`
   `INVALID_INTENT`), `sendDecisionRequest` (returns
   `{ok:false,error:{code:'INVALID_INTENT'}}` in step 1 before feed-dedup/
   Store preflight/render/send; includes `allowed_approvers` re-render),
   Feishu channel forwarding, and `agent-lark-send --intent` (parse-time
   exit 2; dry-run/live; rejected on non-send modes).
4. Add `intent` enum property to `SEND_DECISION_CARD_SCHEMA` and handler in
   `src/mcp-server.mjs`; invalid returns `INVALID_TOOL_ARGUMENTS` with no
   side effects; tool count stays 14; properties 10 → 11. Update exact
   property-count assertions in `test/mcp-feed-dedup.test.mjs`,
   `test/mcp-server.test.mjs`, and `test/cli-config-precedence.test.mjs`
   from 10 to 11 keys (including `intent`).

**Tests/evidence:** `test/header-intent.test.mjs` covers profile validation
(missing/extra/bad color), all four mappings, invalid intent error modes on
CLI/API/MCP (`RangeError` from helper/render, `{ok:false}` from
`sendDecisionRequest`, exit 2 CLI, `INVALID_TOOL_ARGUMENTS` MCP), agreement vs
conflict vs absent intent precedence, `buildCardContent` string return and
`buildCardContentWithMeta` warning channel, UX-004 fallback and `--strict`,
`--no-header`, `--format text`, multi-chunk coloring, decision card
render/send/re-render color, dry-run and live, MCP property count and
`test/mcp-feed-dedup.test.mjs` schema-key assertion update.

## W35-T4 — Option `recommended` and `allow_input: false` parity

**Requirements:** `REQ-W35-012`, `REQ-W35-013`.

**Steps:**
1. Add `recommended` to `OPTION_FIELDS`, normalization, and validation in
   `src/hitl-protocol.mjs`; preserve `recommended: true` only.
2. Add `recommended` boolean property to option schemas of all eight built-in
   templates and to external `OPTION_ALLOWED_KEYS` + validation.
3. Implement first-`recommended: true` primary style forcing in
   `src/hitl-card.mjs` (`optionButton`, `rowSplitButtonLabel` effective
   style); no reorder, later flags ignored.
4. Audit every `allow_input` path across CLI/API/templates/external/channel/
   MCP and add parity tests; fix any gap without changing explicit `true` or
   invalid-type behavior.

**Tests/evidence:** `test/decision-option-recommended.test.mjs` plus extended
protocol/template tests cover omitted/true/false/non-boolean `recommended`,
first-wins with multiple flags, legacy styles when absent, payload/id/label
integrity, per-surface `allow_input` matrix (omitted → no form; true → form;
non-boolean → error; MCP `INVALID_TOOL_ARGUMENTS`).

## W35-T5 — Mobile button copy attenuation

**Requirement:** `REQ-W35-014`.

**Steps:**
1. In `src/hitl-card.mjs` `rowSplitButtonLabel`/`buildRowSplitElements`:
   accept explicit `button_label` only when `measureVisualWidth(trimmed) <=
   28`; otherwise fall back to `⭐ 选 {ordinal}` (effective primary) or
   `选 {ordinal}`.
2. Keep body column full label + description in input order and keep protocol
   `button_label` validation (≤ 32 chars) unchanged.
3. Verify `optionButton` callback `value` and `behaviors[0].value` keep
   `choice_id: option.id` and stored option payload/fields untouched.

**Tests/evidence:** `test/decision-button-attenuation.test.mjs` asserts
boundary 28 not attenuated / 29 attenuated (CJK and ASCII), long option labels
(body keeps full text, button short), explicit short `button_label` used,
over-wide 29–32 char `button_label` falls back, primary star marker on
recommended/first primary, callback deep-equality, and stored request
unchanged.

## W35-T6 — Canonical Store resolution

**Requirement:** `REQ-W35-015`.

**Steps:**
1. Make `resolveHitlStorePath` the sole resolver contract (explicit >
   `AGENT_HITL_STORE` > `FEISHU_HITL_STORE` > package default), keeping the
   existing env-file order and process-env precedence in `src/config.mjs`.
2. Derive `DEFAULT_STORE_PATH` in `src/decision-send.mjs` from the canonical
   default; route CLI store resolution through the resolver; add Store path
   preflight `STORE_PATH_UNRESOLVED` after feed-dedup and before
   render/send/persist/readback when blank/unresolved (a suppressed/coalesced
   feed decision returns `ok:true` + `FEED_*` warning before preflight).
3. Route MCP `resolveStorePath` through the canonical resolver with tool arg >
   server option > configured config > resolver precedence; update
   `store_path` descriptions; bridge uses canonical `config.hitlStorePath` or
   resolver when absent.
4. Support programmatic resolution inputs in `sendDecisionRequest`.

**Tests/evidence:** resolution half of `test/store-resolution-readback.test.mjs`
and extended config/CLI/MCP/bridge tests cover every precedence level, blank
ignored, relative path resolution, explicit missing `--env-file` error, no
file/dir creation on resolution, preflight error on blank path with zero
Feishu calls, and identical resolved path across all four surfaces.

## W35-T7 — Readback verification and orphan failure semantics

**Requirements:** `REQ-W35-016`, `REQ-W35-017`.

**Steps:**
1. Add fresh-handle readback after `registerAndSupersede` in
   `sendDecisionRequest`; verify existence, `status === 'pending'`,
   `message_id`, `chat_id`, and both existing record fields
   `record.request_id` and `record.request?.request_id` equal to
   `outboundRequest.request_id`; return structured `STORE_READBACK_FAILED`
   reasons `read_error | missing_record | status_mismatch |
   message_id_mismatch | chat_id_mismatch | request_id_mismatch`.
2. On persist or readback failure: best-effort invalidated-card patch with
   reason `决策状态写入校验失败`; record `orphan_card_patched` and sanitized
   `orphan_patch_error`; keep `ok:false`, `persisted:false`,
   `delivery:'orphan'`; no superseded patch, no `decision_sent` audit.
3. Extend CLI live JSON/human failure output (JSON on both failure codes;
   exit 1; never `Sent ...`), channel forwarding, and MCP error mapping.
4. Keep feed suppress/coalesce and dry-run free of store writes/readback;
   keep superseded patch errors after verified readback non-fatal.

**Tests/evidence:** readback half of `test/store-resolution-readback.test.mjs`
plus extended decision-send/MCP/channels tests cover happy path, persist
throw, missing record, status/message_id/chat_id mismatch, read throw, orphan
patch success and failure (result still `ok:false`), CLI exit/JSON/stderr,
MCP fields and `ok:false`, audit absence, feed/dry-run no-op.

## W35-T8 — Docs, skill, derived snapshots

**Requirement:** `REQ-W35-018`.

**Steps:** update `docs/protocol.md`, `README.md`, `docs/QUICKSTART.md`,
`docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`,
`skills/agent-lark-ui/SKILL.md` (preserve required tokens and 35–50
non-empty line window), and regenerate all nine
`skills/agent-lark-ui/references/*.json` snapshots from
`getTemplate(name).getSchema()` and `BLOCKS_SCHEMA`. Update column-width
wording in those docs/skill files to UX-008: auto columns only, damped weight
`min(max(1,maxVisualWidth),48)^0.65`, column-count floor/cap selected by
total table column count `N` (`1:[100,100]`, `2:[20,80]`, `3:[16,58]`,
`4:[14,55]`, `5:[12,52]`, `N>5:[1,100]`), mixed explicit/auto effective-bound
closure (`B = max(A, 100 - min(99, explicitPercentSum))`),
water-filling/largest-remainder deterministic strict sum, and explicit widths
verbatim.

**Tests/evidence:** `test/skill-drift.test.mjs` green;
`npm run check:docs-onboarding` green.

## W35-T9 — Full regression gates and evidence

**Requirement:** `REQ-W35-018`.

**Steps:** run from the worktree: `TZ=UTC npm test`, `TZ=Asia/Shanghai npm
test`, `npm run check:docs-onboarding`, `npm run check:leaks`, `npm pack
--dry-run --json` (version unchanged, zero `specs/` entries), contract
verifier, and `git diff --name-only origin/main...HEAD` against the allowed
write scope. Record actual outputs in the implementation PR description.

## W35-T10 — UX-008 table dynamic column-width damping + floor/cap

**Requirements:** `REQ-W35-019`, `REQ-W35-020`.

**Steps:**
1. In `src/table-card.mjs`, change only `resolveColumnWidths` and its JSDoc
   (`UX-007` → `UX-008`) per `02-design.md` §7: keep explicit `width` strings
   verbatim and valid explicit `%` reservation; compute total column count
   `N`, auto count `A`, `E`, `R = min(99, E)`, `B = max(A, 100 - R)`; weight
   auto columns by `Math.pow(Math.min(Math.max(1, maxVisualWidthForColumn(...)), 48), 0.65)`
   (empty/zero/negative visual width → effective `1`, weight `1`); select
   nominal floor/cap from total `N` (`1:[100,100]`, `2:[20,80]`,
   `3:[16,58]`, `4:[14,55]`, `5:[12,52]`, `N>5:[1,100]`); set
   `floorEff = min(F_N, B/A)`, `capEff = max(C_N, B/A)`; handle tight
   `B < F_N*A` and forced over-cap `B > C_N*A` by equal fractional split
   `B/A` (over-cap is reachable only at `A = 1` under the frozen bounds;
   for `A >= 2`, `C_N*A >= 52A > max(A,100) >= B`); otherwise solve
   bounded water-filling
   `share_i = clamp(λ*weight_i, floorEff, capEff)` with `Σ share_i = B`
   (deterministic 100-iteration bisection over `λ ∈ [0,100]` plus residual to
   lowest-index interior share, or exact equivalent); convert with largest
   remainder (remainder desc, column index asc) so integer auto percentages
   sum strictly to `B`, are `1..100`, and respect nominal `[F_N, C_N]` when
   feasible.
2. Do not alter table validation, layout selection, renderers, exports,
   profile limits, or any other module; keep explicit-width forwarding
   byte-for-byte.
3. Update `test/table-card.test.mjs` existing auto expectation for the
   four-column `nativeSpec` fixture from `['37%','25%','19%','19%']` to
   `['33%','25%','21%','21%']`; keep equal 3-column `['34%','33%','33%']`,
   mixed explicit/auto, `120px + auto = ['120px','100%']`, all-explicit, and
   overflow `['60%','60%','1%']` assertions valid; explicit forwarding tests
   unchanged.
4. Add mandatory regressions in `test/table-card.test.mjs`: 3-column check
   table `25:6:100` (all columns `16%..58%`, strict sum `100%`; deterministic
   `['33%','16%','51%']`); 5-column review matrix `28:2:2:2:4` (column 0
   `<=52%`, regression band `44%..52%` around expected `44–48%`, columns
   1–4 each `>=12%`, strict sum `100%`; deterministic
   `['50%','12%','12%','12%','14%']`); mixed explicit `%` + auto; tight
   `autoBudget` for `A > 1` (`55%` + 4 auto in `N=5` → auto `45` split
   `12/11/11/11` by index tie, sum `45`; and 3-column table with 1 explicit
   `80%` + 2 auto → `B=20 < 16*2=32`, `['80%','10%','10%']`, strict auto sum
   `20%`); forced over-cap at its only reachable size `A = 1` (`4 × 1%` + 1
   auto in `N=5` → auto `96%`; do not require `A > 1` over-cap, which is
   mathematically unreachable because `C_N*A >= 52A > max(A,100) >= B` for
   `A >= 2`); 1/2/4-column tables (including `100%`, `[80,20]`, 4-column
   `14..55` sum `100`); empty/zero-width column (`weight=1`, `>=1%`, no
   `0%`/negative/`NaN`); `N>5` `[1,100]` fallback; repeated-call
   determinism.
5. Record coordinate note with T1 matrix tests and T8 docs; no other test
   file asserts exact auto percentages.

**Tests/evidence:** `test/table-card.test.mjs` updated and green in both
timezones; output invariants above verified; docs wording updated in W35-T8;
no other source/test files changed for UX-008.

## Definition of done (implementation slice)

- All W35-T1–T10 tasks implemented within the closed Allowed Write Scope
  (including `src/table-card.mjs` and `test/table-card.test.mjs` for UX-008);
  no forbidden files changed; no new dependencies, tools, or protocol version.
- All ACs `AC-01`–`AC-20` in `04-contract.md` verified by named tests or
  commands with evidence.
- Backward-compatibility assertions from `02-design.md` §8 pass: omitted
  optional fields produce baseline-identical card structure/copy/warnings/
  headers and explicit widths stay verbatim; auto native-table width
  percentages intentionally follow UX-008 (`REQ-W35-019`) rather than legacy
  linear values.
- Gates from W35-T9 pass in both timezones, contract verifier `ok:true`, and
  the six Phase 0 capsule files remain intact.
