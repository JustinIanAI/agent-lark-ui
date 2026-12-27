import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CHANNEL_INTERFACE_VERSION,
  ChannelAdapterError,
  createChannelRegistry,
  defineChannelAdapter,
} from '../src/channels/index.mjs';

function makeDefinition(id = 'sparse-check') {
  return {
    id,
    capabilities: {
      channel: id,
      display_name: 'Sparse Check',
      interface_version: CHANNEL_INTERFACE_VERSION,
      card_schema: '2.0',
      protocols: ['agent_hitl_v1'],
      features: {
        send_card: true,
        patch_card: true,
        reply: true,
        reactions: true,
        decision_cards: true,
        images: true,
        tables: true,
        forms: true,
      },
    },
    async sendCard() {},
    async sendDecisionCard() {},
    async patchCard() {},
    async reply() {},
    async addReaction() {},
    async removeReaction() {},
    async completeReaction() {},
    validateChatId() {
      return true;
    },
    validateApproverId() {
      return true;
    },
  };
}

test('R2 channel capabilities reject sparse protocols holes and non-string entries', () => {
  const invalid = [
    ['all-hole array', new Array(1)],
    ['multi-hole array', new Array(2)],
    // biome-ignore lint/suspicious/noSparseArray: intentional sparse array test fixture
    ['leading hole', [, 'agent_hitl_v1']],
    // biome-ignore lint/suspicious/noSparseArray: intentional sparse array test fixture
    ['trailing hole', ['agent_hitl_v1', ,]],
    // biome-ignore lint/suspicious/noSparseArray: intentional sparse array test fixture
    ['middle hole', ['agent_hitl_v1', , 'orca_hitl_v1']],
    ['dense undefined', ['agent_hitl_v1', undefined]],
    ['number entry', ['agent_hitl_v1', 123]],
    ['null entry', ['agent_hitl_v1', null]],
    ['empty string', ['agent_hitl_v1', '']],
    ['whitespace string', ['agent_hitl_v1', '   ']],
  ];

  for (const [label, protocols] of invalid) {
    const definition = makeDefinition();
    definition.capabilities.protocols = /** @type {any} */ (protocols);
    assert.throws(
      () => defineChannelAdapter(definition),
      ChannelAdapterError,
      `defineChannelAdapter should reject ${label}`,
    );
    assert.throws(
      () => createChannelRegistry([definition]),
      ChannelAdapterError,
      `createChannelRegistry should reject ${label}`,
    );
  }

  const valid = makeDefinition('valid-protocols');
  const frozen = defineChannelAdapter(valid);
  assert.deepEqual(frozen.capabilities.protocols, ['agent_hitl_v1']);
  assert.equal(Object.isFrozen(frozen.capabilities.protocols), true);
});
