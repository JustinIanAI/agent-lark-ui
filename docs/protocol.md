# HITL Decision Card Protocol — `agent_hitl_v1`

One protocol for every human decision card an AI agent sends to Feishu/Lark:
the agent produces a `DecisionRequest`, `agent-lark-ui` renders it as a Feishu
**Card 2.0**, and a click flows back through one `card.action.trigger` handler
over a single WebSocket long connection.

`agent_hitl_v1` is the primary wire protocol. Incoming button values using the
legacy `orca_hitl_v1` identifier are accepted seamlessly so existing cards keep
working; new cards, action values and forwarded events emit `agent_hitl_v1`.

## 1. DecisionRequest schema

```json
{
  "request_id": "req_example_approval_001",
  "source_bot": "assistant",
  "goal_id": "goal_example_release",
  "item_id": 1,
  "kind": "approval",
  "title": "批准发布 v1.2.0",
  "summary": "发布前检查已通过，等待你的批准。",
  "detail_markdown": "### 变更摘要\n- ...",
  "urgency": "normal",
  "expires_at": "2026-12-16T12:00:00+08:00",
  "options": [
    { "id": "approve", "label": "✅ 批准", "style": "primary" },
    { "id": "reject", "label": "❌ 拒绝", "style": "danger" }
  ]
}
```

| Field | Required | Notes |
| --- | --- | --- |
| `request_id` | yes | Globally unique; `[A-Za-z0-9._:-]`, 1–128 chars, starts alphanumeric. Used for callback matching and idempotent dedupe. |
| `source_bot` | yes | Free string identifying the producing agent (≤ 64 chars). |
| `goal_id` | no | string \| null. |
| `item_id` | no | string \| number \| null. |
| `kind` | yes | `approval` \| `single_choice` \| `action_trigger`. |
| `title` | yes | ≤ 200 chars. |
| `summary` | yes | 3-second readable summary, ≤ 4000 chars. |
| `detail_markdown` | no | Long spec/diff, ≤ 20,000 chars; folded into a Card 2.0 `collapsible_panel` (`expanded: false`). |
| `urgency` | no | `normal` (default) \| `warning` \| `critical`. |
| `expires_at` | no | ISO-8601 timestamp with timezone. |
| `allow_input` | no | Boolean. Defaults to `false` for all kinds (including `approval`). Set `true` explicitly to opt into the desktop remark `form`. |
| `options` | per kind | `Array<{ id, label, style?, payload?, description?, button_label?, recommended? }>`, max `MAX_OPTIONS = 10` (`approval` max 4), unique ids (`id` ≤ 64 chars, `label` ≤ 200 chars), `style` ∈ `primary` \| `danger` \| `default`; `recommended: true` (boolean) makes the first flagged option the effective `primary` highlight without reordering. |
| `images` | no | Optional `Array<{ img_key, alt? }>`, max 5. `img_key` must start with `img_` (`[A-Za-z0-9._-]`, ≤ 256 chars, no `..`); `alt` is an optional trimmed non-empty string ≤ 200 chars (surrounding whitespace is stripped before validation and storage). Rendered as Card 2.0 `img` elements above the decision controls. |
| `tables` | no | Optional `Array<TableSpec>`, max 3 (staying well under Feishu's 5-table card limit). Each `TableSpec` is validated fail-closed via `normalizeTableSpec()` (unknown fields rejected). Rendered with the three-tier adaptive table renderer after `summary` / `images` and above the decision controls; locked cards render the same tables with zero interactive components. |
| `subject_id` | no | Optional trimmed non-empty single-line string (≤ 200 chars) identifying the logical subject/object being decided on (e.g. a PR or release identifier); used for subject-scoped superseding/invalidation and forwarded on webhooks. |
| `subject_revision` | no | Optional trimmed non-empty single-line string (≤ 200 chars) identifying the specific revision/version of `subject_id`; embedded in button `action.value` and forwarded on webhooks so upstream agents can correlate decisions with a revision. |
| `allowed_approvers` | no | Optional `Array<approver_id>` (max 32, non-blank, control-character-free, trimmed + deduped). Validated by the active channel adapter's `validateApproverId(id)` hook when provided, defaulting to Feishu `open_id` (`^ou_[A-Za-z0-9_-]{6,64}$`); target `chat_id` validation is likewise channel-scoped via `validateChatId(chatId)` with Feishu `oc_...` (`^oc_[A-Za-z0-9_-]{3,}$`) as the default. Only `undefined`/omitted means open-chat approval; explicit `null`, non-arrays, and empty `[]` are rejected fail-closed. When present, ONLY listed users may act on the card. Attached orthogonally post-compilation (CLI `--allowed-approvers`, MCP `send_decision_card.allowed_approvers`, `sendDecisionRequest({ allowedApprovers })`) before rendering/persistence; every revision declares its own value and a superseding card that omits it reverts to open-chat (no silent inheritance). |
Tabular comparisons belong in `tables[]` (`TableSpec`) in decision and receipt
cards, or in a standard GFM pipe table in Markdown replies; do not hand-build
single-line matrices with fullwidth vertical bars (`｜`, U+FF5C) or box-drawing
verticals (`│`, U+2502). Raw and template decision sends emit a non-blocking
`FULLWIDTH_PIPE_PSEUDO_TABLE` warning when `summary` or `detail_markdown`
contains such lines, while keeping the request and card content untouched; see
[the fullwidth-pipe pseudo-table case study](./cases/fullwidth-pipe-pseudo-table.md).

Compile-context knobs (NOT request JSON fields — BLOCK-4 lock):
`layout_hint` (`compact` \| `executive` \| `detailed`, default `detailed`)
arrives via CLI `--layout-hint` / MCP `send_decision_card.layout_hint` and
selects card composition density: `compact` folds callouts/tables/collapsibles
away (summary → `metric_row` when KPI evidence is present → actions),
`executive` folds review/risks/evidence into one logical fold — a single
collapsible when it fits the profile limit, per-chunk collapsibles
(ordinal titles) when the evidence exceeds one block's markdown limit,
`detailed` reproduces the classic evidence-dense layout.
`composer_adapter_name` (optional, ≤ 64 chars) names a `ComposerAdapter`
registered programmatically at startup (`registerComposerAdapter({ name,
compose })`); the wire carries the NAME only — MCP cannot carry JS functions.
Unknown names fail closed with `UNKNOWN_COMPOSER_ADAPTER`; omitted runs the
deterministic core composer with zero warnings. An explicit adapter that
times out, throws, or emits invalid blocks falls back losslessly to the core
blocks plus one structured `COMPOSER_ADAPTER_FALLBACK` warning.

Option rules (`MAX_OPTIONS = 10`, option `id` ≤ 64 chars, option `label` ≤ 200 chars):

- `approval`: `options` may be omitted → defaults to
  `[{ id: "approve", label: "✅ 批准", style: "primary" },
  { id: "reject", label: "❌ 拒绝", style: "danger" }]`.
  A third/fourth button (e.g. `{ id: "revise", label: "✏️ 需修改" }`) is
  supported (2–4 options) and uses the three-tier adaptive button layout below.
- `single_choice`: non-empty `options` required (1–10 options, `MAX_OPTIONS = 10`). `≤ 4` → three-tier adaptive
  buttons (`horizontal` / `vertical` / A1 `row_split`); `> 4` → Card 2.0
  `form` with `select_static` dropdown + confirm button.
- `action_trigger`: non-empty `options` required (1–10 options, `MAX_OPTIONS = 10`) → quick-trigger buttons using
  the same three-tier adaptive layout.
- Optional option fields (100% backward-compatible; all other unknown fields
  remain fail-closed rejected):
  - `description?: string` — trimmed non-empty string, ≤ 1000 chars. Full
    multi-line explanation rendered in the left markdown column of A1
    `row_split`.
  - `button_label?: string` — trimmed non-empty string, ≤ 32 chars. Explicit
    short trigger text for the right button in A1 `row_split` **only when its
    visual width is ≤ 28 units**; longer labels are attenuated to `⭐ 选 ①`
    (effective primary) or `选 ①` (non-primary) so Mobile never truncates.
    Defaults to `⭐ 选 ①` for effective `primary`, otherwise `选 ①`; the
    button callback `choice_id` is unchanged by copy attenuation.
  - `recommended?: boolean` — optional; validated as a boolean and preserved
    only when `true`. When set on one or more options, the first flagged
    option is highlighted as effective `primary` (text/style in buttons) while
    option order and explicit `style` values remain untouched; rendered card
    body may add the recommended marker without rewriting payloads.
- Optional `images?: Array<{ img_key: string, alt?: string }>` (max 5,
  backward-compatible): each `img_key` must start with `img_`, contain only
  `[A-Za-z0-9._-]`, be ≤ 256 chars and contain no `..`; `alt` is an optional
  trimmed non-empty string ≤ 200 chars (normalized identically by
  `normalizeDecisionRequest` and `buildImageElement`). Unknown per-image fields
  fail closed. Cards
  render each entry with `buildImageElement()` as
  `{ tag: "img", img_key, alt: { tag: "plain_text", content }, mode: "fit_horizontal", scale_type: "fit_horizontal", preview: true }`
  (`scale_type` defaults to `fit_horizontal`, is validated against
  `/^[A-Za-z0-9_-]+$/`, and invalid values throw `RangeError`; `mode` remains
  for backward compatibility)
  directly above the decision controls (and on locked cards without adding any
  interactive component).
- By default `allow_input` is `false`: `approval` cards render plain one-click
  callback buttons (no `form`, no `input`) so mobile Feishu never pops an
  awkward half-screen input modal. Explicitly passing `allow_input: true` opts
  into the desktop remark `form` with an optional `remark` input, where
  approve/reject buttons live in the `form` and a remark rides along in the
  same submit; every button still carries `behaviors`.

Unknown fields are rejected (fail-closed).

### `TableSpec` schema (UX-009 "a table is a table")

UX-009 separates the table into two layers:

- **Upper layer — IM-agnostic `TableSpec`**: semantic columns/rows plus
  optional `freeze_first_column`, `page_size` and `mode`.
- **Lower layer — `ImCapabilityProfile.table`**: declarative IM capability
  policy (defaults below) so future IM profiles adapt through data, not
  renderer edits.

```json
{
  "title": "本周发布指标",
  "columns": [
    { "name": "service", "display_name": "服务", "width": "120px" },
    { "name": "p95_ms", "display_name": "P95 延迟", "data_type": "number", "horizontal_align": "right" },
    { "name": "status", "display_name": "状态", "data_type": "options" }
  ],
  "rows": [
    {
      "service": "api-gateway",
      "p95_ms": 128,
      "status": { "text": "正常", "color": "green" }
    }
  ],
  "page_size": 10,
  "row_height": "auto",
  "freeze_first_column": true,
  "mode": "auto"
}
```

| Field | Required | Notes |
| --- | --- | --- |
| `title` | no | Optional section heading, trimmed, ≤ 200 chars, non-blank. |
| `columns` | yes | Non-empty `Array<{ name, display_name, data_type?, width?, horizontal_align? }>`, unique non-blank `name`s. `data_type` ∈ `text` \| `lark_md` (default) \| `number` \| `markdown` \| `options`; explicit `data_type` values are preserved. Markdown pipe tables generate columns with `data_type: "lark_md"` so rich text/code spans render without literal backticks. `horizontal_align` ∈ `left` \| `center` \| `right`; `width` is an optional ≤ 32 char string preserved verbatim. |
| `rows` | yes | `Array<Record<string, unknown>>`; every row is keyed by column `name` (unknown keys and missing cells fail closed). |
| `page_size` | no | Integer `1..profile.table.pagination.max_page_size` (default `10`). Tables with ≤ 10 rows fit on one native page; longer tables use native pagination. Explicit overrides are validated against the active profile. |
| `row_height` | no | `auto` (default) \| `low` \| `middle` \| `high`, legacy alias `medium` (accepted and normalized to Card 2.0 `middle` at render time), or an explicit `[32,124]px` value matching `^(?:3[2-9]|[4-9]\d|1[01]\d|12[0-4])px$`. Default comes from `profile.table.row_height`. |
| `row_max_height` | no | Optional `^(?:3[2-9]|[4-9]\d|[1-9]\d{2})px$` (`32px..999px`) string, valid only with `row_height: "auto"` (invalid combinations fail with `INVALID_ROW_MAX_HEIGHT`). No default cap: native table elements emit `row_max_height` only when explicitly provided in the spec or configured in `profile.table.row_max_height`. |
| `freeze_first_column` | no | Optional boolean. When omitted, resolves to `true` for tables with `columns.length >= profile.table.freeze_first_column.auto_min_columns` (default `3`) and `false` for narrower tables; profile support or an explicit boolean overrides. Emitted on every native table element. |
| `mode` | no | `auto` (default) \| `native_table` \| `kv_cards` \| `wide_fallback`. |
| `wide_image` | no | Optional `{ img_key, alt? }` validated with the same strict `img_...` rules as `images[]`; used as a zoomable fallback image for wide tables. |

Cell values:

- `text` / `lark_md` / `markdown`: string (or finite number, coerced to
  string); newlines and long text are preserved in native cells.
- `number`: finite number or string.
- `options`: Feishu Card 2.0 pill format — `{ text, color? }` or an array of
  pills. A single pill object is normalized to a 1-element array; `text` is
  trimmed non-blank (≤ 200 chars) and `color` ∈ `blue` (default), `green`,
  `orange`, `red`, `purple`, `grey`, `turquoise`, `indigo`, `wathet`, `yellow`,
  `carmine`, `violet`, `lime`.

`ImCapabilityProfile.table` defaults (`DEFAULT_TABLE_PROFILE`):

```json
{
  "native_table_supported": true,
  "width_strategy": "px_scroll",
  "column_px_bounds": { "min": 100, "max": 260 },
  "freeze_first_column": { "supported": true, "auto_min_columns": 3 },
  "pagination": { "supported": true, "default_page_size": 10, "max_page_size": 10 },
  "row_height": "auto",
  "row_max_height": null,
  "header_lines": 2,
  "cell_rich_text": "lark_md",
  "hard_limits": {
    "max_columns": 50,
    "max_rows": 100,
    "max_tables_per_card": 5,
    "disallow_code_fence": true
  }
}
```

`createImCapabilityProfile` validates and deep-freezes `profile.table`;
unknown nested fields and malformed values fail closed (`ImCapabilityProfile`).
`resolveTableProfile(profile)` fills omitted fields from the defaults without
throwing, so legacy/custom profiles without a `table` section stay valid.
`column_px_bounds` accepts `80..600` px with `min <= max`; `pagination` sizes
accept `1..100` with `default_page_size <= max_page_size`;
`freeze_first_column.auto_min_columns` accepts `1..50`; `header_lines` accepts
`1..10`; `row_height` accepts `low | middle | high | auto`, legacy alias
`medium`, or `^(?:3[2-9]|[4-9]\d|1[01]\d|12[0-4])px$` (32px..124px);
`row_max_height` accepts `null` or `^(?:3[2-9]|[4-9]\d|[1-9]\d{2})px$`
(32px..999px).

Layout resolution (`resolveTableLayoutMode(tableSpec, profile, options)`):

- Explicit `mode: "kv_cards"` always renders `kv_cards`.
- Explicit `mode: "wide_fallback"` always renders `wide_fallback`.
- `mode === "auto"` (or explicit `native_table`):
  1. `profile.table.native_table_supported === false` → `kv_cards`.
  2. Hard limit exceeded → `kv_cards`:
     - `columns.length > hard_limits.max_columns` (default `50`), or
     - `rows.length > hard_limits.max_rows` (default `100`), or
     - `table_index + 1 > hard_limits.max_tables_per_card` (default `5`; the
       6th table in a card degrades), or
     - any cell's rendered text contains a fenced code delimiter (` ``` `) and
       `hard_limits.disallow_code_fence` is `true` (spec `title` and column
       `display_name` are not cell text and never trigger this limit).
  3. Otherwise → `native_table`. Ordinary medium/long text, multi-line cells
     and wide tables stay native; they are never auto-degraded by cell
     visual width or line count.

Column widths (`resolveColumnWidths(spec, profile)`), selected by
`profile.table.width_strategy`:

- **`px_scroll` (default)**: auto columns map their max visual content width
  (display name + plain cell text) linearly into
  `column_px_bounds` (`100px..260px` by default):
  `px = round(min + clamp(maxVisualWidth / 48, 0, 1) * (max - min))`.
  Short 2-column tables fit the viewport; 3+ column tables exceeding the
  viewport scroll horizontally through the native table container. Explicit
  `width` strings are preserved verbatim.
- **`percent_fit`**: the UX-008 damped percentage algorithm. Auto columns use
  weights `w_i = min(max(1, maxVisualWidth_i), 48) ^ 0.65` and total-column
  floor/cap bounds (`N=1: [100,100]`, `N=2: [20,80]`, `N=3: [16,58]`,
  `N=4: [14,55]`, `N=5: [12,52]`, `N>5: [1,100]`) with budget closure
  `B = max(A, 100 - min(99, E))`, bounded proportional water-filling and
  largest-remainder rounding; explicit widths remain verbatim.
- **`auto`**: auto columns emit no `width` (IM/client defaults apply);
  explicit widths remain verbatim.

Rendering (`renderTableElements(tableSpec, options)` / `renderTableCard(tableSpec, opts)`):

- **`native_table`** — optional `**{title}**` markdown + authentic Card 2.0
  `{ tag: "table", page_size, row_height, freeze_first_column, row_max_height?, header_style: { text_align: "left", text_size: "normal", background_style: "grey", bold: true, lines: N }, columns, rows }`.
  `row_height` is emitted as canonical Card 2.0 `low | middle | high | auto`
  (legacy input alias `medium` renders as `middle`) or an explicit `32px..124px`
  height. `header_style.lines` defaults to `profile.table.header_lines` (`2`) and can
  be overridden with the render option `header_lines`. `page_size` is clamped
  to `profile.table.pagination.max_page_size`. Rich text columns emit
  `data_type: "lark_md"` with safe-link resolution (`resolveMarkdownCell`),
  which scans every embedded `[label](url)` span in the cell: safe `http(s)`
  links stay verbatim, while unsafe schemes render label-only (escaped) and
  push `UNSAFE_CELL_LINK_REJECTED`; when
  `profile.table.cell_rich_text === "plain_text"` rich columns emit
  `data_type: "text"` and bare backticks are stripped from string cells.
  Native `table` elements are emitted only in root `body.elements`; tables
  nested inside `collapsible_panel` or other nested blocks render `kv_cards`.
- **`kv_cards`** — optional title + one multi-line markdown block per row
  (`**{i}. {firstCell}**` followed by `- **{display_name}**：{value}` lines),
  separated by `{ tag: "hr" }`. Zero horizontal scroll and zero truncation.
- **`wide_fallback`** — explicit opt-in; optional title + either the zoomable
  `buildImageElement(wide_image)` and a
  `共 {N} 列 × {M} 行，点击图片可全屏缩放查看` note, or an honest notice
  ``⚠️ 表格共 {N} 列，已按显式 `wide_fallback` 模式转为摘要视图``
  followed by full per-row `kv_cards` blocks so no data is dropped or broken.
  The notice names the explicit mode instead of falsely claiming a
  `max_columns` hard-limit overflow.

## 2. Card 2.0 rendering

`renderDecisionCard(request, { notice, intent })` produces `{ schema: "2.0", config, header, body }` (`intent` is the semantic header override):

- Card config is `{ width_mode: "fill", update_multi: true }` on every card
  emitter (no `wide_screen_mode`); explicit caller-supplied custom configs are
  preserved verbatim.
- Header title: `[待决策 · {source_bot}] {title}`.
- Header `template`:
  - explicit `intent` (`success | info | warning | error`) overrides the
    heuristic via `FEISHU_CARD_V2_PROFILE.intent_header_templates` or
    `headerTemplateForIntent(intent)` (defaults `success→green`, `info→blue`,
    `warning→orange`, `error→red`; custom profiles inherit defaults when
    omitted and validate closed when supplied);
  - otherwise `action_trigger` or `urgency === "critical"` → `"red"`,
    `approval` or `urgency === "warning"` → `"orange"`,
    `single_choice` / default → `"blue"``
- Body: metadata line (`Goal`, `Item #n`, short `request_id`) + `summary`
  markdown, optional `img` elements from `request.images` (see `buildImageElement`),
  optional adaptive table elements from `request.tables` (max 3), optional
  `collapsible_panel` detail, then controls.
- **Three-tier adaptive button layout** (Feishu Desktop + Mobile, owner-selected
  Pattern A1):
  1. **`row_split` (Pattern A1)** — when any option has a non-empty
     `description` **or** any `label` exceeds
     `MOBILE_BUTTON_MAX_VISUAL_WIDTH = 28` visual units (14 CJK / 28 ASCII
     chars). Each option is preceded by `{ tag: "hr" }` and renders as a
     2-column `column_set` with `flex_mode: "none"`, `horizontal_spacing: "8px"`,
     `horizontal_align: "left"`:
     - left column: `width: "weighted"`, `weight: 4`,
       `vertical_align: "center"`, containing markdown
       `**{①} {label}**\n{description}` when `description` is present, or
       `**{①}** {label}` for auto-split long labels;
     - right column: `width: "auto"`, `vertical_align: "center"`, containing a
       short `width: "default"` button whose copy uses `button_label` only if
       `measureVisualWidth(trimmed) <= 28`, else `⭐ 选 ①` (effective primary)
       or `选 ①`; effective primary comes from explicit `style: "primary"` or
       `recommended: true` first-wins, and callback `choice_id` is always the
       option id.
     This never truncates long or similar-prefix options on Mobile, where
     Card 2.0 `button` text is single-line with ellipsis after ~14–16 CJK chars.
  2. **`horizontal`** — not `row_split`, `<= 2` options **and** every label
     `measureVisualWidth(label) <= 20` (10 CJK or 20 ASCII chars): one
     horizontal `column_set` with `flex_mode: "flow"`, `horizontal_align: "left"`,
     `horizontal_spacing: "8px"`, `width: "auto"` columns and
     `button.width: "default"`.
  3. **`vertical`** — otherwise (3–4 options with labels ≤ 28 units, or 2
     options with labels 21–28 units): one direct `width: "fill"` Card 2.0
     `button` per option, stacked vertically in `body.elements` (or directly in
     `form.elements` for approval-with-remark), with zero `column_set`.
  - `> 4` options (`single_choice`) → `form` with `select_static` dropdown +
    `width: "fill"` submit button.
  - `measureVisualWidth(text)` counts printable ASCII (`<= 0x7F`) as `1` unit
    and CJK / fullwidth / non-ASCII / emoji code points as `2` units, iterating
    safely with `Array.from(String(text ?? ''))`.
  - `HORIZONTAL_BUTTON_MAX_COUNT = 2`,
    `HORIZONTAL_BUTTON_MAX_VISUAL_WIDTH = 20`,
    `MOBILE_BUTTON_MAX_VISUAL_WIDTH = 28`, `resolveButtonLayoutMode(options)`
    (`'horizontal' | 'vertical' | 'row_split'`) and
    `shouldStackButtonsVertically(options)` (true exactly for the `vertical`
    tier) are exported from `agent-lark-ui`.
  - Geometry is the only difference between tiers: every button keeps identical
    `value`, `behaviors`, `name` and `form_action_type: "submit"`
    (`agent_hitl_v1`) callback payloads, both standalone and inside
    `approval_form`. Locked cards never render these controls, and `resolved`
    shows the full chosen `option.label`.
- Locked views (all with **zero** interactive components):
  - `renderProcessingDecisionCard(request, { choice_label, at, targetLabel })` —
    returned by the fast ACK while the webhook is in flight; banner
    `⏳ 已提交：{choice_label}` and `{HH:MM} · 正在通知 {targetLabel}…`
    (`targetLabel` defaults to `"Agent"`, configurable with
    `AGENT_TARGET_LABEL`).
  - `renderResolvedDecisionCard(request, resolution)` — header `green`
    (or `grey` for reject/danger), banner
    `✅ 已选择：{choice_label}` plus timestamp, `由你确认` and optional remark.
  - `renderExpiredDecisionCard(request, { reason, at })` — header `grey`,
    banner `⚠️ 该决策已处理或已失效`.
  - `renderDecisionCard(request, { notice, intent })` — live/clickable card
    with an optional banner such as `⚠️ 投递 Agent 失败，请点击重试` and
    optional semantic header `intent` mapping through
    `ImCapabilityProfile.intent_header_templates`.
  - All locked views still render `request.tables` (non-interactive `table` /
    markdown / `img` elements) while keeping zero interactive components.

Generated JSON examples for all kinds, the A1 `row_split` variant (from
`examples/long-options-row-split.json`), the `> 4` select variant, locked and
expired variants live in [`card-previews.md`](./card-previews.md).

### Action value embedded in every button

```json
{
  "protocol": "agent_hitl_v1",
  "request_id": "req_example_approval_001",
  "choice_id": "approve",
  "source_bot": "assistant",
  "item_id": 1,
  "goal_id": "goal_example_release",
  "subject_revision": "rev-1"
}
```

`item_id` / `goal_id` / `subject_revision` are omitted when absent. Every button — standalone or
inside a Card 2.0 `form` — carries the same object both as `button.value` and
as `button.behaviors[{ type: "callback", value }]`; Feishu Card 2.0 requires
`behaviors` to dispatch the callback, otherwise `action.value` arrives empty
(`protocol: null`). Inside a `> 4` option `single_choice` form, the submit
button additionally carries `name` + `form_action_type: "submit"` and embeds
`select_field` (default `"selected_choice"`) plus optional `kind: "single_choice"`
instead of `choice_id`, while preserving `protocol`, `request_id`, `source_bot`,
and optional `item_id` / `goal_id` / `subject_revision`; the selected option
arrives in `event.action.form_value[select_field]` (default
`event.action.form_value.selected_choice`) and any remark in
`event.action.form_value.remark`.

### Protocol compatibility

`parseActionValue` parses both button payloads (`choice_id`) and `select_static`
form payloads (`select_field`), preserving `protocol`, `request_id`,
`source_bot`, `item_id`, `goal_id`, optional `kind`, and trimmed
`subject_revision`, and returns `null` when both `choice_id` and `select_field`
are absent or invalid. It accepts both:

- `agent_hitl_v1` — primary protocol version emitted by this release;
- `orca_hitl_v1` — legacy alias, accepted on inbound callbacks and form
  submissions so cards sent by earlier versions resolve without re-rendering.

## 3. Callback loop (`card.action.trigger`)

Feishu enforces a hard **~3s** response deadline on `card.action.trigger`;
missing it surfaces as error **`200672`**. The handler therefore uses a
**fast-ACK + background delivery** architecture.

`startBridge()` registers both `im.message.receive_v1` and
`card.action.trigger` on the same `@larksuiteoapi/node-sdk` `WSClient` /
`EventDispatcher` (one long connection).

### Synchronous path (<50ms, never awaits the webhook or patch)

1. **Operator allowlist** (`ALLOWED_USER_IDS`, exposed as
   `config.allowedSenderOpenIds`): empty allowlist or unknown operator →
   silently rejected with a strict Feishu response
   `{ toast: { type: "warning", content: "无权限操作此决策卡片" } }` — no card
   mutation, no webhook, no store write — plus a structured `warn` audit log
   carrying `operator_open_id` + `request_id`.
1.5. **Card-level authorization** (`allowed_approvers`, v0.8.0 Slice 2):
   when the stored request carries `allowed_approvers` and the actor's
   `open_id` is missing or not in the list, the handler fails closed BEFORE
   any state read: exactly one `unauthorized_attempt` audit event (actor
   HMAC-hashed using explicit `salt`, `AGENT_LARK_AUDIT_SALT`, or the sibling
   `.audit-salt` file; raw open_id never persisted), zero store writes, zero card
   patches, zero webhook forwards, dedupe cache untouched, and the fixed
   toast `{ type: "warning", content: "仅指定审批人可操作此决策" }` (never echoes
   the allowlist contents, ids, or count). Requests without the field keep
   backward compatibility: any allowlisted actor proceeds.
2. **Protocol validation**: `action.value.protocol` must be `agent_hitl_v1` or
   the legacy `orca_hitl_v1`.
3. **State lookup** (`HitlRequestStore` by `request_id`):
   - `resolved` → webhook NOT called; returns locked resolved card + warning.
   - `applied` → webhook NOT called; returns locked receipt card
     (`[已执行 · ...]` / `✅ 已执行`) + toast `该决策已执行`; zero store writes,
     zero webhook forwards, zero dedupe entries.
   - `failed` → webhook NOT called; returns locked failure receipt card
     (`[执行失败 · ...]` / `⚠️ 执行失败`) + toast `该决策执行失败`; zero store
     writes, zero webhook forwards, zero dedupe entries.
   - `invalidated` → webhook NOT called; returns locked invalidated card +
     toast `该决策已失效（对象版本已更新）`.
   - `cancelled` → webhook NOT called; returns locked cancelled card + toast
     `该决策已取消`.
   - `subject_revision` mismatch between button/form action value and stored request →
     fail closed with a locked invalidated card, zero webhook calls.
   - `processing` → evaluated **before** `expires_at` deadline expiry: stale
     reservations (older than `processingLeaseMs`, default
     `DEFAULT_PROCESSING_LEASE_MS = 120000`) are reclaimed to `pending` first so a
     bridge crash never strands a card (and then expire normally if `expires_at`
     has passed); active leases return idempotent fast ACK
     `⏳ 正在处理中，请勿重复点击` + processing card even after `expires_at`. Concurrent clicks never start a second logical delivery;
     transport-level retries of the already-started background delivery may
     resend the same logical event with the same `Idempotency-Key`
     (at-least-once, see §5).
   - expired → record marked expired (clearing `processing: null`); returns
     expired card + warning. If `markExpired` is refused with `reason: 'processing'`
     due to a concurrent active lease, returns the processing fast ACK instead.
   - duplicate `event_id` while pending → warning toast only.
   - unknown request / choice / protocol → error toast.
4. **Atomic reservation**: `hitlStore.beginProcessing(...)` moves
   `pending → processing` exactly once. A concurrent double click loses this
   race and gets `already_processing` without touching the webhook.
5. **Return immediately** with a legal Card 2.0 callback response:

   ```json
   {
     "toast": { "type": "info", "content": "已收到选择，正在同步至 Agent…" },
     "card": { "type": "raw", "data": { "...processing card, zero buttons..." } }
   }
   ```

### Background delivery (tracked promise)

The handler starts a tracked background task and exposes
`handler.waitForIdle()` / `handler.pending` for tests and graceful shutdown.

1. `forwardToWebhook(payload, { messageId, chatId, idempotencyKey })` runs in
   the background. The stable `idempotencyKey` is the logical decision
   identity `hitl:{request_id}` (never `event_id`) and is sent as the
   `Idempotency-Key` header on every retry attempt. A retry click after
   rollback to `pending` — even with a new `event_id` — therefore sends the
   exact same key so upstream side effects are not repeated.
2. On `ok: true`: `hitlStore.commitResolved(...)` atomically advances
   `processing → resolved`, then `patchCard` updates the original message to the
   final locked card. If a concurrent execution receipt already moved the
   record to `applied`/`failed`, the refused late `commitResolved` patches the
   matching locked receipt card instead of the resolved card.
3. On failure/throw after all retries: `hitlStore.rollbackPending(...)`
   atomically returns `processing → pending`, then `patchCard` restores the
   clickable card with `⚠️ 投递 {targetLabel} 失败，请点击重试` so the operator
   can retry safely. Delivery is **at-least-once**: any attempt whose response
   was lost may have been processed upstream, so receivers deduplicate on
   `Idempotency-Key`.

### Local-hitl callback commit mode (`agent-lark-bridge --local-hitl`)

When the bridge runs with `--local-hitl` (or `AGENT_HITL_LOCAL_ONLY=1`),
`AGENT_WEBHOOK_URL` is optional and `createCardActionHandler` receives
`localHitl: true` (`config.localHitl === true`). The synchronous fast-ACK path
and every security gate stay unchanged: operator allowlist (`ALLOWED_USER_IDS`),
card-level `allowed_approvers`, protocol validation,
`subject_revision`/state checks, expiry, dedupe, processing lease/stale
handling, and card in-place patch semantics all still apply.

- Background delivery skips `forwardToWebhook` and the webhook outbox entirely
  and commits directly with
  `hitlStore.commitResolved(request_id, resolution, { lease_id })`.
- On success it patches the original card once with the resolved card and
  records the same sanitized `decision_resolved` audit event (log:
  `Resolved agent_hitl_v1 decision locally (local-hitl)` with `request_id`,
  `choice_id`, `message_id`, `chat_id`; no secrets).
- On a refused commit it reuses the existing terminal-card refusal handling
  (expired/invalidated/cancelled/resolved/applied/failed) and never claims
  resolved. On a store error it logs a sanitized error, rolls back
  `processing → pending` with the retry card only if still processing, and
  never claims resolved.
- With `localHitl: false` (default) the webhook-then-commit path, rollback,
  outbox enqueue, patch and error semantics are unchanged.
- Inbound events (`im.message.receive_v1` / durable inbox) still require a
  webhook. When `localHitl && !config.webhookUrl`, the bridge guards the whole
  inbound path: the handler skips after the existing gates with one sanitized
  warning (`Inbound message forwarding skipped: AGENT_WEBHOOK_URL is not
  configured in local-hitl mode`), `dispatchChat`/`notify` are no-ops, no
  tick/sweep timers are scheduled, `runSweep` is not called (including on
  reconnect), `runInboundSweep` returns `{ chats: 0 }` without calling
  `client.im.message.list` or writing cursors, and pre-existing durable inbox
  files/rows/attempt counters/dead-letter state remain byte-untouched. If an
  inbound inbox directory is configured with no webhook, startup logs one
  sanitized warning that inbound inbox delivery is disabled until
  `AGENT_WEBHOOK_URL` is configured. With a valid webhook plus local-hitl,
  inbound forwarding, timers and sweeps keep working while card clicks still
  commit locally.

### Optional `FEISHU_DOMAIN=feishu|lark`

`FEISHU_DOMAIN` is trimmed and lowercased (process env overrides env file);
empty/unset defaults to `feishu`. Only `feishu` and `lark` are accepted; any
other non-empty value throws `ConfigError` with
`FEISHU_DOMAIN must be one of: feishu, lark.` and never echoes secrets.

- `feishu` maps to `sdk.Domain.Feishu` via `resolveSdkDomain` and keeps the
  connected log text `Feishu/Lark WebSocket connected (open.feishu.cn)`.
- `lark` maps to `sdk.Domain.Lark` and logs
  `Feishu/Lark WebSocket connected (open.larksuite.com)`; an SDK lacking
  `Domain.Lark` fails closed.
- The same mapping applies to `createFeishuClient`, the bridge `Client` and
  `WSClient`, and partial clients created for outbox card patching. Startup
  logs include sanitized `feishu_domain` and `local_hitl` fields.

### Strict Feishu response schema

Every branch — allowed, processing, duplicate, expired, resolved, rejected,
invalid protocol — returns **only** `{ toast?, card? }`. Custom keys such as
`status` are never mixed into the value returned to the WSClient, so SDK
serialization can never fail into `200672`.

### Forwarded payload (default `generic` adapter)

```json
{
  "event_type": "card.action.trigger",
  "protocol": "agent_hitl_v1",
  "request_id": "req_example_approval_001",
  "source_bot": "assistant",
  "goal_id": "goal_example_release",
  "item_id": 1,
  "subject_id": "pr:example-repo#42",
  "subject_revision": "rev-1",
  "choice_id": "approve",
  "choice_label": "✅ 批准",
  "choice_payload": null,
  "input_text": "LGTM",
  "operator_open_id": "ou_example_user_001",
  "event_id": "evt_example_001",
  "triggered_at": "2026-12-15T14:32:05.000Z"
}
```

`messageId` and `chatId` are passed as adapter context rather than mixed into
the generic payload. See §5 for the optional `orca-inbound` adapter.

### Persistent request store (lock-free per-request atomic store, `STORE_VERSION = 2`)

`src/hitl-store.mjs` (`HitlRequestStore`) evolves the single JSON file
(default `<packageRoot>/.runtime/hitl-requests.json`, resolved canonically by
`resolveHitlStorePath`: explicit path > `AGENT_HITL_STORE` > `FEISHU_HITL_STORE`
> env file > package default; blank/whitespace env values are ignored) into
an immutable, monotonic, per-request revision directory
`<file>.d/` (mode `0700`). **No lock, reclaim, or claim files are ever
created**; every cross-process mutation is a kernel-atomic `linkSync` CAS
(`O_EXCL`, no-clobber) on a fresh revision slot.

#### Revision layout and envelope

- Each request id maps to its own files named
  `r-<sha256>.r<6-digit>.json` where `<sha256>` is the **lowercase hex sha256**
  of the UTF-8 `request_id` (`r-<sha256>.r000001.json`, `r-<sha256>.r000002.json`,
  …), stored under prefix-sharded subdirectories of `<file>.d/`:
  `active/<sha256[0..1]>/` for active revisions, `tombstones/<sha256[0..1]>/`
  for compacted tombstones, and `subjects/<sha256[0..1]>/` for subject
  generation envelopes. Legacy flat `r-*.json` and `s-*.json` files directly
  under `<file>.d/` remain transparently readable with lazy write-path
  migration. Case-distinct ids (`aaa` vs `aaG`) therefore never collide, and one
  request's files are never shared with another.
- Every file is written to a fresh `.tmp-<pid>-<uuid>` (mode `0600`) and
  published with `linkSync(temp, target)`; the temp is unlinked afterwards.
  Final revision files are mode `0600`. `linkSync` is the CAS: an existing
  `target` returns `EEXIST` without modifying it.
- Envelope: `{ store_version: 2, revision, write_id, record }`. `write_id` is a
  fresh per-write id; `record` is the normalized request record including
  `status`, `processing`, `resolution`, `execution`, timestamps,
  `subject_generation`, etc.
- **Active lifecycle writes never delete prior revision slots.** Normal
  transitions advance `r000001..r(k)` monotonically, so readers and lagging
  writers can always reconcile against the highest revision. Only
  tombstone-fenced compaction (§ below) unlinks exact enumerated old slots.
- **Mandatory post-link highest-revision re-scan:** after `linkSync` succeeds,
  the publisher re-reads the request's revision directory and requires
  `maxRev === target`. If a higher revision exists — active (`revision_conflict`)
  or a tombstone (`compacted`) — the publish returns `{ ok: false, reason }` and
  never `ok: true`, even though this writer's lower file linked successfully.
  The dominated lower file is inert because readers always select the highest
  valid revision; a compacted tombstone hides it permanently.
- On `EEXIST` (concurrent writer won the slot), the store re-reads the winning
  state once and maps the result from that state (idempotent success, terminal
  guard reason, `already_*`, etc.) or reports `conflict`; it never blindly
  retries a stale payload.

#### Processing lease

A `processing` record holds the reservation inline:
`processing: { lease_id, operator_id, event_id, choice_id, choice_label, input_text, started_at, lease_expires_at }`
with `lease_expires_at = started_at + processingLeaseMs` (default
`DEFAULT_PROCESSING_LEASE_MS = 120000`). There is no separate claim/lock file.
`beginProcessing` is a kernel CAS on the next revision: one concurrent caller
wins; active leases take precedence over `expires_at` and return
`already_processing` without mutating the record, while a stale lease (now past
`lease_expires_at`) is either transitioned to `expired` with `processing: null`
if `expires_at` has passed or taken over by publishing a new revision with a
fresh lease. Likewise, `markExpired` and `resolve` refuse an active `processing`
lease with `{ ok: false, reason: 'processing', record }` even after `expires_at`,
and clear `processing: null` whenever they write a terminal `expired` or
`resolved` record. `commitResolved` / `rollbackPending` require the current
lease id (strict fencing); legacy records without `lease_id` remain readable.

#### Terminal guards

Terminal statuses are `resolved`, `applied`, `failed`, `expired`,
`invalidated`, `cancelled` (plus the compacted tombstone). The terminal guard
runs **before** active-lease or `expires_at` checks (full precedence: terminal
guards → active processing lease guard → `expires_at` deadline expiry):
`resolve` / `beginProcessing` /
`commitResolved` / `rollbackPending` on a terminal record return the
state-derived reason (`already_resolved`, `already_applied`, `already_failed`,
`expired`, `invalidated`, `cancelled`); `markExpired` on `expired` returns
`already_expired`; `invalidate` on `invalidated` and `cancel` on `cancelled`
return an idempotent `{ ok: true }` no-op with zero writes. Other terminal
statuses map per the same table. Every transition that writes a terminal status
clears `processing: null`. A compacted tombstone rejects every method
with `{ ok: false, reason: 'compacted' }` and zero writes. The only terminal
mutation exceptions are: (a) `recordExecution` advances `resolved` to
`applied` or `failed`; (b) an idempotent replay with the same outcome and
matching `execution_id` returns `{ ok: true, idempotent: true, already: true }`
with zero writes; (c) `recordExecutionPatch` updates only card-patch metadata
on `applied`/`failed` without changing status.

#### Tri-state execution receipts (`resolved → applied | failed`)

A `resolved` record means the operator chose; **`resolved` is not execution
success**. The worker/service reports the actual outcome as a tri-state
execution receipt:

- Status enum: `pending`, `processing`, `resolved`, `applied`, `failed`,
  `expired`, `invalidated`, `cancelled` (plus internal `compacted` tombstone).
  Terminal statuses are `resolved`, `applied`, `failed`, `expired`,
  `invalidated`, `cancelled`; `isDecisionResolved` and
  `decision_resolved` are true for `resolved`/`applied`/`failed`.
- `execution` shape (nullable = `null` before a receipt or on legacy records):

```json
{
  "outcome": "applied | failed",
  "summary": "deployed to staging | null",
  "execution_id": "deploy-20261217-1 | null",
  "reported_by": "ci-bot | null",
  "reported_at": "2026-12-17T12:00:00.000Z",
  "card_patched_at": "2026-12-17T12:00:01.000Z | null",
  "card_patch_error": "single-line scrubbed error | null"
}
```

- `recordExecution(requestId, { outcome, summary?, execution_id?,
  reported_by?, now? })` is the core transition; `markApplied` /
  `markFailed` wrap it. `record.resolution` is never modified and only
  `card_patched_at` / `card_patch_error` change after receipt creation.
  `pending`/`processing` receipt reports return `not_resolved`, and unknown ids
  return `not_found`.
- `execution_id` truth table (deduplication/correlation only — **non-fencing**:
  it is never an authentication token, lock, or fencing lease and may be
  reused across different request ids):

| Existing status/outcome | `execution_id` comparison | Result |
| --- | --- | --- |
| not resolved | any | `not_resolved` |
| same outcome (`applied` or `failed`) | equal (both `null` equal) | `{ ok: true, idempotent: true, already: true }`, zero writes |
| same outcome | unequal | `{ ok: false, reason: 'execution_conflict' }` → `EXECUTION_CONFLICT` |
| opposite outcome | any | `already_applied` / `already_failed` |

- **Scrub-before-validate order (F9):** all free-text fields (`summary`,
  `reported_by`, `patch_error`) are typed, then scrubbed at the service layer
  with active config/env secrets (`appSecret`/`appId`/`webhookUrl` and
  `LARK_*`/`FEISHU_*`/`AGENT_WEBHOOK_URL`, including percent-encoded variants),
  then redacted at the store layer by built-in bearer/token/password/
  authorization/API-key assignment and `http(s)://` URL patterns plus the
  optional injected `scrubber`, and only **after** scrubbing checked for length
  (`summary`/`patch_error` ≤ 500 code units, `reported_by` ≤ 128) and rejected
  for control characters (`\u0000-\u001f`, `\u007f-\u009f`, including CR/LF)
  and blank/whitespace values. `execution_id` is 1–128 chars matching
  `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`. Multi-line error objects are reduced
  to their first line and scrubbed before metadata submission.
- **Second card patch (REQ-TRI-006):** after committing `applied`/`failed` (or
  repairing an idempotent retry whose prior patch failed), the service
  best-effort calls `im.message.patch` with a locked Card 2.0 receipt
  (`✅ 已执行` / `⚠️ 执行失败`, title `[已执行 · <bot>] ` / `[执行失败 · <bot>] `,
  no interactive controls, escaped/truncated text ≤ 500). Patch failure is
  non-fatal: state remains committed, output reports `patched: false` and a
  single-line scrubbed `patch_error`, and `card_patched_at`/`card_patch_error`
  metadata is recorded.
- **Pure-read status:** `getStatus(requestId)`, CLI `--status <id>`, and MCP
  `get_decision_status` merge v2 revision files and the legacy single JSON in
  memory, create no `<store>.d/` or temp/marker files, perform no legacy
  import or compaction, and never load credentials, open a network socket, or
  call Feishu. Legacy-only records report `execution: null`; the pure-read path
  is the same clean-cutover-safe read path (`get`/`list` also never write).

#### Register-first subject supersede (`subject_generation` / bound-only `Gmax`)

Requests may carry `subject_id` and `subject_revision` (for example
`pr:<repo>#<number>` and `head_sha`). Sending a new revision uses
**register-first** semantics:

1. Publish revision 1 immediately with `subject_generation: null` (unbound).
   The pending card exists before any generation bookkeeping, so a crash cannot
   lose it.
2. Allocate a generation by publishing a generation file
   `s-<sha256(subject_id)>.g<6-digit>.json` (envelope `{ store_version: 2,
   generation, subject_id, request_id, subject_revision, created_at }`) via
   temp + `linkSync` (bounded retries on `EEXIST`), then bind it by publishing a
   new revision whose `record.subject_generation = G` (retrying up to 3 times
   if the record is still unbound). A duplicate send for an already-bound
   request allocates **no** new generation: it returns idempotently bound to
   the existing generation and only reconciles older bound generations.
3. Compute **bound-only `Gmax`**: scan the subject's generation files and count
   only those `g` whose referenced request's highest valid revision has
   `record.subject_generation === g`. Orphan generation files (referencing an
   unbound/missing request or a mismatched generation, e.g. crash between
   generation allocation and bind) are ignored for `Gmax`.
4. If `Gmax > chosen`, the chosen record self-invalidates (a later generation
   is bound). Otherwise invalidate every same-subject pending/processing record
   bound to a generation strictly `< threshold` (`Gmax` or `chosen`; unbound
   `null`/missing generation treated as `0`). Never invalidate a record bound
   `>= Gmax`; superseded entries report
   `{ request_id, message_id, chat_id, request, record }`.
5. **Active bound `Gmax` and crash-window orphan generation files at or above
   `Gmax` are never pruned** and generation numbers are never reused. During
   compaction, obsolete generation files strictly below bound `Gmax` whose
   referenced requests are terminal or compacted may be pruned to keep
   `subjects/` bounded. Crash-recovery retries (CP1 unbound rev1, CP2 orphan
   generation, CP3 bound rev2 with older pending cards) converge idempotently.
   The duplicate unbound `r000001` race (multiple senders see unbound rev1 and
   bind concurrently) has exactly one rev2 winner; losers adopt `G_winner` on
   `EEXIST`/bind conflict without publishing another revision, and any orphan
   generation files allocated by losers remain on disk untouched for bound-only
   `Gmax` and future allocation numbering.

**Concurrent bind convergence (disk and memory).** Rule A guards allocated
envelopes in `#invalidateOlderGenerations`: an unbound binder (`bound ===
null`) with `allocatedMax >= gmax` skips invalidating lower candidates, so a
higher allocated-but-unbound envelope from a crashed allocator is preserved
(multiple pending records are allowed during that crash window; retry,
completion or terminal handling resumes it without overwriting a terminal
record). Rule B normalizes an unbound candidate at bind time: `pending` and
`invalidated` candidates are reset to `pending` with `invalidated_at`,
`invalidated_reason` and `superseded_by` cleared; a `processing` candidate
keeps `status: 'processing'` and its entire `processing` payload unchanged
(only `subject_generation` and metadata are published); terminal
non-invalidation statuses (`resolved`, `applied`, `failed`, `cancelled`,
`expired`) abort the bind with no allocation or overwrite. Bound-only `Gmax`
is recomputed after bind. Concurrent same-subject binds converge to one
pending record at the highest bound generation; the legacy bound-binder case
still invalidates unbound older pending candidates.

#### Pure-read zero-write path and clean cutover migration

- `get`, `list`, and `getStatus` are **pure-read zero-write**: they never
  create directories, temp files, markers, imports, or compaction output. A
  v2 store merges its highest revision files with the legacy single JSON file
  read-only (revision files are authoritative; a compacted tombstone hides the
  legacy record). Legacy-only records read as `execution: null`. On a
  nonexistent store path, reads touch nothing.
- The legacy v1 single-file parser remains **read-only-import compatible only**
  (no v1 write path). Corrupt legacy or v2 data fails closed with
  `HitlStoreError` (`/corrupt/i`) on read and before any write, never falling
  back to lower revisions or dropping state.
- The first **write** lazily migrates the legacy file at `<file>` (never
  modifying it): each missing legacy request is imported as revision 1 with
  `store_version: 2`, `revision: 1`, all fields preserved and `execution: null`;
  ids that already have revision files are skipped. A non-authoritative marker
  `.migration-v2.json` (`{ version: 2, legacy_fingerprint, imported_count,
  completed_at }`) is written atomically via temp + `renameSync`; marker
  failure or corruption never affects reads. `store.migrate()` performs this
  explicitly and returns `{ ok: true, imported, skipped, legacy_found }`;
  repeated calls are idempotent. Every imported rev 1 goes through the same
  `linkSync` CAS and mandatory post-link highest-revision/tombstone re-scan as
  normal publishes: if a higher revision or `compacted` tombstone dominates the
  linked slot, migration fails closed with `{ ok: false, reason: 'compacted' |
  'revision_conflict', imported, skipped, legacy_found: true }`, never counts
  the dominated import as imported, leaves the tombstone intact, and writes no
  success marker.
- **Clean cutover runbook (no concurrent v1/v2 processes):**
  1. Stop/drain: drain in-flight callbacks until `processing` is empty, then
     stop the old bridge and any one-shot sender processes using the legacy
     single-file store. On macOS restart via `launchctl kickstart -k` only
     **after** drain; on Linux stop/restart the service unit after drain.
  2. Upgrade to the v2 release and start the new bridge on the same store
     path. Do **not** run old (v1 single-file writer) and new (v2 revision
     store) processes concurrently against the same file; migration reads the
     legacy file once and old writers would not see v2 revisions.
  3. Perform one write (for example sending a card) or call `migrate()`; verify
     `<file>.d/r-<sha256>.r000001.json` entries and `.migration-v2.json`
     exist while the original legacy file is untouched (same bytes/inode/mtime).
  4. Exercise one preview card round-trip before switching production traffic.
- **Rollback / downgrade caveat:** revisions written by v2 (`<file>.d/`) are
  not understood by pre-v2 builds. Rolling back to a pre-v2 release after
  cutover requires first stopping all v2 processes and restoring the legacy
  single file from backup (the v2 migration never mutates it, so the original
  file remains the downgrade snapshot); do not point v1 at a live v2 store.

#### Terminal-threshold tombstone-fenced compaction

- After a successful write, if the number of distinct request revision groups
  exceeds `COMPACT_AFTER_RECORDS = 2000` and the count of **terminal** records
  (`terminalCount` over `resolved`, `applied`, `failed`, `expired`,
  `invalidated`, `cancelled`) is `> 2000`, compaction removes at most
  `excess = terminalCount - 2000` records. A mixed store of 1500 pending +
  1000 terminal has `terminalCount = 1000` and does **not** compact.
- Only records older than `COMPACT_MIN_AGE_MS = 60000` are eligible; `resolved`
  additionally requires `age >= RESOLVED_COMPACT_MIN_AGE_MS = 86400000` (24h);
  `applied`, `failed`, `invalidated`, `cancelled`, `expired` need only the 60s
  grace. Candidates are chosen oldest `updated_at` first up to `excess`.
- Each candidate is re-read before publishing: if its status, `updated_at`,
  revision, or revision set changed since ranking, it is skipped (no
  over-pruning). The compaction publishes a **tombstone** as the next revision
  with `record = { request_id, status: 'compacted', compacted_at }` using the
  same `linkSync` CAS into `active/<sha256[0..1]>/` and mandatory post-link
  re-scan. If a concurrent writer won that slot (`EEXIST`) or a higher revision
  exists, compaction aborts with no unlink. Only after a successful tombstone
  publish does it promote the tombstone into `tombstones/<sha256[0..1]>/`,
  remove the active copy, and unlink the exact enumerated old slots
  `r000001..r<k>` for that request id — never wildcards, never non-enumerated
  files, and the tombstone itself is retained forever in `tombstones/`.
- Readers treat a highest-revision `compacted` tombstone as absent: `get`
  returns `null`, `list`/`getStatus` omit it, and every mutation returns
  `{ ok: false, reason: 'compacted' }` with zero writes. A lagging writer that
  recreates a lower slot (`<= k`) after unlink may win `linkSync`, but the
  mandatory post-link re-scan sees the higher tombstone and fails closed
  `compacted`. A one-time crash-cleanup scan on the next write path validates
  the tombstone's full envelope AND filename hash / `record.request_id`
  binding (and every lower group member) before unlinking any enumerated
  revision `< tombstoneRev` when a crash occurred between the tombstone
  publish and unlink; a corrupt or hash-mismatched highest file fails closed
  `corrupt` with zero deletions. Orphan `.tmp-*` files older than 10 minutes are
  removed only on the write path; pure reads ignore and never delete them.

Record shape (same fields persisted inside revision envelopes):

```json
{
  "request_id": "req_example_approval_001",
  "status": "pending | processing | resolved | applied | failed | expired | invalidated | cancelled",
  "processing": {
    "lease_id": "00000000-0000-4000-8000-000000000001",
    "operator_id": "ou_example_user_001",
    "event_id": "evt_example_001",
    "choice_id": "approve",
    "choice_label": "✅ 批准",
    "input_text": "",
    "started_at": "2026-12-15T14:32:05.000Z",
    "lease_expires_at": "2026-12-15T14:32:35.000Z"
  },
  "last_error": null,
  "request": { "...DecisionRequest snapshot..." },
  "message_id": "om_example_msg_001",
  "chat_id": "oc_example_chat_001",
  "created_at": "2026-12-15T14:00:00.000Z",
  "updated_at": "2026-12-15T14:32:05.000Z",
  "expires_at": "2026-12-16T12:00:00+08:00",
  "subject_generation": 1,
  "invalidated_at": null,
  "cancelled_at": null,
  "resolution": {
    "choice_id": "approve",
    "choice_label": "✅ 批准",
    "input_text": "LGTM",
    "operator_id": "ou_example_user_001",
    "resolved_at": "2026-12-15T14:32:05.000Z",
    "event_id": "evt_example_001"
  },
  "execution": null
}
```

`execution` is `null` until an execution receipt is recorded, then holds the
tri-state receipt object shown above; `resolution` remains immutable.

## 3.1 MCP `wait_for_decision` (local-only polling)

`wait_for_decision` is the eleventh of fourteen local MCP tools
(`src/mcp-wait.mjs`); it pairs with `agent-lark-bridge --local-hitl` to close
the decision loop without a webhook.

- Inputs: `request_id` (required, `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`),
  optional `store_path`, optional `timeout_ms` (integer `0..600000`, default
  `30000`), optional `poll_interval_ms` (integer `10..5000`, default `500`).
- Pure local and credential-free: it never calls Feishu or a webhook and reads
  the shared `HitlRequestStore` resolved by precedence explicit
  `store_path` > programmatic store path > configured store path >
  `AGENT_HITL_STORE` > `FEISHU_HITL_STORE` > default. No network call and no
  store write occurs.
- Terminal statuses are `resolved`, `applied`, `failed`, `cancelled`,
  `invalidated` and `expired`; only a `pending` record whose `expires_at` has
  passed is reported as effective `expired` without mutating the store. A
  `processing` record past `expires_at` continues polling until it commits to a
  terminal status, reverts to `pending`, or hits `timeout_ms`.
  A terminal result returns `ok: true`, `timed_out: false`, `status`,
  `decision_resolved`, `resolution`, `execution`, request/message/chat
  metadata, `waited_ms` and `poll_count` (no error `code`).
- Timeout returns `ok: true`, `timed_out: true`, `code: "TIMEOUT"`,
  `tool: "wait_for_decision"`, `found`, the latest status fields and bounded
  `waited_ms`; callers should keep `timeout_ms` short and re-call. A missing
  record (on the first poll or if it vanishes during polling) returns
  `code: "NOT_FOUND"` (with `expired: false`); store read/construct
  failures return a sanitized `code: "STORE_ERROR"`; an internal abort signal
  returns `code: "CANCELLED"`.
- Concurrency cap: each MCP server instance bounds concurrent
  `wait_for_decision` calls to `serverOptions.maxConcurrentWaiters` (positive
  integer) or `AGENT_LARK_MCP_MAX_CONCURRENT_WAITERS` (positive integer,
  default `128`). When `active_waiters >= max_concurrent_waiters`, additional
  calls fail fast with `ok: false`, `code: "TOO_MANY_WAITERS"`,
  `tool: "wait_for_decision"`, `max_concurrent_waiters`, and `active_waiters`
  (with `timed_out: false`, `waited_ms: 0`, `poll_count: 0`).
- `runMcpStdio` (`src/mcp/stdio.mjs`) dispatches newline-delimited JSON-RPC
  messages concurrently (tracking in-flight promises in a pending set) so a
  long-running `wait_for_decision` call does not block `ping`, other tool
  calls, or `notifications/cancelled`. Sending `notifications/cancelled` with
  the matching `requestId` aborts the per-request `AbortController` and
  suppresses any response for the cancelled request per MCP cancellation
  semantics. Keeping `timeout_ms` short and re-calling is still recommended so
  clients bound resource usage and handle reconnects cleanly.

## 3.2 Durable inbound inbox — Doorbell + Pull/Ack (v0.9.1 Slice 1)

When `AGENT_LARK_INBOUND_INBOX_DIR` is set, the bridge persists each inbound
event before dispatch in an immutable, revisioned local inbox partitioned into
private (`0700`) subdirectories: active records (`received`, `in_flight`,
`dispatched`) live under
`<inboxDir>/active/i-<sha256_hex(canonicalJSON([message_id]))>.r<6-digit>.json`
(mode `0600`), terminal records (`acked`, `recalled`, `dead_letter`, including
post-terminal recall annotations) live under
`<inboxDir>/terminal/i-<sha256_hex(canonicalJSON([message_id]))>.r<6-digit>.json`
(mode `0600`), and per-chat sweep cursors remain under `watermarks/`. Legacy
flat-directory files directly under `<inboxDir>/` remain readable as a
backward-compatible fallback until migrated or expired. Writers publish a fully
written temp file via exists-only `linkSync` CAS (never `renameSync`); the
entire envelope is scrubbed before every write. When a record transitions into a
terminal state, the terminal revision is published into `terminal/` and, after
post-link verification succeeds, superseded revisions in `active/` (and legacy
root) are unlinked best-effort (`gc()` cleans any remaining stale `active/`
copies left after a crash). Hot-path scans (`snapshot()`, `peekUnacked()`,
`claimInboundQueue()`) read only `active/` plus any legacy root files, keeping
idle ticks and non-threaded claims O(active); `resolveAppendOf()` consults
`terminal/` only when `appendMerge` is enabled and the candidate batch has a
non-empty `root_id`, while point lookups (`recordFor()`, `enqueue()`,
`ackInboundMessages()`, `markRecalled()`) and full-history operations
(`status()`, `listByChat()`, `gc()`) read across `active/`, `terminal/`, and
legacy root. Delivery states are `received` → `in_flight` → `dispatched` →
`acked`, plus terminal `recalled` and `dead_letter`; enrichment is a separate
fenced lease `pending` → `claimed` → `done | failed`. A group is dispatchable
only when every member is `received` with enrichment `done` or `failed`.

**Context hints.** Derived inbound payloads and durable inbox records carry the
additive deterministic `context_hint` (`src/context-hint.mjs`):
`{ has_explicit_mention: boolean, thread_root_id: string,
related_request_id: string | null }`. `has_explicit_mention` is true for a
non-empty `mentions` array or `/@_all\b/` in content; `thread_root_id` is the
trimmed `root_id` (empty string when absent/blank/control/non-string; it never
falls back to `parent_id`); `related_request_id` looks up candidate ids
`[thread_root_id, trimmed parent_id]` against store records with matching
`message_id` and non-empty `request_id` (root preferred, then lexicographically
smallest id, else `null`). The function is pure/deterministic and never
throws. Legacy single-message bridge payloads always include the additive
top-level hint; enqueue persists normalized hints on new records (legacy
records remain readable), and `buildBatchPayload` sets top-level normalized
`context_hint` from the first ordered record's stored hint or deterministic
derivation (`related_request_id: null`).

**Opt-in topic batching by thread root.** With
`AGENT_LARK_INBOUND_BATCH_BY_ROOT=true` (boolean, default `false`) and the
inbox enabled, fresh and requeued messages partition by
`(chat_id, trimmed root_id)`: non-empty roots never mix with each other or the
empty-root chat fallback; existing non-null groups claim first ascending, then
non-empty roots ascending, then empty-root fallback last. Topic batch ids are
`sha256Hex(canonicalTuple([chatId, "root", rootId, ...sortedIds]))`
(`deriveTopicBatchId`); empty roots keep the existing `deriveBatchId`. Bridge
`dispatchChat` drains all claimable groups in a bounded loop while sends
succeed and stops at the first failure leaving unclaimed/failed groups for
retry; gateway idempotency keys remain `inbound:<batchId>` (no suffix).
Consumer `peekUnacked`/pull and claim expose/claim the same topic partitions
while ACK stays by `message_id`; default `false` preserves existing batch
ids/order/keys/peek grouping, and watermark/ACK/retention/GC are unchanged.

**Additive recall, append and intent fields.** Derived inbound payloads and
inbox records extend `context_hint` deterministically to
`{ has_explicit_mention, thread_root_id, related_request_id, delivery_intent
}` where `delivery_intent` (first match wins, case-sensitive) is `steer` when
`has_explicit_mention` is true, a `related_request_id` is non-null, or the
message text (leading whitespace trimmed; rejected if it contains any C0/C1
control character) starts with `/steer`, `!steer` or `/stop` followed by
end-of-string or whitespace; otherwise `queue` (so `/steerx` and `/stopping`
stay `queue`). With
`AGENT_LARK_INBOUND_EARLY_FLUSH` (default `true` when the inbox is enabled)
steer intents bypass the coalesce window and are eligible on the next claim
without preempting an in-flight batch; `AGENT_LARK_INBOUND_APPEND_MERGE`
(default `true`) attaches additive `append_of` (`{ batch_id, message_ids,
root_id }` or `null`) when a fresh follow-up batch belongs to the same thread
root as a prior non-recalled batch; delivered batch bytes are immutable and
never edited. Incoming `im.message.recalled_v1` events mark matching
`received`/`dispatched` records `recalled` and annotate
`in_flight`/`acked`/`dead_letter` records with `recalled_at`/`recall_type`/
`recall_source` (terminal; excluded from pull/peek/claim/requeue/retry/sweep;
`ackInboundMessages`, MCP `ack_inbound_messages`, and CLI
`agent-lark-ui inbox ack` return a `recalled` bucket and never `acked`). A
claimed batch with a
recalled member aborts before the webhook POST with zero calls and releases:
recalled members become `recalled`, peers return to `received`. Outbound recall is
`agent-lark-ui recall --message-id <id> [--json]`: it calls
`im.message.delete({ path: { message_id } })` exactly once, never calls
`im.message.update` or edits the HITL request store, and fails closed with a
flat sanitized `FEISHU_API_ERROR` (exit 1; invalid id/config exit 2).

**One-step send ACK.** Live card sends and replies can pass additive
`ack_message_id` (1..256 chars) and optional `ack_lease_id` (1..128 chars;
required for `in_flight` records) via CLI `--ack-message-id`/`--ack-lease-id`
or MCP `send_decision_card` fields. The flow is send → persist/readback →
ACK last → reaction: preflight validates without sending or creating the
inbox dir, an already-acked target is an idempotent no-op with no duplicate
card, `dead_letter` fails closed, and any send/feed/dry-run/failure path
never ACKs. A post-send ACK failure returns `INBOUND_ACK_FAILED` without
hiding the delivered card or retrying it; `--no-reaction` suppresses the
reaction cue. Reply can pass `--lease-id` for fenced `in_flight` ACK with
bounded wait, exiting zero after a delivered reply and reporting recall
annotation as terminal `recalled`.

**Doorbell invariant.** The gateway stays a v0.9.1 Doorbell: Slice 1 does not
rotate `Idempotency-Key` or `batch_id`. For an exact dispatched membership the
key is `inbound:<batch_id>` where
`batch_id = sha256_hex(canonicalJSON([chat_id, ...sorted message_ids]))`.
Delivery remains at-least-once; a full-batch retry reuses the same key and a
partial replay derives a fresh key for its smaller membership. Receivers
deduplicate on `Idempotency-Key`.

**Pull/Ack consumer surface.** `src/inbox-consumer.mjs` is shared by
`agent-lark-ui inbox pull|ack` and the three MCP inbox tools. All consumer
paths resolve config with `requireCredentials: false` and fail
`INBOX_NOT_CONFIGURED` with zero writes when the inbox dir is unset.

- `peekUnacked` / `peek_inbound_inbox` is strictly read-only: a missing inbox
  dir returns an empty preview and stays absent; no file writes, leases,
  pruning or clock reads. It previews `received`, `in_flight` and `dispatched`
  records with additive `enrichment`, `enrichment_attempts`,
  `enrichment_error`, `enrichment_lease_expires_at`, `claimable` fields.
  Pending-enrichment records form preview-only `claimable: false`,
  `batch_id: null` groups per `(chat_id, enrichment)` ordered after claimable
  groups. Main groups order by `chat_id`, state rank (`in_flight`,
  `dispatched`, `received`), then `batch_id`; members order by `(received_at,
  message_id)`. CLI `pull --peek` defaults to limit 50 (1..500, `chat_id`
  filter); JSON output is `{ok, mode:'peek', batches, total_batches,
  truncated}`.
- `claimBatch` / `claim_inbound_batch` reclaims expired delivery and
  enrichment leases first, then claims one whole dispatchable group per call
  under a single shared per-group `lease_id` / `lease_expires_at`, bumping
  `attempts` and publishing members in deterministic `(received_at,
  message_id)` order. All-or-nothing: any member CAS loss stops forward
  publishing, rolls back already-published members in reverse order through
  lease-fenced CAS (restoring prior `batch_id`/`attempts` and clearing lease
  fields) and returns `[]`; it never reselects a subset or overwrite-retries.
  A rollback CAS loss leaves that member `in_flight` under the shared lease
  until `reclaimExpiredLease` recovers it after `lease_expires_at`. CLI
  `pull --claim` claims up to `--limit` groups (default 1, 1..50) and returns
  `{ok, mode:'claim', batches, claimed_count}`; an empty inbox is
  `claimed_count: 0` with zero writes.
- `ackClaimed` completes one `in_flight` record only with the matching
  unexpired `lease_id`, clearing lease fields and setting `acked_at`; typed
  `InboundInboxError` codes are `INBOX_RECORD_NOT_FOUND`,
  `INBOX_INVALID_TRANSITION`, `INBOX_LEASE_REQUIRED`,
  `INBOX_LEASE_MISMATCH`, `INBOX_LEASE_EXPIRED` and `INBOX_CAS_CONFLICT`.
- `completeEnrichment` and `failEnrichment` accept an optional `leaseId`
  fencing token matching the `enrichment_lease_id` minted by
  `claimEnrichment`. Recalled records still return as a no-op before lease
  checks, and omitting `leaseId` (`undefined`/`null`) preserves backward
  compatibility for legacy callers. When `leaseId` is provided, transitions
  validate token format (`INBOX_LEASE_REQUIRED`), verify
  `current.enrichment_lease_id === leaseId` (`INBOX_LEASE_MISMATCH`), and
  require a finite `enrichment_lease_expires_at > nowMs`
  (`INBOX_LEASE_EXPIRED`). The bridge enricher (`enrichRecord`) forwards
  `enrichment_lease_id` to both transitions and skips `failEnrichment` when
  `completeEnrichment` fails with a lease-fencing or conflict error
  (`INBOX_LEASE_MISMATCH`, `INBOX_LEASE_EXPIRED`, `INBOX_CAS_CONFLICT`,
  `INBOX_INVALID_TRANSITION`).
- `ackInboundMessages` / `ack_inbound_messages` / CLI `inbox ack` deduplicates
  ids in order and returns `{ok, acked, already_acked, received, in_flight,
  dead_letter, recalled, unknown, errors}` (plus `mode:'ack'` on CLI/MCP). Repeat calls
  report `already_acked`; `dead_letter` is a no-op; `dispatched` ACKs directly;
  `received` and lease-less/mismatched/expired `in_flight` stay in their bucket
  with typed errors and `ok: false`. CLI `ack` accepts repeatable
  `--message-id`, comma-separated `--message-ids`, and optional `--lease-id`
  (1..128 chars); ids must be 1..256 chars, 1..500 total, no blanks/controls;
  exit 0 only when `ok: true`, else 1 (usage 2). MCP schemas are closed with
  limits `peek.limit` 1..500 default 50, `claim.limit` 1..50 default 1,
  `message_ids` 1..500, optional `lease_id`; invalid numeric bounds return
  `INVALID_TOOL_ARGUMENTS`. Injected `inboxNow` controls claim/ack timestamps.

**Logs, GC, and sweep seconds.** Bridge dispatch emits structured
`inbound_dispatch` (`outcome: 'succeeded' | 'failed_retry'`, `chat_id`,
`batch_id`, `attempt`, `message_count`, `message_ids`, `http_status`) and
`inbound_dead_letter` (`reason: 'dispatch_failed' | 'ack_timeout'`, same
batch fields, sanitized `error` or `null`). All error log values pass through
`sanitizeError` (closed whitelist `{name, message, status, code, feishu_code}`,
configured secrets and Authorization/Bearer scrubbing; no `config`, `headers`,
`request`, `response`, `stack` or `cause`). `gc()` prunes per-record revisions
older than the newest `maxRevisionsPerRecord`
(`DEFAULT_MAX_REVISIONS_PER_RECORD = 2`, valid 1..100), pre-validating every
revision in a group and skipping the whole group on corruption or
inconsistency; an active `in_flight` lease defers pruning; concurrent ENOENT
is ignored; it returns `{removed, prunedRevisions}` and remains idempotent.
Reader/transition paths tolerate vanished lower revisions (ENOENT) and never
fall back past a corrupt highest revision. History sweep (`runInboundSweep`)
converts `start_time` to floored Unix seconds immediately before
`client.im.message.list` (for example `2_000_000_000_000` ms with a one-day
bootstrap becomes `1_999_913_600`; fractional milliseconds floor down), while
persisted per-chat sweep cursors remain milliseconds.

## 4. Sending a decision card

```sh
# Send one DecisionRequest JSON file as Feishu/Lark Card 2.0
node bin/agent-lark-send.mjs \
  --chat-id oc_example_chat_001 \
  --request examples/approval-request.json \
  --json
# -> {"ok":true,"request_id":"...","message_id":"om_...","card_schema":"2.0"}

# Inspect the card JSON without calling Feishu
node bin/agent-lark-send.mjs \
  --request examples/single-choice-request.json \
  --dry-run --json

# Preview into an isolated store (production state untouched)
node bin/agent-lark-send.mjs --chat-id oc_example_chat_001 \
  --request examples/approval-request.json \
  --store /tmp/hitl-preview-store.json --json

# Record a resolved choice's execution receipt (resolved -> applied | failed)
node bin/agent-lark-send.mjs --apply req_example_approval_001 \
  --summary "deployed" --execution-id deploy-1 --reported-by ci-bot \
  --store .runtime/hitl-requests.json --json
node bin/agent-lark-send.mjs --fail req_example_approval_001 \
  --summary "deploy failed" --json

# Pure-read status (no credentials, no Feishu call, zero disk writes)
node bin/agent-lark-send.mjs --status req_example_approval_001 \
  --store .runtime/hitl-requests.json --json

# Restrict a card to named approvers (post-compilation attach; exit 2 on
# invalid open_ids before any Feishu call)
node bin/agent-lark-send.mjs --chat-id oc_example_chat_001 \
  --request examples/approval-request.json \
  --allowed-approvers ou_owner11,ou_partner2 --json

# Feed dedup/coalescing guard (opt-in; AGENT_LARK_FEED_DEDUP_PATH or
# --feed-dedup-path; priority approval/critical always bypasses)
node bin/agent-lark-send.mjs --chat-id oc_example_chat_001 \
  --request examples/approval-request.json \
  --feed-dedup-path .runtime/feed-dedup.json --json
```

The delivered request is persisted into `HitlRequestStore` so the
`card.action.trigger` callback can match it by `request_id`.

**Feed dedup/coalescing guard (v0.8.0 Slice 2, `src/feed-dedup.mjs`).**
Opt-in via `AGENT_LARK_FEED_DEDUP_PATH` / `FEISHU_FEED_DEDUP_PATH` env or
`--feed-dedup-path <path>` (CLI), per-call opt-in
`send_decision_card.feed_dedup` (MCP live sends only; forbidden with
`dry_run: true` and never auto-enabled from env/config), or `feedDedup`
injectable (service). When configured, `decide({ chatId, dedupKey, priority,
urgency, subjectId, eventType, at })` runs BEFORE any Feishu call in this
locked order:

1. **Priority bypass**: any of `priority === 'approval'`,
   `priority === 'critical'`, `urgency === 'critical'`, or
   `eventType === 'approval'` always sends
   (`{ action: 'send', reason: 'priority_bypass' }`) — never suppressed or
   coalesced, and never counts against the non-priority burst cap.
2. **Canonical key**: `chatId` / `dedupKey` trimmed, NFC-normalized,
   case-sensitive (`ou_A` ≠ `ou_a`), rejected when empty/control/over-length
   (`FEED_CHAT_ID_MAX = 128`, `FEED_DEDUP_KEY_MAX = 512`); the record key is
   `sha256Hex(JSON([chatId, dedupKey]))`.
3. **Cooldown** (default `cooldownMs = 30000`): within cooldown of the last
   send for the same key → `{ action: 'suppress', reason:
   'cooldown_active', suppressed_count, next_allowed_at }`.
4. **Burst cap** (separate `burstWindowMs = 300000`, `burstCapPerWindow = 5`,
   chat-wide): past cooldown but ≥ cap sends in the window →
   `{ action: 'coalesce', reason: 'burst_cap_exceeded', ... }`.
5. Otherwise the send is recorded and `{ action: 'send', reason:
   'within_burst_budget' }` returns.

Every suppress/coalesce emits one `feed_suppressed` audit event and surfaces a
non-blocking `warnings[]` entry on the caller's result envelope
(`FEED_SUPPRESSED` / `FEED_COALESCED`, each `{ code, reason, suppressed_count,
next_allowed_at }`); priority bypass never warns. The reservation is atomic
across processes via the same versioned revision CAS protocol as the outbox
(`f-<hash>-rNNNNNN.json`, `wx` temp + `fsync` + `linkSync`); compaction
publishes a full active-window `type: 'snapshot'` revision `r(k+1)` via
`linkSync` CAS **before** unlinking `r1..rk` (`FEED_COMPACT_AFTER_REVISIONS
= 32`) so a racing reservation never loses active cooldown/burst state.

Receipt flags:
`--apply <id>` / `--fail <id>` (mutually exclusive with
`--invalidate`/`--cancel`/`--status` and with `--request`), optional
`--summary <text>`, `--execution-id <id>`, `--reported-by <label>`, and
`--dry-run` (previews the receipt card without store mutation or credentials).
`--status <id>` reports found `{ok:true, found:true, request_id, status,
decision_resolved, resolution, execution, message_id, chat_id, created_at,
expires_at, updated_at}` or `{ok:false, code:'NOT_FOUND', found:false,
request_id, message}` with exit 1. CLI exit codes: `0` success/idempotent/
found; `1` conflict/not-found/not-resolved/store error; `2` usage/validation.
Error codes include `NOT_FOUND`, `NOT_RESOLVED`, `ALREADY_APPLIED`,
`ALREADY_FAILED`, `EXECUTION_CONFLICT`, `STORE_ERROR`.

MCP (`agent-lark-mcp`) exposes the same surface additively across fourteen
closed-schema (`additionalProperties: false`) tools: the original six tools
(`list_decision_templates`, `get_decision_template_schema`,
`get_ui_blocks_schema`, `send_decision_card`, `invalidate_decision_card`,
`cancel_decision_card`) plus `mark_decision_applied`,
`mark_decision_failed`, and `get_decision_status` (the 9 pre-existing tools
unchanged), the 10th read-only tool `get_decision_metrics` (`since` ISO bound,
`reconcile` backfill, `store_path`; reads real outbox counts via a read-only
store when configured), the 11th tool `wait_for_decision` (§3.1), and the
12th–14th inbox tools `peek_inbound_inbox`, `claim_inbound_batch` and
`ack_inbound_messages` (§3.2). Mark tools accept `request_id`, optional
`summary`, `execution_id`, `reported_by`, `store_path`, `dry_run`;
`get_decision_status` accepts `request_id` and optional `store_path` and is
always pure-read, credential-free, network-free and zero-write.
`get_decision_metrics` validates ALL arguments before any side effect —
invalid arguments return `INVALID_TOOL_ARGUMENTS` with zero disk writes. MCP
errors use the same vocabulary (including `EXECUTION_CONFLICT`) with
single-line scrubbed messages.

**MCP runtime-root path containment.** Every MCP tool argument accepting a
local filesystem path (`store_path` on store-backed tools and
`feed_dedup.file_path` on `send_decision_card`) is confined to the server's
allowed runtime root: the parent directory of the server-configured store path
(`serverOptions.storePath`, `configuredConfig.hitlStorePath`,
`AGENT_HITL_STORE`, or `FEISHU_HITL_STORE`), or `<cwd>/.runtime` when none is
configured. Path traversal (`..`), absolute paths outside the allowed runtime
root, symlinks resolving outside the root, and non-regular files (such as FIFOs
or device nodes) fail closed with `INVALID_TOOL_ARGUMENTS` before any store or
filesystem side effect.

**Opt-in MCP `feed_dedup`.** `send_decision_card` adds one optional property
`feed_dedup` (`{ file_path, dedup_key?, cooldown_ms?, burst_window_ms?,
burst_cap_per_window? }`; required `file_path` string 1..4096 chars, optional
`dedup_key` 1..256, `cooldown_ms` integer 0..86400000 default 30000,
`burst_window_ms` integer 0..604800000 default 300000,
`burst_cap_per_window` integer 1..1000 default 5, requiring
`burst_window_ms >= cooldown_ms`). Invalid types/ranges, unknown keys, blank
or control-character paths/keys, `burst_window_ms < cooldown_ms`, and use with
`dry_run: true` fail `INVALID_TOOL_ARGUMENTS` (paths under
`arguments.feed_dedup...`) before compile, channel init or filesystem writes.
When present on a live send, the path resolves from server cwd and the guard
uses the injected clock, default key
`mcp:${subject_id ?? 'none'}:${request_id}:${kind ?? 'decision'}`, priority
`approval` iff `kind === 'approval'` else `normal`, urgency
`request.urgency ?? 'normal'`, `feedSubjectId` `subject_id ?? null`, and
`eventType` `approval` iff kind approval else `null`; `channels/feishu.mjs`
forwards `feedDedup`, `feedChatId`, `feedDedupKey`, `feedPriority`,
`feedUrgency`, `feedSubjectId` and `feedEventType` unchanged to
`sendDecisionRequest`. Suppressed/coalesced sends return
`{ ok: true, dry_run: false, template, request_id, card_schema: "2.0",
warnings: [{ code: "FEED_SUPPRESSED" | "FEED_COALESCED", reason,
suppressed_count, next_allowed_at }] }` (compiled warnings prepended when
present) with no `message_id` and no HITL store persistence; approval priority
bypasses suppression; repeated calls in cooldown return the same warning
shape. When `feed_dedup` is absent, MCP behavior, output shape and disk writes
are unchanged and MCP does not auto-enable feed-dedup from environment or
config. `send_decision_card` also accepts optional semantic `intent`
(`success | info | warning | error`, validated before compile/channel/store
effects; invalid values return `INVALID_TOOL_ARGUMENTS` at
`arguments.intent`). Live sends resolve the Store canonically (`store_path` >
configured `storePath` > `AGENT_HITL_STORE` > `FEISHU_HITL_STORE` > package
default; unresolved/blank paths fail closed with `STORE_PATH_UNRESOLVED`),
persist via `registerAndSupersede`, and verify a fresh readback confirming
strict identity binding (`message_id`, `chat_id`, `request_id`) and a valid
post-registration lifecycle `status` (`pending`, `processing`, `resolved`,
`applied`, `failed`, `invalidated`, `cancelled`, `expired`) rather than
requiring `pending` exclusively (so concurrent operator clicks or concurrent
supersession do not trigger false orphan overwrites; when readback observes
`invalidated` with `superseded_by`, the sender best-effort patches the newly
sent card with the recorded supersession reason instead of writing a readback
error). Persist rejection (`ok: false` or thrown error) or readback failure returns
`{ ok: false, code, message, persisted: false, delivery: "orphan", request_id,
message_id, chat_id, orphan_card_patched, error: { code: "STORE_PERSIST_FAILED"
| "STORE_READBACK_FAILED" | "STORE_PATH_UNRESOLVED", message, reason? } }` (MCP
`send_decision_card` retains top-level `code` and `message` alongside nested
`error` for backward compatibility) and
best-effort patches the already-sent card to an invalidated state without
marking the decision resolved or patching superseded cards.

**Intentional CLI vs MCP surface differences.** `agent-lark-send` (CLI) and
MCP `send_decision_card` share the same delivery and template-compilation core
but intentionally expose surface-appropriate options: MCP `send_decision_card`
accepts structured `feed_dedup` tuning (`cooldown_ms`, `burst_window_ms`,
`burst_cap_per_window`, `dedup_key`) and `composer_adapter_name` (named
programmatic adapter) while omitting process-level subcommands and template
file loading; CLI `agent-lark-send` exposes `--feed-dedup-path`,
`--template-file`/`--templates-dir`, `--capability-profile`,
`--composer-timeout`, and standalone `--outbox-status`/`--outbox-drain`/
`--outbox-path`/`--outbox-concurrency` and `--metrics` commands. Subtracting
defaults stay identical across MCP dry-run/live paths,
CLI and templates: omitted `allow_input` and template compilation across all
eight built-ins, external templates and raw requests normalize to
`allow_input: false` with no rendered `input`/`form` control, and
default/recommended options keep `style: "primary"` in their original order
while explicit option styles are preserved verbatim (MCP never reorders or
rewrites options).

### Scene templates (safe semantic blocks)

Alongside raw `agent_hitl_v1` requests, `agent-lark-send --template <name>` and
MCP `send_decision_card` compile structured evidence with built-in templates to
safe semantic `blocks[]` and Card 2.0 (12 types: `summary`, `table`,
`callout`, `collapsible`, `image`, `divider`, `actions`, `metric_row`,
`checklist`, `diff_summary`, `review_bug_matrix`, `review_round_matrix`), never
raw Card JSON. `review_round_matrix` renders the auto-aggregated five-column
(`缺陷类别`, `P0`, `P1`, `P2`, `合计`) matrix from `review_rounds[]` using the
shared native-table renderer and emits `REVIEW_MATRIX_CELL_WIDTH_EXCEEDED`
when a custom profile falls back away from `native_table`:

- `pr-review` — PR Review / Gate 2 approval (`approve_merge`, `hold`).
  Structured `review_rounds[]` (1–4 dense rounds `{ round, verdict, p0, p1,
  p2, resolved: { p0, p1, p2 }, url }` — all seven keys required) auto-aggregates
  into a five-column `review_round_matrix` and sum-consistent summary prose
  (`**评审轮次汇总**：共 … 轮；累计发现 …；累计已解决 …；最终剩余 …。`), with
  round links rendered safely; legacy `review_bug_matrix`
  (`{ categories: [{ category, p0, p1, p2 }] }`) remains supported and
  mutually exclusive with `review_rounds` (`CONFLICTING_REVIEW_EVIDENCE`).
  Optional `plan_summary` and `change_highlights[]` (`{ module, summary,
  files? }`, max 20) render ordered collapsible details; low-signal summaries
  (empty/placeholder, diff-stats-only, bare URL) emit a deterministic
  `LOW_SIGNAL_SUMMARY` warning (one per low-signal candidate field, with
  `field` = `plan_summary | change_highlights | diff_summary |
  evidence_markdown`) without throwing. Optional
  `review_links` (`[{ label, url }]`) renders safe-protocol clickable links
  beside the matrix (unsafe schemes dropped with a warning, labels preserved).
  Card density is selectable: CLI `--layout-hint compact|executive|detailed`
  (default `detailed`) or MCP `send_decision_card.layout_hint`.
- `contract-change` — Contract Change / Gate 1 approval
  (`approve_contract`, `revise_contract`, `reject_contract`).
- `tech-decision` — architecture decision approval with comparison table
  (`approve_decision`, `revise_decision`, `reject_decision`).
- `execution-blocked` — Execution Blocked / unblock plan approval with
  comparison table (`retry_execution`, `switch_approach`, `escalate_manual`,
  `abort_operation`).
- `info-request` — Info Request approval for information gathering (question,
  missing context, usage purpose, existing info, candidate choices)
  (`choose_option_1`, `choose_option_2`, `reply_in_chat`).
- `resource-coordination` — Resource Coordination approval with requested
  resource, owning team, urgency note and allocation options comparison table
  (`approve_allocation`, `propose_alternative`, `defer_allocation`).
- `risk-authorization` — Risk Authorization approval for high-impact
  production operations (`approve_scoped`, `deny_operation`, `defer_decision`).
- `release-approval` — Release Approval with verification gate table
  (`approve_release`, `hold_release`, `rollback_release`).

All eight built-ins, external templates and raw block surfaces run the same
unified L4 pipeline (`src/l4-pipeline.mjs`): validate → compose → guarded
render/fold → budget → Card 2.0 assembly. Every stage reads limits from
`FEISHU_CARD_V2_PROFILE` (or a supplied profile). Stage exceptions degrade to
a valid Card 2.0 fallback element with sanitized
`{ code: "L4_PIPELINE_FALLBACK", stage: "validate" | "compose" | "render" |
"budget" }` and never throw out of compile/render. Non-empty warnings (guard,
fold, budget, composer adapter fallback, long reply fold, pipeline fallback)
propagate through template/external compile results using the frozen warning
key whitelist `code, message, suggestion, reason, adapter, bytes_over,
elements_over, bytes, chars, kind, count, field, why, hint, stage, limit,
cell_path`; feed-dedup warnings keep their separate
`code, reason, suppressed_count, next_allowed_at` keys. `metric_row` renders a
`column_set` with `flex_mode: "bisect"` for 2 items and `"trisect"` for 3–4
items, `horizontal_align: "left"`, `horizontal_spacing: "8px"`, and child
columns `{ tag: "column", width: "weighted", weight: 1, vertical_align:
"center" }` around the existing label/value/tone/delta elements (long values
over 32 visual units keep the markdown fallback).

Discover them with `agent-lark-send --list-templates` or MCP
`list_decision_templates`; inspect a schema with `--template <name> --schema`
or MCP `get_decision_template_schema`. Runtime schemas are drift-locked in
[`contract-change.json`](../skills/agent-lark-ui/references/contract-change.json),
[`tech-decision.json`](../skills/agent-lark-ui/references/tech-decision.json),
[`execution-blocked.json`](../skills/agent-lark-ui/references/execution-blocked.json),
[`info-request.json`](../skills/agent-lark-ui/references/info-request.json),
[`resource-coordination.json`](../skills/agent-lark-ui/references/resource-coordination.json),
[`risk-authorization.json`](../skills/agent-lark-ui/references/risk-authorization.json),
[`release-approval.json`](../skills/agent-lark-ui/references/release-approval.json),
and [`pr-review.json`](../skills/agent-lark-ui/references/pr-review.json); see
the [`agent-lark-ui` Skill](../skills/agent-lark-ui/SKILL.md) and
[`blocks-schema.json`](../skills/agent-lark-ui/references/blocks-schema.json).
Templates fail closed with structured `MISSING_REQUIRED_EVIDENCE`, default
`allow_input: false`, scrub configured secrets before built-in patterns, reject
or normalize control characters, preserve clean URLs and `$schema`/`$id`
literals, and keep `agent_hitl_v1` protocol compatibility for the compiled
request.

#### External declarative JSON v1 templates

`agent-lark-send --template <name>` and MCP `send_decision_card` can compile
operator-supplied **declarative JSON v1** templates (zero-code extension)
alongside the built-ins. External templates never emit raw Card JSON or bypass
the protocol: compilation builds a normal `agent_hitl_v1` `DecisionRequest`,
validates it through `validateDecisionRequest()`, renders only allowlisted
`src/blocks.mjs` blocks (`summary`, `callout`, `collapsible`, `divider`,
`image`, plus the compiler-owned `actions` block), and assembles the unchanged
Card 2.0 renderer output. `kind` (`approval` default, `single_choice`,
`action_trigger`), `options`, and `allow_input` follow the same protocol and
card rules (default `allow_input: false`); required fields are validated
fail-closed with self-healing `MISSING_REQUIRED_EVIDENCE`.

Loading sources (template modes `--list-templates`, `--schema`, `--template`
only; no credentials/network):

- CLI: `--template-file <path>` loads one file; `--templates-dir <dir>` loads
  direct regular `*.json` files sorted by basename; both may be combined (file
  first, then sorted directory entries). Repeated value flags take the last
  occurrence; missing/empty values are `UsageError` exit 2. Explicit flags
  override `AGENT_LARK_TEMPLATES_DIR`, which applies only when neither explicit
  flag is set; empty env means no external templates. Loader flags outside
  template modes are `UsageError` exit 2 with no filesystem reads.
- MCP: server-construction options `templateFile` / `templatesDir` (or
  `AGENT_LARK_TEMPLATES_DIR` from server `env ?? process.env` when neither is
  given) load once into a per-server isolated catalog; explicit options
  override env. The 14 tool names remain unchanged; the additive
  `send_decision_card` properties in this surface are `feed_dedup` (opt-in)
  and `intent` (semantic header; 11 properties total), with no per-tool path
  arguments and no runtime reload tool.
- Global registry isolation: externals appear only in the per-invocation
  catalog with descriptor `source: "external"`; `getTemplate`/`listTemplates`
  never include externals and built-ins are never shadowed.

Declaration format (`template_schema_version: "1.0"`) requires `template`
(slug), `version`, `description`, `title_template`, `summary_template`,
`fields` (1–32 `string`/`string_list` definitions), `blocks` (1–32 declarative
`summary`/`callout`/`collapsible`/`divider`/`image` templates), and
`minimal_example` (must compile). Optional `kind`, static `options` (keys
`id`, `label`, `style`, `description`, `button_label`, `recommended` only),
and `subject`
(`id_template`/`revision_template`). Placeholders are `{{field}}` referencing
declared fields; interpolation is single-pass and literal (no re-expansion,
`$&`/`$1` stay literal), raw template strings are ≤20000 UTF-16 code units and
≤64 placeholders, `string_list` items max 20, input and rendered outputs max
262144 chars with pre-join saturation checks. Unknown/forbidden keys
(`__proto__`, `constructor`, `prototype`), reserved field names, raw
`actions`/`table` blocks, `payload` options, or raw Card fields fail closed
with structured declaration errors.

Filesystem and strict-JSON safety (macOS and Linux natively, no
`/proc/self/fd` dependency): files are decoded fatally as UTF-8 (BOM rejected)
and parsed by `parseStrictJson()` (no comments/trailing commas/duplicate keys/
unpaired surrogates, depth ≤32, forbidden keys rejected at every object
depth). Limits: 262144 bytes per file, ≤1024 direct directory entries, ≤64
matching files. Root path is canonicalized with `realpathSync`; `lstatSync`
rejects symlinks, non-regular entries, and path traversal/NUL/C0 paths; each
candidate is opened once with `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`, checked with
`fstatSync` (`isFile()` and size cap), read only via bounded 64 KiB chunks from
that descriptor, re-fstat-verified, and closed in `finally` (never
`readFileSync(path)`/path reopen). FIFOs/devices/sockets/directories named
`*.json` fail closed without hanging. A macOS same-UID concurrent parent
directory swap-and-restore is documented out-of-scope residual risk for this
local single-user loader.

Errors and failure behavior:

- Loader failure returns `{ok:false, code, errors:[{code, source, basename?,
  field?, detail_code?, why, hint}]}` with category codes
  `TEMPLATE_PATH_UNSAFE`, `TEMPLATE_IO_ERROR`, `TEMPLATE_FILE_TOO_LARGE`,
  `TEMPLATE_DIR_TOO_MANY_ENTRIES`, `TEMPLATE_DIR_TOO_MANY_FILES`,
  `TEMPLATE_DIR_EMPTY`, `INVALID_JSON`, `FORBIDDEN_KEY`,
  `INVALID_EXTERNAL_TEMPLATE`, `TEMPLATE_NAME_CONFLICT`. Loads are atomic
  fail-fast: collisions with built-ins, registered custom templates, or
  duplicate external names return `TEMPLATE_NAME_CONFLICT` with zero external
  templates. Diagnostics never contain absolute paths, env values, file
  contents, or raw secrets.
- CLI loader failure writes compact JSON loader diagnostics to stdout and one
  scrubbed single-line `agent-lark-send: external template load failed
  (<code>).` to stderr, exits 2. `--schema` / `--list-templates` success prints
  pretty JSON and exits 0; compile failures keep the existing structured
  envelopes and exit 2; unknown templates list sorted `available_templates`
  including externals.
- MCP startup with configured sources fails closed by throwing exported
  `ExternalTemplateLoadError` (`.name="ExternalTemplateLoadError"`,
  `.code="EXTERNAL_TEMPLATE_LOAD_ERROR"`, `.cause_code` = loader category code,
  scrubbed `.errors`, single-line `.message="external template load failed
  (<cause_code>)"`); no server/partial catalog is returned. `runMcpStdio`
  catches construction failures, writes one scrubbed single-line
  `agent-lark-mcp: <message>` diagnostic to stderr only (zero JSON-RPC stdout
  bytes), and returns 1 so `bin/agent-lark-mcp.mjs` exits 1. Unconfigured
  servers start normally with built-ins/custom templates only.
- Secret and control sanitization: every descriptor, schema, example,
  compile/dry-run/live-send payload, CLI stdout/stderr, MCP tool result/error,
  and startup stderr is scrubbed with active secrets configured-first (then
  built-in Bearer/token/URL redaction) and C0/C1-normalized. Clean http(s) URLs,
  `$schema`/`$id` literals, and schema `$schema` remain intact; URL fields
  strip userinfo/sensitive query and fragment parameters recursively; arbitrary
  non-URL values in `url`/`*_url` fields fall back to free-text sanitization.
  Runtime `validate`/`compile`/`getSchema` calls receive `{secrets:
  activeSecrets()}` for built-in and external templates alike, and
  post-sanitize protocol/blocks/card bounds fail closed (`INTERNAL_ERROR`).

### Sending Card 2.0 Markdown replies (`agent-lark-reply`)

`--format card` emits Feishu Card 2.0 (`schema: "2.0"`) with
`config: { width_mode: "fill", update_multi: true }` and `body.elements`
produced by `parseMarkdownSegments()`; Card 1.0 is never emitted and there is
no v1 fallback toggle.

```sh
# Render a Card 2.0 reply payload locally (no .env / network needed)
node bin/agent-lark-reply.mjs \
  --chat-id oc_example_chat_001 --format card \
  --title "发布周报" --template blue \
  --text-file examples/reply-card2-markdown.md --dry-run --json

# Send the same reply
node bin/agent-lark-reply.mjs \
  --message-id om_example_msg_001 --format card \
  --title "发布周报" --text-file examples/reply-card2-markdown.md --json
```

Segmenter rules (pure, zero I/O):

- Fenced code blocks (`` ``` `` or `~~~`, closed only by the same fence char at
  least as long) are preserved verbatim; `hr` lines and pipe tables inside them
  stay literal Markdown.
- Standalone `---` / `***` / `___` lines (optional surrounding spaces) become
  `{ "tag": "hr" }`.
- GitHub-style pipe tables require a header row, a matching alignment delimiter
  row (`:---` left, `:---:` center, `---:` right) and at least one body row.
  Optional leading/trailing pipes and `\|` escapes are supported; short rows
  are padded with `""` and excess cells are merged into the last column.
  Header labels are preserved verbatim as `display_name` while internal names
  are normalized to `col_0`, `col_1`, … (`TableSpec` rejects non-unique or
  non-ASCII names). Generated columns use `data_type: "lark_md"` so inline
  markdown/code spans render without literal backticks. Each table passes
  through `renderTableElements()`: default `native_table` (with `px_scroll`
  widths, native pagination above 10 rows, auto `freeze_first_column` for 3+
  columns); only profile/hard-limit violations degrade to `kv_cards`
  (`> 50` columns, `> 100` rows, `> 5` tables per card, code fences, or
  `native_table_supported: false`).
- Malformed pipe blocks (missing delimiter, zero body rows, mismatched column
  counts) stay untouched as Markdown. Empty chunks are never emitted.
- Pipe-table recognition requires ASCII `|`. Single-line matrices built with
  fullwidth (`｜`, U+FF5C) or box-drawing (`│`, U+2502) vertical bars stay
  Markdown and emit a non-blocking `FULLWIDTH_PIPE_PSEUDO_TABLE` warning so
  callers can switch to a narrow GFM table, a grouped bullet list, or
  `tables[]` when the data belongs in a decision card.
- `format: "text"` keeps the 8,000-character default split (`MAX_MESSAGE_CHARS
  = 8000`). `format: "card"` does not apply that default char limit: before
  rendering, fenced code blocks and appendix heading sections (`附录` /
  `appendix`) over `REPLY_FOLD_MIN_BYTES = 2048` UTF-8 bytes fold into
  collapsible panels with unique placeholders and warning
  `{ code: "LONG_REPLY_BLOCK_FOLDED", bytes, chars, kind: "code" | "appendix" }`.
  Markdown is greedily packed into cards whose serialized JSON is at most
  `CARD_PAYLOAD_BYTE_LIMIT = 28672` UTF-8 bytes; overlong single lines split
  at Unicode-safe code-point boundaries, folded placeholder lines are never
  split, and explicit `maxChars` remains an additional cap. Pathological
  over-budget cards degrade with `CARD_PAYLOAD_OVER_BUDGET` and never throw;
  empty input, `(i/N)` title suffixes and existing warnings are preserved.
- `--title <string>` adds a `header` with `plain_text` title and validated
  `--template` color (official Card 2.0 list; default `blue`). Invalid title or
  template fails closed with a usage error; `--title` / `--template` with
  `--format text` are rejected. Without `--title`, a leading single-line ATX
  heading (`#`/`##`/`###`, outside fenced code blocks) is auto-promoted into
  `header.title` (stripped from the body so the title is never duplicated
  whenever body content remains; for heading-only messages where stripping
  would leave an empty body, the original heading line is kept as body text
  so Feishu Card 2.0 always has a non-empty body),
  or `--no-header` builds a genuinely headerless card; otherwise the Strategy B
  never-block fallback derives a fallback title (see below) unless `--strict`
  is passed, which fails closed with `MISSING_CARD_TITLE`.
  `--template` is allowed with an auto-promoted heading. When `--title` matches the leading heading (after
  whitespace/emphasis normalization), that duplicate heading is stripped from
  the body. Multi-chunk cards append ` (i/N)` to the title.

  `--intent <success|info|warning|error>` is card-only (rejected with
  `--format text`, `--no-header`, or an invalid/missing value before any I/O)
  and maps through `ImCapabilityProfile.intent_header_templates`
  (`success→green`, `info→blue`, `warning→orange`, `error→red`). Precedence is
  explicit intent mapped color > explicit `--template`/`headerTemplate` >
  default `blue`; when both are supplied and agree no warning is emitted, and
  when they disagree the intent color wins with a structured
  `INTENT_OVERRIDES_HEADER_TEMPLATE` warning (field `header_template`). Intent
  never creates or changes a title (UX-004 title resolution/fallback still
  applies), and multi-chunk cards use the mapped color on every chunk.

Strategy B never-block fallback: when neither `--title` nor a leading heading
exists, the CLI derives a clean fallback title from the first prose line
(stripped inline Markdown, leading list/quote markers removed, control chars
scrubbed, UTF-16-safe truncated to ≤ 40 units with `…`; an exactly-40-unit
candidate stays unchanged, only > 40 gets truncated to 39 + `…`; a fenced-code-block
first line or `AGENT_LARK_DEFAULT_TITLE` (valid) / `通知` otherwise, with the
configured default resolved via `resolveEnvFilePath` (`--env-file` >
`AGENT_ENV_FILE` > `FEISHU_ENV_FILE` > `FEISHU_BRIDGE_ENV_FILE` >
`<cwd>/.env` > `<package>/.env`, skipping missing optional candidates, with
non-empty process env overriding the selected file)) and keeps
the full body intact — delivery succeeds and the result carries
`warnings: [{ code: 'IMPLICIT_TITLE_FALLBACK', message, suggestion }]`
(printed as a non-fatal `[warn]` line on stderr, exit code unchanged). Pass
`--strict` (card format only; rejects `--format text` / `--no-header`) to
restore the fail-closed `MISSING_CARD_TITLE` contract instead.

#### Non-blocking format contract warnings (`v1.2.1`)

All formatting diagnostics below are **warn-only and non-mutating**: delivery
still returns `ok: true` with exit code `0`, malformed constructs stay
untouched as Markdown (zero speculative delimiter insertion or backslash
unescaping), and `--strict` keeps its existing `MISSING_CARD_TITLE` behavior.
All warnings are written to `stderr` as `[warn] <code>: <message>` regardless
of `--json` and included in `result.warnings[]` for JSON output.

| Code | Reason | Trigger | Notes |
| :--- | :--- | :--- | :--- |
| `MALFORMED_TABLE` | `missing_delimiter_row` | Pipe-table candidate header followed by pipe row without delimiter | Outside fences only; header must start/end with unescaped `\|` or have ≥ 2 unescaped pipes |
| `MALFORMED_TABLE` | `delimiter_column_mismatch` | Pipe-table header column count differs from delimiter row | Leaves table untouched as Markdown |
| `MALFORMED_TABLE` | `missing_data_rows` | Header + valid delimiter row with zero data rows | Leaves table untouched as Markdown |
| `TITLE_HEADING_MISMATCH` | — | Explicit `--title` differs from leading Markdown heading | Keeps body heading untouched |
| `MULTIPLE_H1_HEADINGS` | — | ≥ 2 top-level `#` headings outside fences, or header present with residual `#` heading | Keeps body headings untouched |
| `LITERAL_ESCAPED_NEWLINE` | — | Inline `--text` contains odd-backslash `\n` / `\r\n` | CLI-only (`opts.text !== undefined`); never triggers for `--text-file` or stdin `-` |
| `LONG_UNSTRUCTURED_MARKDOWN` | — | Contiguous outside-fence prose block > `REPLY_UNSTRUCTURED_WARN_CHARS` (`1800`) chars (evaluated after folding) | Readability hint only (distinct from 20000-char limit); skips code fences, headings, lists, tables, blockquotes, HRs, and folded placeholders |
| `FULLWIDTH_PIPE_PSEUDO_TABLE` | — (decision-card warnings include `field`: `summary` \| `detail_markdown`) | Outside-fence line with ≥ 2 fullwidth (`｜`, U+FF5C) or box-drawing (`│`, U+2502) vertical bars forming ≥ 3 non-empty cells, excluding inline code and ASCII pipe rows | Non-mutating; reply cards surface it via `normalizeMarkdownForCard` / `agent-lark-reply`, decision sends surface it in `agent-lark-send --dry-run` / live JSON and MCP `send_decision_card` `warnings[]`; suggestion points to a narrow GFM table in Markdown replies or `tables[]` (`TableSpec`) in decision/receipt cards |

Fenced code blocks (` ``` ` and `~~~`, matching CommonMark length/character
rules — including unclosed fences extending to EOF — via
`src/internal/markdown-fence.mjs`) are preserved verbatim across
`normalizeBacktickedUrls`, `normalizeExternalImages`, `normalizeGfm`,
`normalizeTables`, `foldLongReplyBlocks`, `containsFoldedPlaceholder`,
`resolveCardHeader`, and `warnUnstructuredLongBlocks`.

> Coverage note: the structured template rendering path (`renderBlockMarkdown`)
> discards normalizer `warnings[]` by design; warnings surface on reply CLI,
> `buildReplyPayloads`, and `normalizeMarkdownForCard`. Decision-card request
> warnings (`FULLWIDTH_PIPE_PSEUDO_TABLE` on `summary` / `detail_markdown`) are
> computed during card decoration and surfaced by `agent-lark-send` (raw and
> template dry-run/live JSON plus non-JSON stderr) and MCP `send_decision_card`
> (dry-run preview and live result); text-format replies are unaffected.

### Sending images (`agent-lark-image`)

Requires the `im:resource` scope (plus the bot capability). Standalone image
messages use `msg_type: "image"`; `--mode card` builds a Card 2.0 message with
an `img` component (`mode: "fit_horizontal"`, `scale_type: "fit_horizontal"`,
`preview: true`) and optional header title + Markdown caption.

```sh
# Standalone image message
node bin/agent-lark-image.mjs \
  --image ./report.png --chat-id oc_example_chat_001 --json

# Card 2.0 img component sent as a reply
node bin/agent-lark-image.mjs \
  --image ./chart.png --message-id om_example_msg_001 \
  --mode card --title "Nightly build" --caption "**All green**" --json

# Dry-run: validate the local file (magic bytes + ≤ 10 MB) without uploading
node bin/agent-lark-image.mjs \
  --image ./report.png --chat-id oc_example_chat_001 --dry-run --json
```

`uploadImage()` validates regular-file status, size (`AGENT_MEDIA_UPLOAD_MAX_BYTES`,
default 10 MB) and magic bytes (PNG/JPEG/GIF/WebP/BMP) before calling
`client.im.image.create({ data: { image_type, image } })` and returns a validated
`img_...` key. `sendImageMessage()` then calls `im.message.reply` /
`im.message.create`.

### Inbound image attachments

`extractMessageText()` parses `message_type: "image"` (`{ image_key }`) and
collects `img` nodes from `post` rich text (ordered, deduplicated). After all
access-control gates pass, the bridge downloads each image via
`client.im.messageResource.get({ path: { message_id, file_key }, params: { type: "image" } })`.
SDK 1.77.0 returns `{ writeFile, getReadableStream, headers }`; both the
readable stream (streamed under a hard `AGENT_MEDIA_MAX_BYTES` cap) and the
`writeFile` fallback are supported.

- Files are written atomically to
  `<AGENT_MEDIA_DIR>/<message_id>_<image_key>.<ext>` with mode `0o600`; both
  identifiers are allowlist-validated (`[A-Za-z0-9._-]`, no `..`).
- `.ext` comes from magic-byte sniffing (`.png`, `.jpg`, `.gif`, `.webp`,
  `.bmp`, fallback `.bin`).
- `pruneMediaDir()` removes files older than `AGENT_MEDIA_TTL_MS` (default 24h)
  and trims the oldest beyond `AGENT_MEDIA_MAX_FILES` (default 200) after every
  download.
- Forwarded payloads add `attachments: [{ type: "image", image_key, path, bytes, ext }]`
  and append `[image: /abs/path]` lines to `text` (both `generic` and
  `orca-inbound` keep these). A failed download still forwards the message with
  `[image download failed: <image_key> — <reason>]`.
- `AGENT_MEDIA_ENABLED=false` disables downloads entirely.

## 5. Webhook adapters

Set `AGENT_WEBHOOK_FORMAT` to choose how outbound payloads are shaped before
POSTing to `AGENT_WEBHOOK_URL`:

| Format | Behavior |
| --- | --- |
| `generic` (default) | Sends the clean structured `agent_hitl_v1` JSON event as-is, both for inbound messages (`event_type: "im.message.receive_v1"`) and card decisions (`event_type: "card.action.trigger"`). |
| `orca-inbound` | Augments card-action payloads with `sender_open_id` (mirrors `operator_open_id`), `chat_id`, `message_id`, `root_id` (same as `message_id`) and a human-readable `text` summary while keeping all structured `agent_hitl_v1` fields. Inbound messages are mapped to the flat `chat_id`/`chat_type`/`message_id`/`root_id`/`parent_id`/`sender_open_id`/`message_type`/`text`/`received_at` shape expected by pick-field automations (plus `attachments` when images were downloaded, and `messages[]` when the durable inbox dispatches a coalesced batch). |

Inbound messages with downloaded images include
`attachments: [{ type: "image", image_key, path, bytes, ext }]` and
`[image: /abs/path]` lines appended to `text` in both formats.

### Retry delivery semantics (at-least-once + `Idempotency-Key`)

`forwardWebhook()` retries transient failures — network/transport errors, HTTP
`429` and HTTP `5xx` — up to `WEBHOOK_MAX_RETRIES` times (default `2` → up to
3 total attempts; `0` disables retries; accepted values are the single digits
`0..5`, enforced fail-closed at config load without trimming; outbox runtime
delivery also honors `AGENT_WEBHOOK_MAX_RETRIES` before `WEBHOOK_MAX_RETRIES`).
Per-request HTTP timeout defaults to `15000` ms and is configurable in outbox
runtime delivery via `AGENT_WEBHOOK_TIMEOUT_MS` (with legacy fallback
`WEBHOOK_TIMEOUT_MS`). Other `4xx`
responses fail immediately without retry. Backoff is bounded exponential
(`500ms * 2^attempt`, capped at `8s`).

Delivery is **at-least-once**, not exactly-once: a request whose response was
lost may already have been processed upstream, and the next retry (or a later
Feishu redelivery) can arrive again. Every attempt for the same logical event
carries the same stable `Idempotency-Key` request header:

| Event | `Idempotency-Key` value |
| --- | --- |
| Inbound message (`im.message.receive_v1`) | `message_id` (falling back to `event_id`), e.g. `im.message.receive_v1:om_...`. When the durable inbox is enabled the key is the per-payload `inbound:<batch_id>` derived from the exact dispatched membership. |
| HITL card decision (`card.action.trigger`) | strict logical decision identity `hitl:<request_id>`, e.g. `hitl:req_...` (no `event_id`; a retry click after rollback reuses the same key) |

Receivers MUST deduplicate on `Idempotency-Key` to make side effects
idempotent. When all inbound retries are exhausted without acknowledgement, the
bridge releases that delivery's inbound dedupe keys so a later legitimate
Feishu redelivery can still recover the message.

Error messages and retry logs never include the full webhook URL, credentials,
or secrets echoed in response bodies. The complete response body is scrubbed
before the 300-character error snippet is truncated; redaction covers the full
URL, every path fragment and query parameter value (including short tokens and
raw/decoded percent-encoded forms), URL userinfo username/password, and
equivalent encoding variants (percent hex case such as `%2f`/`%2F` at any
escape count and in any mixed-case combination, matched linearly without
combinatorial enumeration; `encodeURIComponent(decoded)`; `+`/`%20`/space
interchange). Raw fetch errors
are never attached as `WebhookError.cause`; thrown `WebhookError` instances and
their `cause` (if any) contain only redacted text.

All bridge, webhook and bridge-CLI error log values pass through
`sanitizeError` with the closed scalar whitelist `{name, message, status,
code, feishu_code}` plus configured-secret and Authorization/Bearer scrubbing;
`config`, `headers`, `request`, `response`, `stack` and `cause` are never
serialized. `logger.safeJson` and `createLogger` apply the same whitelist to
Error/Axios-like values. Webhook requests derive the `User-Agent` header from
the installed package as `agent-lark-ui/<version>` via
`readPackageVersion({ packageRoot })` (no hard-coded version literal).

The adapter can also be used programmatically:

```js
import { formatOrcaInboundPayload } from 'agent-lark-ui/adapters/orca-inbound';
```

## 6. Feishu/Lark Developer Console prerequisites (one-time)

In the Feishu/Lark Open Platform console for the bridge app:

1. **Events & Callbacks → Callback Configuration**: add the **card callback
   interaction** (`card.action.trigger`) callback and choose **receive
   callbacks over long connection**. Keep `im.message.receive_v1` on the long
   connection as well so one `WSClient` receives both events.
2. **Permissions**: grant `im:message:readonly` (read message content), the
   send/reply permissions used by `agent-lark-reply`, and `im:resource`
   (download inbound message images via `im.messageResource.get` and upload
   outbound images via `im.image.create`) when using the bidirectional image
   channel. Card callback delivery does not need a public webhook URL.
3. **Version Management & Release**: create and publish a new app version so
   the callback configuration takes effect.
4. `ALLOWED_USER_IDS` must contain the operator's `ou_...` open_id — card
   actions share this allowlist (empty = fail-closed).

## 7. Safe rollout checklist

1. Copy `.env.example` to `.env`, set `LARK_APP_ID`, `LARK_APP_SECRET`,
   `AGENT_WEBHOOK_URL` and `ALLOWED_USER_IDS`, then `chmod 600 .env`.
2. Confirm the Feishu console prerequisites in §6 are published.
3. Start the bridge with `node bin/agent-lark-bridge.mjs` (or your process
   supervisor of choice). Verify `Feishu/Lark WebSocket connected` appears in
   the logs.
4. Send one preview card with an isolated `--store` path first; clicking it
   should log `Resolved agent_hitl_v1 decision` and forward the structured JSON
   to your webhook.
5. Only after the preview card round-trips cleanly should production traffic
   switch to `agent-lark-send.mjs`.

## 8. Unified reaction lifecycle (`OnIt` → `DONE`)

An accepted inbound message gets one visual cue, and the matching reply consumes
it:

1. **Inbound working reaction** — the bridge (`createIncomingHandler`) adds
   `FEISHU_ACK_EMOJI` (default `OnIt`) immediately after every access-control
   gate passes. It is best-effort and never blocks webhook forwarding.
2. **Outbound completion transition** — `agent-lark-reply` and
   `agent-lark-image` reply to `--message-id <om_...>`, and after delivery
   succeeds they call `completeMessageReaction()`:
   - list **all** reactions of type `workingEmoji` on that message
     (`page_size: 50`, following `has_more` / `page_token` until the last page
     with a repeated-token guard and a `MAX_REACTION_LIST_PAGES = 50` cap);
   - collect every `reaction_id` where `operator.operator_type === 'app'`
     first, then delete them — human reactions are never removed;
   - add `doneEmoji` (`FEISHU_DONE_EMOJI`, default `DONE`).
   - When `workingEmoji === doneEmoji`, one existing app reaction is kept,
     only duplicate app reactions are removed, and a new one is added only when
     zero app reactions exist, so a failing `create` cannot drop the icon.
   - Internal enumeration returns `{ items, complete }`. A list API failure, a
     `has_more: true` page missing or repeating `page_token`, or hitting
     `MAX_REACTION_LIST_PAGES` records a `list` error (`ok: false`). In the
     `workingEmoji === doneEmoji` branch an incomplete listing performs no
     delete and no `create` — it is never mistaken for "confirmed zero app
     reactions".

Configuration (`loadConfig()`):

| Variable | Unset / empty | Opt-out (`none`, `off`, `false`, case-insensitive) | Invalid |
| --- | --- | --- | --- |
| `FEISHU_ACK_EMOJI` (`AGENT_ACK_EMOJI` alias) | `OnIt` | `''` (disabled) | `ConfigError`, fail-closed |
| `FEISHU_DONE_EMOJI` (`AGENT_DONE_EMOJI` alias) | `DONE` | `''` (disabled) | `ConfigError`, fail-closed |

A non-empty emoji type must be a string of 1–64 characters from
`[A-Za-z0-9_-]`. Non-string values fail closed, and C0/DEL control characters
(e.g. `"DONE\n"`) are rejected before trimming so they never normalize to a
valid emoji. The CLI exits `2` on an invalid `--done-emoji` value.

CLI overrides and skip rules:

- `--done-emoji <type>` overrides `FEISHU_DONE_EMOJI` for one call.
- Explicit `--done-emoji none` / `off` / `false` skips the entire reaction
  transition (exactly like `--no-reaction`). Config-level
  `FEISHU_DONE_EMOJI=none` still removes the working reaction and adds
  nothing.
- `--no-reaction` skips the entire transition.
- The transition never runs for `--chat-id`, `--dry-run`, or when the outbound
  send itself fails.
- It is best-effort: every reaction API call is wrapped in `try/catch`, a
  throwing `logger.warn` is swallowed via a `safeWarn` wrapper plus an outer
  catch-all guard so `completeMessageReaction()` never rejects, failures are
  logged and returned as `{ ok, removed, added, errors }` (also surfaced as
  `result.reaction` in `--json` output), and the outbound command still exits
  `0`.

Programmatic surface (`src/reactions.mjs`, re-exported from `src/index.mjs`):

```js
addMessageReaction(client, messageId, emojiType);
removeMessageReaction(client, messageId, reactionId);
listMessageReactions(client, messageId, emojiType); // -> items[]
completeMessageReaction(client, { messageId, workingEmoji, doneEmoji, logger });
```

## 9. Tests

```sh
npm test
```

Covers protocol validation (including `agent_hitl_v1` + legacy `orca_hitl_v1`
compatibility and optional option `description` / `button_label`), store
atomicity/idempotency/expiry, cross-process hot-sync
(`storeDaemon` + separate `storeSender`) and concurrent
`beginProcessing`/`commitResolved`/`rollbackPending` transitions, Card 2.0
rendering for every kind (including the Desktop + Mobile three-tier adaptive
button layout `horizontal` / `vertical` / A1 `row_split` and `select_static`),
helper thresholds `measureVisualWidth` / `resolveButtonLayoutMode` /
`shouldStackButtonsVertically`, and locked/processing views, cross-process card
callback delivery, fast-ACK deadlines
(<200ms against a 5s webhook) and background delivery, strict Feishu callback
schema, allowlist/dedupe/expiry/rollback behavior, webhook adapters, the send
and reply CLIs, the bidirectional image channel, the fail-closed three-tier
adaptive table renderer (`TableSpec` validation, `native_table` with colored
`options` pills, `kv_cards` zero-scroll summaries, `wide_fallback` notice and
zoomable `wide_image`, `DecisionRequest.tables[]`, and the `agent-lark-table`
CLI), the unified reaction lifecycle (default `OnIt` → `DONE`, opt-out and
fail-closed emoji validation including non-string and control-character
rejection, paginated app-only reaction removal, same-emoji preservation,
never-rejecting behavior under API/logger failures, CLI skip semantics for
`--no-reaction` and `--done-emoji none/off/false`), and all shipped examples (including
`examples/long-options-row-split.json` and the three `examples/table-*.json`
specs).
