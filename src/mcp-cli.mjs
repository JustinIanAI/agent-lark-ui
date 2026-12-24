/**
 * Argument handling for the `agent-lark-mcp` bin and the `agent-lark-ui mcp`
 * subcommand.
 *
 * With zero arguments the caller takes the direct stdio path; this module
 * handles meta flags, help, and (from S1-T2) `--env-file`.
 */

import { ConfigError, PACKAGE_ROOT, resolveEnvFilePath } from './config.mjs';
import { MCP_TOOLS, runMcpStdio } from './mcp-server.mjs';
import {
  consumeEnvFileFlag,
  parseWrapperMetaFlags,
  writeUsageError,
} from './cli-helpers.mjs';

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

  const metaCode = parseWrapperMetaFlags(argv, { stdout, usageText });
  if (metaCode !== null) return metaCode;

  let envFile;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const envFlag = consumeEnvFileFlag(argv, index, envFile);
    if (envFlag) {
      if (envFlag.error) return writeUsageError(stderr, 'agent-lark-mcp', envFlag.error);
      envFile = envFlag.envFile;
      index = envFlag.nextIndex;
      continue;
    }
    if (arg === '--version' || arg === '-v' || arg === '--help' || arg === '-h') {
      return writeUsageError(stderr, 'agent-lark-mcp', `${arg} must be used alone`);
    }
    if (arg.startsWith('-')) {
      return writeUsageError(stderr, 'agent-lark-mcp', `Unknown option: ${arg}`);
    }
    return writeUsageError(stderr, 'agent-lark-mcp', `Unknown argument: ${arg}`);
  }

  if (envFile !== undefined) {
    try {
      resolveEnvFilePath({
        explicitPath: envFile,
        env: io.env ?? process.env,
        cwd: io.cwd ?? process.cwd(),
        packageRoot: io.packageRoot ?? PACKAGE_ROOT,
        existsSync: io.existsSync,
      });
    } catch (error) {
      if (error instanceof ConfigError) {
        stderr.write(`agent-lark-mcp: ${error.message}\n`);
        return 2;
      }
      throw error;
    }
  }

  return await runner({ ...runnerIo, envFile });
}
