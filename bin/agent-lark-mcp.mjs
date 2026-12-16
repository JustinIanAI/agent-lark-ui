#!/usr/bin/env node
/**
 * Local stdio MCP server entrypoint for agent-lark-ui.
 *
 * Speaks newline-delimited JSON-RPC 2.0 on stdin/stdout; writes no logs to
 * stdout, so MCP hosts can launch it directly.
 */

import { runMcpStdio } from '../src/mcp-server.mjs';

process.exitCode = await runMcpStdio();
