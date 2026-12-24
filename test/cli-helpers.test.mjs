import assert from 'node:assert/strict';
import test from 'node:test';

import {
  UsageError,
  argFlagName,
  assertTargetShape,
  collectConfigSecrets,
  consumeEnvFileFlag,
  loadCliConfig,
  oneLine,
  parseDoneEmojiFlag,
  parseValueToken,
  parseWrapperMetaFlags,
  prescanEnvFileArg,
  scrubSecrets,
  shouldResolveDefaultChatId,
  splitFlag,
  writeUsageError,
} from '../src/cli-helpers.mjs';
import { readPackageVersion, runVersionedCli } from '../src/cli-meta.mjs';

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
  assert.equal(
    prescanEnvFileArg(['--env-file', '/tmp/first.env', '--env-file=/tmp/second.env']),
    '/tmp/second.env',
  );
  // Ignores missing or flag-like values
  assert.equal(prescanEnvFileArg(['--env-file']), undefined);
  assert.equal(prescanEnvFileArg(['--env-file', '']), undefined);
  assert.equal(prescanEnvFileArg(['--env-file', '--dry-run']), undefined);
  assert.equal(prescanEnvFileArg(['--env-file=']), undefined);
});

test('shouldResolveDefaultChatId respects skipFlags, requiredFlags, and targetFlags', () => {
  // Reply-like: no requiredFlags, custom skipFlags
  const replySkip = ['--help', '-h', '--dry-run', '--ack-message-id'];
  assert.equal(
    shouldResolveDefaultChatId(['--text', 'hi'], { skipFlags: replySkip }),
    true,
  );
  assert.equal(
    shouldResolveDefaultChatId(['--text', 'hi', '--chat-id', 'oc_1'], { skipFlags: replySkip }),
    false,
  );
  assert.equal(
    shouldResolveDefaultChatId(['--text', 'hi', '--message-id=om_1'], { skipFlags: replySkip }),
    false,
  );
  assert.equal(
    shouldResolveDefaultChatId(['--ack-message-id', 'om_1'], { skipFlags: replySkip }),
    false,
  );
  assert.equal(
    shouldResolveDefaultChatId(['--text', 'hi', '--dry-run'], { skipFlags: replySkip }),
    false,
  );
  assert.equal(
    shouldResolveDefaultChatId(['--help'], { skipFlags: replySkip }),
    false,
  );

  // Table/Image-like: requiredFlags
  assert.equal(
    shouldResolveDefaultChatId(['--table', 't.json'], { requiredFlags: ['--table'] }),
    true,
  );
  assert.equal(
    shouldResolveDefaultChatId(['--json'], { requiredFlags: ['--table'] }),
    false,
  );
  assert.equal(
    shouldResolveDefaultChatId(['--table=t.json', '--chat-id=oc_1'], { requiredFlags: ['--table'] }),
    false,
  );

  // Decision-send-like: custom targetFlags + requiredFlags + skipFlags
  const sendOpts = {
    skipFlags: ['--help', '-h', '--dry-run', '--status'],
    requiredFlags: ['--request', '--template'],
    targetFlags: ['--chat-id'],
  };
  assert.equal(shouldResolveDefaultChatId(['--request', 'r.json'], sendOpts), true);
  assert.equal(shouldResolveDefaultChatId(['--template=pr-review'], sendOpts), true);
  assert.equal(
    shouldResolveDefaultChatId(['--request', 'r.json', '--message-id', 'om_1'], sendOpts),
    true,
  );
  assert.equal(
    shouldResolveDefaultChatId(['--request', 'r.json', '--chat-id', 'oc_1'], sendOpts),
    false,
  );
  assert.equal(
    shouldResolveDefaultChatId(['--request', 'r.json', '--status', 'req_1'], sendOpts),
    false,
  );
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
    () => assertTargetShape('chat', 123),
    (err) => err instanceof UsageError && err.message === '--chat-id must start with "oc_" (got "123").',
  );
});

test('scrubSecrets redacts configured secrets and percent-encoded variants', () => {
  assert.equal(
    scrubSecrets('failed with s3cr3t_val in error', ['s3cr3t_val']),
    'failed with [REDACTED] in error',
  );
  assert.equal(
    scrubSecrets('encoded %73%33%63%72%33%74 here', ['s3cr3t']),
    'encoded [REDACTED] here',
  );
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
  assert.equal(
    stderr.text,
    'agent-lark-bridge: duplicate --env-file\nRun with --help for usage.\n',
  );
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
