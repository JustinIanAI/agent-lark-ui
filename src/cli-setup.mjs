/**
 * `agent-lark-ui setup`: generate or merge client MCP configuration for
 * codex (TOML), claude and cursor (JSON), with safe dry-run previews and
 * optional packaged skill installation.
 *
 * Delegates TOML scanning to `src/internal/toml.mjs`, atomic file writes to
 * `src/internal/cas-fs.mjs`, and config/skill planning & writes to
 * `src/cli-setup-fs.mjs`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  SetupError,
  applyConfigWrite,
  applySkillCopies,
  planCodex,
  planJson,
  planSkill,
  validateSkillDestination,
} from './cli-setup-fs.mjs';
import { PACKAGE_ROOT, resolveEnvFilePath } from './config.mjs';

const USAGE = [
  'Usage: agent-lark-ui setup --client codex|claude|cursor',
  '                            [--install-skill] [--dry-run] [--env-file <path>]',
  '                            [--command <path>] [--out <path>] [--skill-dir <dir>]',
  '                            [--force] [--json] [--help|-h]',
  '',
  'Configure the agent-lark-ui MCP server for a client.',
  '',
  'Options:',
  '  --client <name>       Target client: codex, claude or cursor (required)',
  '  --env-file <path>     Env file path recorded in AGENT_ENV_FILE',
  '  --command <path>      Override the MCP server command path',
  '  --out <path>          Override the target config file path',
  '  --install-skill       Copy SKILL.md and references/*.json into the client skill dir',
  '  --skill-dir <dir>     Override the exact skill destination directory',
  '  --dry-run             Validate and preview planned changes without writing',
  '  --force               Replace a differing canonical agent-lark-ui entry',
  '  --json                Print one compact JSON object',
  '  --help, -h            Print this help and exit',
  '',
].join('\n');

const CLIENTS = new Set(['codex', 'claude', 'cursor']);
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

function exitCodeFor(code) {
  return code === 'USAGE_ERROR' || code === 'MISSING_ENV_FILE' ? 2 : 1;
}

// ── Argument parsing ───────────────────────────────────────────────────────

const VALUE_FLAGS = new Map([
  ['--client', 'client'],
  ['--env-file', 'envFile'],
  ['--command', 'command'],
  ['--out', 'out'],
  ['--skill-dir', 'skillDir'],
]);

function parseSetupArgs(argv) {
  const options = {
    client: undefined,
    envFile: undefined,
    command: undefined,
    out: undefined,
    skillDir: undefined,
    installSkill: false,
    dryRun: false,
    force: false,
    json: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--install-skill') {
      options.installSkill = true;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--force') {
      options.force = true;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }

    let flag = null;
    let value;
    if (arg.startsWith('--') && arg.includes('=')) {
      const eq = arg.indexOf('=');
      flag = arg.slice(0, eq);
      value = arg.slice(eq + 1);
      if (!VALUE_FLAGS.has(flag)) {
        throw new SetupError('USAGE_ERROR', `unknown option: ${flag}`);
      }
      if (value === '') {
        throw new SetupError('USAGE_ERROR', `${flag} requires a value`);
      }
    } else if (VALUE_FLAGS.has(arg)) {
      flag = arg;
      value = argv[index + 1];
      if (value === undefined || value === '' || value.startsWith('--')) {
        throw new SetupError('USAGE_ERROR', `${flag} requires a value`);
      }
      index += 1;
    } else if (arg.startsWith('-')) {
      throw new SetupError('USAGE_ERROR', `unknown option: ${arg}`);
    } else {
      throw new SetupError('USAGE_ERROR', `unexpected argument: ${arg}`);
    }

    const key = VALUE_FLAGS.get(flag);
    if (options[key] !== undefined) {
      throw new SetupError('USAGE_ERROR', `duplicate ${flag}`);
    }
    options[key] = value;
  }
  if (options.help) return options;
  if (options.client === undefined) {
    throw new SetupError('USAGE_ERROR', '--client is required (codex, claude or cursor)');
  }
  if (!CLIENTS.has(options.client)) {
    throw new SetupError('USAGE_ERROR', 'invalid --client; expected codex, claude or cursor');
  }
  for (const [key, flag] of [
    ['envFile', '--env-file'],
    ['command', '--command'],
    ['out', '--out'],
    ['skillDir', '--skill-dir'],
  ]) {
    if (options[key] !== undefined && CONTROL_PATTERN.test(options[key])) {
      throw new SetupError('USAGE_ERROR', `${flag} must not contain control characters`);
    }
  }
  return options;
}

function resolveSetupEnvFile({ explicitPath, env, cwd, packageRoot, existsSync }) {
  let resolved;
  if (explicitPath !== undefined) {
    resolved = path.resolve(cwd, explicitPath);
  } else {
    const agent = String(env.AGENT_ENV_FILE ?? '').trim();
    const feishu = String(env.FEISHU_ENV_FILE ?? '').trim();
    if (agent !== '') {
      resolved = path.resolve(cwd, agent);
    } else if (feishu !== '') {
      resolved = path.resolve(cwd, feishu);
    } else {
      let unified = null;
      try {
        unified = resolveEnvFilePath({ env, cwd, packageRoot, existsSync });
      } catch {
        unified = null;
      }
      if (!unified) {
        throw new SetupError(
          'MISSING_ENV_FILE',
          'No env file path found. Pass --env-file <path> or run agent-lark-ui init.',
        );
      }
      resolved = unified;
    }
  }
  if (CONTROL_PATTERN.test(resolved)) {
    throw new SetupError('USAGE_ERROR', 'env file path must not contain control characters');
  }
  return resolved;
}

/**
 * Run the setup command.
 *
 * @param {string[]} [argv]
 * @param {object} [io] injectable streams, env, cwd, homeDir, packageRoot
 * @returns {Promise<number>} exit code
 */
export async function runSetup(argv = [], io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const wantsJson = argv.includes('--json');

  try {
    const options = parseSetupArgs(argv);
    if (options.help) {
      stdout.write(USAGE);
      return 0;
    }

    const env = io.env ?? process.env;
    const cwd = io.cwd ?? process.cwd();
    const packageRoot = io.packageRoot ?? PACKAGE_ROOT;
    const existsSync = io.existsSync ?? fs.existsSync;
    const homeDir = io.homeDir ?? (String(env.HOME ?? '').trim() || os.homedir());
    const codexHomeRaw = String(env.CODEX_HOME ?? '').trim();
    const codexHome = codexHomeRaw !== '' ? path.resolve(cwd, codexHomeRaw) : path.join(homeDir, '.codex');

    const envFile = resolveSetupEnvFile({
      explicitPath: options.envFile,
      env,
      cwd,
      packageRoot,
      existsSync,
    });
    const command =
      options.command !== undefined ? options.command : path.resolve(packageRoot, 'bin', 'agent-lark-mcp.mjs');
    if (CONTROL_PATTERN.test(command)) {
      throw new SetupError('USAGE_ERROR', 'command must not contain control characters');
    }

    let target;
    if (options.out !== undefined) {
      target = path.resolve(cwd, options.out);
    } else if (options.client === 'codex') {
      target = path.join(codexHome, 'config.toml');
    } else if (options.client === 'claude') {
      target = path.join(cwd, '.mcp.json');
    } else {
      target = path.join(homeDir, '.cursor', 'mcp.json');
    }

    const defaultSkillDest =
      options.client === 'codex'
        ? path.join(codexHome, 'skills', 'agent-lark-ui')
        : options.client === 'claude'
          ? path.join(homeDir, '.claude', 'skills', 'agent-lark-ui')
          : path.join(homeDir, '.cursor', 'skills', 'agent-lark-ui');
    const skillDest = options.skillDir !== undefined ? path.resolve(cwd, options.skillDir) : defaultSkillDest;
    if (CONTROL_PATTERN.test(skillDest)) {
      throw new SetupError('USAGE_ERROR', 'skill directory must not contain control characters');
    }

    const exists = Boolean(existsSync(target));
    const desiredEntry = {
      command,
      args: [],
      env: { AGENT_ENV_FILE: envFile },
    };

    const plan =
      options.client === 'codex'
        ? planCodex({
            target,
            exists,
            command,
            envFile,
            force: options.force,
          })
        : planJson({
            target,
            exists,
            desiredEntry,
            force: options.force,
          });

    const skillPlan = options.installSkill ? planSkill({ packageRoot, skillDest }) : null;
    if (skillPlan) {
      validateSkillDestination(skillDest, skillPlan);
    }
    const skillFiles = skillPlan ? skillPlan.copies.map((copy) => copy.rel) : [];
    const skillCopies = skillPlan ? skillPlan.copies.map((copy) => ({ from: copy.from, to: copy.to })) : [];

    if (options.dryRun) {
      const status = plan.changed ? 'dry_run' : 'already_configured';
      const backupPath = plan.changed && exists && !existsSync(`${target}.bak`) ? `${target}.bak` : null;
      if (wantsJson) {
        const payload = {
          ok: true,
          client: options.client,
          status,
          dry_run: true,
          config_path: target,
          config_changed: plan.changed,
          backup_path: backupPath,
          skill_path: options.installSkill ? skillDest : null,
          skill_files: skillFiles,
          mcp_command: command,
        };
        if (options.installSkill) payload.skill_copies = skillCopies;
        stdout.write(`${JSON.stringify(payload)}\n`);
      } else {
        if (plan.changed) {
          stdout.write(`dry_run ${target}\n`);
          stdout.write(plan.content.endsWith('\n') ? plan.content : `${plan.content}\n`);
        } else {
          stdout.write(`already_configured ${target} (dry run; no changes)\n`);
        }
        if (options.client === 'claude') {
          stdout.write(`claude mcp add --transport stdio agent-lark-ui -e AGENT_ENV_FILE=${envFile} -- ${command}\n`);
        }
        if (options.installSkill) {
          stdout.write(`skill ${skillDest} (${skillCopies.length} file(s))\n`);
          for (const copy of skillCopies) {
            stdout.write(`copy ${copy.from} -> ${copy.to}\n`);
          }
        }
      }
      return 0;
    }

    let backupPath = null;
    if (plan.changed) {
      backupPath = applyConfigWrite({ target, plan, exists });
    }
    if (options.installSkill) {
      applySkillCopies(skillPlan, skillDest);
    }

    if (wantsJson) {
      stdout.write(
        `${JSON.stringify({
          ok: true,
          client: options.client,
          status: plan.status,
          dry_run: false,
          config_path: target,
          config_changed: plan.changed,
          backup_path: backupPath,
          skill_path: options.installSkill ? skillDest : null,
          skill_files: skillFiles,
          mcp_command: command,
        })}\n`,
      );
    } else {
      stdout.write(`${plan.status} ${target}\n`);
      if (options.client === 'claude') {
        stdout.write(`claude mcp add --transport stdio agent-lark-ui -e AGENT_ENV_FILE=${envFile} -- ${command}\n`);
      }
      if (options.installSkill) {
        stdout.write(`installed skill: ${skillDest} (${skillFiles.length} file(s))\n`);
      }
    }
    return 0;
  } catch (error) {
    if (error instanceof SetupError) {
      if (wantsJson) {
        stdout.write(`${JSON.stringify({ ok: false, code: error.code, message: error.message })}\n`);
      } else {
        stderr.write(`agent-lark-ui setup: ${error.message}\n`);
        if (error.code === 'USAGE_ERROR') {
          stderr.write('Run with --help for usage.\n');
        }
      }
      return exitCodeFor(error.code);
    }
    throw error;
  }
}
