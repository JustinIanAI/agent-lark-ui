# 05 — Quality & Verification Evidence

- **Feature**: `compositional-ui-runtime`
- **Status**: Phase 0 spec-anchor evidence captured. No implementation exists yet,
  so all runtime evidence is the Phase 0 baseline verification of the
  six-file capsule against the shipped `v0.8.0` tree (base
  `26f44286e3faa28df3d094fa956d073c705a30a1`).
- **Branch**: `feat/v090-compositional-ui-runtime-spec`
- **Base**: `26f44286e3faa28df3d094fa956d073c705a30a1` (`origin/main`,
  `v0.8.0`)
- **Date**: 2026-12-19
- **04-contract.md raw SHA-256**: recorded in §6 after the final write

This file records only commands actually executed and their observed
output. No Gate 1 or Gate 2 approval is claimed here.

## 0. Base verification (executed before writing the capsule)

| What | Command surface | Finding |
|---|---|---|
| Base commit | `git rev-parse origin/main` after `git fetch origin` | `26f44286e3faa28df3d094fa956d073c705a30a1` — matches the required v0.8.0 head; branch `feat/v090-compositional-ui-runtime-spec` created from it |
| Registry before | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (recorded before any capsule work; re-verified unchanged in §8) |
| Blocks IR | `src/blocks.mjs` | `BLOCK_TYPES` frozen at exactly 7 (`summary`, `table`, `callout`, `collapsible`, `image`, `divider`, `actions`); `MAX_BLOCKS = 64`, `MAX_BLOCK_DEPTH = 2`, `MAX_BLOCK_MARKDOWN = 20_000`; pinned by `test/blocks.test.mjs:73` and `test/cli-template.test.mjs:86` (`oneOf.length === 7`) |
| Table renderer | `src/table-card.mjs` | three-tier adaptive renderer; `NATIVE_TABLE_MAX_COLUMNS = 5`, `NATIVE_TABLE_MAX_CELL_VISUAL_WIDTH = 32` hardcoded; `markdown` cell data_type renders plain text — no safe-link support, no scheme rejection at cell level |
| Reply path | `src/reply.mjs` | non-blocking `warnings[]` surface exists (`IMPLICIT_TITLE_FALLBACK_WARNING`, v0.8.0 `FEED_SUPPRESSED`/`FEED_COALESCED`); `parseMarkdownSegments` splits tables/HRs but performs zero UX-005 normalization |
| MCP | `src/mcp-server.mjs` | `MCP_SERVER_VERSION = '0.8.0'`; exactly 10 frozen tools; `SEND_DECISION_CARD_SCHEMA` already carries the v0.8.0 additive `allowed_approvers` property |
| pr-review | `src/templates/pr-review.mjs` | self-healing evidence validation; `buildBlocks` is the frozen composition order (summary → CI callout → review callout → checks table → risks callout(s) → evidence collapsible(s) → images → tables → actions); two block-sequence assertions in `test/templates-pr-review.test.mjs` pin it |
| New-surface absence | grep over `src/`, `bin/`, `test/` | zero `ImCapability`/`capabilityProfile`/`fitsCardBudget`/`card-budget` references; zero `BACKTICKED_URL`/`MALFORMED_TABLE`/`GFM_NORMALIZED`/`OVERSIZED_BLOCK_FOLDED` handling; zero `ComposerAdapter`/`composeDecisionSurface` — all five v0.9.0 surfaces are genuinely absent at base |
| Test inventory | `ls test/` | 66 test files; the three count pins (`test/blocks.test.mjs`, `test/cli-template.test.mjs`, drift-locked references via `test/skill-drift.test.mjs`) are the only files that will need expectation edits |

## 1. Grounding reads (executed before writing the capsule)

| What | Command surface | Finding |
|---|---|---|
| Safe blocks IR | `src/blocks.mjs` (full read) | fail-closed `validateBlocks` + allowlisted `renderBlocks`; `BLOCK_FIELDS` per type; `BLOCKS_SCHEMA` self-describing catalog |
| Table renderer | `src/table-card.mjs` (full read) | `validateTableSpec` + `resolveTableLayoutMode` + `renderTableElements`; cell validation by `data_type`; no link rendering anywhere |
| Card renderer | `src/hitl-card.mjs` (exports + `renderDecisionControls` + `measureVisualWidth`) | three-tier adaptive button layout; `measureVisualWidth` (ASCII 1 / non-ASCII 2) is the existing visual-width discipline the profile's `native_table_max_cell_visual_width` mirrors |
| Protocol | `src/hitl-protocol.mjs` (header + `normalizeAllowedApprovers`) | 17 `REQUEST_FIELDS` incl. v0.8.0 `allowed_approvers`; strict validation precedents for enum/bound/dedup semantics the new blocks reuse |
| Reply | `src/reply.mjs` (header/usage + `resolveCardHeader` + `parseMarkdownSegments` + `buildReplyPayloads`) | Strategy B never-block precedent (`IMPLICIT_TITLE_FALLBACK`); `warnings[]` on every envelope; the natural integration point for UX-005 |
| pr-review | `src/templates/pr-review.mjs` (full read) | `TOP_LEVEL_FIELDS`, `validateInternal`, `buildBlocks`, `PR_REVIEW_JSON_SCHEMA`, drift-locked `references/pr-review.json`; `chunkMarkdown` already carries the surrogate-pair back-off guard the budget guard reuses |
| MCP | `src/mcp-server.mjs` (`MCP_TOOLS` + `SEND_DECISION_CARD_SCHEMA`) | 10 tools; the v0.8.0 additive-property precedent for Slice 2's two new optional properties |
| CLI | `bin/agent-lark-send.mjs`, `bin/agent-lark-reply.mjs`, `DECISION_SEND_USAGE` | thin shims over `src/decision-send.mjs` `main` / `src/reply.mjs` `main`; usage text lives in src — CLI edits are src edits |
| Skill | `skills/agent-lark-ui/SKILL.md` + `test/skill-drift.test.mjs` | 47 lines (within the 35–50 bound); drift tokens + runtime-generated reference deep-equal locks |
| Archive | `specs/archive/reliability-audit-and-governance/00..05.md` | exact capsule structure, contract-spec verifier format, precision level matched |
| Verifier | `/tmp/loopx-flow-v124/lib/contract-spec.js` | `verify --contract <path> --json` returns `{ok, goal_id, story_ids, zero_story, allowed_write_scopes, allowed_write_scopes_declared, errors}`; `loopx-flow` binary at `/tmp/loopx-flow-v124/bin/loopx-flow` |

## 2. Phase 0 baseline (executed on the clean base commit)

Environment: macOS (darwin 24.3.0), Node.js `v26.3.0`, npm `11.16.0`,
worktree at `26f44286e3faa28df3d094fa956d073c705a30a1`.

| Check | Command | Observed | Verdict |
|---|---|---|---|
| Starting tree | `git status --porcelain` | clean; branch `feat/v090-compositional-ui-runtime-spec` at `26f44286` | PASS |
| Registry integrity | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` | PASS (matches the locked hash) |
| Baseline tests (UTC) | `TZ=UTC npm test` | see §8 | PASS (baseline floor for Slice 1/2) |

## 3. Contract verifier (executed on the capsule)

```
node /tmp/loopx-flow-v124/lib/contract-spec.js verify \
  --contract specs/features/compositional-ui-runtime/04-contract.md --json
```

Observed:

```json
{"ok":true,
 "goal_id":"PENDING-GATE1-REGISTRATION",
 "story_ids":[],
 "zero_story":true,
 "allowed_write_scopes":[ <29 unique real file paths: 14 Slice 1 +
 15 Slice 2, 0 shared, listed in §4> ],
 "allowed_write_scopes_declared":true,
 "errors":[]}
```

`ok: true`, `0 errors`, exactly **29** unique write-scope entries —
Slice 1 = 14, Slice 2 = 15, with 0 files shared between slices (14 + 15 =
29; the verifier enumerates the union), every entry a real repo-relative
file path (verified programmatically: zero entries outside `src/`,
`test/`, `README.md`, `docs/`, `skills/`).

## 4. Write-scope integrity (§5 of the contract, all real paths)

Slice 1 (14): `src/im-capability.mjs`, `src/card-budget.mjs`,
`src/markdown-normalize.mjs`, `src/blocks.mjs`, `src/table-card.mjs`,
`src/reply.mjs`, `test/im-capability.test.mjs`,
`test/card-budget.test.mjs`, `test/markdown-normalize.test.mjs`,
`test/blocks-new-types.test.mjs`, `test/table-card-links.test.mjs`,
`test/blocks.test.mjs`, `test/cli-template.test.mjs`,
`test/reply-card2.test.mjs`, `test/reply.test.mjs`.

Slice 2 (15): `src/ui-composer.mjs`, `src/templates/pr-review.mjs`,
`src/decision-send.mjs`, `src/mcp-server.mjs`,
`skills/agent-lark-ui/SKILL.md`,
`skills/agent-lark-ui/references/blocks-schema.json`,
`skills/agent-lark-ui/references/pr-review.json`, `README.md`,
`docs/protocol.md`, `test/ui-composer.test.mjs`,
`test/ui-composer-adapter.test.mjs`,
`test/templates-pr-review.test.mjs`, `test/cli-template.test.mjs`,
`test/mcp-server.test.mjs`, `test/skill-drift.test.mjs`.

No wildcards, no brace-expansion phantom paths. `test/blocks.test.mjs` and
`test/cli-template.test.mjs` change expectations intentionally (7 → 11
block types in Slice 1); `test/reply-card2.test.mjs`, `test/reply.test.mjs`,
`test/templates-pr-review.test.mjs`, `test/mcp-server.test.mjs`,
`test/table-card.test.mjs` (Slice 1 integration via appended cases), and
`test/skill-drift.test.mjs` (Slice 2, no edit — references regenerate)
only gain appended cases or need none.

## 5. Character hygiene (executed on the capsule)

```
node <scratch>/hygiene.mjs   # scans specs/features/compositional-ui-runtime/*.md
```

Observed: all six capsule files PASS — zero `U+FFFD` and zero raw
NUL/C0/C1 control bytes other than `\n`/`\t`.

## 6. Contract hash

```
shasum -a 256 specs/features/compositional-ui-runtime/04-contract.md
```

Observed (recorded after the final write):

```
05e5d64e32deb48fc3bdab46612aa49b01187ed34cc044e10d99106ef639817b
```

## 7. Phase 0 diff discipline (to be re-verified on the committed tree)

- `git diff --name-only origin/main...HEAD` → EXACTLY the six files
  `specs/features/compositional-ui-runtime/{00-context,01-decisions,02-design,03-tasks,04-contract,05-evidence}.md`.
- No `src/`, `bin/`, `test/`, `package.json`, `package-lock.json`,
  `README.md`, `CHANGELOG.md`, `skills/`, or specs-archive change.
- `MCP_SERVER_VERSION` stays `0.8.0`; `~/.loopx/registry.global.json`
  SHA-256 stays `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`.

## 8. Final committed-tree verification (executed after the final commit)

| Check | Command | Observed | Verdict |
|---|---|---|---|
| Diff scope | `git diff --name-only origin/main...HEAD` | exactly the six capsule files | PASS |
| Tests (UTC) | `TZ=UTC npm test` | `tests 993`, `pass 993`, `fail 0` | PASS |
| Tests (Shanghai) | `TZ=Asia/Shanghai npm test` | `tests 993`, `pass 993`, `fail 0` | PASS |
| Leak scan | `npm run check:leaks` | 0 findings | PASS |
| Packaging | `npm pack --dry-run --json` | 0 `specs/` entries | PASS |
| Doctor | `loopx-flow doctor` | exit 0 | PASS |
| Pre-review | `loopx-flow pre-review --l0-only --json` | exit 0, `ok:true`, `violations:[]` | PASS |
| Registry | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` | PASS |
| Contract hash | `shasum -a 256 specs/features/compositional-ui-runtime/04-contract.md` | see §6 | PASS |

The PR body records the exact `04-contract.md` raw SHA-256 from §6's
final run. Phase 0 claims no Gate 1/Gate 2 approval and no implementation.
