import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { UsageError as CliHelpersUsageError } from '../src/cli-helpers.mjs';
import { UsageError as InternalUsageError } from '../src/internal/errors.mjs';
import { UsageError as ReplyCliUsageError } from '../src/reply-cli.mjs';
import {
  ReplyError as FacadeReplyError,
  UsageError as FacadeUsageError,
  buildReplyPayloads,
} from '../src/reply-delivery.mjs';
import { ReplyError as ReplyReplyError, UsageError as ReplyUsageError } from '../src/reply.mjs';
import { buildPureReplyPayloads } from '../src/reply/card-builder.mjs';
import { ReplyError as LeafReplyError } from '../src/reply/errors.mjs';
import {
  FALLBACK_CARD_TITLE,
  deriveFallbackCardTitle,
  needsFallbackDefaultTitle,
  resolveCardHeader,
} from '../src/reply/markdown.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('pure src/reply/ rendering modules contain zero node:fs, src/config.mjs, or src/cli-helpers.mjs imports', () => {
  const pureFiles = ['src/reply/errors.mjs', 'src/reply/markdown.mjs', 'src/reply/card-builder.mjs'];
  for (const rel of pureFiles) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /from\s+['"]node:fs['"]/, `${rel} must not import node:fs`);
    assert.doesNotMatch(src, /from\s+['"][^'"]*config\.mjs['"]/, `${rel} must not import src/config.mjs`);
    assert.doesNotMatch(src, /from\s+['"][^'"]*cli-helpers\.mjs['"]/, `${rel} must not import src/cli-helpers.mjs`);
  }
});

test('UsageError and ReplyError identity is preserved across leaf, facade, reply, and CLI modules', () => {
  assert.equal(CliHelpersUsageError, InternalUsageError);
  assert.equal(FacadeUsageError, InternalUsageError);
  assert.equal(ReplyUsageError, InternalUsageError);
  assert.equal(ReplyCliUsageError, InternalUsageError);

  assert.equal(FacadeReplyError, LeafReplyError);
  assert.equal(ReplyReplyError, LeafReplyError);
});

test('deriveFallbackCardTitle and resolveCardHeader use injected defaultTitle without touching disk', () => {
  const codeOnly = '```js\nconsole.log(1);\n```';
  assert.equal(needsFallbackDefaultTitle(codeOnly), true);
  assert.equal(deriveFallbackCardTitle(codeOnly, { defaultTitle: '部署播报' }), '部署播报');
  assert.equal(deriveFallbackCardTitle(codeOnly, { defaultTitle: 'bad\u0007title' }), FALLBACK_CARD_TITLE);
  assert.equal(deriveFallbackCardTitle(codeOnly), FALLBACK_CARD_TITLE);

  const resolved = resolveCardHeader(codeOnly, { defaultTitle: '构建通知' });
  assert.equal(resolved.headerSource, 'fallback');
  assert.equal(resolved.title, '构建通知');
  assert.equal(resolved.warnings.length, 1);
  assert.equal(resolved.warnings[0].code, 'IMPLICIT_TITLE_FALLBACK');
});

test('buildPureReplyPayloads renders Card 2.0 with injected defaultTitle and preserves strict/noHeader contracts', () => {
  const payloads = buildPureReplyPayloads({
    text: '```\n# not a heading\n```',
    format: 'card',
    defaultTitle: '纯渲染标题',
  });
  assert.equal(payloads.length, 1);
  const card = JSON.parse(payloads[0].content);
  assert.equal(card.schema, '2.0');
  assert.equal(card.header.title.content, '纯渲染标题');
  assert.equal(payloads.warnings?.[0]?.code, 'IMPLICIT_TITLE_FALLBACK');

  assert.throws(
    () =>
      buildPureReplyPayloads({
        text: 'plain body',
        format: 'card',
        strict: true,
        defaultTitle: 'IgnoredInStrict',
      }),
    (err) => err instanceof InternalUsageError && /MISSING_CARD_TITLE/.test(err.message),
  );
});

test('buildReplyPayloads honors explicit defaultTitle over env/envFile lookup', () => {
  const payloads = buildReplyPayloads({
    text: '```\ncode\n```',
    format: 'card',
    defaultTitle: '显式注入',
    env: { AGENT_LARK_DEFAULT_TITLE: '环境变量标题' },
  });
  const card = JSON.parse(payloads[0].content);
  assert.equal(card.header.title.content, '显式注入');
});

test('resolveCardHeader emits TITLE_HEADING_MISMATCH and MULTIPLE_H1_HEADINGS accurately without mutating body', () => {
  // Explicit title mismatching leading H2 -> TITLE_HEADING_MISMATCH only, body untouched
  const h2Mismatch = resolveCardHeader('## Actual\n\nbody', { title: 'Explicit' });
  assert.equal(h2Mismatch.title, 'Explicit');
  assert.equal(h2Mismatch.text, '## Actual\n\nbody');
  assert.deepEqual(
    h2Mismatch.warnings.map((w) => w.code),
    ['TITLE_HEADING_MISMATCH'],
  );

  // Explicit title mismatching leading H1 -> TITLE_HEADING_MISMATCH + MULTIPLE_H1_HEADINGS, body untouched
  const h1Mismatch = resolveCardHeader('# Actual\n\nbody', { title: 'Explicit' });
  assert.equal(h1Mismatch.title, 'Explicit');
  assert.equal(h1Mismatch.text, '# Actual\n\nbody');
  assert.deepEqual(
    h1Mismatch.warnings.map((w) => w.code),
    ['TITLE_HEADING_MISMATCH', 'MULTIPLE_H1_HEADINGS'],
  );

  // Promoted H2 with residual H1 in body -> MULTIPLE_H1_HEADINGS
  const promotedH2ResidualH1 = resolveCardHeader('## Lead\n\nbody\n\n# Residual', {});
  assert.equal(promotedH2ResidualH1.title, 'Lead');
  assert.equal(promotedH2ResidualH1.text, 'body\n\n# Residual');
  assert.deepEqual(
    promotedH2ResidualH1.warnings.map((w) => w.code),
    ['MULTIPLE_H1_HEADINGS'],
  );

  // Fallback title with residual H1 in body -> IMPLICIT_TITLE_FALLBACK + MULTIPLE_H1_HEADINGS
  const fallbackResidualH1 = resolveCardHeader('Intro prose\n\n# Residual', {});
  assert.equal(fallbackResidualH1.headerSource, 'fallback');
  assert.equal(fallbackResidualH1.text, 'Intro prose\n\n# Residual');
  assert.deepEqual(
    fallbackResidualH1.warnings.map((w) => w.code),
    ['IMPLICIT_TITLE_FALLBACK', 'MULTIPLE_H1_HEADINGS'],
  );

  // Single H1 with --no-header -> zero warnings; two H1s with --no-header -> MULTIPLE_H1_HEADINGS
  assert.deepEqual(resolveCardHeader('# Solo\n\nbody', { noHeader: true }).warnings, []);
  assert.deepEqual(
    resolveCardHeader('# One\n\nbody\n\n# Two', { noHeader: true }).warnings.map((w) => w.code),
    ['MULTIPLE_H1_HEADINGS'],
  );

  // Fenced headings (backticks, tildes, and unclosed fence at EOF) -> zero false positives
  const unclosedFence = resolveCardHeader('# Title\n\n```\n# Inside unclosed fence', {});
  assert.equal(unclosedFence.title, 'Title');
  assert.deepEqual(unclosedFence.warnings, []);

  // Heading-only input (promoted or matching explicit title) -> zero false positives
  assert.deepEqual(resolveCardHeader('# Only Heading', {}).warnings, []);
  assert.deepEqual(resolveCardHeader('# Only Heading', { title: 'Only Heading' }).warnings, []);
});
