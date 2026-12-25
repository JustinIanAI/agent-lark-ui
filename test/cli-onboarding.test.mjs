import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runDoctor } from '../src/cli-doctor.mjs';
import { runInit } from '../src/cli-init.mjs';
import { runAgentLarkUi } from '../src/cli.mjs';

// Keep parallel timing-sensitive existing suites ahead of this file's CPU work.
try {
  os.setPriority(0, 19);
} catch {
  // Best-effort on platforms without process priority support.
}

function tmpDir(t, prefix = 'agent-lark-cli-onboarding-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(dir, name, contents, mode) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, 'utf8');
  if (mode !== undefined) fs.chmodSync(file, mode);
  return file;
}

function makeStream() {
  let out = '';
  return {
    write(chunk) {
      out += String(chunk);
    },
    get text() {
      return out;
    },
  };
}

function makePkgRoot(dir, version = '1.0.0') {
  const pkgRoot = path.join(dir, 'pkg');
  fs.mkdirSync(pkgRoot, { recursive: true });
  fs.writeFileSync(path.join(pkgRoot, 'package.json'), JSON.stringify({ name: 'agent-lark-ui', version }), 'utf8');
  return pkgRoot;
}

const CHECK_NAMES = [
  'node_version',
  'package_version',
  'env_file',
  'app_id',
  'app_secret',
  'chat_id_default',
  'hitl_store',
  'store_writable',
  'webhook_url',
];

const SECRET_SENTINEL = 'secret-sentinel-9f3a7c';
const APP_ID_SENTINEL = 'cli_test_app_sentinel';
const CHAT_SENTINEL = 'oc_1234567890abcdef';
const WEBHOOK_TOKEN_SENTINEL = 'webhook-token-sentinel-77aa';
const WEBHOOK_URL = `https://open.feishu.cn/open-apis/bot/v2/hook/${WEBHOOK_TOKEN_SENTINEL}`;

function fullEnvFile(dir, extra = '') {
  const storePath = path.join(dir, 'store', 'hitl-requests.json');
  const envFile = writeFile(
    dir,
    'agent.env',
    [
      `LARK_APP_ID=${APP_ID_SENTINEL}`,
      `LARK_APP_SECRET=${SECRET_SENTINEL}`,
      `FEISHU_CHAT_ID=${CHAT_SENTINEL}`,
      `AGENT_HITL_STORE=${storePath}`,
      `AGENT_WEBHOOK_URL=${WEBHOOK_URL}`,
      extra,
      '',
    ].join('\n'),
  );
  return { envFile, storePath };
}

function snapshotTree(root) {
  const entries = [];
  const walk = (current) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const stat = fs.lstatSync(full);
      const rel = path.relative(root, full);
      if (stat.isDirectory()) {
        entries.push({ rel, type: 'dir', mode: stat.mode & 0o777 });
        walk(full);
      } else {
        entries.push({
          rel,
          type: 'file',
          mode: stat.mode & 0o777,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          content: fs.readFileSync(full, 'utf8'),
        });
      }
    }
  };
  walk(root);
  return entries;
}

async function runDoctorJson(argv, io) {
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runDoctor(argv, { ...io, stdout, stderr });
  let json = null;
  if (stdout.text.trim() !== '') json = JSON.parse(stdout.text);
  return { code, stdout: stdout.text, stderr: stderr.text, json };
}

// ── S1-T5: doctor ──────────────────────────────────────────────────────────

test('doctor JSON shape, exact check order, fully configured fixture exits 0 and never echoes values', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const { envFile, storePath } = fullEnvFile(dir);
  const { code, json, stdout, stderr } = await runDoctorJson(['--env-file', envFile, '--json'], {
    env: {},
    cwd: dir,
    packageRoot: pkgRoot,
  });

  assert.equal(code, 0);
  assert.equal(stderr, '');
  assert.equal(json.ok, true);
  assert.equal(json.version, '1.0.0');
  assert.equal(json.env_file, path.resolve(envFile));
  assert.equal(json.store_path, path.resolve(storePath));
  assert.deepEqual(
    json.checks.map((check) => check.name),
    CHECK_NAMES,
  );
  for (const check of json.checks) {
    assert.equal(check.status, 'ok', `${check.name} should be ok`);
    assert.equal(typeof check.detail, 'string');
    assert.ok(check.detail.length > 0);
    if ('hint' in check) assert.equal(typeof check.hint, 'string');
  }
  for (const forbidden of [SECRET_SENTINEL, APP_ID_SENTINEL, WEBHOOK_TOKEN_SENTINEL, CHAT_SENTINEL]) {
    assert.ok(!stdout.includes(forbidden), `stdout must not contain ${forbidden}`);
  }
});

test('doctor human output has one line per check with optional hint lines', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const { envFile } = fullEnvFile(dir);
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runDoctor(['--env-file', envFile], {
    env: {},
    cwd: dir,
    packageRoot: pkgRoot,
    stdout,
    stderr,
  });
  assert.equal(code, 0);
  assert.equal(stderr.text, '');
  for (const name of CHECK_NAMES) {
    assert.match(stdout.text, new RegExp(`^ok ${name}: `, 'm'));
  }
  assert.ok(!stdout.text.includes(SECRET_SENTINEL));
  assert.ok(!stdout.text.includes(APP_ID_SENTINEL));
  assert.ok(!stdout.text.includes(WEBHOOK_TOKEN_SENTINEL));
});

test('doctor reports missing credentials as fail, optional items as warn, and exits 1', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const { code, json } = await runDoctorJson(['--json'], {
    env: {},
    cwd: dir,
    packageRoot: pkgRoot,
  });
  assert.equal(code, 1);
  assert.equal(json.ok, false);
  const byName = Object.fromEntries(json.checks.map((c) => [c.name, c]));
  assert.equal(byName.node_version.status, 'ok');
  assert.equal(byName.package_version.status, 'ok');
  assert.equal(byName.env_file.status, 'warn');
  assert.equal(byName.env_file.detail, 'no env file found; using process environment only');
  assert.equal(byName.app_id.status, 'fail');
  assert.equal(byName.app_secret.status, 'fail');
  assert.equal(byName.chat_id_default.status, 'warn');
  assert.equal(byName.hitl_store.status, 'warn');
  assert.equal(byName.store_writable.status, 'ok');
  assert.equal(byName.webhook_url.status, 'warn');
  assert.equal(json.store_path, path.resolve(pkgRoot, '.runtime', 'hitl-requests.json'));
  assert.ok(!fs.existsSync(path.join(pkgRoot, '.runtime')));
});

test('doctor invalid chat id and invalid webhook fail without echoing values', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const badChat = 'not-a-chat-id-sentinel';
  const badWebhook = 'not a url webhook-sentinel-xyz';
  const { code, json, stdout } = await runDoctorJson(['--json'], {
    env: {
      FEISHU_CHAT_ID: badChat,
      AGENT_WEBHOOK_URL: badWebhook,
    },
    cwd: dir,
    packageRoot: pkgRoot,
  });
  assert.equal(code, 1);
  const byName = Object.fromEntries(json.checks.map((c) => [c.name, c]));
  assert.equal(byName.chat_id_default.status, 'fail');
  assert.equal(byName.webhook_url.status, 'fail');
  assert.ok(!stdout.includes(badChat));
  assert.ok(!stdout.includes('webhook-sentinel-xyz'));
});

test('doctor LARK_CHAT_ID fallback and FEISHU_APP_ID variant names', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const { json } = await runDoctorJson(['--json'], {
    env: {
      FEISHU_APP_ID: 'feishu-app-variant',
      FEISHU_APP_SECRET: 'feishu-secret-variant',
      LARK_CHAT_ID: 'oc_larkfallback123',
      AGENT_WEBHOOK_URL: 'https://example.invalid/hook/abc',
    },
    cwd: dir,
    packageRoot: pkgRoot,
  });
  const byName = Object.fromEntries(json.checks.map((c) => [c.name, c]));
  assert.equal(byName.app_id.status, 'ok');
  assert.match(byName.app_id.detail, /FEISHU_APP_ID/);
  assert.equal(byName.app_secret.status, 'ok');
  assert.equal(byName.chat_id_default.status, 'ok');
  assert.match(byName.chat_id_default.detail, /LARK_CHAT_ID/);
  assert.equal(byName.webhook_url.status, 'ok');
  assert.equal(byName.webhook_url.detail, 'configured (valid URL)');
  assert.equal(byName.env_file.status, 'warn');
  assert.ok(!JSON.stringify(json).includes('feishu-secret-variant'));
  assert.ok(!JSON.stringify(json).includes('oc_larkfallback123'));
});

test('doctor node_version below 22 fails with upgrade hint', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const { code, json } = await runDoctorJson(['--json'], {
    env: {
      LARK_APP_ID: 'app',
      LARK_APP_SECRET: 'secret',
      AGENT_WEBHOOK_URL: 'https://example.invalid/hook/abc',
      FEISHU_CHAT_ID: 'oc_abcdef',
    },
    cwd: dir,
    packageRoot: pkgRoot,
    nodeVersion: 'v20.11.0',
  });
  assert.equal(code, 1);
  const check = json.checks.find((c) => c.name === 'node_version');
  assert.equal(check.status, 'fail');
  assert.equal(check.detail, 'v20.11.0');
  assert.ok(check.hint && /22/.test(check.hint));
});

test('doctor store_writable fails when access check throws, without creating directories', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const storePath = path.join(dir, 'readonly-parent', 'nested', 'hitl-requests.json');
  const { code, json } = await runDoctorJson(['--json'], {
    env: {
      LARK_APP_ID: 'app',
      LARK_APP_SECRET: 'secret',
      FEISHU_CHAT_ID: 'oc_abcdef',
      AGENT_WEBHOOK_URL: 'https://example.invalid/hook/abc',
      AGENT_HITL_STORE: storePath,
    },
    cwd: dir,
    packageRoot: pkgRoot,
    accessSync: () => {
      const error = new Error('EACCES');
      /** @type {any} */ (error).code = 'EACCES';
      throw error;
    },
  });
  assert.equal(code, 1);
  const check = json.checks.find((c) => c.name === 'store_writable');
  assert.equal(check.status, 'fail');
  assert.equal(json.checks.find((c) => c.name === 'hitl_store').status, 'ok');
  assert.ok(!fs.existsSync(path.join(dir, 'readonly-parent')));
});

test('doctor env-file resolution: cwd .env and AGENT_ENV_FILE, explicit path honored', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const cwdDir = path.join(dir, 'project');
  const cwdEnv = writeFile(
    cwdDir,
    '.env',
    `LARK_APP_ID=app\nLARK_APP_SECRET=secret\nFEISHU_CHAT_ID=oc_abcdef\nAGENT_WEBHOOK_URL=https://example.invalid/hook/abc\n`,
  );
  const cwdRun = await runDoctorJson(['--json'], {
    env: {},
    cwd: cwdDir,
    packageRoot: pkgRoot,
  });
  assert.equal(cwdRun.json.env_file, path.resolve(cwdEnv));
  assert.equal(cwdRun.json.checks.find((c) => c.name === 'env_file').status, 'ok');

  const envVarFile = writeFile(
    dir,
    'explicit-by-var.env',
    `LARK_APP_ID=app\nLARK_APP_SECRET=secret\nFEISHU_CHAT_ID=oc_abcdeg\nAGENT_WEBHOOK_URL=https://example.invalid/hook/abc\n`,
  );
  const envRun = await runDoctorJson(['--json'], {
    env: { AGENT_ENV_FILE: envVarFile },
    cwd: path.join(dir, 'empty-cwd'),
    packageRoot: pkgRoot,
  });
  assert.equal(envRun.json.env_file, path.resolve(envVarFile));
  assert.equal(envRun.code, 0);

  const explicitFile = writeFile(dir, 'override.env', 'LARK_APP_ID=app\n');
  const explicitRun = await runDoctorJson(['--env-file', explicitFile, '--json'], {
    env: { AGENT_ENV_FILE: envVarFile },
    cwd: cwdDir,
    packageRoot: pkgRoot,
  });
  assert.equal(explicitRun.json.env_file, path.resolve(explicitFile));
});

test('doctor missing explicit --env-file exits 2; usage errors exit 2', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const missing = path.join(dir, 'does-not-exist.env');
  const missingRun = await runDoctorJson(['--env-file', missing, '--json'], {
    env: {},
    cwd: dir,
    packageRoot: pkgRoot,
  });
  assert.equal(missingRun.code, 2);
  assert.equal(missingRun.json, null);
  assert.match(missingRun.stderr, /Env file not found/);

  for (const argv of [['--bogus'], ['--env-file'], ['--env-file', '--json'], ['extra']]) {
    const stdout = makeStream();
    const stderr = makeStream();
    const code = await runDoctor(argv, {
      env: {},
      cwd: dir,
      packageRoot: pkgRoot,
      stdout,
      stderr,
    });
    assert.equal(code, 2, `argv ${argv.join(' ')}`);
    assert.equal(stdout.text, '');
    assert.ok(stderr.text.length > 0);
  }

  const duplicate = await runDoctorJson(['--env-file', missing, '--env-file', missing, '--json'], {
    env: {},
    cwd: dir,
    packageRoot: pkgRoot,
  });
  assert.equal(duplicate.code, 2);
});

test('doctor --help exits 0 with usage text and mentions flags', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  for (const flag of ['--help', '-h']) {
    const stdout = makeStream();
    const stderr = makeStream();
    const code = await runDoctor([flag], {
      env: {},
      cwd: dir,
      packageRoot: pkgRoot,
      stdout,
      stderr,
    });
    assert.equal(code, 0);
    assert.equal(stderr.text, '');
    assert.match(stdout.text, /agent-lark-ui doctor/);
    assert.match(stdout.text, /--env-file/);
    assert.match(stdout.text, /--json/);
    assert.match(stdout.text, /--live/);
  }
});

test('doctor is zero-write for normal, warning and live-failure runs', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const homeDir = path.join(dir, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  const { envFile } = fullEnvFile(dir);
  const before = snapshotTree(dir);
  const failingClient = {
    auth: {
      tenantAccessToken: {
        internal: {
          async create() {
            throw new Error(`network down ${SECRET_SENTINEL}`);
          },
        },
      },
    },
  };
  const live = await runDoctorJson(['--env-file', envFile, '--json', '--live'], {
    env: {},
    cwd: dir,
    packageRoot: pkgRoot,
    homeDir,
    client: failingClient,
  });
  assert.equal(live.code, 1);
  const plain = await runDoctorJson(['--env-file', envFile, '--json'], {
    env: {},
    cwd: dir,
    packageRoot: pkgRoot,
    homeDir,
  });
  assert.equal(plain.code, 0);
  const empty = await runDoctorJson(['--json'], {
    env: {},
    cwd: dir,
    packageRoot: pkgRoot,
    homeDir,
  });
  assert.equal(empty.code, 1);
  const after = snapshotTree(dir);
  assert.deepEqual(after, before);
  assert.ok(!fs.existsSync(path.join(pkgRoot, '.runtime')));
  assert.ok(!fs.existsSync(path.join(dir, 'store')));
});

test('doctor --live token_probe ok on success; token never printed; request uses config creds', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const { envFile } = fullEnvFile(dir);
  const tokenSentinel = 't-live-token-sentinel-4d2c';
  let capturedArgs = null;
  const client = {
    auth: {
      tenantAccessToken: {
        internal: {
          async create(args) {
            capturedArgs = args;
            return {
              code: 0,
              msg: 'ok',
              data: { tenant_access_token: tokenSentinel, expire: 7200 },
            };
          },
        },
      },
    },
  };
  const { code, json, stdout, stderr } = await runDoctorJson(['--env-file', envFile, '--json', '--live'], {
    env: {},
    cwd: dir,
    packageRoot: pkgRoot,
    client,
  });
  assert.equal(code, 0);
  assert.equal(stderr, '');
  assert.deepEqual(capturedArgs, {
    data: { app_id: APP_ID_SENTINEL, app_secret: SECRET_SENTINEL },
  });
  assert.deepEqual(
    json.checks.map((c) => c.name),
    [...CHECK_NAMES, 'token_probe'],
  );
  const probe = json.checks.at(-1);
  assert.equal(probe.status, 'ok');
  assert.match(probe.detail, /expire=7200/);
  assert.ok(!stdout.includes(tokenSentinel));
  assert.ok(!stdout.includes(SECRET_SENTINEL));

  // Human output must also never contain the token or secret.
  const humanOut = makeStream();
  const humanErr = makeStream();
  const humanCode = await runDoctor(['--env-file', envFile, '--live'], {
    env: {},
    cwd: dir,
    packageRoot: pkgRoot,
    client,
    stdout: humanOut,
    stderr: humanErr,
  });
  assert.equal(humanCode, 0);
  assert.match(humanOut.text, /^ok token_probe: /m);
  assert.ok(!humanOut.text.includes(tokenSentinel));
  assert.ok(!humanOut.text.includes(SECRET_SENTINEL));
});

test('doctor --live token_probe fail on non-zero code is sanitized and exits 1', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const { envFile } = fullEnvFile(dir);
  const client = {
    auth: {
      tenantAccessToken: {
        internal: {
          async create() {
            return {
              code: 99991663,
              msg: `invalid credentials ${SECRET_SENTINEL} ${APP_ID_SENTINEL}`,
            };
          },
        },
      },
    },
  };
  const { code, json, stdout, stderr } = await runDoctorJson(['--env-file', envFile, '--json', '--live'], {
    env: {},
    cwd: dir,
    packageRoot: pkgRoot,
    client,
  });
  assert.equal(code, 1);
  assert.equal(stderr, '');
  const probe = json.checks.at(-1);
  assert.equal(probe.name, 'token_probe');
  assert.equal(probe.status, 'fail');
  assert.match(probe.detail, /99991663/);
  assert.ok(probe.hint);
  assert.ok(!stdout.includes(SECRET_SENTINEL));
  assert.ok(!stdout.includes(APP_ID_SENTINEL));
});

test('doctor --live token_probe throws are sanitized and never contain stack traces', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const { envFile } = fullEnvFile(dir);
  const client = {
    auth: {
      tenantAccessToken: {
        internal: {
          async create() {
            const error = new Error(`auth failed for ${SECRET_SENTINEL}`);
            error.stack = `Error: auth failed for ${SECRET_SENTINEL}\n    at secret-stack-frame`;
            throw error;
          },
        },
      },
    },
  };
  const { code, json, stdout } = await runDoctorJson(['--env-file', envFile, '--json', '--live'], {
    env: {},
    cwd: dir,
    packageRoot: pkgRoot,
    client,
  });
  assert.equal(code, 1);
  const probe = json.checks.at(-1);
  assert.equal(probe.status, 'fail');
  assert.ok(!stdout.includes(SECRET_SENTINEL));
  assert.ok(!stdout.includes('secret-stack-frame'));
});

test('doctor --live token_probe skips when credentials are incomplete', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const envFile = writeFile(dir, 'nocreds.env', 'FEISHU_CHAT_ID=oc_abcdef\n');
  let called = false;
  const client = {
    auth: {
      tenantAccessToken: {
        internal: {
          async create() {
            called = true;
            return { code: 0, data: { tenant_access_token: 't', expire: 1 } };
          },
        },
      },
    },
  };
  const { code, json } = await runDoctorJson(['--env-file', envFile, '--json', '--live'], {
    env: {},
    cwd: dir,
    packageRoot: pkgRoot,
    client,
  });
  assert.equal(code, 1);
  assert.equal(called, false);
  const probe = json.checks.at(-1);
  assert.equal(probe.name, 'token_probe');
  assert.equal(probe.status, 'skip');
  assert.ok(probe.hint);
});

test('doctor --live builds client via injected sdk when no client is injected', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const { envFile } = fullEnvFile(dir);
  /** @type {any} */
  let constructorOptions = null;
  const fakeSdk = {
    Domain: { Feishu: 'https://open.feishu.cn' },
    LoggerLevel: { info: 3, debug: 4, warn: 2, error: 1, fatal: 0 },
    Client: class FakeClient {
      constructor(options) {
        constructorOptions = options;
        this.auth = {
          tenantAccessToken: {
            internal: {
              async create() {
                return {
                  code: 0,
                  data: { tenant_access_token: 't-sdk-token', expire: 3600 },
                };
              },
            },
          },
        };
      }
    },
  };
  const { code, json, stdout } = await runDoctorJson(['--env-file', envFile, '--json', '--live'], {
    env: {},
    cwd: dir,
    packageRoot: pkgRoot,
    sdk: fakeSdk,
  });
  assert.equal(code, 0);
  assert.equal(constructorOptions.appId, APP_ID_SENTINEL);
  assert.equal(constructorOptions.appSecret, SECRET_SENTINEL);
  assert.equal(json.checks.at(-1).status, 'ok');
  assert.ok(!stdout.includes('t-sdk-token'));
});

test('doctor --live token_probe fails with timeout detail when probe hangs', async (t) => {
  const dir = tmpDir(t);
  const pkgRoot = makePkgRoot(dir);
  const { envFile } = fullEnvFile(dir);
  const client = {
    auth: {
      tenantAccessToken: {
        internal: {
          create() {
            return new Promise(() => {});
          },
        },
      },
    },
  };
  const started = Date.now();
  const { code, json } = await runDoctorJson(['--env-file', envFile, '--json', '--live'], {
    env: {},
    cwd: dir,
    packageRoot: pkgRoot,
    client,
    timeoutMs: 50,
  });
  const elapsed = Date.now() - started;
  assert.equal(code, 1);
  const probe = json.checks.at(-1);
  assert.equal(probe.name, 'token_probe');
  assert.equal(probe.status, 'fail');
  assert.match(probe.detail, /timed out after 50ms/);
  assert.ok(elapsed < 5000, `must fail at the deadline, not hang (took ${elapsed}ms)`);
});

// ── S1-T6: init ────────────────────────────────────────────────────────────

async function runInitJson(argv, io) {
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runInit(argv, { ...io, stdout, stderr });
  let json = null;
  if (stdout.text.trim() !== '') json = JSON.parse(stdout.text);
  return { code, stdout: stdout.text, stderr: stderr.text, json };
}

test('init flag-driven non-TTY creates 0600 env file with 0700 parent and exact keys; secret never echoed', async (t) => {
  const dir = tmpDir(t);
  const xdg = path.join(dir, 'xdg');
  const secret = 'init-secret-sentinel-5c1f';
  const { code, stdout, stderr, json } = await runInitJson(
    [
      '--app-id',
      'cli_init_app',
      '--app-secret',
      secret,
      '--chat-id',
      'oc_initchat123',
      '--webhook-url',
      'https://example.invalid/hook/init-token',
      '--json',
    ],
    { env: { XDG_CONFIG_HOME: xdg }, cwd: dir },
  );
  const target = path.join(xdg, 'agent-lark-ui', '.env');
  assert.equal(code, 0);
  assert.equal(stderr, '');
  assert.deepEqual(json, {
    ok: true,
    env_file: target,
    created: true,
    overwritten: false,
    keys: ['LARK_APP_ID', 'LARK_APP_SECRET', 'FEISHU_CHAT_ID', 'AGENT_WEBHOOK_URL'],
  });
  assert.equal(
    fs.readFileSync(target, 'utf8'),
    [
      '# agent-lark-ui environment (generated by agent-lark-ui init)',
      'LARK_APP_ID=cli_init_app',
      `LARK_APP_SECRET=${secret}`,
      'FEISHU_CHAT_ID=oc_initchat123',
      'AGENT_WEBHOOK_URL=https://example.invalid/hook/init-token',
      '',
    ].join('\n'),
  );
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(xdg, 'agent-lark-ui')).mode & 0o777, 0o700);
  assert.ok(!stdout.includes(secret));
  assert.ok(!stderr.includes(secret));
  assert.ok(!JSON.stringify(json).includes(secret));
});

test('init without optional flags writes only required keys and trailing newline; HOME fallback target', async (t) => {
  const dir = tmpDir(t);
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const secret = 'init-secret-sentinel-2b8e';
  const { code, json } = await runInitJson(['--app-id', 'app_one', '--app-secret', secret, '--json'], {
    env: { HOME: home },
    cwd: dir,
  });
  assert.equal(code, 0);
  const target = path.join(home, '.config', 'agent-lark-ui', '.env');
  assert.equal(json.env_file, target);
  assert.deepEqual(json.keys, ['LARK_APP_ID', 'LARK_APP_SECRET']);
  const content = fs.readFileSync(target, 'utf8');
  assert.equal(
    content,
    `# agent-lark-ui environment (generated by agent-lark-ui init)\nLARK_APP_ID=app_one\nLARK_APP_SECRET=${secret}\n`,
  );
  assert.ok(content.endsWith('\n'));
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(home, '.config')).mode & 0o777, 0o700);
});

test('init --env-file relative path resolves against cwd and human output is silent about secrets', async (t) => {
  const dir = tmpDir(t);
  const secret = 'init-secret-sentinel-7d44';
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runInit(['--env-file', 'config/local.env', '--app-id', 'app_two', '--app-secret', secret], {
    env: {},
    cwd: dir,
    stdout,
    stderr,
  });
  assert.equal(code, 0);
  assert.equal(stderr.text, '');
  const target = path.join(dir, 'config', 'local.env');
  assert.equal(stdout.text, `Created ${target} (mode 0600).\n`);
  assert.ok(!stdout.text.includes(secret));
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(dir, 'config')).mode & 0o777, 0o700);
  assert.equal(
    fs.readFileSync(target, 'utf8'),
    `# agent-lark-ui environment (generated by agent-lark-ui init)\nLARK_APP_ID=app_two\nLARK_APP_SECRET=${secret}\n`,
  );
});

test('init refuses existing target without --force (exit 1, ENV_FILE_EXISTS, zero writes)', async (t) => {
  const dir = tmpDir(t);
  const target = writeFile(dir, 'existing/.env', 'ORIGINAL=1\n', 0o640);
  const before = fs.statSync(target);
  const { code, stdout, stderr, json } = await runInitJson(
    ['--env-file', target, '--app-id', 'app', '--app-secret', 'secret-value', '--json'],
    { env: {}, cwd: dir },
  );
  assert.equal(code, 1);
  assert.equal(stderr, '');
  assert.deepEqual(json, { ok: false, code: 'ENV_FILE_EXISTS', env_file: target });
  assert.equal(fs.readFileSync(target, 'utf8'), 'ORIGINAL=1\n');
  assert.equal(fs.statSync(target).mtimeMs, before.mtimeMs);
  assert.equal(fs.statSync(target).mode & 0o777, 0o640);
  assert.equal(fs.readdirSync(path.join(dir, 'existing')).length, 1);

  const hOut = makeStream();
  const hErr = makeStream();
  const hCode = await runInit(['--env-file', target, '--app-id', 'app', '--app-secret', 'secret-value'], {
    env: {},
    cwd: dir,
    stdout: hOut,
    stderr: hErr,
  });
  assert.equal(hCode, 1);
  assert.equal(hOut.text, '');
  assert.match(hErr.text, /already exists/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'ORIGINAL=1\n');
});

test('init --force overwrites atomically with 0600 and leaves no temp files', async (t) => {
  const dir = tmpDir(t);
  const target = writeFile(dir, 'overwrite.env', 'ORIGINAL=1\n', 0o644);
  const secret = 'init-force-secret-sentinel-9a1c';
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runInit(['--env-file', target, '--app-id', 'app_new', '--app-secret', secret, '--force'], {
    env: {},
    cwd: dir,
    stdout,
    stderr,
  });
  assert.equal(code, 0);
  assert.equal(stderr.text, '');
  assert.equal(stdout.text, `Overwrote ${target} (mode 0600).\n`);
  assert.ok(!stdout.text.includes(secret));
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.equal(
    fs.readFileSync(target, 'utf8'),
    `# agent-lark-ui environment (generated by agent-lark-ui init)\nLARK_APP_ID=app_new\nLARK_APP_SECRET=${secret}\n`,
  );
  assert.deepEqual(fs.readdirSync(dir), ['overwrite.env']);
});

test('init --dry-run creates nothing and reports planned keys without values', async (t) => {
  const dir = tmpDir(t);
  const xdg = path.join(dir, 'xdg-dry');
  const secret = 'init-dry-secret-sentinel-33bd';
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runInit(['--app-id', 'app_dry', '--app-secret', secret, '--dry-run'], {
    env: { XDG_CONFIG_HOME: xdg },
    cwd: dir,
    stdout,
    stderr,
  });
  assert.equal(code, 0);
  assert.equal(stderr.text, '');
  assert.ok(stdout.text.includes('0600'));
  assert.ok(stdout.text.includes(path.join(xdg, 'agent-lark-ui', '.env')));
  assert.ok(stdout.text.includes('LARK_APP_ID'));
  assert.ok(stdout.text.includes('LARK_APP_SECRET'));
  assert.ok(stdout.text.includes('(provided)'));
  assert.ok(!stdout.text.includes(secret));
  assert.ok(!stdout.text.includes('app_dry'));
  assert.ok(!fs.existsSync(xdg));

  const jsonRun = await runInitJson(['--app-id', 'app_dry', '--app-secret', secret, '--dry-run', '--json'], {
    env: { XDG_CONFIG_HOME: xdg },
    cwd: dir,
  });
  assert.equal(jsonRun.code, 0);
  assert.equal(jsonRun.json.ok, true);
  assert.equal(jsonRun.json.dry_run, true);
  assert.equal(jsonRun.json.env_file, path.join(xdg, 'agent-lark-ui', '.env'));
  assert.deepEqual(jsonRun.json.keys, ['LARK_APP_ID', 'LARK_APP_SECRET']);
  assert.ok(!jsonRun.stdout.includes(secret));
  assert.ok(!fs.existsSync(xdg));
});

test('init --dry-run on existing target refuses without --force and previews overwrite with --force', async (t) => {
  const dir = tmpDir(t);
  const target = writeFile(dir, 'dry-existing.env', 'ORIGINAL=1\n', 0o640);
  const before = fs.statSync(target);
  const refused = await runInitJson(
    ['--env-file', target, '--app-id', 'app', '--app-secret', 'secret', '--dry-run', '--json'],
    { env: {}, cwd: dir },
  );
  assert.equal(refused.code, 1);
  assert.deepEqual(refused.json, {
    ok: false,
    code: 'ENV_FILE_EXISTS',
    env_file: target,
  });
  assert.equal(fs.readFileSync(target, 'utf8'), 'ORIGINAL=1\n');
  assert.equal(fs.statSync(target).mtimeMs, before.mtimeMs);

  const forcedOut = makeStream();
  const forcedErr = makeStream();
  const forced = await runInit(
    ['--env-file', target, '--app-id', 'app', '--app-secret', 'secret', '--dry-run', '--force'],
    { env: {}, cwd: dir, stdout: forcedOut, stderr: forcedErr },
  );
  assert.equal(forced, 0);
  assert.equal(forcedErr.text, '');
  assert.match(forcedOut.text, /overwrite/i);
  assert.ok(forcedOut.text.includes(target));
  assert.equal(fs.readFileSync(target, 'utf8'), 'ORIGINAL=1\n');
  assert.equal(fs.statSync(target).mode & 0o777, 0o640);
  assert.equal(fs.statSync(target).mtimeMs, before.mtimeMs);
  assert.deepEqual(fs.readdirSync(dir), ['dry-existing.env']);

  const forcedJson = await runInitJson(
    ['--env-file', target, '--app-id', 'app', '--app-secret', 'secret', '--dry-run', '--force', '--json'],
    { env: {}, cwd: dir },
  );
  assert.equal(forcedJson.code, 0);
  assert.equal(forcedJson.json.ok, true);
  assert.equal(forcedJson.json.overwritten, true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'ORIGINAL=1\n');
});

test('init non-TTY missing required values exits 2 with zero writes and no directories created', async (t) => {
  const dir = tmpDir(t);
  const xdg = path.join(dir, 'xdg-missing');
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runInit([], {
    env: { XDG_CONFIG_HOME: xdg },
    cwd: dir,
    stdout,
    stderr,
    isTTY: false,
  });
  assert.equal(code, 2);
  assert.equal(stdout.text, '');
  assert.match(stderr.text, /--app-id/);
  assert.match(stderr.text, /--app-secret/);
  assert.ok(!fs.existsSync(xdg));

  const jsonRun = await runInitJson(['--app-id', 'only_id', '--json'], {
    env: { XDG_CONFIG_HOME: xdg },
    cwd: dir,
    isTTY: false,
  });
  assert.equal(jsonRun.code, 2);
  assert.equal(jsonRun.json.ok, false);
  assert.equal(jsonRun.json.code, 'USAGE_ERROR');
  assert.match(jsonRun.stderr, /--app-secret/);
  assert.ok(!jsonRun.stderr.includes('--app-id'));
  assert.ok(!fs.existsSync(xdg));
});

test('init rejects invalid values with exit 2, zero writes, and never echoes them', async (t) => {
  const dir = tmpDir(t);
  const xdg = path.join(dir, 'xdg-invalid');
  const cases = [
    {
      argv: ['--app-id', 'bad id with space', '--app-secret', 'sec'],
      sentinel: 'bad id with space',
    },
    {
      argv: ['--app-id', 'ok_app', '--app-secret', 'secret-sentinel\tcontrol'],
      sentinel: 'secret-sentinel\tcontrol',
    },
    {
      argv: ['--app-id', 'ok_app', '--app-secret', 'secret\ninjected'],
      sentinel: 'secret\ninjected',
    },
    {
      argv: ['--app-id', 'ok_app', '--app-secret', 'sec', '--chat-id', 'not-a-chat-sentinel'],
      sentinel: 'not-a-chat-sentinel',
    },
    {
      argv: ['--app-id', 'ok_app', '--app-secret', 'sec', '--webhook-url', 'ftp://example.invalid/hook'],
      sentinel: 'ftp://example.invalid/hook',
    },
    {
      argv: ['--app-id', 'ok_app', '--app-secret', 'sec', '--webhook-url', 'https://example.invalid/hook with space'],
      sentinel: 'hook with space',
    },
    {
      argv: ['--app-id', 'ok_app', '--app-secret', 'sec', '--webhook-url', 'not-a-url'],
      sentinel: 'not-a-url',
    },
  ];
  for (const { argv, sentinel } of cases) {
    const stdout = makeStream();
    const stderr = makeStream();
    const code = await runInit([...argv, '--env-file', path.join(xdg, '.env')], {
      env: {},
      cwd: dir,
      stdout,
      stderr,
      isTTY: false,
    });
    assert.equal(code, 2, `argv: ${argv.join(' ')}`);
    assert.ok(stderr.text.length > 0);
    assert.ok(!stdout.text.includes(sentinel), `stdout leaked ${sentinel}`);
    assert.ok(!stderr.text.includes(sentinel), `stderr leaked ${sentinel}`);
    assert.ok(!fs.existsSync(xdg), 'must not create target directory');
  }
});

test('init interactive TTY prompts for missing values and secret prompt is marked no-echo', async (t) => {
  const dir = tmpDir(t);
  const target = path.join(dir, 'interactive.env');
  const secret = 'interactive-secret-sentinel-61ef';
  const prompts = [];
  const stdout = makeStream();
  const stderr = makeStream();
  const code = await runInit(['--env-file', target], {
    env: {},
    cwd: dir,
    isTTY: true,
    stdout,
    stderr,
    async prompt({ key, label, secret: isSecret }) {
      prompts.push({ key, label, secret: isSecret });
      if (key === 'LARK_APP_ID') return 'prompted_app';
      if (key === 'LARK_APP_SECRET') return secret;
      throw new Error(`unexpected prompt ${key}`);
    },
  });
  assert.equal(code, 0);
  assert.equal(stderr.text, '');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].key, 'LARK_APP_ID');
  assert.ok(!prompts[0].secret);
  assert.equal(prompts[1].key, 'LARK_APP_SECRET');
  assert.equal(prompts[1].secret, true);
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.equal(
    fs.readFileSync(target, 'utf8'),
    `# agent-lark-ui environment (generated by agent-lark-ui init)\nLARK_APP_ID=prompted_app\nLARK_APP_SECRET=${secret}\n`,
  );
  assert.ok(!stdout.text.includes(secret));
  assert.ok(!stderr.text.includes(secret));

  // Flags satisfy required values: no prompt is invoked on a TTY.
  const prompts2 = [];
  const target2 = path.join(dir, 'interactive-flags.env');
  const code2 = await runInit(['--env-file', target2, '--app-id', 'flag_app', '--app-secret', 'flag_secret'], {
    env: {},
    cwd: dir,
    isTTY: true,
    stdout: makeStream(),
    stderr: makeStream(),
    async prompt() {
      prompts2.push(1);
      return 'should-not-be-used';
    },
  });
  assert.equal(code2, 0);
  assert.equal(prompts2.length, 0);

  // Prompted secret still fails validation when it contains control chars; value not echoed.
  const badSecret = 'bad-secret\nsentinel';
  const badOut = makeStream();
  const badErr = makeStream();
  const badCode = await runInit(['--env-file', path.join(dir, 'bad-interactive.env')], {
    env: {},
    cwd: dir,
    isTTY: true,
    stdout: badOut,
    stderr: badErr,
    async prompt({ key }) {
      return key === 'LARK_APP_ID' ? 'prompted_app' : badSecret;
    },
  });
  assert.equal(badCode, 2);
  assert.ok(!badOut.text.includes(badSecret));
  assert.ok(!badErr.text.includes(badSecret));
  assert.ok(!fs.existsSync(path.join(dir, 'bad-interactive.env')));
});

test('init --help exits 0; unknown flags and bad option syntax exit 2', async (t) => {
  const dir = tmpDir(t);
  for (const flag of ['--help', '-h']) {
    const stdout = makeStream();
    const stderr = makeStream();
    const code = await runInit([flag], { env: {}, cwd: dir, stdout, stderr });
    assert.equal(code, 0);
    assert.equal(stderr.text, '');
    assert.match(stdout.text, /agent-lark-ui init/);
    for (const option of [
      '--env-file',
      '--app-id',
      '--app-secret',
      '--chat-id',
      '--webhook-url',
      '--force',
      '--dry-run',
      '--json',
    ]) {
      assert.ok(stdout.text.includes(option), `usage should mention ${option}`);
    }
  }
  for (const argv of [
    ['--bogus'],
    ['--app-id'],
    ['--app-secret='],
    ['extra'],
    ['--env-file', 'a.env', '--env-file', 'b.env'],
  ]) {
    const stdout = makeStream();
    const stderr = makeStream();
    const code = await runInit(argv, { env: {}, cwd: dir, stdout, stderr });
    assert.equal(code, 2, `argv: ${argv.join(' ')}`);
    assert.equal(stdout.text, '');
    assert.ok(stderr.text.length > 0);
  }
});

test('scope (D2 research-only): no onboard command or module is exposed', async (t) => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (const rel of ['src/cli-onboard.mjs', 'src/qr.mjs', 'test/onboard.test.mjs', 'test/qr.test.mjs']) {
    assert.equal(fs.existsSync(path.join(repoRoot, rel)), false, `${rel} must not exist`);
  }
  const dir = tmpDir(t);
  const helpOut = makeStream();
  const helpErr = makeStream();
  const helpCode = await runAgentLarkUi(['help'], {
    env: {},
    cwd: dir,
    stdout: helpOut,
    stderr: helpErr,
  });
  assert.equal(helpCode, 0, helpErr.text);
  assert.equal(/agent-lark-ui\s+onboard\b/.test(helpOut.text), false);
  assert.ok(helpOut.text.includes('recall'));
  const unknownOut = makeStream();
  const unknownErr = makeStream();
  const unknownCode = await runAgentLarkUi(['onboard', '--help'], {
    env: {},
    cwd: dir,
    stdout: unknownOut,
    stderr: unknownErr,
  });
  assert.equal(unknownCode, 2);
  assert.equal(unknownOut.text, '');
  assert.match(unknownErr.text, /unknown command: onboard/);
});

test('init strips C1 control characters from IO_ERROR messages via shared oneLine', async (t) => {
  const dir = tmpDir(t);
  const blocker = path.join(dir, 'not-a-dir');
  fs.writeFileSync(blocker, 'file', 'utf8');
  const target = path.join(blocker, 'bad\u009b\u0085.env');
  const stdout = makeStream();
  const stderr = makeStream();

  const code = await runInit(
    ['--env-file', target, '--app-id', 'cli_test_app', '--app-secret', 'sec_test_val', '--json'],
    { env: {}, cwd: dir, stdout, stderr },
  );
  assert.equal(code, 1);
  const payload = JSON.parse(stdout.text);
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'IO_ERROR');
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional assertion against C0/C1 control characters
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(payload.message), false);
});
