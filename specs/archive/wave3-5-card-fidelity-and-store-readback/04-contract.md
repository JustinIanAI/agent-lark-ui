# 04 — Contract (Wave 3.5, Item #63)

| Field | Value |
| --- | --- |
| **Contract-Status** | DRAFT — Phase 0 frozen for Gate 1 review; not approved or implemented |
| **Feature** | agent-lark-ui Wave 3.5 — Card Fidelity and Store Readback |
| **Feature Slug** | `wave3-5-card-fidelity-and-store-readback` |
| **Feature Branch** | `JustinIanAI/wave3-5-phase0-contract` |
| **LoopX Goal** | `PENDING-GATE1-REGISTRATION` |
| **Base Commit** | `ec6efb7c19337e9bda2bcb8fb23c2fd8e43ccead` (`origin/main`, `v0.9.2`) |
| **Spec Anchors** | `00-context.md`, `01-decisions.md` (`ADR-W35-001`–`011`), `02-design.md`, `03-tasks.md`, `05-evidence.md` |
| **Freeze Rule** | After fresh Gate 1 approval, any behavior change requires a new ADR and this contract's SHA-256 (recorded in `05-evidence.md`) must be re-pinned. |

## 1. Purpose

Freeze the acceptance contract for six improvements over the `v0.9.2`
baseline: (1) `pr-review` structured `review_rounds[]` aggregation into a
native five-column Card 2.0 matrix with sum-consistent prose; (2) structured
collapsible plan/module details plus a deterministic `LOW_SIGNAL_SUMMARY`
detector; (3) semantic header `intent` mapped through `ImCapabilityProfile`
across CLI, programmatic API, and MCP; (4) option-level `recommended`,
`allow_input: false` default parity, and mobile button copy attenuation with
callback integrity; (5) canonical Store resolution with post-write readback
verification and fail-closed orphan semantics on live sends; and (6)
owner-approved `UX-008` table auto column-width non-linear damping with
column-count-aware floor/cap, deterministic mixed explicit/auto closure, and
locked regression tests. Items 1–5 are additive when omitted; Item 6 is the
single intentional global presentation change (auto native-table percentages
only) and leaves explicit widths verbatim.

This Phase 0 PR is documentation-only: exactly the six files in this directory,
zero source/test/script/doc/skill/package changes, version remains `0.9.2`.
The Item 6 addition invalidates the prior Gate 1 card; fresh Gate 1 approval
of this revised contract is required.

## 2. Scope

### 2.1 In scope (implementation slice, after Gate 1)

- All 20 technical requirements in §4 and acceptance criteria `AC-01`–`AC-20`.
- Changes strictly within the Allowed Write Scope in §7.
- Conservation of all existing behavior when new optional inputs are absent,
  except the intentional UX-008 auto native-table percentage change
  (`REQ-W35-019`); explicit widths, card structure/copy, validation, layout
  selection, warnings, headers, and payloads remain unchanged.

### 2.2 Out of scope

- Any implementation in this Phase 0 PR; version bump, release notes, tag, or
  publish; dependency additions; new MCP tools (count remains 14) or protocol
  version change; new card kinds; non-Feishu adapters; changes to
  `src/table-card.mjs` layout tiers/selection, validation, renderers, exports,
  or profile limits beyond `resolveColumnWidths` auto-width allocation
  (`REQ-W35-019`); altering legacy `review_bug_matrix` structural semantics
  (its auto column percentages move to UX-008 with all native tables);
  lifecycle/status/outbox CLI mode behavior; host system service management,
  edits outside the isolated worktree, or global registry changes.

## 3. Definitions

- **Native table**: Card 2.0 `table` element selected by
  `resolveTableLayoutMode` under `FEISHU_CARD_V2_PROFILE`
  (`native_table_max_columns: 5`,
  `native_table_max_cell_visual_width: 120`,
  `native_table_max_cell_lines: 4`), never `kv_cards`.
- **Store**: `HitlRequestStore` JSON store (version 2) resolved through
  `resolveHitlStorePath`.
- **Live send**: `sendDecisionRequest` path that calls
  `client.im.message.create`; dry-run never calls it.
- **Intent**: closed enum `success | info | warning | error`.
- **Visual width**: `measureVisualWidth` (`src/hitl-card.mjs:104`; ASCII code
  point ≤ `0x7F` = 1, all other code points = 2).
- **Explicitly supplied field**: present as a non-`undefined`, non-`null`
  top-level input key.
- **Table column counts for UX-008**: `N = spec.columns.length` is the total
  table column count (explicit + auto) and is the sole selector of the
  column-count floor/cap table; `A` is the count of auto columns
  (`column.width === undefined`) in input order; `E` is the sum of valid
  explicit `%` widths (`/^(\d{1,3})%$/`, integer `1..100`); auto budget
  `B = Math.max(A, 100 - Math.min(99, E))`. `N` is consistently total column
  count (never `A`) in `01-decisions.md`, `02-design.md`, and this contract.

## 4. Technical Requirements

### REQ-W35-001 — Strict additive `review_rounds[]` schema and validation

`pr-review` accepts optional top-level `review_rounds`: dense array of 1–4
plain objects with exactly `{ round, verdict, p0, p1, p2, resolved, url }`.
`round` integer `1..999` unique; `verdict` in `PR_REVIEW_STATES`
(`approved | changes_requested | commented | pending`); `p0/p1/p2` integers
`0..1_000_000`; `resolved` the exact object `{ p0, p1, p2 }` of integers
`0..1_000_000` (scalar rejected `INVALID_TYPE`); `url` required valid
`http(s)` URL ≤ 2000 chars passing the existing safe-URL contract. Unknown
fields, wrong types, blanks, duplicates, out-of-range values, bad verdicts,
bad URLs, cumulative resolved exceeding cumulative discovered for any
ascending prefix and severity, and simultaneous non-null `review_bug_matrix`
fail closed with structured errors (`INVALID_TYPE`, `UNKNOWN_FIELD`,
`INVALID_LENGTH`, `DUPLICATE_ROUND`, `INVALID_VERDICT`, `INVALID_COUNT`,
`INVALID_URL`, `RESOLVED_EXCEEDS_DISCOVERED`,
`CONFLICTING_REVIEW_EVIDENCE`).

### REQ-W35-002 — Deterministic review-round aggregation

`aggregateReviewRounds` sorts rounds ascending by `round` regardless of input
order and computes per round the discovered row and resolved row, cumulative
discovered, cumulative resolved, and terminal remaining per severity
(`M_s = D_s(N) − R_s(N) ≥ 0`) with `total = p0 + p1 + p2` for every row. Same
input produces identical numbers and ordering on every call, in both
timezones, and across CLI/MCP/template compile.

### REQ-W35-003 — Native five-column matrix, sum-consistent prose, safe links

A new safe semantic block `review_round_matrix` (additive to the profile
allowlist and `BLOCKS_SCHEMA`) renders, for detailed `pr-review` cards:
a markdown summary
`**评审轮次汇总**：…` whose every number equals the sum of the corresponding
table cells; a native Card 2.0 table with columns
`缺陷类别 | P0 | P1 | P2 | 合计` and rows `第 {round} 轮发现`,
`第 {round} 轮已解决` for each round plus `最终剩余`; `page_size = rows.length`
(≥ rowCount, ≤ 10), `row_height: 'low'`, `mode` omitted. Layout always
delegates to existing `renderTableElements`/`resolveTableLayoutMode` (never
forcing `mode`): under the default profile every cell is within
`NATIVE_TABLE_MAX_CELL_VISUAL_WIDTH` and 4 lines so `resolveTableLayoutMode`
returns `native_table` and the block emits `tag === 'table'` (never silent
`kv_cards`). Under a custom profile whose width/line limits reject a required
cell, the resolved layout is deterministically `kv_cards`, the block emits the
resolved `kv_cards` elements (never `tag === 'table'`), and the renderer emits
a `REVIEW_MATRIX_CELL_WIDTH_EXCEEDED` warning; a custom profile that still
admits every cell yields `native_table` / `tag === 'table'`. Per-round links
render below the table as `- [R{round} · {verdict}]({url})` under
`**评审链接**` with no backticks around links/labels; optional legacy
`review_links` appended with existing safe-URL behavior.

### REQ-W35-004 — Legacy review evidence compatibility

When `review_rounds` is absent, `pr-review` compiles block structure,
validation, copy, warnings, and links identically to `v0.9.2`, including
`review_bug_matrix` (`page_size: 5`, `row_height: 'low'`, category totals),
`review_links`, and `REVIEW_LINKS_WITHOUT_MATRIX`; explicit table widths stay
verbatim, while auto native-table integer percentage widths follow
`REQ-W35-019` (UX-008) globally. Existing schema consumers and minimal inputs
receive no new errors or warnings.

### REQ-W35-005 — Structured plan and change-highlight details

`pr-review` accepts optional `plan_summary` (string ≤ 4000 chars, no control
chars, CRLF normalized; blank syntactically accepted and renders nothing) and
`change_highlights` (dense array ≤ 20 objects with required non-blank
`module` ≤ 200 chars and `summary` ≤ 1000 chars — both may contain newlines
syntactically and are rendered with whitespace/newlines collapsed to single
spaces — optional `files` dense array ≤ 20 repo-relative non-blank strings
≤ 500 chars without leading `/`, `..` segment, or backslash; unknown fields
rejected). `files` is metadata only: it is rendered after the bullet summary
but never used for `LOW_SIGNAL_SUMMARY` signal scoring. `evidenceCollapsibleBlocks`
renders in order `### 实施计划`, `### 模块变更亮点` bullets
`- **{module}**：{summary}` plus `（文件：…）` when `files` exist, then legacy
`### Diff 摘要` and `### 完整证据`, preserving title, chunking, markdown cap,
and detailed/executive/compact layout rules; no collapsible is emitted when
all four detail fields are absent.

### REQ-W35-006 — `LOW_SIGNAL_SUMMARY` deterministic detector

The detector classifies only explicitly supplied optional detail fields in
canonical order `plan_summary`, `change_highlights`, `diff_summary`,
`evidence_markdown` (never `verdict_summary`, `pr`, `ci_status`, `review`,
`checks`, `risks`, `review_rounds`, `review_bug_matrix`, `review_links`),
returning one warning per low-signal field with shape
`{ code:'LOW_SIGNAL_SUMMARY', reason, field, message, suggestion }` where
`reason ∈ empty | bare_url_only | diff_stats_only | trivial_text` using the
exact normalization, regex, placeholder-set, and false-positive safeguards of
`02-design.md` §3.3. `diff_stats_only` uses the expanded closed token set in
§3.3 covering bare `+\d+`/`-\d+`, `N files changed`, `N lines changed`,
`N insertions, M deletions`, parenthesized `N insertions(+), M deletions(-)`,
and similar standard `git diff --stat` variants; any prose/unknown token
fails the full-string match. `change_highlights` signal scoring uses only
`module` + `summary` (joined as `module：summary` per entry); its `files`
metadata is never scored. Full-content matching is required for
`bare_url_only` and `diff_stats_only`; prose alongside a URL or diff stat
never triggers; ≥ 5 visible CJK code points is not trivial;
markdown/code/headings count as visible content; the detector never blocks or
throws. Warning keys remain within the existing `L4_WARNING_WHITELIST`.

### REQ-W35-007 — Warning propagation without breaking callers

`LOW_SIGNAL_SUMMARY` warnings appear in template compile results (sync, async,
registry), CLI `agent-lark-send` dry-run JSON and live JSON (fixing the live
merge gap), CLI non-JSON stderr as sanitized `[warn] LOW_SIGNAL_SUMMARY: …`
lines with exit 0 and successful send, and MCP `send_decision_card` dry-run
and live `warnings[]`; `ok:true` and `FEED_SUPPRESSED` / `FEED_COALESCED`
envelopes are unchanged.

### REQ-W35-008 — Detail-field backward compatibility

Existing valid inputs that omit `plan_summary` and `change_highlights` (and
legacy `diff_summary` / `evidence_markdown` callers) compile to identical
block structure/copy and zero new warnings; existing template tests that assert
empty warnings on minimal input remain valid. If such output contains an auto
native table, its percentages follow `REQ-W35-019`; explicit widths remain
verbatim.

### REQ-W35-009 — Profile-driven intent mapping

`ImCapabilityProfile` gains `intent_header_templates` validated as a plain
object with exactly keys `success`, `info`, `warning`, `error` and values
from the 12 official Card 2.0 header colors; invalid shape/color fails closed.
Default mapping frozen: `success→green`, `info→blue`, `warning→orange`,
`error→red`. Exported pure helper
`headerTemplateForIntent(intent, profile = FEISHU_CARD_V2_PROFILE)` returns the
mapped color and throws `RangeError` with `code:'INVALID_INTENT'` for any
invalid input; `INTENT_KINDS` is exported.

### REQ-W35-010 — Reply CLI/API intent, precedence, and UX-004 interaction

`agent-lark-reply` adds `--intent <enum>` valid only for card format: rejected
exit 2 with `--format text`, with `--no-header`, or with an invalid/missing
value before any I/O. Precedence: explicit intent mapped color > explicit raw
`--template`/`headerTemplate` > default `blue`; agreement emits no warning;
disagreement uses the intent color and surfaces
`INTENT_OVERRIDES_HEADER_TEMPLATE` in result `warnings[]`. Programmatic
reply options follow the same precedence and fail closed:
`buildCardContent(markdown, options)` keeps its existing JSON-string return
contract (`@returns {string}`) and applies intent color only; a new exported
sibling `buildCardContentWithMeta(markdown, options)` returns
`{ content, warnings }` with `content` byte-identical to `buildCardContent`'s
string and `warnings` carrying `INTENT_OVERRIDES_HEADER_TEMPLATE` on conflict;
`buildReplyPayloads` exposes warnings on its existing `payloads.warnings`
array property and `deliverReply` exposes them in `result.warnings[]`; invalid
intent throws `RangeError` with `code:'INVALID_INTENT'` from these reply
APIs. `resolveCardHeader` title behavior is unchanged: explicit `--title` →
promoted heading → UX-004 fallback (`IMPLICIT_TITLE_FALLBACK`) unless
`--strict` (`MISSING_CARD_TITLE`); intent never creates or changes a title;
multi-chunk cards use the mapped color on every chunk.

### REQ-W35-011 — Intent across decision cards, send CLI, channel, and MCP

`renderDecisionCard(request, { notice, intent })`,
`sendDecisionRequest({ …, intent })`, Feishu channel
`sendDecisionCard({ …, intent })`, and `agent-lark-send --intent` apply the
mapped color in dry-run and live paths, including `allowed_approvers`
re-renders and prebuilt template cards, without mutating the persisted request
or store record; invalid intent fails closed before any effect: CLI exit 2
before I/O, MCP `INVALID_TOOL_ARGUMENTS` before compile/channel/store effects,
`headerTemplateForIntent`/`renderDecisionCard` throw `RangeError`
(`code:'INVALID_INTENT'`), and `sendDecisionRequest` returns
`{ ok:false, error:{ code:'INVALID_INTENT', message } }` in step 1 before
feed-dedup/Store preflight/render/send/persist/readback (consistent with
`INVALID_ALLOWED_APPROVERS`; `createFeishuChannel().sendDecisionCard` returns
that result).
MCP `send_decision_card` adds exactly one optional enum property `intent`
(10 → 11 properties); tool count stays 14; absent intent preserves existing
headers byte-identically; intent is rejected on non-send lifecycle modes.

### REQ-W35-012 — `allow_input: false` default parity

Omitted `allow_input` normalizes to `false` and renders no input/form on every
surface: protocol validation, all eight built-in templates, external
templates, CLI raw and template sends, programmatic send, channel, and MCP
(dry-run and live, raw/template/request). Explicit `allow_input: true` is
preserved and renders the approval remark form; explicit non-boolean fails
closed with `INVALID_TYPE` (CLI exit 2 / MCP `INVALID_TOOL_ARGUMENTS`);
no surface coerces, reorders options, or rewrites explicit styles.

### REQ-W35-013 — Option `recommended` first-wins highlight

Options accept optional `recommended?: boolean`; non-boolean fails closed with
`INVALID_TYPE` at `$.options[i].recommended`. Normalized options keep
`recommended: true` only when true (`false`/omitted equivalent to absent). All
built-in option schemas and external `OPTION_ALLOWED_KEYS` accept the key
(external option payload stays forbidden). The first option with
`recommended === true` in input order is forced to effective button style
`primary` (including `row_split` star); later flags are ignored and keep
declared styles; no flag preserves legacy styles, template defaults, and
ordering; `id`/`label`/`payload`/`description`/`button_label` are untouched.

### REQ-W35-014 — Mobile button copy attenuation with callback integrity

Threshold is `MOBILE_BUTTON_MAX_VISUAL_WIDTH = 28` via `measureVisualWidth`
(width 28 not attenuated, 29 attenuated). Layout tier selection is unchanged.
In `row_split`, the structured body column keeps full label and description in
input order; button text uses explicit trimmed `button_label` iff its visual
width ≤ 28, otherwise `⭐ 选 {ordinal}` when effective style is `primary` or
`选 {ordinal}` otherwise (ordinals `①②③④`); protocol `button_label` validation
(≤ 32 chars) is unchanged. Button `value` and `behaviors[0].value` retain
`protocol:'agent_hitl_v1'`, `request_id`, `choice_id: option.id`,
`source_bot`, and optional ids; stored options and callback `choice_payload`
remain intact.

### REQ-W35-015 — Canonical Store resolution across all send surfaces

`resolveHitlStorePath` is the single resolver contract for CLI, MCP, bridge,
and programmatic sends. Precedence frozen: explicit path (`--store`,
`store_path`, `serverOptions.storePath`, programmatic `storePath`) >
`AGENT_HITL_STORE` > `FEISHU_HITL_STORE` >
`<packageRoot>/.runtime/hitl-requests.json`. Env-file order frozen: explicit
`--env-file`/`envFile` (must exist) > `AGENT_ENV_FILE` > `FEISHU_ENV_FILE` >
`FEISHU_BRIDGE_ENV_FILE` > `<cwd>/.env` > `<packageRoot>/.env`; non-empty
process env overrides file; blank/whitespace ignored; relative paths resolve
against cwd at call time; resolution is credential-free/read-only and creates
no files or directories. `DEFAULT_STORE_PATH` derives from the canonical
default; MCP descriptions document precedence; bridge uses canonical config
or resolver (never a silent in-memory store). On a live send, feed-dedup runs
first; a suppressed/coalesced decision returns `ok:true` + `FEED_*` warning
with no Store resolution/preflight, render, send, persist, or readback. Only
for a non-suppressed send, the target path is resolved and validated after
feed-dedup and before any render or Feishu call; blank/unresolved fails
`STORE_PATH_UNRESOLVED`.

### REQ-W35-016 — Post-write Store readback verification

Live `sendDecisionRequest` order: validate request/allowed_approvers (and
optional intent) → feed dedup decision → Store path preflight → render card →
`im.message.create` → `message_id` validation → `registerAndSupersede` →
fresh-handle readback (`get`/`getStatus`) → superseded patches →
`decision_sent` audit → success. Readback verifies record exists,
`status === 'pending'`, `message_id ===` sent `message_id`, `chat_id ===` sent
chat id, and recorded request id via the existing store record fields
(`src/hitl-store.mjs`: top-level `record.request_id` and nested
`record.request?.request_id`, both equal to the outgoing
`outboundRequest.request_id`); any throw or mismatch fails with
`STORE_READBACK_FAILED` and reason `read_error | missing_record |
status_mismatch | message_id_mismatch | chat_id_mismatch |
request_id_mismatch`.

### REQ-W35-017 — Fail-closed orphan semantics and surface reporting

Persist throw returns `{ ok:false, request_id, message_id, chat_id,
persisted:false, delivery:'orphan', error:{ code:'STORE_PERSIST_FAILED',
message } }`; readback failure returns the same shape with
`code:'STORE_READBACK_FAILED'` and `reason`. In both cases a best-effort
invalidated-card patch (`patchDecisionCard` +
`renderInvalidatedDecisionCard`, reason `决策状态写入校验失败`) is attempted
and `orphan_card_patched` (plus sanitized `orphan_patch_error` on failure) is
reported; the result remains `ok:false` even when the patch succeeds; no
superseded patches and no `decision_sent` audit occur on failure. CLI exits 1,
prints the full JSON envelope for `--json` on both failure codes, and in human
mode writes a sanitized error to stderr never printing `Sent ...`; MCP returns
`ok:false` with the error code and orphan fields. Feed suppressed/coalesced
and dry-run paths perform no send, store write, or readback; superseded patch
errors after verified readback remain non-fatal `superseded_patch_errors`.

### REQ-W35-018 — Documentation, derived snapshots, and compatibility gates

`docs/protocol.md`, `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`,
`docs/AGENT-ONBOARDING.md`, `skills/agent-lark-ui/SKILL.md`, and all nine
`skills/agent-lark-ui/references/*.json` snapshots are updated/regenerated in
sync with schemas (`test/skill-drift.test.mjs` and
`npm run check:docs-onboarding` green). Column-width wording in those
docs/skill files is updated to UX-008 (damped auto weights, column-count
floor/cap by total `N`, mixed explicit/auto closure, deterministic strict sum,
explicit widths verbatim). The implementation changes only Allowed Write
Scope files, adds no dependencies, keeps version `0.9.2`, keeps 14 MCP tools,
keeps callback protocol `agent_hitl_v1`, and passes the full verification
plan in §6.

### REQ-W35-019 — UX-008 table auto column-width non-linear damping, floor/cap, and deterministic closure

`resolveColumnWidths(spec)` in `src/table-card.mjs` is the sole UX-008 change
surface (plus its JSDoc); table validation, layout selection/tiers, renderers,
exports, `FEISHU_CARD_V2_PROFILE` limits, and all other modules stay unchanged.

- **Explicit widths.** Every column with a non-`undefined` `width` returns its
  explicit `width` string verbatim (including non-`%` strings such as `120px`,
  explicit percentages, and overflow). For budgeting, `E` is the sum of
  explicit widths matching `/^(\d{1,3})%$/` whose integer value is `1..100`;
  non-`%`/non-reserving explicit widths contribute `0` to `E`. If no auto
  columns exist (`A = 0`), return all explicit widths unchanged.
- **Counts and budget.** `N = spec.columns.length` (total columns, never
  autoCount) selects nominal `[F_N, C_N]`; `A` is the number of columns with
  `width === undefined`; `R = Math.min(99, E)`;
  `B = Math.max(A, 100 - R)`. `B >= A >= 1`, so every auto column can receive
  at least `1%`; final integer auto percentages sum strictly to `B`.
  Explicit overflow keeps explicit strings verbatim with `B = A` (baseline
  `60% + 60% + auto → 1%` preserved).
- **Column-count floor/cap.** Bounds are selected by total `N` consistently
  across all capsule files: `N=1 → F=C=100`; `N=2 → F=20, C=80`;
  `N=3 → F=16, C=58`; `N=4 → F=14, C=55`; `N=5 → F=12, C=52`; custom-profile
  `N>5 → F=1, C=100`.
- **Damped auto weight.** For each auto column:
  `effectiveVisualWidth = Math.max(1, maxVisualWidthForColumn(column, rows))`;
  `clampedVisualWidth = Math.min(effectiveVisualWidth, 48)`;
  `weight = Math.pow(clampedVisualWidth, 0.65)`. `maxVisualWidth <= 0`,
  empty column, or empty cell text resolves to effective width `1` and weight
  `1` (`1^0.65 = 1`), never `0`, `NaN`, or negative. Explicit columns are not
  weighted or damped.
- **Effective bounds and mixed explicit/auto closure.**
  `floorEff = Math.min(F_N, B / A)`, `capEff = Math.max(C_N, B / A)`.
  - Nominal feasible `F_N*A <= B <= C_N*A`: `floorEff = F_N`,
    `capEff = C_N`.
  - Tight `B < F_N*A`: effective floor lowers to `floorEff = B/A < F_N`;
    every auto column receives fractional share `B/A` (equal split; `B/A >= 1`).
  - Forced over-cap `B > C_N*A`: effective cap lifts to `capEff = B/A > C_N`;
    every auto column receives fractional share `B/A` (equal split). Under
    the frozen bounds this branch is reachable only at `A = 1` (e.g. `N=5`,
    four explicit `1%` + one auto → `B=96 > 52`); for `A >= 2`,
    `C_N*A >= 52A > max(A, 100) >= B`, so `B > C_N*A` is mathematically
    unreachable and `A > 1` mixed-budget closure is covered by the tight
    branch.
  - In forced branches, `ceil(B/A)` is assigned to the first `B mod A` auto
    columns in input order and `floor(B/A)` to the rest, so the sum is
    strictly `B`, every value is `1..100`, and neither deadlock nor
    `0%`/negative output is possible.
- **Water-filling and integer rounding.** In the nominal feasible range
  (including endpoint handling `B = F_N*A` → all `F_N`, `B = C_N*A` → all
  `C_N`), fractional shares satisfy
  `share_i = clamp(lambda * weight_i, floorEff, capEff)` with `lambda >= 0`
  and `sum(share_i) = B` (deterministic 100-iteration bisection on
  `lambda ∈ [0,100]` plus residual to the lowest-index interior share, or an
  exact equivalent yielding identical shares). Integer conversion:
  `base_i = floor(share_i)`, `remainder_i = share_i - base_i`,
  `deficit = B - sum(base_i)`; sort auto columns by remainder descending then
  input column index ascending; increment the first `deficit` entries by `1`.
  Final auto output is `${pct}%`; every auto integer is `1..100`, the auto
  sum equals `B` strictly, and when nominal bounds apply every integer lies
  within `[F_N, C_N]`. Output is deterministic across repeated calls and
  timezones and preserves column order; explicit widths are verbatim.

### REQ-W35-020 — UX-008 mandatory regression tests and compatibility guards

`test/table-card.test.mjs` (the only existing test file asserting exact auto
table percentages and added to Allowed Write Scope) locks the frozen
algorithm:

- Existing four-column `nativeSpec` auto-width assertion updates from
  `['37%','25%','19%','19%']` to `['33%','25%','21%','21%']`; equal
  3-column stays `['34%','33%','33%']`; mixed explicit `%` + auto keeps
  explicit verbatim and auto sum; `120px + auto` stays `['120px','100%']`;
  all-explicit stays `['60%','60%']`; overflow stays `['60%','60%','1%']`.
  Explicit-width forwarding tests (`:683-734`) remain unchanged.
- **Mandatory new regressions:**
  1. 3-column check table max visual widths `25:6:100`: every column
     `>= 16%` and `<= 58%`, strict integer sum `= 100%`; frozen deterministic
     output `['33%','16%','51%']`.
  2. 5-column review matrix max visual widths `28:2:2:2:4`: column 0 `<= 52%`
     (regression band `44%..52%` around expected `44–48%`), columns 1–4 each
     `>= 12%`, strict integer sum `= 100%`; frozen deterministic output
     `['50%','12%','12%','12%','14%']`.
  3. Mixed explicit `%` + auto columns: explicit widths verbatim; auto
     percentages sum to `B = Math.max(A, 100 - min(99, E))` in every case,
     including explicit budget consumption.
  4. Tight `autoBudget` for `A > 1`: `N=5`, explicit `55%` + four auto →
     `['55%','12%','11%','11%','11%']` (auto budget `45 < 12*4`, each auto
     `>= 1%`, strict sum `45`); and reachable `A=2` 3-column case with one
     explicit `80%` + two auto → `B=20 < 16*2=32`, equal effective-floor
     scaling `80/10/10`, `['80%','10%','10%']`, each auto `>= 1%`, strict
     auto sum `20%`.
  5. Forced over-cap mixed budget at its only reachable size `A = 1`:
     `N=5`, four explicit `1%` + one auto →
     `['1%','1%','1%','1%','96%']` (auto sum `96`). Do not require an
     `A > 1` over-cap fixture: `B > C_N*A` is mathematically unreachable for
     `A >= 2` because `C_N*A >= 52A > max(A, 100) >= B`; `A > 1` closure is
     covered by the tight case in item 4.
  6. 1-column auto (`['100%']`), 2-column extreme (`['80%','20%']`),
     4-column auto (`14%..55%`, sum `100%`), explicit-only tables, and
     `N > 5` custom-profile `[1,100]` fallback.
  7. Empty/zero-width auto column (blank/empty cells and defensive
     `maxVisualWidth <= 0` path): effective width `1`/weight `1`, output
     `1..100`, never `0%`/negative/`NaN`; repeated calls deterministic.
- **Compatibility guard.** Because UX-008 intentionally changes auto widths
  globally (including legacy `review_bug_matrix`/`review_round_matrix` auto
  columns), legacy byte-identical guarantees in `REQ-W35-004`/`REQ-W35-008`
  cover block structure, copy, validation, warnings, links, and explicit
  widths, not legacy auto percentage numbers. T8 updates docs/skill wording
  (damped weights, total-`N` floor/cap, mixed closure, deterministic sum);
  explicit widths remain verbatim everywhere; no other test file is added to
  UX-008 scope.

## 5. Acceptance Criteria (AC 矩阵)

| AC | Requirement | Acceptance criterion (observable, testable) | Verification |
| --- | --- | --- | --- |
| AC-01 | `REQ-W35-001` | Valid 1–4 round records compile; unsorted input accepted; each invalid shape/type/range/duplicate/verdict/URL/prefix/conflict case returns its documented structured error code and no card is built. | `test/pr-review-rounds.test.mjs` |
| AC-02 | `REQ-W35-002` | Aggregator output is deterministic across repeated calls and timezones; rows are ascending by `round`; totals equal severity sums; terminal remaining equals cumulative discovered minus resolved and is ≥ 0. | `test/pr-review-rounds.test.mjs` |
| AC-03 | `REQ-W35-003` | Default-profile detailed `pr-review` card with rounds emits summary markdown + `tag:'table'` five-column element + link markdown without backticks; `page_size === rowCount`; mode is `native_table`; every summary number equals the corresponding table cell sum; the five auto column percentages obey UX-008 (`REQ-W35-019`: col0 `12%..52%`, numeric columns `>=12%`, strict sum `100%`); under a custom profile whose cell-width/line limits reject a required cell, the resolved layout is deterministically `kv_cards` (never `tag:'table'`), the block emits resolved `kv_cards` elements, and `REVIEW_MATRIX_CELL_WIDTH_EXCEEDED` is emitted; a custom profile that admits all cells yields `native_table`/`tag:'table'`; unsafe link never emitted. | `test/pr-review-rounds.test.mjs`, `test/blocks-new-types.test.mjs`, `test/blocks.test.mjs`, `test/cli-template.test.mjs` |
| AC-04 | `REQ-W35-004` | Absent `review_rounds` yields byte-identical legacy block structure/copy/validation/warnings/links and explicit widths (matrix semantics preserved; auto native-table width percentages follow `REQ-W35-019`); existing `pr-review` tests green (exact auto-width expectation only in `test/table-card.test.mjs`). | `test/templates-pr-review.test.mjs`, `test/pr-review-rounds.test.mjs`, `test/table-card.test.mjs` |
| AC-05 | `REQ-W35-005` | Valid `plan_summary` and `change_highlights` render ordered sections before legacy sections inside the collapsible; caps/chunking/title unchanged; invalid fields fail closed; all-absent emits no collapsible. | `test/pr-review-summary-signal.test.mjs`, `test/ui-composer.test.mjs` |
| AC-06 | `REQ-W35-006` | Each reason (`empty`, `bare_url_only`, `diff_stats_only`, `trivial_text`) triggers only on full-content matches per §3.3, including `12 lines changed` and `12 insertions, 3 deletions` plus parenthesized/full `git diff --stat` variants; prose+URL, prose+diff stats, `change_highlights` with only `files`, 5+ visible CJK prose, headings/lists/code are not misclassified; warning shape uses existing whitelist keys; warning order is canonical field order. | `test/pr-review-summary-signal.test.mjs` |
| AC-07 | `REQ-W35-007` | Compile sync/async, CLI dry-run JSON, CLI live JSON, CLI non-JSON stderr, and MCP dry-run/live all surface `LOW_SIGNAL_SUMMARY`; CLI exits 0 and still sends; MCP returns `ok:true`; `FEED_*` envelopes unchanged. | `test/pr-review-summary-signal.test.mjs`, `test/decision-send.test.mjs`, `test/mcp-server.test.mjs` |
| AC-08 | `REQ-W35-008` | Minimal existing `pr-review` input produces zero `LOW_SIGNAL_SUMMARY` warnings; legacy `diff_summary`/`evidence_markdown` compiled blocks/structure/copy/warnings identical to baseline (auto native-table percentages follow `REQ-W35-019`, explicit widths verbatim). | `test/templates-pr-review.test.mjs`, `test/pr-review-summary-signal.test.mjs` |
| AC-09 | `REQ-W35-009` | Profile rejects missing/extra keys and non-official colors; default mapping is `success→green, info→blue, warning→orange, error→red`; helper returns mapped colors and throws `RangeError` `INVALID_INTENT` for invalid inputs. | `test/header-intent.test.mjs`, `test/im-capability.test.mjs` |
| AC-10 | `REQ-W35-010` | Reply CLI/API apply precedence intent > raw template > blue; equal pair is warning-free; conflict emits `INTENT_OVERRIDES_HEADER_TEMPLATE` and uses intent color; `buildCardContent` still returns a JSON string, `buildCardContentWithMeta` returns `{content,warnings}` with identical content, `buildReplyPayloads` exposes `payloads.warnings`, and `deliverReply` exposes `result.warnings[]`; `--format text`, `--no-header`, invalid value exit 2/fail closed before I/O; UX-004 title resolution unchanged; multi-chunk colored. | `test/header-intent.test.mjs`, `test/reply.test.mjs`, `test/reply-card2.test.mjs` |
| AC-11 | `REQ-W35-011` | Decision render/send/channel/CLI/MCP apply intent in dry-run and live including `allowed_approvers` re-render; stored request unchanged; MCP schema has 11 properties and 14 tools; invalid intent fails closed before effects with the documented mode per API (`RangeError` from helper/render, `{ok:false,error:{code:'INVALID_INTENT'}}` from `sendDecisionRequest`, exit 2 CLI, `INVALID_TOOL_ARGUMENTS` MCP); non-send modes reject `--intent`; absent intent identical. | `test/header-intent.test.mjs`, `test/mcp-server.test.mjs`, `test/mcp-feed-dedup.test.mjs`, `test/cli-config-precedence.test.mjs`, `test/hitl-card.test.mjs` |
| AC-12 | `REQ-W35-012` | Omitted `allow_input` yields normalized `false` and no form on all surfaces; explicit `true` renders form and survives re-render; non-boolean fails closed. | `test/decision-option-recommended.test.mjs`, `test/hitl-protocol.test.mjs`, `test/cli-config-precedence.test.mjs` |
| AC-13 | `REQ-W35-013` | `recommended` validated boolean only; schemas/templates/external accept it; first `true` forced primary; later `true` keeps declared style; absent preserves legacy styles and option order; ids/payload intact. | `test/decision-option-recommended.test.mjs`, template tests, `test/external-template-compile.test.mjs` |
| AC-14 | `REQ-W35-014` | Width 28 `button_label` used, width 29 falls back; body keeps full label/description in order; button fallback `⭐ 选 ①`/`选 ①`; callback `value`/`behaviors[0].value` and stored option payload/id unchanged; protocol still accepts 32-char `button_label`. | `test/decision-button-attenuation.test.mjs`, `test/hitl-card.test.mjs` |
| AC-15 | `REQ-W35-015` | All four surfaces resolve identical target path for each precedence combination; env-file order and process-env precedence hold; blank ignored; relative resolves against cwd; resolution read-only; MCP descriptions updated; bridge never silently uses memory store; feed-suppressed/coalesced live path with blank/unresolved store returns `ok:true` + `FEED_*` warning with no `STORE_PATH_UNRESOLVED` and zero Feishu/store/readback effects; non-suppressed blank/unresolved live path resolves after feed-dedup and fails `STORE_PATH_UNRESOLVED` with zero render/Feishu/store/readback effects. | `test/store-resolution-readback.test.mjs`, `test/config.test.mjs`, `test/cli-config-precedence.test.mjs`, `test/bridge-local-hitl.test.mjs` |
| AC-16 | `REQ-W35-016` | Live happy path performs send → persist → fresh-handle readback verifying existence, `pending`, `message_id`, `chat_id`, `record.request_id` and `record.request?.request_id` equal to outgoing request id, then superseded patches/audit/success; each readback failure mode maps to its documented `reason` including `request_id_mismatch`; feed-dedup precedes Store preflight in call ordering tests. | `test/store-resolution-readback.test.mjs`, `test/decision-send.test.mjs` |
| AC-17 | `REQ-W35-017` | Persist throw and each readback failure return `ok:false`, `persisted:false`, `delivery:'orphan'`, correct error code, orphan patch attempted with `orphan_card_patched`/`orphan_patch_error`, still `ok:false` when patch succeeds; no superseded patch or `decision_sent` audit; CLI exit 1 + JSON/stderr rules; MCP `ok:false` fields; feed/dry-run no store/readback; post-readback superseded patch error non-fatal. | `test/store-resolution-readback.test.mjs`, `test/decision-send.test.mjs`, `test/mcp-server.test.mjs`, `test/channels.test.mjs` |
| AC-18 | `REQ-W35-018` | Docs/skill/snapshots sync (including UX-008 column-width wording) and guards green; gates pass in both timezones; contract verifier `ok:true`; diff against base touches only allowed files; version `0.9.2`, 14 MCP tools, no new dependencies, `specs/` absent from package tarball. | `test/skill-drift.test.mjs`, §6 commands |
| AC-19 | `REQ-W35-019` | `resolveColumnWidths` preserves explicit widths verbatim; applies damped auto weights `min(max(1,maxVisualWidth),48)^0.65` with empty/zero-width → weight `1`; selects floor/cap by total `N` (`1:[100,100]`, `2:[20,80]`, `3:[16,58]`, `4:[14,55]`, `5:[12,52]`, `N>5:[1,100]`); computes `B=max(A,100-min(99,E))`; closes mixed budgets via effective bounds (`B<F_N*A` tight equal-split reachable for `A>=2`; `B>C_N*A` over-cap equal-split reachable only at `A=1` because `C_N*A >= 52A > max(A,100) >= B` for `A>=2`; no deadlock/`0%`/negative); water-fills nominally and largest-remainder rounds deterministically so auto integers are `1..100`, strictly sum to `B`, respect nominal bounds when feasible, and repeated/timezone outputs are identical; layout/profile/validation/exports unchanged. | `test/table-card.test.mjs` |
| AC-20 | `REQ-W35-020` | `test/table-card.test.mjs` updates four-column `nativeSpec` to `['33%','25%','21%','21%']`, keeps equal/mixed/`120px`/explicit/overflow expectations, and locks: `25:6:100` all `16%..58%` strict sum `100%` (`['33%','16%','51%']`); `28:2:2:2:4` col0 `<=52%` within `44%..52%`, columns 1–4 `>=12%`, strict sum `100%` (`['50%','12%','12%','12%','14%']`); mixed explicit+auto; tight `A>1` `55%+4 auto` → auto sum `45` plus 3-column `80% + 2 auto` → `['80%','10%','10%']` strict sum `20%`; reachable forced over-cap at `A=1` only (`4×1%+auto` → `96%`, no unreachable `A>1` over-cap fixture); 1/2/4-column tables; empty/zero-width column; `N>5` fallback; explicit forwarding unchanged; no other test file needed for UX-008. | `test/table-card.test.mjs`, `npm test` |

## 6. Verification Plan

Phase 0 (this PR), run from the isolated worktree:

1. `TZ=UTC npm test` — all repository tests pass.
2. `TZ=Asia/Shanghai npm test` — all repository tests pass.
3. `npm run check:docs-onboarding` — onboarding/docs guard passes.
4. `npm run check:leaks` — zero restricted identifiers or hosts leaks.
5. `npm pack --dry-run --json` — version `0.9.2`, zero `specs/` entries.
6. Contract verifier from the installed `loopx-flow` package: `contract-spec verify --contract specs/features/wave3-5-card-fidelity-and-store-readback/04-contract.md --json` — `ok:true`, `allowed_write_scopes_declared:true`, `errors:[]`.
7. `git diff --name-only origin/main...HEAD` — exactly the six files in §7.
8. Restricted-vocabulary and host-path scan over the six capsule files — zero matches.

Implementation slice (after Gate 1), additionally:

9. All new/extended tests named in AC-01–AC-20 pass in both timezones,
   including updated/new `test/table-card.test.mjs` UX-008 assertions.
10. `git diff --name-only <implementation-base>...HEAD` is a subset of §7.
11. Byte-compatibility checks for absent optional fields (AC-04, AC-08,
    AC-11 absent intent, AC-13 absent recommended) pass for structure, copy,
    warnings, and explicit widths; auto native-table percentages follow
    UX-008 (`REQ-W35-019`).
12. `npm pack --dry-run --json` confirms unchanged version, dependencies,
    and zero `specs/` entries.

## 7. Allowed Write Scope

> Closed list. Phase 0 delivered the six Phase 0 capsule files only; the
> implementation slice may touch only the implementation files below and must
> not modify the capsule files.

> Phase 0 capsule files (this PR; exactly these six)

- `specs/features/wave3-5-card-fidelity-and-store-readback/00-context.md`
- `specs/features/wave3-5-card-fidelity-and-store-readback/01-decisions.md`
- `specs/features/wave3-5-card-fidelity-and-store-readback/02-design.md`
- `specs/features/wave3-5-card-fidelity-and-store-readback/03-tasks.md`
- `specs/features/wave3-5-card-fidelity-and-store-readback/04-contract.md`
- `specs/features/wave3-5-card-fidelity-and-store-readback/05-evidence.md`

> Implementation slice source modules (future PR after Gate 1)

- `src/templates/pr-review.mjs`
- `src/templates/contract-change.mjs`
- `src/templates/execution-blocked.mjs`
- `src/templates/info-request.mjs`
- `src/templates/release-approval.mjs`
- `src/templates/resource-coordination.mjs`
- `src/templates/risk-authorization.mjs`
- `src/templates/tech-decision.mjs`
- `src/templates/external-template.mjs`
- `src/templates/sanitize.mjs`
- `src/blocks.mjs`
- `src/ui-composer.mjs`
- `src/table-card.mjs`
- `src/im-capability.mjs`
- `src/hitl-protocol.mjs`
- `src/hitl-card.mjs`
- `src/reply.mjs`
- `src/decision-send.mjs`
- `src/config.mjs`
- `src/bridge.mjs`
- `src/channels/feishu.mjs`
- `src/mcp-server.mjs`
- `src/index.mjs`

> Documentation and skill snapshots

- `docs/protocol.md`
- `README.md`
- `docs/QUICKSTART.md`
- `docs/INTEGRATIONS.md`
- `docs/AGENT-ONBOARDING.md`
- `skills/agent-lark-ui/SKILL.md`
- `skills/agent-lark-ui/references/blocks-schema.json`
- `skills/agent-lark-ui/references/pr-review.json`
- `skills/agent-lark-ui/references/contract-change.json`
- `skills/agent-lark-ui/references/tech-decision.json`
- `skills/agent-lark-ui/references/execution-blocked.json`
- `skills/agent-lark-ui/references/info-request.json`
- `skills/agent-lark-ui/references/resource-coordination.json`
- `skills/agent-lark-ui/references/risk-authorization.json`
- `skills/agent-lark-ui/references/release-approval.json`

> Tests

- `test/pr-review-rounds.test.mjs`
- `test/pr-review-summary-signal.test.mjs`
- `test/header-intent.test.mjs`
- `test/decision-option-recommended.test.mjs`
- `test/decision-button-attenuation.test.mjs`
- `test/store-resolution-readback.test.mjs`
- `test/blocks-new-types.test.mjs`
- `test/blocks.test.mjs`
- `test/table-card.test.mjs`
- `test/cli-template.test.mjs`
- `test/mcp-feed-dedup.test.mjs`
- `test/templates-pr-review.test.mjs`
- `test/ui-composer.test.mjs`
- `test/decision-send.test.mjs`
- `test/mcp-server.test.mjs`
- `test/im-capability.test.mjs`
- `test/reply.test.mjs`
- `test/reply-card2.test.mjs`
- `test/hitl-card.test.mjs`
- `test/hitl-protocol.test.mjs`
- `test/external-template-compile.test.mjs`
- `test/contract-change-template.test.mjs`
- `test/execution-blocked-template.test.mjs`
- `test/info-request-template.test.mjs`
- `test/release-approval-template.test.mjs`
- `test/resource-coordination-template.test.mjs`
- `test/risk-authorization-template.test.mjs`
- `test/tech-decision-template.test.mjs`
- `test/config.test.mjs`
- `test/cli-config-precedence.test.mjs`
- `test/bridge-local-hitl.test.mjs`
- `test/channels.test.mjs`
- `test/local-hitl-loop.test.mjs`
- `test/skill-drift.test.mjs`

## 8. Dependency Order

Phase 0 capsule → fresh Gate 1 approval →
`W35-T1` → `W35-T2` → `W35-T3` → `W35-T4` → `W35-T5` → `W35-T6` →
`W35-T7` → `W35-T10` → `W35-T8` → `W35-T9`.

- `W35-T4` precedes `W35-T5` (attenuation uses effective primary style from
  `recommended`).
- `W35-T6` precedes `W35-T7` (readback uses canonical target path).
- `W35-T10` (UX-008) is independent of T1–T7 except the five-column review
  matrix width assertions (`W35-T1`) and shared docs; it precedes `W35-T8`
  docs and `W35-T9` gates.
- `W35-T8` depends on all schema/behavior tasks (`W35-T1`–`W35-T7` and
  `W35-T10`); `W35-T9` runs last.
- No task in the implementation slice may begin before fresh Gate 1 approval;
  the prior Gate 1 card is invalidated by the Item 6 addition.

## 9. Security, Compatibility, and Evidence Guards

- **Forbidden paths in the implementation slice**: `package.json`,
  `package-lock.json`, `CHANGELOG.md`, `bin/**`, `scripts/**`,
  `src/hitl-store.mjs`, `src/hitl-callback.mjs`, `src/l4-pipeline.mjs`
  (warning keys already allowed), `examples/**`, `.github/**`,
  `specs/archive/**`, any file outside the repository, any host service
  configuration, and any global registry file.
- **UX-008 narrow surface**: within `src/table-card.mjs`, only
  `resolveColumnWidths` and its JSDoc may change; layout selection/tiers,
  normalization/validation, renderer functions, exported constants, and
  profile limits remain untouched. Within tests, only
  `test/table-card.test.mjs` is added for UX-008; no other test file asserts
  exact auto table percentages.
- **Fail closed**: invalid new inputs produce structured errors before remote
  calls, card sends, or store writes.
- **Presentation-only boundaries**: intent is never persisted; review-round
  arithmetic is never persisted; attenuation changes only rendered button
  text; callback `choice_id`/`value` and stored payload stay intact; table
  column widths are presentation-only and never persisted.
- **Secret safety**: error messages and warnings pass existing secret
  redaction (`scrubSecrets`/`sanitizeL4Warnings`/sanitized diagnostics); URLs
  pass existing safe-URL checks and never emit unsafe markdown links.
- **Backward compatibility**: absent optional inputs preserve `v0.9.2` card
  structure/copy/warnings/headers and explicit table widths; the one
  intentional global presentation change is UX-008 auto native-table
  percentages (`REQ-W35-019`). Callback protocol stays `agent_hitl_v1`; store
  schema version stays 2.
- **Evidence**: Phase 0 evidence in `05-evidence.md` records actual command
  outputs and the SHA-256 of this file; later implementation PR records its
  own gate outputs against this frozen contract. The PR is Ready, non-draft,
  and never self-merged by the worker.
