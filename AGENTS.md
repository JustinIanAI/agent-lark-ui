# Repository Agent & Local Verification Guide

This file documents the local verification commands and repository guardrails for `agent-lark-ui` so contributors and coding agents run the exact same checks executed by `.github/workflows/ci.yml`.

## Prerequisites

- **Node.js**: `>=22.0.0` (CI tests Node.js `22`, `24`, and `26`).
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

# Test suite & offline release gate (CI job: test, Node.js 22, 24 & 26)
npm test
npm run gate:release -- --stage c4,c5,c6,c7,c10,release-docs --offline
```

#### What Each Command Runs

- `npm run typecheck` — runs `tsc --noEmit` (TypeScript JSDoc type checking via `tsconfig.json` across `src/`, `bin/`, `scripts/`, and `test/`) and `npm run check:arch` (`scripts/check-arch.mjs`) to verify zero circular dependencies and one-way layering boundaries across `src/**/*.mjs`.
- `npm run lint` — runs `biome check --error-on-warnings` (strict linting and formatting checks via `biome.json` across `src/`, `bin/`, `scripts/`, and `test/`), `npm run check:leaks`, `npm run check:docs-onboarding`, and `npm run check:links`.
- `npm run format` — runs `biome format --write` to auto-format `.mjs` modules in `src/`, `bin/`, `scripts/`, and `test/` as well as `.cjs` scripts under `scripts/`.
- `npm run build` — runs `npm run check:version && npm run check:tarball` (`scripts/tarball-hygiene-guard.mjs`) to validate version consistency and npm tarball hygiene.
- `npm test` — runs `node --test test/*.test.mjs`.
- `npm run gate:release -- --stage c4,c5,c6,c7,c10,release-docs --offline` — runs the runtime offline release-gate stages (clean offline network-blocked tarball install, offline smoke, CLI onboarding, MCP stdio E2E, host-pollution guard self-test, and release-docs checks) without repeating the static guards already owned by `static-checks`. Stages `c8` (Codex CLI) and `c9` (live Feishu tenant sign-off) remain outside the `test` matrix and run in `release-gate` on `main` / `workflow_dispatch`. Note: when `c10` runs alongside other stages, the git worktree must be clean; to test `c10` or `c4` individually on a dirty worktree, run `npm run gate:release -- --stage c10` or `npm run gate:release -- --stage c4 --offline`.

### Tier 2 — Offline Release Gate (`main`, Tag Release & Manual Dispatch CI)

`npm run gate:release` runs `node scripts/release-gate/run-gate.mjs` for staged offline and release-readiness verification (pass flags after `--`, e.g. `--json`). Run the end-to-end offline release gate (`static`, `unit-tests`, `c1`–`c7`, `c10`, and `release-docs`, with deterministic offline `c4` and `c8` skipped when Codex CLI is not installed):

```bash
# Offline release gate + release-docs (release.yml job: release-gate, Node.js 22)
npm run gate:release -- --stage all-offline,release-docs --codex-mode skip --report /tmp/release-gate-report.json

# Offline release gate (ci.yml job: release-gate, Node.js 22; runs after static-checks and test)
npm run gate:release -- --stage c8,c9,c10 --codex-mode skip --report /tmp/release-gate-report.json
```

In `.github/workflows/release.yml`, the dedicated read-only `release-gate` job (`permissions: { contents: read }`, `fetch-depth: 0`) runs `npm run gate:release -- --stage all-offline,release-docs --codex-mode skip --report "${{ runner.temp }}/release-gate-report.json"` in parallel with `verify-and-pack` before `attest` and `publish-npm`, and uploads the JSON report artifact (`release-gate-report-<run_id>-<run_attempt>`) with `if: always()`.

Requirements when running the release gate:
- Start from a **clean git worktree** (`git status --porcelain` must be empty); otherwise stage `c10` fails with `C10_WORKTREE_DIRTY`.
- Use a **full git history with tags** (not a shallow clone; in CI configure `fetch-depth: 0` and `fetch-tags: true`) so post-release `c9` detection can resolve `refs/tags/v<version>` and commit ancestry.
- Write `--report` to a path **outside** the tracked repository tree (for example `/tmp/release-gate-report.json`) so the report file itself does not dirty the git worktree.
- Pass `--codex-mode skip` on standard runners or local environments without Codex CLI installed.
- Automated npm registry publishing and owner sign-off evidence (`c9 --final`) remain manual.

### Individual Guard Scripts

You can also run any individual guard script directly:

- `npm run check:leaks` (`scripts/check-leaks.mjs`) — scans tracked and untracked files for forbidden secret patterns, real IDs, local home paths, and tracked `.env` or `.runtime/` files.
- `npm run check:docs-onboarding` (`scripts/user-docs-onboarding-guard.mjs`) — validates the user onboarding documentation contract across `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`, and permission templates.
- `npm run check:links` (`scripts/docs-link-guard.mjs`) — checks relative Markdown links across `README.md`, `docs/`, and `skills/**/SKILL.md` and rejects banned internal vocabulary.
- `npm run check:arch` (`scripts/check-arch.mjs`) — enforces zero circular dependencies and one-way architectural layering across `src/**/*.mjs`.
- `npm run check:version` (`scripts/version-consistency-guard.mjs`) — verifies version consistency across `package.json`, docs, CLI `--version` outputs, and MCP server metadata.
- `npm run check:tarball` (`scripts/tarball-hygiene-guard.mjs`) — validates `package.json` metadata/allowlists, packed file list, size limits, and tarball content hygiene.

## Local Git Hooks (Pre-Commit)

Running `npm install` or `npm ci` in a Git checkout executes the `prepare` lifecycle script (`node scripts/install-git-hooks.mjs`), which sets `git config --local core.hooksPath .githooks` automatically unless a custom `core.hooksPath` is already configured.

- Every `git commit` runs `.githooks/pre-commit`, which executes `npm run lint` and `npm run typecheck` in strict mode (`set -eu`) and aborts the commit immediately on any non-zero exit code.
- If you need to re-register the hook manually (for example, after clearing `core.hooksPath`), run:

```bash
node scripts/install-git-hooks.mjs
```

- Published npm packages and environments without `.git` skip hook registration cleanly with exit code `0`.

## Related Documentation

- `docs/AGENT-ONBOARDING.md` — targets end users configuring `agent-lark-ui` with Feishu/Lark credentials (not contributor verification).
- `docs/release-process.md` — documents the release-gate stages (`static`, `c1`–`c10`, `release-docs`, `all-offline`, `all`), exact-HEAD release sequence, and publish checklist.

## Guardrails

- Do not modify `package.json` `scripts`, `files`, `exports`, `bin`, `dependencies`, or `devDependencies` unless intentionally updating the corresponding expectations in `scripts/tarball-hygiene-guard.mjs`.
- Keep `.githooks/`, `scripts/install-git-hooks.mjs`, `.github/` workflow files, `AGENTS.md`, `biome.json`, and `tsconfig.json` outside the npm package `files` allowlist so `npm run check:tarball` remains green.
- Do not weaken, skip, or ignore non-zero exit codes from any verification script or pre-commit hook.
