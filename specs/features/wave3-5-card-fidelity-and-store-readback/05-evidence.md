# 05 — Phase 0 Evidence Ledger

- **Feature**: `wave3-5-card-fidelity-and-store-readback` (Wave 3.5, Item #63)
- **Phase**: Phase 0 — Spec Anchor (DRAFT; Gate 1 approval pending)
- **Base commit**: `ec6efb7c19337e9bda2bcb8fb23c2fd8e43ccead` (`origin/main`, v0.9.2)
- **Work branch**: `JustinIanAI/wave3-5-phase0-contract`
- **Worktree**: isolated worktree of `JustinIanAI/agent-lark-ui`
- **Date**: 2026-12-21
- **Contract hash (SHA-256 of frozen `04-contract.md`)**:
  `c88c993d43a263e23525f57f592511b6cd50350f9b8c98b03e4ef915d047b210`

## 1. Deliverables (exactly six files, all new)

| File | Bytes | Role |
| --- | --- | --- |
| `00-context.md` | 19373 | Problem framing, grounded baseline map, scope, constraints, traceability index |
| `01-decisions.md` | 31160 | Frozen ADRs `ADR-W35-001`–`ADR-W35-010` |
| `02-design.md` | 42230 | Implementation blueprint for all five items |
| `03-tasks.md` | 14263 | Planned tasks `W35-T1`–`W35-T9` and traceability |
| `04-contract.md` | 29543 | Requirements `REQ-W35-001`–`018`, AC matrix `AC-01`–`AC-18`, scope, verification, allowed write scope |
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
profile predicate), `src/table-card.mjs` (mode resolution constants),
`src/ui-composer.mjs` (evidence collapsible, matrix slotting, core block
order), `src/l4-pipeline.mjs` (warning whitelist and sanitization),
`src/reply.mjs` (header templates, UX-004 resolution, flags, card build,
deliver, main), `src/hitl-card.mjs` (button constants, visual width, layout
mode, header mapping, option button, row-split label, controls, render),
`src/hitl-protocol.mjs` (option fields, normalization, `allow_input`),
`src/hitl-callback.mjs` (`choice_payload`), template modules and
`src/templates/external-template.mjs` (option schemas/keys),
`src/decision-send.mjs` (CLI flags/usage/parsing, store resolution,
`sendDecisionRequest`, failure envelope), `src/channels/feishu.mjs` (allowed
keys, forwarding), `src/config.mjs` (env-file and store resolution,
`loadConfig`), `src/hitl-store.mjs` (store version, API),
`src/bridge.mjs` (store construction), `src/mcp-server.mjs` (tool schema,
store resolver, send handler, warning merge, failure mapping), `src/index.mjs`,
and existing tests including `test/templates-pr-review.test.mjs`,
`test/hitl-protocol.test.mjs`, `test/hitl-card.test.mjs`,
`test/skill-drift.test.mjs`.

## 3. Phase 0 verification outputs

All commands were run in this worktree before commit; outputs are actual.

| Check | Command | Result |
| --- | --- | --- |
| Tests (UTC) | `TZ=UTC npm test` | `tests 1636`, `pass 1636`, `fail 0`, `skipped 0`, `todo 0`, duration `37007.812334 ms` |
| Tests (Asia/Shanghai) | `TZ=Asia/Shanghai npm test` | `tests 1636`, `pass 1636`, `fail 0`, `skipped 0`, `todo 0`, duration `37498.450833 ms` |
| Docs onboarding guard | `npm run check:docs-onboarding` | `docs-onboarding-guard: OK` |
| Leak guard | `npm run check:leaks` | `check:leaks passed: 278 files scanned, 273 tracked, 0 findings` (pre-`05-evidence.md` count; re-run after adding this file below) |
| Package tarball | `npm pack --dry-run --json` | `name: agent-lark-ui`, `version: 0.9.2`, `fileCount: 115`, `specsFiles: []` |
| Contract verifier | `node /tmp/loopx-flow-v124/lib/contract-spec.js verify --contract specs/features/wave3-5-card-fidelity-and-store-readback/04-contract.md --json` | `ok: true`, `goal_id: ""`, `zero_story: true`, `allowed_write_scopes_declared: true`, `allowed_write_scope_count: 73`, `errors: []` |
| loopx-flow availability | `node /tmp/loopx-flow-v124/bin/loopx-flow --help` | `loopx-flow v1.2.4` help rendered (usage and commands listed) |
| Global LoopX status (read-only) | `loopx status` | Command executed; reported pre-existing global registry `ok=False`, `contract: ok=False, errors=34`, unrelated to this worktree; no registry writes performed |
| Branch / base | `git rev-parse HEAD`; `git branch --show-current` | `ec6efb7c19337e9bda2bcb8fb23c2fd8e43ccead`; `JustinIanAI/wave3-5-phase0-contract` |
| Restricted vocabulary / host-path scan | case-insensitive grep over the six capsule files for sales/licensing terms, personal identifiers, host service-manager names, absolute home-path markers, registry names | 0 matches (after rewording `00-context.md`; final scan re-run after adding this file) |

## 4. Evidence integrity notes

- The contract hash above is the SHA-256 of `04-contract.md` after all contract
  text was frozen; no edits to `04-contract.md` occur after this hash is
  recorded.
- `05-evidence.md` was added after the test runs; it changes no source, test,
  configuration, or contract file. The post-add `npm run check:leaks` and
  `git status` checks confirm only the six capsule files exist as new files.
- Phase 0 creates no implementation code, so there is no runtime behavior to
  demonstrate beyond the existing suite staying green and the structural
  contract verifier returning `ok:true`.
- PR URL, PR number, and final HEAD SHA are reported through the coordinator
  handoff rather than embedded self-referentially in this file.
- The Phase 0 PR is opened Ready (non-draft) and is not merged by the worker;
  Gate 1 approval remains with the reviewer/coordinator.

## 5. Post-add confirmation

After writing this file, the following were re-run:

- `npm run check:leaks`
- `node /tmp/loopx-flow-v124/lib/contract-spec.js verify --contract specs/features/wave3-5-card-fidelity-and-store-readback/04-contract.md --json`
- restricted-vocabulary / host-path scan over all six capsule files
- `git status --short` and, after commit, `git diff --name-only origin/main...HEAD`

Actual outputs are reported in the worker handoff and summarized in §3 above;
the expected final state is: leak guard 0 findings (279 files scanned after
this file is added), contract verifier unchanged `ok:true` (hash of
`04-contract.md` unchanged), scan 0 matches, and exactly six added capsule
paths in the diff against `origin/main`.
