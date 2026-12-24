#!/usr/bin/env -S node --
/**
 * Outbound table CLI: render a TableSpec as an adaptive Card 2.0 and send it.
 */

import { main } from '../src/table-send-cli.mjs';
import {
  isSoleVersionFlag,
  readPackageVersion,
  writeVersion,
} from '../src/cli-meta.mjs';

const argv = process.argv.slice(2);
if (isSoleVersionFlag(argv)) {
  writeVersion(process.stdout, readPackageVersion());
  process.exitCode = 0;
} else {
  process.exitCode = await main(argv);
}
