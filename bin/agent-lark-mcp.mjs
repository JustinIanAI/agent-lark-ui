#!/usr/bin/env -S node --
/**
 * Local stdio MCP server entrypoint for agent-lark-ui.
 *
 * Speaks newline-delimited JSON-RPC 2.0 on stdin/stdout; writes no logs to
 * stdout, so MCP hosts can launch it directly.
 */

import { runMcpStdio } from '../src/mcp-server.mjs';
import { handleMcpCli } from '../src/mcp-cli.mjs';

const argv = process.argv.slice(2);
if (argv.length > 0) {
  process.exitCode = await handleMcpCli(argv);
} else {
  process.exitCode = await runMcpStdio();
}
