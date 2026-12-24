#!/usr/bin/env -S node --
/**
 * Send one DecisionRequest as a Feishu/Lark Card 2.0 message.
 */

import { main } from '../src/decision-send-cli.mjs';
import { runVersionedCli } from '../src/cli-meta.mjs';

await runVersionedCli(main);
