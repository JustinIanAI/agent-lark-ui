import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import {
  ConfigError,
  DEFAULT_ACK_EMOJI,
  DEFAULT_DONE_EMOJI,
  DEFAULT_INBOUND_GC_MS,
  DEFAULT_INBOUND_SWEEP_CONCURRENCY,
  DEFAULT_OUTBOX_COMPACT_MS,
  DEFAULT_OUTBOX_CONCURRENCY,
  DEFAULT_OUTBOX_DRAIN_MS,
  DEFAULT_OUTBOX_TOMBSTONE_RETENTION_MS,
  parseAccessAndReactionConfig,
  parseCredentialsConfig,
  parseInboundInboxConfig,
  parseMediaConfig,
  parseMergeForwardConfig,
  parsePersistenceConfig,
  parseWebhookConfig,
} from '../src/config.mjs';
import {
  DEFAULT_FEISHU_API_TIMEOUT_MS,
  DEFAULT_MEDIA_STREAM_TIMEOUT_MS,
  DEFAULT_WEBHOOK_MAX_RETRIES,
  WEBHOOK_FORMATS,
} from '../src/internal/defaults.mjs';

function makeLookup(map = {}) {
  const raw = (key) => (map[key] !== undefined ? String(map[key]) : '');
  const getAny = (keys) => {
    for (const key of keys) {
      const value = raw(key);
      if (value.trim() !== '') return value;
    }
    return '';
  };
  return { raw, getAny };
}

test('internal/defaults: exports shared defaults with zero src/ imports', () => {
  const defaultsSource = fs.readFileSync(new URL('../src/internal/defaults.mjs', import.meta.url), 'utf8');
  assert.equal(/^\s*import\s+/m.test(defaultsSource), false);
  assert.equal(DEFAULT_WEBHOOK_MAX_RETRIES, 2);
  assert.deepEqual(WEBHOOK_FORMATS, ['generic', 'orca-inbound']);
  assert.equal(DEFAULT_MEDIA_STREAM_TIMEOUT_MS, 30_000);
  assert.equal(DEFAULT_FEISHU_API_TIMEOUT_MS, 15_000);
});

test('config.mjs: has zero inverted imports from webhook, media, or sdk', () => {
  const configSource = fs.readFileSync(new URL('../src/config.mjs', import.meta.url), 'utf8');
  assert.equal(configSource.includes('./adapters/webhook.mjs'), false);
  assert.equal(configSource.includes('./media.mjs'), false);
  assert.equal(configSource.includes('./sdk.mjs'), false);
});

test('config domain parsers: parseCredentialsConfig validates required credentials and timeout', () => {
  const ok = parseCredentialsConfig({
    ...makeLookup({ LARK_APP_ID: 'cli_a', LARK_APP_SECRET: 'sec_b', FEISHU_DOMAIN: 'lark' }),
    requireCredentials: true,
  });
  assert.equal(ok.appId, 'cli_a');
  assert.equal(ok.appSecret, 'sec_b');
  assert.equal(ok.feishuDomain, 'lark');
  assert.equal(ok.feishuApiTimeoutMs, DEFAULT_FEISHU_API_TIMEOUT_MS);

  assert.throws(
    () => parseCredentialsConfig({ ...makeLookup({}), requireCredentials: true }),
    (err) => err instanceof ConfigError,
  );
  const optional = parseCredentialsConfig({ ...makeLookup({}), requireCredentials: false });
  assert.equal(optional.appId, '');
});

test('config domain parsers: parseWebhookConfig handles localHitl, URL validation, and format', () => {
  const local = parseWebhookConfig({
    ...makeLookup({ AGENT_HITL_LOCAL_ONLY: 'true' }),
    requireWebhook: true,
  });
  assert.equal(local.localHitl, true);
  assert.equal(local.webhookUrl, '');
  assert.equal(local.webhookFormat, 'generic');
  assert.equal(local.webhookMaxRetries, DEFAULT_WEBHOOK_MAX_RETRIES);

  assert.throws(
    () =>
      parseWebhookConfig({
        ...makeLookup({ AGENT_WEBHOOK_URL: 'ftp://example.com/hook' }),
        requireWebhook: true,
      }),
    (err) => err instanceof ConfigError,
  );

  assert.throws(
    () =>
      parseWebhookConfig({
        ...makeLookup({ AGENT_WEBHOOK_URL: 'https://example.com/hook', AGENT_WEBHOOK_FORMAT: 'unknown' }),
        requireWebhook: true,
      }),
    (err) => err instanceof ConfigError,
  );
});

test('config domain parsers: access, persistence, media, mergeForward, and inbound defaults', () => {
  const access = parseAccessAndReactionConfig(
    makeLookup({ ALLOWED_OPEN_IDS: 'ou_1,ou_2', FEISHU_CHAT_ID: 'oc_chat1' }),
  );
  assert.deepEqual(access.allowedOpenIds, ['ou_1', 'ou_2']);
  assert.deepEqual(access.allowedSenderOpenIds, ['ou_1', 'ou_2']);
  assert.equal(access.ackEmoji, DEFAULT_ACK_EMOJI);
  assert.equal(access.doneEmoji, DEFAULT_DONE_EMOJI);
  assert.equal(access.defaultChatId, 'oc_chat1');

  const persistence = parsePersistenceConfig({
    ...makeLookup({}),
    packageRoot: '/tmp/pkg',
    cwd: '/tmp/cwd',
  });
  assert.equal(persistence.outboxPath, null);
  assert.equal(persistence.outboxDrainMs, DEFAULT_OUTBOX_DRAIN_MS);
  assert.equal(persistence.outboxCompactMs, DEFAULT_OUTBOX_COMPACT_MS);
  assert.equal(persistence.outboxConcurrency, DEFAULT_OUTBOX_CONCURRENCY);
  assert.equal(persistence.outboxTombstoneRetentionMs, DEFAULT_OUTBOX_TOMBSTONE_RETENTION_MS);

  const media = parseMediaConfig({ ...makeLookup({}), packageRoot: '/tmp/pkg' });
  assert.equal(media.mediaEnabled, true);
  assert.equal(media.mediaStreamTimeoutMs, DEFAULT_MEDIA_STREAM_TIMEOUT_MS);

  const mf = parseMergeForwardConfig(makeLookup({}));
  assert.equal(mf.mergeForwardMaxDepth, 3);
  assert.equal(mf.mergeForwardMaxMessages, 50);

  const inboundDisabled = parseInboundInboxConfig(makeLookup({}));
  assert.equal(inboundDisabled.inboundInboxDir, null);
  assert.equal(inboundDisabled.inboundCoalesceMs, null);

  const inboundEnabled = parseInboundInboxConfig(makeLookup({ AGENT_LARK_INBOUND_INBOX_DIR: '/tmp/inbox' }));
  assert.equal(inboundEnabled.inboundInboxDir, '/tmp/inbox');
  assert.equal(inboundEnabled.inboundGcMs, DEFAULT_INBOUND_GC_MS);
  assert.equal(inboundEnabled.inboundSweepConcurrency, DEFAULT_INBOUND_SWEEP_CONCURRENCY);
});

test('config defaults parity: internal/defaults.mjs matches standalone sdk.mjs constant', async () => {
  const sdk = await import('../src/sdk.mjs');
  const defaults = await import('../src/internal/defaults.mjs');
  assert.equal(sdk.DEFAULT_FEISHU_API_TIMEOUT_MS, defaults.DEFAULT_FEISHU_API_TIMEOUT_MS);
});
