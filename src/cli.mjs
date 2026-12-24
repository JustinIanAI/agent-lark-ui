/**
 * Unified `agent-lark-ui` CLI dispatcher.
 *
 * Delegates every subcommand to its existing library main or onboarding
 * module; no business logic is duplicated here.
 */

import {
  isSoleVersionFlag,
  readPackageVersion,
  writeVersion,
} from './cli-meta.mjs';
import { runInit } from './cli-init.mjs';
import { runDoctor } from './cli-doctor.mjs';
import { runSetup } from './cli-setup.mjs';
import { main as sendMain } from './decision-send-cli.mjs';
import { main as replyMain } from './reply-cli.mjs';
import { runBridgeCli } from './bridge-cli.mjs';
import { handleMcpCli } from './mcp-cli.mjs';
import { runInboxCli } from './cli-inbox.mjs';
import { main as recallMain } from './recall.mjs';

const TOP_USAGE = [
  'Usage: agent-lark-ui [--env-file <path>] <command> [args...]',
  '       agent-lark-ui [--version|-v] [--help|-h]',
  '       agent-lark-ui help [command]',
  '',
  'Unified CLI for agent-lark-ui.',
  '',
  'Commands:',
  '  init     Create a 0600 env file from flags or interactive prompts',
  '  doctor   Presence-only, read-only diagnostics (--live for token probe)',
  '  setup    Configure codex/claude/cursor MCP settings and install the skill',
  '  send     Send decision cards and manage local HITL requests',
  '  reply    Reply to Feishu/Lark messages (text or pipe tables)',
  '  inbox    Pull or ACK durable inbound inbox batches',
  '  recall   Recall one of the bot\'s outbound messages',
  '  bridge   Run the long-running inbound bridge',
  '  mcp      Run the local stdio MCP server',
  '  help     Show this help or help for a command',
  '',
  'Global options:',
  '  --env-file <path>   Forward an explicit env file to the subcommand',
  '  --version, -v       Print the package version and exit',
  '  --help, -h          Print this help and exit',
  '',
].join('\n');

const ENV_FILE_COMMANDS = new Set([
  'init',
  'doctor',
  'setup',
  'send',
  'reply',
  'inbox',
  'recall',
  'bridge',
  'mcp',
]);

const HELP_TARGETS = ENV_FILE_COMMANDS;

function hasEnvFileArg(args) {
  return args.some((arg) => arg === '--env-file' || arg.startsWith('--env-file='));
}

async function dispatchCommand(command, args, io) {
  switch (command) {
    case 'init':
      return await runInit(args, io);
    case 'doctor':
      return await runDoctor(args, io);
    case 'setup':
      return await runSetup(args, io);
    case 'send':
      return await sendMain(args, io);
    case 'reply':
      return await replyMain(args, io);
    case 'inbox':
      return await runInboxCli(args, io);
    case 'recall':
      return await recallMain(args, io);
    case 'bridge':
      return await runBridgeCli(args, io);
    case 'mcp':
      return await handleMcpCli(args, io);
    default:
      return 2;
  }
}

/**
 * Run the unified CLI.
 *
 * @param {string[]} [argv]
 * @param {object} [io] injectable streams and subcommand dependencies
 * @returns {Promise<number>} exit code
 */
export async function runAgentLarkUi(argv = [], io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;

  if (argv.length === 0) {
    stdout.write(TOP_USAGE);
    return 0;
  }

  if (isSoleVersionFlag(argv)) {
    const version = readPackageVersion(
      io.packageRoot !== undefined ? { packageRoot: io.packageRoot } : undefined,
    );
    writeVersion(stdout, version);
    return 0;
  }

  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    stdout.write(TOP_USAGE);
    return 0;
  }

  let envFile;
  let index = 0;
  let command;
  while (index < argv.length) {
    const arg = argv[index];
    if (arg === '--env-file') {
      if (envFile !== undefined) {
        stderr.write('agent-lark-ui: duplicate --env-file\n');
        return 2;
      }
      const value = argv[index + 1];
      if (value === undefined || value === '' || value.startsWith('--')) {
        stderr.write('agent-lark-ui: --env-file requires a value\n');
        return 2;
      }
      envFile = value;
      index += 2;
      continue;
    }
    if (arg.startsWith('--env-file=')) {
      if (envFile !== undefined) {
        stderr.write('agent-lark-ui: duplicate --env-file\n');
        return 2;
      }
      const value = arg.slice('--env-file='.length);
      if (value === '') {
        stderr.write('agent-lark-ui: --env-file requires a value\n');
        return 2;
      }
      envFile = value;
      index += 1;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      stdout.write(TOP_USAGE);
      return 0;
    }
    if (arg === '--version' || arg === '-v') {
      stderr.write('agent-lark-ui: --version/-v must be used alone\n');
      return 2;
    }
    if (arg.startsWith('-')) {
      stderr.write(`agent-lark-ui: unknown option: ${arg}\nRun with --help for usage.\n`);
      return 2;
    }
    command = arg;
    index += 1;
    break;
  }

  if (command === undefined) {
    stderr.write('agent-lark-ui: missing command\nRun with --help for usage.\n');
    return 2;
  }

  const remaining = argv.slice(index);

  if (command === 'help') {
    const target = remaining[0];
    if (target === undefined || target === 'help') {
      stdout.write(TOP_USAGE);
      return 0;
    }
    if (!HELP_TARGETS.has(target)) {
      stderr.write(`agent-lark-ui: unknown command: ${target}\n${TOP_USAGE}`);
      return 2;
    }
    return await dispatchCommand(target, ['--help'], io);
  }

  if (!ENV_FILE_COMMANDS.has(command) && command !== 'help') {
    stderr.write(`agent-lark-ui: unknown command: ${command}\n${TOP_USAGE}`);
    return 2;
  }

  let forwarded = remaining;
  if (envFile !== undefined && ENV_FILE_COMMANDS.has(command)) {
    if (hasEnvFileArg(remaining)) {
      stderr.write('agent-lark-ui: duplicate --env-file\n');
      return 2;
    }
    forwarded = ['--env-file', envFile, ...remaining];
  }

  return await dispatchCommand(command, forwarded, io);
}
