#!/usr/bin/env -S node --
/**
 * Long-running inbound bridge:
 *   Feishu/Lark im.message.receive_v1 -> configured webhook, plus
 *   card.action.trigger HITL decision callbacks on the same WSClient.
 */

import { runBridgeCli } from '../src/bridge-cli.mjs';

process.exitCode = await runBridgeCli(process.argv.slice(2));
