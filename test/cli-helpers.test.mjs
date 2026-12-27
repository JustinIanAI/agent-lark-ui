import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ChannelAdapterError } from '../src/channels/contract.mjs';
import { resolveFeishuClient } from '../src/channels/feishu-runtime.mjs';
import {
  UsageError,
  argFlagName,
  assertTargetShape,
  bootstrapSendCli,
  collectConfigSecrets,
  consumeEnvFileFlag,
  createInboxClock,
  createLiveFeishuContext,
  loadCliConfig,
  oneLine,
  parseCliFlags,
  parseDoneEmojiFlag,
  parseStrictCliFlags,
  parseValueToken,
  parseWrapperMetaFlags,
  prescanEnvFileArg,
  readJsonInput,
  resolveAckSleep,
  resolveAndValidateTarget,
  scrubSecrets,
  shouldResolveDefaultChatId,
  splitFlag,
  writeUsageError,
} from '../src/cli-helpers.mjs';
import { readPackageVersion, runVersionedCli } from '../src/cli-meta.mjs';
import { ConfigError } from '../src/config.mjs';

function makeStream() {
  let text = '';
  return {
    write(chunk) {
      text += String(chunk);
    },
    get text() {
      return text;
    },
  };
}

test('UsageError sets name and message and extends Error', () => {
  const err = new UsageError('bad flag');
  assert.ok(err instanceof Error);
  assert.ok(err instanceof UsageError);
  assert.equal(err.name, 'UsageError');
  assert.equal(err.message, 'bad flag');
});

test('argFlagName strips =value from long flags and preserves other tokens', () => {
  assert.equal(argFlagName('--chat-id=oc_123'), '--chat-id');
  assert.equal(argFlagName('--chat-id'), '--chat-id');
  assert.equal(argFlagName('-h'), '-h');
  assert.equal(argFlagName('positional=value'), 'positional=value');
  assert.equal(argFlagName(null), '');
  assert.equal(argFlagName(undefined), '');
  assert.equal(argFlagName(42), '');
});

test('prescanEnvFileArg extracts --env-file in both space and equals forms', () => {
  assert.equal(prescanEnvFileArg([]), undefined);
  assert.equal(prescanEnvFileArg(['--env-file', '/tmp/.env']), '/tmp/.env');
  assert.equal(prescanEnvFileArg(['--env-file=/tmp/custom.env']), '/tmp/custom.env');
  assert.equal(prescanEnvFileArg(['--env-file', '/tmp/first.env', '--env-file=/tmp/second.env']), '/tmp/second.env');
  // Ignores missing or flag-like values
  assert.equal(prescanEnvFileArg(['--env-file']), undefined);
  assert.equal(prescanEnvFileArg(['--env-file', '']), undefined);
  assert.equal(prescanEnvFileArg(['--env-file', '--dry-run']), undefined);
  assert.equal(prescanEnvFileArg(['--env-file=']), undefined);
});

test('shouldResolveDefaultChatId respects skipFlags, requiredFlags, and targetFlags', () => {
  // Reply-like: no requiredFlags, custom skipFlags
  const replySkip = ['--help', '-h', '--dry-run', '--ack-message-id'];
  assert.equal(shouldResolveDefaultChatId(['--text', 'hi'], { skipFlags: replySkip }), true);
  assert.equal(shouldResolveDefaultChatId(['--text', 'hi', '--chat-id', 'oc_1'], { skipFlags: replySkip }), false);
  assert.equal(shouldResolveDefaultChatId(['--text', 'hi', '--message-id=om_1'], { skipFlags: replySkip }), false);
  assert.equal(shouldResolveDefaultChatId(['--ack-message-id', 'om_1'], { skipFlags: replySkip }), false);
  assert.equal(shouldResolveDefaultChatId(['--text', 'hi', '--dry-run'], { skipFlags: replySkip }), false);
  assert.equal(shouldResolveDefaultChatId(['--help'], { skipFlags: replySkip }), false);

  // Table/Image-like: requiredFlags
  assert.equal(shouldResolveDefaultChatId(['--table', 't.json'], { requiredFlags: ['--table'] }), true);
  assert.equal(shouldResolveDefaultChatId(['--json'], { requiredFlags: ['--table'] }), false);
  assert.equal(shouldResolveDefaultChatId(['--table=t.json', '--chat-id=oc_1'], { requiredFlags: ['--table'] }), false);

  // Decision-send-like: custom targetFlags + requiredFlags + skipFlags
  const sendOpts = {
    skipFlags: ['--help', '-h', '--dry-run', '--status'],
    requiredFlags: ['--request', '--template'],
    targetFlags: ['--chat-id'],
  };
  assert.equal(shouldResolveDefaultChatId(['--request', 'r.json'], sendOpts), true);
  assert.equal(shouldResolveDefaultChatId(['--template=pr-review'], sendOpts), true);
  assert.equal(shouldResolveDefaultChatId(['--request', 'r.json', '--message-id', 'om_1'], sendOpts), true);
  assert.equal(shouldResolveDefaultChatId(['--request', 'r.json', '--chat-id', 'oc_1'], sendOpts), false);
  assert.equal(shouldResolveDefaultChatId(['--request', 'r.json', '--status', 'req_1'], sendOpts), false);
});

test('assertTargetShape validates om_ and oc_ prefixes and rejects non-strings', () => {
  assert.doesNotThrow(() => assertTargetShape('message', 'om_123'));
  assert.doesNotThrow(() => assertTargetShape('chat', 'oc_456'));

  assert.throws(
    () => assertTargetShape('message', 'oc_123'),
    (err) => err instanceof UsageError && err.message === '--message-id must start with "om_" (got "oc_123").',
  );
  assert.throws(
    () => assertTargetShape('chat', 'om_456'),
    (err) => err instanceof UsageError && err.message === '--chat-id must start with "oc_" (got "om_456").',
  );
  assert.throws(
    () => assertTargetShape('message', null),
    (err) => err instanceof UsageError && err.message === '--message-id must start with "om_" (got "null").',
  );
  assert.throws(
    () => assertTargetShape('chat', /** @type {any} */ (123)),
    (err) => err instanceof UsageError && err.message === '--chat-id must start with "oc_" (got "123").',
  );
});

test('scrubSecrets redacts configured secrets and percent-encoded variants', () => {
  assert.equal(scrubSecrets('failed with s3cr3t_val in error', ['s3cr3t_val']), 'failed with [REDACTED] in error');
  assert.equal(scrubSecrets('encoded %73%33%63%72%33%74 here', ['s3cr3t']), 'encoded [REDACTED] here');
  assert.equal(scrubSecrets('clean message', ['', null, undefined]), 'clean message');
});

test('splitFlag splits --flag=value and leaves plain flags/positional tokens intact', () => {
  assert.deepEqual(splitFlag('--env-file=/tmp/a.env'), {
    flag: '--env-file',
    inlineValue: '/tmp/a.env',
    hasInline: true,
  });
  assert.deepEqual(splitFlag('--env-file='), {
    flag: '--env-file',
    inlineValue: '',
    hasInline: true,
  });
  assert.deepEqual(splitFlag('--env-file'), {
    flag: '--env-file',
    inlineValue: undefined,
    hasInline: false,
  });
  assert.deepEqual(splitFlag('-h'), {
    flag: '-h',
    inlineValue: undefined,
    hasInline: false,
  });
});

test('parseValueToken handles inline, next-token, empty inline, and missing/flag-like values', () => {
  assert.deepEqual(parseValueToken('--env-file', '/tmp/a.env', ['--env-file=/tmp/a.env'], 0), {
    value: '/tmp/a.env',
    nextIndex: 0,
  });
  assert.deepEqual(parseValueToken('--env-file', '', ['--env-file='], 0), {
    error: '--env-file requires a value',
  });
  assert.deepEqual(parseValueToken('--env-file', undefined, ['--env-file', '/tmp/a.env'], 0), {
    value: '/tmp/a.env',
    nextIndex: 1,
  });
  assert.deepEqual(parseValueToken('--env-file', undefined, ['--env-file'], 0), {
    error: '--env-file requires a value',
  });
  assert.deepEqual(parseValueToken('--env-file', undefined, ['--env-file', ''], 0), {
    error: '--env-file requires a value',
  });
  assert.deepEqual(parseValueToken('--env-file', undefined, ['--env-file', '--json'], 0), {
    error: '--env-file requires a value',
  });
});

test('consumeEnvFileFlag handles valid, empty --env-file=, duplicate --env-file, and non-matching tokens', () => {
  assert.equal(consumeEnvFileFlag(['--json'], 0, undefined), null);
  assert.deepEqual(consumeEnvFileFlag(['--env-file', '/tmp/a.env'], 0, undefined), {
    envFile: '/tmp/a.env',
    nextIndex: 1,
  });
  assert.deepEqual(consumeEnvFileFlag(['--env-file=/tmp/b.env'], 0, undefined), {
    envFile: '/tmp/b.env',
    nextIndex: 0,
  });
  assert.deepEqual(consumeEnvFileFlag(['--env-file='], 0, undefined), {
    error: '--env-file requires a value',
  });
  assert.deepEqual(consumeEnvFileFlag(['--env-file'], 0, undefined), {
    error: '--env-file requires a value',
  });
  assert.deepEqual(consumeEnvFileFlag(['--env-file', '--local-hitl'], 0, undefined), {
    error: '--env-file requires a value',
  });
  assert.deepEqual(consumeEnvFileFlag(['--env-file', '/tmp/b.env'], 0, '/tmp/a.env'), {
    error: 'duplicate --env-file',
  });
  assert.deepEqual(consumeEnvFileFlag(['--env-file=/tmp/b.env'], 0, '/tmp/a.env'), {
    error: 'duplicate --env-file',
  });
  assert.deepEqual(consumeEnvFileFlag(['--env-file='], 0, '/tmp/a.env'), {
    error: 'duplicate --env-file',
  });
});

test('parseDoneEmojiFlag rejects blank values and wraps invalid emoji errors as UsageError', () => {
  assert.equal(parseDoneEmojiFlag('DONE'), 'DONE');
  assert.equal(parseDoneEmojiFlag('none'), '');
  assert.throws(
    () => parseDoneEmojiFlag('   '),
    (err) => err instanceof UsageError && err.message === '--done-emoji must not be blank.',
  );
  assert.throws(
    () => parseDoneEmojiFlag('bad emoji!'),
    (err) => err instanceof UsageError,
  );
});

test('collectConfigSecrets filters non-empty secret fields', () => {
  assert.deepEqual(
    collectConfigSecrets({
      appSecret: 'sec_1',
      webhookUrl: 'https://example.test/hook',
      appId: 'cli_1',
    }),
    ['sec_1', 'https://example.test/hook', 'cli_1'],
  );
  assert.deepEqual(collectConfigSecrets({ appSecret: '', webhookUrl: null }), []);
  assert.deepEqual(collectConfigSecrets(null), []);
});

test('oneLine handles control characters and configurable whitespace collapsing', () => {
  assert.equal(oneLine('  hello\n\t  world  '), 'hello   world');
  assert.equal(oneLine('  hello\n\t  world  ', 300, { collapseWhitespace: true }), 'hello world');
  assert.equal(oneLine('abcdef', 4), 'abcd');
  assert.equal(oneLine(null), '');
});

test('writeUsageError formats stderr consistently and returns exit code 2', () => {
  const stderr = makeStream();
  const code = writeUsageError(stderr, 'agent-lark-bridge', 'duplicate --env-file');
  assert.equal(code, 2);
  assert.equal(stderr.text, 'agent-lark-bridge: duplicate --env-file\nRun with --help for usage.\n');
});

test('parseWrapperMetaFlags handles sole --version/-v and --help/-h', () => {
  const version = readPackageVersion();

  for (const flag of ['--version', '-v']) {
    const stdout = makeStream();
    const code = parseWrapperMetaFlags([flag], { stdout, usageText: 'USAGE\n' });
    assert.equal(code, 0);
    assert.equal(stdout.text, `${version}\n`);
  }

  for (const flag of ['--help', '-h']) {
    const stdout = makeStream();
    const code = parseWrapperMetaFlags([flag], { stdout, usageText: () => 'USAGE\n' });
    assert.equal(code, 0);
    assert.equal(stdout.text, 'USAGE\n');
  }

  const stdout = makeStream();
  assert.equal(parseWrapperMetaFlags(['--help', '--env-file', 'a'], { stdout, usageText: 'USAGE\n' }), null);
  assert.equal(stdout.text, '');
});

test('loadCliConfig forwards injected io options and overrides to loadConfig', () => {
  let received;
  const fakeExists = () => true;
  const fakeRead = () => '';
  const result = loadCliConfig(
    {
      env: { FOO: '1' },
      cwd: '/tmp/work',
      packageRoot: '/tmp/pkg',
      existsSync: fakeExists,
      readFileSync: fakeRead,
      loadConfig(opts) {
        received = opts;
        return { ok: true };
      },
    },
    { envFile: '/tmp/a.env', requireWebhook: false },
  );
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(received, {
    env: { FOO: '1' },
    cwd: '/tmp/work',
    packageRoot: '/tmp/pkg',
    existsSync: fakeExists,
    readFileSync: fakeRead,
    envFile: '/tmp/a.env',
    requireWebhook: false,
  });
});

test('runVersionedCli short-circuits sole version flags and delegates other args to main', async () => {
  for (const flag of ['--version', '-v']) {
    const stdout = makeStream();
    let exitCode;
    let called = false;
    const code = await runVersionedCli(
      async () => {
        called = true;
        return 1;
      },
      {
        argv: [flag],
        stdout,
        setExitCode: (c) => {
          exitCode = c;
        },
        readVersion: () => '9.9.9',
      },
    );
    assert.equal(called, false);
    assert.equal(code, 0);
    assert.equal(exitCode, 0);
    assert.equal(stdout.text, '9.9.9\n');
  }

  const stdout = makeStream();
  let exitCode;
  let passedArgv;
  const code = await runVersionedCli(
    async (argv) => {
      passedArgv = argv;
      return 2;
    },
    {
      argv: ['--help'],
      stdout,
      setExitCode: (c) => {
        exitCode = c;
      },
    },
  );
  assert.deepEqual(passedArgv, ['--help']);
  assert.equal(code, 2);
  assert.equal(exitCode, 2);
  assert.equal(stdout.text, '');
});

test('parseCliFlags parses boolean flags, inline and space value flags, transforms, and onValue', () => {
  const result = parseCliFlags(['--mode=CARD', '--image', './a.png', '--store', '/tmp/s.json', '--json', '-h'], {
    defaults: {
      mode: 'image',
      image: '',
      store: 'default',
      storeExplicit: false,
      json: false,
      help: false,
    },
    booleanFlags: { '--json': 'json', '-h': 'help', '--help': 'help' },
    valueFlags: {
      '--mode': { key: 'mode', transform: (v) => v.toLowerCase() },
      '--image': 'image',
      '--store': {
        onValue: (v, opts) => {
          opts.store = v;
          opts.storeExplicit = true;
        },
      },
    },
  });

  assert.deepEqual(result, {
    mode: 'card',
    image: './a.png',
    store: '/tmp/s.json',
    storeExplicit: true,
    json: true,
    help: true,
  });
});

test('parseCliFlags enforces error branches, custom error factories, and configurable isFlagToken boundary', () => {
  const customErr = () => new UsageError('CUSTOM_FLAG_ERROR');
  const config = {
    defaults: { text: '', intent: undefined, json: false },
    booleanFlags: { '--json': 'json' },
    valueFlags: {
      '--text': 'text',
      '--intent': { key: 'intent', missingError: customErr, emptyError: customErr },
    },
  };

  assert.throws(
    () => parseCliFlags([''], config),
    (err) => err instanceof UsageError && err.message === 'Unexpected empty argument.',
  );
  assert.throws(
    () => parseCliFlags([/** @type {any} */ (null)], config),
    (err) => err instanceof UsageError && err.message === 'Unexpected empty argument.',
  );
  assert.throws(
    () => parseCliFlags(['positional'], config),
    (err) => err instanceof UsageError && err.message === 'Unexpected argument: positional',
  );
  assert.throws(
    () => parseCliFlags(['--json=true'], config),
    (err) => err instanceof UsageError && err.message === 'Option --json does not take a value.',
  );
  assert.throws(
    () => parseCliFlags(['--unknown', '1'], config),
    (err) => err instanceof UsageError && err.message === 'Unknown option: --unknown',
  );
  assert.throws(
    () => parseCliFlags(['--text'], config),
    (err) => err instanceof UsageError && err.message === 'Missing value for --text.',
  );
  assert.throws(
    () => parseCliFlags(['--text', '--json'], config),
    (err) => err instanceof UsageError && err.message === 'Missing value for --text.',
  );
  assert.throws(
    () => parseCliFlags(['--text='], config),
    (err) => err instanceof UsageError && err.message === 'Empty value for --text.',
  );
  assert.throws(
    () => parseCliFlags(['--intent'], config),
    (err) => err instanceof UsageError && err.message === 'CUSTOM_FLAG_ERROR',
  );
  assert.throws(
    () => parseCliFlags(['--intent', '--json'], config),
    (err) => err instanceof UsageError && err.message === 'CUSTOM_FLAG_ERROR',
  );
  assert.throws(
    () => parseCliFlags(['--intent='], config),
    (err) => err instanceof UsageError && err.message === 'CUSTOM_FLAG_ERROR',
  );

  // Default boundary allows unknown --foo strings as values (flag-set membership check)
  const withDefaultBoundary = parseCliFlags(['--text', '--not-a-known-flag'], config);
  assert.equal(withDefaultBoundary.text, '--not-a-known-flag');

  // Custom -- prefix boundary rejects any --* token as a value
  assert.throws(
    () =>
      parseCliFlags(['--text', '--not-a-known-flag'], {
        ...config,
        isFlagToken: (token) => typeof token === 'string' && token.startsWith('--'),
      }),
    (err) => err instanceof UsageError && err.message === 'Missing value for --text.',
  );
});

test('resolveAndValidateTarget applies defaultChatId, checks exclusivity, dry-run requirement, and target shape', () => {
  // Applies valid defaultChatId on live run
  const liveOpts = { dryRun: false, messageId: '', chatId: '' };
  resolveAndValidateTarget(liveOpts, { defaultChatId: 'oc_default123' });
  assert.equal(liveOpts.chatId, 'oc_default123');

  // Rejects invalid defaultChatId
  assert.throws(
    () => resolveAndValidateTarget({ dryRun: false, messageId: '', chatId: '' }, { defaultChatId: 'bad_id' }),
    (err) =>
      err instanceof UsageError && err.message === 'FEISHU_CHAT_ID/LARK_CHAT_ID must be a Feishu chat id (oc_...)',
  );

  // Ignores defaultChatId on dry-run and allows missing target when requireTargetOnDryRun is false
  const dryOpts = { dryRun: true, messageId: '', chatId: '' };
  resolveAndValidateTarget(dryOpts, { defaultChatId: 'oc_default123' });
  assert.equal(dryOpts.chatId, '');

  // Requires target on dry-run when requireTargetOnDryRun is true
  assert.throws(
    () => resolveAndValidateTarget({ dryRun: true, messageId: '', chatId: '' }, { requireTargetOnDryRun: true }),
    (err) => err instanceof UsageError && err.message === 'One of --message-id or --chat-id is required.',
  );

  // Requires target on live run when no defaultChatId
  assert.throws(
    () => resolveAndValidateTarget({ dryRun: false, messageId: '', chatId: '' }),
    (err) => err instanceof UsageError && err.message === 'One of --message-id or --chat-id is required.',
  );

  // Enforces mutual exclusivity
  assert.throws(
    () => resolveAndValidateTarget({ dryRun: false, messageId: 'om_123', chatId: 'oc_456' }),
    (err) => err instanceof UsageError && err.message === 'Use exactly one of --message-id or --chat-id.',
  );

  // Validates prefixes via assertTargetShape
  assert.throws(
    () => resolveAndValidateTarget({ dryRun: false, messageId: 'bad_msg', chatId: '' }),
    (err) => err instanceof UsageError && err.message === '--message-id must start with "om_" (got "bad_msg").',
  );
  assert.throws(
    () => resolveAndValidateTarget({ dryRun: false, messageId: '', chatId: 'bad_chat' }),
    (err) => err instanceof UsageError && err.message === '--chat-id must start with "oc_" (got "bad_chat").',
  );
});

test('bootstrapSendCli handles eager/lazy defaultChatId, UsageError, --help, and dry-run env-file validation', () => {
  // --help returns exitCode 0 and prints usage
  const helpOut = makeStream();
  const helpErr = makeStream();
  const helpBoot = bootstrapSendCli(
    ['--help'],
    { stdout: helpOut, stderr: helpErr },
    {
      programName: 'test-cli',
      usage: 'USAGE TEXT',
      parseArgs: () => ({ help: true }),
    },
  );
  assert.equal(helpBoot.ok, false);
  if (!helpBoot.ok) assert.equal(helpBoot.exitCode, 0);
  assert.equal(helpOut.text, 'USAGE TEXT\n');
  assert.equal(helpErr.text, '');

  // UsageError prints message + help hint and returns exitCode 2
  const errOut = makeStream();
  const errErr = makeStream();
  const errBoot = bootstrapSendCli(
    ['--bad'],
    { stdout: errOut, stderr: errErr },
    {
      programName: 'test-cli',
      usage: 'USAGE TEXT',
      parseArgs: () => {
        throw new UsageError('Unknown option: --bad');
      },
    },
  );
  assert.equal(errBoot.ok, false);
  if (!errBoot.ok) assert.equal(errBoot.exitCode, 2);
  assert.equal(errErr.text, 'test-cli: Unknown option: --bad\nRun with --help for usage.\n');

  // Non-UsageError (e.g. ConfigError) prints message without help hint and returns exitCode 2
  const cfgErr = makeStream();
  const cfgBoot = bootstrapSendCli(
    [],
    { stdout: makeStream(), stderr: cfgErr },
    {
      programName: 'test-cli',
      usage: 'USAGE TEXT',
      parseArgs: () => {
        throw new ConfigError('Bad config');
      },
    },
  );
  assert.equal(cfgBoot.ok, false);
  if (!cfgBoot.ok) assert.equal(cfgBoot.exitCode, 2);
  assert.equal(cfgErr.text, 'test-cli: Bad config\n');

  // Eager defaultChatId resolution passes resolved chat_id
  let receivedParserOpts = /** @type {any} */ (undefined);
  const eagerBoot = bootstrapSendCli(
    ['--table', 't.json'],
    { stdout: makeStream(), stderr: makeStream(), env: { FEISHU_CHAT_ID: 'oc_eager123' }, existsSync: () => false },
    {
      programName: 'test-cli',
      usage: 'USAGE TEXT',
      defaultChatOptions: { requiredFlags: ['--table'] },
      parseArgs: (_argv, parserOpts) => {
        receivedParserOpts = parserOpts;
        return { help: false, dryRun: false };
      },
    },
  );
  assert.equal(eagerBoot.ok, true);
  assert.equal(receivedParserOpts.defaultChatId, 'oc_eager123');

  // Lazy defaultChatId resolution only resolves when callback is invoked
  let lazyCalls = 0;
  const lazyBoot = bootstrapSendCli(
    ['--request', 'r.json'],
    {
      stdout: makeStream(),
      stderr: makeStream(),
      env: { FEISHU_CHAT_ID: 'oc_lazy456' },
      existsSync: () => {
        lazyCalls += 1;
        return false;
      },
    },
    {
      programName: 'test-cli',
      usage: 'USAGE TEXT',
      defaultChatOptions: { requiredFlags: ['--request'], targetFlags: ['--chat-id'] },
      lazyDefaultChatId: true,
      validateDryRunEnvFile: false,
      parseArgs: (_argv, parserOpts) => {
        assert.equal(typeof parserOpts.resolveDefaultChatId, 'function');
        assert.equal(lazyCalls, 0);
        return { help: false, dryRun: false, chatId: parserOpts.resolveDefaultChatId() };
      },
    },
  );
  assert.equal(lazyBoot.ok, true);
  if (lazyBoot.ok) assert.equal(lazyBoot.opts.chatId, 'oc_lazy456');

  // Dry-run explicit missing --env-file returns exitCode 2
  const envErr = makeStream();
  const envBoot = bootstrapSendCli(
    ['--dry-run', '--env-file', '/nonexistent/.env'],
    { stdout: makeStream(), stderr: envErr, env: {}, existsSync: () => false },
    {
      programName: 'test-cli',
      usage: 'USAGE TEXT',
      parseArgs: () => ({ help: false, dryRun: true, envFile: '/nonexistent/.env' }),
    },
  );
  assert.equal(envBoot.ok, false);
  if (!envBoot.ok) assert.equal(envBoot.exitCode, 2);
  assert.match(envErr.text, /^test-cli: /);
});

test('createInboxClock follows io.inboxNow -> io.now -> Date.now finite-number fallback chain', () => {
  assert.equal(createInboxClock({ inboxNow: () => 1000, now: () => 2000 })(), 1000);
  assert.equal(
    createInboxClock({
      inboxNow: () => Number.NaN,
      now: () => 2000,
    })(),
    2000,
  );
  assert.equal(
    createInboxClock({
      inboxNow: () => {
        throw new Error('boom');
      },
      now: () => 3000,
    })(),
    3000,
  );
  const before = Date.now();
  const fallbackVal = createInboxClock({
    inboxNow: () => Number.POSITIVE_INFINITY,
    now: () => {
      throw new Error('boom');
    },
  })();
  const after = Date.now();
  assert.ok(fallbackVal >= before && fallbackVal <= after);
});

test('resolveAckSleep prefers io.sleep, falls back to io.waitSleep, else returns undefined', () => {
  const sleepA = async () => {};
  const sleepB = async () => {};
  assert.equal(resolveAckSleep({ sleep: sleepA, waitSleep: sleepB }), sleepA);
  assert.equal(resolveAckSleep({ waitSleep: sleepB }), sleepB);
  assert.equal(resolveAckSleep({}), undefined);
  assert.equal(resolveAckSleep(undefined), undefined);
});

test('parseStrictCliFlags parses boolean, inline, and space-separated flags and rejects invalid/duplicate input', () => {
  const config = {
    defaults: {
      envFile: undefined,
      client: undefined,
      force: false,
      help: false,
    },
    booleanFlags: {
      '--force': 'force',
      '--help': 'help',
      '-h': 'help',
    },
    valueFlags: new Map([
      ['--env-file', 'envFile'],
      ['--client', 'client'],
    ]),
  };

  assert.deepEqual(parseStrictCliFlags(['--client=codex', '--env-file', '/tmp/a.env', '--force', '-h'], config), {
    options: {
      envFile: '/tmp/a.env',
      client: 'codex',
      force: true,
      help: true,
    },
  });

  // Plain object valueFlags works too
  assert.deepEqual(
    parseStrictCliFlags(['--client', 'claude'], {
      ...config,
      valueFlags: { '--client': 'client', '--env-file': 'envFile' },
    }),
    {
      options: {
        envFile: undefined,
        client: 'claude',
        force: false,
        help: false,
      },
    },
  );

  // Unknown flags (inline, long, short, and boolean flag given inline value)
  assert.deepEqual(parseStrictCliFlags(['--nope'], config), { error: 'unknown option: --nope' });
  assert.deepEqual(parseStrictCliFlags(['-x'], config), { error: 'unknown option: -x' });
  assert.deepEqual(parseStrictCliFlags(['--nope=1'], config), { error: 'unknown option: --nope' });
  assert.deepEqual(parseStrictCliFlags(['--force=true'], config), { error: 'unknown option: --force' });

  // Missing, empty, or flag-like values
  assert.deepEqual(parseStrictCliFlags(['--client='], config), { error: '--client requires a value' });
  assert.deepEqual(parseStrictCliFlags(['--client'], config), { error: '--client requires a value' });
  assert.deepEqual(parseStrictCliFlags(['--client', ''], config), { error: '--client requires a value' });
  assert.deepEqual(parseStrictCliFlags(['--client', '--force'], config), { error: '--client requires a value' });

  // Duplicate value flags (both space and inline forms)
  assert.deepEqual(parseStrictCliFlags(['--client', 'codex', '--client', 'claude'], config), {
    error: 'duplicate --client',
  });
  assert.deepEqual(parseStrictCliFlags(['--client=codex', '--client=claude'], config), {
    error: 'duplicate --client',
  });

  // Unexpected positional argument
  assert.deepEqual(parseStrictCliFlags(['extra-arg'], config), { error: 'unexpected argument: extra-arg' });
});

test('readJsonInput reads files and stdin and formats parameterized UsageError messages', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-json-input-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const validFile = path.join(dir, 'valid.json');
  fs.writeFileSync(validFile, JSON.stringify({ hello: 'world' }), 'utf8');
  const invalidFile = path.join(dir, 'invalid.json');
  fs.writeFileSync(invalidFile, '{not valid json', 'utf8');

  // File read
  assert.deepEqual(await readJsonInput(validFile, { flag: '--request', label: 'request' }), { hello: 'world' });

  // Stdin read
  let encodingSet = '';
  const fakeStdin = {
    setEncoding(enc) {
      encodingSet = enc;
    },
    async *[Symbol.asyncIterator]() {
      yield '{"ok":';
      yield 'true}';
    },
  };
  assert.deepEqual(await readJsonInput('-', { stdin: fakeStdin, flag: '--table', label: 'table' }), { ok: true });
  assert.equal(encodingSet, 'utf8');

  // Unavailable stdin
  await assert.rejects(
    () => readJsonInput('-', { stdin: {}, flag: '--table', label: 'table' }),
    (err) => err instanceof UsageError && err.message === 'Cannot read table: stdin is not available for --table -.',
  );

  // ENOENT
  const missingFile = path.join(dir, 'missing.json');
  await assert.rejects(
    () => readJsonInput(missingFile, { flag: '--request', label: 'request' }),
    (err) => err instanceof UsageError && err.message === `Request file not found: ${missingFile}`,
  );

  // Non-ENOENT read error (reading a directory)
  await assert.rejects(
    () => readJsonInput(dir, { flag: '--table', label: 'table' }),
    (err) => err instanceof UsageError && err.message.startsWith('Cannot read table: '),
  );

  // Invalid JSON
  await assert.rejects(
    () => readJsonInput(invalidFile, { flag: '--table', label: 'table' }),
    (err) => err instanceof UsageError && err.message.startsWith('Table file is not valid JSON: '),
  );
});

test('createLiveFeishuContext handles config errors, redacts secrets on stderr logger, and resolves clients lazily', async () => {
  // Missing config -> exit 2 with prefixed error
  const errLines = [];
  const failed = createLiveFeishuContext(
    {
      env: {},
      existsSync: () => false,
    },
    {
      programName: 'agent-lark-table',
      stderrWrite: (line) => errLines.push(line),
    },
  );
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.equal(failed.exitCode, 2);
  assert.equal(errLines.length, 1);
  assert.match(errLines[0], /^agent-lark-table: /);

  // Valid config -> redacted logger + lazy client creation via io.sdk
  const logLines = [];
  let sdkConstructed = 0;
  const fakeSdk = {
    Domain: { Feishu: 'https://open.feishu.cn', Lark: 'https://open.larksuite.com' },
    LoggerLevel: { warn: 2 },
    Client: class FakeClient {
      constructor(opts) {
        sdkConstructed += 1;
        this.opts = opts;
      }
    },
  };
  const live = createLiveFeishuContext(
    {
      env: {
        LARK_APP_ID: 'cli_test_app',
        LARK_APP_SECRET: 'secret_test',
      },
      existsSync: () => false,
      sdk: fakeSdk,
    },
    {
      programName: 'agent-lark-reply',
      stderrWrite: (line) => logLines.push(line),
    },
  );
  assert.equal(live.ok, true);
  if (!live.ok) return;

  // Lazy: SDK client is not constructed until resolveClient() is invoked
  assert.equal(sdkConstructed, 0);

  live.logger.warn('leak check secret_test');
  assert.ok(logLines.some((line) => line.includes('[REDACTED]') && !line.includes('secret_test')));

  const client = await live.resolveClient();
  assert.equal(sdkConstructed, 1);
  assert.equal(client.opts.appId, 'cli_test_app');

  // Injected io.client bypasses SDK construction
  const injectedClient = { marker: 'direct' };
  const direct = createLiveFeishuContext(
    {
      env: {
        LARK_APP_ID: 'cli_test_app',
        LARK_APP_SECRET: 'secret_test',
      },
      existsSync: () => false,
      client: injectedClient,
    },
    {
      programName: 'agent-lark-image',
      stderrWrite: () => {},
    },
  );
  assert.equal(direct.ok, true);
  if (direct.ok) {
    assert.equal(await direct.resolveClient(), injectedClient);
  }
});

test('resolveFeishuClient returns injected client, constructs from sdk+config, and rejects missing config', async () => {
  const injected = { id: 'client-1' };
  assert.equal(await resolveFeishuClient({ client: injected }), injected);

  await assert.rejects(
    () => resolveFeishuClient({}),
    (err) => err instanceof ChannelAdapterError && err.message.includes('Feishu client requires'),
  );

  const sdk = {
    Domain: { Feishu: 'https://open.feishu.cn', Lark: 'https://open.larksuite.com' },
    LoggerLevel: { warn: 2 },
    Client: class FakeClient {
      constructor(opts) {
        this.opts = opts;
      }
    },
  };
  const built = await resolveFeishuClient({
    sdk,
    config: { appId: 'cli_a', appSecret: 'sec_b', feishuDomain: 'feishu' },
  });
  assert.equal(built.opts.appId, 'cli_a');
});
