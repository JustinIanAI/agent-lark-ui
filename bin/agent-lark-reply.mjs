#!/usr/bin/env -S node --
/**
 * Outbound reply CLI: send text or markdown Card 2.0 messages.
 */

import { main } from '../src/reply.mjs';
import { runVersionedCli } from '../src/cli-meta.mjs';

await runVersionedCli(main);
