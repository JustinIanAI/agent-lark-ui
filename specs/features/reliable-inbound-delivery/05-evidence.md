# 05 — Quality & Verification Evidence

- **Feature**: `reliable-inbound-delivery`
- **Status**: Phase 0 spec-anchor evidence captured. No implementation exists
  yet, so all runtime evidence is the Phase 0 baseline verification of the
  six-file capsule against the shipped `v0.9.0` tree (base
  `4f8a74bf39a3f0a5b0ebd9f9fcb0002c4b7755fc`).
- **Branch**: `feat/v091-reliable-inbound-spec`
- **Base**: `4f8a74bf39a3f0a5b0ebd9f9fcb0002c4b7755fc` (`origin/main`,
  `v0.9.0`)
- **Date**: 2026-12-20
- **04-contract.md raw SHA-256**: recorded in §6 after the final write

This file records only commands actually executed and their observed output.
No Gate 1 or Gate 2 approval is claimed here.

## 0. Base verification (executed before writing the capsule)

| What | Command surface | Finding |
|---|---|---|
| Base commit | `git fetch origin` + `git rev-parse origin/main` | `4f8a74bf39a3f0a5b0ebd9f9fcb0002c4b7755fc` — matches the required v0.9.0 head; branch `feat/v091-reliable-inbound-spec` created from it |
| Registry before | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (recorded before any capsule work; re-verified unchanged in §8) |
| Starting tree | `git status --porcelain` | clean at `4f8a74b` on `JustinIanAI/ribboneel` |
| Baseline tests (UTC) | `TZ=UTC npm test` | `tests 1207`, `pass 1207`, `fail 0` — see §8 |
| Inbox absence | grep over `src/`, `bin/`, `test/` | zero `inbound-inbox`, `enqueue`, `ackInboundMessages`, `watermark`, `INBOX_*` references — the whole v0.9.1 inbox surface is genuinely absent at base |
| Sweep absence | grep over `src/` | the only `im.message.*` calls in `src/bridge.mjs` are `im.message.get` (merge_forward, `:184`) and `im.message.patch` (card updates, `:422`) — no `im.message.list` anywhere |
| Composer defect | `src/ui-composer.mjs:631-657` | `capBlocksAtSchemaLimit` re-appends ONLY the `actions` block (`:635`, `:655`); its comment (`:618-623`) claims non-markdown control blocks are appended verbatim — `image`/`table`/`metric_row`/`review_bug_matrix`/`checklist`/`diff_summary` in the overflow are dropped (their `markdown` is `''`, so they contribute nothing to the merged tail) — the P2 is real |

## 1. Grounding reads (executed before writing the capsule)

| What | Command surface | Finding |
|---|---|---|
| Bridge handler | `src/bridge.mjs` (full read) | `createIncomingHandler` runs five fail-closed gates (non-user sender, message_id, dedupe, open-id allowlist, chat allowlist, group mention) then merge_forward → media → ack reaction → `buildIncomingMessagePayload` → one synchronous `forwardWebhook` (`:286-296`) — no persistence, no batching, no ACK concept |
| Inbound payload | `src/adapters/webhook.mjs:72-95` | `buildIncomingMessagePayload` emits exactly one message's fields (`event_type`, `sender_open_id`, `chat_id`, `chat_type`, `message_id`, `root_id`, `parent_id`, `message_type`, `text`, `received_at`, optional `attachments`) — no `messages[]` array exists |
| Adapters | `src/adapters/orca-inbound.mjs` | `formatOrcaInboundPayload(payload, context)` maps `event_type === 'im.message.receive_v1'` onto the pick fields — the existing seam a batch shape flows through unchanged |
| Atomic store discipline | `src/hitl-store.mjs:730-800`, `src/outbox-store.mjs:388-433`, `src/feed-dedup.mjs:360-440` | `mkdirSync(dir, { recursive: true, mode: 0o700 })` + `openSync(temp, 'wx', 0o600)` + write + `linkSync`/`renameSync` + mandatory post-publish re-read; `ORPHAN_TMP_MAX_AGE_MS = 600_000` orphan-temp reclamation in the outbox store |
| Secret scrubbing | `src/hitl-store.mjs:135-146` | `scrubConfiguredSecrets(value, secrets)` = `replaceConfiguredSecrets(value, secrets, REDACTED)`; the outbox store scrubs `[webhookUrl, appSecret, appId]` (`src/bridge.mjs:370-372`) — the exact triple the inbox reuses |
| Config | `src/config.mjs` (full read) | `parsePositiveInt` rejects non-integers/negatives; `0` is not producible by it (so the inbox keys need their own `0`-legal parsing); `describeConfig` is the no-secret summary surface; all opt-in keys follow the `getAny([...]).trim()` + null-when-empty pattern |
| Reply CLI | `src/reply.mjs:550-816`, `1626-1781` | `parseReplyArgs` VALUE/BOOLEAN flag sets; `assertTargetShape('message', id)` validates `om_` prefix; `main` loads config with `requireWebhook: false`, sends, then the reaction lifecycle — the natural place for the auto-ack branch and the `--ack-message-id` flag |
| Reply bin shim | `bin/agent-lark-reply.mjs` | 8 lines: `import { main } from '../src/reply.mjs'; process.exitCode = await main(...)` — no edit needed |
| Composer cap | `src/ui-composer.mjs:612-657` | see §0 — the P2 defect and its locked fix shape |
| Composer tests | `test/ui-composer.test.mjs:373-519` | the tiny-profile (`max_block_markdown: 100`) probes assert `blocks.length <= 64`, `actions` present, `validateBlocks` true — the regression floor the cleanup must keep green |
| Bridge tests | `test/bridge.test.mjs` (full read) | `makeConfig` / `makeEvent` / `makeFetch` harnesses; `startBridge` tested with FakeClient/FakeEventDispatcher/FakeWSClient — the natural harness for the inbox + sweep appended cases |
| Config tests | `test/config.test.mjs` (full read) | `tempDir(t)` + `writeEnv(dir, contents)` helpers; per-key default + fail-closed tests — the pattern the six new keys follow |
| Reply tests | `test/reply.test.mjs` (full read) | `mockClient` / `capture` harnesses; `parseReplyArgs` rejection table (`:81-108`) — `--ack-message-id` joins it |
| SDK surface | `node_modules/@larksuiteoapi/node-sdk/types/index.d.ts` | `im.message.list({ params: { container_id_type, container_id, start_time, end_time, sort_type, page_size, page_token } })` → `{ data: { has_more, page_token, items: [{ message_id, create_time, chat_id, sender, ... }] } }` — the read-only sweep cursor shape |
| Inbound text | `src/messages.mjs:129-190` | `extractMessageText(message)` → `{ messageType, text, supported, images }` — the same extraction both the WS path and the sweep path use |
| Archive capsule | `specs/archive/compositional-ui-runtime/00..05.md` | exact capsule structure, contract-spec verifier format, precision level matched |
| Verifier | `/tmp/loopx-flow-v124/lib/contract-spec.js` | `verify --contract <path> --json` returns `{ok, goal_id, story_ids, zero_story, allowed_write_scopes, allowed_write_scopes_declared, errors}` |

## 2. Phase 0 baseline (executed on the clean base commit)

Environment: macOS (darwin 24.3.0), Node.js `v26.3.0`, npm `11.16.0`,
worktree at `4f8a74bf39a3f0a5b0ebd9f9fcb0002c4b7755fc`.

| Check | Command | Observed | Verdict |
|---|---|---|---|
| Starting tree | `git status --porcelain` | clean; branch `feat/v091-reliable-inbound-spec` created from `4f8a74b` | PASS |
| Registry integrity | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` | PASS (matches the locked hash) |
| Baseline tests (UTC) | `TZ=UTC npm test` | `tests 1207`, `pass 1207`, `fail 0` | PASS (baseline floor for Slice 1) |

## 3. REQ/AC existence check

Every REQ-RID-001..REQ-RID-012 and AC-01..AC-20 named in the
03-tasks.md traceability table was checked to exist as a real heading/row in
`04-contract.md`:

- REQ headings present: REQ-RID-001..REQ-RID-012 (12 headings, no gaps);
- AC rows present: AC-01..AC-20 (20 rows, no gaps);
- zero references to REQ-RID-013+ or AC-21+ anywhere in the capsule.

## 4. Contract verifier (executed on the capsule)

```
node /tmp/loopx-flow-v124/lib/contract-spec.js verify \
  --contract specs/features/reliable-inbound-delivery/04-contract.md --json
```

Observed (the clean second run — see §8 for the final committed-tree
re-run):

```json
{"ok":true,
 "goal_id":"PENDING-GATE1-REGISTRATION",
 "story_ids":[],
 "zero_story":true,
 "allowed_write_scopes":[ <17 unique real file paths: 6 src + 4 new test +
 4 appended test + .env.example + README.md + docs/protocol.md, listed
 in §5> ],
 "allowed_write_scopes_declared":true,
 "errors":[]}
```

`ok: true`, `0 errors`, exactly **17** unique write-scope entries — every
entry a real repo-relative file path (verified programmatically: zero entries
outside `src/`, `test/`, `.env.example`, `README.md`, `docs/`). The first
verifier run leaked prose tokens (the pre-reading note and the "needs NO
edit" sentences sat inside the backtick scope list, so the verifier parsed
them as scope entries); §5 of the contract was restructured to move all
prose out of the backtick list — the second run is the clean one quoted
here and in §8.

## 5. Write-scope integrity (§5 of the contract, all real paths)

Slice 1 (17): `src/inbound-inbox.mjs` (new), `src/config.mjs`,
`src/bridge.mjs`, `src/reply.mjs`, `src/index.mjs`, `src/ui-composer.mjs`,
`test/inbound-inbox.test.mjs` (new), `test/bridge-inbox.test.mjs` (new),
`test/reply-ack.test.mjs` (new), `test/ui-composer-cap.test.mjs` (new),
`test/bridge.test.mjs`, `test/config.test.mjs`, `test/reply.test.mjs`,
`test/ui-composer.test.mjs`, `.env.example`, `README.md`,
`docs/protocol.md`.

Every path was verified to exist on disk before being written into the
contract (the four new source/test files are the Slice 1 NEW files — they do
not exist yet at base, which is expected: the contract enumerates what the
slice will CREATE, and the verifier accepts new paths). No wildcards, no
brace-expansion phantom paths. `bin/agent-lark-reply.mjs` needs no edit (thin
shim over `main`); `src/adapters/webhook.mjs` and
`src/adapters/orca-inbound.mjs` need no edit (the batch shape flows through
the existing `format(payload, context)` seam); `package.json`,
`package-lock.json`, `CHANGELOG.md`, `skills/` are out of scope.

## 6. Contract hash

```
shasum -a 256 specs/features/reliable-inbound-delivery/04-contract.md
```

Observed (recorded after the final write — the §5 restructure that
moved the pre-reading prose out of the scope list was the last content
change; the PR body quotes this hash verbatim):

```
7c331696bd85e98ab029b9dcd1312368a0da054df49e175529673852c0cc4108
```

## 7. Phase 0 diff discipline (to be re-verified on the committed tree)

- `git diff --name-only origin/main...HEAD` → EXACTLY the six files
  `specs/features/reliable-inbound-delivery/{00-context,01-decisions,02-design,03-tasks,04-contract,05-evidence}.md`.
- No `src/`, `bin/`, `test/`, `package.json`, `package-lock.json`,
  `README.md`, `CHANGELOG.md`, `skills/`, or specs-archive change.
- `MCP_SERVER_VERSION` stays `0.9.0`; `~/.loopx/registry.global.json`
  SHA-256 stays `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`.

## 8. Final committed-tree verification (executed after the final commit)

All rows below were executed on the final committed tree of
`feat/v091-reliable-inbound-spec` (head SHA recorded in the PR body).

| Check | Command | Observed | Verdict |
|---|---|---|---|
| Diff scope | `git diff --name-only origin/main...HEAD` | exactly the six capsule files | PASS |
| Tests (UTC) | `TZ=UTC npm test` | `tests 1207`, `pass 1207`, `fail 0` | PASS |
| Tests (Shanghai) | `TZ=Asia/Shanghai npm test` | `tests 1207`, `pass 1207`, `fail 0` | PASS |
| Leak scan | `npm run check:leaks` | `check:leaks passed: 208 files scanned, 202 tracked, 0 findings` | PASS |
| Packaging | `npm pack --dry-run --json` | 0 `specs/` entries | PASS |
| Doctor | `loopx-flow doctor` | exit 0 (1 environment warning: branch protection not configured on `main` — an environment property of the repo, not a capsule defect; the doctor itself exits 0) | PASS |
| Pre-review | `loopx-flow pre-review --l0-only --json` | exit 0, `ok: true`, `violations: []` | PASS |
| Registry | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` | PASS |
| Contract verifier | `contract-spec.js verify --contract …/04-contract.md --json` | `ok:true`, `0 errors`, 17 write-scope entries | PASS |
| Contract hash | `shasum -a 256 …/04-contract.md` | see §6 | PASS |
| Character hygiene | hygiene scan of the six capsule files | zero `U+FFFD`, zero raw NUL/C0/C1 control bytes other than `\n`/`\t` | PASS |

The PR body records the exact `04-contract.md` raw SHA-256 from §6's final
run. Phase 0 claims no Gate 1 / Gate 2 approval and no implementation.
