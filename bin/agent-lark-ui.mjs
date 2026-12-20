#!/usr/bin/env node
import { runAgentLarkUi } from '../src/cli.mjs';

process.exitCode = await runAgentLarkUi(process.argv.slice(2));
