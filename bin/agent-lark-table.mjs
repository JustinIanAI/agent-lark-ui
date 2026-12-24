#!/usr/bin/env -S node --
/**
 * Outbound table CLI: render a TableSpec as an adaptive Card 2.0 and send it.
 */

import { main } from '../src/table-send-cli.mjs';
import { runVersionedCli } from '../src/cli-meta.mjs';

await runVersionedCli(main);
