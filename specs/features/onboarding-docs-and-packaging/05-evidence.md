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
5. `04-contract.md` — REQ-ODP-001 … REQ-ODP-011, AC-01 … AC-22, allowed write scope (10 paths), verification plan.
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
| `.env.example` | 148 lines; keys incl. `AGENT_ENV_FILE`, `AGENT_HITL_STORE`, `ALLOWED_USER_IDS`, `AGENT_WEBHOOK_URL`, inbound inbox keys `:133-147`; stale reaction scope names `:130-131`; `im:resource` download note `:127` |
| `docs/protocol.md` | Existing permission prose `:1136-1138`; callback needs no public webhook URL |
| `skills/agent-lark-ui/SKILL.md` | Routing index; unchanged in Slice A |
| `src/config.mjs` | Env-file resolution `resolveEnvFilePath` `:114-141` (no cwd `.env`); `AGENT_HITL_STORE`/`FEISHU_HITL_STORE` `:441`; inbound inbox keys `:521`; no `FEISHU_CHAT_ID`, no `FEISHU_DOMAIN` |
| `src/sdk.mjs` | `domain: sdk.Domain.Feishu` `:54` |
| `src/bridge.mjs` | WSClient + EventDispatcher registering `im.message.receive_v1` and `card.action.trigger` `:1032-1044`; domains `:895`, `:1042`; `im.message.get` `:233`, `:628`; `im.message.list` `:819`; `im.message.patch` `:986`; `createInboundInbox` `:906-910` |
| `src/reply.mjs` | `im.message.reply` `:1429`; `im.message.create` `:1434`; usage flags incl. `--env-file`, `--dry-run`, `--ack-message-id` |
| `src/decision-send.mjs` | `DEFAULT_STORE_PATH` `:57-59`; `im.message.patch` `:712`, `:1005`; `im.message.create` `:1595` |
| `src/table-send.mjs`, `src/image-send.mjs` | `im.message.reply`/`create` at `:364`/`:369` and `:368`/`:373` |
| `src/mcp-server.mjs` | `MCP_SERVER_VERSION = '0.9.1'` `:114`; `runMcpStdio` `:2129-2242` (no argv parsing); store fallback `:1492`, `:1617`, `:1728`, `:1778`; 10 tools; `dry_run` in tool args `:154`, `:229`, `:279`; no `wait_for_decision` |
| `src/media.mjs` | `im.messageResource.get` `:381`; `im.image.create` `:646` |
| `src/reactions.mjs` | `api.create` `:42`; `api.delete` `:66`; `api.list` `:103` |
| `src/channels/feishu.mjs` | `im.message.create` `:177`; `im.message.patch` `:216` |
| `bin/agent-lark-bridge.mjs` | `loadConfig()` at `:16`; no argv/env-file flag; requires `AGENT_WEBHOOK_URL`; SIGINT/SIGTERM graceful close |
| `src/ui-composer.mjs`, `src/im-capability.mjs`, `src/card-budget.mjs`, `src/feed-dedup.mjs`, `src/inbound-inbox.mjs` | Confirmed present (Compositional UI Runtime + Durable Inbound Delivery grounding) |
| `src/templates/` | 8 templates: `pr-review`, `contract-change`, `tech-decision`, `execution-blocked`, `info-request`, `resource-coordination`, `risk-authorization`, `release-approval` (plus `example-safe.mjs`, not one of the 8) |
| `node_modules/@larksuiteoapi/node-sdk/types/index.d.ts` | `AppAddons.scopes` shape `{ tenant?: string[]; user?: string[] }` at `:321980-321991` |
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

### 3.4 Phase 0 verification of capsule structure

| Check | Result |
| --- | --- |
| Contract REQ count | 11 (`REQ-ODP-001` … `REQ-ODP-011`) |
| Acceptance criteria count | 22 (`AC-01` … `AC-22`) |
| §5 allowed write scope entries | 10 bullet entries |
| `scripts/check-leaks.mjs` on capsule drafts | 0 findings (5 untracked capsule files scanned before `05-evidence.md` existed) |
| Forbidden-marker scan of capsule bodies (runtime-assembled patterns) | 0 hits |
| Out-of-scope vocabulary scan (`pro`, `paid`, `pricing`, `saas`, `commercial`, `commercialization`, `license-tier`, `license tier`, case-insensitive) | 0 hits |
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
0b39c473e575f280bb9b9371d6543a32ce7aeda627158f738227bf33251d0f51
```

Command: `shasum -a 256 specs/features/onboarding-docs-and-packaging/04-contract.md`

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

## 8. Final committed-tree verification (Phase 0)

Run on the committed capsule tree (first commit on the branch, then this
section was filled and the commit amended; the amended tree differs from the
tested tree only in this evidence text — no code, test, script, config or
contract change). `04-contract.md` was not touched by the amend; its hash
stays `0b39c473e575f280bb9b9371d6543a32ce7aeda627158f738227bf33251d0f51`.

| # | Gate | Output |
| --- | --- | --- |
| V1 | `git diff --name-only origin/main...HEAD` | exactly 6 paths: `specs/features/onboarding-docs-and-packaging/{00-context.md,01-decisions.md,02-design.md,03-tasks.md,04-contract.md,05-evidence.md}` |
| V2 | `TZ=UTC npm test` | `tests 1294` / `pass 1294` / `fail 0` / `duration_ms 36551.592` |
| V3 | `TZ=Asia/Shanghai npm test` | `tests 1294` / `pass 1294` / `fail 0` / `duration_ms 36231.739` |
| V4 | `npm run check:leaks` | `check:leaks passed: 221 files scanned, 221 tracked, 0 findings` |
| V5 | `npm pack --dry-run --json` | `entries 94`, `specs 0`, `envExample false` (expected in Phase 0: adding `.env.example` to `files` is Slice A deliverable A4) |
| V6 | `shasum -a 256 specs/features/onboarding-docs-and-packaging/04-contract.md` | `0b39c473e575f280bb9b9371d6543a32ce7aeda627158f738227bf33251d0f51` |
| V7 | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (unchanged) |
| V8 | `loopx-flow pre-review --l0-only` | not run — `which loopx-flow` exited 1 (not on PATH) |
| V9 | GitHub PR | #29 `https://github.com/JustinIanAI/agent-lark-ui/pull/29`, base `main`, head `feat/v1-wave1-onboarding-docs-spec`, Ready (non-draft), not merged |
| V10 | Push | branch pushed to `origin`; final `headRefOid` reported via `worker_done` (not embedded here, since embedding a commit's own hash is self-referential) |

Regenerated-head notes:
- The PR was opened Ready against `main` and was not merged.
- Gate 1 and Gate 2 remain **PENDING**; no LoopX goal was registered; the
  LoopX registry file was not modified (hash above).
- No file outside the worktree was written.
