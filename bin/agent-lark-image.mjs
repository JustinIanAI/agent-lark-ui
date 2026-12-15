#!/usr/bin/env node
/**
 * Outbound image CLI: upload a local image and send it as a standalone image
 * message or a Card 2.0 `img` component.
 */

import { main } from '../src/image-send.mjs';

process.exitCode = await main(process.argv.slice(2));
