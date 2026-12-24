#!/usr/bin/env -S node --
/**
 * Outbound reply CLI: send text or markdown Card 2.0 messages.
 */

import { main } from '../src/reply-cli.mjs';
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
