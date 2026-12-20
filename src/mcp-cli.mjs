/**
 * Argument handling for the `agent-lark-mcp` bin and the `agent-lark-ui mcp`
 * subcommand.
 *
 * With zero arguments the caller takes the direct stdio path; this module
 * handles meta flags, help, and (from S1-T2) `--env-file`.
 */

import { MCP_TOOLS, runMcpStdio } from './mcp-server.mjs';
import {
  isSoleVersionFlag,
  readPackageVersion,
  writeVersion,
} from './cli-meta.mjs';

function usageText() {
  const toolNames = MCP_TOOLS.map((tool) => `  - ${tool.name}`).join('\n');
  return [
    'Usage: agent-lark-mcp [--env-file <path>] [--version|-v] [--help|-h]',
    '',
    'Local stdio MCP server for agent-lark-ui (newline-delimited JSON-RPC 2.0).',
    '',
    'Options:',
    '  --env-file <path>   Load configuration from this env file',
    '  --version, -v       Print the package version and exit',
    '  --help, -h          Print this help and exit',
    '',
    `Tools (${MCP_TOOLS.length}):`,
    toolNames,
    '',
    'Configuration is read from the unified env-file resolution order',
    '(AGENT_ENV_FILE, FEISHU_ENV_FILE, FEISHU_BRIDGE_ENV_FILE, <cwd>/.env,',
    '<package>/.env); process environment values win over file values.',
    '',
  ].join('\n');
}

function usageError(stderr, message) {
  stderr.write(`agent-lark-mcp: ${message}\nRun with --help for usage.\n`);
  return 2;
}

/**
 * @param {string[]} argv
 * @param {object} [io] injectable streams and runner (`runMcpStdio`)
 * @returns {Promise<number>} exit code
 */
export async function handleMcpCli(argv = [], io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const runner = io.runMcpStdio ?? runMcpStdio;
  const { runMcpStdio: _runner, ...runnerIo } = io;

  if (argv.length === 0) {
    return await runner(runnerIo);
  }

  if (isSoleVersionFlag(argv)) {
    writeVersion(stdout, readPackageVersion());
    return 0;
  }

  if (argv[0] === '--version' || argv[0] === '-v') {
    return usageError(stderr, `${argv[0]} must be used alone`);
  }

  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    stdout.write(usageText());
    return 0;
  }

  if (argv[0] === '--help' || argv[0] === '-h') {
    return usageError(stderr, `${argv[0]} must be used alone`);
  }

  return usageError(stderr, `Unknown option: ${argv[0]}`);
}
