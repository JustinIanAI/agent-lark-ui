#!/usr/bin/env node
/**
 * Send one DecisionRequest as a Feishu/Lark Card 2.0 message.
 */

import { main } from '../src/decision-send.mjs';

const code = await main(process.argv.slice(2));
process.exitCode = code;
