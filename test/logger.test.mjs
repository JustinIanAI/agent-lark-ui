import test from 'node:test';
import assert from 'node:assert/strict';

import { createLogger } from '../src/logger.mjs';

function captureSink() {
  const lines = [];
  const push = (line) => lines.push(line);
  return { lines, sink: { debug: push, info: push, warn: push, error: push } };
}

test('logger emits level, timestamp and structured fields', () => {
  const { lines, sink } = captureSink();
  const logger = createLogger({
    level: 'debug',
    sink,
    now: () => '2026-01-01T00:00:00.000Z',
  });

  logger.info('hello', { message_id: 'om_1' });
  assert.equal(lines.length, 1);
  assert.match(
    lines[0],
    /^\[2026-01-01T00:00:00\.000Z\] \[info\] hello \{"message_id":"om_1"\}$/,
  );
});

test('logger respects the configured threshold', () => {
  const { lines, sink } = captureSink();
  const logger = createLogger({ level: 'warn', sink, now: () => 't' });

  logger.debug('debug');
  logger.info('info');
  logger.warn('warn');
  logger.error('error');

  assert.equal(lines.length, 2);
  assert.match(lines[0], /\[warn\]/);
  assert.match(lines[1], /\[error\]/);
});

test('logger redacts secrets in messages and fields', () => {
  const { lines, sink } = captureSink();
  const secret = 'app-secret-value';
  const webhook = 'https://agent.example.com/hook/top-secret-token';
  const logger = createLogger({
    level: 'debug',
    sink,
    now: () => 't',
    secrets: [secret, webhook],
  });

  logger.error(`failed with ${secret}`, { url: webhook, error: new Error(secret) });

  const output = lines.join('\n');
  assert.equal(output.includes(secret), false);
  assert.equal(output.includes('top-secret-token'), false);
  assert.equal(output.includes('[REDACTED]'), true);
});

test('logger serializes circular fields safely', () => {
  const { lines, sink } = captureSink();
  const logger = createLogger({ level: 'info', sink, now: () => 't' });
  const value = { name: 'x' };
  value.self = value;

  logger.info('circular', value);
  assert.match(lines[0], /\[circular\]/);
});
