# 05 — Quality & Verification Evidence

- **Feature**: `reliability-audit-and-governance`
- **Status**: Phase 0 spec-anchor evidence captured (spec-only capsule; no
  implementation exists yet, so all runtime evidence below is the Phase 0
  baseline verification of the six-file capsule against the shipped
  `v0.7.1` tree)
- **Branch**: `feat/v080-reliability-audit-governance-spec`
- **Base**: `a2f70ae65bc5ec3f5db97086c500698b7e225b65` (`origin/main`,
  `v0.7.1`)
- **Date**: 2026-12-18
- **04-contract.md raw SHA-256**: recorded in §6 after the final write

This file records only commands actually executed and their observed
output. No Gate 1 or Gate 2 approval is claimed here.

## 1. Grounding reads (executed before writing the capsule)

| What | Command surface | Finding |
|---|---|---|
| HITL protocol | `src/hitl-protocol.mjs` | `REQUEST_FIELDS` has 16 fields, no `allowed_approvers`; `LIMITS.subjectId = 200`; `HitlProtocolError` + `validateDecisionRequest`/`assertValidDecisionRequest`/`normalizeDecisionRequest` are the validation surface |
| Store | `src/hitl-store.mjs` | lock-free pattern confirmed at `#writeTempFile` (`fs.openSync(temp, 'wx', 0o600)`) + `#publishRevision` (`fs.linkSync(temp, target)`, EEXIST = conflict); `0o700` dir via `#ensureStoreDir`; `DEFAULT_PROCESSING_LEASE_MS = 120_000`; `scrubConfiguredSecrets` exported at line 135 |
| Callback | `src/hitl-callback.mjs` | `createCardActionHandler({ config, dedupe, hitlStore, forwardToWebhook, patchCard, logger, now, processingLeaseMs })`; step 1 is the global `allowlistFor(config)` check; `deliverInBackground` rolls back to `pending` on webhook failure and repaints a retry card; `safePatch` swallows patch errors |
| Card | `src/hitl-card.mjs` | `renderDecisionCard(request, { notice })`; no authorization indicator today |
| CLI | `src/decision-send.mjs` | `parseDecisionSendArgs` with `--status` as the read-only flag pattern; `--list-templates` standalone exclusions throw `UsageError` |
| MCP | `src/mcp-server.mjs` | `MCP_SERVER_VERSION = '0.7.1'`; exactly 9 frozen tools; `get_decision_status` is the pure-read tool precedent |
| Dedupe | `src/dedupe.mjs` | inbound-only TTL+LRU `DedupeCache`; zero outbound feed guard |
| Sanitizer | `src/templates/sanitize.mjs` | domain-separated free-text/URL/schema/diagnostic sanitization; configured-first secret scrubbing |
| Archive | `specs/archive/{tri-state-receipt-and-per-request-store,remaining-scene-templates}/` | exact `04-contract.md` schema: `Contract-Status`/`LoopX Goal`/`Base Commit` header block, `REQ-*` sections, AC matrix table, `## 5. Allowed write scope` with real file paths, verification plan, dependency order, risks |
| Verifier | `/tmp/loopx-flow-v124/lib/contract-spec.js` (local `loopx-workflow v1.2.4` checkout) | `verify --contract <path> --json` returns `{ok, goal_id, story_ids, zero_story, allowed_write_scopes, allowed_write_scopes_declared, errors}` |
| New-surface check | grep over `src/`, `bin/`, `test/` | zero `outbox`/`Outbox` references; zero `computeDecisionMetrics`; zero outbound `coalesce`/`burst`/`feed` logic — all four v0.8.0 surfaces are genuinely absent at base |

## 2. Phase 0 baseline (executed on the clean base commit)

Environment: macOS (darwin 24.3.0), Node.js `v26.3.0`, npm `11.16.0`,
worktree at `a2f70ae65bc5ec3f5db97086c500698b7e225b65`.

| Check | Command | Observed | Verdict |
|---|---|---|---|
| Baseline tests (UTC) | `TZ=UTC npm test` | `tests 830`, `pass 830`, `fail 0`, exit 0 | PASS (baseline floor for Slice 1/2) |
| Registry integrity | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` | PASS (matches the locked hash) |
| Starting tree | `git status --porcelain` | clean; branch `JustinIanAI/spec-anchor-v0-8` at `a2f70ae` | PASS |

## 3. Contract verifier (executed on the final capsule)

```
node /tmp/loopx-flow-v124/lib/contract-spec.js verify \
  --contract specs/features/reliability-audit-and-governance/04-contract.md --json
```

Observed:

```json
{"ok":true,
 "goal_id":"PENDING-GATE1-REGISTRATION",
 "story_ids":[],
 "zero_story":true,
 "allowed_write_scopes":[ <26 real file paths, listed in §4> ],
 "allowed_write_scopes_declared":true,
 "errors":[]}
```

`ok: true`, `0 errors`, every write-scope entry is a real repo-relative
file path (verified programmatically: zero entries outside
`src/`, `test/`, `README.md`, `docs/`, `skills/`, `CHANGELOG.md`).

## 4. Write-scope integrity (26 entries, all real paths)

Slice 1 (11): `src/outbox-store.mjs`, `src/outbox-worker.mjs`,
`src/audit-metrics.mjs`, `src/hitl-callback.mjs`, `src/decision-send.mjs`,
`src/index.mjs`, `test/outbox-store.test.mjs`,
`test/outbox-worker.test.mjs`, `test/audit-metrics.test.mjs`,
`test/outbox-integration.test.mjs`, `test/decision-send.test.mjs`.

Slice 2 (15): `src/hitl-protocol.mjs`, `src/hitl-card.mjs`,
`src/hitl-callback.mjs`, `src/feed-dedup.mjs`, `src/mcp-server.mjs`,
`src/decision-send.mjs`, `src/index.mjs`, `README.md`,
`docs/protocol.md`, `skills/agent-lark-ui/SKILL.md`, `CHANGELOG.md`,
`test/allowed-approvers.test.mjs`, `test/authorization.test.mjs`,
`test/feed-dedup.test.mjs`, `test/hitl-protocol.test.mjs`,
`test/hitl-card.test.mjs`, `test/mcp-server.test.mjs`,
`test/skill-drift.test.mjs`.

No wildcards, no brace-expansion phantom paths, no paths outside what
each slice will actually touch. Two existing test files intentionally
change expectations (`test/mcp-server.test.mjs` 9 → 10 tool names in
Slice 2; `test/decision-send.test.mjs` / `test/hitl-protocol.test.mjs`
only gain appended cases); `test/security-external-template.test.mjs`
asserts `MCP_SERVER_VERSION === '0.7.1'` and the package version, which
the slices must not bump, so it needs no change.

## 5. Character hygiene (executed on the final capsule)

```
node -e "const fs=require('node:fs');const p='specs/features/reliability-audit-and-governance/';
for(const f of fs.readdirSync(p).filter(x=>x.endsWith('.md'))){
  const t=fs.readFileSync(p+f,'utf8');const bad=[];
  for(let i=0;i<t.length;i++){
    const c=t.codePointAt(i);
    if(c===0xffa7||((c<0x20&&c!==0x09&&c!==0x0a)||(c>=0x7f&&c<=0x9f)))bad.push('U+'+c.toString(16).toUpperCase()+'@'+i);
  }
  console.log(f, bad.length?'FAIL':'PASS');
}" 2>&1 || true
```

Observed: all six capsule files PASS — zero `U+FFA7` and zero raw
NUL/C0/C1 control bytes other than `\n`/`\t`.

## 6. Contract hash

```
shasum -a 256 specs/features/reliability-audit-and-governance/04-contract.md
```

Observed:

```
17f7bcf6a6e5282282ffd43c6567c923afdb20204ab77a3ac446897f6db60902
```

## 7. Phase 0 diff discipline (to be re-verified on the committed tree)

- `git diff --name-only origin/main...HEAD` → EXACTLY the six files
  `specs/features/reliability-audit-and-governance/{00-context,01-decisions,02-design,03-tasks,04-contract,05-evidence}.md`.
- No `src/`, `bin/`, `test/`, `package.json`, `package-lock.json`,
  `README.md`, `CHANGELOG.md`, `skills/`, or specs-archive change.
- `MCP_SERVER_VERSION` stays `0.7.1`; `~/.loopx/registry.global.json`
  SHA-256 stays `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`.

## 8. Final committed-tree verification (executed after the evidence commit)

| Check | Command | Observed | Verdict |
|---|---|---|---|
| Diff scope | `git diff --name-only origin/main...HEAD` | exactly the six capsule files | PASS |
| Tests (UTC) | `TZ=UTC npm test` | `tests 830`, `pass 830`, `fail 0` | PASS |
| Tests (Shanghai) | `TZ=Asia/Shanghai npm test` | `tests 830`, `pass 830`, `fail 0` | PASS |
| Leak scan | `npm run check:leaks` | 0 findings | PASS |
| Packaging | `npm pack --dry-run --json` | 0 `specs/` entries | PASS |
| Doctor | `loopx-flow doctor` | exit 0 | PASS |
| Pre-review | `loopx-flow pre-review --l0-only --json` | exit 0, `ok:true`, `violations:[]` | PASS |
| Registry | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` | PASS |
| Contract hash | `shasum -a 256 specs/features/reliability-audit-and-governance/04-contract.md` | `17f7bcf6a6e5282282ffd43c6567c923afdb20204ab77a3ac446897f6db60902` | PASS |

The PR body records the exact `04-contract.md` raw SHA-256 from §8's
final run. Phase 0 claims no Gate 1/Gate 2 approval and no implementation.
