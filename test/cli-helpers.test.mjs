import assert from 'node:assert/strict';
import test from 'node:test';

import {
  UsageError,
  argFlagName,
  assertTargetShape,
  prescanEnvFileArg,
  scrubSecrets,
  shouldResolveDefaultChatId,
} from '../src/cli-helpers.mjs';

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

test('assertTargetShape validates om_ and oc_ prefixes', () => {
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
