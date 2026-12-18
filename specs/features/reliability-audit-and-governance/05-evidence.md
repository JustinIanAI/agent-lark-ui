# 05 — Quality & Verification Evidence

- **Feature**: `reliability-audit-and-governance`
- **Status**: Phase 0 spec-anchor evidence captured. Audit chain heads:
  Round 1 reviewed head: `e196e14` → Round 1 revision head: `0288e90`;
  Round 2 reviewed head: `0288e90` → Round 2 revision head: `457c5a0`;
  Round 3 reviewed head: `457c5a0` → Round 3 revision head: `0738045`;
  Round 4 reviewed head: `0738045` → Round 4 revision head: `bf5f8d376445076543fe8c96fb6db92e617ca54b`.
  Round 4 revision evidence (2026-12-18) closing the last 3 exact 1-line
  fixes (B1 evidence scope list, B2 unambiguous head labels, B3 stale
  "9 existing tools" lines); no implementation exists yet,
  so all runtime evidence is the Phase 0 baseline verification of the
  six-file capsule against the shipped `v0.7.1` tree
- **Branch**: `feat/v080-reliability-audit-governance-spec`
- **Base**: `a2f70ae65bc5ec3f5db97086c500698b7e225b65` (`origin/main`,
  `v0.7.1`)
- **Date**: 2026-12-18
- **04-contract.md raw SHA-256**: recorded in §6 after the final write

This file records only commands actually executed and their observed
output. No Gate 1 or Gate 2 approval is claimed here.

## 0. Round 1 review closure (BLOCK-1..6 + NB-1..3, `#issuecomment-7841704446`)

Codex Round 1 verdict was HOLD / REQUEST CHANGES at exact head
`e196e14c8ec9a4b14144931593785a05cedf5f3f`; all mechanical checks passed
but six contract gaps blocked Gate 1. Each is closed in the revised
capsule:

| Finding | Severity | Closure in revised capsule |
|---|---|---|
| **BLOCK-1** write scope omits real integration files | Blocker | `src/bridge.mjs`, `src/reply.mjs`, `src/config.mjs` and `test/bridge.test.mjs`, `test/reply-card-consistency.test.mjs`, `test/reply.test.mjs` are now enumerated in `04-contract.md` §5 (Slice 1 gains bridge/config/reply tests; Slice 2 gains reply tests) — every file named in `01`/`02`/`03` is now in §5; `contract-spec.js verify` re-run clean |
| **BLOCK-2** single mutable file is not CAS, no lease fencing, attempts counted only on failure | Blocker | REQ-RA-001 rewritten to a versioned immutable revision-file protocol (`o-<hash>-rNNNNNN.json`, `wx` temp + `fsync` + `linkSync`, zero `renameSync`), every completion lease-fenced on `(outbox_id, lease_id, generation)` rejecting `STALE_LEASE`/`ALREADY_TERMINAL`, attempts incremented ON CLAIM (poison bound), compaction tombstone fence; S1-T3 adds the full concurrency/crash suite (dual drainer, expired-lease takeover, slow stale completion, crash at each write point, compaction fence race) |
| **BLOCK-3** delimiter-ambiguous identity; card patches collapse | Blocker | REQ-RA-003 locks canonical JSON array tuple + SHA-256 identity (`('req:foo',null)` vs `('req','foo')` never collide); card_patch uses a separate version key `['card_patch', request_id, message_id, target_state, card_revision]` so processing/resolved/applied/failed/invalidated patches never collapse |
| **BLOCK-4** metrics fields, dedup, percentile formula, corrupt lines, reconciliation, injection | Blocker | REQ-RA-005 locks the audit event top-level fields (`event_ts`, `request_id`, `subject_id`, `execution_id`, `created_at`, `resolved_at`, `reported_at`, `outcome`, `actor_hash`); REQ-RA-006 locks per-`request_id` terminal dedup (rate strictly in `[0,1]`), exact nearest-rank `S[Math.ceil(p*N)-1]` for p50/p95, mid-file corrupt-line skipping with `corrupt_lines_skipped`, `reconcileFromStore` from the authoritative store, and injection across ALL entrypoints (handler, `sendDecisionRequest`, `updateDecisionExecution`, `updateDecisionLifecycle`, CLI, MCP, bridge) with the `<storePath>.audit.jsonl` convention |
| **BLOCK-5** feed guard order, burst window, atomic reservation, warnings[] | Blocker | REQ-RA-012 locks the exact decide order (priority bypass → canonical key → cooldown → burst cap → send), separate `burstWindowMs` (>= cooldownMs), priority bypass never counting against the cap, NFC + case-sensitive canonical keys, versioned-revision CAS reservation, and `FEED_SUPPRESSED`/`FEED_COALESCED` warnings integration into `src/reply.mjs` and `src/decision-send.mjs` (S2-T4) |
| **BLOCK-6** no authorization path for template cards; supersede unspecified | Blocker | (superseded by Round 3 — the locked order below was corrected to compile → attach & validate → render → send to Feishu → persist → enforce → audit) REQ-RA-011 adds the orthogonal post-compilation attach (`sendDecisionRequest`, CLI `--allowed-approvers`, MCP `send_decision_card`) with locked order compile → attach & validate → persist → render → enforce → audit, and explicit supersede semantics (omitted on a superseding card reverts to open-chat; S2-T5 tests restricted→restricted, explicit change, and revert) |
| **NB-1** traceability + doc consistency | Non-blocking | `03-tasks.md` traceability table corrected to real REQ-RA-001..014 / AC-01..AC-23 (zero phantom AC-23..AC-25 remain as IDs — AC-23 is now the real Slice 2 verification AC); Slice 2 file count in this file matches §5 reality; ADR-RA-004 no longer groups `--outbox-drain` under read-only no-ops (it writes) |
| **NB-2** security hardening in spec | Non-blocking | `O_NOFOLLOW` + `lstatSync`/`fstatSync().isFile()` + bounded read caps specified in REQ-RA-001/005; retention & compaction policy specified (outbox 24h tombstone, audit 50 MB rotation, feed-guard revisions); `actor_hash` HMAC-SHA256 key source (`AGENT_LARK_AUDIT_SALT` or `0600` salt file) with rotation/loss behavior |
| **NB-3** REQ-RA-008 wording | Non-blocking | Tightened to "zero HITL-store / card-patch / dedupe / webhook writes; exactly one `unauthorized_attempt` audit event append" |

## 0b. Round 2 review closure (B-01..B-06 + NB-1/NB-2)

Codex Round 2 verdict was HOLD / REQUEST CHANGES at exact reviewed head
`0288e90` (Round 1 pushed to PR #17); six residual contract gaps plus two
notes remained. Each is closed in this revision:

| Finding | Severity | Closure in revised capsule |
|---|---|---|
| **B-01** Slice 1 scope omits two required test files | Blocker | `test/outbox-concurrency.test.mjs` (S1-T3, the BLOCK-2 concurrency/crash suite) and `test/config.test.mjs` (bridge/config opt-in wiring) are now enumerated in `04-contract.md` §5 Slice 1 scope; `contract-spec.js verify` re-run records the exact entry count |
| **B-02** poison bound only at `recover()`, not at `claimNext()` | Blocker | REQ-RA-001 locks the bound at BOTH recovery points: `recover()` transitions an expired-lease entry at `attempts >= max_attempts` directly to `dead_letter` (reason `max_attempts_exceeded_after_crash`, never back to `pending`), and `claimNext()` dead-letters a still-`pending` entry already at the bound BEFORE claiming (zero further delivery attempt); S1-T3 adds the 3-consecutive-crash test (claim → crash → reclaim → crash → reclaim → crash → `dead_letter`, `markFailed` never called) |
| **B-03** `closed_loop_rate` formula ambiguous; audit rotation reader order unspecified; "indefinite retention" contradicts rotation | Blocker | REQ-RA-006 / `02-design.md` §4.3 lock the exact set formula `eligible_resolved_set = { unique request_id \| decision_resolved OR post-resolution terminal }`, `resolved_count` INCLUDES requests that subsequently applied/failed, latest outcome wins per request, `null` on zero denominator, plus worked truth-table examples (`resolved→applied` = 1.0, `resolved→failed` = 1.0, duplicates = 1.0, `resolved` only = 0.0, `applied→failed` conflict = 1.0, no events = null); audit rotation is `50MB → .1 → .2` with `AuditStore.readEvents()` reading `[.2, .1, current]` strictly oldest-to-newest (`.2` oldest, `current` newest) and processing lines top-to-bottom so later-read terminal outcomes overwrite earlier ones; the "indefinite retention" contradiction is removed — retention is bounded rotation with older files pruned |
| **B-04** `<storePath>.audit.jsonl` implicit default contradicts opt-in policy | Blocker | REQ-RA-005 removes the implicit path derivation; the policy is ONE strictly opt-in rule across ALL entrypoints (`createCardActionHandler`, `sendDecisionRequest`, `updateDecisionExecution`, `updateDecisionLifecycle`, CLI, MCP, bridge): audit persists ONLY when `auditStore` / `auditPath` / `AGENT_LARK_AUDIT_PATH` is set; omitted means zero new audit files on disk |
| **B-05** priority bypass predicate narrower than the real guard | Blocker | REQ-RA-012 / `02-design.md` §2.4 restore the full 4-condition predicate `priority === 'approval' \|\| priority === 'critical' \|\| urgency === 'critical' \|\| eventType === 'approval'`; S2-T3 requires tests for EACH of the 4 inputs independently |
| **B-06** MCP schema change under-specified; execution order mismatches real `sendDecisionRequest` | Blocker | REQ-RA-011/AC-21 allow exactly ONE additive optional top-level `allowed_approvers` on `SEND_DECISION_CARD_SCHEMA` (8 frozen template schemas untouched); execution order corrected to match the real `sendDecisionRequest`: compile → attach & validate → render → send to Feishu → persist → enforce → audit |
| **NB-1** duplicate Slice 1 text; stale `renameSync` mention in `00-context.md` | Non-blocking | The duplicated Slice 1 paragraph in `00-context.md` is collapsed to one; the stale `renameSync` phrasing is corrected to "ZERO `fs.renameSync`" |
| **NB-2** evidence counts and heads stale; rotation/retention semantics undocumented | Non-blocking | Slice 1 scope count in §4 matches §5 reality (18 entries incl. the two B-01 files); this file records BOTH the prior reviewed head `0288e90` and the new head; rotation reader order and feed-guard bounded retention are documented in the closure table above |

## 0c. Round 3 review closure (BLOCK-A/B/C + 3 non-blocking notes)

Codex Round 3 confirmed B-02, B-04, B-05 closed and left only 3 doc-sync
blockers (+ 3 small notes). Each is closed in this revision:

| Finding | Severity | Closure in revised capsule |
|---|---|---|
| **BLOCK-A** evidence counts + PR body wrong; prior head misstated | Blocker | `contract-spec.js verify` re-run on the final tree records the EXACT real count: **34 unique scopes** — Slice 1 = 18, Slice 2 = 21, 5 shared (18 + 21 − 5 = 34; the verifier enumerates the union); the §4 heading now reads "Slice 2 (21)"; this file records the prior reviewed head `457c5a0674e3fa5bff15fb78c8313b99cae6b08a` accurately; the PR #17 body carries the same corrected counts and heads |
| **BLOCK-B** `02-design.md` §3.5/§3.6 stale vs contract/decisions | Blocker | §3.6 rewritten to match REQ-RA-011 verbatim: the 8 existing MCP tool schemas remain unchanged while `SEND_DECISION_CARD_SCHEMA` gains exactly ONE additive OPTIONAL top-level `allowed_approvers` property, plus the verification item asserting the 8 frozen built-in template schemas stay deep-equal (byte-identical); the locked order is now compile → attach/validate → render → Feishu send (obtain `message_id`) → persist → callback enforcement; the revision header (line 5) is Round 3 |
| **BLOCK-C** reversed "(newest first)" phrase; reader order unstated in contract | Blocker | The "(newest first)" phrase is deleted from §0b here; REQ-RA-005 now locks that `AuditStore.readEvents()` reads `[.2, .1, current]` **strictly oldest-to-newest** (`.2` oldest, `current` newest) and processes lines **top-to-bottom** so later-read terminal outcomes overwrite earlier ones for the same `request_id` |
| **(a)** revision header stale | Non-blocking | `02-design.md` line 5 now reads "Round 3 (2026-12-18) closing Codex Round 3 findings BLOCK-A/B/C + 3 non-blocking notes" |
| **(b)** feed-guard compaction unspecified | Non-blocking | `02-design.md` §2.4 + REQ-RA-012/retention lock compaction cleanly: compaction publishes revision `r(k+1)` carrying the FULL active-window snapshot (`type: 'snapshot'`) via `linkSync` CAS **before** unlinking `r1..rk`; a concurrent reservation racing compaction hits EEXIST and re-reads `r(k+1)` without ever losing active cooldown/burst state; S2-T3 adds the dual-process compaction race test |
| **(c)** stale prose counts in §5 | Non-blocking | The "four interact" prose in `04-contract.md` §5 is replaced with explicit filenames: `test/mcp-server.test.mjs` (9 → 10 tool names), `test/decision-send.test.mjs`, `test/hitl-protocol.test.mjs`, `test/reply.test.mjs` (appended cases only) |

## 1. Grounding reads (executed before writing the capsule)

| What | Command surface | Finding |
|---|---|---|
| HITL protocol | `src/hitl-protocol.mjs` | `REQUEST_FIELDS` has 16 fields, no `allowed_approvers`; `LIMITS.subjectId = 200`; `HitlProtocolError` + `validateDecisionRequest`/`assertValidDecisionRequest`/`normalizeDecisionRequest` are the validation surface |
| Store | `src/hitl-store.mjs` | lock-free v2 pattern confirmed at `#writeTempFile` (`fs.openSync(temp, 'wx', 0o600)`) + `#publishRevision` (`fs.linkSync(temp, target)`, EEXIST = conflict); `0o700` dir; `DEFAULT_PROCESSING_LEASE_MS = 120_000`; `scrubConfiguredSecrets` exported at line 135 |
| Callback | `src/hitl-callback.mjs` | `createCardActionHandler({ config, dedupe, hitlStore, forwardToWebhook, patchCard, logger, now, processingLeaseMs })`; step 1 is the global `allowlistFor(config)` check; `deliverInBackground` rolls back to `pending` on webhook failure; `safePatch` swallows patch errors |
| Bridge | `src/bridge.mjs` | constructs `HitlRequestStore({ filePath: config.hitlStorePath ?? null })` at line 309 and `createCardActionHandler` at line 357 with no outbox/audit today — BLOCK-1's premise confirmed |
| Entrypoints | `src/decision-send.mjs` | `sendDecisionRequest` (line 1150), `updateDecisionExecution` (line 834), `updateDecisionLifecycle` (line 540) — the three entrypoints REQ-RA-005 now covers for audit injection |
| Card | `src/hitl-card.mjs` | `renderDecisionCard(request, { notice })`; no authorization indicator today |
| CLI | `src/decision-send.mjs` | `parseDecisionSendArgs` with `--status` as the read-only flag pattern; `--list-templates` standalone exclusions throw `UsageError` |
| MCP | `src/mcp-server.mjs` | `MCP_SERVER_VERSION = '0.7.1'`; exactly 9 frozen tools; `get_decision_status` is the pure-read tool precedent |
| Reply | `src/reply.mjs` | `deliverReply` already returns a non-blocking `warnings[]` surface — the natural integration point for feed-guard warnings |
| Dedupe | `src/dedupe.mjs` | inbound-only TTL+LRU `DedupeCache`; zero outbound feed guard |
| Sanitizer | `src/templates/sanitize.mjs` | domain-separated free-text/URL/schema/diagnostic sanitization; configured-first secret scrubbing |
| Archive | `specs/archive/{tri-state-receipt-and-per-request-store,remaining-scene-templates}/` | exact `04-contract.md` schema: header block, `REQ-*` sections, AC matrix, `## 5. Allowed write scope` with real file paths, verification plan, dependency order, risks |
| Verifier | `/tmp/loopx-flow-v124/lib/contract-spec.js` (local `loopx-workflow v1.2.4` checkout) | `verify --contract <path> --json` returns `{ok, goal_id, story_ids, zero_story, allowed_write_scopes, allowed_write_scopes_declared, errors}` |
| New-surface check | grep over `src/`, `bin/`, `test/` | zero `outbox`/`Outbox` references; zero `computeDecisionMetrics`; zero outbound `coalesce`/`burst`/`feed` logic — all four v0.8.0 surfaces are genuinely absent at base |

## 2. Phase 0 baseline (executed on the clean base commit)

Environment: macOS (darwin 24.3.0), Node.js `v26.3.0`, npm `11.16.0`,
worktree at `a2f70ae65bc5ec3f5db97086c500698b7e225b65`.

| Check | Command | Observed | Verdict |
|---|---|---|---|
| Baseline tests (UTC) | `TZ=UTC npm test` | `tests 830`, `pass 830`, `fail 0`, exit 0 | PASS (baseline floor for Slice 1/2) |
| Registry integrity | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` | PASS (matches the locked hash) |
| Starting tree | `git status --porcelain` | clean; branch at `a2f70ae` | PASS |

## 3. Contract verifier (executed on the revised capsule)

```
node /tmp/loopx-flow-v124/lib/contract-spec.js verify \
  --contract specs/features/reliability-audit-and-governance/04-contract.md --json
```

Observed (Round 4 revision):

```json
{"ok":true,
 "goal_id":"PENDING-GATE1-REGISTRATION",
 "story_ids":[],
 "zero_story":true,
 "allowed_write_scopes":[ <34 unique real file paths: 18 Slice 1 +
 21 Slice 2, 5 shared, listed in §4> ],
 "allowed_write_scopes_declared":true,
 "errors":[]}
```

`ok: true`, `0 errors`, exactly **34** unique write-scope entries — Slice 1
= 18, Slice 2 = 21, with 5 files shared between slices (18 + 21 − 5 =
34; the verifier enumerates the union), every entry a real repo-relative
file path (verified programmatically: zero entries outside `src/`, `test/`,
`README.md`, `docs/`, `skills/`, `CHANGELOG.md`).

## 4. Write-scope integrity (revised §5, all real paths)

Slice 1 (18): `src/outbox-store.mjs`, `src/outbox-worker.mjs`,
`src/audit-metrics.mjs`, `src/hitl-callback.mjs`, `src/bridge.mjs`,
`src/decision-send.mjs`, `src/reply.mjs`, `src/config.mjs`,
`src/index.mjs`, `test/outbox-store.test.mjs`,
`test/outbox-worker.test.mjs`, `test/audit-metrics.test.mjs`,
`test/outbox-integration.test.mjs`, `test/outbox-concurrency.test.mjs`,
`test/bridge.test.mjs`, `test/config.test.mjs`,
`test/reply-card-consistency.test.mjs`, `test/decision-send.test.mjs`.

Slice 2 (21): `src/hitl-protocol.mjs`, `src/hitl-card.mjs`,
`src/hitl-callback.mjs`, `src/feed-dedup.mjs`, `src/mcp-server.mjs`,
`src/decision-send.mjs`, `src/reply.mjs`, `src/config.mjs`,
`src/index.mjs`, `README.md`, `docs/protocol.md`,
`skills/agent-lark-ui/SKILL.md`, `CHANGELOG.md`,
`test/allowed-approvers.test.mjs`, `test/authorization.test.mjs`,
`test/feed-dedup.test.mjs`, `test/hitl-protocol.test.mjs`,
`test/hitl-card.test.mjs`, `test/mcp-server.test.mjs`,
`test/skill-drift.test.mjs`, `test/reply.test.mjs`.

No wildcards, no brace-expansion phantom paths, no paths outside what
each slice will actually touch. `test/mcp-server.test.mjs` changes
intentionally (9 → 10 tool names in Slice 2); `test/decision-send.test.mjs`,
`test/hitl-protocol.test.mjs`, `test/skill-drift.test.mjs`, and
`test/reply.test.mjs` only gain appended cases.

## 5. Character hygiene (executed on the revised capsule, Round 4)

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

Observed (Round 3 revision, recorded after the final write):

```
0ddd75b0c9b290f6bec7dd539a883a373190c9309ba7c36d84408364f055c610
```

## 7. Phase 0 diff discipline (to be re-verified on the committed tree)

- `git diff --name-only origin/main...HEAD` → EXACTLY the six files
  `specs/features/reliability-audit-and-governance/{00-context,01-decisions,02-design,03-tasks,04-contract,05-evidence}.md`.
- No `src/`, `bin/`, `test/`, `package.json`, `package-lock.json`,
  `README.md`, `CHANGELOG.md`, `skills/`, or specs-archive change.
- `MCP_SERVER_VERSION` stays `0.7.1`; `~/.loopx/registry.global.json`
  SHA-256 stays `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`.

## 8. Final committed-tree verification (executed after the Round 3 revision commit)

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
| Contract hash | `shasum -a 256 specs/features/reliability-audit-and-governance/04-contract.md` | see PR body | PASS |

The PR body records the exact `04-contract.md` raw SHA-256 from §8's
final run. Phase 0 claims no Gate 1/Gate 2 approval and no implementation.
