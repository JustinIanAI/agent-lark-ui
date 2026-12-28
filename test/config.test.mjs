import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ConfigError,
  DEFAULT_ACK_EMOJI,
  DEFAULT_DONE_EMOJI,
  describeConfig,
  loadConfig,
  parseEnvFile,
  redactUrl,
  resolveEnvFilePath,
} from '../src/config.mjs';
import { createConfiguredInbox } from '../src/inbox-consumer.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeEnv(dir, contents) {
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, contents, 'utf8');
  return file;
}

const BASE_ENV = `LARK_APP_ID=cli_test_app
LARK_APP_SECRET=super-secret-value
AGENT_WEBHOOK_URL=https://agent.example.com/api/hooks/lark/very-secret-token
`;

test('parseEnvFile handles comments, quotes, export and CRLF', () => {
  const parsed = parseEnvFile(
    [
      '# comment',
      '',
      'export LARK_APP_ID=cli_123',
      'LARK_APP_SECRET="line1\\nline2"',
      "AGENT_ACK_EMOJI='OK'",
      'LOG_LEVEL=warn # inline comment',
      'INVALID LINE',
      '1BAD=value',
    ].join('\r\n'),
  );

  assert.equal(parsed.LARK_APP_ID, 'cli_123');
  assert.equal(parsed.LARK_APP_SECRET, 'line1\nline2');
  assert.equal(parsed.AGENT_ACK_EMOJI, 'OK');
  assert.equal(parsed.LOG_LEVEL, 'warn');
  assert.equal(parsed['INVALID LINE'], undefined);
  assert.equal(parsed['1BAD'], undefined);
});

test('parseEnvFile keeps # inside quoted values', () => {
  const parsed = parseEnvFile('A="value # not a comment"\nB=value#part\n');
  assert.equal(parsed.A, 'value # not a comment');
  assert.equal(parsed.B, 'value#part');
});

test('resolveEnvFilePath prefers explicit path and rejects missing explicit file', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, BASE_ENV);

  assert.equal(resolveEnvFilePath({ explicitPath: envFile, env: {} }), envFile);
  assert.throws(
    () => resolveEnvFilePath({ explicitPath: path.join(dir, 'missing.env'), env: {} }),
    /** @type {(error: any) => any} */ ((error) => error instanceof ConfigError && /not found/.test(error.message)),
  );
});

test('resolveEnvFilePath uses AGENT_ENV_FILE, legacy vars, then package .env', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, BASE_ENV);
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-root-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(rootDir, '.env'), 'X=1\n');

  assert.equal(
    resolveEnvFilePath({
      env: { AGENT_ENV_FILE: envFile },
      packageRoot: rootDir,
    }),
    envFile,
  );
  assert.equal(
    resolveEnvFilePath({
      env: { FEISHU_BRIDGE_ENV_FILE: envFile },
      packageRoot: rootDir,
    }),
    envFile,
  );
  assert.equal(
    resolveEnvFilePath({
      env: { AGENT_ENV_FILE: path.join(dir, 'nope.env') },
      packageRoot: rootDir,
    }),
    path.join(rootDir, '.env'),
  );
});

test('loadConfig loads required values and generic defaults', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, BASE_ENV);
  const config = loadConfig({ env: {}, envFile });

  assert.equal(config.appId, 'cli_test_app');
  assert.equal(config.appSecret, 'super-secret-value');
  assert.equal(config.webhookUrl, 'https://agent.example.com/api/hooks/lark/very-secret-token');
  assert.equal(config.webhookDisplay, 'https://agent.example.com/...');
  assert.equal(config.webhookFormat, 'generic');
  assert.deepEqual(config.allowedOpenIds, []);
  assert.deepEqual(config.allowedChatIds, []);
  assert.equal(config.groupRequireMention, true);
  assert.equal(DEFAULT_ACK_EMOJI, 'OnIt');
  assert.equal(DEFAULT_DONE_EMOJI, 'DONE');
  assert.equal(config.ackEmoji, 'OnIt');
  assert.equal(config.doneEmoji, 'DONE');
  assert.equal(config.logLevel, 'info');
  assert.equal(config.targetLabel, 'Agent');
  assert.equal(config.webhookTimeoutMs, 15_000);
  assert.equal(config.envFile, envFile);
  assert.match(config.hitlStorePath, /\.runtime[\\/]hitl-requests\.json$/);
});

test('FEISHU_* variables remain backward-compatible fallbacks', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(
    dir,
    `FEISHU_APP_ID=cli_legacy
FEISHU_APP_SECRET=legacy-secret
AGENT_WEBHOOK_URL=https://agent.example.com/hook/token
FEISHU_ALLOWED_OPEN_IDS=ou_a,ou_b
FEISHU_GROUP_REQUIRE_MENTION=false
FEISHU_ACK_EMOJI=OK
FEISHU_HITL_STORE=${path.join(dir, 'legacy-store.json')}
`,
  );
  const config = loadConfig({ env: {}, envFile });

  assert.equal(config.appId, 'cli_legacy');
  assert.equal(config.appSecret, 'legacy-secret');
  assert.deepEqual(config.allowedOpenIds, ['ou_a', 'ou_b']);
  assert.equal(config.groupRequireMention, false);
  assert.equal(config.ackEmoji, 'OK');
  assert.equal(config.hitlStorePath, path.join(dir, 'legacy-store.json'));
});

test('process environment overrides env-file values', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, BASE_ENV);
  const config = loadConfig({
    env: {
      LARK_APP_ID: 'cli_from_env',
      LARK_APP_SECRET: 'env-secret',
      AGENT_WEBHOOK_URL: 'https://env.example.com/hook/token',
    },
    envFile,
  });

  assert.equal(config.appId, 'cli_from_env');
  assert.equal(config.appSecret, 'env-secret');
  assert.equal(config.webhookDisplay, 'https://env.example.com/...');
});

test('empty process environment values fall back to the env file', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, BASE_ENV);
  const config = loadConfig({
    env: { LARK_APP_ID: '', LARK_APP_SECRET: '   ' },
    envFile,
  });

  assert.equal(config.appId, 'cli_test_app');
  assert.equal(config.appSecret, 'super-secret-value');
});

test('loadConfig parses webhook format, target label and allowlists', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(
    dir,
    `${BASE_ENV}AGENT_WEBHOOK_FORMAT=orca-inbound
AGENT_TARGET_LABEL=My Agent
ALLOWED_USER_IDS=ou_a, ou_b ,,ou_a
ALLOWED_CHAT_IDS=oc_chat_1, oc_chat_2
`,
  );
  const config = loadConfig({ env: {}, envFile });

  assert.equal(config.webhookFormat, 'orca-inbound');
  assert.equal(config.targetLabel, 'My Agent');
  assert.deepEqual(config.allowedOpenIds, ['ou_a', 'ou_b']);
  assert.deepEqual(config.allowedChatIds, ['oc_chat_1', 'oc_chat_2']);
});

test('loadConfig fails closed on missing or invalid required values', (t) => {
  const dir = tempDir(t);

  const missingAppId = writeEnv(dir, 'LARK_APP_SECRET=s\nAGENT_WEBHOOK_URL=https://x.example/hook\n');
  assert.throws(
    () => loadConfig({ env: {}, envFile: missingAppId }),
    /** @type {(error: any) => any} */ (
      (error) => error instanceof ConfigError && /LARK_APP_ID|FEISHU_APP_ID/.test(error.message)
    ),
  );

  const missingSecret = writeEnv(dir, 'LARK_APP_ID=cli_x\nAGENT_WEBHOOK_URL=https://x.example/hook\n');
  assert.throws(
    () => loadConfig({ env: {}, envFile: missingSecret }),
    /** @type {(error: any) => any} */ (
      (error) => error instanceof ConfigError && /LARK_APP_SECRET|FEISHU_APP_SECRET/.test(error.message)
    ),
  );

  const missingWebhook = writeEnv(dir, 'LARK_APP_ID=cli_x\nLARK_APP_SECRET=s\n');
  assert.throws(
    () => loadConfig({ env: {}, envFile: missingWebhook }),
    /** @type {(error: any) => any} */ (
      (error) => error instanceof ConfigError && /AGENT_WEBHOOK_URL/.test(error.message)
    ),
  );

  const malformedWebhook = writeEnv(dir, 'LARK_APP_ID=cli_x\nLARK_APP_SECRET=s\nAGENT_WEBHOOK_URL=not-a-url\n');
  assert.throws(
    () => loadConfig({ env: {}, envFile: malformedWebhook }),
    /** @type {(error: any) => any} */ (
      (error) => error instanceof ConfigError && /valid absolute URL/.test(error.message)
    ),
  );

  const wrongProtocol = writeEnv(dir, 'LARK_APP_ID=cli_x\nLARK_APP_SECRET=s\nAGENT_WEBHOOK_URL=ftp://x.example/hook\n');
  assert.throws(
    () => loadConfig({ env: {}, envFile: wrongProtocol }),
    /** @type {(error: any) => any} */ (
      (error) => error instanceof ConfigError && /http:\/\/ or https:\/\//.test(error.message)
    ),
  );

  const badFormat = writeEnv(dir, `${BASE_ENV}AGENT_WEBHOOK_FORMAT=unknown\n`);
  assert.throws(
    () => loadConfig({ env: {}, envFile: badFormat }),
    /** @type {(error: any) => any} */ (
      (error) => error instanceof ConfigError && /AGENT_WEBHOOK_FORMAT must be one of/.test(error.message)
    ),
  );
});

test('config errors never include the secret or full webhook URL', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(
    dir,
    'LARK_APP_ID=cli_x\nLARK_APP_SECRET=do-not-leak-me\nAGENT_WEBHOOK_URL=bad-url-with-token\n',
  );
  try {
    loadConfig({ env: {}, envFile });
    assert.fail('expected ConfigError');
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    assert.equal(error.message.includes('do-not-leak-me'), false);
    assert.equal(error.message.includes('bad-url-with-token'), false);
  }
});

test('AGENT_GROUP_REQUIRE_MENTION parsing fails closed', (t) => {
  const dir = tempDir(t);
  const cases = /** @type {any[]} */ ([
    ['', true],
    ['true', true],
    ['TRUE', true],
    ['1', true],
    ['false', false],
    ['0', false],
    ['no', false],
    ['off', false],
    ['unexpected', true],
  ]);

  for (const [value, expected] of cases) {
    const envFile = writeEnv(dir, `${BASE_ENV}AGENT_GROUP_REQUIRE_MENTION=${value}\n`);
    const config = loadConfig({ env: {}, envFile });
    assert.equal(config.groupRequireMention, expected, `value=${value}`);
  }
});

test('LOG_LEVEL and ack emoji are validated/normalized', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, `${BASE_ENV}AGENT_ACK_EMOJI= OnIt \nLOG_LEVEL= DEBUG \nAGENT_ENV_FILE=/tmp/ignored\n`);
  const config = loadConfig({ env: {}, envFile });
  assert.equal(config.ackEmoji, 'OnIt');
  assert.equal(config.logLevel, 'debug');

  const badLog = writeEnv(dir, `${BASE_ENV}LOG_LEVEL=verbose\n`);
  assert.throws(
    () => loadConfig({ env: {}, envFile: badLog }),
    /** @type {(error: any) => any} */ (
      (error) => error instanceof ConfigError && /LOG_LEVEL must be one of/.test(error.message)
    ),
  );
});

test('reaction emoji defaults, opt-outs and fail-closed validation', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, BASE_ENV);

  const defaults = loadConfig({ env: {}, envFile });
  assert.equal(defaults.ackEmoji, 'OnIt');
  assert.equal(defaults.doneEmoji, 'DONE');
  assert.equal(describeConfig(defaults).ack_emoji, 'OnIt');
  assert.equal(describeConfig(defaults).done_emoji, 'DONE');

  const custom = loadConfig({
    env: { FEISHU_ACK_EMOJI: 'THUMBSUP', FEISHU_DONE_EMOJI: ' CheckMark ' },
    envFile,
  });
  assert.equal(custom.ackEmoji, 'THUMBSUP');
  assert.equal(custom.doneEmoji, 'CheckMark');

  const emptyValues = loadConfig({
    env: { FEISHU_ACK_EMOJI: '', FEISHU_DONE_EMOJI: '   ' },
    envFile,
  });
  assert.equal(emptyValues.ackEmoji, 'OnIt');
  assert.equal(emptyValues.doneEmoji, 'DONE');

  for (const disabled of ['none', 'NONE', 'off', 'Off', 'false', 'FALSE']) {
    const config = loadConfig({
      env: { FEISHU_ACK_EMOJI: disabled, FEISHU_DONE_EMOJI: disabled },
      envFile,
    });
    assert.equal(config.ackEmoji, '', `ack=${disabled}`);
    assert.equal(config.doneEmoji, '', `done=${disabled}`);
    assert.equal(describeConfig(config).ack_emoji, '(disabled)');
    assert.equal(describeConfig(config).done_emoji, '(disabled)');
  }

  const legacy = loadConfig({
    env: { AGENT_ACK_EMOJI: 'OK', AGENT_DONE_EMOJI: 'DONE' },
    envFile,
  });
  assert.equal(legacy.ackEmoji, 'OK');
  assert.equal(legacy.doneEmoji, 'DONE');

  const primaryWins = loadConfig({
    env: {
      FEISHU_ACK_EMOJI: 'THUMBSUP',
      AGENT_ACK_EMOJI: 'OK',
      FEISHU_DONE_EMOJI: 'CheckMark',
      AGENT_DONE_EMOJI: 'DONE',
    },
    envFile,
  });
  assert.equal(primaryWins.ackEmoji, 'THUMBSUP');
  assert.equal(primaryWins.doneEmoji, 'CheckMark');

  for (const invalid of ['On It', 'OnIt!', '👍', 'a\tb', 'a'.repeat(65), 'bad/type']) {
    for (const key of ['FEISHU_ACK_EMOJI', 'FEISHU_DONE_EMOJI']) {
      assert.throws(
        () => loadConfig({ env: { [key]: invalid }, envFile }),
        /** @type {(error: any) => any} */ ((error) => error instanceof ConfigError),
        `${key}=${JSON.stringify(invalid)}`,
      );
    }
  }
});

test('requireWebhook=false allows outbound CLIs to omit AGENT_WEBHOOK_URL', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, 'LARK_APP_ID=cli_x\nLARK_APP_SECRET=s\n');
  const config = loadConfig({ env: {}, envFile, requireWebhook: false });
  assert.equal(config.webhookUrl, '');
  assert.equal(config.webhookDisplay, '');
});

test('redactUrl keeps only the origin', () => {
  assert.equal(
    redactUrl('https://open.feishu.cn/open-apis/bot/v2/hook/abc?token=1#frag'),
    'https://open.feishu.cn/...',
  );
  assert.equal(redactUrl('not a url'), '[invalid-url]');
});

test('describeConfig never exposes secrets', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, BASE_ENV);
  const config = loadConfig({ env: {}, envFile });
  const summary = JSON.stringify(describeConfig(config));

  assert.equal(summary.includes('super-secret-value'), false);
  assert.equal(summary.includes('very-secret-token'), false);
  assert.equal(summary.includes('https://agent.example.com/...'), true);
  assert.equal(summary.includes('"webhook_format":"generic"'), true);
});

test('media configuration defaults are safe and configurable', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, BASE_ENV);
  const defaults = loadConfig({ env: {}, envFile });

  assert.equal(defaults.mediaEnabled, true);
  assert.match(defaults.mediaDir, /\.runtime[\\/]media$/);
  assert.equal(defaults.mediaMaxBytes, 10 * 1024 * 1024);
  assert.equal(defaults.mediaUploadMaxBytes, 10 * 1024 * 1024);
  assert.equal(defaults.mediaTtlMs, 24 * 60 * 60 * 1000);
  assert.equal(defaults.mediaMaxFiles, 200);

  const customDir = path.join(dir, 'custom-media');
  const custom = loadConfig({
    env: {
      AGENT_MEDIA_ENABLED: 'false',
      AGENT_MEDIA_DIR: customDir,
      AGENT_MEDIA_MAX_BYTES: '2048',
      AGENT_MEDIA_TTL_MS: '60000',
      AGENT_MEDIA_MAX_FILES: '7',
      AGENT_MEDIA_UPLOAD_MAX_BYTES: '4096',
    },
    envFile,
  });
  assert.equal(custom.mediaEnabled, false);
  assert.equal(custom.mediaDir, path.resolve(customDir));
  assert.equal(custom.mediaMaxBytes, 2048);
  assert.equal(custom.mediaTtlMs, 60000);
  assert.equal(custom.mediaMaxFiles, 7);
  assert.equal(custom.mediaUploadMaxBytes, 4096);
});

test('media configuration accepts legacy MEDIA_* names and rejects invalid numbers', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, BASE_ENV);
  const legacy = loadConfig({
    env: {
      MEDIA_MAX_BYTES: '1024',
      MEDIA_TTL_MS: '120000',
      MEDIA_MAX_FILES: '3',
    },
    envFile,
  });
  assert.equal(legacy.mediaMaxBytes, 1024);
  assert.equal(legacy.mediaTtlMs, 120000);
  assert.equal(legacy.mediaMaxFiles, 3);

  for (const [key, value] of /** @type {any[]} */ ([
    ['AGENT_MEDIA_MAX_BYTES', '0'],
    ['AGENT_MEDIA_MAX_BYTES', 'abc'],
    ['AGENT_MEDIA_TTL_MS', '-5'],
    ['AGENT_MEDIA_MAX_FILES', '1.5'],
    ['AGENT_MEDIA_UPLOAD_MAX_BYTES', 'nope'],
  ])) {
    assert.throws(
      () => loadConfig({ env: { [key]: value }, envFile }),
      /** @type {(error: any) => any} */ ((error) => error instanceof ConfigError),
      `${key}=${value}`,
    );
  }
});

test('describeConfig reports media settings without secrets', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, BASE_ENV);
  const config = loadConfig({ env: {}, envFile });
  const summary = describeConfig(config);
  assert.equal(summary.media_enabled, true);
  assert.equal(summary.media_max_bytes, 10 * 1024 * 1024);
  assert.equal(summary.media_ttl_ms, 24 * 60 * 60 * 1000);
  assert.equal(summary.media_max_files, 200);
  assert.equal(JSON.stringify(summary).includes('super-secret-value'), false);
});

test('resolveReactionEmoji requires strings and rejects control characters before trimming', async () => {
  const { resolveReactionEmoji } = await import('../src/config.mjs');

  assert.equal(resolveReactionEmoji(undefined, 'OnIt'), 'OnIt');
  assert.equal(resolveReactionEmoji(null, 'OnIt'), 'OnIt');
  assert.equal(resolveReactionEmoji('', 'OnIt'), 'OnIt');
  assert.equal(resolveReactionEmoji('   ', 'OnIt'), 'OnIt');
  assert.equal(resolveReactionEmoji(' DONE ', 'OnIt'), 'DONE');
  assert.equal(resolveReactionEmoji('none', 'OnIt'), '');

  for (const invalid of [123, 0, true, false, {}, [], ['DONE'], Symbol('DONE')]) {
    assert.throws(
      () => resolveReactionEmoji(invalid, 'OnIt'),
      /** @type {(error: any) => any} */ (
        (error) => error instanceof ConfigError && /must be a string/.test(error.message)
      ),
      `value=${String(invalid)}`,
    );
  }

  for (const control of ['DONE\n', 'DONE\r', '\tDONE', 'DO\u0000NE', 'DONE\u0007', 'DONE\u007f', 'none\n']) {
    assert.throws(
      () => resolveReactionEmoji(control, 'OnIt'),
      /** @type {(error: any) => any} */ (
        (error) => error instanceof ConfigError && /control characters/.test(error.message)
      ),
      `value=${JSON.stringify(control)}`,
    );
  }
});

test('WEBHOOK_MAX_RETRIES defaults to 2 and accepts integers 0..5', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, BASE_ENV);

  const defaults = loadConfig({ env: {}, envFile });
  assert.equal(defaults.webhookMaxRetries, 2);
  assert.equal(describeConfig(defaults).webhook_max_retries, 2);

  for (const [raw, expected] of /** @type {any[]} */ ([
    ['0', 0],
    ['1', 1],
    ['2', 2],
    ['5', 5],
  ])) {
    const config = loadConfig({
      env: { WEBHOOK_MAX_RETRIES: raw },
      envFile,
    });
    assert.equal(config.webhookMaxRetries, expected, raw);
  }

  const empty = loadConfig({ env: { WEBHOOK_MAX_RETRIES: '' }, envFile });
  assert.equal(empty.webhookMaxRetries, 2);
});

test('WEBHOOK_MAX_RETRIES rejects invalid, negative, excessive and whitespace-padded values fail-closed', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, BASE_ENV);

  for (const raw of ['-1', '6', '100', 'abc', '1.5', '2x', '+2', '1e2', '   ', '\t', ' 2 ', '2 ', ' 2', '02', '2\n']) {
    assert.throws(
      () => loadConfig({ env: { WEBHOOK_MAX_RETRIES: raw }, envFile }),
      /** @type {(error: any) => any} */ (
        (error) => error instanceof ConfigError && /WEBHOOK_MAX_RETRIES/.test(error.message)
      ),
      `WEBHOOK_MAX_RETRIES=${JSON.stringify(raw)}`,
    );
  }

  for (const fileContents of [
    `${BASE_ENV}WEBHOOK_MAX_RETRIES= 2 \n`,
    `${BASE_ENV}WEBHOOK_MAX_RETRIES=   \n`,
    `${BASE_ENV}WEBHOOK_MAX_RETRIES= 02\n`,
  ]) {
    const file = writeEnv(dir, fileContents);
    assert.throws(
      () => loadConfig({ env: {}, envFile: file }),
      /** @type {(error: any) => any} */ (
        (error) => error instanceof ConfigError && /WEBHOOK_MAX_RETRIES/.test(error.message)
      ),
      JSON.stringify(fileContents),
    );
  }

  const blankFile = writeEnv(dir, `${BASE_ENV}WEBHOOK_MAX_RETRIES=\n`);
  assert.equal(loadConfig({ env: {}, envFile: blankFile }).webhookMaxRetries, 2);
  const commentedFile = writeEnv(dir, `${BASE_ENV}WEBHOOK_MAX_RETRIES=3 # retries\n`);
  assert.equal(loadConfig({ env: {}, envFile: commentedFile }).webhookMaxRetries, 3);
});

test('S1-T5: outboxPath / auditPath are strictly opt-in and default to null', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, BASE_ENV);

  // Unset: both are null (zero new disk files).
  const defaults = loadConfig({ env: {}, envFile });
  assert.equal(defaults.outboxPath, null);
  assert.equal(defaults.auditPath, null);
  assert.equal(describeConfig(defaults).outbox_store, '(disabled)');
  assert.equal(describeConfig(defaults).audit_log, '(disabled)');

  // AGENT_OUTBOX_PATH / AGENT_LARK_AUDIT_PATH set the paths.
  const custom = loadConfig({
    env: {
      AGENT_OUTBOX_PATH: path.join(dir, 'outbox.json'),
      AGENT_LARK_AUDIT_PATH: path.join(dir, 'audit.jsonl'),
    },
    envFile,
  });
  assert.equal(custom.outboxPath, path.join(dir, 'outbox.json'));
  assert.equal(custom.auditPath, path.join(dir, 'audit.jsonl'));

  // Legacy FEISHU_* names also work.
  const legacy = loadConfig({
    env: {
      FEISHU_OUTBOX_PATH: path.join(dir, 'legacy-outbox.json'),
      FEISHU_AUDIT_PATH: path.join(dir, 'legacy-audit.jsonl'),
    },
    envFile,
  });
  assert.equal(legacy.outboxPath, path.join(dir, 'legacy-outbox.json'));
  assert.equal(legacy.auditPath, path.join(dir, 'legacy-audit.jsonl'));

  // Env file values also work.
  const fromFile = writeEnv(
    dir,
    `${BASE_ENV}AGENT_OUTBOX_PATH=${path.join(dir, 'file-outbox.json')}\nAGENT_LARK_AUDIT_PATH=${path.join(dir, 'file-audit.jsonl')}\n`,
  );
  const fileConfig = loadConfig({ env: {}, envFile: fromFile });
  assert.equal(fileConfig.outboxPath, path.join(dir, 'file-outbox.json'));
  assert.equal(fileConfig.auditPath, path.join(dir, 'file-audit.jsonl'));
});

test('UX-003: merge_forward expansion bounds default to safe values and are configurable', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, BASE_ENV);

  const defaults = loadConfig({ env: {}, envFile });
  assert.equal(defaults.mergeForwardMaxDepth, 3);
  assert.equal(defaults.mergeForwardMaxMessages, 50);
  assert.equal(defaults.mergeForwardMaxItemChars, 2000);
  assert.equal(defaults.mergeForwardMaxTotalChars, 12_000);
  assert.equal(describeConfig(defaults).merge_forward_depth, 3);
  assert.equal(describeConfig(defaults).merge_forward_max_messages, 50);

  const custom = loadConfig({
    env: {
      AGENT_MERGE_FORWARD_MAX_DEPTH: '2',
      AGENT_MERGE_FORWARD_MAX_MESSAGES: '10',
      AGENT_MERGE_FORWARD_MAX_ITEM_CHARS: '500',
      AGENT_MERGE_FORWARD_MAX_TOTAL_CHARS: '4000',
    },
    envFile,
  });
  assert.equal(custom.mergeForwardMaxDepth, 2);
  assert.equal(custom.mergeForwardMaxMessages, 10);
  assert.equal(custom.mergeForwardMaxItemChars, 500);
  assert.equal(custom.mergeForwardMaxTotalChars, 4000);

  // Fail-closed: non-numeric values throw a ConfigError.
  assert.throws(
    () =>
      loadConfig({
        env: { AGENT_MERGE_FORWARD_MAX_DEPTH: 'deep' },
        envFile,
      }),
    /** @type {(error: any) => any} */ ((error) => error instanceof ConfigError),
  );
});

test('UX-003: AGENT_MERGE_FORWARD_TIMEOUT_MS defaults to 10000 and is configurable', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, BASE_ENV);

  const defaults = loadConfig({ env: {}, envFile });
  assert.equal(defaults.mergeForwardTimeoutMs, 10_000);
  assert.equal(describeConfig(defaults).merge_forward_timeout_ms, 10_000);

  const custom = loadConfig({
    env: { AGENT_MERGE_FORWARD_TIMEOUT_MS: '2500' },
    envFile,
  });
  assert.equal(custom.mergeForwardTimeoutMs, 2500);

  assert.throws(
    () =>
      loadConfig({
        env: { AGENT_MERGE_FORWARD_TIMEOUT_MS: 'fast' },
        envFile,
      }),
    /** @type {(error: any) => any} */ ((error) => error instanceof ConfigError),
  );
});

test('S1-T2: inbound keys are null when AGENT_LARK_INBOUND_INBOX_DIR is unset', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, BASE_ENV);
  const config = loadConfig({ env: {}, envFile });
  assert.equal(config.inboundInboxDir, null);
  assert.equal(config.inboundCoalesceMs, null);
  assert.equal(config.inboundAckTimeoutMs, null);
  assert.equal(config.inboundMaxRetries, null);
  assert.equal(config.inboundSweepMs, null);
  assert.equal(config.inboundRetentionMs, null);
  assert.equal(config.inboundGcMs, null);
  assert.equal(config.inboundSweepBootstrapMs, null);
  assert.equal(config.inboundSweepMaxPages, null);
  const summary = describeConfig(config);
  assert.equal(summary.inbound_inbox_dir, null);
  assert.equal(summary.inbound_coalesce_ms, null);
  assert.equal(summary.inbound_sweep_ms, null);
  assert.equal(summary.inbound_ack_timeout_ms, null);
  assert.equal(summary.inbound_max_retries, null);
  assert.equal(summary.inbound_retention_ms, null);
  assert.equal(summary.inbound_gc_ms, null);
  assert.equal(summary.inbound_sweep_bootstrap_ms, null);
  assert.equal(summary.inbound_sweep_max_pages, null);
});

test('S1-T2: enabling the inbox applies independent numeric defaults', (t) => {
  const dir = tempDir(t);
  const inboxPath = path.join(dir, 'inbound');
  const envFile = writeEnv(dir, BASE_ENV);
  const config = loadConfig({
    env: { AGENT_LARK_INBOUND_INBOX_DIR: inboxPath },
    envFile,
  });
  assert.equal(config.inboundInboxDir, path.resolve(inboxPath));
  assert.equal(config.inboundCoalesceMs, 1500);
  assert.equal(config.inboundAckTimeoutMs, 60_000);
  assert.equal(config.inboundMaxRetries, 5);
  assert.equal(config.inboundSweepMs, 60_000);
  assert.equal(config.inboundRetentionMs, 86_400_000);
  assert.equal(config.inboundGcMs, 300_000);
  assert.equal(config.inboundSweepBootstrapMs, 86_400_000);
  assert.equal(config.inboundSweepMaxPages, 20);
});

test('S1-T2: per-key 0 disables only that mechanism when the inbox is on', (t) => {
  const dir = tempDir(t);
  const inboxPath = path.join(dir, 'inbound');
  const envFile = writeEnv(dir, BASE_ENV);
  const config = loadConfig({
    env: {
      AGENT_LARK_INBOUND_INBOX_DIR: inboxPath,
      AGENT_LARK_INBOUND_COALESCE_MS: '0',
      AGENT_LARK_INBOUND_ACK_TIMEOUT_MS: '0',
      AGENT_LARK_INBOUND_MAX_RETRIES: '0',
      AGENT_LARK_INBOUND_SWEEP_MS: '0',
      AGENT_LARK_INBOUND_RETENTION_MS: '0',
      AGENT_LARK_INBOUND_GC_MS: '0',
      AGENT_LARK_INBOUND_SWEEP_BOOTSTRAP_MS: '0',
      AGENT_LARK_INBOUND_SWEEP_MAX_PAGES: '0',
    },
    envFile,
  });
  assert.equal(config.inboundInboxDir, path.resolve(inboxPath));
  assert.equal(config.inboundCoalesceMs, 0);
  assert.equal(config.inboundAckTimeoutMs, 0);
  assert.equal(config.inboundMaxRetries, 0);
  assert.equal(config.inboundSweepMs, 0);
  assert.equal(config.inboundRetentionMs, 0);
  assert.equal(config.inboundGcMs, 0);
  assert.equal(config.inboundSweepBootstrapMs, 0);
  assert.equal(config.inboundSweepMaxPages, 0);
});

test('S1-T2: sweep bootstrap and max-pages boundaries', (t) => {
  const dir = tempDir(t);
  const inboxPath = path.join(dir, 'inbound');
  const envFile = writeEnv(dir, BASE_ENV);
  const custom = loadConfig({
    env: {
      AGENT_LARK_INBOUND_INBOX_DIR: inboxPath,
      AGENT_LARK_INBOUND_SWEEP_BOOTSTRAP_MS: '3600000',
      AGENT_LARK_INBOUND_SWEEP_MAX_PAGES: '3',
    },
    envFile,
  });
  assert.equal(custom.inboundSweepBootstrapMs, 3_600_000);
  assert.equal(custom.inboundSweepMaxPages, 3);

  for (const [key, value] of /** @type {any[]} */ ([
    ['AGENT_LARK_INBOUND_SWEEP_BOOTSTRAP_MS', 'fast'],
    ['AGENT_LARK_INBOUND_SWEEP_BOOTSTRAP_MS', '-1'],
    ['AGENT_LARK_INBOUND_SWEEP_BOOTSTRAP_MS', ' 1000 '],
    ['AGENT_LARK_INBOUND_SWEEP_MAX_PAGES', 'nope'],
    ['AGENT_LARK_INBOUND_SWEEP_MAX_PAGES', '-2'],
    ['AGENT_LARK_INBOUND_COALESCE_MS', ' 1500 '],
    ['AGENT_LARK_INBOUND_GC_MS', '-1'],
    ['AGENT_LARK_INBOUND_GC_MS', 'fast'],
    ['AGENT_LARK_INBOUND_GC_MS', ' 300000 '],
  ])) {
    assert.throws(
      () =>
        loadConfig({
          env: { AGENT_LARK_INBOUND_INBOX_DIR: inboxPath, [key]: value },
          envFile,
        }),
      /** @type {(error: any) => any} */ ((error) => error instanceof ConfigError),
      `${key}=${JSON.stringify(value)}`,
    );
  }
});

test('S1-T2: describeConfig exposes eight inbound keys and no secret', (t) => {
  const dir = tempDir(t);
  const inboxPath = path.join(dir, 'inbound');
  const envFile = writeEnv(dir, BASE_ENV);
  const summary = JSON.stringify(
    describeConfig(
      loadConfig({
        env: { AGENT_LARK_INBOUND_INBOX_DIR: inboxPath },
        envFile,
      }),
    ),
  );
  assert.match(summary, /"inbound_inbox_dir"/);
  assert.match(summary, /"inbound_coalesce_ms":1500/);
  assert.match(summary, /"inbound_ack_timeout_ms":60000/);
  assert.match(summary, /"inbound_max_retries":5/);
  assert.match(summary, /"inbound_sweep_ms":60000/);
  assert.match(summary, /"inbound_retention_ms":86400000/);
  assert.match(summary, /"inbound_gc_ms":300000/);
  assert.match(summary, /"inbound_sweep_bootstrap_ms":86400000/);
  assert.match(summary, /"inbound_sweep_max_pages":20/);
  assert.equal(summary.includes('super-secret-value'), false);
  assert.equal(summary.includes('very-secret-token'), false);
});

test('S1-T2: requireCredentials:false allows zero-credential local inbox config and surfaces INBOX_NOT_CONFIGURED', (t) => {
  const dir = tempDir(t);
  const inboxDir = path.join(dir, 'inbox');
  const inboxEnvFile = writeEnv(dir, `AGENT_LARK_INBOUND_INBOX_DIR=${inboxDir}\n`);
  const emptyEnvFile = path.join(dir, 'empty.env');
  fs.writeFileSync(emptyEnvFile, '# no credentials, no webhook\n');

  const local = loadConfig({
    env: {},
    envFile: inboxEnvFile,
    requireWebhook: false,
    requireCredentials: false,
  });
  assert.equal(local.appId, '');
  assert.equal(local.appSecret, '');
  assert.equal(local.webhookUrl, '');
  assert.equal(local.inboundInboxDir, path.resolve(inboxDir));
  const configured = createConfiguredInbox(local, {
    ensure: false,
    scrubber: (text) => String(text),
  });
  assert.equal(configured.dir, path.resolve(inboxDir));
  assert.equal(fs.existsSync(inboxDir), false, 'ensure:false must not create the inbox dir');

  const blank = loadConfig({
    env: { LARK_APP_ID: '   ', LARK_APP_SECRET: '' },
    envFile: emptyEnvFile,
    requireWebhook: false,
    requireCredentials: false,
  });
  assert.equal(blank.appId, '');
  assert.equal(blank.appSecret, '');
  assert.equal(blank.inboundInboxDir, null);
  assert.throws(
    () => createConfiguredInbox(blank, { ensure: false, scrubber: (text) => String(text) }),
    /** @type {(error: any) => any} */ (
      (error) =>
        error?.code === 'INBOX_NOT_CONFIGURED' &&
        error.message === 'INBOX_NOT_CONFIGURED: AGENT_LARK_INBOUND_INBOX_DIR is not set.'
    ),
  );

  // Default remains fail-closed: required credentials still error.
  assert.throws(
    () =>
      loadConfig({
        env: {},
        envFile: emptyEnvFile,
        requireWebhook: false,
      }),
    /** @type {(error: any) => any} */ ((error) => error instanceof ConfigError && /LARK_APP_ID/.test(error.message)),
  );
  assert.throws(
    () =>
      loadConfig({
        env: {},
        envFile: emptyEnvFile,
        requireWebhook: false,
        requireCredentials: true,
      }),
    /** @type {(error: any) => any} */ ((error) => error instanceof ConfigError && /LARK_APP_ID/.test(error.message)),
  );
  assert.throws(
    () =>
      loadConfig({
        env: { LARK_APP_ID: 'cli_only', LARK_APP_SECRET: '  ' },
        envFile: emptyEnvFile,
        requireWebhook: false,
      }),
    /** @type {(error: any) => any} */ (
      (error) => error instanceof ConfigError && /LARK_APP_SECRET/.test(error.message)
    ),
  );
});

test('outboxDrainMs and outboxCompactMs expose safe defaults while keeping outboxPath opt-in', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, BASE_ENV);

  const defaults = loadConfig({ env: {}, envFile });
  assert.equal(defaults.outboxPath, null);
  assert.equal(defaults.outboxDrainMs, 5_000);
  assert.equal(defaults.outboxCompactMs, 3_600_000);
  assert.equal(defaults.outboxConcurrency, 4);
  assert.equal(defaults.outboxTombstoneRetentionMs, 7 * 86_400_000);
  assert.equal(describeConfig(defaults).outbox_drain_ms, 5_000);
  assert.equal(describeConfig(defaults).outbox_compact_ms, 3_600_000);
  assert.equal(describeConfig(defaults).outbox_concurrency, 4);
  assert.equal(describeConfig(defaults).outbox_tombstone_retention_ms, 7 * 86_400_000);

  const overridden = loadConfig({
    env: {
      AGENT_OUTBOX_PATH: path.join(dir, 'outbox.json'),
      AGENT_OUTBOX_DRAIN_MS: '0',
      AGENT_OUTBOX_COMPACT_MS: '60000',
      AGENT_OUTBOX_CONCURRENCY: '2',
      AGENT_OUTBOX_TOMBSTONE_RETENTION_MS: '86400000',
    },
    envFile,
  });
  assert.equal(overridden.outboxPath, path.resolve(path.join(dir, 'outbox.json')));
  assert.equal(overridden.outboxDrainMs, 0);
  assert.equal(overridden.outboxCompactMs, 60_000);
  assert.equal(overridden.outboxConcurrency, 2);
  assert.equal(overridden.outboxTombstoneRetentionMs, 86_400_000);
  assert.equal(describeConfig(overridden).outbox_tombstone_retention_ms, 86_400_000);

  const feishuFallback = loadConfig({
    env: {
      FEISHU_OUTBOX_TOMBSTONE_RETENTION_MS: '0',
    },
    envFile,
  });
  assert.equal(feishuFallback.outboxTombstoneRetentionMs, 0);

  assert.throws(
    () => loadConfig({ env: { AGENT_OUTBOX_DRAIN_MS: '-1' }, envFile }),
    /** @type {(error: any) => any} */ ((error) => error instanceof ConfigError),
  );
  assert.throws(
    () => loadConfig({ env: { AGENT_OUTBOX_COMPACT_MS: 'abc' }, envFile }),
    /** @type {(error: any) => any} */ ((error) => error instanceof ConfigError),
  );
  assert.throws(
    () => loadConfig({ env: { AGENT_OUTBOX_CONCURRENCY: '0' }, envFile }),
    (error) => error instanceof ConfigError,
  );
  assert.throws(
    () => loadConfig({ env: { AGENT_OUTBOX_TOMBSTONE_RETENTION_MS: '-1' }, envFile }),
    /** @type {(error: any) => any} */ ((error) => error instanceof ConfigError),
  );
  assert.throws(
    () => loadConfig({ env: { FEISHU_OUTBOX_TOMBSTONE_RETENTION_MS: 'nope' }, envFile }),
    /** @type {(error: any) => any} */ ((error) => error instanceof ConfigError),
  );
});

test('loadConfig parses Feishu API and media stream timeouts with defaults, aliases, and fail-closed validation', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, BASE_ENV);

  const defaults = loadConfig({ env: {}, envFile });
  assert.equal(defaults.feishuApiTimeoutMs, 15_000);
  assert.equal(defaults.mediaStreamTimeoutMs, 30_000);
  assert.equal(describeConfig(defaults).feishu_api_timeout_ms, 15_000);
  assert.equal(describeConfig(defaults).media_stream_timeout_ms, 30_000);

  const primary = loadConfig({
    env: {
      FEISHU_API_TIMEOUT_MS: '8000',
      AGENT_MEDIA_STREAM_TIMEOUT_MS: '12000',
    },
    envFile,
  });
  assert.equal(primary.feishuApiTimeoutMs, 8_000);
  assert.equal(primary.mediaStreamTimeoutMs, 12_000);

  const aliases = loadConfig({
    env: {
      AGENT_FEISHU_API_TIMEOUT_MS: '9500',
      MEDIA_STREAM_TIMEOUT_MS: '18500',
    },
    envFile,
  });
  assert.equal(aliases.feishuApiTimeoutMs, 9_500);
  assert.equal(aliases.mediaStreamTimeoutMs, 18_500);

  for (const bad of ['0', '-5', 'abc', '1.5']) {
    assert.throws(
      () => loadConfig({ env: { FEISHU_API_TIMEOUT_MS: bad }, envFile }),
      /** @type {(error: any) => any} */ (
        (error) => error instanceof ConfigError && /FEISHU_API_TIMEOUT_MS/.test(error.message)
      ),
    );
    assert.throws(
      () => loadConfig({ env: { AGENT_MEDIA_STREAM_TIMEOUT_MS: bad }, envFile }),
      /** @type {(error: any) => any} */ (
        (error) => error instanceof ConfigError && /AGENT_MEDIA_STREAM_TIMEOUT_MS/.test(error.message)
      ),
    );
  }
});

test('V11-T3: inbox enabled defaults early flush and append merge true and exposes sanitized status booleans', (t) => {
  const dir = tempDir(t);
  const inboxPath = path.join(dir, 'inbound');
  const envFile = writeEnv(dir, BASE_ENV);
  const config = loadConfig({
    env: { AGENT_LARK_INBOUND_INBOX_DIR: inboxPath },
    envFile,
  });
  assert.equal(config.inboundEarlyFlush, true);
  assert.equal(config.inboundAppendMerge, true);
  const summary = describeConfig(config);
  assert.equal(summary.inbound_early_flush, true);
  assert.equal(summary.inbound_append_merge, true);
  const serialized = JSON.stringify(summary);
  assert.equal(serialized.includes('super-secret-value'), false);
  assert.equal(serialized.includes('very-secret-token'), false);
});

test('V11-T3: inbox disabled forces early flush and append merge false even when envs are set', (t) => {
  const dir = tempDir(t);
  const envFile = writeEnv(dir, BASE_ENV);
  const config = loadConfig({
    env: {
      AGENT_LARK_INBOUND_EARLY_FLUSH: 'true',
      AGENT_LARK_INBOUND_APPEND_MERGE: 'true',
    },
    envFile,
  });
  assert.equal(config.inboundInboxDir, null);
  assert.equal(config.inboundEarlyFlush, false);
  assert.equal(config.inboundAppendMerge, false);
  const summary = describeConfig(config);
  assert.equal(summary.inbound_early_flush, false);
  assert.equal(summary.inbound_append_merge, false);
});

test('V11-T3: explicit and invalid early flush/append merge env values parse fail-safe when inbox enabled', (t) => {
  const dir = tempDir(t);
  const inboxPath = path.join(dir, 'inbound');
  const envFile = writeEnv(dir, BASE_ENV);
  const off = loadConfig({
    env: {
      AGENT_LARK_INBOUND_INBOX_DIR: inboxPath,
      AGENT_LARK_INBOUND_EARLY_FLUSH: 'off',
      AGENT_LARK_INBOUND_APPEND_MERGE: '0',
    },
    envFile,
  });
  assert.equal(off.inboundEarlyFlush, false);
  assert.equal(off.inboundAppendMerge, false);
  assert.equal(describeConfig(off).inbound_early_flush, false);
  assert.equal(describeConfig(off).inbound_append_merge, false);

  const unknown = loadConfig({
    env: {
      AGENT_LARK_INBOUND_INBOX_DIR: inboxPath,
      AGENT_LARK_INBOUND_EARLY_FLUSH: 'maybe',
      AGENT_LARK_INBOUND_APPEND_MERGE: '  ',
    },
    envFile,
  });
  assert.equal(unknown.inboundEarlyFlush, true);
  assert.equal(unknown.inboundAppendMerge, true);

  const on = loadConfig({
    env: {
      AGENT_LARK_INBOUND_INBOX_DIR: inboxPath,
      AGENT_LARK_INBOUND_EARLY_FLUSH: 'YES',
      AGENT_LARK_INBOUND_APPEND_MERGE: 'true',
    },
    envFile,
  });
  assert.equal(on.inboundEarlyFlush, true);
  assert.equal(on.inboundAppendMerge, true);
});

test('AGENT_LARK_INBOUND_SWEEP_CONCURRENCY defaults to 4 when inbox enabled, null when disabled, and validates >= 1', (t) => {
  const dir = tempDir(t);
  const inboxPath = path.join(dir, 'inbound');
  const envFile = writeEnv(dir, BASE_ENV);

  const disabled = loadConfig({
    env: { AGENT_LARK_INBOUND_SWEEP_CONCURRENCY: '8' },
    envFile,
  });
  assert.equal(disabled.inboundSweepConcurrency, null);
  assert.equal(describeConfig(disabled).inbound_sweep_concurrency, null);

  const defaults = loadConfig({
    env: { AGENT_LARK_INBOUND_INBOX_DIR: inboxPath },
    envFile,
  });
  assert.equal(defaults.inboundSweepConcurrency, 4);
  assert.equal(describeConfig(defaults).inbound_sweep_concurrency, 4);

  const custom = loadConfig({
    env: {
      AGENT_LARK_INBOUND_INBOX_DIR: inboxPath,
      AGENT_LARK_INBOUND_SWEEP_CONCURRENCY: '8',
    },
    envFile,
  });
  assert.equal(custom.inboundSweepConcurrency, 8);
  assert.equal(describeConfig(custom).inbound_sweep_concurrency, 8);

  const min = loadConfig({
    env: {
      AGENT_LARK_INBOUND_INBOX_DIR: inboxPath,
      AGENT_LARK_INBOUND_SWEEP_CONCURRENCY: '1',
    },
    envFile,
  });
  assert.equal(min.inboundSweepConcurrency, 1);

  for (const invalid of ['0', '-1', 'abc', '1.5']) {
    assert.throws(
      () =>
        loadConfig({
          env: {
            AGENT_LARK_INBOUND_INBOX_DIR: inboxPath,
            AGENT_LARK_INBOUND_SWEEP_CONCURRENCY: invalid,
          },
          envFile,
        }),
      /** @type {(error: any) => any} */ (
        (error) => error instanceof ConfigError && /AGENT_LARK_INBOUND_SWEEP_CONCURRENCY/.test(error.message)
      ),
      `AGENT_LARK_INBOUND_SWEEP_CONCURRENCY=${invalid}`,
    );
  }
});
