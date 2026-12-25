# Repository Agent & Local Verification Guide

This file documents the local verification commands and repository guardrails for `agent-lark-ui` so contributors and coding agents run the exact same checks executed by `.github/workflows/ci.yml`.

## Prerequisites

- **Node.js**: `>=22.0.0` (CI tests Node.js `22` and `24`).
- **Dependencies**: Install deterministically from `package-lock.json` before running tests or checks:

```bash
npm ci
```

## Local Verification Commands (CI Parity)

### Tier 1 — Fast Local Checks (PR & `main` CI)

Run these commands from the repository root before opening or updating a pull request. Every command matches a step in `.github/workflows/ci.yml` and must exit `0`:

```bash
# Static checks (CI job: static-checks, Node.js 22)
npm run typecheck
npm run lint
npm run build

# Local auto-formatting (writes Biome formatting fixes)
npm run format

# Test suite (CI job: test, Node.js 22 & 24)
npm test
```

#### What Each Command Runs

- `npm run typecheck` — runs `tsc --noEmit` (TypeScript JSDoc type checking via `tsconfig.json` across `src/`, `bin/`, `scripts/`, and `test/`) and `npm run check:arch` (`scripts/check-arch.mjs`) to verify zero circular dependencies and one-way layering boundaries across `src/**/*.mjs`.
- `npm run lint` — runs `biome check` (strict linting and formatting checks via `biome.json` across `src/`, `bin/`, `scripts/`, and `test/`), `npm run check:leaks`, `npm run check:docs-onboarding`, and `npm run check:links`.
- `npm run format` — runs `biome format --write` to auto-format `.mjs` modules in `src/`, `bin/`, `scripts/`, and `test/`.
- `npm run build` — runs `npm run check:version` and `npm run check:tarball` (`scripts/tarball-hygiene-guard.mjs`) to validate version consistency and npm tarball hygiene.
- `npm test` — runs `node --test test/*.test.mjs`.

### Tier 2 — Offline Release Gate (`main` & Manual Dispatch CI)

Run the end-to-end offline release gate (`static`, `c1`–`c7`, `c10`, with `c8` skipped when Codex CLI is not installed):

```bash
# Offline release gate (CI job: release-gate, Node.js 22)
npm run gate:release -- --stage all-offline --codex-mode skip --report /tmp/release-gate-report.json
```

Requirements when running the release gate:
- Start from a **clean git worktree** (`git status --porcelain` must be empty); otherwise stage `c10` fails with `C10_WORKTREE_DIRTY`.
- Write `--report` to a path **outside** the tracked repository tree (for example `/tmp/release-gate-report.json`) so the report file itself does not dirty the git worktree.
- Pass `--codex-mode skip` on standard runners or local environments without Codex CLI installed.
- Automated npm registry publishing and owner sign-off evidence (`c9 --final`) remain manual.

## Guardrails

- Do not modify `package.json` `scripts`, `files`, `exports`, `bin`, `dependencies`, or `devDependencies` unless intentionally updating the corresponding expectations in `scripts/tarball-hygiene-guard.mjs`.
- Keep `.github/` workflow files, `AGENTS.md`, `biome.json`, and `tsconfig.json` outside the npm package `files` allowlist so `npm run check:tarball` remains green.
- Do not weaken, skip, or ignore non-zero exit codes from any verification script.
