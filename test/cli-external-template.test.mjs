import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  main,
  parseDecisionSendArgs,
  UsageError,
} from '../src/decision-send-cli.mjs';

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const BIN = path.join(ROOT, 'bin', 'agent-lark-send.mjs');

function runCli(args, env = {}, cwd = ROOT) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env,
  });
}

function captureIo(env = {}) {
  let out = '';
  let err = '';
  return {
    stdout: { write: (chunk) => (out += chunk) },
    stderr: { write: (chunk) => (err += chunk) },
    env,
    get out() {
      return out;
    },
    get err() {
      return err;
    },
  };
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-cli-ext-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function definition(overrides = {}) {
  return {
    template_schema_version: '1.0',
    template: 'release-readiness',
    version: '1.0.0',
    description: 'Release readiness external template.',
    kind: 'approval',
    title_template: 'Release {{service}} {{version}}',
    summary_template: '**{{service}} {{version}}**\n\n{{release_summary}}',
    fields: [
      {
        name: 'service',
        type: 'string',
        required: true,
        single_line: true,
        max_length: 100,
        hint: 'Service name.',
      },
      {
        name: 'version',
        type: 'string',
        required: true,
        single_line: true,
        max_length: 64,
        hint: 'Version.',
      },
      {
        name: 'release_summary',
        type: 'string',
        required: true,
        max_length: 4000,
        hint: 'Summary.',
      },
    ],
    blocks: [
      {
        type: 'summary',
        markdown: '**{{service}} {{version}}**\n\n{{release_summary}}',
      },
    ],
    minimal_example: {
      request_id: 'req_cli_example_001',
      source_bot: 'release-bot',
      service: 'lark-bridge',
      version: 'v1.4.0',
      release_summary: 'Adds external template loading.',
    },
    ...overrides,
  };
}

function writeDefinition(filePath, overrides = {}) {
  fs.writeFileSync(filePath, JSON.stringify(definition(overrides), null, 2));
  return filePath;
}

function writeRequest(filePath) {
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      request_id: 'req_cli_ext_001',
      source_bot: 'release-bot',
      service: 'lark-bridge',
      version: 'v1.4.0',
      release_summary: 'Ready for release.',
    }),
  );
  return filePath;
}

test('parser supports loader flags, last occurrence wins, and rejects missing or empty values', () => {
  const parsed = parseDecisionSendArgs([
    '--template',
    'pr-review',
    '--request',
    'req.json',
    '--dry-run',
    '--template-file',
    'first.json',
    '--template-file',
    'second.json',
    '--templates-dir',
    'first-dir',
    '--templates-dir',
    'second-dir',
  ]);
  assert.equal(parsed.templateFile, 'second.json');
  assert.equal(parsed.templatesDir, 'second-dir');

  const listParsed = parseDecisionSendArgs([
    '--list-templates',
    '--template-file',
    'one.json',
    '--templates-dir',
    'dir',
  ]);
  assert.equal(listParsed.templateFile, 'one.json');
  assert.equal(listParsed.templatesDir, 'dir');

  for (const args of [
    ['--list-templates', '--template-file'],
    ['--list-templates', '--template-file', '--json'],
    ['--list-templates', '--template-file='],
    ['--list-templates', '--templates-dir'],
    ['--list-templates', '--templates-dir', '--json'],
    ['--list-templates', '--templates-dir='],
  ]) {
    assert.throws(() => parseDecisionSendArgs(args), UsageError);
  }
});

test('parser rejects loader flags in disallowed modes and allows template modes', () => {
  for (const args of [
    ['--request', 'req.json', '--dry-run', '--template-file', 'a.json'],
    ['--request', 'req.json', '--dry-run', '--templates-dir', 'dir'],
    ['--blocks-schema', '--template-file', 'a.json'],
    ['--blocks-schema', '--templates-dir', 'dir'],
    ['--invalidate', 'req_1', '--template-file', 'a.json'],
    ['--cancel', 'req_1', '--templates-dir', 'dir'],
    ['--apply', 'req_1', '--template-file', 'a.json'],
    ['--fail', 'req_1', '--templates-dir', 'dir'],
    ['--status', 'req_1', '--template-file', 'a.json'],
    ['--help', '--template-file', 'a.json'],
    ['--template-file', 'a.json', '--help'],
  ]) {
    assert.throws(
      () => parseDecisionSendArgs(args),
      (error) => error instanceof UsageError && /template-file|templates-dir/.test(error.message),
    );
  }
  for (const args of [
    ['--list-templates', '--template-file', 'a.json'],
    ['--template', 'pr-review', '--schema', '--templates-dir', 'dir'],
    ['--template', 'pr-review', '--request', 'req.json', '--dry-run', '--template-file', 'a.json'],
  ]) {
    assert.doesNotThrow(() => parseDecisionSendArgs(args));
  }
});

test('--list-templates loads explicit external file and dir and prints sorted descriptors', async (t) => {
  const dir = tmpDir(t);
  const file = writeDefinition(path.join(dir, 'release.json'));
  const templatesDir = path.join(dir, 'more');
  fs.mkdirSync(templatesDir);
  writeDefinition(path.join(templatesDir, 'alpha.json'), {
    template: 'alpha-external',
    description: 'Alpha external template.',
  });

  const result = runCli([
    '--list-templates',
    '--template-file',
    file,
    '--templates-dir',
    templatesDir,
    '--json',
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.endsWith('\n'), true);
  assert.equal(result.stdout.includes('\n  "ok": true'), true);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  const descriptors = payload.templates;
  const names = descriptors.map((entry) => entry.name);
  assert.deepEqual(names, [...names].sort());
  assert.equal(names.includes('release-readiness'), true);
  assert.equal(names.includes('alpha-external'), true);
  assert.equal(names.includes('pr-review'), true);
  const external = descriptors.find((entry) => entry.name === 'release-readiness');
  assert.deepEqual(external, {
    name: 'release-readiness',
    version: '1.0.0',
    description: 'Release readiness external template.',
    source: 'external',
  });
  const pr = descriptors.find((entry) => entry.name === 'pr-review');
  assert.equal(pr.source, 'builtin');

  const direct = captureIo({});
  const code = await main([
    '--list-templates',
    '--template-file',
    file,
  ], direct);
  assert.equal(code, 0);
  const directPayload = JSON.parse(direct.out);
  assert.equal(directPayload.templates.some((entry) => entry.name === 'release-readiness'), true);
});

test('env AGENT_LARK_TEMPLATES_DIR loads when no explicit flag and is ignored by explicit flags', (t) => {
  const dir = tmpDir(t);
  const envDir = path.join(dir, 'env-dir');
  fs.mkdirSync(envDir);
  writeDefinition(path.join(envDir, 'env-template.json'), {
    template: 'env-template',
    description: 'Loaded from env directory.',
  });
  const result = runCli(['--list-templates'], {
    AGENT_LARK_TEMPLATES_DIR: envDir,
  });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.templates.some((entry) => entry.name === 'env-template'), true);

  const explicitFile = writeDefinition(path.join(dir, 'explicit.json'), {
    template: 'explicit-template',
    description: 'Loaded from explicit file.',
  });
  const override = runCli(
    ['--list-templates', '--template-file', explicitFile],
    { AGENT_LARK_TEMPLATES_DIR: path.join(dir, 'missing-env-dir') },
  );
  assert.equal(override.status, 0, override.stderr);
  const overridePayload = JSON.parse(override.stdout);
  assert.equal(overridePayload.templates.some((entry) => entry.name === 'explicit-template'), true);
  assert.equal(overridePayload.templates.some((entry) => entry.name === 'env-template'), false);
});

test('external --schema, unknown templates, dry-run compile and JSON output work', async (t) => {
  const dir = tmpDir(t);
  const file = writeDefinition(path.join(dir, 'release.json'));
  const requestFile = writeRequest(path.join(dir, 'request.json'));

  const schemaResult = runCli([
    '--template',
    'release-readiness',
    '--schema',
    '--template-file',
    file,
  ]);
  assert.equal(schemaResult.status, 0, schemaResult.stderr);
  assert.equal(schemaResult.stderr, '');
  const schema = JSON.parse(schemaResult.stdout);
  assert.equal(schema.template, 'release-readiness');
  assert.equal(schema.schema_version, '1.0');
  assert.equal(schema.json_schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(schema.minimal_example.request_id, 'req_cli_example_001');

  const unknown = runCli([
    '--template',
    'missing-template',
    '--schema',
    '--template-file',
    file,
  ]);
  assert.equal(unknown.status, 2);
  const unknownPayload = JSON.parse(unknown.stdout);
  assert.equal(unknownPayload.code, 'UNKNOWN_TEMPLATE');
  assert.equal(unknownPayload.available_templates.includes('release-readiness'), true);
  assert.deepEqual(
    unknownPayload.available_templates,
    [...unknownPayload.available_templates].sort(),
  );

  const dryRun = runCli([
    '--template',
    'release-readiness',
    '--request',
    requestFile,
    '--dry-run',
    '--json',
    '--template-file',
    file,
  ]);
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.equal(dryRun.stderr, '');
  const compiled = JSON.parse(dryRun.stdout);
  assert.equal(compiled.ok, true);
  assert.equal(compiled.dry_run, true);
  assert.equal(compiled.template, 'release-readiness');
  assert.equal(compiled.request_id, 'req_cli_ext_001');
  assert.equal(compiled.card.schema, '2.0');
  assert.equal(compiled.card.header.title.content, '[release-readiness · release-bot] Release lark-bridge v1.4.0');
  assert.equal(Array.isArray(compiled.blocks), true);
  assert.equal(compiled.card.body.elements.length > 0, true);

  const direct = captureIo({});
  const code = await main([
    '--template',
    'release-readiness',
    '--request',
    requestFile,
    '--dry-run',
    '--json',
    '--template-file',
    file,
  ], direct);
  assert.equal(code, 0);
  assert.equal(JSON.parse(direct.out).ok, true);
});

test('loader failure in template modes returns compact JSON, scrubbed stderr and exit 2', async (t) => {
  const dir = tmpDir(t);
  const badFile = path.join(dir, 'bad.json');
  fs.writeFileSync(badFile, '{"template": }');
  const secret = 'sk-live/CLI_SECRET';
  const env = { LARK_APP_SECRET: secret };

  for (const args of [
    ['--list-templates', '--template-file', badFile],
    ['--template', 'release-readiness', '--schema', '--template-file', badFile],
    ['--template', 'release-readiness', '--request', path.join(dir, 'req.json'), '--dry-run', '--template-file', badFile],
  ]) {
    const direct = captureIo(env);
    const code = await main(args, direct);
    assert.equal(code, 2);
    assert.equal(direct.out.endsWith('\n'), true);
    assert.equal(direct.out.includes('\n  '), false);
    const payload = JSON.parse(direct.out);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'INVALID_JSON');
    assert.equal(payload.errors[0].basename, 'bad.json');
    assert.equal(direct.err, 'agent-lark-send: external template load failed (INVALID_JSON).\n');
    assert.equal(direct.out.includes(secret), false);
  }

  const cli = runCli(['--list-templates', '--template-file', badFile], env);
  assert.equal(cli.status, 2);
  assert.equal(cli.stderr, 'agent-lark-send: external template load failed (INVALID_JSON).\n');
  assert.equal(JSON.parse(cli.stdout).ok, false);
});

test('explicit loader flags outside template modes are UsageError exit 2 with no fs reads', async () => {
  for (const args of [
    ['--request', 'examples/pr-review-request.json', '--dry-run', '--template-file', '/nonexistent/template.json'],
    ['--blocks-schema', '--templates-dir', '/nonexistent/dir'],
    ['--invalidate', 'req_1', '--template-file', '/nonexistent/template.json'],
    ['--status', 'req_1', '--templates-dir', '/nonexistent/dir'],
  ]) {
    const direct = captureIo({});
    const code = await main(args, direct);
    assert.equal(code, 2);
    assert.equal(direct.out, '');
    assert.match(direct.err, /template-file|templates-dir/);
    assert.match(direct.err, /Run with --help for usage\./);
  }
});

test('env AGENT_LARK_TEMPLATES_DIR is ignored in non-template modes', (t) => {
  const dir = tmpDir(t);
  const rawRequest = path.join(dir, 'raw-request.json');
  fs.writeFileSync(
    rawRequest,
    JSON.stringify({
      request_id: 'req_raw_001',
      source_bot: 'raw-bot',
      kind: 'approval',
      title: 'Raw request title',
      summary: 'Raw request summary',
    }),
  );
  const result = runCli(
    ['--request', rawRequest, '--dry-run', '--json'],
    { AGENT_LARK_TEMPLATES_DIR: path.join(dir, 'missing-env-dir') },
  );
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.template, undefined);

  const blocks = runCli(
    ['--blocks-schema'],
    { AGENT_LARK_TEMPLATES_DIR: path.join(dir, 'missing-env-dir') },
  );
  assert.equal(blocks.status, 0, blocks.stderr);
});

test('active CLI secrets scrub external descriptors, schema, dry-run and loader errors', (t) => {
  const dir = tmpDir(t);
  const secret = 'sk-live/CLI_ACTIVE_SECRET';
  const file = path.join(dir, 'release.json');
  const def = definition({
    description: `Release ${secret} https://example.com/docs#section`,
  });
  def.fields[0].hint = `Hint ${secret}`;
  def.minimal_example.release_summary = `Summary ${secret}`;
  fs.writeFileSync(file, JSON.stringify(def));
  const requestFile = writeRequest(path.join(dir, 'request.json'));
  const env = { LARK_APP_SECRET: secret };

  const list = runCli(['--list-templates', '--template-file', file], env);
  assert.equal(list.status, 0, list.stderr);
  assert.equal(list.stdout.includes(secret), false);

  const schema = runCli(['--template', 'release-readiness', '--schema', '--template-file', file], env);
  assert.equal(schema.status, 0, schema.stderr);
  assert.equal(schema.stdout.includes(secret), false);
  const schemaPayload = JSON.parse(schema.stdout);
  assert.equal(schemaPayload.json_schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(schemaPayload.json_schema.description.includes('https://example.com/docs#section'), true);
  assert.equal(schemaPayload.minimal_example.release_summary.includes('[REDACTED]'), true);

  const dryRun = runCli(
    ['--template', 'release-readiness', '--request', requestFile, '--dry-run', '--json', '--template-file', file],
    env,
  );
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.equal(dryRun.stderr.includes(secret), false);
  assert.equal(dryRun.stdout.includes(secret), false);

  const invalidFile = path.join(dir, 'invalid.json');
  fs.writeFileSync(invalidFile, JSON.stringify(definition({ template: secret, description: `x ${secret}` })));
  const failed = runCli(['--list-templates', '--template-file', invalidFile], env);
  assert.equal(failed.status, 2);
  assert.equal(failed.stdout.includes(secret), false);
  assert.equal(failed.stderr.includes(secret), false);
  assert.equal(JSON.parse(failed.stdout).code, 'INVALID_EXTERNAL_TEMPLATE');
});

test('two loads of the same directory produce deterministic template descriptors', (t) => {
  const dir = tmpDir(t);
  writeDefinition(path.join(dir, 'b.json'), { template: 'b-template' });
  writeDefinition(path.join(dir, 'a.json'), { template: 'a-template' });
  const first = runCli(['--list-templates', '--templates-dir', dir]);
  const second = runCli(['--list-templates', '--templates-dir', dir]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(first.stdout, second.stdout);
});


test('relative ./ loader paths work for flags and env while .. stays rejected', (t) => {
  const dir = tmpDir(t);
  writeDefinition(path.join(dir, 't.json'));
  fs.mkdirSync(path.join(dir, 'templates'));
  writeDefinition(path.join(dir, 'templates', 'rel.json'), {
    template: 'rel-template',
  });

  const file = runCli(['--list-templates', '--template-file', './t.json', '--json'], {}, dir);
  assert.equal(file.status, 0, file.stderr);
  assert.equal(
    JSON.parse(file.stdout).templates.some((entry) => entry.name === 'release-readiness'),
    true,
  );

  const dirRes = runCli(['--list-templates', '--templates-dir', './templates', '--json'], {}, dir);
  assert.equal(dirRes.status, 0, dirRes.stderr);
  assert.equal(
    JSON.parse(dirRes.stdout).templates.some((entry) => entry.name === 'rel-template'),
    true,
  );

  const envRes = runCli(
    ['--list-templates', '--json'],
    { AGENT_LARK_TEMPLATES_DIR: './templates' },
    dir,
  );
  assert.equal(envRes.status, 0, envRes.stderr);
  assert.equal(
    JSON.parse(envRes.stdout).templates.some((entry) => entry.name === 'rel-template'),
    true,
  );

  const trav = runCli(
    ['--list-templates', '--template-file', './templates/../t.json', '--json'],
    {},
    dir,
  );
  assert.equal(trav.status, 2);
  assert.equal(JSON.parse(trav.stdout).code, 'TEMPLATE_PATH_UNSAFE');
});
