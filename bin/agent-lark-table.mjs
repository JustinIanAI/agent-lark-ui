#!/usr/bin/env node
/**
 * Outbound table CLI: render a TableSpec as an adaptive Card 2.0 and send it.
 */

import { main } from '../src/table-send.mjs';

process.exitCode = await main(process.argv.slice(2));
