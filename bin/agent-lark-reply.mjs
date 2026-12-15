#!/usr/bin/env node
/**
 * Outbound reply CLI: send text or markdown Card 2.0 messages.
 */

import { main } from '../src/reply.mjs';

process.exitCode = await main(process.argv.slice(2));
