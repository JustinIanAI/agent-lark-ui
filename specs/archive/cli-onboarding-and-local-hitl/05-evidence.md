# 05 — Evidence

| Field | Value |
| --- | --- |
| Feature | `cli-onboarding-and-local-hitl` (Wave 2, Slice B1 + Slice B2) |
| Phase | Phase 0 — Spec Capsule only |
| Branch | `feat/v1-wave2-cli-onboarding-local-hitl-spec` |
| Base Commit | `e448d16ac10173f405f8d363e15381a0baa1e629` (`origin/main`, post-PR #30, `v0.9.1`) |
| Contract SHA-256 | `3812e1af41e8d9eba6a1afcdbf679c9d54644323f782f6f85a20e545a4a8f44e` (Owner Gate 1 amendment `gate1_amend_pr33_b2_scope_v1` / `approve_contract_amend_a` / `2026-12-20T23:26:38Z`; prior `382709986e17f2dfafc76e0e4448e529c01f66ee91e612ccc557c4c97f1d4838`) |
| PR | Ready (non-draft) against `main` — URL in §8; **not merged** |
| Date | 2026-12-20 |

> All outputs below are from commands actually executed in the
> `agent-lark-ui` git worktree. Nothing outside the six capsule files was
> created or modified by Phase 0.

## 1. Phase 0 deliverables

Exactly six new files under `specs/features/cli-onboarding-and-local-hitl/`:

1. `00-context.md` — Wave 2 problem statement, source-grounded reasons,
   Slice B1/B2 deliverables, locked constraints, out-of-scope, slice
   dependency table, Phase 0 boundary.
2. `01-decisions.md` — ADR-CLH-001 through ADR-CLH-014 covering every
   requirement decision and rejected alternatives.
3. `02-design.md` — normative design: artifact/dependency maps, CLI grammar,
   meta helpers, config/env/store/chat-id unification, doctor, init, setup,
   `wait_for_decision` algorithm, `--local-hitl`, `FEISHU_DOMAIN`, docs
   matrix, compatibility matrix, TDD test plan, verification alignment.
4. `03-tasks.md` — TDD task breakdown: Slice B1 `S1-T1`..`S1-T10`, Slice B2
   `S2-T1`..`S2-T9`, each with Covers/Files/Test-first/Implement/Verify,
   plus REQ-CLH-001..019 traceability matrix.
5. `04-contract.md` — normative contract: 19 requirements
   (`REQ-CLH-001`..`REQ-CLH-019`), 32 acceptance criteria (`AC-01`..`AC-32`),
   closed allowed write scopes (Phase 0 = 6 files; Slice B1 = 32 paths;
   Slice B2 = 23 paths), guard/compatibility section, verification plan
   V1–V16, task order, risks, non-negotiables.
6. `05-evidence.md` — this file: grounding, base verification, compatibility
   findings, contract hash, actual gate outputs, PR record.

Counts: **19 REQs**, **32 ACs**, **10 Slice B1 tasks**, **9 Slice B2 tasks**;
closed scope counts **Phase 0 = 6 paths**, **Slice B1 = 32 paths** (12 new,
19 existing edits, 1 evidence-only), **Slice B2 = 23 paths** (5 new, 17
existing edits, 1 evidence-only).

## 2. Base verification

Checked before authoring, in the isolated worktree:

| Check | Command | Observed |
| --- | --- | --- |
| Base commit = `origin/main` | `git rev-parse HEAD`; `git rev-parse origin/main` | both `e448d16ac10173f405f8d363e15381a0baa1e629` |
| Branch creation | `git branch --show-current` | `feat/v1-wave2-cli-onboarding-local-hitl-spec` |
| Remote | `git remote -v` | `origin https://github.com/JustinIanAI/agent-lark-ui.git` (fetch/push) |
| Node | `node -v` | `v26.3.0` |
| npm | `npm -v` | `11.16.0` |
| Package version | `package.json` | `0.9.1` (`MCP_SERVER_VERSION` also `'0.9.1'`) |
| Runtime dependencies | `package.json` | exactly `{ "@larksuiteoapi/node-sdk": "^1.46.0" }`; no `devDependencies` |
| Existing bins | `package.json#bin` | six bins: `agent-lark-send`, `agent-lark-reply`, `agent-lark-bridge`, `agent-lark-image`, `agent-lark-table`, `agent-lark-mcp` (all `./bin/...` form; new bin contract uses `"bin/agent-lark-ui.mjs"` per task wording) |
| Guard scripts | `package.json#scripts` | `check:docs-onboarding` = `node scripts/user-docs-onboarding-guard.mjs`; `check:leaks` = `node scripts/check-leaks.mjs` |
| SKILL length | `wc -l skills/agent-lark-ui/SKILL.md` | 47 lines (within locked 35–50) |
| Test files | `ls test | wc -l` | 80 |
| Global registry hash (baseline) | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` |

Post-authoring base gates (working tree with only the six new capsule
files; re-run on final committed tree in §6):

- `TZ=UTC npm test`: `tests 1341`, `pass 1341`, `fail 0` (`duration_ms
  36469.033625`).
- `TZ=Asia/Shanghai npm test`: `tests 1341`, `pass 1341`, `fail 0`
  (`duration_ms 36506.168417`).
- `npm run check:docs-onboarding`: `docs-onboarding-guard: OK`, exit `0`.
- `npm run check:leaks`: `check:leaks passed: 233 files scanned, 228 tracked,
  0 findings`, exit `0` (pre-commit counts; final committed-tree run in §6).
- `npm pack --dry-run --json`: exit `0`; `name: agent-lark-ui`, `version:
  0.9.1`, `files.length: 100`, zero `specs/` entries, `.env.example`
  included (`true`).

## 3. Grounding reads

Read-only review of the repository at `e448d16...` (no edits):

| Area | Files / observed facts |
| --- | --- |
| Leak guard | `scripts/check-leaks.mjs` read first: patterns for forbidden daemon/process marker, personal home-directory paths, real-looking Feishu ids, secret assignments, internal bot/org markers. All capsule files were written to avoid every pattern; `npm run check:leaks` passes. |
| Wave 1 docs guard | `scripts/user-docs-onboarding-guard.mjs` constants `README_TOKENS`, `QUICKSTART_HEADINGS` (9 exact headings incl. `## Current limitations (v0.9.1)`), `LIMITATION_TOKENS` (9 tokens: `not yet published on the npm registry`, `v1.0.0`, `agent-lark-bridge`, `AGENT_WEBHOOK_URL`, `wait_for_decision`, `FEISHU_CHAT_ID`, `--chat-id`, `FEISHU_DOMAIN`, `open.feishu.cn`), rules R1–R7 and wiring lines `:486+`. `test/user-docs-onboarding-guard.test.mjs`: real-repo tests `:1225-1244`, AGENT-ONBOARDING patterns `:1374-1390` (dry-run heredoc regex, exact live line, no `message id`, has `request id`). `test/reply-card-consistency.test.mjs:1045-1058` locks README `## Configuration` title row (`AGENT_LARK_DEFAULT_TITLE` + `通知`). |
| Skill drift | No `scripts/check-skill-drift.mjs` exists. Drift is locked by `test/skill-drift.test.mjs` (SKILL lines 35–50, required token list, `references/*.json` byte-equal to runtime schemas) and `test/security-external-template.test.mjs:512-600` (README/SKILL/protocol tokens, `NUL/C0/DEL`, 20 external-template tokens, package version/deps/lock, root export uniqueness, `MCP_SERVER_VERSION === '0.9.1'`, `bin/agent-lark-mcp.mjs` literal `/process\.exitCode = await runMcpStdio\(\);/` with no `templateFile`/`templatesDir`). |
| MCP tool locks | `test/mcp-server.test.mjs`: exact sorted 10 tool names `:72-125`, `pkg.bin['agent-lark-mcp']` `:464`, tools length 10 `:492`, titles/count `:565-572`, instructions substrings `:605-609`, `others.length === 9` `:1096-1118`, `send_decision_card` exact sorted properties + `length, 10` `:1530-1551`. `test/mcp-external-template.test.mjs:605-632` parity lists 10 tools. |
| MCP internals | `src/mcp-server.mjs`: schema validator `:509+` supports integer/pattern/required but does not enforce numeric `minimum`/`maximum` (handler range validation needed); sequential stdio `runMcpStdio` `:2129-2242` awaits each line; store resolutions `:1367`, `:1492`, `:1617`, `:1728`, `:1778` ignore env store (B1 gap to fix); chat_id requirement `:1272-1282`; `MCP_SERVER_VERSION '0.9.1'`; initialize instructions `:1958`; 10 tools. |
| Config | `src/config.mjs`: `resolveEnvFilePath` `:114-141` (no cwd; order includes `FEISHU_BRIDGE_ENV_FILE`); `requireWebhook` `:382`; `hitlStorePath` `:441-444`; `describeConfig` `:592-635`. `test/config.test.mjs:74-103` legacy precedence/redaction/requireWebhook tests. |
| SDK / bridge | `@larksuiteoapi/node-sdk`: `Domain` runtime enum `{ Feishu: 0, Lark: 1 }`; `client.auth.tenantAccessToken.internal.create({ data: { app_id, app_secret } })` exists. `src/sdk.mjs:54` `domain: sdk.Domain.Feishu`; `src/bridge.mjs:895` Client and `:1042` WSClient hard-code `sdk.Domain.Feishu`, `:1047` logs `open.feishu.cn`; `startBridge` `:887`; `createIncomingHandler`; `forwardCardAction`; store constructed with `config.hitlStorePath ?? null`. `test/bridge.test.mjs:445-503` fake SDK supplies only `Domain: { Feishu: 0 }` and asserts domain `0`. |
| Callback | `src/hitl-callback.mjs:227` `createCardActionHandler`; `:343-430` `deliverInBackground` forwards to webhook, commits resolved, rolls back pending on failure, enqueues outbox on failure. All security gates/lease/dedupe/expiry live before background forwarding. |
| Send/reply/table/image | `src/decision-send.mjs` `DEFAULT_STORE_PATH` `:57-60`, parser default store `:299`, live chat-id requirement `:635`, `path.resolve(options.store)` sites `:1815,1845,1973,2126,2757,2813`; `src/reply.mjs` `parseReplyArgs` `:711+` (requires message-id or chat-id; dry-run/ack exception), `main` `:1644`; `src/table-send.mjs:181-188` and `src/image-send.mjs:207-214` target validation (image requires a target unconditionally). Parser tests call parsers with a single argv argument. |
| Store | `src/hitl-store.mjs`: `getStatus` payload shape (`found, request_id, status, decision_resolved, resolution, execution, message_id, chat_id, created_at, expires_at, updated_at`); `isExpired(record, now)`; terminal statuses include `resolved, applied, failed, expired, invalidated, cancelled`. |
| Bins | Six `bin/agent-lark-*.mjs`; `bin/agent-lark-bridge.mjs:8,16` calls `loadConfig()` with no args; existing `--help` behavior covered by `test/examples.test.mjs`. `src/index.mjs` exports root API checked for uniqueness. |
| Docs | README (six bins `:41`, ten tools `:59-62`, env resolution `:99-109` incl. "cwd `.env` is not read", integration notes `:206`, configuration `:258+`, limitations `:301`); `docs/QUICKSTART.md` nine headings + limitations/troubleshooting; `docs/INTEGRATIONS.md:35-39` ("does not parse argv") + required tokens; `docs/AGENT-ONBOARDING.md` lines `:28-35, :55-57, :71-82, :115-121, :146-148`; `docs/protocol.md` `:399, :782-790, :1012, :1086+`; `.env.example`; `skills/agent-lark-ui/SKILL.md` (47 lines, `Tools (10)`). |

## 4. Guard and compatibility findings

- **Wave 1 docs guard stays untouched.** All new docs claims are additive or
  truthful replacements of unlocked prose (cwd `.env`, bridge/mcp
  `--env-file`, MCP 10→11 tool count in B2 only, `wait_for_decision`,
  `--local-hitl`, `FEISHU_DOMAIN`); all locked tokens, the nine headings,
  the nine limitation tokens, the README configuration row, README
  `NUL/C0/DEL` (never `NUL/C0/C1`), the AGENT-ONBOARDING heredoc/exact live
  line/`request id` patterns, and version tokens (`v0.9.1`/`v1.0.0` only)
  must remain intact in B1/B2. If truthfulness and a locked token conflict,
  the contract requires stopping for a contract revision rather than
  weakening the guard or writing false docs.
- **"check-skill-drift" does not exist as a script.** The real drift locks
  are `test/skill-drift.test.mjs` and `test/security-external-template.test.mjs`;
  both are excluded from allowed write scopes in B1/B2, and `SKILL.md`
  stays within 35–50 lines with unchanged `references/*.json`.
- **MCP tool-count tests are B2-only edits.** B1 keeps 10 tools and edits no
  existing test. B2 adds the 11th tool (`wait_for_decision`) and updates only
  the enumerated count/name/title lines in `test/mcp-server.test.mjs` and
  `test/mcp-external-template.test.mjs`; `send_decision_card` schema
  properties stay unchanged (chat-id fallback is runtime-only).
- **mcp bin regex and version/deps freeze.** `bin/agent-lark-mcp.mjs` keeps
  the exact `process.exitCode = await runMcpStdio();` literal and excludes
  `templateFile`/`templatesDir`; `package.json#version` stays `0.9.1`,
  `dependencies` frozen to only `@larksuiteoapi/node-sdk`, `package-lock.json`
  untouched, and B1 adds only the `agent-lark-ui` bin key.
- **Default-behavior compatibility.** Legacy env variables
  (`FEISHU_BRIDGE_ENV_FILE`) and package-root `.env` stay in the order after
  the task-specified precedence; parser direct-call behavior is preserved via
  an optional `{ defaultChatId }` parameter; bridge fake-SDK tests only
  define `Domain.Feishu` so the domain helper must not read `Domain.Lark`
  unless configured `lark`; default `--local-hitl` off preserves webhook
  requirements and callback ordering. Default bridge output is unchanged
  except additive sanitized startup fields (`local_hitl`, `feishu_domain`)
  and the non-local missing-webhook error hint; connected-log text, requests,
  timers, retry, rollback, and outbox behavior are identical.
- **Round 1 review corrections (2 P1 + 5 P2).** P1-1: the fallback is now
  uniformly live-mode-only — dry-run never receives the default chat id for
  send, reply, table, or image (ADR-008, design §7, REQ-008.2, S1-T4/tests).
  P1-2: local-hitl without a webhook now guards the entire durable-inbox
  path (`inboundDisabled`: handler skip, no-op dispatch/notify, no
  tick/sweep timers, no sweep/reconnect `runSweep`, no `im.message.list` or
  cursor writes, pre-existing rows untouched) with seeded-inbox tests
  (ADR-010, design §9.3, REQ-010.5, S2-T6). P2-1: this evidence records the
  actual base-to-head shortstat. P2-2: "unchanged logs/behavior" wording is
  scoped to exclude the additive startup fields and error hint. P2-3: skill
  drift list corrected to `:21-49`, 28 tokens. P2-4: setup TOML uses a
  key-path-aware scanner; quoted/dotted/inline equivalents fail closed even
  with `--force`, malformed syntax is `INVALID_CLIENT_CONFIG`, and
  `--dry-run` validates first (exit 1 on conflict/invalid, exit 0 only for a
  valid preview). P2-5: ADR-009 sleep wording now matches clamped
  `min(poll_interval_ms, remaining)` scheduling; the unresolved §6.4 note and
  the split-word onboarding typo are removed.
- **Round 2 review corrections (1 P1 + 2 P2).** P1-1: the TOML fail-closed
  predicate is narrowed to only decoded key path `['mcp_servers']` (the
  container itself) or paths equal to/extending
  `['mcp_servers','agent-lark-ui']`, including inline/dotted equivalents;
  unrelated sibling declarations such as `[mcp_servers.other]`,
  `[mcp_servers."other"]`, `[[mcp_servers.other]]`, and dotted
  `mcp_servers.other.command = ...` are preserved byte-for-byte and the
  canonical block is appended at EOF (ADR-005, design §6.5/§14.1,
  REQ-005.3, AC-09, V10, S1-T7, risk table). P2-1: `setup` error/exit
  mapping now puts `MISSING_ENV_FILE` (and unresolved `--env-file` path) at
  exit 2, with exit 1 retained for `INVALID_CLIENT_CONFIG`,
  `MCP_SERVER_EXISTS`, and `IO_ERROR` (design §6.7). P2-2: ADR-013 exit 0
  lists only a valid, conflict-free `setup --dry-run` preview and exit 1
  covers conflict/validation/IO under `--dry-run`; the contract risk table
  replaces "preserves byte behavior" with the scoped list of preserved
  callback/ordering/retry/rollback/outbox/forwarding/timers/requests/
  connected-log behavior and additive startup fields.

## 5. Contract hash

Command: `shasum -a 256 specs/features/cli-onboarding-and-local-hitl/04-contract.md`

Observed SHA-256:
`382709986e17f2dfafc76e0e4448e529c01f66ee91e612ccc557c4c97f1d4838`

`04-contract.md` is frozen at this hash through Phase 0 and both
implementation slices; any change requires a contract revision and a new
hash recorded here.

**Owner Gate 1 amendment record (`gate1_amend_pr33_b2_scope_v1` / `approve_contract_amend_a` / `2026-12-20T23:26:38Z`).** Controlled hash amended from prior `382709986e17f2dfafc76e0e4448e529c01f66ee91e612ccc557c4c97f1d4838` to `3812e1af41e8d9eba6a1afcdbf679c9d54644323f782f6f85a20e545a4a8f44e` solely to add `test/cli-config-precedence.test.mjs` (2-line `MCP_TOOLS.length` 10->11 count/comment alignment only; zero production changes) to §5.3 in PR #33; see §15.4.

## 6. Final committed-tree gate outputs

Executed on the committed feature branch tree (branch head at
`feat/v1-wave2-cli-onboarding-local-hitl-spec`; evidence-only update below
does not alter any verified file):

| Gate | Command | Observed output |
| --- | --- | --- |
| V1 diff scope | `git diff --name-only origin/main...HEAD` | exactly 6 paths: `specs/features/cli-onboarding-and-local-hitl/00-context.md`, `01-decisions.md`, `02-design.md`, `03-tasks.md`, `04-contract.md`, `05-evidence.md` (`COUNT:6`) |
| V2 tests UTC | `TZ=UTC npm test` | `tests 1341`, `suites 0`, `pass 1341`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0` |
| V3 tests Asia/Shanghai | `TZ=Asia/Shanghai npm test` | `tests 1341`, `suites 0`, `pass 1341`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0` |
| V4 docs guard | `npm run check:docs-onboarding` | `> node scripts/user-docs-onboarding-guard.mjs` / `docs-onboarding-guard: OK` / exit `0` |
| V5 leaks guard | `npm run check:leaks` | `check:leaks passed: 234 files scanned, 234 tracked, 0 findings` / exit `0` |
| V6 packaging | `npm pack --dry-run --json` | exit `0`; `{"name":"agent-lark-ui","version":"0.9.1","filesCount":100,"specsFiles":0,"envExampleIncluded":true}` |
| V7 contract hash | `shasum -a 256 specs/features/cli-onboarding-and-local-hitl/04-contract.md` | prior `382709986e17f2dfafc76e0e4448e529c01f66ee91e612ccc557c4c97f1d4838` -> `3812e1af41e8d9eba6a1afcdbf679c9d54644323f782f6f85a20e545a4a8f44e` (Owner Gate 1 amendment `gate1_amend_pr33_b2_scope_v1` / `approve_contract_amend_a` / `2026-12-20T23:26:38Z`; Phase 0 baseline observed prior hash; see §15.4) |
| V8 registry hash | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (unchanged from baseline) |
| V9 PR state | `gh pr view 31 --repo JustinIanAI/agent-lark-ui --json ...` | `state OPEN`, `isDraft false` (Ready), `baseRefName main`, `headRefName feat/v1-wave2-cli-onboarding-local-hitl-spec`, `mergedAt null` (not merged), URL `https://github.com/JustinIanAI/agent-lark-ui/pull/31` |
| V15 static/commit hygiene | `git status --short`; `git diff --shortstat e448d16...HEAD` | clean worktree; `6 files changed, 4293 insertions(+)`; vocabulary/marker scan over PR body and capsule files found no banned vocabulary or forbidden literals |
| V16 evidence closure | review against outputs above | actual outputs recorded; `04-contract.md` untouched after hash; PR URL and scope/counts recorded |

## 7. Diff discipline and isolation

- Worktree: isolated `agent-lark-ui` worktree on branch
  `feat/v1-wave2-cli-onboarding-local-hitl-spec`.
- Phase 0 changed exactly the six capsule files; zero edits to `src/`,
  `bin/`, `test/`, `scripts/`, `docs/`, `README.md`, `package.json`,
  `package-lock.json`, `SKILL.md`, `.env.example`, the Wave 1 capsule, or
  `specs/archive/`.
- No files outside the worktree were edited; the global LoopX registry hash
  remained
  `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`.
- Vocabulary and marker scans over the capsule files found zero banned
  product/business terms and zero forbidden marker/home-path/real-id/secret
  literals.

## 8. PR record

- URL: `https://github.com/JustinIanAI/agent-lark-ui/pull/31`
- State: **OPEN, Ready (non-draft)** — `isDraft: false`; **not merged**
  (`mergedAt: null`), base `main`, head
  `feat/v1-wave2-cli-onboarding-local-hitl-spec`.
- Scope: Phase 0 Spec Capsule only (six files under
  `specs/features/cli-onboarding-and-local-hitl/`); no implementation code,
  version bump, release work, or out-of-scope edits.
- Exact final `headRefOid` of this branch is reported in the worker
  completion message and shown on the PR head.
- Round 1 Head review response: all 2 P1 and 5 P2 findings closed inside the
  six capsule files; no code/config/package/doc files outside the capsule
  were changed.
- Round 2 Head review response: the 1 P1 and 2 P2 findings are closed inside
  the six capsule files; no code/config/package/doc files outside the capsule
  were changed.

## 9. Round 1 finding closure map

| Finding | Resolution (all inside the 6 capsule files) |
| --- | --- |
| P1-1 Reply dry-run default chat-id contradiction | One rule everywhere: fallback applies only in live modes; dry-run never receives the default for send/reply/table/image. Updated ADR-CLH-008, `02-design.md` §7/§14.1, REQ-CLH-008.1-2, AC-14, and `03-tasks.md` S1-T4. |
| P1-2 Local-hitl durable-inbox dispatch/timer gap | `inboundDisabled = localHitl && !config.webhookUrl` guards handler skip, no-op dispatch/notify, no tick/sweep timers, no startup/reconnect `runSweep`, `runInboundSweep` early return without `im.message.list`, pre-existing rows/cursors untouched, startup warning; seeded-inbox tests specified. Updated ADR-CLH-010, `02-design.md` §9.3/§14.2, REQ-CLH-010.5, AC-21, `03-tasks.md` S2-T6. |
| P2-1 Evidence insertion count | V15 now records `git diff --shortstat e448d16...HEAD` actual output for the final head; see §6. |
| P2-2 Default-log "unchanged" wording vs additive fields/hint | "Unchanged" explicitly scoped to behavior/ordering/retry/rollback/outbox/forwarding/timers/SDK enum/requests/connected-log text, excluding additive sanitized startup fields (`local_hitl`, `feishu_domain`) and the non-local missing-webhook error hint. Updated ADR-CLH-010/011, `00-context.md`, REQ-CLH-010.6/011.4/017.1, AC-21/22, `02-design.md` §9.3/§10/§13. |
| P2-3 Skill-drift token count | `04-contract.md` §7.2 corrected to `test/skill-drift.test.mjs:21-49`, 28 tokens. |
| P2-4 Setup TOML quoted-key bypass and dry-run conflict exit precedence | Key-path-aware scanner decodes bare/basic-quoted/literal-quoted headers and dotted/inline assignments; only exact canonical `[mcp_servers.agent-lark-ui]` is managed; quoted/dotted/inline equivalents fail closed `MCP_SERVER_EXISTS` even with `--force`; malformed syntax `INVALID_CLIENT_CONFIG`. `--dry-run` validates first: conflict/invalid exit 1 zero writes; valid plan (or `--dry-run --force`) exits 0. Updated ADR-CLH-005, `02-design.md` §6.1/§6.4/§6.5/§6.6/§6.7/§14.1, REQ-CLH-005.2-4, AC-09/10/11, `03-tasks.md` S1-T7, risk table. |
| P2-5 ADR-009 sleep wording + minor cleanup | ADR-CLH-009 now states `min(poll_interval_ms, remaining)` with shortened/zero final sleep; unresolved §6.4 parenthetical removed; `04-contract.md` split-word onboarding typo corrected. |

## 10. Round 2 finding closure map

| Finding | Resolution (all inside the 6 capsule files) |
| --- | --- |
| P1-1 TOML fail-closed predicate rejected unrelated sibling `[mcp_servers.<other>]` tables | Predicate narrowed everywhere to only decoded path exactly `['mcp_servers']` or equals/extending `['mcp_servers','agent-lark-ui']` (including quoted/dotted/inline equivalents and array-of-tables). Unrelated sibling declarations (`[mcp_servers.other]`, `[mcp_servers."other"]`, `[[mcp_servers.other]]`, dotted `mcp_servers.other.command = ...`) are explicitly preserved byte-for-byte, never block canonical EOF append, and remain untouched under `--dry-run`/`--force`. Added sibling-preservation cases to design §14.1, S1-T7, AC-09, and V10. Updated ADR-CLH-005, `02-design.md` §6.5/§14.1, REQ-CLH-005.3, AC-09, V10, `03-tasks.md` S1-T7, risk table. |
| P2-1 `MISSING_ENV_FILE` exit-code inconsistency in `02-design.md` §6.7 | Error JSON/exit mapping now classifies `INVALID_CLIENT_CONFIG`, `MCP_SERVER_EXISTS`, and `IO_ERROR` as exit 1; `MISSING_ENV_FILE` and missing/invalid env-file path are exit 2 (JSON error object may accompany exit 2 for env-path errors, otherwise one-line stderr), matching §6.1/§6.2/REQ-005.5/S1-T7/ADR-013. |
| P2-2 Unconditional `setup --dry-run` under exit 0 and residual "byte behavior" wording | ADR-CLH-013 exit 0 now lists a valid, conflict-free `setup --dry-run` preview, with exit 1 covering setup validation/conflict/IO including under `--dry-run` and exit 2 covering usage/env-path errors; contract risk table now scopes preserved default-bridge behavior (callback path/ordering/retry/rollback/outbox/forwarding/timers/requests/connected-log) and names the additive sanitized startup fields and non-local missing-webhook hint. Also cleaned the self-answered `?` phrasing in design §5.2 item 5 and §6.2 item 1. |

## 11. Slice B1 implementation verification

- **Branch:** `feat/v1-wave2-slice-b1-cli-onboarding`
- **Base:** `origin/main` at `a01884b6cc64fb76e0457061650edf2f680756d1`
- **Verified code-complete head:** `e6dbd7ae54f15a419d435247ce13b47b7c3dbd2b`
  (`docs(cli): sync onboarding docs and .env.example for B1 (S1-T9)`); this
  §11/§12 append is an evidence-only update that does not alter any verified
  file.
- **Commits (S1-T1..S1-T9):** `4d6bcdf5fb75c9afd75fe802d6a3f024ab345ba5`,
  `44f9abc5577d913a000535ef66c9c4ea6fa2adca`,
  `59d4fffd2892acb71dac92086333c3225a5c3d5a`,
  `03001e7b7395a96219bc55a4d45d5b77be961c1b`,
  `57f7cb75199f3a4ee9e00000558b9f5c76cbb1b1`,
  `5cc78aba19e9a4cf2fe6381d9631985d45f66ac2`,
  `0b5ddcd463330abefe4507578c003d73eb329bae`,
  `1e905de759d20bffba843d28e17a6e8579b9c16b`,
  `e6dbd7ae54f15a419d435247ce13b47b7c3dbd2b`.
- **Scope:** 32 allowed B1 paths = 31 code/doc/config/test paths at the
  verified head plus this evidence-only append. Zero existing test files,
  guard scripts, `package-lock.json`, `SKILL.md`, `docs/protocol.md`,
  `specs/archive/`, or `04-contract.md` edits. Zero new runtime or dev
  dependencies.

| Gate | Command | Observed output |
| --- | --- | --- |
| V1 diff scope | `git diff --name-only origin/main...HEAD` | 31 paths at verified head (all in `04-contract.md` §5.2; 12 new incl. 4 test files, 19 existing edits), plus `05-evidence.md` after this append = 32. `git diff --name-only origin/main...HEAD -- 'test/*'` returns only the four new B1 test files (`test/cli-config-precedence.test.mjs`, `test/cli-onboarding.test.mjs`, `test/cli-setup.test.mjs`, `test/cli-unified.test.mjs`); zero existing test edits. `git diff origin/main...HEAD -- package.json` is exactly one added `bin` line: `+    "agent-lark-ui": "bin/agent-lark-ui.mjs",` |
| V2 tests UTC | `TZ=UTC npm test` | exit `0`; `tests 1436`, `suites 0`, `pass 1436`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 35876.742709` (1341 existing + 95 new B1 tests) |
| V3 tests Asia/Shanghai | `TZ=Asia/Shanghai npm test` | exit `0`; `tests 1436`, `suites 0`, `pass 1436`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 36019.018916` (identical pass/fail counts) |
| V4 docs guard | `npm run check:docs-onboarding` | `> node scripts/user-docs-onboarding-guard.mjs` / `docs-onboarding-guard: OK` / exit `0` |
| V5 leaks guard | `npm run check:leaks` | `check:leaks passed: 246 files scanned, 246 tracked, 0 findings` / exit `0` |
| V6 packaging | `npm pack --dry-run --json` | exit `0`; `{"name":"agent-lark-ui","version":"0.9.1","filesCount":108,"specsFiles":0,"envExampleIncluded":true,"uiBinIncluded":true}` |
| V7 contract hash | `shasum -a 256 specs/features/cli-onboarding-and-local-hitl/04-contract.md` | `382709986e17f2dfafc76e0e4448e529c01f66ee91e612ccc557c4c97f1d4838` (matches §5) |
| V8 registry hash | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (unchanged from baseline) |
| V9 PR state | `gh pr view 32 --repo JustinIanAI/agent-lark-ui --json ...` | `state OPEN`, `isDraft false` (Ready), `baseRefName main`, `headRefName feat/v1-wave2-slice-b1-cli-onboarding`, `mergedAt null` (not merged), URL `https://github.com/JustinIanAI/agent-lark-ui/pull/32`; final `headRefOid` is recorded in the worker completion message |
| V10 slice tests | `node --test test/cli-unified.test.mjs test/cli-onboarding.test.mjs test/cli-setup.test.mjs test/cli-config-precedence.test.mjs` | `tests 95`, `pass 95`, `fail 0` (18 + 27 + 24 + 26 tests: unified CLI/meta/flags, doctor + init, setup TOML/JSON/env/skill matrices, env/store/chat-id precedence) |
| V11 tool-count lock | `node -e "import('./src/mcp-server.mjs').then(m => console.log(m.MCP_TOOLS.length))"`; `grep -n "process.exitCode = await runMcpStdio();" bin/agent-lark-mcp.mjs`; `grep -n "templateFile\|templatesDir" bin/agent-lark-mcp.mjs` | `MCP_TOOLS=10`; exact literal at `bin/agent-lark-mcp.mjs:16`; no template knobs (`NO_TEMPLATE_KNOBS`); `test/mcp-server.test.mjs` and `test/mcp-external-template.test.mjs` unchanged |
| V12 secret/fs-mode/JSON checks | new B1 test suites (`test/cli-onboarding.test.mjs`, `test/cli-setup.test.mjs`, etc.) | Sentinel-secret outputs absent from stdout/stderr/JSON; env files created mode `0600` (`init`/`setup`), dirs `0700`, `close` writes in dry-run/conflict paths; compact JSON payload schemas asserted |
| V14 compatibility locks | full `npm test` (V2/V3) | Existing config/bridge/callback/parser/MCP/security/skill/docs-guard tests pass unchanged |
| V15 static/package hygiene | `git ls-files -s bin/agent-lark-ui.mjs`; `head -1 bin/agent-lark-ui.mjs`; `grep -n '"version"\|"dependencies"\|"devDependencies"' package.json`; scan over changed files via `npm run check:leaks` | `100755` mode; `#!/usr/bin/env node`; `package.json` version `0.9.1`, dependencies unchanged (one runtime dep `@larksuiteoapi/node-sdk`, no dev dependencies); `SKILL.md` untouched; 0 forbidden markers/vocabulary findings; `git status --porcelain` clean at verified head |
| V16 evidence closure | review against outputs above | actual outputs recorded; `04-contract.md` untouched after hash; PR URL and scope counts recorded |

B1 feature notes verified by the new tests: unified env-file order
(`--env-file` → `AGENT_ENV_FILE` → `FEISHU_ENV_FILE` →
`FEISHU_BRIDGE_ENV_FILE` → `<cwd>/.env` → `<package-root>/.env`; process env
wins; explicit path must exist) with `--env-file` on all bins; shared
`AGENT_HITL_STORE` resolution across CLI/bridge/MCP; `FEISHU_CHAT_ID` /
`LARK_CHAT_ID` live-mode-only default chat id with explicit override;
presence-only read-only `doctor` (never echoes secrets; `--live` optional
tenant token probe); atomic `0600` `init`; `setup` for codex/claude/cursor
with canonical TOML block, JSON merge, sibling preservation, fail-closed
conflicts, and optional skill install; unified `agent-lark-ui` dispatcher.
B2-only features (`wait_for_decision`, `--local-hitl` /
`AGENT_HITL_LOCAL_ONLY`, `FEISHU_DOMAIN`) are not implemented and remain
documented as pending limitations.

## 12. Slice B1 PR record

- URL: `https://github.com/JustinIanAI/agent-lark-ui/pull/32`
- State: **OPEN, Ready (non-draft)** — `isDraft: false`; **not merged**
  (`mergedAt: null`), base `main`, head
  `feat/v1-wave2-slice-b1-cli-onboarding`.
- Scope: Wave 2 Slice B1 only (32 allowed paths: 12 new, 19 existing edits,
  1 evidence-only).
- Exact final `headRefOid` of this branch is reported in the worker
  completion message and shown on the PR head.

## 13. Round 1 adversarial review remediation (Slice B1)

- **Review:** Codex Round 1 independent adversarial review
  (`dispatch:ctx_bd0d5ba6fb94`) on reviewed HEAD
  `0cdce51a64a30e670fe354263b4fe472d7bf68ef` posted `REQUEST_CHANGES`
  (1 P0 / 2 P1 / 4 P2) on PR #32
  (`https://github.com/JustinIanAI/agent-lark-ui/pull/32#issuecomment-7888944736`).
- **Branch/worktree:** same isolated worktree and branch
  `feat/v1-wave2-slice-b1-cli-onboarding`; base `origin/main`
  `a01884b6cc64fb76e0457061650edf2f680756d1`.
- **Remediation commits:**
  `6b8e10e36f89df52082fe5e8e55e775c6353e551`
  (`fix(cli): terminate Node option parsing in bin shebangs and validate explicit env files`),
  `257d5ec7e71e2444c0533f94768f969b0edb9963`
  (`fix(setup): validate skill destination in plan phase and harden TOML value scanning`),
  `67f7780bc56041c69c9019033a73ce452b2617bf`
  (`docs(cli): clarify dry-run explicit target and chat-id behavior`),
  `a1eadf81fa27d1975083f2109c3cff22ddebb5a4`
  (`test(cli): reduce subprocess burst and yield priority in unified CLI tests`).
- **Verified code head:** `a1eadf81fa27d1975083f2109c3cff22ddebb5a4`; this
  §13 append is an evidence-only update that does not alter any code, doc,
  config, package, or test file verified below. Node `v26.3.0`.
- **Constraints held:** strictly within the `04-contract.md` §5.2 32-path
  closed allowlist; zero existing test edits (test diff is only the four new
  B1 test files); `04-contract.md` untouched; zero new dependencies; no B2
  features (`wait_for_decision`, `--local-hitl` / `AGENT_HITL_LOCAL_ONLY`,
  `FEISHU_DOMAIN`); MCP tool count stays 10; original repo, live local
  service, and global registry untouched.

### 13.1 Finding closure map

| Finding | Resolution |
| --- | --- |
| P0-1 Node `--env-file` / `NODE_OPTIONS` preload interception | All seven `bin/*.mjs` shebangs now begin `#!/usr/bin/env -S node --`, keeping mode `100755`; `bin/agent-lark-mcp.mjs` keeps the exact literal `process.exitCode = await runMcpStdio();` (line 16) and no template knobs. Real direct-exec regression tests in `test/cli-unified.test.mjs` (bin path executed directly, not `node binPath`): `agent-lark-ui.mjs init --env-file <new> --app-id ... --app-secret ... --json` exits 0 and creates a `0600` file; `agent-lark-ui.mjs doctor --env-file <env containing NODE_OPTIONS=--require=evil.cjs> --json` exits 0 without creating the preload marker; all seven `--env-file` bins passed `<missing>` directly reach application `ConfigError`, exit 2, empty stdout, one-line stderr `Env file not found` (never Node exit 9). |
| P1-1 `agent-lark-mcp --env-file <missing>` silent exit 0 | `src/mcp-cli.mjs` validates every explicit `envFile` via `resolveEnvFilePath` before invoking `runMcpStdio`; `ConfigError` writes one stderr line, empty stdout, returns 2; zero-arg stdio path unchanged. Function-level tests in `test/cli-config-precedence.test.mjs` plus real-bin subprocess coverage in `test/cli-unified.test.mjs`. |
| P1-2 `reply` / `table` / `image` dry-run ignore missing explicit `--env-file` | `src/reply.mjs`, `src/table-send.mjs`, and `src/image-send.mjs` validate an explicit `--env-file` with `resolveEnvFilePath` before the dry-run branch returns; `ConfigError` writes one stderr line, empty stdout, exits 2 with zero writes. Regression tests in `test/cli-config-precedence.test.mjs` cover all three commands, valid explicit env files, targetless `reply`/`table` previews remaining targetless with no env chat-id injection, and `image --dry-run` still requiring explicit `--chat-id`/`--message-id`. |
| P2-2 `setup --dry-run --install-skill` skill destination conflicts | `src/cli-setup.mjs` performs read-only `lstat` checks for symlink/non-directory `--skill-dir` and existing parents in the plan phase before the dry-run return and before any config file write. Regression tests in `test/cli-setup.test.mjs` cover regular-file target and symlink target under both `--dry-run` and actual runs (exit 1 `IO_ERROR`, zero config writes, no `.bak`, symlink target directory untouched). |
| P2-3 Codex TOML scanner malformed/escaped-string handling | `src/cli-setup.mjs` replaces the multiline scanner with an escape-aware lexer (backslash parity so `\"""` does not close early; line-end backslash continuation; multiline basic/literal strings) and validates assignment values fail-closed (`INVALID_CLIENT_CONFIG`, exit 1, zero writes) for empty values, unterminated single/multiline strings, and unclosed arrays/inline tables, including at EOF. Positive dry-run/actual tests cover escaped triple quotes, continuation, multiline array, inline table, and byte-for-byte sibling preservation; negative tests cover empty/comment-only value, unterminated `"`, `'`, `'''`, `"""`, unclosed `[` and `{` under `--dry-run`, `--force`, and `--dry-run --force`. |
| P2-4 Dry-run docs wording | `.env.example`, `README.md`, and `docs/QUICKSTART.md` now state that env default chat ids are never injected into any dry-run; targetless `send`/`reply`/`table` dry-runs need no target, while `agent-lark-image --dry-run` still requires an explicit `--chat-id` or `--message-id`. |
| P2-1 `Asia/Shanghai` full-suite stability | Among the four new test files only `test/cli-unified.test.mjs` spawns subprocesses; its spawn count was reduced from 45 to 18 (one version spawn per bin, mixed-flag/help checks moved in-process, duplicate missing-env spawn removed), and the file worker lowers its scheduling priority via best-effort `os.setPriority(0, 19)` (inherited by spawned bins) so short-lived bin starts cannot starve existing timing-sensitive barrier tests in parallel files. Final committed tree passed 3 consecutive `TZ=Asia/Shanghai npm test` and 1 `TZ=UTC npm test` with identical `1445` tests / `0` failures (no existing test files changed). |

### 13.2 Final committed-tree gate outputs

Executed on the committed feature branch tree at verified code head
`a1eadf81fa27d1975083f2109c3cff22ddebb5a4` (this §13 append is evidence-only
and changes no verified file):

| Gate | Command | Observed output |
| --- | --- | --- |
| R1 diff scope | `git diff --name-only origin/main...HEAD` | exactly 32 paths (all in `04-contract.md` §5.2 allowlist); test diff is only `test/cli-config-precedence.test.mjs`, `test/cli-onboarding.test.mjs`, `test/cli-setup.test.mjs`, `test/cli-unified.test.mjs`; existing test edits `0` |
| R1 package diff | `git diff origin/main...HEAD -- package.json` | exactly one added `bin` line: `+    "agent-lark-ui": "bin/agent-lark-ui.mjs",` |
| R1 tests Asia/Shanghai ×3 | `TZ=Asia/Shanghai npm test` (3 consecutive) | exit `0` ×3; run 1 `tests 1445`, `pass 1445`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 36498.781083`; run 2 same counts, `duration_ms 36283.359334`; run 3 same counts, `duration_ms 36187.45525` |
| R1 tests UTC | `TZ=UTC npm test` | exit `0`; `tests 1445`, `suites 0`, `pass 1445`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 36511.468042` |
| R1 docs guard | `npm run check:docs-onboarding` | `docs-onboarding-guard: OK` / exit `0` |
| R1 leaks guard | `npm run check:leaks` | `check:leaks passed: 246 files scanned, 246 tracked, 0 findings` / exit `0` |
| R1 packaging | `npm pack --dry-run --json` | exit `0`; `{"name":"agent-lark-ui","version":"0.9.1","filesCount":108,"specsFiles":0,"envExampleIncluded":true,"uiBinIncluded":true,"mcpBinIncluded":true}` |
| R1 contract hash | `shasum -a 256 specs/features/cli-onboarding-and-local-hitl/04-contract.md` | `382709986e17f2dfafc76e0e4448e529c01f66ee91e612ccc557c4c97f1d4838` (matches §5) |
| R1 registry hash | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (unchanged from baseline) |
| R1 real-bin P0-1 direct exec | direct `bin/*.mjs` path (`PATH`/`HOME` env only) | `INIT_DIRECT {"status":0,"ok":true,"created":true,"keys":["LARK_APP_ID","LARK_APP_SECRET"],"mode":"600","secretEcho":false}`; `DOCTOR_EVIL_DIRECT {"status":0,"ok":true,"markerCreated":false}`; `MISSING_ENV_DIRECT` all 7 bins: `status 2`, `lines 1`, `stdoutEmpty true`, `hasAppConfigError true` |
| R1 tool-count lock | `node -e "import('./src/mcp-server.mjs').then(m => console.log('MCP_TOOLS=' + m.MCP_TOOLS.length))"`; grep `bin/agent-lark-mcp.mjs` | `MCP_TOOLS=10`; exact literal at `bin/agent-lark-mcp.mjs:16`; `templateFile`/`templatesDir` matches `0` |
| R1 slice tests | counts from full runs | 104 new B1 tests (`cli-unified` 21, `cli-onboarding` 27, `cli-setup` 28, `cli-config-precedence` 28) vs 95 before remediation; total suite `1445` (`1341` existing + `104`) |
| R1 bin hygiene | `git ls-files -s bin/*.mjs`; `stat -f '%Sp %N' bin/*.mjs` | all 7 bins `100755` / `-rwxr-xr-x`; shebang `#!/usr/bin/env -S node --` |
| R1 spawn contention | `test/cli-unified.test.mjs` review | subprocess spawns 45 → 18 (7 version, 1 mcp help, 1 ui unknown, 2 P0-1 init/preload, 7 direct missing-env bins); mixed-flag and existing-bin help checks run in-process; worker and inherited children run at best-effort priority 19; 3 consecutive Asia/Shanghai + 1 UTC runs passed `1445/1445` |
| R1 worktree state | `git status --porcelain`; PR #32 check | clean worktree at verified code head; PR #32 `state OPEN`, `isDraft false` (Ready), `baseRefName main`, `headRefName feat/v1-wave2-slice-b1-cli-onboarding`, `mergedAt null` (not merged), URL `https://github.com/JustinIanAI/agent-lark-ui/pull/32`; final `headRefOid` (this evidence-only commit) is reported in the worker completion message |

## 14. Round 2 adversarial review remediation (Slice B1)

- **Review:** Codex Round 2 independent adversarial review
  (`dispatch:ctx_aa8d2541adc0`) on reviewed HEAD
  `be5f5f0a5d3d5f17898f567a7785a1aa46aa6bd3` posted `REQUEST_CHANGES`
  (1 P0 / 0 P1 / 2 P2) on PR #32
  (`https://github.com/JustinIanAI/agent-lark-ui/pull/32#issuecomment-7889623438`).
- **Branch/worktree:** same isolated worktree and branch
  `feat/v1-wave2-slice-b1-cli-onboarding`; base `origin/main`
  `a01884b6cc64fb76e0457061650edf2f680756d1`.
- **Remediation commits:**
  `c07c6896f8c29c72774cdd8666aad0278b7bc55e`
  (`fix(setup): reject TOML bracket mismatches and trailing value tokens (S1-T7)`),
  `593cd4666615d5e18558092e207920e7851ec085`
  (`docs(cli): require npx -- separator for Node 26 option passthrough (S1-T9)`),
  `d7508fb9587cd059b08e6237137dcfdc4f51fc2f`
  (`test(cli): reduce subprocesses to eight and cover local bin paths (S1-T11)`),
  `754fbdf1cb9100740b617590a2552c191c7dc1e8`
  (`test(cli): keep only OS-boundary subprocesses and move env checks in-process (S1-T11)`),
  `5ad61e4e974e58d36145d4a1d4188103bcfa6b78`
  (`test(cli): yield priority in all new B1 test workers (S1-T11)`).
- **Verified code head:** `5ad61e4e974e58d36145d4a1d4188103bcfa6b78`; this
  §14 append is an evidence-only update that does not alter any code, doc,
  config, package, or test file verified below. Node `v26.3.0`.
- **Constraints held:** strictly within the `04-contract.md` §5.2 32-path
  closed allowlist; zero existing test edits (test diff is only the four new
  B1 test files); `04-contract.md` untouched; zero new dependencies; no B2
  features (`wait_for_decision`, `--local-hitl` / `AGENT_HITL_LOCAL_ONLY`,
  `FEISHU_DOMAIN`); MCP tool count stays 10; original repo, live local
  service, and global registry untouched.

### 14.1 Finding closure map

| Finding | Resolution |
| --- | --- |
| P2-2 `setup` TOML value validation accepted malformed brackets/scalars/trailing tokens | `src/cli-setup.mjs` now parses assignment values with a typed bracket stack (`[` vs `{`) and consumes/close-checks every container; an empty stack seeing `]`/`}` or a closer mismatching the stack top fails closed with `INVALID_CLIENT_CONFIG` (exit 1, zero writes). After strings, multiline strings, arrays or inline tables end, only whitespace or a `#` comment is allowed on the same line; non-string scalars are validated as TOML booleans, decimal/hex/octal/binary integers, floats (including `inf`/`nan`), dates, times and date-times, rejecting bare words, `1abc`, trailing tokens and mismatched brackets (`foo = ]`, `foo = }`, `foo = [1}`, `foo = { a = 1]`, `foo = "x" garbage`, `foo = 1abc`, plus trailing container/boolean variants). Escaped triple quotes (`\"""`), line continuations, multiline arrays, inline tables and sibling `[mcp_servers.<other>]` byte-for-byte preservation remain supported. Regression tests in `test/cli-setup.test.mjs` cover all six required malformed cases and extra variants under `--dry-run`, live apply, `--dry-run --force` and `--force` (`INVALID_CLIENT_CONFIG`, exit 1, zero file/backup writes), plus valid scalar forms. |
| P0-1 Node.js 26 `npx --env-file` boundary localization + packaging/docs regression | Coordinator localization confirmed `npx` itself starts with `#!/usr/bin/env node`, so Node 26 can intercept `--env-file` in npx's own argv before any package launcher runs. All documented npx invocations in `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md` (canonical command, Codex/Claude CLI commands, Codex TOML `args`, Claude/Cursor JSON `args`) and `docs/AGENT-ONBOARDING.md` now use `npx --yes --package <tarball> -- <bin>` (or `"--"` in JSON/TOML args). README/QUICKSTART Install and Troubleshooting plus INTEGRATIONS Before you start/Troubleshooting explain that Node.js 26+ requires the `--` separator for npx or a global/local install or `AGENT_ENV_FILE`. `test/cli-unified.test.mjs` adds no-network packaged/local coverage: a temporary `node_modules/.bin/agent-lark-ui` symlink directly runs `init --env-file <new>` (exit 0, `0600`, secret not echoed), the direct package bin runs `doctor --env-file <env with NODE_OPTIONS=--require=evil.cjs>` without creating the preload marker, a missing local-bin env exits 2 with one stderr line, and static assertions verify all seven `package.json#bin` entries are executable `100755` with the option-terminating shebang, `files` includes `bin`/`.env.example`, and docs keep the `--` separator with the Node.js 26+ note. |
| P2-1 New-test subprocess contention with `test/hitl-store-v2.test.mjs` | Existing `test/hitl-store-v2.test.mjs` was not modified. Across the four new test files only `test/cli-unified.test.mjs` spawns subprocesses; its runtime spawn count was reduced from 18 to **2** (only the real-bin OS shebang/direct-exec boundary checks: local `node_modules/.bin/agent-lark-ui` symlink init and direct package bin preload-blocked doctor). Version/help checks, mixed-flag errors and all seven missing-env `ConfigError` checks run in-process; redundant duplicate UI subprocess tests were removed. All four new test workers (and inherited children) lower their scheduling priority best-effort with `os.setPriority(0, 19)`. Final committed code tree passed 3 consecutive `TZ=Asia/Shanghai npm test` and 1 `TZ=UTC npm test` with identical `1447` tests / `0` failures. |

### 14.2 Final committed-tree gate outputs

Executed on the committed feature branch tree at verified code head
`5ad61e4e974e58d36145d4a1d4188103bcfa6b78` (this §14 append is evidence-only
and changes no verified file):

| Gate | Command | Observed output |
| --- | --- | --- |
| R2 diff scope | `git diff --name-only origin/main...HEAD` | exactly 32 paths (all in `04-contract.md` §5.2 allowlist); test diff is only `test/cli-config-precedence.test.mjs`, `test/cli-onboarding.test.mjs`, `test/cli-setup.test.mjs`, `test/cli-unified.test.mjs`; existing test edits `0` |
| R2 package diff | `git diff origin/main...HEAD -- package.json` | exactly one added `bin` line: `+    "agent-lark-ui": "bin/agent-lark-ui.mjs",` |
| R2 tests Asia/Shanghai ×3 | `TZ=Asia/Shanghai npm test` (3 consecutive) | exit `0` ×3; run 1 `tests 1447`, `suites 0`, `pass 1447`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 36152.605334`; run 2 same counts, `duration_ms 36328.053083`; run 3 same counts, `duration_ms 35985.84175` |
| R2 tests UTC | `TZ=UTC npm test` | exit `0`; `tests 1447`, `suites 0`, `pass 1447`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 36362.158667` |
| R2 docs guard | `npm run check:docs-onboarding` | `docs-onboarding-guard: OK` / exit `0` |
| R2 leaks guard | `npm run check:leaks` | `check:leaks passed: 246 files scanned, 246 tracked, 0 findings` / exit `0` |
| R2 packaging | `npm pack --dry-run --json` | exit `0`; `{"name":"agent-lark-ui","version":"0.9.1","filesCount":108,"specsFiles":0,"envExampleIncluded":true,"uiBinIncluded":true,"mcpBinIncluded":true}` |
| R2 contract hash | `shasum -a 256 specs/features/cli-onboarding-and-local-hitl/04-contract.md` | `382709986e17f2dfafc76e0e4448e529c01f66ee91e612ccc557c4c97f1d4838` (matches §5) |
| R2 registry hash | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (unchanged from baseline) |
| R2 P0-1 local/direct bins | direct local `node_modules/.bin/agent-lark-ui` symlink and direct `bin/agent-lark-ui.mjs` execution (`PATH`/`HOME` env only, no network) | `LOCAL_BIN_INIT {"status":0,"ok":true,"created":true,"keys":["# agent-lark-ui environment (generated by agent-lark-ui init)","LARK_APP_ID","LARK_APP_SECRET"],"fileMode":"600","secretEcho":false,"realpathMatch":true}`; `DIRECT_PRELOAD_DOCTOR {"status":0,"ok":true,"markerCreated":false}`; `LOCAL_BIN_MISSING {"status":2,"stdoutEmpty":true,"stderrLines":1,"hasEnvFileNotFound":true}` |
| R2 tool-count lock | `node -e "import('./src/mcp-server.mjs').then(m => console.log('MCP_TOOLS=' + m.MCP_TOOLS.length))"`; grep `bin/agent-lark-mcp.mjs` | `MCP_TOOLS=10`; exact literal at `bin/agent-lark-mcp.mjs:16`; `templateFile`/`templatesDir` matches `0` |
| R2 slice tests | `node --test test/cli-unified.test.mjs test/cli-onboarding.test.mjs test/cli-setup.test.mjs test/cli-config-precedence.test.mjs` | `tests 106`, `pass 106`, `fail 0` (21 + 27 + 30 + 28 tests, `duration_ms 391.638625` at final commit); full suite `1447` (`1341` existing + `106` new) |
| R2 bin hygiene | `git ls-files -s bin/*.mjs` | all 7 bins `100755`; shebangs `#!/usr/bin/env -S node --` |
| R2 spawn contention | `test/cli-unified.test.mjs` review and new-test imports | only 2 runtime child processes across all four new test files (both real-bin OS-boundary checks in one test; `execFileSync` only, no `spawnSync`); other version/help/missing-env checks in-process; all four new test workers call best-effort `os.setPriority(0, 19)`; 3 consecutive Asia/Shanghai + 1 UTC passed `1447/1447` |
| R2 worktree state | `git status --porcelain`; PR #32 check | clean worktree at verified code head; PR #32 remains `state OPEN`, `isDraft false` (Ready), `baseRefName main`, `headRefName feat/v1-wave2-slice-b1-cli-onboarding`, `mergedAt null` (not merged), URL `https://github.com/JustinIanAI/agent-lark-ui/pull/32`; final `headRefOid` (this evidence-only commit) is reported in the worker completion message |

## 15. Slice B2 implementation verification

- **Task:** Orca-dispatched Slice B2 (`cli-onboarding-and-local-hitl`)
  implementing S2-T1..S2-T9 in the isolated git worktree
  `<repo-root>`.
- **Branch:** `feat/cli-onboarding-slice-b2`.
- **Base:** `origin/main` `1dd490b4d0160ab54ae14abffba0b72bc9c98232`.
- **Verified code head:** `63b57545979dc865abd5fd013b55aa72d467bf84`; this §15
  append is an evidence-only update that changes no code, doc, config,
  package, or test file verified below. Final evidence-only HEAD SHA is
  reported in the worker completion message and reflected by PR #33.
- **PR:** Ready (non-draft) PR #33 against `main` —
  `https://github.com/JustinIanAI/agent-lark-ui/pull/33`; **not merged**.
- **Node:** `v26.3.0`.
- **B2 commits:**
  `e00ee0a` (`feat(domain): add optional FEISHU_DOMAIN feishu|lark mapping`),
  `17cdbc3` (`feat(mcp): add pure-local wait_for_decision tool (11 tools)`),
  `405b92a` (`feat(hitl): add bridge --local-hitl config and local callback commit path`),
  `e5a549c` (`feat(bridge): guard local-hitl inbound path, timers, sweeps and logs`),
  `f2d572f` (`test(hitl): add end-to-end zero-webhook local loop coverage`),
  `905e689` (`docs: sync SKILL, README, quickstart, integrations, onboarding, protocol and env template for B2`),
  `63b5754` (`test(mcp): align B1 tool-count snapshot with the 11-tool B2 surface`).
- **Scope note (explicit exception):** `test/cli-config-precedence.test.mjs`
  is the sole out-of-scope edit (2 lines in commit `63b5754`). That file was
  added in Slice B1 and asserted `MCP_TOOLS.length === 10`; B2's contract
  requires 11 tools and 0 test failures, so the assertion and its comment
  were aligned from 10 to 11. No production logic, package file, bin, guard
  script, reference file, or other existing test was modified.
- **Constraints held:** closed B2 scope otherwise respected; zero new
  dependencies; `package.json` remains `0.9.1` with zero diff; `04-contract.md`
  untouched; original repository, live local services, and global registry
  untouched.

### 15.1 Final committed code-tree gate outputs

Executed on the committed feature branch tree at verified code head
`63b57545979dc865abd5fd013b55aa72d467bf84` (this §15 append is evidence-only):

| Gate | Command | Observed output |
| --- | --- | --- |
| B2 V1 diff scope | `git diff --name-only origin/main...HEAD` | 23 paths: `.env.example`, `README.md`, `docs/AGENT-ONBOARDING.md`, `docs/INTEGRATIONS.md`, `docs/QUICKSTART.md`, `docs/protocol.md`, `skills/agent-lark-ui/SKILL.md`, `src/bridge-cli.mjs`, `src/bridge.mjs`, `src/config.mjs`, `src/decision-send.mjs`, `src/hitl-callback.mjs`, `src/index.mjs`, `src/mcp-server.mjs`, `src/mcp-wait.mjs`, `src/sdk.mjs`, `test/bridge-local-hitl.test.mjs`, `test/cli-config-precedence.test.mjs` (2-line scope exception above), `test/feishu-domain.test.mjs`, `test/local-hitl-loop.test.mjs`, `test/mcp-external-template.test.mjs`, `test/mcp-server.test.mjs`, `test/mcp-wait-for-decision.test.mjs`; this §15 append adds evidence-only `specs/features/cli-onboarding-and-local-hitl/05-evidence.md` (24 paths total) |
| B2 V1 forbidden-path diff | `git diff --name-only origin/main...HEAD -- package.json package-lock.json bin scripts skills/agent-lark-ui/references specs/features/onboarding-docs-and-packaging specs/archive` | empty (0 files) |
| B2 V1 package diff | `git diff origin/main...HEAD -- package.json package-lock.json \| wc -l` | `0` |
| B2 V2 tests UTC | `TZ=UTC npm test` | exit `0`; `tests 1493`, `suites 0`, `pass 1493`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 36180.935584` |
| B2 V3 tests Asia/Shanghai | `TZ=Asia/Shanghai npm test` | exit `0`; `tests 1493`, `suites 0`, `pass 1493`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 36492.939084` |
| B2 V4 docs guard | `npm run check:docs-onboarding` | exit `0`; `docs-onboarding-guard: OK` |
| B2 V5 leaks guard | `npm run check:leaks` | exit `0`; `check:leaks passed: 251 files scanned, 251 tracked, 0 findings` |
| B2 V6 packaging | `npm pack --dry-run --json` | exit `0`; `{"name":"agent-lark-ui","version":"0.9.1","filesCount":109,"specsFiles":0,"envExampleIncluded":true,"uiBinIncluded":true,"mcpBinIncluded":true}` |
| B2 V7 contract hash | `shasum -a 256 specs/features/cli-onboarding-and-local-hitl/04-contract.md` | `382709986e17f2dfafc76e0e4448e529c01f66ee91e612ccc557c4c97f1d4838` (matches contract) |
| B2 V8 registry hash | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (unchanged from baseline) |
| B2 targeted slice suite | `node --test` on 13 files (new B2 tests + bridge, bridge-inbox, mcp-server, mcp-external-template, skill-drift, security-external-template, user-docs-onboarding-guard, reply-card-consistency, cli-config-precedence) | `tests 310`, `pass 310`, `fail 0`, `duration_ms 12868.997583` |
| B2 tool-count lock | `node -e "import('./src/mcp-server.mjs').then(m => console.log('MCP_TOOLS=' + m.MCP_TOOLS.length))"` | `MCP_TOOLS=11` |
| B2 skill length | `wc -l skills/agent-lark-ui/SKILL.md` | `48` lines (within 35–50) |
| B2 worktree state | `git status --porcelain`; PR #33 check | clean worktree at verified code head; PR #33 `state OPEN`, `isDraft false` (Ready), `baseRefName main`, `headRefName feat/cli-onboarding-slice-b2`, `mergedAt null` (not merged), URL `https://github.com/JustinIanAI/agent-lark-ui/pull/33`; final `headRefOid` (this evidence-only commit) is reported in the worker completion message |

### 15.2 B2 implemented behavior summary

- `FEISHU_DOMAIN=feishu|lark` optional mapping in config, SDK client,
  bridge, decision-send, and root exports, with `feishu` default preserving
  `open.feishu.cn`.
- `wait_for_decision` pure-local MCP tool (11 tools total): store-path
  precedence (tool arg > server options storePath > configured config >
  env/envFile > default), timeout 30000 default / 600000 max, interval
  10–5000 ms default 500, first-poll `NOT_FOUND`, terminal statuses
  `resolved/applied/failed/cancelled/invalidated/expired`, effective expiry,
  sanitized `STORE_ERROR`, and abort `CANCELLED`.
- `agent-lark-bridge --local-hitl` / `AGENT_HITL_LOCAL_ONLY` local callback
  commit through the existing lease/commit path with zero webhook forwarding,
  zero fetch, and zero outbox writes.
- Local-hitl without `AGENT_WEBHOOK_URL` skips inbound forwarding after the
  existing gates with one warning, leaves the durable inbox untouched, and
  schedules no tick/flush/sweep timers or inbox delivery; a valid webhook
  keeps inbound forwarding/timers/sweep while card clicks still commit
  locally.
- End-to-end zero-webhook loop coverage: MCP `send_decision_card` -> pending
  store record -> concurrent `wait_for_decision` -> local card click commit
  resolves with `choice_id`, patches once, and emits zero MCP patches, zero
  webhook fetch, zero outbox, and one `decision_resolved` audit event;
  non-allowlisted operator rejection leaves the wait timed out with the
  store still pending, zero patches, and no resolved audit.

### 15.3 Codex Round 1 review remediation (P1-1)

- **Review:** Codex Round 1 adversarial review on PR #33
  (`https://github.com/JustinIanAI/agent-lark-ui/pull/33#issuecomment-7896633145`)
  posted `REQUEST_CHANGES` (0 P0 / 1 P1 / 1 P2).
- **Branch:** `feat/cli-onboarding-slice-b2`; PR #33 remains Ready
  (non-draft) against `main`, not merged.
- **Verified remediation code head:**
  `29ee251d9cdeb16e9e8c44f1de5a002801c0802b`
  (`fix(outbox): validate FEISHU_DOMAIN before outbox drain claims card_patch`);
  this §15.3 append is evidence-only and changes no verified file, so the final
  evidence-only branch HEAD reported in the worker completion message is the
  PR #33 head and has identical code/test content to the verified head.
- **P1-1 fix:**
  - `src/config.mjs` now exports the unified `parseFeishuDomain` parser (used
    by `loadConfig`) and the credential-free `resolveFeishuDomain` resolver
    over `resolveConfigValues` using the same `env`/`envFile` precedence.
  - `src/decision-send.mjs` `--outbox-drain` resolves and validates
    `FEISHU_DOMAIN` before config loading, outbox store construction,
    claiming, or client creation; an invalid non-empty value fails closed
    with exit `2` and `agent-lark-send: FEISHU_DOMAIN must be one of: feishu,
    lark.` (zero SDK Client construction, zero patch, zero delivered,
    entry remains pending/unclaimed). The resolved domain is passed to the
    `card_patch` client; credential-less webhook-only drain with
    unset/default `FEISHU_DOMAIN` keeps working.
  - `test/feishu-domain.test.mjs` adds 4 adversarial/regression tests:
    invalid `FEISHU_DOMAIN` from process env fails closed, invalid
    `FEISHU_DOMAIN` from `--env-file` fails closed, valid `lark` domain
    reaches the `card_patch` client as `Domain.Lark` and delivers, and
    credential-less webhook-only drain without `FEISHU_DOMAIN` delivers with
    zero SDK Client construction.
- **P2-1:** Per coordinator instruction, neither `04-contract.md` nor
  `test/cli-config-precedence.test.mjs` was edited; the 2-line B1 tool-count
  snapshot conflict remains pending Owner authorization.
- **Remediation commit paths:** `src/config.mjs`, `src/decision-send.mjs`,
  `test/feishu-domain.test.mjs` (3 files, +277/-8); this §15.3 append adds
  evidence-only `specs/features/cli-onboarding-and-local-hitl/05-evidence.md`.

| Gate | Command | Observed output |
| --- | --- | --- |
| B2-R1 V1 diff scope | `git diff --name-only origin/main...HEAD` | 24 paths total (same path set as §15.1; remediation commit changes only `src/config.mjs`, `src/decision-send.mjs`, `test/feishu-domain.test.mjs`); forbidden-path diff empty (0 files); `package.json`/`package-lock.json` diff 0; `test/cli-config-precedence.test.mjs` diff vs prior head empty |
| B2-R1 V2 tests UTC | `TZ=UTC npm test` | exit `0`; `tests 1497`, `suites 0`, `pass 1497`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 36714.4665` (prior full attempt hit an unrelated transient `test/hitl-store-v2.test.mjs` concurrent-barrier flake, which passed 38/38 in isolation and 1497/1497 on the immediate full rerun) |
| B2-R1 V3 tests Asia/Shanghai | `TZ=Asia/Shanghai npm test` | exit `0`; `tests 1497`, `suites 0`, `pass 1497`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 36460.594708` |
| B2-R1 V4 docs guard | `npm run check:docs-onboarding` | exit `0`; `docs-onboarding-guard: OK` |
| B2-R1 V5 leaks guard | `npm run check:leaks` | exit `0`; `check:leaks passed: 251 files scanned, 251 tracked, 0 findings` |
| B2-R1 V6 packaging | `npm pack --dry-run --json` | exit `0`; `{"name":"agent-lark-ui","version":"0.9.1","filesCount":109,"specsFiles":0,"envExampleIncluded":true,"uiBinIncluded":true,"mcpBinIncluded":true}` |
| B2-R1 V7 contract hash | `shasum -a 256 specs/features/cli-onboarding-and-local-hitl/04-contract.md` | `382709986e17f2dfafc76e0e4448e529c01f66ee91e612ccc557c4c97f1d4838` (unchanged) |
| B2-R1 V8 registry hash | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (unchanged) |
| B2-R1 targeted suite | `node --test` on the 13 B2/related test files | exit `0`; `tests 314`, `suites 0`, `pass 314`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 13638.692708` |
| B2-R1 PR state | `gh pr view 33 -R JustinIanAI/agent-lark-ui` | `state OPEN`, `isDraft false`, `baseRefName main`, `headRefName feat/cli-onboarding-slice-b2`, `mergedAt null`; final evidence-only `headRefOid` reported in worker completion message |

### 15.4 Owner Gate 1 contract scope amendment (PR #33)

- **Authority:** Formal Owner Gate 1 approval
  `gate1_amend_pr33_b2_scope_v1` (choice `approve_contract_amend_a`,
  `2026-12-20T23:26:38Z`) approved the minimal contract amendment resolving
  the B1-added `test/cli-config-precedence.test.mjs` 2-line tool-count
  alignment for 11-tool B2 (`P2-1`).
- **Contract change (only `04-contract.md`):**
  - §5.3 Slice B2 allowed write scope updated from 23 paths to **24 paths
    (5 new, 18 existing edits, 1 evidence-only)**.
  - Added existing edit path 23: `test/cli-config-precedence.test.mjs`
    scoped to "2-line `MCP_TOOLS.length` 10->11 count/comment alignment only;
    zero production changes"; renumbered evidence-only entry to 24.
  - Added the concise Owner Gate 1 amendment note stating that
    `04-contract.md` itself is amended solely for this approved 1-file
    test-count alignment in PR #33; no other contract terms changed.
  - No other reference to the B2 path count remained in `04-contract.md`.
- **Controlled contract SHA-256:** prior
  `382709986e17f2dfafc76e0e4448e529c01f66ee91e612ccc557c4c97f1d4838` ->
  new `3812e1af41e8d9eba6a1afcdbf679c9d54644323f782f6f85a20e545a4a8f44e`.
- **Verified amendment head:** `d51e7700400853ee162d0fc0d290f57b29119132`
  (`docs(contract): add Owner-approved 2-line test-count path to B2 scope`;
  1 file, +12/-3 `04-contract.md`). This §15.4 evidence update is
  evidence-only and changes no code, doc, contract, package, or test content;
  the final evidence-only branch HEAD is reported in the worker completion
  message.
- **Unchanged scope:** `test/cli-config-precedence.test.mjs` remains exactly
  the 2-line diff against `origin/main` (comment +
  `assert.equal(MCP_TOOLS.length, 11)`); no code, docs, tests, `bin/*`,
  `package.json` (`0.9.1`), or `package-lock.json` changed in this
  amendment; the original repository, live local services, and global
  registry were untouched.

| Gate | Command | Observed output |
| --- | --- | --- |
| Gate 1 V1 diff scope | `git diff --name-only origin/main...HEAD` | 25 paths: `.env.example`, `README.md`, `docs/AGENT-ONBOARDING.md`, `docs/INTEGRATIONS.md`, `docs/QUICKSTART.md`, `docs/protocol.md`, `skills/agent-lark-ui/SKILL.md`, `specs/features/cli-onboarding-and-local-hitl/04-contract.md` (Owner-approved amendment), `specs/features/cli-onboarding-and-local-hitl/05-evidence.md` (evidence-only), `src/bridge-cli.mjs`, `src/bridge.mjs`, `src/config.mjs`, `src/decision-send.mjs`, `src/hitl-callback.mjs`, `src/index.mjs`, `src/mcp-server.mjs`, `src/mcp-wait.mjs`, `src/sdk.mjs`, `test/bridge-local-hitl.test.mjs`, `test/cli-config-precedence.test.mjs` (2-line alignment only), `test/feishu-domain.test.mjs`, `test/local-hitl-loop.test.mjs`, `test/mcp-external-template.test.mjs`, `test/mcp-server.test.mjs`, `test/mcp-wait-for-decision.test.mjs`; forbidden-path diff empty (0 files); `package.json`/`package-lock.json` diff 0 |
| Gate 1 V2 tests UTC | `TZ=UTC npm test` | exit `0`; `tests 1497`, `suites 0`, `pass 1497`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 36587.569584` |
| Gate 1 V3 tests Asia/Shanghai | `TZ=Asia/Shanghai npm test` | exit `0`; `tests 1497`, `suites 0`, `pass 1497`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 36467.942625` |
| Gate 1 V4 docs guard | `npm run check:docs-onboarding` | exit `0`; `docs-onboarding-guard: OK` |
| Gate 1 V5 leaks guard | `npm run check:leaks` | exit `0`; `check:leaks passed: 251 files scanned, 251 tracked, 0 findings` |
| Gate 1 V6 packaging | `npm pack --dry-run --json` | exit `0`; `{"name":"agent-lark-ui","version":"0.9.1","filesCount":109,"specsFiles":0,"envExampleIncluded":true,"uiBinIncluded":true,"mcpBinIncluded":true}` |
| Gate 1 V7 contract hash | `shasum -a 256 specs/features/cli-onboarding-and-local-hitl/04-contract.md` | `3812e1af41e8d9eba6a1afcdbf679c9d54644323f782f6f85a20e545a4a8f44e` (matches amended controlled hash; prior `382709986e17f2dfafc76e0e4448e529c01f66ee91e612ccc557c4c97f1d4838`) |
| Gate 1 V8 registry hash | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (unchanged from baseline) |
| Gate 1 PR state | `gh pr view 33 -R JustinIanAI/agent-lark-ui` | PR #33 (`https://github.com/JustinIanAI/agent-lark-ui/pull/33`) remains `state OPEN`, `isDraft false` (Ready), `baseRefName main`, `headRefName feat/cli-onboarding-slice-b2`, `mergedAt null` (not merged); final evidence-only `headRefOid` reported in worker completion message |
