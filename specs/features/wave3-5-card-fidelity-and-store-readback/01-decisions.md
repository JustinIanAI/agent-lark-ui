# 01 — Architecture Decisions (ADR-W35-*)

All decisions are frozen for Wave 3.5 pending fresh Gate 1 approval (the
prior Gate 1 card is invalidated by the owner-approved Item 6 addition). Each
ADR states the grounded baseline, the decision, and the compatibility guard.
Requirement IDs refer to `04-contract.md`; designs refer to `02-design.md`.

## ADR-W35-001 — Phase 0 capsule only; one ordered implementation slice later

**Context.** Wave 3.5 has six independent but contract-coupled improvements.
The repository convention (`specs/archive/wave3-v092-architecture-freeze-and-reliability/`)
requires a documentation-only Phase 0 PR of exactly six capsule files before
any implementation, with Gate 1 approval between Phase 0 and code. The
owner-approved addition of Item 6 (`UX-008`, ADR-W35-011) on 2026-12-21
invalidates the prior Gate 1 card; fresh Gate 1 approval is required.

**Decision.** This PR creates exactly six files under
`specs/features/wave3-5-card-fidelity-and-store-readback/`: `00-context.md`,
`01-decisions.md`, `02-design.md`, `03-tasks.md`, `04-contract.md`,
`05-evidence.md`. Zero source, test, script, docs, example, skill, package,
or version files change. The future implementation is one PR/slice ordered
through `W35-T1`–`W35-T10` (`03-tasks.md`) with a closed allowed write scope
(`04-contract.md` §7), including `src/table-card.mjs` and
`test/table-card.test.mjs` for UX-008. Phase 0 is DOC-only; implementation
starts only after fresh Gate 1 approval.

**Consequences.** Reviewers can approve a complete contract before executable
code exists. The contract hash in `05-evidence.md` anchors Gate 1; any
post-approval behavior change requires a new ADR and contract revision.

## ADR-W35-002 — `review_rounds[]` strict additive schema and deterministic aggregation

**Context.** `pr-review` currently supports a manual snapshot matrix
(`review_bug_matrix.categories[]`, `src/templates/pr-review.mjs:1303`) but no
structured review-round history. The Wave 3.5 requirement demands per-round
records `{ round, verdict, p0, p1, p2, resolved, url }`, strict schema
validation, non-negative integer constraints, URL validation, deterministic
cumulative discovered / per-round resolved / terminal remaining counts, and a
100%-consistent prose summary.

**Decision.**

- Add optional top-level `review_rounds` to `pr-review` (`TOP_LEVEL_FIELDS` +
  JSON schema). Absent → legacy block/schema/validation/warning output
  byte-identical, no new warnings/errors; rendered native-table auto column
  percentages follow UX-008 (ADR-W35-011), while explicit widths stay
  verbatim.
- Record schema (strict; unknown fields rejected; dense array; 1–4 records):
  - `round`: integer in `1..999`, unique across the array. Aggregation sorts
    ascending by `round`, so output is deterministic regardless of input order;
    duplicate `round` fails closed with `DUPLICATE_ROUND`.
  - `verdict`: closed enum matching `PR_REVIEW_STATES`
    (`approved | changes_requested | commented | pending`).
  - `p0`, `p1`, `p2`: non-negative integers, `0..1_000_000`, representing
    defects newly discovered in that round by severity (round-delta).
  - `resolved`: plain object `{ p0, p1, p2 }` (required; unknown fields
    rejected), each a non-negative integer `0..1_000_000`, representing
    defects resolved in that round by severity. `resolvedTotal =
    resolved.p0 + resolved.p1 + resolved.p2`. A scalar `resolved` is rejected
    with `INVALID_TYPE` because a scalar cannot produce severity-accurate
    terminal remaining counts or sum-consistent table rows.
  - `url`: required string, valid `http://` or `https://` URL per the existing
    `isHttpUrl` contract (`src/templates/pr-review.mjs:328`): trimmed,
    length ≤ 2000, no whitespace, control characters, or
    `[\s()[\]<>`\\]`. Invalid value fails closed with `INVALID_URL`.
- Aggregator invariants (fail closed, structured `RESOLVED_EXCEEDS_DISCOVERED`
  when violated): for every ascending round prefix `k` and every severity
  `s ∈ {p0,p1,p2}`, cumulative resolved `R_s(k) ≤` cumulative discovered
  `D_s(k)`. Terminal remaining `M_s = D_s(N) − R_s(N) ≥ 0`;
  `total` is always the sum of the three severities for any row or summary.
- Mutual exclusion: `review_rounds` and `review_bug_matrix` are alternative
  matrix sources; supplying both non-null fails closed with
  `CONFLICTING_REVIEW_EVIDENCE` and a self-healing hint. `review_links` may
  accompany `review_rounds`.
- Counts are presentation inputs only; the compiled `DecisionRequest` persists
  no review arithmetic.

**Consequences.** Backward-compatible for all existing callers. Malformed
rounds fail closed before card build. Reviewers get exact arithmetic with one
source of truth (`aggregateReviewRounds`) shared by prose, table, and links.

## ADR-W35-003 — Native five-column matrix, sum-consistent prose, safe links

**Context.** `renderReviewBugMatrix` (`src/blocks.mjs:848`) emits a five-column
table with columns `类别 | P0 | P1 | P2 | 合计`, hard-coded `page_size: 5`,
`row_height: 'low'`, and an auto total row. That shape cannot represent
per-round discovered/resolved rows plus a terminal remaining row without
double-counting. `resolveNormalizedMode` (`src/table-card.mjs`) degrades a
table to `kv_cards` when any cell exceeds `tableCellExceedsProfile`
(`src/im-capability.mjs:289`: width > profile
`native_table_max_cell_visual_width` default 120, fenced code, or > 4 lines).

**Decision.**

- Introduce a new safe semantic block type `review_round_matrix` in
  `src/blocks.mjs` (additive; `review_bug_matrix` contract unchanged).
  Fields: `type`, `rounds` (the validated same-schema round records),
  optional `review_links` (legacy safe links). Add `review_round_matrix` to
  `FEISHU_CARD_V2_PROFILE.allowed_block_types`, `BLOCKS_SCHEMA`, and the
  derived `skills/agent-lark-ui/references/blocks-schema.json` snapshot.
- Deterministic rows (ascending `round`):
  - For each round: `第 {round} 轮发现` = `{p0, p1, p2, total}` discovered;
    `第 {round} 轮已解决` = `{resolved.p0, resolved.p1, resolved.p2,
    resolvedTotal}`.
  - Final row: `最终剩余` = `{M_p0, M_p1, M_p2, M_total}`.
- Columns: `缺陷类别` (`category`, text), `P0`, `P1`, `P2` (number), `合计`
  (`total`, number). Exactly five columns ≤ profile
  `native_table_max_columns` (5).
- Table spec: `page_size = rows.length` (3–9; always `>= rowCount` and ≤
  `MAX_PAGE_SIZE` 10), `row_height: 'low'`, `mode` omitted (`auto`). All cell
  strings are short deterministic labels/numbers bounded below
  `NATIVE_TABLE_MAX_CELL_VISUAL_WIDTH` (120 visual units) and contain no
  newline/fence. Layout selection always delegates to existing
  `renderTableElements`/`resolveTableLayoutMode` (never forcing `mode`): under
  the default profile `resolveTableLayoutMode` MUST return `native_table` and
  the rendered element MUST be `{ tag: 'table' }` — never `kv_cards` or
  `wide_fallback`. Under a custom profile whose
  `native_table_max_cell_visual_width`/`native_table_max_cell_lines` is
  smaller than a required cell, the resolved layout is deterministically
  `kv_cards` and the renderer emits a structured
  `REVIEW_MATRIX_CELL_WIDTH_EXCEEDED` warning alongside those resolved
  `kv_cards` elements (never a forced `table`, never silent degradation); a
  custom profile whose limits still admit every required cell resolves to
  `native_table`/`tag === 'table'`.
- Prose summary: generated by the same `aggregateReviewRounds` result and
  emitted as a markdown element immediately before the table:
  `**评审轮次汇总**：共 {N} 轮；累计发现 P0 {D0} / P1 {D1} / P2 {D2}（合计
  {DT}）；累计已解决 P0 {R0} / P1 {R1} / P2 {R2}（合计 {RT}）；最终剩余 P0
  {M0} / P1 {M1} / P2 {M2}（合计 {MT}）。`
  Every number equals the corresponding sum of table rows/cells (discovered
  rows sum to `D*`, resolved rows sum to `R*`, terminal row equals `M*`).
- Links: per-round links render below the table as native markdown
  `- [R{round} · {verdict}]({url})` lines under `**评审链接**`, with no
  backticks around the link or label. A legacy `review_links[]` entry appends
  `- [label](url)` (unsafe legacy URL behavior unchanged: label preserved +
  `UNSAFE_REVIEW_LINK_REJECTED` warning). Input URL validation is fail-closed;
  the renderer re-checks `isHttpUrl` as defense-in-depth and never emits an
  unsafe link.
- Composer placement: `review_round_matrix` occupies the same `detailed`
  layout slot as `review_bug_matrix` (after `metric_row`, before the evidence
  collapsible). Compact/executive layout rules are unchanged.

**Consequences.** Legacy `review_bug_matrix` structure, validation, links,
warnings, and explicit widths remain byte-identical; its auto column
percentages (like every native table) follow UX-008 (ADR-W35-011). Round UI
is deterministic and mobile-native, and its five-column auto widths obey the
same UX-008 floor/cap/sum invariants. Tests can assert the table tag, row
count, `page_size === rowCount`, prose/table numeric equality, and absence of
backticks around links.

## ADR-W35-004 — Structured plan/highlight details in the evidence collapsible

**Context.** `pr-review` accepts only free-form `diff_summary` /
`evidence_markdown`; the composer puts them under `### Diff 摘要` and
`### 完整证据` inside `evidenceCollapsibleBlocks` (`src/ui-composer.mjs:320`).
There is no machine-readable way to distinguish plan points from per-module
change highlights.

**Decision.**

- Add optional top-level `plan_summary` and `change_highlights`:
  - `plan_summary`: string, max 4000 characters, no control characters,
    normalized CRLF→LF. May contain markdown/bullets; rendered under
    `### 实施计划`. An explicitly supplied blank/whitespace-only string is
    accepted syntactically (treated as empty by the detector) and renders no
    section.
  - `change_highlights`: array (max 20) of plain objects with required
    `module` (non-blank string ≤ 200, no control characters; may contain
    newlines syntactically, rendered with whitespace/newlines collapsed to
    single spaces) and required `summary` (non-blank string ≤ 1000, no control
    characters; may contain newlines syntactically, rendered with
    whitespace/newlines collapsed to single spaces), optional `files` (array
    max 20 of non-blank strings ≤ 500, no control characters, repo-relative,
    must not start with `/` or contain a `..` segment). Unknown fields
    rejected; sparse arrays rejected. Empty array is accepted syntactically
    and yields no section.
- Rendering: extend `evidenceCollapsibleBlocks` (which feeds both detailed and
  executive evidence folding) to include, in deterministic order:
  1. `### 实施计划` + `plan_summary` (when non-empty);
  2. `### 模块变更亮点` + bullets `- **{module}**：{summary}` (plus
     `（文件：{files.join(', ')}）` when `files` is non-empty) for each
     highlight in input order (when non-empty);
  3. existing `### Diff 摘要` + `diff_summary`;
  4. existing `### 完整证据` + `evidence_markdown`.
  The collapsible title (`查看 Diff 摘要 / 完整证据`, chunked suffix `(i/N)`),
  markdown cap (`Math.min(profile.max_block_markdown, MAX_BLOCK_MARKDOWN)`),
  chunking, and layout-hint rules stay unchanged. Legacy fields remain valid
  and unchanged when new fields are absent; no collapsible is emitted when all
  four fields are absent.

**Consequences.** Callers gain structured plan/module evidence without a new
card layout or a new block type. Legacy block composition, wording, and
chunking stay identical when new fields are omitted; if legacy output renders
an auto-width table, its percentages follow UX-008 (ADR-W35-011).

## ADR-W35-005 — `LOW_SIGNAL_SUMMARY` deterministic detector and propagation

**Context.** A caller can satisfy `pr-review` required evidence while passing
only a bare URL, only raw diff stats, or trivial/empty text in an optional
detail field. Wave 3.5 requires a deterministic warning, not a hard failure,
with no false positives for valid callers. Existing tests require a minimal
`pr-review` input that omits all optional detail fields to emit zero warnings
(`test/templates-pr-review.test.mjs` deepEqual `warnings ?? []`).

**Decision.**

- Run the detector only on **explicitly supplied** optional detail fields, in
  canonical order: `plan_summary`, `change_highlights`, `diff_summary`,
  `evidence_markdown`. Never run it on `verdict_summary`, `pr`, `ci_status`,
  `review`, `checks`, `risks`, `review_rounds`, `review_bug_matrix`, or
  `review_links`. If no optional detail field is supplied → no warning.
- Per supplied field, normalize CRLF→LF, trim, derive visible plain text
  (strip markdown headings/list/emphasis/code delimiters, keeping link labels
  and URLs), then classify in this order:
  1. `empty`: no visible letter/number/CJK code point remains (blank,
     whitespace, markdown punctuation only, or empty `change_highlights`).
  2. `bare_url_only`: at least one `http(s)://` URL is present and removing all
     URLs plus allowed separators (`[\s,;|·、，。:：\-—/()\[\]<>*_`]+`) leaves
     nothing.
  3. `diff_stats_only`: the entire trimmed/normalized string consists only of
     diff-stat tokens and allowed separators; the closed token set is
     `\+\d+`, `-\d+`,
     `\d+\s+files?\s+(?:changed|added|deleted|modified|renamed)`,
     `\d+\s+lines?\s+(?:changed|added|deleted|modified|inserted|removed)`,
     `\d+\s+insertions?\s*\(\+\)`, `\d+\s+deletions?\s*\(-\)`,
     `\d+\s+insertions?(?!\s*\()`, `\d+\s+deletions?(?!\s*\()`;
     at least one token must match and no prose/token outside the allowed set
     may remain (covers bare `12 lines changed` and
     `12 insertions, 3 deletions` as well as `+N -M`, `N files changed`, and
     parenthesized insertions/deletions).
  4. `trivial_text`: visible plain text has ≤ 4 Unicode code points (after
     stripping whitespace/markdown punctuation) OR the lowercased,
     whitespace-collapsed, punctuation-stripped form is in the closed
     placeholder set `n/a, na, tbd, todo, none, null, ok, lgtm, done, fix,
     update, wip, 同上, 无, 略, 看diff, see diff, ...`.
  Otherwise no warning.
- False-positive safeguards: full-content matching only for
  `bare_url_only`/`diff_stats_only` (any prose alongside a URL or diff stat
  prevents the trigger); meaningful short CJK prose of 5+ visible characters is
  not trivial; fenced code, headings, lists, and file/module names count as
  visible content; for `change_highlights`, the detector joins each entry as
  `module：summary` (entries separated by `\n`) and NEVER includes the optional
  `files` metadata in signal scoring; the detector never blocks compilation,
  rendering, CLI exit 0, or MCP `ok:true`.
- Warning shape (all keys already in `L4_WARNING_WHITELIST`):
  `{ code: 'LOW_SIGNAL_SUMMARY', reason: 'empty'|'bare_url_only'|
  'diff_stats_only'|'trivial_text', field, message, suggestion }`. Emit one
  warning per supplied low-signal field, in canonical field order, through the
  existing `guardWarnings` → `sanitizeL4Warnings` path.
- Propagation: compile results (`warnings[]` on sync/async/registry compile);
  CLI dry-run JSON (`result.warnings`); CLI live JSON MUST merge compiled
  warnings into the outward result (fixing the current live gap in
  `src/decision-send.mjs`, where only dry-run copies `compiled.warnings`);
  CLI non-JSON human mode writes one sanitized `[warn] LOW_SIGNAL_SUMMARY: ...`
  line to stderr while still sending; MCP dry-run and live responses include
  `warnings[]` with compiled warnings prepended/preserved. Existing
  `FEED_SUPPRESSED`/`FEED_COALESCED` envelopes stay unchanged.

**Consequences.** Valid callers (including minimal existing inputs) see zero
new warnings. Low-signal callers get actionable structured warnings on every
surface without breaking delivery or callers that check `ok:true`.

## ADR-W35-006 — Semantic header `intent` mapped via `ImCapabilityProfile`

**Context.** `agent-lark-reply --template <color>` exposes raw color names;
decision cards derive color from `kind`/`urgency` (`headerTemplateFor`) and
templates from status (`prReviewHeaderTemplate`). There is no semantic
intent vocabulary, no profile-driven mapping, and no precedence contract.

**Decision.**

- Add profile field `intent_header_templates` to `ImCapabilityProfile`
  (`src/im-capability.mjs`): plain object with exactly keys `success`, `info`,
  `warning`, `error`; each value must be one of the 12 official Card 2.0 header
  templates (`REPLY_HEADER_TEMPLATES`: `blue, wathet, turquoise, green,
  yellow, orange, red, carmine, violet, purple, indigo, grey`). Invalid shape
  or unknown color fails closed at profile creation. Default
  `FEISHU_CARD_V2_PROFILE.intent_header_templates` is frozen as
  `{ success: 'green', info: 'blue', warning: 'orange', error: 'red' }`.
- Export `INTENT_KINDS = ['success', 'info', 'warning', 'error']` and pure
  `headerTemplateForIntent(intent, profile = FEISHU_CARD_V2_PROFILE)`:
  returns the mapped color; any non-string or value outside `INTENT_KINDS`
  fails closed (`RangeError` with code `INVALID_INTENT`, path/shape
  deterministic). CLI/MCP map invalid intent to usage error exit 2 /
  `INVALID_TOOL_ARGUMENTS` before any I/O.
- Surfaces:
  - CLI `agent-lark-reply`: add `--intent <success|info|warning|error>`
    (card format only; rejected with `--format text`; rejected with
    `--no-header`, mirroring `--no-header` + `--template`). Precedence:
    explicit `--intent` > explicit raw `--template`/`headerTemplate` > default
    `blue`. If both `--intent` and `--template` are given and the explicit
    color equals the mapped color, they agree (use mapped color, no warning).
    If they disagree, `--intent` wins; the raw template is ignored and a
    structured `INTENT_OVERRIDES_HEADER_TEMPLATE` warning is surfaced through
    the reply result `warnings[]` (never silently honoring raw color).
    Interaction with `UX-004` (`resolveCardHeader`): intent never supplies or
    changes a title. Title resolution remains explicit `--title` → promoted
    leading ATX heading → never-block fallback (`IMPLICIT_TITLE_FALLBACK`
    warning) unless `--strict` (fail-closed `MISSING_CARD_TITLE`); a header
    with the mapped intent color is always present for card format unless
    `--no-header` (which rejects `--intent`). Multi-chunk cards carry the
    mapped color on every chunk; `headerSource` values are unchanged.
  - Programmatic reply API (backward-compatible return type):
    `buildCardContent(markdown, options)` keeps returning the Card 2.0 JSON
    string (`@returns {string}`), accepts `intent`, and applies the same
    precedence/color rules; invalid intent throws `RangeError`
    (`INVALID_INTENT`). A new exported sibling helper
    `buildCardContentWithMeta(markdown, options)` returns
    `{ content, warnings }` with `content` byte-identical to
    `buildCardContent`'s string and `warnings` carrying
    `INTENT_OVERRIDES_HEADER_TEMPLATE` on conflict; `buildCardContent` delegates
    to it and returns `.content`. `buildReplyPayloads({ intent, ... })`
    exposes warnings on its existing `payloads.warnings` array property, and
    `deliverReply({ intent, ... })` exposes them in `result.warnings[]`;
    absent `intent` preserves every existing payload/return field.
  - Decision card API: `renderDecisionCard(request, { notice, intent })`,
    `sendDecisionRequest({ ..., intent })`, and
    `createFeishuChannel().sendDecisionCard({ ..., intent })` accept optional
    `intent`; when present it overrides `headerTemplateFor`/template-derived
    color; when absent, existing colors are byte-identical. Error modes are
    deterministic: `headerTemplateForIntent` and `renderDecisionCard` throw
    `RangeError` (`code: 'INVALID_INTENT'`); `sendDecisionRequest` returns
    `{ ok:false, error:{ code:'INVALID_INTENT', message } }` in step 1 before
    feed-dedup/Store preflight/render/send/persist/readback (consistent with
    `INVALID_ALLOWED_APPROVERS`), and `createFeishuChannel().sendDecisionCard`
    returns that result; CLI/MCP pre-validate to exit 2 /
    `INVALID_TOOL_ARGUMENTS` before calling it. Because
    `sendDecisionRequest` may re-render after `allowed_approvers` attach, the
    intent override MUST be applied to that re-render as well (and to a
    prebuilt template card after clone) so the final sent card always carries
    the mapped color. Intent is presentation-only and is not added to the
    persisted `DecisionRequest` or `HitlRequestStore` record.
  - CLI `agent-lark-send`: add `--intent` (value flag, same enum, validated at
    parse time exit 2). `--template` remains a template name and is never a
    raw color or conflict; intent overrides compiled/raw card header color;
    intent absent preserves template/request-derived color byte-identically.
    Works for `--request` raw, `--template` compiled, `--dry-run`, and live
    sends. Does not change lifecycle/status/outbox modes.
  - MCP `send_decision_card`: add one additive optional property
    `intent` (`enum: ['success','info','warning','error']`); schema property
    count 10 → 11; invalid/extra type returns `INVALID_TOOL_ARGUMENTS` before
    compile/channel/store/disk effects. Applies to dry-run preview and live
    send (including post-`allowed_approvers` re-render and template cards);
    absent preserves existing headers. No new MCP tool (count stays 14).

**Consequences.** Callers express semantic tone instead of raw colors; the
profile remains the single mapping authority; existing raw `--template` and
template-colored cards keep working. Tests lock validation, precedence,
warnings, UX-004 fallback, and MCP schema count.

## ADR-W35-007 — Option `recommended` first-wins highlight and `allow_input: false` parity

**Context.** Omitted `allow_input` already normalizes to `false`
(`src/hitl-protocol.mjs:714`) and all templates default it to `false`, but
there is no option-level `recommended` field; recommendation is only implicit
through template defaults / `style: 'primary'`. The Wave 3.5 contract requires
consistent default `allow_input: false` across CLI/API/MCP and deterministic
handling of `recommended: true`.

**Decision.**

- `allow_input`: lock `false` as the default on every surface — raw
  `validateDecisionRequest`/`normalizeDecisionRequest`, CLI `--request` and
  `--template`, all eight built-in templates, external templates, programmatic
  `sendDecisionRequest`, Feishu channel, MCP `send_decision_card` (input/
  request raw or compiled). Omitted → normalized `allow_input: false` and no
  rendered `input`/`form`; explicit `allow_input: true` MUST be preserved and
  renders the approval remark form (`controlsFor`); explicit non-boolean
  fails closed with `INVALID_TYPE`; no surface may coerce `true` → `false` or
  `false` → `true`, reorder options, or rewrite explicit option styles.
- Option schema: add `recommended?: boolean` to `OPTION_FIELDS`
  (`src/hitl-protocol.mjs:59`). Non-boolean fails closed (`INVALID_TYPE` at
  `$.options[i].recommended`). Normalized options preserve `recommended: true`
  only when true; `false`/omitted is equivalently absent (legacy normalized
  payloads unchanged). Add `recommended` to every built-in template option
  JSON schema and to external-template `OPTION_ALLOWED_KEYS`
  (`src/templates/external-template.mjs:119`); external template option
  payload stays forbidden as today.
- Render-time recommendation: scan normalized options in input order; the
  FIRST option with `recommended === true` is the single recommended option
  and its effective button style is forced to `'primary'` (including when it
  declared another style). Later `recommended: true` options are ignored for
  highlighting and keep their declared style (or `'default'` per protocol
  normalization). If no option has `recommended: true`, legacy behavior is
  unchanged (declared styles and template defaults such as `approve`/
  `approve_merge` remain primary; `row_split` star marker follows effective
  style). Options are never reordered; stored/normalized `id`, `label`,
  `payload`, `description`, `button_label` are untouched.

**Consequences.** Recommendation is explicit and deterministic; legacy
callers without `recommended` keep existing styles; all surfaces agree on
`allow_input` default and opt-in semantics.

## ADR-W35-008 — Mobile button copy attenuation with callback integrity

**Context.** `resolveButtonLayoutMode` (`src/hitl-card.mjs:124`) already
sends any option with a non-empty `description` or a label wider than
`MOBILE_BUTTON_MAX_VISUAL_WIDTH = 28` visual units into `row_split`, where the
left column carries full markdown (`**① label**\n description`) and the right
button uses `button_label` or `⭐ 选 ①`/`选 ①`. One gap remains: an explicit
`button_label` up to 32 characters (valid protocol limit) is rendered verbatim
even when it exceeds 28 visual units, risking mobile ellipsis/clipping.

**Decision.**

- The attenuation threshold is the existing deterministic
  `MOBILE_BUTTON_MAX_VISUAL_WIDTH = 28` visual units measured by
  `measureVisualWidth` (ASCII printable ≤ `0x7F` = 1 unit; all other code
  points including CJK/emoji = 2 units). Boundary: width `28` is NOT
  attenuated; width `29` IS attenuated. Layout tier selection
  (`row_split`/`horizontal`/`vertical`) is unchanged.
- When `row_split` is selected (any option description non-empty or any label
  width > 28): the structured body column keeps the full option label and full
  description in input order (existing per-option left markdown/column_set
  shape preserved: `**① {label}**\n{description}` when description exists,
  else `**①** {label}`); button text contains ONLY the concise label.
- Button text precedence per option:
  1. explicit `button_label` iff `measureVisualWidth(button_label) <= 28`;
  2. otherwise deterministic short label: `⭐ 选 {ordinal}` when the option's
     effective style is `primary` (including `recommended` highlight), else
     `选 {ordinal}`; ordinals are `①②③④` for indexes 0–3 (buttons exist for at
     most 4 options; `> 4` single-choice uses `select_static`).
  Protocol validation of `button_label` stays unchanged (non-blank trimmed
  ≤ 32 characters); over-wide labels are attenuated at render time, not
  rejected, preserving existing protocol acceptance.
- Callback integrity (non-negotiable): attenuation changes only visible button
  text. The button `value` and `behaviors[0].value` remain
  `{ protocol: 'agent_hitl_v1', request_id, choice_id: option.id, source_bot,
  ...optional item_id/goal_id/subject_revision }` with the original option
  `id`; stored options retain original `id`/`payload`/`label`/`description`/
  `button_label`; callback resolution still returns the original option and
  `choice_payload` (`src/hitl-callback.mjs:886`). No label text is ever placed
  into `choice_id` or `value`.

**Consequences.** Every button rendered for long labels stays concise on
mobile; full context remains in the body; callbacks and persisted requests are
unchanged. Existing row_split snapshots remain compatible except
over-width `button_label` now deterministically falls back to the short label.

## ADR-W35-009 — Canonical Store resolution and live-send readback verification

**Context.** `resolveHitlStorePath` (`src/config.mjs:253`) defines the
canonical precedence, but `src/decision-send.mjs:66` keeps a duplicate default,
MCP layers `resolveStorePath` (`src/mcp-server.mjs:1011`), and `startBridge`
takes `config.hitlStorePath ?? null` (`src/bridge.mjs:1026`). Live
`sendDecisionRequest` (`src/decision-send.mjs`) persists after the Feishu call
with no readback; on persist throw it returns `{ok:false, persisted:false,
error:{code:'STORE_PERSIST_FAILED'}}` without locking an orphan card.

**Decision.**

- **Single resolver.** `resolveHitlStorePath` (existing export; credential-
  free, read-only, never creates files/dirs) is the sole resolution contract
  for `agent-lark-send`, MCP tools, `loadConfig`/bridge, and programmatic
  `sendDecisionRequest`. Precedence is frozen:
  `explicit path (CLI --store / MCP store_path / serverOptions.storePath /
  programmatic storePath) > AGENT_HITL_STORE > FEISHU_HITL_STORE >
  <packageRoot>/.runtime/hitl-requests.json`.
  Env-file resolution stays the existing unified order: explicit
  `--env-file`/`envFile` (must exist) > `AGENT_ENV_FILE` > `FEISHU_ENV_FILE` >
  `FEISHU_BRIDGE_ENV_FILE` > `<cwd>/.env` > `<packageRoot>/.env`; non-empty
  process environment values override file values; blank/whitespace values are
  ignored; relative store paths resolve against `cwd`/`baseCwd` at call time.
  `DEFAULT_STORE_PATH` becomes a derived view of the canonical default (no
  independent literal), and MCP `store_path` descriptions document the
  precedence. Bridge constructs its store from the canonical
  `config.hitlStorePath` (or resolves via the canonical resolver when absent),
  not an independent null default.
- **Preflight.** After the feed-dedup decision and before any render or Feishu
  call on a live send, resolve the target store path; if resolution fails or
  yields a blank path, return structured
  `{ ok:false, error:{ code:'STORE_PATH_UNRESOLVED', message } }` and do not
  render, send, persist, or read back. Feed-dedup runs strictly before this
  preflight: a suppressed/coalesced decision returns `ok:true` + `FEED_*`
  warning without resolving the Store or reporting `STORE_PATH_UNRESOLVED`.
- **Live send order.** (1) validate request/allowed_approvers; (2) feed-dedup
  decision (suppress/coalesce returns `ok:true` + warning with no send, no
  store write, no readback); (3) resolve Store path preflight; (4) render
  card (honoring intent); (5) `client.im.message.create`; (6) validate
  `message_id`; (7) `registerAndSupersede(request, { message_id, chat_id,
  created_at }, { now, reason })`; (8) **post-write readback** against the
  target Store; (9) patch superseded cards; (10) record `decision_sent` audit;
  (11) return `{ ok:true, request_id, message_id, card_schema:'2.0', ... }`.
- **Readback.** Open a fresh store handle to the same target path (new
  `HitlRequestStore({ filePath: storePath, now })` for file-backed stores so
  the read proves the durable path; an injected store seam may be used only by
  programmatic tests for in-memory targets) and read the record via
  `get(request_id)` / `getStatus(request_id)`. The existing store record
  (`src/hitl-store.mjs`) exposes top-level `record.request_id` and nested
  `record.request` (a `structuredClone` of the sent request). Readback MUST
  verify: `record exists`; `status === 'pending'`; `message_id ===`
  Feishu-returned `message_id`; `chat_id === chatId`;
  `record.request_id === outboundRequest.request_id` AND
  `record.request?.request_id === outboundRequest.request_id`. Any throw,
  missing record, or mismatched field is a readback failure.
- **Failure envelopes (never success).**
  - Persist throw → `{ ok:false, request_id, message_id, chat_id,
    persisted:false, delivery:'orphan', error:{ code:'STORE_PERSIST_FAILED',
    message } }`.
  - Readback failure → `{ ok:false, request_id, message_id, chat_id,
    persisted:false, delivery:'orphan', error:{ code:'STORE_READBACK_FAILED',
    message, reason } }` where `reason` is `read_error | missing_record |
    status_mismatch | message_id_mismatch | chat_id_mismatch |
    request_id_mismatch`.
  - In both failure cases: perform a best-effort orphan-card invalidation patch
    using `patchDecisionCard` + `renderInvalidatedDecisionCard` (reason
    `决策状态写入校验失败`); record `orphan_card_patched: boolean` and, on
    failure, sanitized `orphan_patch_error`. **Even when the orphan patch
    succeeds, the result MUST stay `ok:false`** — never report an invalidated
    orphan card as success. Do not patch superseded cards and do not emit a
    `decision_sent` audit success event on failure.
  - CLI: exit 1; `--json` prints the full structured envelope; human mode
    writes a sanitized error (with `request_id`/`message_id`) to stderr and
    never prints `Sent ...`. MCP: return `ok:false`, `code` equal to the error
    code (`STORE_PERSIST_FAILED`/`STORE_READBACK_FAILED`), `request_id`,
    `message_id`, `chat_id`, `persisted:false`, `orphan_card_patched`, and
    sanitized `message`/`orphan_patch_error`; never `ok:true`.
  - Superseded-card patch errors after a successful readback remain non-fatal
    `superseded_patch_errors` exactly as today.

**Consequences.** Any live card that is not verifiably persisted is reported
as a failure, cannot remain silently clickable (best-effort lock), and exposes
enough structured fields for reconciliation. Existing happy-path results and
feed-suppression/dry-run behavior are unchanged.

## ADR-W35-010 — Verification, contract hash, and PR evidence discipline

**Context.** Phase 0 PRs in this repository require reproducible gates and an
evidence ledger without self-referential commit/PR identifiers.

**Decision.** Before opening the PR, run from the isolated worktree and record
actual outputs in `05-evidence.md` and the worker report: `TZ=UTC npm test`,
`TZ=Asia/Shanghai npm test`, `npm run check:docs-onboarding`,
`npm run check:leaks`, `npm pack --dry-run --json` (confirm version `0.9.2`
and zero `specs/` entries), the portable contract verifier
(`contract-spec verify --contract
specs/features/wave3-5-card-fidelity-and-store-readback/04-contract.md
--json` from the installed `loopx-flow` package, requiring `ok:true`,
`allowed_write_scopes_declared:true`, `errors:[]`), a
`loopx-flow`/`loopx` availability check, and
`git diff --name-only origin/main...HEAD` confirming exactly the six capsule
files. `05-evidence.md` records the SHA-256 of `04-contract.md` after all
contract text is frozen. PR URL and final HEAD SHA are reported through the
coordinator handoff rather than embedded self-referentially. The PR is opened
Ready (not draft) and is never merged by the worker.

**Consequences.** Gate 1 reviewers see reproducible evidence tied to the exact
contract hash; any later implementation PR must carry its own gates against
this frozen contract.

## ADR-W35-011 — UX-008 table auto column-width damping, floor/cap, and mixed-budget closure

**Context.** Item 6 (`UX-008`) is an owner-approved scope addition to Wave 3.5
on 2026-12-21; it invalidates the prior Gate 1 card and requires fresh Gate 1
approval. In the `v0.9.2` baseline, `resolveColumnWidths`
(`src/table-card.mjs:850-914`) preserves explicit `width` strings, reserves
valid explicit `%` widths capped at `99`, and splits the remaining budget
among auto columns using raw linear weights
`Math.max(1, maxVisualWidthForColumn(column, rows))` with no damping, no
column-count-aware bounds, and no mixed-budget under/over-cap closure. That
renders a 3-column check table with max visual widths `25:6:100` as roughly
`19%:5%:76%` (narrow status column unreadably small) and a 5-column review
matrix with `28:2:2:2:4` as roughly `74%:5%:5%:5%:11%` (category column
over-wide). Existing exact auto-width assertions live in
`test/table-card.test.mjs` (`:529-627`); no other existing test asserts exact
auto table percentages. The baseline `resolveTableLayoutMode`/profile limits
and cell measurement stay valid and are not changed by UX-008.

**Decision.**

- **Surface.** Only `resolveColumnWidths` (and its JSDoc) in
  `src/table-card.mjs` changes for UX-008; layout tiers/selection, table
  validation, renderers, exports, `FEISHU_CARD_V2_PROFILE` limits, and all
  other modules are untouched. Explicit `width` strings are always returned
  verbatim, preserving baseline non-percentage widths (e.g. `120px`) and
  explicit `%` values (including overflow).
- **Column-count bounds use total table column count `N = spec.columns.length`
  consistently** (never auto count `A`). Nominal `[floor F_N, cap C_N]`:
  `N=1 → [100,100]`(full auto budget), `N=2 → [20,80]`, `N=3 → [16,58]`,
  `N=4 → [14,55]`, `N=5 → [12,52]`, and for custom profiles `N>5 → [1,100]`.
  `N` is frozen across `01-decisions.md`, `02-design.md`, and
  `04-contract.md`; explicit columns do not participate in auto weighting or
  rounding, but do count toward `N` for bound lookup.
- **Budget.** Let `A` be the count of columns with `width === undefined`, `E`
  the sum of explicit widths matching `/^(\d{1,3})%$/` whose integer value is
  `1..100`, `R = Math.min(99, E)`, and `B = Math.max(A, 100 - R)`. Non-`%`
  explicit strings (and any non-reserving percent string) do not reduce `B`.
  Because `B ≥ A ≥ 1` and `B ≤ max(A, 100)`, every auto column can receive at
  least `1%` and the final integer auto percentages sum strictly to `B`.
  Explicit widths remain verbatim even when their sum exceeds `100%`; in that
  legacy overflow case `B = A` and auto columns receive `1%` each (preserving
  the baseline `60% + 60% + auto → 1%` behavior).
- **Weight.** For each auto column:
  `effectiveVisualWidth = Math.max(1, maxVisualWidthForColumn(column, rows))`;
  `clampedVisualWidth = Math.min(effectiveVisualWidth, 48)`;
  `weight = Math.pow(clampedVisualWidth, 0.65)`. A `maxVisualWidth <= 0`,
  empty column, or missing/empty cell text therefore clamps to effective
  width `1` and weight `1` (`1^0.65 = 1`), never `0`, `NaN`, or negative.
  Explicit columns are never weighted or damped.
- **Effective bounds and mixed explicit/auto closure.**
  `floorEff = Math.min(F_N, B / A)` and
  `capEff = Math.max(C_N, B / A)`.
  - Nominal feasible range (`F_N*A ≤ B ≤ C_N*A`): `floorEff = F_N`,
    `capEff = C_N`; auto shares solve bounded proportional water-filling.
  - Tight auto budget (`B < F_N*A`, e.g. explicit columns consume budget so
    the aggregate floor cannot be met): `floorEff = B/A < F_N`, and every
    auto column gets fractional share `B/A` (equal split; no deadlock since
    `B ≥ A` so `B/A ≥ 1`). Integer rounding yields `floor(B/A)` or
    `ceil(B/A)`.
  - Forced over cap (`B > C_N*A`): under the frozen bounds this branch is
    reachable only at `A = 1` (because `C_N >= 52`, and for `A >= 2`,
    `C_N*A >= 52A > max(A, 100) >= B`); e.g. `N=5`, four explicit `1%`
    columns plus one auto column gives `B=96 > 52`. `capEff = B/A > C_N`, and
    every auto column gets fractional share `B/A` (equal split; integer
    rounding gives `floor`/`ceil`). This is the unique allocation summing to
    `B` under the raised effective cap.
  - In both forced branches, the first `B mod A` auto columns in input order
    receive `ceil(B/A)` and the rest receive `floor(B/A)` via the deterministic
    remainder tie rule. No `0%`, negative, or deadlock is possible; `A > 1`
    forced closure is exercised by the reachable tight-budget branch, not by
    the unreachable `A > 1` over-cap case.
- **Bounded water-filling and integer rounding.** In the nominal feasible
  range (endpoints `B = F_N*A` or `B = C_N*A` fix all auto shares at that
  bound), compute the unique fractional allocation
  `share_i = clamp(λ * weight_i, floorEff, capEff)` with `λ ≥ 0` such that
  `Σ share_i = B`; clamp is `min(capEff, max(floorEff, value))`.
  Implementation uses deterministic bisection over `λ ∈ [0, 100]` for 100
  iterations (sufficient because `weight ≥ 1` and `capEff ≤ 100`), then
  applies any tiny residual to the lowest-index strictly interior share; an
  exact piecewise-equivalent solver is allowed only if it produces identical
  shares. Integer conversion is largest remainder: `base_i = floor(share_i)`,
  `remainder_i = share_i - base_i`, `deficit = B - Σ base_i`; sort auto
  columns by `remainder_i` descending, then input column index ascending;
  increment the first `deficit` entries by `1`. Each resulting integer is
  `1..100`; the auto percentages sum strictly to `B`; when nominal bounds
  apply, every integer lies within `[F_N, C_N]`; no auto column is ever
  negative or `0%`.
- **Locked regression tests.** `test/table-card.test.mjs` is the only
  existing test file added to Allowed Write Scope alongside
  `src/table-card.mjs`. It must update the baseline four-column `nativeSpec`
  exact auto percentages from `['37%','25%','19%','19%']` to the UX-008
  deterministic `['33%','25%','21%','21%']`, while leaving explicit-width
  forwarding tests unchanged. New tests lock: 3-column check table
  `25:6:100` (every column `16%..58%`, strict sum `100%`; exact fixture
  `['33%','16%','51%']`), 5-column review matrix `28:2:2:2:4` (column 0
  `<= 52%`, within regression range `44%..52%` around the expected
  `44%–48%` band, columns 1–4 each `>= 12%`, strict sum `100%`; exact fixture
  `['50%','12%','12%','12%','14%']`), mixed explicit `%` + auto, tight
  `autoBudget` (`55%` explicit + 4 auto in a 5-column table → auto budget
  `45` split `12/11/11/11` by index tie, sum `45`; and `A=2` tight case:
  3-column table with 1 explicit `80%` + 2 auto → `B=20 < 16*2=32`,
  `['80%','10%','10%']`, strict auto sum `20`), reachable forced over-cap
  only at `A = 1` (`4 × 1%` explicit + 1 auto in a 5-column table → auto
  `96%`; `A > 1` over-cap is mathematically unreachable under the frozen
  bounds), 1/2/4-column tables, empty/zero-width columns,
  explicit-only/overflow preservation, and repeated-call determinism. No
  other test file asserts exact auto table percentages.
- **Documentation and compatibility.** T8 updates column-width wording in
  `docs/protocol.md`, `README.md`, `docs/QUICKSTART.md`,
  `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`, and
  `skills/agent-lark-ui/SKILL.md` to describe damped weights,
  column-count floor/cap, and deterministic rounding. The intentional global
  visual change applies to auto columns of every native table (including
  legacy review blocks); therefore legacy byte-identical guarantees in
  `REQ-W35-004`/`REQ-W35-008` cover block structure, copy, validation,
  warnings, and explicit widths, not old auto percentage numbers.

**Consequences.** Native tables become deterministic and legible across
column counts: narrow status/label columns receive a readable floor, wide
text columns are damped and capped, mixed explicit/auto budgets always close
with strict integer sum and no `0%`/negative/deadlock, and explicit widths
remain byte-for-byte verbatim. Only `src/table-card.mjs` and
`test/table-card.test.mjs` are added to the implementation write scope, and
the previous Gate 1 approval card is invalidated until re-reviewed.
