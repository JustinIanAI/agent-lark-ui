# 05 — Phase 0 Evidence Ledger

- **Feature**: `wave3-5-card-fidelity-and-store-readback` (Wave 3.5, Item #63)
- **Phase**: Phase 0 — Spec Anchor (DRAFT; Gate 1 approval pending)
- **Base commit**: `ec6efb7c19337e9bda2bcb8fb23c2fd8e43ccead` (`origin/main`, v0.9.2)
- **Work branch**: `JustinIanAI/wave3-5-phase0-contract`
- **Worktree**: isolated worktree of `JustinIanAI/agent-lark-ui`
- **Date**: 2026-12-21
- **Contract hash (SHA-256 of frozen `04-contract.md`)**:
  `b17a8a3992e2bb50e8eedd3c238d0a2bddf131718f49e87048ca5dc24994a7f2`

## 1. Deliverables (exactly six files, all new)

| File | Bytes | Role |
| --- | --- | --- |
| `00-context.md` | 19373 | Problem framing, grounded baseline map, scope, constraints, traceability index |
| `01-decisions.md` | 33529 | Frozen ADRs `ADR-W35-001`–`ADR-W35-010` |
| `02-design.md` | 47127 | Implementation blueprint for all five items |
| `03-tasks.md` | 16471 | Planned tasks `W35-T1`–`W35-T9` and traceability |
| `04-contract.md` | 33542 | Requirements `REQ-W35-001`–`018`, AC matrix `AC-01`–`AC-18`, scope, verification, allowed write scope |
| `05-evidence.md` | (this file) | Evidence ledger |

No file outside `specs/features/wave3-5-card-fidelity-and-store-readback/` was
created or modified. `git diff --name-only origin/main...HEAD` after commit is
expected to list exactly these six paths.

## 2. Baseline grounding

All capsule statements about existing code were verified against
`origin/main` at `ec6efb7` (`v0.9.2`) in this worktree, including:
`src/templates/pr-review.mjs` (states, top-level fields, URL validation,
review-matrix/link validation, header template, compile paths, warning
sanitization, option schema), `src/blocks.mjs` (`review_bug_matrix` validation,
schema, renderer), `src/im-capability.mjs` (`FEISHU_CARD_V2_PROFILE`, cell
profile predicate), `src/table-card.mjs` (mode resolution constants,
`resolveTableLayoutMode`/`renderTableElements` fallback to `kv_cards`),
`src/ui-composer.mjs` (evidence collapsible, matrix slotting, core block
order), `src/l4-pipeline.mjs` (warning whitelist and sanitization),
`src/reply.mjs` (header templates, UX-004 resolution, flags, `buildCardContent`
JSON-string return, `buildReplyPayloads`, `deliverReply`, main),
`src/hitl-card.mjs` (button constants, visual width, layout mode, header
mapping, option button, row-split label, controls, render),
`src/hitl-protocol.mjs` (option fields, normalization, `allow_input`),
`src/hitl-callback.mjs` (`choice_payload`), template modules and
`src/templates/external-template.mjs` (option schemas/keys),
`src/decision-send.mjs` (CLI flags/usage/parsing, store resolution,
`sendDecisionRequest` validation return semantics, failure envelope),
`src/channels/feishu.mjs` (allowed keys, forwarding), `src/config.mjs`
(env-file and store resolution, `loadConfig`), `src/hitl-store.mjs` (store
version, API, record shape top-level `request_id` and nested
`request: structuredClone(request)`), `src/bridge.mjs` (store construction),
`src/mcp-server.mjs` (tool schema, store resolver, send handler, warning
merge, failure mapping), `src/index.mjs`, and existing tests including
`test/templates-pr-review.test.mjs`, `test/blocks.test.mjs`,
`test/blocks-new-types.test.mjs`, `test/cli-template.test.mjs`,
`test/hitl-protocol.test.mjs`, `test/hitl-card.test.mjs`,
`test/mcp-server.test.mjs`, `test/mcp-feed-dedup.test.mjs`,
`test/cli-config-precedence.test.mjs`, and `test/skill-drift.test.mjs`.

## 3. Phase 0 verification outputs

All commands were run in this worktree after the Round 1 review fixes; outputs
are actual.

| Check | Command | Result |
| --- | --- | --- |
| Tests (UTC) | `TZ=UTC npm test` | `tests 1636`, `pass 1636`, `fail 0`, `skipped 0`, `todo 0`, duration `37511.413709 ms` |
| Tests (Asia/Shanghai) | `TZ=Asia/Shanghai npm test` | `tests 1636`, `pass 1636`, `fail 0`, `skipped 0`, `todo 0`, duration `37626.915 ms` |
| Docs onboarding guard | `npm run check:docs-onboarding` | `docs-onboarding-guard: OK` |
| Leak guard | `npm run check:leaks` | `check:leaks passed: 279 files scanned, 279 tracked, 0 findings` |
| Package tarball | `npm pack --dry-run --json` | `name: agent-lark-ui`, `version: 0.9.2`, `fileCount: 115`, `specsFiles: []` |
| Contract verifier | Portable `loopx-flow` contract verifier (`contract-spec verify --contract specs/features/wave3-5-card-fidelity-and-store-readback/04-contract.md --json` from the installed `loopx-flow` package) | `ok: true`, `goal_id: ""`, `zero_story: true`, `allowed_write_scopes_declared: true`, `allowed_write_scope_count: 76`, `errors: []` |
| `loopx-flow` availability | `loopx-flow --help` (installed package) | `loopx-flow v1.2.4` help rendered (usage and commands listed) |
| Branch / base | `git rev-parse HEAD`; `git branch --show-current` | pre-commit HEAD `ec6efb7c19337e9bda2bcb8fb23c2fd8e43ccead`; `JustinIanAI/wave3-5-phase0-contract` |
| Restricted vocabulary / host-path scan | case-insensitive grep over the six capsule files for sales/licensing terms, personal identifiers, host service-manager names, absolute home-path markers, and host-local tool paths | 0 matches |

## 4. Evidence integrity notes

- The contract hash above is the SHA-256 of `04-contract.md` after all contract
  text was frozen; no edits to `04-contract.md` occur after this hash is
  recorded.
- This evidence ledger was updated after the Round 1 review fixes and gate
  re-runs; it changes no source, test, configuration, or contract file.
- Phase 0 creates no implementation code, so there is no runtime behavior to
  demonstrate beyond the existing suite staying green and the structural
  contract verifier returning `ok:true`.
- Global LoopX registry state is environment-specific and is not used as a PR
  gate and not recorded as evidence here; only the portable contract verifier
  and `loopx-flow` availability are part of the reproducible verification.
- PR URL, PR number, and final HEAD SHA are reported through the coordinator
  handoff rather than embedded self-referentially in this file.
- The Phase 0 PR is opened Ready (non-draft) and is not merged by the worker;
  Gate 1 approval remains with the reviewer/coordinator.

## 5. Round 1 review findings resolution

All 10 findings from the Round 1 review (`P0=0, P1=4, P2=6`) are resolved in
the capsule:

- P1-1: `04-contract.md` §7 adds `test/blocks.test.mjs`,
  `test/cli-template.test.mjs`, and `test/mcp-feed-dedup.test.mjs`; also
  verified and aligned `test/blocks-new-types.test.mjs`,
  `test/mcp-server.test.mjs`, and `test/cli-config-precedence.test.mjs`
  assertions in `03-tasks.md` and `02-design.md` §7.
- P1-2: `02-design.md` §6.1/§6.2 now put feed-dedup strictly before Store path
  preflight/register, matching `04-contract.md` and `01-decisions.md`.
- P1-3: readback now uses actual store fields `record.request_id` and
  `record.request?.request_id`; `request_id_mismatch` is in the closed reason
  enum across `01-decisions.md`, `02-design.md`, and `04-contract.md`.
- P1-4: `buildCardContent` keeps its JSON-string return; additive
  `buildCardContentWithMeta` returns `{content, warnings}`, and
  `buildReplyPayloads().warnings` / `deliverReply().warnings` carry the
  conflict warning.
- P2-5: custom-profile undersized cells are deterministic: layout delegates to
  `renderTableElements`, resolves to `kv_cards` (never forced `table`), and
  emits `REVIEW_MATRIX_CELL_WIDTH_EXCEEDED`.
- P2-6: ADR and design agree on multi-line-syntactic/collapsed rendered
  `module`/`summary` and exclusion of `files` from detector scoring.
- P2-7: aggregator pseudocode uses explicit per-severity accumulators and
  row/category shapes matching the described input.
- P2-8: invalid-intent error modes are closed per API: helper/render throw
  `RangeError`, `sendDecisionRequest` returns `{ok:false,error:{...}}` before
  feed/Store/render/send.
- P2-9: `diff_stats_only` token set covers `12 lines changed`,
  `12 insertions, 3 deletions`, and standard `git diff --stat` variants.
- P2-10: verification references are portable (no host-local temp path), and
  unrelated global registry noise was removed from the ledger.

## 6. Post-edit confirmation

After writing this file, the following were re-run:

- `npm run check:leaks`
- portable `loopx-flow` contract verifier (`contract-spec verify --contract specs/features/wave3-5-card-fidelity-and-store-readback/04-contract.md --json`)
- restricted-vocabulary / host-path scan over all six capsule files
- `git status --short` and, after commit, `git diff --name-only origin/main...HEAD`

Actual outputs are reported in the worker handoff and summarized in §3 above;
the expected final state is: leak guard 0 findings, contract verifier unchanged
`ok:true` (hash of `04-contract.md` unchanged), scan 0 matches, and exactly six
added capsule paths in the diff against `origin/main`.
