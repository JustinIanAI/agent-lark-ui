# 00 — Context & Problem Framing

- **Feature**: `remaining-scene-templates`
- **Repository**: `JustinIanAI/agent-lark-ui`
- **Base commit**: `ec5778d24f39ce74cffe1febab776cd0f48cef6d` (`v0.7.0`)
- **Spec branch**: `feat/remaining-scene-templates-spec`
- **Phase**: Phase 0 — Spec Anchor (DRAFT; Gate 1 human approval pending)
- **Date**: 2026-12-18
- **Direction**: Direction B — the five remaining PRD v2 business scene templates
  (`execution-blocked`, `risk-authorization`, `release-approval`, `info-request`,
  `resource-coordination`) as two cohesive vertical slices on top of the shipped
  `v0.7.0` built-in templates + safe external declarative loader

> **Phase 0 boundary.** This capsule is specification only. It ships zero
> production code changes, does not bump the package version, does not register
> or mutate LoopX goals, does not touch the live registry file, and does not
> self-approve Gate 1 or Gate 2. Exactly six files under
> `specs/features/remaining-scene-templates/` are added.

## 1. Why this feature exists

`agent-lark-ui` `v0.7.0` already ships a hardened scene-template platform:

- three built-in scene templates — `pr-review` (PR review / Gate 2),
  `contract-change` (contract & spec anchor / Gate 1), `tech-decision`
  (architecture trade-off) — each a single-source module with
  `MISSING_REQUIRED_EVIDENCE` self-healing, safe `blocks[]` compilation,
  default `kind:"approval"` + `allow_input:false`, Card 2.0 assembly, JSON
  Schema + minimal example, and drift-locked Skill references;
- a shared domain-separated sanitizer (`src/templates/sanitize.mjs`) and safe
  example repair helpers (`src/templates/example-safe.mjs`) proven under active
  configured secrets;
- a safe external declarative JSON template loader with strict JSON parsing,
  cross-platform bounded filesystem loading, collision protection
  (`TEMPLATE_NAME_CONFLICT`), and per-invocation/per-server catalog isolation.

What is missing is the rest of the PRD v2 workflow: five business scene
templates that cover the operational middle of the agent–human loop. Agents
currently must either hand-build raw `agent_hitl_v1` requests (losing
structured evidence validation and self-healing) or stretch `tech-decision` /
`contract-change` into scenes they were not designed for (losing scene-accurate
evidence contracts, default option sets, and subject binding).

### 1.1 Missing high-frequency operational scenes (PRD v2 §10.4–10.8)

1. **执行阻塞 (`execution-blocked`, §10.4)** — the agent cannot continue
   executing and needs a human to choose the recovery path: blocker summary,
   blocked task/stage, root cause/error evidence, impact/timeout risk, attempted
   recovery steps, and actionable unblock options (retry / switch approach /
   escalate / abort).
2. **风险授权 (`risk-authorization`, §10.5)** — a high-risk operation needs
   explicit human authorization: operation summary, target resource/scope, blast
   radius & risk level, rollback/mitigation plan, compliance/audit reference,
   and explicit approve-with-scope / deny / defer options.
3. **Release 放行 (`release-approval`, §10.6)** — release gating: version/
   release target, commit/artifact/tag reference with `subject_id`/
   `subject_revision` auto-binding, verification gates summary (tests/CI/
   security/leaks), rollout/rollback plan, breaking changes or disclosures, and
   explicit approve-release / hold / rollback options.
4. **信息补充 (`info-request`, §10.7)** — the agent is missing necessary
   information and needs the human to supply it: concise question/missing-context
   summary, why blocked / what is needed, and structured candidate choices or
   default assumptions. Path 1 semantics apply: `allow_input: false` default —
   the user either clicks a fast one-click choice or replies directly in
   chat/voice with free text.
5. **资源协调 (`resource-coordination`, §10.8)** — resource allocation and
   priority decisions: requested resource/quota/dependency, owning team/service,
   urgency & deadline, fallback/degradation option, and explicit
   approve-allocation / propose-alternative / defer options.

All five scenes need the same guarantees the existing built-ins already have:
single-source definitions, bounded fields, C0/C1 control rejection, safe
allowlisted `blocks[]` compilation, default `allow_input: false` one-click
buttons, normalized `DecisionRequest`, self-describing JSON Schema + minimal
example, CLI/MCP discovery, and drift-locked Skill references.

### 1.2 Reuse, not reinvention

The five templates must reuse the `v0.7.0` security lessons with **zero
regressions**:

- every input string, rendered card string, option, schema literal, minimal
  example, descriptor, and diagnostic routes through
  `src/templates/sanitize.mjs` (configured-secret-first + non-colliding marker
  reconciliation + domain-separated URL sanitization with `#fragment`/redirect
  stripping & non-URL full free-text fallback + pre-URL C0/C1 rejection);
- minimal examples stay compilable even under active configured secrets
  overlapping `http`/`https` or `[REDACTED]` via
  `src/templates/example-safe.mjs`;
- built-in registry collision protection automatically extends to all eight
  built-in names, so external declarative templates still cannot shadow any of
  them (`TEMPLATE_NAME_CONFLICT`).

## 2. Baseline facts (verified on the base commit `ec5778d`, `v0.7.0`)

| Fact | Observed value |
|---|---|
| Tests | `TZ=UTC npm test` → `tests 704`, `pass 704`, `fail 0`; `TZ=Asia/Shanghai npm test` → `pass 704`, `fail 0` |
| Leak scan | `npm run check:leaks` → 0 findings |
| Packed files | `npm pack --dry-run --json` → 0 `specs/` entries |
| `package.json` version | `0.7.0` (not changed by this feature during Phase 0) |
| Built-in templates | `['contract-change', 'pr-review', 'tech-decision']` (`BUILTIN_TEMPLATE_NAMES`, sorted); `TEMPLATE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/` |
| Template registry | Module-global `Map`; `registerTemplate()`, `getTemplate()`, `listTemplates()`, `compileTemplate()`, `createTemplateCatalog({external})`; `TemplateRegistryError` with `.code='TEMPLATE_NAME_CONFLICT'` on duplicate/reserved attempts |
| Shared sanitizer | `src/templates/sanitize.mjs`: `normalizeTemplateSecrets`, `sanitizeTemplateText` (free-text), `sanitizeTemplateUrl` (structured URL), `sanitizeTemplateSchemaLiteral` (`$schema`/`$id`), `sanitizeTemplateDiagnostic`, `sanitizeProtocolDiagnostic`, `sanitizeTemplatePayload`, `assertSingleLineClean`, `assertMultilineClean`, `MAX_DIAGNOSTIC_CHARS=300`, `MAX_TEMPLATE_PAYLOAD_DEPTH=16` |
| Safe example helpers | `src/templates/example-safe.mjs`: `safeText`, `pickCandidate`, `generateCandidate`, `isSafeHttpUrlValue`, `pickSafeUrl` |
| Shared error class | `TemplateValidationError` exported from `src/templates/pr-review.mjs` (reused by every built-in; `.result` carries the structured failure) |
| Safe blocks IR | `src/blocks.mjs`: 7 allowlisted types `summary`, `table`, `callout`, `collapsible`, `image`, `divider`, `actions`; `MAX_BLOCKS=64`, `MAX_BLOCK_DEPTH=2`, `MAX_BLOCK_MARKDOWN=20000`, `MAX_BLOCK_TITLE=200`, `MAX_BLOCK_ALT=200`; `validateBlocks()` + `renderBlocksToElements()` fail closed |
| Decision protocol | `agent_hitl_v1`; `validateDecisionRequest()` / `assertValidDecisionRequest()`; `title` ≤ 200, `summary` ≤ 4000, `detail_markdown` ≤ 20000; approval requires 2–4 unique options; `BUTTON_STYLES = ['primary','danger','default']`; `subject_id`/`subject_revision` ≤ 200 single-line; `allow_input` defaults `false` (Path 1) |
| CLI template flags | `--template <name>`, `--schema`, `--blocks-schema`, `--list-templates`, `--template-file`, `--templates-dir`, env `AGENT_LARK_TEMPLATES_DIR`; unknown template → `UNKNOWN_TEMPLATE` with sorted `available_templates`, exit 2 |
| MCP tools | 9 tools; `list_decision_templates` descriptors carry `source` (`builtin`/`external`/`custom`); external sources configured at server startup only |
| Skill drift lock | `test/skill-drift.test.mjs` asserts `SKILL.md` is 35–50 lines, contains required route tokens, and `references/*.json` deep-equal runtime `getSchema()` outputs |
| Registry integrity | `~/.loopx/registry.global.json` SHA-256 `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` before Phase 0 |

Relevant source anchors on `ec5778d`:

- `src/templates/pr-review.mjs` — built-in template pattern reference:
  required evidence + `MISSING_REQUIRED_EVIDENCE` self-healing, bounded field
  validation, `scanForbiddenKeys`, `checkSparseArray`, protocol probe +
  final `validateDecisionRequest`, block construction, Card 2.0 assembly,
  schema + minimal example, `getSchema(context?)`, frozen template object.
- `src/templates/contract-change.mjs`, `src/templates/tech-decision.mjs` —
  the two most recent built-ins; `tech-decision` is the closest structural
  sibling for `execution-blocked` (decision object + recommended-option
  consistency + comparison table); `contract-change` is the closest sibling
  for `release-approval` (identity object with hex `revision` +
  `subject_id`/`subject_revision` auto-binding).
- `src/templates/sanitize.mjs`, `src/templates/example-safe.mjs` — shared
  sanitization and safe-example repair to be reused by all five new templates.
- `src/templates/index.mjs` — `BUILTIN_TEMPLATE_NAMES`, registry,
  `createTemplateCatalog` collision defense.
- `src/blocks.mjs`, `src/hitl-protocol.mjs`, `src/hitl-card.mjs` — safe IR,
  protocol validation, shared Card 2.0 renderer (`headerTemplateFor`).
- `src/decision-send.mjs`, `src/mcp-server.mjs` — CLI/MCP template discovery,
  compile, schema, and sanitization boundaries.
- `skills/agent-lark-ui/SKILL.md` and `skills/agent-lark-ui/references/*.json`
  — progressive disclosure index and drift-locked runtime references.
- `test/templates-*.test.mjs`, `test/cli-template.test.mjs`,
  `test/mcp-server.test.mjs`, `test/skill-drift.test.mjs` — existing template
  regression surface; tests asserting the exact built-in template list are
  intentionally updated in the implementation slices.
- `specs/archive/scene-templates-and-external-loader/` — prior Phase 0
  6-file capsule format, security/closure discipline, and evidence style.

## 3. Goals

1. Add five first-class built-in scene templates as independent
   single-source-of-truth modules, in two cohesive vertical slices:
   - **Slice 1 (PR #13 — high-urgency engineering operations)**:
     `execution-blocked` (§10.4), `risk-authorization` (§10.5),
     `release-approval` (§10.6);
   - **Slice 2 (PR #14 — collaboration & coordination + final docs/SKILL
     sync)**: `info-request` (§10.7), `resource-coordination` (§10.8), plus
     the final registry → CLI → MCP → Skill/docs sync for all five.
2. Every template reuses the `v0.7.0` shared sanitizer and safe-example
   helpers with zero regressions: configured-secret-first scrubbing before
   validation, domain-separated URL handling with `#fragment`/redirect
   stripping and non-URL full free-text fallback, C0/C1 rejection, sanitized
   diagnostics, and outward payload sanitization on every result/error/schema/
   descriptor.
3. Extend the built-in registry to eight names with automatic collision
   protection so external declarative templates cannot shadow any built-in.
4. Drift-lock `skills/agent-lark-ui/references/<template>.json` for all five
   new templates, extend the `SKILL.md` progressive disclosure index within
   the 35–50 line bound, and keep `npm pack` free of `specs/` leakage.
5. Preserve all existing `agent_hitl_v1` wire behavior, existing built-in
   outputs, store/receipt/lifecycle semantics, dependency-free runtime, and
   packaging.

## 4. Non-goals (explicitly out of scope)

- No changes to existing built-in templates (`pr-review`,
  `contract-change`, `tech-decision`) fields, defaults, blocks, card output,
  schema, or reference JSON; their behavior stays byte-compatible.
- No new runtime dependency, no `package.json` version bump inside the
  feature slices, no LoopX registry mutation, no release prep, no Gate 1/Gate 2
  self-approval, and no merge in Phase 0.
- No new block types, no raw Card 2.0 JSON passthrough, no custom renderers
  bypassing `renderBlocksToElements()` or `validateDecisionRequest()`.
- No external declarative template format changes (external v1 stays as
  shipped in `v0.7.0`); the only loader-visible change is the extended
  reserved built-in name list.
- No changes to store layout, receipts, lifecycle, callbacks, table renderer,
  reply/image/reaction features, or the 9 MCP tool names/input schemas.
- No `info-request` free-text form control: Path 1 keeps `allow_input: false`
  default; free-text answers happen through chat/voice replies, not an added
  input form.

## 5. Actors and lifecycle context

| Actor | Interaction |
|---|---|
| Human operator / on-call owner | Reviews an execution-blocked / risk-authorization / release-approval card and clicks the one-click recovery/authorization/release option |
| Human colleague / information provider | Answers an `info-request` card by clicking a fast choice or replying directly in chat/voice; reviews a `resource-coordination` card and clicks approve-allocation / propose-alternative / defer |
| Agent runtime (PRD v2 flow) | Supplies structured evidence as template input JSON; receives `MISSING_REQUIRED_EVIDENCE` hints and retries; sends cards via CLI or MCP |
| CLI caller | Discovers templates (`--list-templates`), reads schemas (`--template <name> --schema`), compiles/previews (`--request ... --dry-run --json`), sends (`--chat-id oc_...`) |
| MCP client / host | Lists templates, reads schema, compiles/previews/sends cards through the existing 9 tools |
| Bridge daemon / store | Receives the compiled `DecisionRequest` and card; existing subject supersede uses `subject_id` + `subject_revision` |
| Security reviewer / auditor | Audits the five new templates for sanitizer reuse, bounds, collision protection, and fail-closed errors |

## 6. Glossary

- **Scene template** — a named built-in template module that validates
  scene-specific evidence, compiles to `blocks[]` + normalized
  `DecisionRequest`, and returns a Card 2.0.
- **`MISSING_REQUIRED_EVIDENCE`** — structured self-healing validation failure
  `{ok:false, code, template, missing:[{field, why, hint}], errors?}`; agents
  gather the listed evidence and retry instead of inventing it.
- **`INVALID_TEMPLATE_INPUT`** — optional/unknown/structural failure envelope
  `{ok:false, code, template, missing:[], errors:[{field, code, why, hint}]}`.
- **`TEMPLATE_COMPILE_ERROR`** — fail-closed compile-stage envelope when
  sanitized output violates block/protocol/card bounds.
- **Subject auto-binding** — derived `subject_id` / `subject_revision` used by
  the existing store supersede path: `execution-blocked:<decision.id>` (≤146),
  `risk-authorization:<operation.id>` (≤147), `release:<project>@<version>`
  (≤193) + hex `revision`, `info-request:<decision.id>` (≤141),
  `resource-coordination:<decision.id>` (≤150) (plus optional
  `decision.revision`/`operation.revision` where the template has one).
- **Path 1** — `allow_input: false` default: plain one-click approval buttons
  on mobile; free-text input only when a caller deliberately opts in with
  `allow_input: true`.
- **Active secrets** — configured service secrets known to the CLI/MCP
  runtime, scrubbed first via `scrubConfiguredSecrets` exact and
  mixed-case percent-encoded/`+` variants before any built-in regex runs.
- **Reserved built-in names** — the eight sorted names
  `['contract-change', 'execution-blocked', 'info-request', 'pr-review',
  'release-approval', 'resource-coordination', 'risk-authorization',
  'tech-decision']`; never shadowable by external templates.
