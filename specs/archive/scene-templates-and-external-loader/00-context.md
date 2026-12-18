# 00 — Context & Problem Framing

- **Feature**: `scene-templates-and-external-loader`
- **Repository**: `JustinIanAI/agent-lark-ui`
- **Base commit**: `89f670bf621644acbc282c9d232226fd5a532462` (`v0.6.1`)
- **Spec branch**: `feat/scene-templates-external-loader-spec`
- **Phase**: Phase 0 — Spec Anchor (DRAFT; Gate 1 human approval pending)
- **Date**: 2026-12-17
- **Direction**: Direction A — Built-in PRD v2 scene templates + safe external declarative template loader

> **Phase 0 boundary.** This capsule is specification only. It ships zero
> production code changes, does not bump the package version, does not register
> or mutate LoopX goals, does not touch the live registry file, and does not
> self-approve Gate 1 or Gate 2. Exactly six files under
> `specs/features/scene-templates-and-external-loader/` are added.

## 1. Why this feature exists

`agent-lark-ui` `v0.6.1` already provides one first-class scene template
(`pr-review`) on top of a small safe semantic `blocks[]` IR, a shared Card 2.0
renderer, a normalized `agent_hitl_v1` `DecisionRequest`, CLI send/lifecycle
entrypoints, and a local stdio MCP server. Two gaps prevent teams from using
decision cards consistently across the rest of the PRD v2 workflow:

### 1.1 Missing high-frequency scene templates

The decision-card protocol is generic, so callers *can* hand-build raw
`DecisionRequest`s or reuse `pr-review` for unrelated decisions. In practice
that produces inconsistent evidence, ad-hoc card layouts, weak fail-closed
validation, and no drift-locked schema/docs for the two most frequent
non-PR-review scenes:

1. **Contract & Spec Anchor approval (`contract-change`)** — Gate 1 needs an
   approver to review a contract revision (project/feature identifier,
   contract SHA/revision, locked decisions, scope and breaking impact,
   rollback/risk notes) and choose approve / revise / reject. Today an agent
   must improvise raw JSON, losing the structured `MISSING_REQUIRED_EVIDENCE`
   self-healing loop and supersede binding on a stable contract subject.
2. **Architecture / technical option trade-off approval (`tech-decision`)** —
   a technical decision needs explicit problem framing, 2–8 compared
   alternatives (pros, cons, cost, risk), a recommended option that must match
   one listed alternative, rationale, and reversibility/constraints. Today the
   comparison table and consistency checks are re-implemented per caller.

Both scenes need the same guarantees `pr-review` already has: single-source
definitions, bounded fields, C0/C1 control-character rejection, safe
allowlisted `blocks[]` compilation, default `allow_input: false` one-click
buttons, normalized `DecisionRequest`, self-describing JSON Schema + minimal
example, CLI/MCP discovery, and drift-locked Skill references.

### 1.2 No zero-code extension path for custom scene templates

Today `src/templates/index.mjs` supports programmatic registration
(`registerTemplate()`), which requires importing JavaScript from library source.
Users who need a localized or organization-specific decision card (for example
a release-readiness or incident-mitigation scene) must either send raw
`DecisionRequest`s with no template validation or write JavaScript and edit the
package. A **safe declarative external template loader** closes this gap
without becoming a code-execution surface:

- Declarative JSON template definitions loaded from an explicit file or
  directory (`--template-file <path>`, `--templates-dir <dir>`, or
  `AGENT_LARK_TEMPLATES_DIR`; MCP server startup env/options).
- Strictly validated, bounded, fail-closed, and compiled **only** into the
  existing allowlisted `src/blocks.mjs` IR and `DecisionRequest` schema; no JS
  `import()`, `eval`, `new Function`, `vm`, or arbitrary code execution.
- No prototype pollution, no path traversal or symlink escape, no shadowing of
  built-in or registered template names (`TEMPLATE_NAME_CONFLICT`), atomic
  all-or-nothing loading, scrubbed diagnostics, and C0/C1 normalization across
  every interpolated value.

## 2. Baseline facts (verified on the base commit)

| Fact | Observed value |
|---|---|
| Tests | `npm test` → `tests 549`, `pass 549`, `fail 0` |
| Leak scan | `npm run check:leaks` → `104 files scanned, 104 tracked, 0 findings` |
| Packed files | `npm pack --dry-run --json` → `53` files, **0 `specs/` entries** |
| `package.json` version | `0.6.1` (not changed by this feature during Phase 0) |
| Built-in templates | `['pr-review']` only (`TEMPLATE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/`) |
| Template registry | Module-global `Map`; `registerTemplate()`, `getTemplate()`, `listTemplates()`, `compileTemplate()`; throws `TemplateRegistryError` on duplicate/invalid definitions |
| `pr-review` public shape | `PR_REVIEW_TEMPLATE`, `PR_REVIEW_SCHEMA_VERSION = '1.0'`, `prReviewTemplate`, `validateTemplateInput`, `compilePrReviewInput`, `getPrReviewSchema`, `getSchema`, `PR_REVIEW_JSON_SCHEMA`, `PR_REVIEW_MINIMAL_EXAMPLE` |
| `pr-review` defaults | `kind: 'approval'`, `allow_input: false` unless caller opts in, default two options `[approve_merge, hold]`, `subject_id = pr:<repo>#<number>`, `subject_revision = pr.head_sha` |
| Safe blocks IR | 7 allowlisted types: `summary`, `table`, `callout`, `collapsible`, `image`, `divider`, `actions`; `MAX_BLOCKS = 64`, `MAX_BLOCK_DEPTH = 2`, `MAX_BLOCK_MARKDOWN = 20000`, `MAX_BLOCK_TITLE = 200`, `MAX_BLOCK_ALT = 200`; `validateBlocks()` + `renderBlocksToElements()` fail closed |
| Decision protocol | `agent_hitl_v1` (legacy `orca_hitl_v1` callback alias); `validateDecisionRequest()` / `assertValidDecisionRequest()`; `title` ≤ 200, `summary` ≤ 4000, `detail_markdown` ≤ 20000; approval requires 2–4 options; `allow_input` defaults `false` |
| CLI template flags | `--template <name>`, `--schema`, `--blocks-schema`; no `--list-templates`, `--template-file`, or `--templates-dir`; `--template` resolves only the global registry |
| CLI template modes | `--schema` prints template JSON without credentials; `--request` + `--template` compiles; `--dry-run --json` renders Card 2.0 without credentials; unknown template emits `UNKNOWN_TEMPLATE` with `available_templates` and exits `2` |
| MCP tools | 9: `list_decision_templates`, `get_decision_template_schema`, `get_ui_blocks_schema`, `send_decision_card`, `invalidate_decision_card`, `cancel_decision_card`, `mark_decision_applied`, `mark_decision_failed`, `get_decision_status` |
| MCP template tooling | `getTemplate`/`listTemplates` global lookup; no external template source; existing tool input schemas are `additionalProperties: false` |
| Skill drift lock | `test/skill-drift.test.mjs` asserts `skills/agent-lark-ui/SKILL.md` is 35–50 lines, contains required route tokens, and `references/pr-review.json` + `references/blocks-schema.json` deep-equal runtime sources |
| Scrubbing helpers | `src/hitl-store.mjs` exports `redactSensitiveText()` (built-in bearer/assignment/URL redaction) and `scrubConfiguredSecrets(value, secrets)` (configured secrets + linear percent-encoded/`+` variants) |
| Node/deps | Node.js `>=22`; runtime dependency only `@larksuiteoapi/node-sdk`; template/loader code is built-ins only |
| Registry integrity | `~/.loopx/registry.global.json` SHA-256 `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` before Phase 0 |

Relevant source anchors on `89f670b`:

- `src/templates/index.mjs` — global template registry (`registerTemplate`,
  `getTemplate`, `listTemplates`, `compileTemplate`), `TemplateRegistryError`,
  `TEMPLATE_NAME_RE`, prototype-safe clone/deep-freeze, built-in `pr-review`
  registration.
- `src/templates/pr-review.mjs` — single-source template pattern: required
  evidence + `MISSING_REQUIRED_EVIDENCE` self-healing output, bounded field
  validation, block construction, `renderBlocksToElements`, protocol
  validation, Card 2.0 assembly, self-describing schema + minimal example.
- `src/blocks.mjs` — allowlisted 7-type block IR, `validateBlocks`,
  `renderBlocksToElements`, `BLOCKS_SCHEMA`, `MAX_*` constants, fail-closed
  validation (unknown types/fields, sparse arrays, control chars, nesting).
- `src/hitl-protocol.mjs` — `validateDecisionRequest`,
  `assertValidDecisionRequest`, `normalizeDecisionRequest`, limits, option and
  subject validation, protocol fields.
- `src/hitl-card.mjs` — shared `renderDecisionCard` / `headerTemplateFor` /
  adaptive controls used by templates and send paths.
- `src/hitl-store.mjs` — `redactSensitiveText`, `scrubConfiguredSecrets`
  (secret scrubbing primitives reused by external template diagnostics).
- `src/decision-send.mjs` — CLI argument parser (`parseDecisionSendArgs`),
  template mode handling, `--schema`/`--request`/`--dry-run`, usage text,
  unknown template / compile error envelopes, exit codes.
- `src/mcp-server.mjs` — `MCP_TOOLS`, `createMcpServer`, template list/schema/
  compile handlers, `collectSecrets`/`scrubText`/`sanitizeDeepValue`, active
  secret scrubbing, `runMcpStdio`.
- `skills/agent-lark-ui/SKILL.md` and `references/{pr-review,blocks-schema}.json`
  — progressive disclosure index and drift-locked runtime references.
- `test/templates-pr-review.test.mjs`, `test/cli-template.test.mjs`,
  `test/mcp-server.test.mjs`, `test/skill-drift.test.mjs` — existing template
  regression surface and tests that assert the exact built-in template list.
- `specs/archive/tri-state-receipt-and-per-request-store/` — prior Phase 0
  6-file capsule format, security/closure discipline, and evidence style.

## 3. Goals

1. Add two first-class built-in scene templates as independent
   single-source-of-truth modules:
   - `contract-change` (`src/templates/contract-change.mjs`) for Gate 1 /
     Contract & Spec Anchor approval, with contract identity/revision, locked
     decisions, scope/breaking impact, rollback/risk slots, default
     approve/revise/reject options, stable subject auto-binding, and
     drift-locked schema/reference.
   - `tech-decision` (`src/templates/tech-decision.mjs`) for architecture /
     technical option trade-off approval, with problem statement, 2–8 compared
     alternatives, recommended option consistency validation, rationale,
     reversibility/constraints, comparison table, default
     approve/revise/reject options, and drift-locked schema/reference.
2. Register both built-ins and wire a shared domain-separated sanitization
   module into `pr-review` (configured secrets scrubbed FIRST, then built-in
   generic scan only on free-text/diagnostic domains; structured URL domain
   applies only to schema-confirmed URL fields or valid `http(s)://` URL
   values, strips userinfo/sensitive query params/sensitive `#fragment` params,
   and otherwise falls back to the full configured-first free-text pipeline;
   `$schema`/`$id` configured-only structural; exports, schema, reference JSON
   and ordinary output remain byte-compatible for clean inputs), expose them
   through the registry, CLI (`--template <name> --schema`, `--list-templates`,
   compile/send dry-run), MCP (`list_decision_templates`,
   `get_decision_template_schema`, `send_decision_card`), and update the Skill
   progressive disclosure index + drift-locked references.
3. Add a **safe declarative external template loader** (zero-code extension):
   - Load JSON template definitions from `--template-file <path>`,
     `--templates-dir <dir>`, env `AGENT_LARK_TEMPLATES_DIR`, and MCP
     startup options/env.
   - Strict declarative schema (flat `string` / `string_list` evidence fields,
     static options, optional subject templates, safe block templates,
     single-pass `{{field}}` placeholders, required `minimal_example`),
     compiled exclusively into the existing allowlisted `blocks[]` IR and
     `DecisionRequest` schema.
   - Fail-closed security envelope and honest local threat model: declarative
     JSON only, no dynamic code execution, strict JSON parser
     (depth/duplicate/forbidden keys/UTF-8), prototype-pollution immunity,
     cross-platform loader working natively on **macOS and Linux** (no
     `/proc/self/fd` or Linux-only gate): canonicalize the configured root
     with `realpathSync`, reject `..`/path escape and symlinks along relative
     path segments (`lstatSync` check), open a leaf file once with
     `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` via `fs.openSync(resolvedPath, ...)`,
     verify `fstatSync(fd)` (`isFile()`, size ≤ `MAX_TEMPLATE_FILE_BYTES`),
     read strictly from that opened fd, and close in `finally`; reject
     non-regular files (FIFO/device/socket/directory), oversized files, and
     traversal/reopen-by-path. Threat model is a **local single-user CLI /
     stdio MCP tool**: defenses cover misconfigured path traversal, symlinks
     escaping the configured root, symlink loops, non-regular files, size/
     count caps, prototype pollution, arbitrary code execution, and secret
     leakage; same-UID concurrent attacker parent-directory swap-and-restore
     races on macOS (where Node.js lacks `openat(2)` fd-relative bindings) are
     explicitly documented **out-of-scope residual risk**, not claimed
     impossible and not a reason to disable macOS. Bounded size/count/entries,
     atomic all-or-nothing loading, built-in and registered-name collision
     rejection (`TEMPLATE_NAME_CONFLICT`), per-invocation/per-server catalog
     isolation, configured-first domain-separated secret scrubbing (URL domain
     only for valid http(s) URL fields/values with fragment stripping; full
     free-text fallback for invalid/non-URL values) before length/control
     validation and in all diagnostics, C0/C1 normalization, bounded output,
     and structured errors.
4. Provide two cohesive vertical slices with TDD/AC coverage:
   - **Slice 1** — Built-in PRD v2 high-frequency scene templates
     (`contract-change`, `tech-decision`), registry/CLI/MCP/schema/Skill
     integration, tests, docs.
   - **Slice 2** — Safe external declarative template loader, strict JSON
     parser, safe filesystem loading, collision/catalog isolation, CLI/MCP
     integration, scrubbing/normalization, docs/Skill sync, tests.
5. Preserve all existing `agent_hitl_v1` wire behavior, `pr-review` output,
   store/receipt/lifecycle semantics, dependency-free runtime, and packaging
   (no `specs/` in npm tarball).

## 4. Non-goals (explicitly out of scope)

- No JavaScript/TypeScript/plugin/marketplace/npm-package external template
  mechanism; no `import()`, `require()`, `eval`, `new Function`, `vm`, worker,
  child process, or expression language in template content.
- No user-supplied regular expressions, code filters, conditionals beyond a
  single declared-field `when_field` presence switch, loops/repeats, partials,
  includes, remote/http template fetching, or network-side template resolution.
- No dynamic image/table templates or nested declarative blocks in external
  format v1 (`actions` is compiler-owned; external block types are limited to
  `summary`, `callout`, `collapsible`, `divider`, `image` with static `img_key`).
- No raw Card 2.0 JSON passthrough or raw HTML/script elements from external
  templates; no custom renderers bypassing `renderBlocksToElements()` or
  `validateDecisionRequest()`.
- No shadowing/overriding of built-in template names (`pr-review`,
  `contract-change`, `tech-decision`) or programmatically registered template
  names; no global registry mutation from external loading.
- No per-tool MCP arbitrary filesystem path arguments; external sources are
  configured at MCP server startup via options/env only.
- No change to `pr-review` fields, defaults, blocks, card output, schema, or
  callback protocol; existing `available_templates`/`listTemplates()` assertions
  are intentionally updated only to include the two new built-ins.
- No change to store layout (`STORE_VERSION = 2`), receipts, lifecycle,
  callbacks, Card 2.0 renderer, table renderer, reply/image/reaction features.
- No new npm dependency, package version bump, LoopX registry mutation, release
  prep, Gate 1/Gate 2 self-approval, or merge in Phase 0.

## 5. Actors and lifecycle context

| Actor | Interaction |
|---|---|
| Human operator / gate owner | Reviews a Card 2.0 contract-change or tech-decision card and clicks approve / revise / reject |
| Agent runtime (PRD v2 flow) | Supplies structured evidence as template input JSON; receives `MISSING_REQUIRED_EVIDENCE` hints and retries; sends cards via CLI or MCP |
| CLI caller | `agent-lark-send` discovers templates (`--list-templates`), reads schemas (`--template <name> --schema`), compiles/previews (`--request ... --dry-run --json`), optionally loads external definitions (`--template-file`, `--templates-dir`, `AGENT_LARK_TEMPLATES_DIR`) |
| MCP client / host | Starts `agent-lark-mcp` (optionally configured with external template sources via env/options); lists templates, reads schema, compiles/previews/sends cards through existing 9 tools |
| External template author | Writes a declarative JSON template definition (fields, static options, optional subject templates, safe block templates, minimal example) and loads it without editing library source |
| Bridge daemon / store | Receives the compiled `DecisionRequest` and card; existing subject supersede uses `subject_id` + `subject_revision` (`contract:...`, `tech-decision:...`, external subject templates) |
| Security reviewer / auditor | Audits loader for no code execution, path safety, prototype safety, collision handling, secret scrubbing, and fail-closed errors |

## 6. Glossary

- **Scene template** — a named built-in template module (`pr-review`,
  `contract-change`, `tech-decision`) that validates scene-specific evidence,
  compiles to `blocks[]` + normalized `DecisionRequest`, and returns a Card 2.0.
- **External declarative template** — a JSON document validated against
  `template_schema_version: "1.0"`, compiled by the deterministic external
  compiler into the same allowlisted `blocks[]` IR and `DecisionRequest`; never
  executes code.
- **Template catalog** — an invocation/server-scoped read-only overlay view of
  the base template registry plus loaded external templates; prevents global
  registry mutation and cross-invocation/server leakage.
- **Reserved built-in names** — `contract-change`, `pr-review`, `tech-decision`;
  never shadowable by external templates.
- **Subject auto-binding** — derived `subject_id` / `subject_revision` used by
  the existing store supersede path: `contract:<project>:<feature>` +
  contract revision for `contract-change`; `tech-decision:<decision.id>` (+
  optional `decision.revision`) for `tech-decision`; optional declaration
  templates for external templates.
- **`MISSING_REQUIRED_EVIDENCE`** — structured self-healing validation failure
  `{ok:false, code, template, missing:[{field, why, hint}], errors?}` emitted by
  templates when required evidence is missing/invalid; agents gather the listed
  evidence and retry instead of inventing it.
- **`TEMPLATE_NAME_CONFLICT`** — fail-closed load error when an external
  template name collides with a reserved built-in, a programmatically registered
  template, or another external template in the same load.
- **Single-pass interpolation** — placeholder substitution implemented by
  parsing the template string into literal/field tokens and joining replaced
  segments; interpolated values are never re-scanned for placeholders and never
  interpreted by `String.prototype.replace` replacement patterns (`$&`, `$'`).
- **Active secrets** — configured service secrets known to the CLI/MCP runtime
  (env/config app id/secret/webhook URL, `LARK_*`, `FEISHU_*`,
  `AGENT_WEBHOOK_URL`, etc.) scrubbed FIRST via `scrubConfiguredSecrets` exact
  and mixed-case percent-encoded/`+` variants; built-in bearer/assignment
  patterns apply only after configured scrubbing and only in free-text/
  diagnostic domains. Structured URL domain is used only for schema-confirmed
  URL fields or values that parse as valid `http(s)://` URLs, clears userinfo,
  removes sensitive query params and sensitive `#fragment` params, and falls
  back to the full free-text pipeline for invalid/non-http(s) values; `$schema`/
  `$id` use configured-only structural scrub; clean URLs are preserved;
  diagnostics may also apply generic URL redaction after configured-first scrub.
- **Atomic external load** — parse, validate, compile-check examples, and
  collision-check every source before returning any template; any error yields
  `{ok:false}` and zero usable external templates.
