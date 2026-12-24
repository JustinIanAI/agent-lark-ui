#!/usr/bin/env -S node --
/**
 * Outbound image CLI: upload a local image and send it as a standalone image
 * message or a Card 2.0 `img` component.
 */

import { main } from '../src/image-send-cli.mjs';
import { runVersionedCli } from '../src/cli-meta.mjs';

await runVersionedCli(main);
