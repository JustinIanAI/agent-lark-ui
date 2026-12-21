# 02 — Design

This document is the implementation blueprint for the later Wave 3.5
implementation slice (not this Phase 0 PR). It is grounded in `origin/main`
`ec6efb7` (`v0.9.2`). Items 1–5 add optional inputs/behavior; Item 6 (`UX-008`)
is the owner-approved sixth requirement and intentionally changes auto
native-table width allocation globally. The prior Gate 1 card is invalidated;
fresh Gate 1 approval of this revised capsule is required.

## 1. Artifact map and ordering

### 1.1 Phase 0 artifacts (this PR; closed list)

- `specs/features/wave3-5-card-fidelity-and-store-readback/00-context.md`
- `specs/features/wave3-5-card-fidelity-and-store-readback/01-decisions.md`
- `specs/features/wave3-5-card-fidelity-and-store-readback/02-design.md`
- `specs/features/wave3-5-card-fidelity-and-store-readback/03-tasks.md`
- `specs/features/wave3-5-card-fidelity-and-store-readback/04-contract.md`
- `specs/features/wave3-5-card-fidelity-and-store-readback/05-evidence.md`

### 1.2 Implementation slice artifacts (future; closed list in `04-contract.md` §7)

Order and dependency:

1. **T1 — review rounds**: `src/blocks.mjs`, `src/im-capability.mjs`,
   `src/ui-composer.mjs`, `src/templates/pr-review.mjs`, `src/index.mjs`.
2. **T2 — structured details + low-signal warning**:
   `src/templates/pr-review.mjs`, `src/ui-composer.mjs`,
   `src/templates/sanitize.mjs` (if option/field sanitizer keys need
   `recommended`/details), `src/decision-send.mjs` (live CLI warning merge),
   `src/mcp-server.mjs` (verify dry-run/live warning merge).
3. **T3 — intent mapping and surfaces**: `src/im-capability.mjs`,
   `src/reply.mjs`, `src/hitl-card.mjs`, `src/decision-send.mjs`,
   `src/channels/feishu.mjs`, `src/mcp-server.mjs`, `src/index.mjs`.
4. **T4 — recommended + `allow_input` parity**: `src/hitl-protocol.mjs`,
   `src/hitl-card.mjs`, `src/templates/external-template.mjs`,
   all eight built-in template modules (`pr-review`, `contract-change`,
   `tech-decision`, `execution-blocked`, `info-request`,
   `resource-coordination`, `risk-authorization`, `release-approval`),
   `src/templates/sanitize.mjs` (if needed), `src/index.mjs`.
5. **T5 — button copy attenuation**: `src/hitl-card.mjs` (can share T4
   changes; `button_label` visual-width attenuation and tests).
6. **T6 — canonical Store resolution**: `src/config.mjs`,
   `src/decision-send.mjs`, `src/mcp-server.mjs`, `src/bridge.mjs`,
   `src/channels/feishu.mjs`, `src/index.mjs`.
7. **T7 — readback + orphan failure semantics**: `src/decision-send.mjs`,
   `src/channels/feishu.mjs`, `src/mcp-server.mjs`.
8. **T8 — docs, skill, derived snapshots**: `docs/protocol.md`, `README.md`,
   `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`,
   `docs/AGENT-ONBOARDING.md`, `skills/agent-lark-ui/SKILL.md`,
   `skills/agent-lark-ui/references/blocks-schema.json`,
   `skills/agent-lark-ui/references/pr-review.json`,
   `skills/agent-lark-ui/references/contract-change.json`,
   `skills/agent-lark-ui/references/tech-decision.json`,
   `skills/agent-lark-ui/references/execution-blocked.json`,
   `skills/agent-lark-ui/references/info-request.json`,
   `skills/agent-lark-ui/references/resource-coordination.json`,
   `skills/agent-lark-ui/references/risk-authorization.json`,
   `skills/agent-lark-ui/references/release-approval.json`.
9. **T10 — UX-008 table column-width damping + floor/cap**:
   `src/table-card.mjs` (`resolveColumnWidths` and JSDoc only),
   `test/table-card.test.mjs` (update exact auto percentage expectation and
   add UX-008 regressions).
10. **T9 — tests and full gates** (enumerated in `04-contract.md` §7).

Dependency rule: T1, T2, T4, T5, T6, and T10 are independent feature groups
and may be implemented in parallel branches only if each sub-PR keeps gates
green; the default single implementation PR lands them in T1 → T2 → T3 → T4 →
T5 → T6 → T7 → T10 → T8 → T9 order. T7 depends on T6 (canonical resolver).
T10 is independent of T1–T7 except the 5-column review-matrix width
assertions and shared docs; T8 depends on T1–T7 plus T10; T9 runs last. No
implementation begins before fresh Gate 1 approval.

---

## 2. `review_rounds[]` aggregation and native matrix (REQ-W35-001..004)

### 2.1 Input contract (top-level `pr-review` field)

Add `review_rounds` to `TOP_LEVEL_FIELDS` (`src/templates/pr-review.mjs:93`)
and to the generated `PR_REVIEW_JSON_SCHEMA` (`pr-review.json` snapshot).
Absent/null → legacy path (no `review_round_matrix` block). Present must be a
dense array of 1–4 plain objects; each object has ONLY these seven keys (all
required):

| Key | Type | Constraints |
| --- | --- | --- |
| `round` | integer | `1..999`, unique within the array; aggregation sorts ascending |
| `verdict` | string | one of `PR_REVIEW_STATES`: `approved`, `changes_requested`, `commented`, `pending` |
| `p0` | integer | `0..1_000_000` (discovered this round, P0) |
| `p1` | integer | `0..1_000_000` (discovered this round, P1) |
| `p2` | integer | `0..1_000_000` (discovered this round, P2) |
| `resolved` | object | exactly `{ p0, p1, p2 }`, each integer `0..1_000_000`; resolved this round by severity |
| `url` | string | required; trimmed; `http://` or `https://`; ≤ 2000 chars; no whitespace/control or `[\s()[\]<>`\\]` |

Validation errors are structured `pr-review` template errors (`code` +
`field` + `why` + `hint`, sanitized):
- `INVALID_TYPE` — non-object, non-array, scalar `resolved`, non-integer
  fields, sparse array holes, non-string `url`/`verdict`.
- `UNKNOWN_FIELD` — any key outside the seven, or outside `{p0,p1,p2}` inside
  `resolved`.
- `INVALID_LENGTH` — empty array, > 4 rounds, missing required key.
- `DUPLICATE_ROUND` — duplicate `round` value.
- `INVALID_VERDICT` — verdict outside `PR_REVIEW_STATES`.
- `INVALID_COUNT` — integer out of range or negative.
- `INVALID_URL` — URL fails the URL constraints.
- `RESOLVED_EXCEEDS_DISCOVERED` — for any ascending prefix `k` and severity
  `s`, cumulative resolved `> cumulative discovered`.
- `CONFLICTING_REVIEW_EVIDENCE` — both `review_rounds` and
  `review_bug_matrix` are supplied non-null.

All errors are returned before output validation completes (same self-healing
pipeline as existing slots). The input is scrubbed of secrets by
`sanitizeInput`; new string fields (`url`) also receive URL sanitization via
`sanitizeTemplateUrl`.

### 2.2 Deterministic aggregator (`aggregateReviewRounds`)

Pure helper (exported from `src/blocks.mjs` for rendering and tests; template
may use `validateBlocks` + renderer or import the same helper):

```js
const sorted = [...rounds].sort((a, b) => a.round - b.round);
const D = { p0: 0, p1: 0, p2: 0 }; // cumulative discovered
const R = { p0: 0, p1: 0, p2: 0 }; // cumulative resolved
const rows = [];
for (const r of sorted) {
  const nextD = { p0: D.p0 + r.p0, p1: D.p1 + r.p1, p2: D.p2 + r.p2 };
  const nextR = { p0: R.p0 + r.resolved.p0, p1: R.p1 + r.resolved.p1, p2: R.p2 + r.resolved.p2 };
  for (const s of ['p0', 'p1', 'p2']) {
    if (nextR[s] > nextD[s]) throw resolvedExceedsDiscovered(r.round, s);
  }
  rows.push(
    { category: `第 ${r.round} 轮发现`, p0: r.p0, p1: r.p1, p2: r.p2, total: r.p0 + r.p1 + r.p2 },
    { category: `第 ${r.round} 轮已解决`, p0: r.resolved.p0, p1: r.resolved.p1, p2: r.resolved.p2, total: r.resolved.p0 + r.resolved.p1 + r.resolved.p2 },
  );
  Object.assign(D, nextD);
  Object.assign(R, nextR);
}
const remaining = {
  p0: D.p0 - R.p0,
  p1: D.p1 - R.p1,
  p2: D.p2 - R.p2,
  total: (D.p0 - R.p0) + (D.p1 - R.p1) + (D.p2 - R.p2),
};
rows.push({ category: '最终剩余', p0: remaining.p0, p1: remaining.p1, p2: remaining.p2, total: remaining.total });
const cumulativeDiscovered = { ...D, total: D.p0 + D.p1 + D.p2 };
const cumulativeResolved = { ...R, total: R.p0 + R.p1 + R.p2 };
```

Output object:

```
{
  roundCount,
  rounds: [{ round, verdict, url, discovered:{p0,p1,p2,total}, resolved:{p0,p1,p2,total} }],
  cumulativeDiscovered: { p0, p1, p2, total },   // sums of all discovered rows
  cumulativeResolved:   { p0, p1, p2, total },   // sums of all resolved rows
  remaining:            { p0, p1, p2, total },   // terminal remaining row
  rows: [ ...discovered rows and resolved rows interleaved per round..., terminalRow ], // each { category, p0, p1, p2, total }
  summaryText
}
```

`summaryText` (single markdown line; no emoji/backticks required):

```
**评审轮次汇总**：共 {roundCount} 轮；累计发现 P0 {D0} / P1 {D1} / P2 {D2}（合计 {DT}）；累计已解决 P0 {R0} / P1 {R1} / P2 {R2}（合计 {RT}）；最终剩余 P0 {M0} / P1 {M1} / P2 {M2}（合计 {MT}）。
```

Numeric equality requirement: for every generated card, each number in
`summaryText` must equal the corresponding column sum of the table rows:
- `累计发现 P0/P1/P2` = sum of P0/P1/P2 cells over all `第 n 轮发现` rows;
- `合计 {DT}` = sum of that row's 合计 cells;
- `累计已解决 P0/P1/P2` = sum over all `第 n 轮已解决` rows; `{RT}` = sum of
  their 合计 cells;
- `最终剩余 P0/P1/P2/合计` = the `最终剩余` row cells.

### 2.3 Safe semantic block `review_round_matrix`

Add to `src/blocks.mjs`:
- `BLOCK_TYPES`/allowlist: `review_round_matrix` with allowed fields
  `['type', 'rounds', 'review_links']`.
- Validation in `validateBlocks`: strict same record schema as §2.1 for
  `rounds` (dense 1–4 records; unknown fields rejected; counts/URLs/verdict
  validated; prefix invariant enforced). `review_links` uses the existing
  review-link validation (label ≤ 200, url ≤ 2000; unsafe URL renderer
  behavior unchanged).
- `BLOCKS_SCHEMA` definition with `additionalProperties: false`, `rounds`
  required, `resolved` object required with `p0/p1/p2`, `url` pattern/format.
- `FEISHU_CARD_V2_PROFILE.allowed_block_types`: append `review_round_matrix`.
- `src/ui-composer.mjs`: `reviewRoundMatrixBlock(input)` returns
  `{ type:'review_round_matrix', rounds: input.reviewRounds, review_links? }`
  when rounds are present; `reviewBugMatrixBlock` and `reviewRoundMatrixBlock`
  are mutually exclusive (validated at template input); both occupy the same
  `layoutHint === 'detailed'` slot after `metric_row` and before evidence.
- `renderBlock` case `review_round_matrix` returns
  `renderReviewRoundMatrix(block, profile, warnings)`.

Renderer output elements in order:
1. `{ tag: 'markdown', content: summaryText }` (from aggregator).
2. Table element(s) produced by existing `renderTableElements` (native Card
   2.0 `table` under the default profile; deterministic resolved fallback
   under an undersized custom profile per the guarantee below):
   - `columns`: `[{name:'category', display_name:'缺陷类别', data_type:'text'},
     {name:'p0', display_name:'P0', data_type:'number'},
     {name:'p1', display_name:'P1', data_type:'number'},
     {name:'p2', display_name:'P2', data_type:'number'},
     {name:'total', display_name:'合计', data_type:'number'}]`
   - `rows`: one `第 n 轮发现`, one `第 n 轮已解决` per ascending round, then
     `最终剩余`; every row's `total` equals `p0+p1+p2`.
   - `page_size`: `rows.length` (3–9; ≥ rowCount, ≤ 10).
   - `row_height`: `'low'`.
   - `mode`: omitted (`auto`).
   - Determinism/native guarantee: every cell is either a short bounded label
     (`第 999 轮已解决` max width ≪ 120 visual units; no newline/fence) or a
     number. The renderer always delegates layout selection to the existing
     `renderTableElements(tableSpec, { profile, warnings })` and NEVER forces
     `mode`. Under the default profile `resolveTableLayoutMode(tableSpec,
     FEISHU_CARD_V2_PROFILE) === 'native_table'` and the emitted element MUST
     have `tag === 'table'`. Under a custom profile whose
     `native_table_max_cell_visual_width` is less than the widest required
     cell (or whose `native_table_max_cell_lines` is below the required cell
     line count), the resolved layout is deterministically `kv_cards`; the
     renderer pushes `{ code:'REVIEW_MATRIX_CELL_WIDTH_EXCEEDED',
     message:'...', suggestion:'...' }` to warnings and emits the existing
     `kv_cards` elements (never a forced `table`, and never a silent
     degradation). A custom profile whose limits still admit every required
     cell resolves to `native_table` / `tag === 'table'`.
3. `{ tag: 'markdown', content: '**评审链接**\n' + lines }` when there is at
   least one round link or legacy review link:
   - Round links: `- [R{round} · {verdict}]({url})` for each ascending round.
   - Legacy `review_links` lines appended in input order using the existing
     safe-URL behavior (`- [label](url)` for http(s), otherwise escaped label
     only + `UNSAFE_REVIEW_LINK_REJECTED` warning).
   - No backticks wrap the markdown link or label.

`renderReviewBugMatrix` (`src/blocks.mjs:848`) is NOT modified; legacy block
structure, copy, validation, warnings, links, and explicit widths stay
identical. Its auto native-table width percentages follow UX-008 (§7,
`REQ-W35-019`), as do all auto native tables.

### 2.4 Template/compile integration

- `validateInternal`: call `validateReviewRounds(input.review_rounds, errors)`
  after `validateReviewBugMatrix`/`validateReviewLinks`; detect mutual
  exclusion; return `reviewRounds` in `prepared` (null when absent).
- `compilePrReview*` exposes no new required result keys; `request`,
  `blocks`, `elements`, `card` remain. When `review_rounds` is present and
  layout hint is `detailed`, `blocks` includes `review_round_matrix` in the
  matrix slot; `compact`/`executive` follow unchanged composer rules.
- `pr-review` schema `review_rounds` description includes a minimal example and
  self-healing hint; `skills/agent-lark-ui/references/pr-review.json` is
  regenerated to match `getSchema()`.
- Compatibility: when `review_rounds` is absent, every existing test/card
  output is unchanged; `review_links` alone still emits
  `REVIEW_LINKS_WITHOUT_MATRIX` exactly as today.

---

## 3. Structured collapsible details and `LOW_SIGNAL_SUMMARY` (REQ-W35-005..008)

### 3.1 Input contract (top-level `pr-review` fields)

Add `plan_summary` and `change_highlights` to `TOP_LEVEL_FIELDS` and schema.

- `plan_summary`: optional string, length ≤ 4000, no control characters
  (`[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]`), CRLF/CR
  normalized to LF by `sanitizeInput` (extend the existing field loop at
  `src/templates/pr-review.mjs:240`). Blank/whitespace-only accepted and
  normalizes to `''` (retained as supplied signal for detector; not rendered).
- `change_highlights`: optional dense array, max 20 plain objects, each:
  - required `module`: string, non-blank after trim, ≤ 200, no control chars;
    may be multi-line syntactically but rendered with whitespace collapsed to
    single spaces;
  - required `summary`: string, non-blank after trim, ≤ 1000, no control
    chars; rendered with whitespace collapsed;
  - optional `files`: dense array, max 20 strings, each non-blank ≤ 500, no
    control chars, must not start with `/`, must not contain a `..` path
    segment (`(^|/)\.\.($|/)`) or backslash (`\\`);
  - unknown fields → `UNKNOWN_FIELD`; wrong types/blank → structured errors
    with hints.
- All errors are structured `INVALID_TEMPLATE_INPUT` (`field`, `code`, `why`,
  `hint`), sanitized through existing `sanitizeDiagnostics`.

### 3.2 Rendering in `evidenceCollapsibleBlocks`

Update `src/ui-composer.mjs:320`:
- Build ordered parts:
  1. if `normalizeMultiline(plan_summary).trim() !== ''`:
     `### 实施计划\n\n{trimmed plan_summary}`;
  2. if `change_highlights` is non-empty: `### 模块变更亮点\n\n` followed by
     one bullet per entry in input order:
     `- **{collapsed module}**：{collapsed summary}` and, when `files` is
     non-empty, append `（文件：{files.join(', ')}）` to the same bullet;
  3. if `diff_summary` non-null: `### Diff 摘要\n\n{diff_summary}` (unchanged);
  4. if `evidence_markdown` non-null: `### 完整证据\n\n{evidence_markdown}`
     (unchanged).
- If parts is empty → return `[]` (no collapsible).
- Title, chunking (`chunkMarkdown`), hard cap
  (`Math.min(chunkLimit, maxMarkdown)` with `maxMarkdown =
  Math.min(profile.max_block_markdown, MAX_BLOCK_MARKDOWN)`), and
  `executiveFoldBlock` inclusion stay unchanged: detailed renders the
  collapsible in its existing slot; executive folds the collapsible under
  `### 证据`; compact retains the existing rule table (summary → metric_row →
  actions).
- Legacy `diff_summary` / `evidence_markdown` are passed through exactly as
  before; a caller supplying only them gets identical card structure, copy,
  warnings, and explicit widths (auto native-table percentages follow UX-008
  §7 if any table is rendered).

### 3.3 `LOW_SIGNAL_SUMMARY` detector (`detectLowSignalSummary`)

Pure deterministic classifier. Inputs: the raw validated fields (before/after
normalization as noted) in canonical order `plan_summary`,
`change_highlights`, `diff_summary`, `evidence_markdown`. Only fields that
were **present** in the input (not `undefined`/`null`) are candidates; a field
that normalizes to empty is still a candidate with reason `empty`.
`verdict_summary`, `pr`, `ci_status`, `review`, `checks`, `risks`,
`review_rounds`, `review_bug_matrix`, `review_links` are never candidates; a
minimal input with no detail fields emits zero `LOW_SIGNAL_SUMMARY` warnings.

Per candidate field obtain `rawText`:
- `plan_summary`: the normalized string;
- `change_highlights`: for each entry format `module：summary` (using the
  normalized `module` and `summary` strings), join entries with `\n`; if the
  array is empty, `rawText = ''`. The optional `files` array is metadata only
  and is NEVER included in `rawText` or signal scoring.
- `diff_summary` / `evidence_markdown`: the normalized string.
(`module` and `summary` must be non-blank per schema.)

Classification pipeline (deterministic):

1. `text = rawText.replace(/\r\n?/g, '\n').trim()`.
2. Compute `visible` = remove markdown syntax characters (`#`, leading list
   markers `- ` / `* ` / `> `, code fences/backticks, emphasis markers `* _ ~`,
   table pipes/separators `|`, link brackets `[]()`), then remove whitespace
   and common punctuation (`,` `，` `。` `.` `;` `；` `:` `：` `!` `！` `?`
   `？` `、` `-` `—` `…` `...`). If `visible` contains no Unicode letter or
   number (`/[\p{L}\p{N}]/u`) → reason `empty`.
3. `bare_url_only`: replace every `https?://[^\s<>()\[\]`]+` in `text` with a
   space; then remove allowed separators `[\s,;|·、，。:：\-—/()\[\]<>*_`]+`;
   if at least one URL matched and the remainder is empty → `bare_url_only`.
4. `diff_stats_only`: define the closed token set (order matters only for
   regex alternation; each is anchored as a full token):
   `\+\d+`, `-\d+`,
   `\d+\s+files?\s+(?:changed|added|deleted|modified|renamed)`,
   `\d+\s+lines?\s+(?:changed|added|deleted|modified|inserted|removed)`,
   `\d+\s+insertions?\s*\(\+\)`, `\d+\s+deletions?\s*\(-\)`,
   `\d+\s+insertions?(?!\s*\()`, `\d+\s+deletions?(?!\s*\()`.
   Let `SEP = [\s,;|·、，。:：()\[\]<>*_—/]+` be the allowed separator class
   (plus optional leading/trailing `SEP`). Match the entire `text` against
   `^(?:SEP)*(?:TOKEN)(?:(?:SEP)*(?:TOKEN))*(?:SEP)*$` where `TOKEN` is one of
   the alternatives above and at least one `TOKEN` matched. This full-string
   match covers bare `+\d+`/`-\d+`, `N files changed`, `N lines changed`,
   `N insertions, M deletions`, `N insertions(+), M deletions(-)`, and other
   standard `git diff --stat` / shortstat variants with no prose or unknown
   tokens remaining → `diff_stats_only`. Any word outside the token set (for
   example `修复登录`) fails the full-string match and is not classified.
5. `trivial_text`: count Unicode code points in `visible`; if ≤ 4 →
   `trivial_text`. Or normalize `text` to lowercase, strip markdown
   punctuation/whitespace collapse, and if it is in the closed placeholder set
   `{ 'n/a','na','tbd','todo','none','null','ok','lgtm','done','fix','update',
   'wip','同上','无','略','看diff','see diff','...' }` → `trivial_text`.
6. Otherwise → not low-signal.

False-positive safeguards (normative):
- Full-content matching only for `bare_url_only` and `diff_stats_only`; prose
  beside a URL/diff stat prevents the classification.
- `visible` requires a letter/number; markdown-only delimiter text is `empty`,
  not a crash.
- Meaningful short CJK prose with ≥ 5 visible code points (e.g.
  `修复登录崩溃`) is not trivial.
- Fenced code blocks with content count as visible content; a multi-line
  evidence body with any prose/heading/checklist is not low-signal.
- Detection never throws and never blocks compile/render/send.

Warning emission: in `compilePrReview` when building `guardWarnings`, for each
candidate field in canonical order that classifies low-signal push:

```
{
  code: 'LOW_SIGNAL_SUMMARY',
  reason: 'empty' | 'bare_url_only' | 'diff_stats_only' | 'trivial_text',
  field: 'plan_summary' | 'change_highlights' | 'diff_summary' | 'evidence_markdown',
  message: 'Summary/detail field "<field>" is low-signal (<reason>); provide concrete plan points and per-module change highlights.',
  suggestion: 'Provide plan_summary and change_highlights[] with human-readable plan points and module-level changes.'
}
```

All keys are in `L4_WARNING_WHITELIST` (`code`, `reason`, `field`, `message`,
`suggestion`); no whitelist expansion. Pass through
`sanitizeL4Warnings` in `buildResult`.

Propagation:
- **Template compile result**: `warnings[]` includes `LOW_SIGNAL_SUMMARY`
  entries on sync (`compilePrReviewInput`), async
  (`compilePrReviewInputAsync`), and registry/template compile; ordering
  preserves existing warning order (existing guard warnings first or
  deterministic concatenation documented by tests; `LOW_SIGNAL_SUMMARY`
  appended after link/matrix guard warnings in canonical field order).
- **CLI `agent-lark-send`**: dry-run JSON already copies
  `compiled.warnings`; live JSON MUST also merge `compiled.warnings` into the
  outward result (prepend compiled warnings before transport warnings, keeping
  `FEED_SUPPRESSED`/`FEED_COALESCED` shapes unchanged). Non-JSON mode writes
  each sanitized `LOW_SIGNAL_SUMMARY` as `[warn] LOW_SIGNAL_SUMMARY: {message}`
  to stderr while still exiting 0 and sending. No new CLI usage/flag.
- **MCP `send_decision_card`**: dry-run preview payload includes
  `warnings` (compiled warnings) and live payload includes compiled warnings
  plus transport warnings (existing merge path at
  `src/mcp-server.mjs:2052`); `ok` stays `true`; error-free valid callers are
  unaffected. `feed_dedup` suppressed/coalesced responses keep their frozen
  envelope and prepend compiled warnings only when present (existing pattern).

---

## 4. Semantic header `intent` (REQ-W35-009..011)

### 4.1 Profile field and helper

In `src/im-capability.mjs`:
- Add `'intent_header_templates'` to `PROFILE_FIELDS`.
- Validate: plain object, exactly keys `success`, `info`, `warning`, `error`;
  each value must be a string in the official Card 2.0 header color list
  (`blue, wathet, turquoise, green, yellow, orange, red, carmine, violet,
  purple, indigo, grey`); missing/extra keys or invalid colors throw
  `ImCapabilityProfile` with `code: INVALID_TYPE | INVALID_CONTENT |
  UNKNOWN_FIELD` and path `$.intent_header_templates...`.
- `FEISHU_CARD_V2_PROFILE.intent_header_templates` default (frozen):
  `{ success: 'green', info: 'blue', warning: 'orange', error: 'red' }`.
- Export `INTENT_KINDS = Object.freeze(['success','info','warning','error'])`.
- Export `headerTemplateForIntent(intent, profile = FEISHU_CARD_V2_PROFILE)`:
  if `typeof intent !== 'string' || !INTENT_KINDS.includes(intent)` throw
  `RangeError` with `.code = 'INVALID_INTENT'` and message
  `intent must be one of success, info, warning, error.`; otherwise return
  `profile.intent_header_templates[intent]` (validate the returned value is
  one of the 12 colors; a malformed injected profile fails closed).
- Export both from `src/index.mjs`.

### 4.2 Reply CLI/API (`src/reply.mjs`)

- Add `--intent` to `REPLY_USAGE`, `VALUE_FLAGS`, and usage docs. Validation:
  - Allowed only with `--format card` (reject with `UsageError` exit 2 for
    `--format text`, before network/IO).
  - `--no-header` + `--intent` → `UsageError` exit 2
    (`--no-header cannot be combined with --title, --template, or --intent.`).
  - Invalid/missing value → `UsageError` exit 2 (`INVALID_INTENT` text), no
    Feishu call, no output card.
- `normalizeHeaderOptions`/`resolveCardHeader`/`buildCardContent` accept
  `intent` (and preserve `headerTemplate`/`header_template` alias rules).
  Precedence within card header resolution:
  1. explicit `intent` mapped color via `headerTemplateForIntent(intent)` —
     wins over explicit raw color;
  2. explicit `headerTemplate` / `--template` color;
  3. default `blue`.
  If both `intent` and explicit raw color are present:
  - equal mapped color → use it; no warning;
  - different → use mapped intent color and append warning
    `{ code:'INTENT_OVERRIDES_HEADER_TEMPLATE', field:'header_template',
    message:'Explicit header template "<raw>" was overridden by intent "<intent>" (mapped to "<mapped>").',
    suggestion:'Pass only --intent for semantic header color, or align --template with the mapped color.' }`.
- `UX-004` interaction: `resolveCardHeader` title resolution is unchanged.
  `--intent` alone does not create a title; a card still follows explicit
  `--title` → promoted leading ATX heading → Strategy B fallback
  (`IMPLICIT_TITLE_FALLBACK` warning) → `--strict` fail-closed
  `MISSING_CARD_TITLE`. Header is always emitted (with mapped template color)
  for card format; `--no-header` remains the only headerless opt-out and
  rejects `--intent`. Multi-chunk cards apply the mapped color to every chunk;
  `headerSource` (`explicit|promoted|fallback|none`) is unchanged; `warnings[]`
  includes both `IMPLICIT_TITLE_FALLBACK` (when derived) and
  `INTENT_OVERRIDES_HEADER_TEMPLATE` (when conflict) in deterministic order
  (title-fallback warning first, then conflict warning).
- Programmatic API (return-type compatible):
  - `buildCardContent(markdown, options)` keeps its existing `@returns {string}`
    contract (a Card 2.0 JSON string); it accepts `intent`, applies the same
    precedence/color rules above, and never returns an object or changes its
    return type. Invalid intent throws `RangeError` with `.code='INVALID_INTENT'`.
  - New exported sibling helper `buildCardContentWithMeta(markdown, options)`
    returns `{ content: string, warnings: object[] }`, where `content` is the
    exact string `buildCardContent` returns and `warnings` carries
    `INTENT_OVERRIDES_HEADER_TEMPLATE` when a conflict occurred (and any other
    header warning produced by the same resolution). `buildCardContent` is
    implemented as `buildCardContentWithMeta(markdown, options).content`; the
    helper is exported from `src/reply.mjs` and `src/index.mjs`.
  - `buildReplyPayloads({ intent, ... })` accepts `intent`, uses the metadata
    helper internally, and exposes warnings on its existing `payloads.warnings`
    array property (including `INTENT_OVERRIDES_HEADER_TEMPLATE`), preserving
    the existing payload array shape.
  - `deliverReply({ intent, ... })` accepts `intent` and returns the conflict
    warning in its `result.warnings[]` alongside any `IMPLICIT_TITLE_FALLBACK`
    warning; invalid intent throws `RangeError` with `.code='INVALID_INTENT'`
    before any Feishu client or target validation/side effect. No existing
    return field or payload string changes when `intent` is absent.

### 4.3 Decision cards, send CLI, channel, MCP

- `renderDecisionCard(request, { notice, intent } = {})`:
  - if `intent === undefined` → existing `headerTemplateFor(normalized)`
    byte-identical output;
  - if provided → validate via `headerTemplateForIntent`, set
    `header.template` to mapped color; all other fields unchanged.
- `sendDecisionRequest({ ..., intent })`:
  - Error modes are closed and deterministic: `headerTemplateForIntent` and
    `renderDecisionCard` (direct callers) throw `RangeError` with
    `.code='INVALID_INTENT'`; `sendDecisionRequest` NEVER throws for invalid
    intent — it validates intent in step 1 (before feed-dedup, store
    resolution, render, store writes, or any remote call) and returns the
    structured `{ ok:false, error:{ code:'INVALID_INTENT', message } }`,
    matching the existing `INVALID_ALLOWED_APPROVERS` return contract.
    `createFeishuChannel().sendDecisionCard` forwards and returns the same
    result; CLI and MCP pre-validate and fail with exit 2 +
    `INVALID_INTENT` text / `INVALID_TOOL_ARGUMENTS` before calling
    `sendDecisionRequest`.
  - Apply mapped color to `card` (clone; do not mutate caller's object) after
    prebuilt card selection, and pass `intent` into any re-render caused by
    `allowedApprovers` attach (`renderDecisionCard(outboundRequest, { intent })`).
  - Intent is not persisted in the store record or request.
- `src/channels/feishu.mjs` `sendDecisionCard`: add `'intent'` to allowed keys
  and forward to `sendDecisionRequest`.
- `agent-lark-send` CLI: add `--intent` to `DECISION_SEND_USAGE`,
  `VALUE_FLAGS`; parse with closed enum; invalid fails closed exit 2 before
  template load/compile/Feishu. `--template` stays template name (never a
  color); intent overrides compiled/raw card header after compile/preview
  override, for dry-run and live, including `allowed_approvers` re-render;
  absent intent leaves card headers byte-identical. Do not allow `--intent`
  with lifecycle/status/outbox modes (reject as usage error if combined with
  `--invalidate/--cancel/--status/--outbox-*/--metrics/--apply/--fail`).
- MCP:
  - Add property to `SEND_DECISION_CARD_SCHEMA`:
    `intent: { type:'string', enum:['success','info','warning','error'],
    description:'Optional semantic header intent mapped to a Card 2.0 header color via the active IM capability profile (success→green, info→blue, warning→orange, error→red). Overrides template/request-derived header color; does not change title or store record.' }`.
  - Property count becomes 11 (update schema count assertions in tests).
  - Handler validates via JSON-schema validator/closed enum; invalid returns
    `INVALID_TOOL_ARGUMENTS` before compile/channel/store effects. Apply mapped
    color to compiled/raw card for dry-run and live; ensure the
    `allowed_approvers` re-render in MCP and in `sendDecisionRequest` keeps
    intent color. Response schema unchanged except existing `warnings` merge.

---

## 5. Buttons: `allow_input`, `recommended`, attenuation (REQ-W35-012..014)

### 5.1 `allow_input: false` parity

Verify and lock (no behavior change expected in protocol/templates; fix any
surface gap found):

| Surface | Omitted `allow_input` | Explicit `true` | Explicit non-boolean |
| --- | --- | --- | --- |
| `validateDecisionRequest` / `normalizeDecisionRequest` (`src/hitl-protocol.mjs:714`) | `false` | `true` | `INVALID_TYPE` |
| All 8 built-in template compiles | `false` | `true` | `INVALID_TYPE` via protocol/template validation |
| External declarative templates | `false` | `true` | `INVALID_TYPE` |
| `agent-lark-send --request` / `--template` (dry-run + live) | `false`, no input/form rendered | `true`, approval form/input rendered | exit 2 / structured error |
| Programmatic `sendDecisionRequest` / channel `sendDecisionCard` | `false` | `true` preserved | rejected before send |
| MCP `send_decision_card` (raw/template, dry-run + live) | `false`, no input/form rendered | `true` preserved; re-render after `allowed_approvers` does not drop | `INVALID_TOOL_ARGUMENTS` or protocol error |

Card renderer condition remains `kind === 'approval' && allow_input !== false`
(`src/hitl-card.mjs:587`). Omitted/undefined must never render an input.

### 5.2 Option `recommended`

- Protocol: add `'recommended'` to `OPTION_FIELDS` (`src/hitl-protocol.mjs:59`).
  In `normalizeOptions` (around `:196`): if `option.recommended !== undefined`
  require `typeof option.recommended === 'boolean'`, else push
  `INVALID_TYPE` at `${path}.recommended`; in normalized entry include
  `recommended: true` only when true. Unknown fields still rejected.
- Schemas: add `recommended: { type:'boolean' }` (optional) to option item
  schemas in all eight built-in template modules; add `'recommended'` to
  `OPTION_ALLOWED_KEYS` in `src/templates/external-template.mjs:119` and
  external static-option validation allows boolean only. `skills/.../*.json`
  snapshots are regenerated in T8.
- Renderer:
  - `recommendedOptionIndex = options.findIndex(o => o.recommended === true)`.
  - Effective style helper:
    `effectiveButtonStyle(options, index, option)` = `'primary'` if
    `index === recommendedOptionIndex`; else `option.style` (from normalized
    option, defaulting to protocol default `'default'`; templates supply their
    own styles).
  - `optionButton` uses `mapButtonType(effectiveStyle)`; `rowSplitButtonLabel`
    uses effective style for the `⭐` marker; `resolveButtonLayoutMode` uses
    labels/descriptions only (unchanged).
  - Multiple `recommended: true`: first index wins; later ones ignored for
    highlight and render with their declared style; no error, no warning
    (documented deterministic behavior). Options are never reordered.
  - No `recommended: true`: identical to baseline (`approve`/`approve_merge`
    primary defaults continue).

### 5.3 Mobile copy attenuation

Constants/functions in `src/hitl-card.mjs` remain authoritative:
`MOBILE_BUTTON_MAX_VISUAL_WIDTH = 28` (line 43), `measureVisualWidth` (line
104, ASCII code point ≤ 0x7F = 1 else 2), `resolveButtonLayoutMode` (line 124),
`buildRowSplitElements` (line 468), `rowSplitButtonLabel` (line 456).

Rules:
1. Tier selection unchanged: `row_split` iff any option has non-empty trimmed
   `description` OR any `option.label` has `measureVisualWidth(label) > 28`;
   `horizontal` iff `<= 2` options and all labels width ≤ 20; else `vertical`.
2. In `row_split`:
   - Structured body entries (left column per option in input order) keep the
     full visible label and full description:
     `**{ordinal} {label}**\n{description}` when description exists; else
     `**{ordinal}** {label}`. Ordinals `① ② ③ ④` (fallback numeric `String(i+1)`
     if ever needed). Descriptions are never moved into button text.
   - Button text per option:
     a. If `option.button_label` is a non-blank string and
        `measureVisualWidth(option.button_label.trim()) <= 28` → use
        `button_label.trim()` (existing behavior for valid short labels).
     b. Else → `⭐ 选 {ordinal}` if effective style is `'primary'`, else
        `选 {ordinal}` (existing fallback strings).
   - Protocol validation of `button_label` unchanged (≤ 32 chars, trimmed,
     non-blank); over-width labels are attenuated, not rejected, preserving
     existing protocol acceptance.
3. Callback integrity: `optionButton` builds `value` with
   `choice_id: option.id` regardless of displayed label; both `value` and
   `behaviors[0].value` are identical objects with `protocol`, `request_id`,
   `choice_id`, `source_bot`, and optional `item_id`/`goal_id`/
   `subject_revision` exactly as baseline. Stored request options retain
   original `label`/`description`/`button_label`/`payload`; `choice_payload`
   lookup on resolution is unchanged. Never truncate or rewrite `option.id`,
   `request_id`, or `payload`.
4. Non-row_split tiers keep current behavior (short labels ≤ 28 with no
   description; `button_label` is not consulted outside `row_split` today —
   preserve that compatibility).

---

## 6. Store resolution and readback verification (REQ-W35-015..017)

### 6.1 Canonical resolution

Single contract implemented by `resolveHitlStorePath` (`src/config.mjs:253`)
and shared helper exports:

- **Env/env-file layer** (`resolveEnvFilePath`, `src/config.mjs:118`):
  1. explicit `envFile` / CLI `--env-file` (must exist; missing →
     `ConfigError`);
  2. `AGENT_ENV_FILE`;
  3. `FEISHU_ENV_FILE`;
  4. `FEISHU_BRIDGE_ENV_FILE`;
  5. `<cwd>/.env`;
  6. `<packageRoot>/.env`.
  Non-empty process environment values override file values; blank/whitespace
  values ignored; only one file is selected (no lower-file fallthrough).
- **Store path layer**:
  1. explicit path: CLI `--store`, MCP `store_path`, MCP server
     construction `storePath`, programmatic `storePath`;
  2. `AGENT_HITL_STORE`;
  3. `FEISHU_HITL_STORE`;
  4. `<packageRoot>/.runtime/hitl-requests.json`.
  Relative values resolve against `cwd`/server `baseCwd` at resolution time;
  resolution is credential-free/read-only and never creates directories.
- Surface integration:
  - `agent-lark-send`: `runDecisionSendCli` store resolution delegates to the
    canonical resolver; explicit `--store` wins and still validates an
    explicit `--env-file` (existing behavior). Remove/derive
    `DEFAULT_STORE_PATH` from the canonical default so no duplicate literal
    exists.
  - MCP `resolveStorePath(toolStorePath)`: tool argument >
    `serverOptions.storePath` > configured config `hitlStorePath` (only when
    configured through canonical env resolution) > canonical resolver. Update
    `store_path` descriptions (send/lifecycle/status/wait/execution tools) to
    state `explicit > AGENT_HITL_STORE > FEISHU_HITL_STORE > default`.
  - `loadConfig`: continues computing `hitlStorePath` through canonical
    selection using resolved env/env-file values; `startBridge` uses
    `config.hitlStorePath` and, if a hand-built config lacks it, resolves via
    the canonical resolver using bridge `env/envFile/cwd/packageRoot` instead
    of silently switching to an in-memory store.
  - Programmatic `sendDecisionRequest`: accepts optional `storePath`; when
    omitted/blank, accepts resolution inputs (`env`, `envFile`, `packageRoot`,
    `cwd`, `existsSync`, `readFileSync`) and calls the canonical resolver at
    the Store-preflight step AFTER feed-dedup (step 3 of §6.2). A suppressed
    or coalesced feed decision returns `ok:true` with `FEED_*` warning before
    Store resolution/preflight, render, send, persist, or readback. For a
    non-suppressed send, a blank/non-string path returns
    `{ ok:false, error:{ code:'STORE_PATH_UNRESOLVED', message } }` before
    render, network, persist, or readback effects.
  - `src/channels/feishu.mjs` continues requiring a non-empty `storePath`
    (`assertString`), which is supplied by CLI/MCP after canonical resolution.

### 6.2 Live `sendDecisionRequest` sequence and readback

Add optional `intent`, `storePath` resolution inputs, and test seam
(`readbackStore` or `storeFactory`, optional programmatic-only) to
`sendDecisionRequest` (`src/decision-send.mjs`). Existing callers passing a
`storePath` keep behavior except for the new readback step.

Sequence (live only; dry-run never calls `sendDecisionRequest`; feed-dedup
runs strictly BEFORE Store path preflight/register everywhere):
1. Validate request/`allowedApprovers` (existing). If intent present, validate
   via `headerTemplateForIntent`; invalid → return
   `{ ok:false, error:{ code:'INVALID_INTENT', message } }` before any
   feed/Store/render/network effect.
2. Feed-dedup `decide()` (existing): suppress/coalesce returns
   `{ ok:true, warnings:[FEED_SUPPRESSED|FEED_COALESCED] }` with NO Store
   resolution/preflight, render, send, persist, or readback. This step is
   strictly before step 3.
3. Resolve target store path if not already explicit (canonical resolver);
   blank/failure returns `{ ok:false, error:{ code:'STORE_PATH_UNRESOLVED',
   message } }` with no render, send, persist, or readback.
4. Render card (with `intent` override) / use prebuilt card with intent color.
5. `client.im.message.create` (existing response checks: `FEISHU_API_ERROR`,
   `NO_MESSAGE_ID`).
6. `store = new HitlRequestStore({ filePath: storePath, now })`;
   `registered = store.registerAndSupersede(outboundRequest, { message_id:
   messageId, chat_id: chatId, created_at: now() }, { now: now(), reason:
   '对象版本已更新' })` (existing call).
7. **Readback**: open fresh `readbackStore = new HitlRequestStore({ filePath:
   storePath, now })` (or the injected test seam for in-memory tests). Call
   `status = readbackStore.getStatus(request_id)` and `record =
   readbackStore.get(request_id)`. The record shape is the existing Wave 2
   store record (`src/hitl-store.mjs`: top-level `record.request_id` and
   nested `record.request = structuredClone(request)`). Required checks:
   - readback does not throw (`read_error` otherwise);
   - `status.found === true` and `record` exists (`missing_record`);
   - `status.status === 'pending'` (`status_mismatch`);
   - `status.message_id === messageId` and `record.message_id === messageId`
     (`message_id_mismatch`);
   - `status.chat_id === chatId` and `record.chat_id === chatId`
     (`chat_id_mismatch`);
   - `record.request_id === outboundRequest.request_id` AND
     `record.request?.request_id === outboundRequest.request_id`
     (`request_id_mismatch` if either is missing or differs; `record.request`
     is the structuredClone of the sent request stored by the existing
     store).
8. On readback success: patch superseded cards (existing behavior, non-fatal
   `superseded_patch_errors`), record `decision_sent` audit, return
   `{ ok:true, request_id, message_id, card_schema:'2.0',
   superseded_request_ids?, superseded_patch_errors? }`.

### 6.3 Failure envelopes and orphan handling

If step 6 throws:
- Build failure `{ ok:false, request_id, message_id, chat_id,
  persisted:false, delivery:'orphan', error:{ code:'STORE_PERSIST_FAILED',
  message: scrubSecrets(detail, secrets) } }`.
If step 7 fails:
- Build failure `{ ok:false, request_id, message_id, chat_id,
  persisted:false, delivery:'orphan', error:{ code:'STORE_READBACK_FAILED',
  message, reason } }` with `reason` one of `read_error | missing_record |
  status_mismatch | message_id_mismatch | chat_id_mismatch |
  request_id_mismatch`.

In both failure cases:
1. Attempt best-effort card lock:
   `patchDecisionCard(client, messageId, renderInvalidatedDecisionCard(
   outboundRequest, { reason: '决策状态写入校验失败', superseded_by: null,
   at: now() }))`.
   Add `orphan_card_patched: boolean` (true iff patch returned ok) and, when
   false, `orphan_patch_error` sanitized via `scrubSecrets`.
2. **Return `ok:false` regardless of `orphan_card_patched`.** A successfully
   invalidated orphan card is still a failed send. Do not emit `decision_sent`
   audit event, do not patch superseded cards, do not report `card_schema` as
   a successful result.
3. CLI (`runDecisionSendCli` live path): if `outwardResult.ok === false` and
   `persisted === false` (persist OR readback failure), write JSON envelope
   for `--json` (extend existing condition to both error codes), exit 1;
   non-JSON human mode writes sanitized `agent-lark-send: <message>` (including
   `request_id`/`message_id` and orphan patch status) to stderr and never
   prints `Sent ...`.
4. Channel adapter: `scrubDeep(result)` already scrubs; no shape drop.
5. MCP `send_decision_card`: map failure as
   `{ ok:false, code: result.error.code, template, request_id, message:
   scrubFeedDedupFailure(result.error.message), persisted:false,
   message_id, chat_id, orphan_card_patched,
   ...(orphan_patch_error ? { orphan_patch_error } : {}) }`; keep `code`
   `STORE_PERSIST_FAILED` or `STORE_READBACK_FAILED`; never `ok:true`.
   Existing `FEED_*`, `FEISHU_API_ERROR`, `NO_MESSAGE_ID` paths unchanged.

### 6.4 Store tests and fixtures

Tests use temp directories/files only (never repository runtime paths), fake
clients returning deterministic `message_id`, injected `now`, and failure
hooks (read-only parent dir/permission error or injected throwing readback
store/factory) to cover:
- canonical resolution precedence across env, env-file order, explicit
  `--store`, MCP `store_path`, server option, bridge config, programmatic
  default; blank env ignored; relative resolution; explicit missing env file
  `ConfigError`;
- ordering: feed-dedup suppression/coalesce runs strictly before Store path
  preflight, so a suppressed/coalesced request with a blank/unresolved store
  path returns `ok:true` + `FEED_*` warning with zero Feishu calls, zero Store
  resolution error, zero store writes, and zero readback; a non-suppressed
  request with a blank/unresolved store path returns `STORE_PATH_UNRESOLVED`
  with zero Feishu calls/render/store/readback;
- happy path: card sent, record persisted, readback verifies pending +
  message_id, result `ok:true`, superseded patches unchanged;
- persist throw: failure envelope, orphan patch attempted, `orphan_card_patched`
  true/false recorded, still `ok:false`; CLI exit 1; MCP `ok:false`;
- readback missing/status/message_id/chat_id/request_id mismatch and read
  throw: same failure + orphan lock; no `decision_sent` audit; no superseded
  patch;
- feed suppressed/coalesced: `ok:true` warning, zero Feishu calls, zero store
  writes, zero readback; dry-run: zero store writes/readback.

---

## 7. UX-008 table dynamic column-width damping and floor/cap (`REQ-W35-019..020`)

### 7.1 Grounded baseline and change boundary

Baseline `resolveColumnWidths` (`src/table-card.mjs:850-914`) preserves every
explicit `width` string, sums valid explicit `%` widths into a reserve capped
at `99`, sets `budget = Math.max(autoCount, 100 - reservedPercent)`, and splits
`budget` with raw linear weights `Math.max(1, maxVisualWidthForColumn(...))`.
There is no damping, floor, cap, or mixed explicit/auto feasibility closure.
Observed baseline outputs (max visual widths constructed with ASCII cells):
`3-column 25:6:100 → ['19%','5%','76%']`; `5-column 28:2:2:2:4 →
['74%','5%','5%','5%','11%']`; four-column `nativeSpec` fixture
`['37%','25%','19%','19%']`.

UX-008 changes **only** `resolveColumnWidths` (and its JSDoc) in
`src/table-card.mjs`. `normalizeTableSpec` validation, layout modes
(`resolveTableLayoutMode`/`resolveNormalizedMode`), `renderTableElements`,
profile limits (`src/im-capability.mjs`), exports, schema, and all non-table
behavior stay unchanged. `test/table-card.test.mjs` is the only existing test
file that asserts exact auto table percentages; `renderTableElements`
explicit-width forwarding tests (`:683-734`) remain unchanged.

### 7.2 Normative algorithm

Let `columns = spec.columns`, `rows = spec.rows`, `N = columns.length`,
`autoIndexes = columns[i].width === undefined` in ascending column index,
`A = autoIndexes.length`.

**Explicit widths.** If `A === 0`, return `columns.map(c => c.width)`
unchanged. Every explicit `width` string is returned verbatim regardless of
value (including `120px`, `50%`, `0%`, invalid values accepted by
normalization, and overflow sums). For budgeting, count only explicit widths
matching `PERCENT_WIDTH_RE = /^(\d{1,3})%$/` whose parsed integer is `1..100`;
let their sum be `E`. Non-percentage explicit strings contribute `0` to `E`
and never consume auto budget.

**Budget.**

```text
R = Math.min(99, E)
B = Math.max(A, 100 - R)          // integer auto budget
```

`A >= 1`; `B >= A >= 1`; explicit overflow (`E >= 99`) preserves baseline
behavior (`B = A`, each auto column gets at least `1%`; e.g.
`60% + 60% + auto → ['60%','60%','1%']`).

**Nominal column-count bounds.** Select bounds by **total table column count
`N`** (never `A`; explicit columns count toward `N`):

| Total columns `N` | Nominal floor `F_N` | Nominal cap `C_N` |
| --- | --- | --- |
| 1 | 100 | 100 |
| 2 | 20 | 80 |
| 3 | 16 | 58 |
| 4 | 14 | 55 |
| 5 | 12 | 52 |
| `N > 5` (custom profile only) | 1 | 100 |

**Damped auto weights.** For each auto column `i` (existing
`maxVisualWidthForColumn` measures header display name plus all plain cell
texts; the resolver defensively clamps non-positive/empty results):

```text
effectiveVisualWidth_i = Math.max(1, maxVisualWidthForColumn(columns[i], rows))
clampedVisualWidth_i   = Math.min(effectiveVisualWidth_i, 48)
weight_i               = Math.pow(clampedVisualWidth_i, 0.65)
```

A `maxVisualWidth <= 0`, empty column, or all-empty-cell column therefore has
effective width `1` and weight `1` (`1^0.65 = 1`); never `0`, `NaN`, or
negative. Explicit columns never receive weights.

**Effective bounds / mixed-budget closure.**

```text
floorEff = Math.min(F_N, B / A)
capEff   = Math.max(C_N, B / A)
```

Three exhaustive cases (because `F_N <= C_N` and `B >= A`):

1. **Nominal feasible** `F_N * A <= B <= C_N * A`:
   `floorEff = F_N`, `capEff = C_N`.
2. **Tight budget** `B < F_N * A` (explicit `%` columns consumed enough
   budget that aggregate floor is infeasible):
   `floorEff = B / A < F_N`, `capEff = C_N`. Every auto column gets fractional
   share `B / A` (equal split); integer rounding (§ below) gives
   `floor(B/A)`/`ceil(B/A)`. Since `B >= A`, `B / A >= 1`: no `0%`, no
   negative, no deadlock. The result still sums strictly to `B`.
3. **Forced over-cap** `B > C_N * A` (reachable only at `A = 1` under the
   frozen bounds: `C_N >= 52` for every total-column rule, and for `A >= 2`,
   `C_N*A >= 52A > max(A, 100) >= B`, so no `A >= 2` fixture can satisfy
   `B > C_N*A`; e.g. the reachable `A=1` case `N=5`, four explicit `1%`
   columns, one auto column → `B=96 > 52`): `capEff = B / A > C_N`. Every auto
   column gets fractional share `B / A` (equal split); rounding gives
   `floor(B/A)`/`ceil(B/A)`. Sum is strictly `B`, never `0`/negative/deadlocked.
   For `A > 1`, mixed-budget closure is instead exercised by the reachable
   tight-budget case 2 (`B < F_N*A`).

In cases 2 and 3 all fractional shares are exactly `B / A`; the integer tie
rule assigns `ceil(B/A)` to the first `B mod A` auto columns in input order
and `floor(B/A)` to the rest, summing strictly to `B`. Case 3's
`B mod A` index tie is therefore exercised at `A = 1` (reachable
`4×1% + 1 auto → ['1%','1%','1%','1%','96%']`, where the single auto column
receives the full `96`), while case 2 exercises `A > 1` floor/ceil tie and
strict sum.

**Bounded proportional water-filling (case 1).** Fractions satisfy
`share_i = clamp(lambda * weight_i, floorEff, capEff)` where

```text
clamp(x) = Math.min(capEff, Math.max(floorEff, x))
```

and `lambda >= 0` is chosen so `sum(share_i) === B`. Because
`F_N*A <= B <= C_N*A`, a solution exists and the allocation is unique:
`lambda = 0` gives `sum = F_N*A`; larger `lambda` fills proportionally until
caps bind; `lambda` high enough fills all caps (`capEff <= 100`). Endpoints
are handled directly: if `B === floorEff * A`, all shares equal `floorEff`;
if `B === capEff * A`, all shares equal `capEff`. Otherwise the implementation
uses deterministic bisection on `lambda ∈ [0, 100]` for 100 fixed iterations
(`weight_i >= 1`, `capEff <= 100`), clamps each share, and adds any tiny
floating residual to the lowest-index share strictly inside
`(floorEff, capEff)` (or leaves exact endpoint allocation when no interior
share exists). An exact piecewise solver is allowed only if it yields the
same mathematical shares. The result is deterministic across timezones,
repeated calls, and environments.

**Deterministic integer rounding (largest remainder).** Given fractional
shares `share_i` with `Σ share_i = B` (mathematically exact; finite-arithmetic
equivalents preserve the same ordering):

```text
base_i      = Math.floor(share_i)
remainder_i = share_i - base_i
deficit     = B - sum(base_i)          // integer 0 .. A-1
order       = auto indices sorted by remainder_i DESC,
              then input column index ASC
for k in 0 .. deficit-1: base[order[k]] += 1
```

Final outputs: explicit columns return their exact input `width` string; each
auto column returns `${base_i}%`. Invariants:

- every auto integer percentage is `1..100` (never `0%`, negative, `NaN`);
- `sum(final auto integer percentages) === B` strictly;
- when nominal bounds apply (case 1), every auto integer is within
  `[F_N, C_N]` (e.g. 3-column `16..58`, 5-column `12..52`);
- when tight/over-cap forced cases apply, outputs are only `floor(B/A)` and
  `ceil(B/A)` with exact sum `B`;
- explicit widths are verbatim; order of returned widths matches columns;
- no layout/profile/validation/schema/API change.

### 7.3 Worked examples (max visual widths from display name + plain cells)

| Fixture | `N` / `A` / `B` / bounds | Weights or shares | Deterministic output |
| --- | --- | --- | --- |
| 3-column check table `25:6:100` | `3 / 3 / 100`, `[16,58]` | weights `8.103, 3.205, 12.382`; shares `33.227, 16, 50.773` (middle at floor) | `['33%','16%','51%']` — all `16..58`, sum `100`; narrow status column is no longer ~`5%` |
| 5-column review matrix `28:2:2:2:4` | `5 / 5 / 100`, `[12,52]` | weights `8.723, 1.569, 1.569, 1.569, 2.462`; shares `49.911, 12, 12, 12, 14.089` | `['50%','12%','12%','12%','14%']` — col0 `<=52%` (within `44..52`, near expected 44–48 band), cols1–4 `>=12%`, sum `100`; baseline was `74/5/5/5/11` |
| 4-column `nativeSpec` | `4 / 4 / 100`, `[14,55]` | weights `5.029, 3.864, 3.205, 3.205`; shares `32.864, 25.250, 20.943, 20.943` | `['33%','25%','21%','21%']` (replaces baseline `['37%','25%','19%','19%']`) |
| Equal 3-column | `3 / 3 / 100`, `[16,58]` | equal weights; shares `33.333` each | `['34%','33%','33%']` (unchanged; tie lower index gets extra) |
| Mixed explicit `30%`, auto, `20%`, auto | `4 / 2 / 50`, `[14,55]` | auto widths `2` and `4`; shares `19.462, 30.538` | `['30%','19%','20%','31%']`; explicit verbatim, auto sum `50` |
| Tight mixed: `N=5`, explicit `55%` + 4 auto | `5 / 4 / 45`, `B < 12*4=48` | `floorEff = 45/4 = 11.25`; equal shares | `['55%','12%','11%','11%','11%']`; auto sum `45`, none `0%` |
| Tight `A>1`: `N=3`, explicit `80%` + 2 auto | `3 / 2 / 20`, `B < 16*2=32` | `floorEff = 20/2 = 10`; equal shares | `['80%','10%','10%']`; auto sum `20`, none `0%` |
| Forced over-cap (only reachable `A=1`): `N=5`, four explicit `1%` + 1 auto | `5 / 1 / 96`, `B > 52*1` | `capEff = 96`; share `96` | `['1%','1%','1%','1%','96%']`; auto sum `96` |
| 1-column auto | `1 / 1 / 100`, `[100,100]` | — | `['100%']` |
| 2-column extreme `100:1` | `2 / 2 / 100`, `[20,80]` | high weight hits cap, low at floor | `['80%','20%']` |
| Empty/zero-width auto column | any | effective width `1`, weight `1` | at least `1%` (floor or higher), never `0%`/`NaN` |
| Explicit `120px` + auto | `2 / 1 / 100` | effective cap `100` due `B/A = 100` | `['120px','100%']` (unchanged) |
| Explicit overflow `60%`,`60%`, auto | `3 / 1 / 1` | tight effective floor `1/1 = 1` | `['60%','60%','1%']` (unchanged) |

### 7.4 Regression tests locked in `test/table-card.test.mjs`

- **Existing exact expectations to update:** four-column `nativeSpec`
  rendered auto widths change from `['37%','25%','19%','19%']` to
  `['33%','25%','21%','21%']`; explicit `50%` + three auto keeps explicit
  verbatim and auto sum `50`; equal 3-column remains `['34%','33%','33%']`;
  mixed `30%/20%` test stays valid with auto sum `50` and `d > b`; `120px +
  auto` stays `['120px','100%']`; all-explicit stays `['60%','60%']`; overflow
  stays `['60%','60%','1%']`. Explicit-width forwarding tests
  (`native_table` explicit `37/25/19/19`, `20/40/40`, etc.) are untouched.
- **Required new regressions:**
  1. 3-column check table max widths `25:6:100`: every auto column `>=16%`
     and `<=58%`, strict integer sum `100%`; deterministic reference
     `['33%','16%','51%']`.
  2. 5-column review matrix max widths `28:2:2:2:4`: column 0 `<=52%`
     (regression band `44%..52%`, expected around `44–48%`), every numeric
     column 1–4 `>=12%`, strict sum `100%`; deterministic reference
     `['50%','12%','12%','12%','14%']`.
  3. Mixed explicit `%` + auto: explicit strings verbatim; auto percentages
     sum to `B = Math.max(A, 100 - min(99, E))`; same output repeated.
  4. Tight `autoBudget` for `A > 1`: `N=5`, explicit `55%` + four auto →
     auto budget `45` (`< 12*4`), each auto `>=1%`, sum strictly `45`,
     deterministic `['55%','12%','11%','11%','11%']`; and 3-column table with
     1 explicit `80%` + 2 auto (`A=2`) → `B=20 < 16*2=32` (effective floor
     scaling `20/2=10`), deterministic `['80%','10%','10%']`, each auto
     `>=1%`, strict auto sum `20%`.
  5. Forced over-cap mixed budget at its only reachable size `A = 1`:
     `N=5`, four explicit `1%` + one auto → `['1%','1%','1%','1%','96%']`,
     auto sum `96`; do not require an unreachable `A > 1` over-cap fixture
     (`B > C_N*A` is impossible for `A >= 2` because
     `C_N*A >= 52A > max(A,100) >= B`; `A > 1` closure is covered by the
     tight case in item 4).
  6. 1-column (`100%`), 2-column extreme (`[80,20]` floor/cap), 4-column
     (each `14..55`, sum `100`), and explicit-only tables.
  7. Empty/zero-width auto column: blank/empty cells and the defensive
     `maxVisualWidth <= 0` path use effective width `1`/weight `1`, output
     `1..100`, never `0%`/negative/`NaN`; `N>5` custom-profile fallback
     bounds `[1,100]` sum correctly.
  8. Explicit widths (`120px`, `37%`, `25%`, `20%`, `40%`, overflow) remain
     verbatim and native rendering forwards them unchanged.
- **No other existing test file** asserts exact auto table percentages; do
  not add any other test file to Allowed Write Scope for UX-008.
- **Docs sync (T8):** replace old “weighted proportional/remaining budget”
  wording in `docs/protocol.md`, `README.md`, `docs/QUICKSTART.md`,
  `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`, and
  `skills/agent-lark-ui/SKILL.md` with damped auto weights
  `min(maxVisualWidth,48)^0.65`, column-count floor/cap (by total `N`),
  mixed explicit/auto effective-bound closure, and deterministic integer sum;
  preserve `SKILL.md` 35–50 non-empty line window and required tokens.

### 7.5 Integration and compatibility notes

- `review_round_matrix` (T1) and legacy `review_bug_matrix` render their
  tables through `renderTableElements`; their five auto columns inherit
  UX-008 automatically without block-specific width hacks. T1 tests should
  assert UX-008 bounds/sum for the matrix (`col0 12..52`, numeric cols
  `>=12`, sum `100`) rather than legacy exact percentages; legacy block
  structure/copy/validation/warnings/links remain identical.
- Explicit widths are preserved everywhere; only auto columns shift. This is
  the single intentional global presentation change and is why legacy
  “byte-identical” claims in `REQ-W35-004`/`REQ-W35-008` exclude old auto
  width percentages while retaining structure/copy/warnings/explicit width
  identity.
- Layout selection (`native_table` vs `kv_cards` vs `wide_fallback`) is
  unchanged; width output remains `string[]` with `${pct}%` for auto columns
  and verbatim strings for explicit columns. No persistence or callback
  changes; column widths are presentation-only.

---

## 8. Compatibility and test anchor matrix

| Change | Backward-compatible when absent? | Existing anchors to preserve/update |
| --- | --- | --- |
| `review_rounds` / `review_round_matrix` | Yes: absent → identical legacy block structure/copy/warnings/explicit widths; legacy `review_bug_matrix` matrix structure unchanged (auto width percentages follow UX-008 row below) | `test/blocks.test.mjs` (11→12 blocks), `test/blocks-new-types.test.mjs` (11→12), `test/cli-template.test.mjs` (`oneOf.length` 11→12), `test/templates-pr-review.test.mjs`, `test/ui-composer.test.mjs`, `test/skill-drift.test.mjs` via snapshots |
| `plan_summary` / `change_highlights` / `LOW_SIGNAL_SUMMARY` | Yes: absent → identical collapsible and zero warnings; minimal input zero warnings | `test/pr-review-summary-signal.test.mjs`, `test/templates-pr-review.test.mjs` (deepEqual warnings), `test/ui-composer.test.mjs`, `test/decision-send.test.mjs`, `test/mcp-server.test.mjs` |
| `intent` | Yes: absent → existing header colors and option behavior | `test/reply-card2.test.mjs`, `test/reply.test.mjs`, `test/hitl-card.test.mjs`, `test/im-capability.test.mjs`, `test/mcp-server.test.mjs`, `test/mcp-feed-dedup.test.mjs`, `test/cli-config-precedence.test.mjs` property count 10→11 |
| `recommended` | Yes: absent → existing option styles/defaults; false omitted | `test/hitl-protocol.test.mjs`, `test/hitl-card.test.mjs`, all template schema snapshots (`recommended` property), `test/external-template-compile.test.mjs` |
| `allow_input` parity | Yes: default already false; tests lock | `test/hitl-protocol.test.mjs`, `test/review-round1.test.mjs`, `test/contract-change-template.test.mjs`, `test/cli-config-precedence.test.mjs` |
| Button attenuation | Yes for labels ≤ 28 and short `button_label`; over-width `button_label` (29–32 chars) now falls back to short label | `test/hitl-card.test.mjs` row_split tests; new attenuation tests |
| Canonical store resolution | Yes when env/explicit unchanged; derives duplicate default; bridge no silent memory default | `test/config.test.mjs`, `test/decision-send.test.mjs`, `test/cli-config-precedence.test.mjs`, `test/bridge-local-hitl.test.mjs`, `test/mcp-server.test.mjs` |
| Readback + orphan failure | Yes on happy path; failure envelope gains fields/codes and keeps `ok:false, persisted:false`; CLI JSON on readback failure and MCP fields added | `test/store-resolution-readback.test.mjs`, `test/decision-send.test.mjs`, `test/mcp-server.test.mjs`, `test/channels.test.mjs`, `test/local-hitl-loop.test.mjs`, `test/hitl-receipt-e2e.test.mjs` |
| UX-008 table auto widths | Intentional global change for auto columns only: explicit widths verbatim; layout tiers, validation, profile limits, warnings, and `string[]` output type unchanged. Legacy auto percentages (including legacy review matrices) update to damped floor/cap values | `test/table-card.test.mjs`: update 4-column `nativeSpec` `['37%','25%','19%','19%']` → `['33%','25%','21%','21%']`, keep equal/mixed/explicit/overflow assertions; new `25:6:100`, `28:2:2:2:4`, mixed explicit+auto, tight `A>1` (incl. 3-column `80% + 2 auto` → `80/10/10`, sum `20`), reachable `A=1` over-cap, 1/2/4-column, empty/zero-width regressions; explicit forwarding tests `:683-734` unchanged; docs wording in T8 |
| Docs/skill/snapshots | Guard green; `SKILL.md` stays 35–50 non-empty lines and required tokens; UX-008 width wording synced in docs/skill | `test/skill-drift.test.mjs`, `scripts/user-docs-onboarding-guard.mjs`, `scripts/check-leaks.mjs` |
