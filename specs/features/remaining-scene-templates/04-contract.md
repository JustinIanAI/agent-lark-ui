# 04 — Feature Contract

- **Contract-Status**: DRAFT (pending human Gate 1 approval; NOT self-approved)
- **Feature**: `remaining-scene-templates`
- **Feature Branch**: `feat/remaining-scene-templates-spec` (Phase 0 spec
  PR); implementation branches derived from approved Gate 1 contract per
  LoopX workflow
- **LoopX Goal**: `PENDING-GATE1-REGISTRATION`
- **Base Commit**: `ec5778d24f39ce74cffe1febab776cd0f48cef6d` (`origin/main`,
  `v0.7.0`)
- **Protocol Versions**: `agent_hitl_v1` (legacy alias `orca_hitl_v1`
  unchanged); Card schema `2.0`; safe blocks IR v1
- **Spec Anchors**: `specs/features/remaining-scene-templates/00-context.md`,
  `01-decisions.md` (ADR-RST-001..014), `02-design.md`, `03-tasks.md`,
  `05-evidence.md`
- **Revision**: Phase 0 initial draft (2026-12-18); Round 1 review revision
  (2026-12-18) closing Codex findings P1 (write scope vs green-test gate),
  P2 (`subject_id` bounds, REQ traceability, comparison-table aggregate
  limit), P3 (Slice 2 CLI/MCP sync scope, wording) with locked deterministic
  choices (no unresolved alternatives)
- **Freeze Rule**: This contract is DRAFT and non-binding for implementation
  until a human reviewer approves Gate 1. After approval, any change to
  requirements, acceptance criteria, public error codes/shapes, limits,
  security invariants, scope, or allowed write scope requires an explicit
  contract revision and fresh approval. Implementation must not self-approve
  Gate 1, write to `~/.loopx/registry.global.json`, merge, or release.

## 1. Summary & Technical Requirement

Deliver five first-class built-in PRD v2 business scene templates on top of
`agent-lark-ui` v0.7.0, in two independently reviewable slices:

1. **Slice 1 (PR #13 — high-urgency engineering operations)**: `execution-blocked`
   (§10.4 执行阻塞), `risk-authorization` (§10.5 风险授权), `release-approval`
   (§10.6 Release 放行), each a single-source built-in matching shipped
   conventions: required-evidence self-healing, safe `blocks[]` rendering,
   default `kind:"approval"` and `allow_input:false`, protocol validation,
   Card 2.0 assembly, JSON Schema + minimal example, registry/CLI/MCP
   discovery, and drift-locked Skill references.
2. **Slice 2 (PR #14 — collaboration & coordination + final docs/SKILL
   sync)**: `info-request` (§10.7 信息补充, Path 1 `allow_input:false` default
   locked), `resource-coordination` (§10.8 资源协调), plus the final
   registry → CLI → MCP → Skill/docs sync for all five templates.

This is a **Technical Requirement** contract (zero user stories).
Implementation is gated by this document and the ADRs in `01-decisions.md`;
all work is TDD as specified in `03-tasks.md`.

## 2. Structured Requirements (`REQ-RST-*`)

### REQ-RST-001 — Built-in `execution-blocked` template (Slice 1)

Provide `src/templates/execution-blocked.mjs` as the single source of truth
for the execution-blocked recovery template (§10.4), following shipped
built-in conventions.

- Exports/constants: `EXECUTION_BLOCKED_TEMPLATE = "execution-blocked"`,
  `EXECUTION_BLOCKED_SCHEMA_VERSION = "1.0"`, frozen
  `DEFAULT_EXECUTION_BLOCKED_OPTIONS` (4 options: `retry_execution` label
  `🔁 重试执行` style `primary`; `switch_approach` label `🔀 更换方案` style
  `default`; `escalate_manual` label `📞 转人工处理` style `danger`;
  `abort_operation` label `⏹️ 终止当前操作` style `default`),
  `EXECUTION_BLOCKED_JSON_SCHEMA`, `EXECUTION_BLOCKED_MINIMAL_EXAMPLE`,
  `executionBlockedTemplate`, exact exported helpers
  `validateExecutionBlockedInput`, `assertValidExecutionBlockedInput`,
  `compileExecutionBlockedInput`, `getExecutionBlockedSchema`; assert helper
  throws shared `TemplateValidationError` from
  `src/templates/pr-review.mjs` with `.result`. All methods accept optional
  `{secrets}` context and use shared `src/templates/sanitize.mjs`
  (scrub-before-validate; outward payload sanitization).
- Required evidence (missing/blank/wrong-type/over-limit/invalid control
  after scrubbing produces `MISSING_REQUIRED_EVIDENCE` with `missing[]`
  entries `{field, why, hint}` pointing at the exact field): `request_id`
  (`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`), `source_bot` or `source_agent`
  (1–64; exact locked precedence: `source_bot` own-property presence
  decides, `source_agent` alias used only when `source_bot` absent),
  `decision` object with required `id` (1–128,
  `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`) and `title` (1–300 single-line),
  optional `revision` (1–128 same safe pattern) and `url` (safe http(s)
  ≤2000), `blocker_summary` (1–4000 multiline), `blocked_stage` (1–300
  single-line), `root_cause` (1–4000 multiline), `impact` (1–2000 multiline),
  `attempted_steps` (dense string array ≤20 items each 1–1000 single-line),
  `unblock_options` (dense array 2–8 objects, exact keys
  `name, pros, cons, summary?, risk?`, where `name` 1–120 trimmed unique,
  `pros`/`cons` dense string arrays 1–10 items each 1–500, `summary` 1–1000,
  `risk` 1–500), `recommended_option` (1–120, must exactly match one trimmed
  `unblock_options[].name`; mismatch is a self-healing missing entry).
- Optional fields: `reversibility` (1–2000 multiline), `constraints` and
  `risks` (dense string arrays ≤20 items each 1–1000), `evidence_markdown`
  (1–20000), `images`/`tables` (protocol), `options` (2–4 protocol options,
  overrides defaults), `goal_id`, `item_id`, `urgency`, `expires_at`,
  `allow_input` (default `false`; explicit `true` honored). Unknown
  top-level keys fail `UNKNOWN_FIELD` at `$` without raw key echo; nested
  unknown keys report containing object path without key echo; forbidden
  keys `__proto__`/`constructor`/`prototype` at any depth fail
  `FORBIDDEN_KEY`; sparse arrays fail `SPARSE_ARRAY`; optional failures use
  `INVALID_TEMPLATE_INPUT`; duplicate trimmed `unblock_options[].name` fail
  `INVALID_TEMPLATE_INPUT` with locked code `DUPLICATE_ALTERNATIVE_NAME` at
  `unblock_options[i].name`. Every free-text input passes free-text domain
  sanitization (configured-first) and `decision.url` passes structured URL
  domain sanitization before validation; all success/error outputs pass
  domain-aware outward sanitization with active secrets + C0/C1
  normalization.
- Mapping: `kind:"approval"`; `subject_id =
  "execution-blocked:" + decision.id` (prefix 18 chars + id ≤ 128 =
  **≤ 146 < protocol limit 200**); `subject_revision = decision.revision`
  only when provided; `summary = blocker_summary`;
  `title = truncateText(decision.id + ": " + decision.title, 200)`;
  optional common fields passed through; input passes
  `validateDecisionRequest`.
- Blocks deterministic order §4.3 of `02-design.md`: summary; `阻塞环节`
  warning callout; `根因与错误证据` danger callout; `影响与超时风险` warning
  callout; conditional `已尝试的恢复步骤` info callout; conditional `可逆性`
  info callout; `解除阻塞方案对比` table (columns `option`/`summary?`
  /`pros`/`cons`/`risk?`); conditional `风险提示` warning callouts;
  conditional `查看完整证据` collapsible (`expanded:false`, chunked via
  `MAX_BLOCK_MARKDOWN - 256` surrogate-safe); image blocks; protocol table
  blocks; final `actions` block with normalized request. All blocks pass
  `validateBlocks`/`renderBlocksToElements`; card schema `2.0`, config
  `{wide_screen_mode:true, update_multi:true}`, header title
  `[Execution Blocked · <source_bot>] <title>` ≤200,
  `headerTemplateFor(request)` tone.
- **Comparison-table aggregate length limit (locked)**: per
  `unblock_options[]` option, `prosCell` is the joined line list produced
  by the exact expression below (identical to `tech-decision.mjs`), and
  `consCell` is the same expression over `cons`; at the locked maximum
  (10 items × 500 chars) a single cell is ~5,029 chars — below
  `MAX_CELL_TEXT_LENGTH = 10_000`, so per-cell `TableSpec` validation will
  not fire. The binding guard is the aggregate check mirroring
  `tech-decision.mjs` (`MAX_TABLE_CELL_CHARS = 10_000`): during
  **input validation** (before block compilation), if
  `prosCell.length + consCell.length > 10_000`, emit `INVALID_TEMPLATE_INPUT`
  error `{field:'unblock_options', code:'INVALID_LENGTH',
  why:'comparison table cells exceed safe table limits',
  hint:'Shorten unblock_options[].pros/cons values so the comparison table
  fits TableSpec limits.'}`. Fails closed at input validation — never at
  compile stage, never silently truncated.

  ```js
  pros.map((item) => `- ${item}`).join('\n')
  ```
- Schema/metadata: draft 2020-12 schema mirrors field rules with
  `additionalProperties:false`, required list
  `['request_id','decision','blocker_summary','blocked_stage','root_cause',
  'impact','attempted_steps','unblock_options','recommended_option']` +
  `anyOf` source_bot/source_agent; `getSchema()` deep-clones schema and
  minimal example; `minimal_example` compiles `ok:true`. Inputs are never
  mutated; validation failure shape matches shipped conventions (with both
  `missing` and `errors` when both exist).

### REQ-RST-002 — Built-in `risk-authorization` template (Slice 1)

Provide `src/templates/risk-authorization.mjs` as the single source of truth
for the high-risk operation authorization template (§10.5).

- Exports/constants: `RISK_AUTHORIZATION_TEMPLATE = "risk-authorization"`,
  `RISK_AUTHORIZATION_SCHEMA_VERSION = "1.0"`, frozen
  `DEFAULT_RISK_AUTHORIZATION_OPTIONS` (3 options: `approve_scoped` label
  `✅ 批准（限定范围）` style `primary`; `deny_operation` label `❌ 拒绝执行`
  style `danger`; `defer_decision` label `⏸️ 暂缓决定` style `default`),
  `RISK_AUTHORIZATION_JSON_SCHEMA`, `RISK_AUTHORIZATION_MINIMAL_EXAMPLE`,
  `riskAuthorizationTemplate`, exact exported helpers
  `validateRiskAuthorizationInput`, `assertValidRiskAuthorizationInput`,
  `compileRiskAuthorizationInput`, `getRiskAuthorizationSchema`; assert
  helper throws shared `TemplateValidationError` with `.result`; optional
  `{secrets}` context and shared sanitization bound to every method.
- Required evidence: `request_id` and `source_bot`/`source_agent` (same as
  REQ-RST-001), `operation` object with required `id` (1–128,
  `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`), `title` (1–300 single-line),
  `summary` (1–2000 multiline), optional `revision` (1–128 same safe
  pattern) and `url` (safe http(s) ≤2000); `target_scope` (1–500
  single-line); `risk_level` (enum `low|medium|high|critical`; wrong value
  is a required missing entry on `risk_level` with hint `Use one of low,
  medium, high, critical.`); `blast_radius` (1–2000 multiline);
  `rollback_plan` (1–4000 multiline); `compliance_ref` (1–300 single-line).
- Optional fields: `compliance_notes` (1–2000 multiline),
  `expected_result` (1–2000 multiline), `not_executing_consequence`
  (1–2000 multiline), `mitigations`/`constraints`/`risks` (dense string
  arrays ≤20 items each 1–1000), `evidence_markdown` (1–20000), `images`/
  `tables` (protocol), `options` (2–4), `goal_id`, `item_id`, `urgency`,
  `expires_at`, `allow_input` (default `false`). Unknown/forbidden/sparse
  handling identical to REQ-RST-001; all inputs sanitized before validation;
  all outputs outward-sanitized.
- Mapping: `kind:"approval"`; `subject_id =
  "risk-authorization:" + operation.id` (prefix 19 chars + id ≤ 128 =
  **≤ 147 < protocol limit 200**); `subject_revision = operation.revision`
  only when provided; `summary = operation.summary`;
  `title = truncateText(operation.id + ": " + operation.title, 200)`.
- Blocks deterministic order §5.3 of `02-design.md`: summary; `风险等级`
  danger callout (`**<risk_level>**\n\n<blast_radius>`); `目标范围` info
  callout; `回滚方案` success callout; conditional `缓解措施` info callouts;
  conditional `不执行的后果` warning callout; `合规与审计` info callout;
  conditional `预计结果` info callout; conditional `查看完整证据` collapsible;
  image/table blocks; final `actions` block. Card header
  `[Risk Authorization · <source_bot>] <title>` ≤200.
- Schema/metadata: draft 2020-12 schema with required list
  `['request_id','operation','target_scope','risk_level','blast_radius',
  'rollback_plan','compliance_ref']` + `anyOf` source_bot/source_agent;
  `getSchema()` deep-clones; `minimal_example` compiles `ok:true`; inputs
  never mutated.

### REQ-RST-003 — Built-in `release-approval` template (Slice 1)

Provide `src/templates/release-approval.mjs` as the single source of truth
for the release gating template (§10.6).

- Exports/constants: `RELEASE_APPROVAL_TEMPLATE = "release-approval"`,
  `RELEASE_APPROVAL_SCHEMA_VERSION = "1.0"`, frozen
  `DEFAULT_RELEASE_APPROVAL_OPTIONS` (3 options: `approve_release` label
  `✅ 放行发布` style `primary`; `hold_release` label `⏸️ 暂缓发布` style
  `default`; `rollback_release` label `⏪ 回滚版本` style `danger`),
  `RELEASE_APPROVAL_JSON_SCHEMA`, `RELEASE_APPROVAL_MINIMAL_EXAMPLE`,
  `releaseApprovalTemplate`, exact exported helpers
  `validateReleaseApprovalInput`, `assertValidReleaseApprovalInput`,
  `compileReleaseApprovalInput`, `getReleaseApprovalSchema`; assert helper
  throws shared `TemplateValidationError` with `.result`; optional
  `{secrets}` context and shared sanitization bound to every method.
- Required evidence: `request_id` and `source_bot`/`source_agent` (same as
  REQ-RST-001), `release` object with required `project` (1–120,
  `^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$`), `version` (1–64,
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`), `title` (1–300 single-line),
  `revision` (`^[0-9a-fA-F]{7,64}$` — commit SHA or tag digest), `summary`
  (1–4000 multiline), optional `path` (1–400 single-line) and `url` (safe
  http(s) ≤2000); `verification_gates` (dense array 2–8 objects, exact keys
  `name, status, evidence?`, where `name` 1–120 trimmed unique, `status`
  enum `pass|fail|pending`, `evidence` 1–1000 single-line; wrong status is
  a required missing entry on `verification_gates[i].status`; duplicate
  trimmed names fail `INVALID_TEMPLATE_INPUT` with locked code
  `DUPLICATE_GATE_NAME` at `verification_gates[i].name`); `rollout_plan`
  (1–2000 multiline); `breaking_changes` (dense string array ≤20 items
  each 1–1000 single-line).
- Optional fields: `unresolved_issues` (dense string array ≤20 items each
  1–1000), `rollback_plan` (1–4000 multiline), `acceptance_evidence`
  (1–4000 multiline), `constraints`/`risks` (dense string arrays ≤20 items
  each 1–1000), `evidence_markdown` (1–20000), `images`/`tables` (protocol),
  `options` (2–4), `goal_id`, `item_id`, `urgency`, `expires_at`,
  `allow_input` (default `false`). Unknown/forbidden/sparse handling
  identical to REQ-RST-001; sanitization identical.
- Mapping: `kind:"approval"`; `subject_id =
  "release:" + project + "@" + version` (prefix 8 chars + project ≤ 120 +
  `@` 1 + version ≤ 64 = **≤ 193 < protocol limit 200**); `subject_revision =
  release.revision` always set; `summary = release.summary`; `title =
  truncateText(project + "@" + version + ": " + title, 200)`.
- Blocks deterministic order §6.3 of `02-design.md`: summary; `验证门禁`
  table (columns `gate`/`status` localized `通过`/`未通过`/`待验证`/
  `evidence?`); conditional `未解决问题` warning callouts; conditional
  `破坏性变更 / 披露` warning callouts; `发布计划` info callout; conditional
  `回滚方案` info callout; conditional `验收证据` success callout;
  conditional `风险提示` warning callouts; conditional `查看完整证据`
  collapsible; image/table blocks; final `actions` block. Card header
  `[Release Approval · <source_bot>] <title>` ≤200.
- Schema/metadata: draft 2020-12 schema with required list
  `['request_id','release','verification_gates','rollout_plan',
  'breaking_changes']` + `anyOf` source_bot/source_agent; `getSchema()`
  deep-clones; `minimal_example` compiles `ok:true`; inputs never mutated.

### REQ-RST-004 — Built-in registry exposure & ordering (Slice 1 + Slice 2)

- `src/templates/index.mjs` registers all five new built-ins beside the
  existing three; `BUILTIN_TEMPLATE_NAMES` is locked as the sorted eight
  `['contract-change', 'execution-blocked', 'info-request', 'pr-review',
  'release-approval', 'resource-coordination', 'risk-authorization',
  'tech-decision']` (Slice 1 delivers the first six; Slice 2 delivers all
  eight). `listTemplates()` returns those names sorted plus any
  programmatic registrations.
- Collision protection is automatic and covers all eight names:
  `registerTemplate()` duplicate/reserved attempts throw
  `TemplateRegistryError` with `.code='TEMPLATE_NAME_CONFLICT'`;
  `createTemplateCatalog()` external overlays reject any external name
  colliding with a reserved/registered name. External declarative templates
  cannot shadow any built-in.
- `src/index.mjs` re-exports new template objects/functions/schemas/
  constants under distinct names (`executionBlockedTemplate`,
  `compileExecutionBlockedInput`, `getExecutionBlockedSchema`, etc.); no
  duplicate `getSchema` binding is re-exported.

### REQ-RST-005 — CLI discovery, schema & template modes (Slice 1 + Slice 2)

- No new CLI flags. `--list-templates` lists all registered templates
  sorted (six after Slice 1, eight after Slice 2) as
  `{name, version, description, source}` descriptors; `--template <name>
  --schema` resolves all registered templates; compile/send dry-run
  resolves all registered templates.
- Unknown template keeps the structured `UNKNOWN_TEMPLATE` envelope with
  sorted `available_templates` and exit 2.
- Usage text and examples updated to document the new templates. All
  template results, schemas, and dry-run payloads pass domain-aware
  `sanitizeTemplatePayload` with active secrets; all stderr diagnostics use
  configured-first `sanitizeTemplateDiagnostic`.

### REQ-RST-006 — MCP surface (Slice 1 + Slice 2)

- Existing 9 tools keep names and strict `additionalProperties:false`
  input schemas. `list_decision_templates` returns sorted descriptors with
  `source` (`builtin` for all built-ins); `get_decision_template_schema`
  and `send_decision_card` resolve catalog templates; `available_templates`
  in unknown-template errors lists all sorted names.
- Tool results pass domain-aware `sanitizeTemplatePayload` with active
  secrets; error content uses configured-first `sanitizeTemplateDiagnostic`.

### REQ-RST-007 — Built-in `info-request` template (Slice 2)

Provide `src/templates/info-request.mjs` as the single source of truth for
the missing-information template (§10.7).

- Exports/constants: `INFO_REQUEST_TEMPLATE = "info-request"`,
  `INFO_REQUEST_SCHEMA_VERSION = "1.0"`, frozen
  `DEFAULT_INFO_REQUEST_OPTIONS` (3 options: `choose_option_1` label
  `💡 选择候选 1` style `primary`; `choose_option_2` label `💡 选择候选 2`
  style `default`; `reply_in_chat` label `💬 直接在聊天/语音回复` style
  `default`), `INFO_REQUEST_JSON_SCHEMA`, `INFO_REQUEST_MINIMAL_EXAMPLE`,
  `infoRequestTemplate`, exact exported helpers
  `validateInfoRequestInput`, `assertValidInfoRequestInput`,
  `compileInfoRequestInput`, `getInfoRequestSchema`; assert helper throws
  shared `TemplateValidationError` with `.result`; optional `{secrets}`
  context and shared sanitization bound to every method.
- Required evidence: `request_id` and `source_bot`/`source_agent` (same as
  REQ-RST-001), `decision` object with required `id` (1–128,
  `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`) and `title` (1–300 single-line),
  optional `revision` (1–128 same safe pattern) and `url` (safe http(s)
  ≤2000); `question` (1–2000 multiline); `missing_context` (1–2000
  multiline); `usage_purpose` (1–1000 multiline); `candidate_choices`
  (dense array 2–8 objects, exact keys `label, when`, where `label` 1–200
  single-line trimmed unique and `when` 1–1000 single-line; duplicate
  trimmed labels fail `INVALID_TEMPLATE_INPUT` with locked code
  `DUPLICATE_CHOICE_LABEL` at `candidate_choices[i].label`).
- Optional fields: `existing_info` (dense string array ≤20 items each
  1–1000), `default_assumption` (1–2000 multiline), `evidence_markdown`
  (1–20000), `images`/`tables` (protocol), `options` (2–4), `goal_id`,
  `item_id`, `urgency`, `expires_at`, `allow_input` (default `false`;
  explicit `true` honored). Unknown/forbidden/sparse handling identical to
  REQ-RST-001; sanitization identical.
- **Path 1 lock**: `allow_input` defaults `false` and MUST NOT default to
  `true`. With defaults, the compiled request carries `allow_input:false`
  and no remark form is rendered; free-text answers arrive through chat/voice
  replies, signaled by the `reply_in_chat` option id. Explicit
  `allow_input:true` opts into the desktop remark form.
- Mapping: `kind:"approval"`; `subject_id =
  "info-request:" + decision.id` (prefix 13 chars + id ≤ 128 =
  **≤ 141 < protocol limit 200**); `subject_revision = decision.revision`
  only when provided; `summary = question`; `title =
  truncateText(decision.id + ": " + decision.title, 200)`.
- Blocks deterministic order §7.3 of `02-design.md`: summary; `缺失信息`
  warning callout; `信息用途` info callout; conditional `已有信息` info
  callouts; `候选选择` success callout (lines `- **<label>**：<when>`
  joined `\n`); conditional `默认假设` info callout; conditional
  `查看完整证据` collapsible; image/table blocks; final `actions` block.
  Card header `[Info Request · <source_bot>] <title>` ≤200.
- Schema/metadata: draft 2020-12 schema with required list
  `['request_id','decision','question','missing_context','usage_purpose',
  'candidate_choices']` + `anyOf` source_bot/source_agent; `allow_input`
  description states the Path 1 `false` default; `getSchema()` deep-clones;
  `minimal_example` compiles `ok:true`; inputs never mutated.

### REQ-RST-008 — Built-in `resource-coordination` template (Slice 2)

Provide `src/templates/resource-coordination.mjs` as the single source of
truth for the resource allocation/priority template (§10.8).

- Exports/constants: `RESOURCE_COORDINATION_TEMPLATE =
  "resource-coordination"`, `RESOURCE_COORDINATION_SCHEMA_VERSION = "1.0"`,
  frozen `DEFAULT_RESOURCE_COORDINATION_OPTIONS` (3 options:
  `approve_allocation` label `✅ 批准资源分配` style `primary`;
  `propose_alternative` label `🔁 提出替代方案` style `default`;
  `defer_allocation` label `⏸️ 暂缓分配` style `default`),
  `RESOURCE_COORDINATION_JSON_SCHEMA`,
  `RESOURCE_COORDINATION_MINIMAL_EXAMPLE`,
  `resourceCoordinationTemplate`, exact exported helpers
  `validateResourceCoordinationInput`,
  `assertValidResourceCoordinationInput`,
  `compileResourceCoordinationInput`,
  `getResourceCoordinationSchema`; assert helper throws shared
  `TemplateValidationError` with `.result`; optional `{secrets}` context
  and shared sanitization bound to every method.
- Required evidence: `request_id` and `source_bot`/`source_agent` (same as
  REQ-RST-001), `decision` object with required `id` (1–128,
  `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`) and `title` (1–300 single-line),
  optional `revision` (1–128 same safe pattern) and `url` (safe http(s)
  ≤2000); `requested_resource` (1–300 single-line); `owning_team` (1–120
  single-line); `urgency_note` (1–1000 single-line); `impact_scope` (1–2000
  multiline); `allocation_options` (dense array 2–8 objects, exact keys
  `name, summary?, pros, cons, risk?`, where `name` 1–120 trimmed unique,
  `pros`/`cons` dense string arrays 1–10 items each 1–500, `summary`
  1–1000, `risk` 1–500; duplicate trimmed names fail `INVALID_TEMPLATE_INPUT`
  with locked code `DUPLICATE_ALLOCATION_NAME` at
  `allocation_options[i].name`).
- Optional fields: `fallback_plan` (1–2000 multiline), `wait_queue` (dense
  string array ≤20 items each 1–1000), `constraints`/`risks` (dense string
  arrays ≤20 items each 1–1000), `evidence_markdown` (1–20000), `images`/
  `tables` (protocol), `options` (2–4), `goal_id`, `item_id`, `urgency`,
  `expires_at`, `allow_input` (default `false`). Unknown/forbidden/sparse
  handling identical to REQ-RST-001; sanitization identical.
- Mapping: `kind:"approval"`; `subject_id =
  "resource-coordination:" + decision.id` (prefix 22 chars + id ≤ 128 =
  **≤ 150 < protocol limit 200**); `subject_revision = decision.revision`
  only when provided; `summary = impact_scope`; `title =
  truncateText(decision.id + ": " + decision.title, 200)`.
- Blocks deterministic order §8.3 of `02-design.md`: summary; `资源与归属`
  info callout (`requested_resource` + `\n\n归属团队/服务：<owning_team>` +
  optional `\n\n紧急度：<urgency_note>`); conditional `等待队列` warning
  callouts; `分配方案对比` table (columns `option`/`summary?`/`pros`/
  `cons`/`risk?`); conditional `降级与备选方案` info callout; conditional
  `风险提示` warning callouts; conditional `查看完整证据` collapsible;
  image/table blocks; final `actions` block. Card header
  `[Resource Coordination · <source_bot>] <title>` ≤200.
- **Comparison-table aggregate length limit (locked)**: identical to
  REQ-RST-001's rule, applied to `allocation_options[]`: per option,
  `prosCell.length + consCell.length > 10_000` during **input validation**
  emits `INVALID_TEMPLATE_INPUT` error `{field:'allocation_options',
  code:'INVALID_LENGTH', why:'comparison table cells exceed safe table
  limits', hint:'Shorten allocation_options[].pros/cons values so the
  comparison table fits TableSpec limits.'}` — never compile stage, never
  silently truncated.
- Schema/metadata: draft 2020-12 schema with required list
  `['request_id','decision','requested_resource','owning_team',
  'urgency_note','impact_scope','allocation_options']` +
  `anyOf` source_bot/source_agent; `getSchema()` deep-clones;
  `minimal_example` compiles `ok:true`; inputs never mutated.

### REQ-RST-009 — Skill drift locks & progressive disclosure (Slice 1 +
Slice 2 final sync)

- Generated reference JSON files
  `skills/agent-lark-ui/references/{execution-blocked,risk-authorization,
  release-approval,info-request,resource-coordination}.json` equal runtime
  `getSchema()` outputs (2-space pretty + trailing newline), committed.
- `test/skill-drift.test.mjs` updated: line count 35–50 enforced; required
  tokens include all eight `references/<template>.json` paths and the five
  `--template <name> --schema` route tokens; deep-equal checks for all
  eight template references + `blocks-schema.json`.
- `SKILL.md` gains route rows and concise guardrail notes for all five new
  templates while staying within the 50-line bound.
- Slice 1 adds `examples/execution-blocked-request.json`,
  `examples/risk-authorization-request.json`,
  `examples/release-approval-request.json`; Slice 2 adds
  `examples/info-request-request.json` and
  `examples/resource-coordination-request.json`; example tests compile all
  five.

### REQ-RST-010 — Examples, documentation & changelog sync (Slice 1 + Slice 2)

- `README.md`, `docs/protocol.md`, `CHANGELOG.md` updated to document the
  eight-template discovery surface (final sync in Slice 2).
- Existing three built-ins' docs/behavior unchanged.

### REQ-RST-011 — Shared sanitizer reuse with zero regressions (all slices)

- Every new template routes all inputs, rendered cards, options, schemas,
  minimal examples, descriptors, and diagnostics through
  `src/templates/sanitize.mjs`: free-text domain configured-first
  (`scrubConfiguredSecrets` exact + mixed-case/percent/`+` variants, then
  built-in Bearer/assignment scan preserving clean URLs, then final
  configured re-scrub); structured URL domain only for schema-confirmed URL
  fields (`decision.url`, `operation.url`, `release.url`) or values parsing
  as valid `http(s)://` URLs (clearing userinfo, removing sensitive query
  and `#fragment` params, sanitizing nested redirect URLs; invalid/non-
  http(s) values fall back to the full free-text pipeline);
  `$schema`/`$id` structural configured-only; diagnostics through
  `sanitizeTemplateDiagnostic` (single-line, ≤300, C0/C1→space); success
  payloads through `sanitizeTemplatePayload` (CRLF→LF, disallowed C0/C1→
  space).
- Minimal examples build through `src/templates/example-safe.mjs`
  (`safeText`, `pickCandidate`, `generateCandidate`, `isSafeHttpUrlValue`,
  `pickSafeUrl`) with a repair pass mirroring
  `repairTechDecisionExample`: even under active configured secrets
  overlapping `http`/`https` or `[REDACTED]`, the returned minimal example
  compiles `ok:true` and contains no secret fragment; a full fallback
  example is used when repair fails.
- C0/C1 policy: multiline fields normalize CRLF/CR→LF then reject
  `[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]`; single-line
  fields and list items reject all C0/C1 including CR/LF/tab.

### REQ-RST-012 — Backward compatibility, packaging & Phase 0 discipline

- Existing built-ins' compile output, blocks, card, schema, reference JSON,
  and defaults stay unchanged; only global built-in list/available-template
  expectations intentionally gain the five new names.
- Raw `agent_hitl_v1` requests, store/lifecycle/receipt tools, callback
  protocol, Card 2.0 renderer, and table renderer are untouched.
- Existing 9 MCP tools retain names and input schemas.
- No new runtime dependency; no package version bump inside the feature
  slices; `specs/` excluded from the npm tarball (`npm pack --dry-run --json`
  shows 0 `specs/` entries); leak scan 0 findings.
- Phase 0 adds exactly the six capsule files under
  `specs/features/remaining-scene-templates/` and touches none of `src/`,
  `bin/`, `test/`, `skills/`, `examples/`, `docs/`, `README.md`,
  `CHANGELOG.md`, `package.json`, `package-lock.json`, or
  `~/.loopx/registry.global.json`.

## 3. Acceptance Criteria (AC 矩阵 / Feature-level AC)

| AC | Criterion | Slice |
|---|---|---|
| AC-01 | `execution-blocked` required/optional evidence validation matches REQ-RST-001 field contract exactly (names, bounds, enums, self-healing `missing[]`, `INVALID_TEMPLATE_INPUT` errors, no input mutation) | 1 |
| AC-02 | `execution-blocked` duplicate `unblock_options[].name` fails `INVALID_TEMPLATE_INPUT` with locked code `DUPLICATE_ALTERNATIVE_NAME`; `recommended_option` mismatch is a missing entry | 1 |
| AC-03 | `execution-blocked` compile produces the §4.3 block order, default options, subject binding, Card 2.0 header, and `getSchema()` minimal example compiling `ok:true` | 1 |
| AC-04 | `risk-authorization` validation matches REQ-RST-002 exactly, including `risk_level` enum missing-entry behavior | 1 |
| AC-05 | `risk-authorization` compile produces the §5.3 block order, default options, subject binding, and schema/example | 1 |
| AC-06 | `release-approval` validation matches REQ-RST-003 exactly, including hex `revision`, gate status enum, and `DUPLICATE_GATE_NAME` | 1 |
| AC-07 | `release-approval` compile produces the §6.3 block order (gates table with localized status), default options, subject binding with always-set `subject_revision`, and schema/example | 1 |
| AC-08 | `BUILTIN_TEMPLATE_NAMES` equals the sorted eight after Slice 2 (six after Slice 1); `listTemplates()` matches; collision protection covers all built-ins (`TEMPLATE_NAME_CONFLICT`) | 1 + 2 |
| AC-09 | CLI `--list-templates` lists all registered templates sorted; `--template <name> --schema` resolves all; unknown template keeps `UNKNOWN_TEMPLATE` + sorted `available_templates`, exit 2 | 1 + 2 |
| AC-10 | MCP descriptors/`available_templates` list all registered templates; 9 tool names and input schemas unchanged | 1 + 2 |
| AC-11 | `info-request` validation matches REQ-RST-007 exactly, including `DUPLICATE_CHOICE_LABEL` and the Path 1 `allow_input:false` default lock | 2 |
| AC-12 | `resource-coordination` validation matches REQ-RST-008 exactly, including `DUPLICATE_ALLOCATION_NAME` | 2 |
| AC-13 | All five templates scrub inputs configured-first before validation; URL fields use structured URL domain with fragment/redirect stripping and non-URL free-text fallback; diagnostics and success payloads outward-sanitized; C0/C1 policy enforced | all |
| AC-14 | All five templates' minimal examples compile `ok:true` even under active configured secrets overlapping `http`/`https` or `[REDACTED]` (via `example-safe.mjs` repair/fallback) | all |
| AC-15 | Skill references for all five new templates deep-equal runtime `getSchema()`; `SKILL.md` stays within 35–50 lines with required tokens | 1 + 2 |
| AC-16 | `src/index.mjs` re-exports all new public APIs under distinct names; no duplicate `getSchema` binding | 1 + 2 |
| AC-17 | Five minimal request examples compile `ok:true` and are covered by example tests | 1 + 2 |
| AC-18 | `README.md`, `docs/protocol.md`, `CHANGELOG.md` document the eight-template discovery surface | 1 + 2 |
| AC-19 | Slice 1 verification: `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` full green; `npm run check:leaks` 0 findings; `npm pack --dry-run --json` 0 `specs/` entries; `loopx-flow doctor` exit 0; `loopx-flow pre-review --l0-only --json` exit 0 with 0 violations; registry SHA-256 unchanged | 1 |
| AC-20 | Slice 1 code review approved before merge | 1 |
| AC-21 | `info-request` compile produces the §7.3 block order (candidate-choice callout), default options, subject binding, and schema/example | 2 |
| AC-22 | `resource-coordination` compile produces the §8.3 block order (allocation table), default options, subject binding, and schema/example | 2 |
| AC-23 | Slice 2 final sync: registry/CLI/MCP/Skill/docs describe all eight templates; drift tests lock all eight references | 2 |
| AC-24 | Slice 2 verification: both timezone test runs green; leak scan 0; pack 0 `specs/`; doctor exit 0; pre-review 0 violations; registry SHA-256 unchanged; code review approved before merge | 2 |

## 4. Scope & Non-goals

- **In scope**: five new built-in template modules; registry/CLI/MCP
  exposure; Skill references + `SKILL.md`; examples; docs; tests.
- **Out of scope**: changes to existing built-ins; new block types; raw
  Card JSON passthrough; external loader format changes; store/lifecycle/
  receipt changes; new dependencies; version bumps; LoopX registry
  mutation; Gate 1/Gate 2 self-approval; merge/release in Phase 0.

## 5. Allowed write scope (implementation slices)

> **Intentional built-in list expectation updates**: five existing test
> files hardcode the exact three-name built-in list and must be updated so
> full `npm test` stays green without write-scope violations:
> `test/templates-pr-review.test.mjs`, `test/template-catalog.test.mjs`,
> `test/mcp-external-template.test.mjs`, `test/review-round1.test.mjs`,
> `test/review-round2.test.mjs`. **Slice 1** updates them to the six-name
> list; **Slice 2** updates them to the eight-name list. Updates are limited
> to built-in list / `available_templates` expectations; every other
> assertion in those files stays intact.
>
> **CLI/MCP sync scope (locked)**: `src/decision-send.mjs` and
> `src/mcp-server.mjs` are in the write scope of **both** slices. Slice 1
> updates usage text and MCP descriptor guidance for the first three new
> templates; Slice 2 performs the final sync covering all five. No
> functional CLI/MCP behavior changes — only discovery content and usage
> text grow.

- Slice 1: `src/templates/execution-blocked.mjs`,
  `src/templates/risk-authorization.mjs`,
  `src/templates/release-approval.mjs`, `src/templates/index.mjs`,
  `src/index.mjs`, `src/decision-send.mjs`,
  `src/mcp-server.mjs`,
  `skills/agent-lark-ui/SKILL.md`,
  `skills/agent-lark-ui/references/{execution-blocked,risk-authorization,release-approval}.json`,
  `examples/{execution-blocked,risk-authorization,release-approval}-request.json`,
  `README.md`, `docs/protocol.md`, `CHANGELOG.md`,
  `test/execution-blocked-template.test.mjs`,
  `test/risk-authorization-template.test.mjs`,
  `test/release-approval-template.test.mjs`,
  `test/template-registry.test.mjs`, `test/cli-template.test.mjs`,
  `test/mcp-server.test.mjs`, `test/skill-drift.test.mjs`,
  `test/examples.test.mjs`,
  `test/templates-pr-review.test.mjs`, `test/template-catalog.test.mjs`,
  `test/mcp-external-template.test.mjs`, `test/review-round1.test.mjs`,
  `test/review-round2.test.mjs`.
- Slice 2: `src/templates/info-request.mjs`,
  `src/templates/resource-coordination.mjs`, `src/templates/index.mjs`,
  `src/index.mjs`, `src/decision-send.mjs`,
  `src/mcp-server.mjs`,
  `skills/agent-lark-ui/SKILL.md`,
  `skills/agent-lark-ui/references/{info-request,resource-coordination}.json`,
  `examples/{info-request,resource-coordination}-request.json`,
  `README.md`, `docs/protocol.md`, `CHANGELOG.md`,
  `test/info-request-template.test.mjs`,
  `test/resource-coordination-template.test.mjs`,
  `test/template-registry.test.mjs`, `test/cli-template.test.mjs`,
  `test/mcp-server.test.mjs`, `test/skill-drift.test.mjs`,
  `test/examples.test.mjs`,
  `test/templates-pr-review.test.mjs`, `test/template-catalog.test.mjs`,
  `test/mcp-external-template.test.mjs`, `test/review-round1.test.mjs`,
  `test/review-round2.test.mjs`.

## 6. Verification plan

Each slice, before merge:

1. RED tests written and confirmed failing before implementation.
2. `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` full green.
3. `npm run check:leaks` 0 findings.
4. `npm pack --dry-run --json` 0 `specs/` entries.
5. `loopx-flow doctor` exit 0.
6. `loopx-flow pre-review --l0-only --json` exit 0, 0 violations.
7. `~/.loopx/registry.global.json` SHA-256 unchanged.
8. Code review approval.

## 7. Dependency order

Gate 1 approval → S1-T1 → S1-T2 → S1-T3 → S1-T4 → S1-T5 (Slice 1 gate) →
S2-T1 → S2-T2 → S2-T3 → S2-T4 (Slice 2 gate). Slice 2 must not start before
Slice 1 is green.

## 8. Risks & review points

- **Registry list expectations**: existing tests asserting the three-name
  built-in list change intentionally; updates must be explicit and reviewed.
- **Card block-count limits**: five templates add conditional callouts;
  oversized optional evidence must fail closed (`TEMPLATE_COMPILE_ERROR`),
  never truncate.
- **Comparison-table aggregate length limit (locked)**: comparison-table
  cells (unblock/allocation option pros/cons) cannot exceed TableSpec
  limits with maximum-length inputs — per-cell `TableSpec` validation
  will not fire because a single cell is ~5,029 chars at the locked
  maximum, below `MAX_CELL_TEXT_LENGTH = 10_000`. The binding guard is
  the aggregate check mirroring `tech-decision.mjs`
  (`MAX_TABLE_CELL_CHARS = 10_000`): during **input validation**, if
  `prosCell.length + consCell.length > 10_000`, fail closed with
  `INVALID_TEMPLATE_INPUT` (`INVALID_LENGTH`) on the option array —
  never at compile stage, never silently truncated; render-stage
  `TableSpec` errors remain a fail-closed backstop.
- **Path 1 semantics**: `info-request` must not default `allow_input` to
  `true`; tests lock the default and the explicit opt-in.
- **Secret overlap**: minimal examples must stay compilable under secrets
  overlapping `http`/`https`/`[REDACTED]`; repair/fallback via
  `example-safe.mjs` is mandatory.
- **Drift lock line bound**: `SKILL.md` must stay within 35–50 lines across
  eight route rows; the final rewrite is verified by the drift test.
