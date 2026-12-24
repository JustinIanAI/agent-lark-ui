#!/usr/bin/env -S node --
/**
 * Send one DecisionRequest as a Feishu/Lark Card 2.0 message.
 */

import { main } from '../src/decision-send-cli.mjs';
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
  const code = await main(argv);
  process.exitCode = code;
}
