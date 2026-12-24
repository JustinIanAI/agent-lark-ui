# AGENTS.md

Repository instructions for contributors and coding agents working on `agent-lark-ui`.

## Runtime & Dependencies

- Supported Node.js runtime: `>=22.0.0` (CI tests Node.js `22` and `24`).
- Install dependencies cleanly with `npm ci`.
- Do not modify `package.json` `scripts`, `files`, `exports`, `bin`, or `dependencies` unless explicitly required and coordinated with `scripts/tarball-hygiene-guard.mjs`, which enforces strict manifest invariants.

## Verification Tiers

### Tier 1 — Fast Local Checks (PR CI)

Run these commands on every change before committing or opening a pull request:

```sh
npm run typecheck
npm run lint
npm run build
npm test
```

What each command checks:
- `npm run typecheck`: Architecture and layering boundary guard (`npm run check:arch`).
- `npm run lint`: Secret/host leak scan, onboarding documentation guard, and docs link guard (`check:leaks`, `check:docs-onboarding`, `check:links`).
- `npm run build`: Version consistency and npm tarball hygiene guard (`check:version`, `check:tarball`).
- `npm test`: Full Node.js unit and integration test suite (`node --test test/*.test.mjs`).

### Tier 2 — Offline Release Gate (`main` & Manual Dispatch CI)

Run the end-to-end offline release gate (`static`, `c1`–`c7`, `c10`, with `c8` skipped when Codex CLI is not installed):

```sh
npm run gate:release -- --stage all-offline --codex-mode skip --report /tmp/release-gate-report.json
```

Requirements when running the release gate:
- Start from a **clean git worktree** (`git status --porcelain` must be empty); otherwise stage `c10` fails with `C10_WORKTREE_DIRTY`.
- Write `--report` to a path **outside** the tracked repository tree (for example `/tmp/release-gate-report.json`) so the report file itself does not dirty the git worktree.
- Pass `--codex-mode skip` on standard runners or local environments without Codex CLI installed.
- Automated npm registry publishing and owner sign-off evidence (`c9 --final`) remain manual.
