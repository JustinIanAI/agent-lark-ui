# 05 — Evidence

Feature: `onboarding-docs-and-packaging` (Wave 1, Slice A)
Phase: Phase 0 — Spec Anchor
Branch: `feat/v1-wave1-onboarding-docs-spec`
Base commit: `2a650d8a31e3fd0b1196a94ea6a204aace14e75d` (`origin/main`, tag `v0.9.1`)
Date: 2026-12-20
Status: DRAFT — Gate 1 approval pending; no Phase 1 execution yet.

> Evidence discipline: every claim below was produced by a command run in the
> worktree or by reading a file in the tree / official documentation on
> 2026-12-20. Nothing is projected. §8 records the final committed-tree
> verification; `04-contract.md` is never modified after its hash is
> recorded in §6.

## 1. Phase 0 deliverables

Six files under `specs/features/onboarding-docs-and-packaging/`:

1. `00-context.md` — problem framing, A1–A8 summary, locked constraints, out of scope.
2. `01-decisions.md` — ADR-ODP-001 … ADR-ODP-012.
3. `02-design.md` — doc structures, required tokens, permission JSONs, scope table, guard design, test matrix.
4. `03-tasks.md` — S1-T1 … S1-T12 TDD tasks with traceability matrix.
5. `04-contract.md` — REQ-ODP-001 … REQ-ODP-011, AC-01 … AC-23, allowed write scope (10 paths), verification plan.
6. `05-evidence.md` — this file.

No implementation, test, script, documentation, packaging or version change
is part of Phase 0.

## 2. Base verification

| Check | Command | Result |
| --- | --- | --- |
| Branch created from `origin/main` | `git checkout -b feat/v1-wave1-onboarding-docs-spec origin/main` | new branch at `2a650d8a31e3fd0b1196a94ea6a204aace14e75d` |
| HEAD equals `origin/main` at start | `git rev-parse HEAD origin/main` | both `2a650d8a31e3fd0b1196a94ea6a204aace14e75d` |
| Base commit subject | `git log -1 --format='%H %s' origin/main` | `2a650d8a... chore(release): prepare agent-lark-ui v0.9.1 (#28)` |
| Working tree before writing capsule | `git status --porcelain` | clean (only untracked capsule directory after writing) |
| Package version | `package.json#version` | `0.9.1` |
| Node / npm | `node --version`, `npm --version` | `v26.3.0`, `11.16.0` |
| LoopX registry hash (baseline) | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` |
| `loopx-flow` availability | `which loopx-flow` | not found (exit 1); `pre-review --l0-only` not run and not claimed |

The registry file was not written in Phase 0; the hash equals the required
baseline above (re-checked after the final commit, §8).

## 3. Grounding reads and verified facts

### 3.1 Read-only inputs consulted (not modified)

| Source | Use |
| --- | --- |
| Roadmap document (`docs/middleware-architecture-and-v1-roadmap.md` in the main development checkout, read-only) | Five-layer terminology payload (EN/CN) and the reference README framing; Slice A scope/order |
| Onboarding / installability audit (2026-12-20, read-only) | Gap list B1–B12, A1–A8 deliverables, client command shapes |
| `specs/archive/reliable-inbound-delivery/*.md` | Capsule structure, contract style, evidence style, allowed-write-scope format |
| `scripts/check-leaks.mjs` (read in full) | Forbidden marker patterns (7), fragment-assembly technique, scan behavior |
| `package.json` | Version `0.9.1`, `files` (8 entries, missing `.env.example`), `scripts`, `bin` (6), `exports`, `engines`, single dependency `@larksuiteoapi/node-sdk ^1.46.0` |
| `README.md` | Current Quick Start (`:55` registry install, `:56` bare `cp .env.example .env`, `:64-89` `node bin/` commands), generic permission checklist `:102-104` |
| `.env.example` | 147 lines; keys incl. `AGENT_ENV_FILE`, `AGENT_HITL_STORE`, `ALLOWED_USER_IDS`, `AGENT_WEBHOOK_URL`, inbound inbox keys `:133-147`; stale reaction scope names `:130-131`; `im:resource` download note `:127`; no `AGENT_LARK_DEFAULT_TITLE` |
| `docs/protocol.md` | Existing permission prose `:1136-1138`; callback needs no public webhook URL |
| `skills/agent-lark-ui/SKILL.md` | Routing index; unchanged in Slice A |
| `src/config.mjs` | Env-file resolution `resolveEnvFilePath` `:114-141` (no cwd `.env`); `AGENT_HITL_STORE`/`FEISHU_HITL_STORE` `:441`; inbound inbox keys `:521`; no `FEISHU_CHAT_ID`, no `FEISHU_DOMAIN` |
| `src/sdk.mjs` | `domain: sdk.Domain.Feishu` `:54` |
| `src/bridge.mjs` | WSClient + EventDispatcher registering `im.message.receive_v1` and `card.action.trigger` `:1032-1044`; domains `:895`, `:1042`; `im.message.get` `:233`, `:628`; `im.message.list` `:819`; `im.message.patch` `:986`; `createInboundInbox` `:906-910` |
| `src/reply.mjs` | `im.message.reply` `:1429`; `im.message.create` `:1434`; usage flags incl. `--env-file`, `--dry-run`, `--ack-message-id` |
| `src/decision-send.mjs` | `DEFAULT_STORE_PATH` `:57-59`; `readRequestFile` supports `--request -` from stdin at `:657-668`, otherwise `fs.readFileSync(path.resolve(file))` at `:667`; `im.message.patch` `:712`, `:1005`; `im.message.create` `:1595` |
| `src/table-send.mjs`, `src/image-send.mjs` | `im.message.reply`/`create` at `:364`/`:369` and `:368`/`:373`; `readTableFile` `--table -` at `:197-208`, `fs.readFileSync(path.resolve(file))` at `:207`; `uploadImage` calls at `src/table-send.mjs:321` (wide fallback with `--image`) and `src/image-send.mjs:331` |
| `test/reply-card-consistency.test.mjs` | `:1045-1051` reads README, slices from `readme.indexOf('## Configuration')`, requires the exact `AGENT_LARK_DEFAULT_TITLE` table row and `通知` |
| `test/security-external-template.test.mjs` | `:543-576` requires README `NUL/C0/DEL`, forbids `NUL/C0/C1`, and requires the 20 external-template tokens |
| `src/mcp-server.mjs` | `MCP_SERVER_VERSION = '0.9.1'` `:114`; `runMcpStdio` `:2129-2242` (no argv parsing); store fallback `:1492`, `:1617`, `:1728`, `:1778`; 10 tools; `dry_run` in tool args `:154`, `:229`, `:279`; no `wait_for_decision` |
| `src/media.mjs` | `im.messageResource.get` `:381`; `im.image.create` `:646` |
| `src/reactions.mjs` | `api.create` `:42`; `api.delete` `:66`; `api.list` `:103` |
| `src/channels/feishu.mjs` | `im.message.create` `:177`; `im.message.patch` `:216` |
| `bin/agent-lark-bridge.mjs` | `loadConfig()` at `:16`; no argv/env-file flag; requires `AGENT_WEBHOOK_URL`; SIGINT/SIGTERM graceful close |
| `src/ui-composer.mjs`, `src/im-capability.mjs`, `src/card-budget.mjs`, `src/feed-dedup.mjs`, `src/inbound-inbox.mjs` | Confirmed present (Compositional UI Runtime + Durable Inbound Delivery grounding) |
| `src/templates/` | 8 templates: `pr-review`, `contract-change`, `tech-decision`, `execution-blocked`, `info-request`, `resource-coordination`, `risk-authorization`, `release-approval` (plus `example-safe.mjs`, not one of the 8) |
| `node_modules/@larksuiteoapi/node-sdk/types/index.d.ts` | `interface AppAddons` at `:321972-322004`; `scopes?: { tenant?: string[]; user?: string[] }` at `:321985-321990` |
| `npm view agent-lark-ui version` | E404 Not Found (package not on the npm registry) |
| `git ls-remote --tags origin`, `gh release list` | Tag `v0.9.1` → commit `2a650d8a...`; release `agent-lark-ui v0.9.1` is Latest |

### 3.2 Official Feishu documentation verified 2026-12-20

Retrieved via the `.md` alternate document endpoints under
`https://open.feishu.cn/document/server-docs/im-v1/` (the rendered pages are
client-rendered; the `.md` endpoints carry the permission requirements):

| Doc path | Requirement found |
| --- | --- |
| `message/create` | any one of `im:message`, `im:message:send_as_bot`, `im:message:send` |
| `message/reply` | any one of `im:message`, `im:message:send_as_bot`, `im:message:send` |
| `message-card/patch` | any one of `im:message`, `im:message:send_as_bot`, `im:message:update` |
| `message/get` | any one of `im:message`, `im:message:readonly`, `im:message.history:readonly`; group reads additionally require `im:message.group_msg` |
| `message/list` | any one of `im:message`, `im:message:readonly`, `im:message.history:readonly`; group reads additionally require `im:message.group_msg` |
| `message/events/receive` (`im.message.receive_v1`) | P2P: `im:message.p2p_msg` or `im:message.p2p_msg:readonly`; group @-bot: `im:message.group_at_msg` or `im:message.group_at_msg:readonly`; all group messages: `im:message.group_msg` |
| `message-reaction/create`, `message-reaction/delete` | any one of `im:message`, `im:message.reactions:write_only` |
| `message-reaction/list` | any one of `im:message.reactions:read`, `im:message:readonly` |
| `image/create` | any one of `im:resource`, `im:resource:upload` |
| `message-resource/get` (legacy document URL) | any one of `im:message`, `im:message:readonly`, `im:message.history:readonly` |

### 3.3 Discrepancies recorded (not fixed in Slice A)

1. `.env.example:130-131` names `im:message.reaction:write` and
   `im:message.reaction:read`; the official catalog names
   `im:message.reactions:write_only` and `im:message.reactions:read`. The new
   templates and scope table use only canonical names. `.env.example` is not
   in the Slice A write scope and is left unchanged.
2. `.env.example:127` and legacy `docs/protocol.md:1136-1138` describe
   `im:resource` as the download scope; the official `message-resource/get`
   row lists the message read scopes. The full-bridge template includes both
   `im:resource` (upload, `src/media.mjs:646`) and `im:message:readonly`
   (download, `src/media.mjs:381`), and the QUICKSTART footnote records both
   facts.
3. `card.action.trigger` callback registration is a console Events &
   Callbacks setting (`src/bridge.mjs:1036`); the verified permission rows do
   not list a separate callback scope, so none is added.
4. No `FEISHU_CHAT_ID`, no `FEISHU_DOMAIN` in `src/config.mjs`; no
   `wait_for_decision` tool in `src/mcp-server.mjs`; `runMcpStdio` does not
   parse argv; env resolution never reads a cwd `.env`.
5. `feishu-minimal-send.json` covers message-send APIs only; image upload
   (`agent-lark-image` at `src/image-send.mjs:331`, `agent-lark-table --image`
   wide fallback at `src/table-send.mjs:321` → `im.image.create` at
   `src/media.mjs:646`) requires `im:resource` or `im:resource:upload`, so
   QUICKSTART's template selection note directs image senders to
   `feishu-full-bridge.json` or appending `im:resource`. Scope arrays are
   unchanged.
6. `--request` and `--table` resolve file paths from the current working
   directory (`src/decision-send.mjs:667`, `src/table-send.mjs:207`);
   clone-relative `examples/...` exits 2 outside a clone (verified from a
   non-repo cwd). Both CLIs accept `-` for stdin (`readRequestFile` `:657-668`,
   `readTableFile` `:197-208`), and the inline dry-run commands were verified
   from a non-repo cwd (`exit=0`, `ok:true`).

### 3.4 Phase 0 verification of capsule structure

| Check | Result |
| --- | --- |
| Contract REQ count | 11 (`REQ-ODP-001` … `REQ-ODP-011`) |
| Acceptance criteria count | 23 (`AC-01` … `AC-23`) |
| §5 allowed write scope entries | 10 bullet entries |
| `scripts/check-leaks.mjs` on capsule drafts | 0 findings (all 6 capsule files scanned on the committed tree) |
| Forbidden-marker scan of capsule bodies (runtime-assembled patterns) | 0 hits |
| Out-of-scope business-model / product-tier vocabulary scan (8 case-insensitive patterns, meta-lists included) | 0 hits |
| Byte hygiene | UTF-8, LF only, trailing newline, 0 stray control bytes, 0 U+FFFD |

## 4. Baseline test runs (clean base tree)

Run on `2a650d8a...` before any Slice A changes (the only untracked files on
the branch are the capsule Markdown files, which the test runner does not
load):

| TZ | Tests | Pass | Fail | Duration (ms) |
| --- | --- | --- | --- | --- |
| `UTC` | 1294 | 1294 | 0 | ~36000 |
| `Asia/Shanghai` | 1294 | 1294 | 0 | 37253.5 |

Baseline expectation carried into the contract: Phase 0 must keep
1294 / 1294 pass / 0 fail in both time zones. Slice A adds one new test file
(`test/user-docs-onboarding-guard.test.mjs`); its actual count is recorded
in §8 after execution (must be > 1294, 0 fail).

## 5. Gate 1 / Gate 2 status

- Gate 1 (spec approval): **PENDING** — this capsule is DRAFT for human /
  coordinator review. No self-approval.
- Gate 2 (implementation approval): **PENDING** — Slice A has not started.
- LoopX goal registration: not performed (`PENDING-GATE1-REGISTRATION` in
  the contract header).
- Registry file: unchanged (§2, §8).

## 6. Contract hash

`specs/features/onboarding-docs-and-packaging/04-contract.md`:

```text
3629621f277ebaaf5da1419cc36b4793cd71cf866939f738ade3bbdc390f4844
```

Command: `shasum -a 256 specs/features/onboarding-docs-and-packaging/04-contract.md`

Round 1 revision (2026-12-20): the hash was updated from
`0b39c473e575f280bb9b9371d6543a32ce7aeda627158f738227bf33251d0f51` after the
Codex Round 1 review of PR #29 (2 P1 + 7 P2), which explicitly required
contract changes (README preservation invariants, self-contained QUICKSTART
commands, guard/AC gap closure, and neutral vocabulary wording). This
revision is coordinator-authorized; the hash above is the new Gate 1
reference.

Freeze rule: this hash is the Gate 1 reference. Slice A must leave
`04-contract.md` byte-identical; any change requires a new hash here and
coordinator approval.

## 7. Diff discipline (Phase 0)

Expected committed diff vs `origin/main` (`2a650d8a...`): exactly six added
files under `specs/features/onboarding-docs-and-packaging/`:

- `specs/features/onboarding-docs-and-packaging/00-context.md`
- `specs/features/onboarding-docs-and-packaging/01-decisions.md`
- `specs/features/onboarding-docs-and-packaging/02-design.md`
- `specs/features/onboarding-docs-and-packaging/03-tasks.md`
- `specs/features/onboarding-docs-and-packaging/04-contract.md`
- `specs/features/onboarding-docs-and-packaging/05-evidence.md`

No other path is modified, deleted or renamed. `package.json#version`
remains `0.9.1`. Verified after commit in §8.

## 8. Final committed-tree verification (Phase 0, Round 2 revised capsule)

Run on the revised (Round 2) capsule tree at the commit that closed the
Round 2 text nits; after this section was refreshed with those outputs, the
commit was amended to carry them, so the pushed tree differs from the tested
tree only in this evidence text — no code, test, script, config or contract
change. `04-contract.md` is byte-identical to the Round 1 revision; its hash
remains `3629621f277ebaaf5da1419cc36b4793cd71cf866939f738ade3bbdc390f4844`.

| # | Gate | Output |
| --- | --- | --- |
| V1 | `git diff --name-only origin/main...HEAD` | exactly 6 paths: `specs/features/onboarding-docs-and-packaging/{00-context.md,01-decisions.md,02-design.md,03-tasks.md,04-contract.md,05-evidence.md}` |
| V2 | `TZ=UTC npm test` | `tests 1294` / `pass 1294` / `fail 0` / `duration_ms 36325.891` |
| V3 | `TZ=Asia/Shanghai npm test` | `tests 1294` / `pass 1294` / `fail 0` / `duration_ms 36350.396` |
| V4 | `npm run check:leaks` | `check:leaks passed: 221 files scanned, 221 tracked, 0 findings` |
| V5 | `npm pack --dry-run --json` | `entries 94`, `specs 0`, `envExample false` (expected in Phase 0: adding `.env.example` to `files` is Slice A deliverable A4) |
| V6 | `shasum -a 256 specs/features/onboarding-docs-and-packaging/04-contract.md` | `3629621f277ebaaf5da1419cc36b4793cd71cf866939f738ade3bbdc390f4844` |
| V7 | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (unchanged) |
| V8 | `loopx-flow pre-review --l0-only` | not run — `which loopx-flow` exited 1 (not on PATH) |
| V9 | GitHub PR | #29 `https://github.com/JustinIanAI/agent-lark-ui/pull/29`, base `main`, head `feat/v1-wave1-onboarding-docs-spec`, Ready (non-draft), body synced with revised (Round 2) values — 23 AC, contract hash `3629621f...`, Round 1 closure table and P2-5 attribution fix — Ready (non-draft), not merged |
| V10 | Push | branch pushed to `origin`; final `headRefOid` reported via `worker_done` (not embedded here, since embedding a commit's own hash is self-referential) |
| V11 | Capsule vocabulary scan (8 case-insensitive patterns, 6 files + PR body) | 0 hits in the 6 capsule files; PR body scan 0 hits |

Regenerated-head notes:
- The PR is Ready against `main` and is not merged.
- Gate 1 and Gate 2 remain **PENDING**; no LoopX goal was registered; the
  LoopX registry file was not modified (hash above).
- No file outside the worktree was written; `git status --porcelain` clean
  after the amend.

## 9. Round 1 review closure (PR #29, Codex comment 7884153248)

Reviewed head before this revision: `fb167d29a1b47d718b6f8ccd9a07ea436ab9f901`;
old contract hash `0b39c473...`; findings 2 P1 + 7 P2. All nine are closed
inside the six capsule files; no code/test/docs/package files changed.

| Finding | Closure |
| --- | --- |
| P1-1 README preservation invariants | Added to `00-context.md` A1; `01-decisions.md` ADR-ODP-002 (invariants + test citations) and ADR-ODP-012 R2 (`R2_CONFIG_TABLE`, `R2_FORBIDDEN_TOKEN`, 20 tokens); `02-design.md` §2.1 items 10–11, new §2.2.1, §8.2, §8.4, §8.5 item 9; `03-tasks.md` S1-T3, S1-T8 (V12 test run), S1-T12; `04-contract.md` REQ-ODP-001 #8, REQ-ODP-008 #1, AC-12, new AC-23, V12 |
| P1-2 QUICKSTART clone-relative `examples/...` | `02-design.md` §3.2 now specifies self-contained stdin heredocs (`--request -`, `--table -`) and optional global-install `$(npm root -g)/agent-lark-ui/examples/...` paths, with verified outputs and the `src/decision-send.mjs:667` / `src/table-send.mjs:207` evidence; guard `R3_SAMPLE_PATH` added in `01-decisions.md` ADR-012, `02-design.md` §8.2/§8.4/§8.5, `03-tasks.md` S1-T4/S1-T9, `04-contract.md` REQ-ODP-002/REQ-ODP-008/AC-03/AC-13 |
| P2-1 banned vocabulary in evidence | `05-evidence.md` §3.4 row replaced with a neutral scan description (8 case-insensitive patterns, 0 hits); `04-contract.md` REQ-ODP-011/AC-22/V11 require neutral meta-wording; no literal terms remain in the six files |
| P2-2 minimal-send vs image upload | `01-decisions.md` ADR-ODP-005 narrowed to message-send APIs only and names `im:resource` for `agent-lark-image` (`src/image-send.mjs:331`) and `agent-lark-table --image` (`src/table-send.mjs:321`) → `im.image.create` (`src/media.mjs:646`); template selection note required in `02-design.md` §3.2, §4.2, `03-tasks.md` S1-T9, `04-contract.md` REQ-ODP-002/REQ-ODP-003/AC-05; scope arrays unchanged |
| P2-3 stale `node bin/` carve-out | Removed from `02-design.md` §2.1 item 13 and §9; contributor commands are npm scripts only; zero `node bin/` in all four user docs (README included) |
| P2-4 R4 overlap / exact-one-rule contradiction | `R4_FORBIDDEN` = six non-path markers; `R4_HOME_PATH` = the seventh `check-leaks` pattern only, disjoint, no double report (`01-decisions.md` ADR-012, `02-design.md` §8.2/§8.3/§8.5, `04-contract.md` AC-14); test assertion wording now "expected rule code present; exact sorted rule-code set where isolated", and invalid `package.json` yields exactly `[R5_PACKAGING]` with dependent checks skipped (`01-decisions.md` ADR-012, `02-design.md` §8.2/§8.5 items 11–12, `03-tasks.md` S1-T4/S1-T5, `04-contract.md` REQ-ODP-008/AC-15) |
| P2-5 guard/AC gaps | README `--env-file` added to `R3_ENV_FLAG` and README token matrix (`01-decisions.md` ADR-012, `02-design.md` §8.2/§8.4/§8.5 item 10, `03-tasks.md` S1-T4, `04-contract.md` AC-02/AC-13); AGENT-ONBOARDING tag tarball URL added to ADR-ODP-009 token list; heading order enforced by `R2_HEADING_ORDER` (`01-decisions.md` ADR-012, `02-design.md` §8.2/§8.4/§8.5 item 7, `03-tasks.md` S1-T3, `04-contract.md` AC-03/AC-08/AC-12) |
| P2-6 stale test count | `03-tasks.md` S1-T12 gate 2 now reads `1294 + N` tests/pass, 0 fail, where N is the actual new guard test count (N >= 16) |
| P2-7 evidence precision | `05-evidence.md` §3.1: `.env.example` now `147 lines`; SDK `interface AppAddons` at `:321972-322004` with `scopes?:` at `:321985-321990`; `01-decisions.md` ADR-ODP-005 updated to `:321984-321990` (scopes block including JSDoc) and the interface range |

## 10. Round 2 review closure (PR #29, Codex comment 7884514457)

Reviewed head before this revision: `0fc64ae78e492a46f89cca0f566081417f7d5ef6`;
contract hash unchanged at `3629621f277ebaaf5da1419cc36b4793cd71cf866939f738ade3bbdc390f4844`;
findings 4 P2, all text-only inside `00-context.md` and `05-evidence.md` plus
the PR #29 body. No contract, design, task, code, test, docs or packaging file
changed.

| Finding | Closure |
| --- | --- |
| P2-1 stale revision metadata | `00-context.md:9` now records Round 2 revision with Round 1 findings (2 P1 + 7 P2) and Round 2 text nits (4 P2) closed and the contract hash unchanged |
| P2-2 stale AC range | `05-evidence.md` §1 capsule list now reads `AC-01 … AC-23`, matching `04-contract.md` (23 ACs) and §3.4 |
| P2-3 stale Round 1 labels in §8 | §8 title, preamble and V9 now label the Round 2 revised capsule tree, the unchanged `3629621f...` contract hash, and the PR body synced with revised (Round 2) values |
| P2-4 PR body P2-5 attribution | PR #29 body P2-5 row now attributes the current tag tarball URL to the `ADR-ODP-009` token list and the `02-design.md` §8.4 matrix (`R2_TOKEN_MISSING`); heading order for AC-03 remains `R2_HEADING_ORDER` |

## 11. Slice A final committed-tree verification

Phase: Phase 1 (Slice A) — implementation executed on branch
`feat/v1-wave1-onboarding-docs-slice-a` from `origin/main` at
`0de12a07ce493af5d8009cff1f04123fe3297cdb` (post-PR #29 merge).
`04-contract.md` was not modified; its hash remains
`3629621f277ebaaf5da1419cc36b4793cd71cf866939f738ade3bbdc390f4844`.

Slice commits (before this evidence update):
`0c97ef9` guard + tests, `a4dd9e7` package.json packaging/script,
`bffc89e` permission templates, `dfeef38` README rewrite, `13f458b`
QUICKSTART/INTEGRATIONS/AGENT-ONBOARDING.

| # | Gate | Output |
| --- | --- | --- |
| V1 | `git diff --name-only origin/main...HEAD` | 10 allowed paths: `README.md`, `docs/AGENT-ONBOARDING.md`, `docs/INTEGRATIONS.md`, `docs/QUICKSTART.md`, `docs/permissions/feishu-full-bridge.json`, `docs/permissions/feishu-minimal-send.json`, `package.json`, `scripts/user-docs-onboarding-guard.mjs`, `specs/features/onboarding-docs-and-packaging/05-evidence.md`, `test/user-docs-onboarding-guard.test.mjs` |
| V2 | `TZ=UTC npm test` | `tests 1336` / `pass 1336` / `fail 0` / `duration_ms 36854.430333` (baseline 1294 + 42 new guard tests) |
| V3 | `TZ=Asia/Shanghai npm test` | `tests 1336` / `pass 1336` / `fail 0` / `duration_ms 37469.40475` |
| V4 | `npm run check:leaks` | `check:leaks passed: 228 files scanned, 228 tracked, 0 findings` |
| V5 | `npm pack --dry-run --json` | `version 0.9.1`, `entries 100`, `.env.example` present (`true`), `specs/` entries `0`, `docs/` entries `14` |
| V6 | `shasum -a 256 specs/features/onboarding-docs-and-packaging/04-contract.md` | `3629621f277ebaaf5da1419cc36b4793cd71cf866939f738ade3bbdc390f4844` (unchanged) |
| V7 | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (unchanged) |
| V8 | `npm run check:docs-onboarding` | exit 0, `docs-onboarding-guard: OK` (JSON: `ok: true`, 0 findings, `rules: 22`, `filesChecked: 7`) |
| V9 | Frozen package keys vs `origin/main` | `version` (`0.9.1`), `dependencies`, `bin`, `exports` and all pre-existing `scripts` identical; `files` differs only by the appended `.env.example`; `scripts` differs only by the added `check:docs-onboarding` |
| V10 | `which loopx-flow` | not found (exit 1); `loopx-flow pre-review --l0-only` not run and not claimed |
| V11 | Vocabulary scan (8 case-insensitive business-model/product-tier patterns over all changed and new files) | 0 hits |
| V12 | `node --test test/reply-card-consistency.test.mjs test/security-external-template.test.mjs` | `tests 84` / `pass 84` / `fail 0` (unmodified out-of-scope tests confirm AC-23 README preservation invariants) |

Additional Slice A checks:
- Guard unit suite: 42 tests, 42 pass, 0 fail (includes valid fixture root,
  every R1-R7 failure mode, placeholder pass-through, CLI contract,
  static source hygiene, and real-repo pass).
- The three QUICKSTART dry-run forms (send `--request -`, table `--table -`,
  reply `--chat-id ... --text "hello"`) were run from a clean non-repo
  working directory and each exited 0 with `ok: true`, writing no files to
  the working directory.
- No file outside the worktree was written; no merge; no version bump.

## 12. Codex Round 1 review closure (PR #30, comment 7885498896)

Round 1 reviewed head `efb4c0b07ec9804abc2aa0b161edbe4e23466673`
(`REQUEST_CHANGES`, P0: 0, P1: 1, P2: 5). All findings were closed via RED
tests first in `test/user-docs-onboarding-guard.test.mjs` (5 new tests, suite
47/47) followed by the minimal fixes inside the 10 Path Scope:

- **P1-1** (`docs/AGENT-ONBOARDING.md`): both `## For Human` and `## For Agent`
  now give a complete self-contained request heredoc for
  `agent-lark-send --request - --dry-run --json`, the confirmed live
  command reuses the same `--request -` heredoc without `--dry-run` and
  adds `--chat-id`, and the pre-send preview names the `request id`
  (`req_onboarding_demo_001`) instead of a not-yet-existing message id.
  Replay from an isolated temporary directory outside the repository using
  the documented heredoc exited 0 with
  `{"ok":true,"dry_run":true,"request_id":"req_onboarding_demo_001","card_schema":"2.0","has_card":true}`.
- **P2-1** (`scripts/user-docs-onboarding-guard.mjs` `readRootFile`): `root` is
  canonicalized with `realpathSync`, each target is canonicalized and must
  stay inside the canonical root and be a regular file (`statSync().isFile()`)
  before any read. Out-of-root symlinked permission JSON (malformed and valid
  targets) and an out-of-root symlinked `package.json` now yield
  `R1_FILE_MISSING` / `R5_PACKAGING` without reading external content.
- **P2-2** (`R2_CONFIG_TABLE`): the Configuration section is parsed into
  unfenced lines (backtick/tilde code fences skipped), and only a complete
  pipe-delimited row whose first cell is exactly `` `AGENT_LARK_DEFAULT_TITLE` ``
  and whose second cell contains `通知` is accepted. Both the non-row sentence
  probe (`not a table row | ...`) and the fenced code-block row probe now yield
  `R2_CONFIG_TABLE`.
- **P2-3** (`scanHygiene`): home paths and non-path forbidden markers are
  collected as match spans; `R4_HOME_PATH` reports the home path token, and
  `R4_FORBIDDEN` is suppressed only for forbidden matches overlapping that
  same home path token. Independent markers elsewhere on the same line report
  both rules, and secret scanning is no longer skipped on a home-path line.
- **P2-4** (`R3_SAMPLE_PATH`): the pattern accepts an optional `./` after
  `--request`/`--table` in whitespace, `=`, and quoted forms, so
  `./examples/...` paths yield `R3_SAMPLE_PATH`.

Slice A gate re-verification after Round 1 fixes is recorded below (final
committed tree).

### 12.1 Round 1 gate re-verification

| # | Gate | Output |
| --- | --- | --- |
| R1-1 | `git diff --name-only origin/main...HEAD` | same 10 allowed paths (no new paths) |
| R1-2 | `shasum -a 256 specs/features/onboarding-docs-and-packaging/04-contract.md` | `3629621f277ebaaf5da1419cc36b4793cd71cf866939f738ade3bbdc390f4844` (unchanged) |
| R1-3 | `npm run check:docs-onboarding` | exit 0, `docs-onboarding-guard: OK` |
| R1-4 | `TZ=UTC npm test` | `tests 1341` / `pass 1341` / `fail 0` / `duration_ms 37896.268459` (baseline 1294 + 47 guard tests) |
| R1-5 | `TZ=Asia/Shanghai npm test` | `tests 1341` / `pass 1341` / `fail 0` / `duration_ms 37448.698375` |
| R1-6 | `npm run check:leaks` | `check:leaks passed: 228 files scanned, 228 tracked, 0 findings` |
| R1-7 | `npm pack --dry-run --json` | `version 0.9.1`, `entries 100`, `.env.example` present (`true`), `specs/` entries `0`, `docs/` entries `14` |
| R1-8 | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (unchanged) |
| R1-9 | `node --test test/reply-card-consistency.test.mjs test/security-external-template.test.mjs` | `tests 84` / `pass 84` / `fail 0` |
| R1-10 | P1 isolated replay from `/tmp` via PATH `agent-lark-send` | exit 0, `{"ok":true,"dry_run":true,"request_id":"req_onboarding_demo_001","card_schema":"2.0","has_card":true}` |

TDD record: the 5 new Round 1 tests (symlink containment, config row
sentence+fence, same-line R4 independence, `./examples` forms, onboarding
dry-run replay) were RED before the fixes (47 tests, 42 pass, 5 fail) and
GREEN after (47 tests, 47 pass, 0 fail).
