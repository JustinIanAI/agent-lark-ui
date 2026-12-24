#!/usr/bin/env -S node --
/**
 * Outbound image CLI: upload a local image and send it as a standalone image
 * message or a Card 2.0 `img` component.
 */

import { main } from '../src/image-send-cli.mjs';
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
