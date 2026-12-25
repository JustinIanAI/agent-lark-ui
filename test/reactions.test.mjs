import test from 'node:test';
import assert from 'node:assert/strict';

import {
  addMessageReaction,
  completeMessageReaction,
  listMessageReactions,
  removeMessageReaction,
} from '../src/reactions.mjs';
import * as publicSurface from '../src/index.mjs';

function makeReactionClient({
  items = [],
  itemsResponse = undefined,
  addResponse = undefined,
  listError = undefined,
  deleteError = undefined,
  addError = undefined,
} = {}) {
  const calls = { lists: [], adds: [], deletes: [] };
  const client = {
    im: {
      messageReaction: {
        list: async (payload) => {
          calls.lists.push(payload);
          if (listError) throw listError;
          if (itemsResponse !== undefined) return itemsResponse;
          return { code: 0, data: { items } };
        },
        create: async (payload) => {
          calls.adds.push(payload);
          if (addError) throw addError;
          return addResponse ?? { code: 0, data: { reaction_id: 'reaction_added' } };
        },
        delete: async (payload) => {
          calls.deletes.push(payload);
          if (deleteError) throw deleteError;
          return { code: 0 };
        },
      },
    },
  };
  return { client, calls };
}

function captureLogger() {
  const entries = [];
  const logger = {
    debug: (message, meta) => entries.push({ level: 'debug', message, meta }),
    info: (message, meta) => entries.push({ level: 'info', message, meta }),
    warn: (message, meta) => entries.push({ level: 'warn', message, meta }),
    error: (message, meta) => entries.push({ level: 'error', message, meta }),
  };
  return { entries, logger };
}

test('addMessageReaction calls im.messageReaction.create with the exact payload', async () => {
  const { client, calls } = makeReactionClient();
  const response = await addMessageReaction(client, 'om_msg_1', 'OnIt');

  assert.deepEqual(calls.adds, [
    {
      path: { message_id: 'om_msg_1' },
      data: { reaction_type: { emoji_type: 'OnIt' } },
    },
  ]);
  assert.equal(response.code, 0);
});

test('removeMessageReaction calls im.messageReaction.delete with message and reaction ids', async () => {
  const { client, calls } = makeReactionClient();
  await removeMessageReaction(client, 'om_msg_1', 'reaction_123');

  assert.deepEqual(calls.deletes, [
    {
      path: { message_id: 'om_msg_1', reaction_id: 'reaction_123' },
    },
  ]);
});

test('listMessageReactions passes reaction_type and page_size and returns items safely', async () => {
  const items = [{ reaction_id: 'r1', operator: { operator_type: 'app' } }];
  const { client, calls } = makeReactionClient({ items });

  assert.deepEqual(await listMessageReactions(client, 'om_msg_1', 'OnIt'), items);
  assert.deepEqual(calls.lists, [
    {
      path: { message_id: 'om_msg_1' },
      params: { reaction_type: 'OnIt', page_size: 50 },
    },
  ]);

  for (const itemsResponse of [null, undefined, {}, { data: null }, { data: { items: null } }]) {
    const safe = makeReactionClient({ itemsResponse });
    assert.deepEqual(await listMessageReactions(safe.client, 'om_msg_1', 'OnIt'), []);
  }
});

test('completeMessageReaction removes only app reactions and adds the done emoji', async () => {
  const { client, calls } = makeReactionClient({
    items: [
      { reaction_id: 'app_1', operator: { operator_type: 'app' } },
      { reaction_id: 'user_1', operator: { operator_type: 'user' } },
      { reaction_id: 'app_2', operator: { operator_type: 'app' } },
      { reaction_id: 'missing_operator' },
    ],
  });
  const { entries, logger } = captureLogger();

  const result = await completeMessageReaction(client, {
    messageId: 'om_msg_1',
    workingEmoji: 'OnIt',
    doneEmoji: 'DONE',
    logger,
  });

  assert.deepEqual(result, { ok: true, removed: 2, added: 1, errors: [] });
  assert.deepEqual(
    calls.deletes.map((call) => call.path),
    [
      { message_id: 'om_msg_1', reaction_id: 'app_1' },
      { message_id: 'om_msg_1', reaction_id: 'app_2' },
    ],
  );
  assert.deepEqual(calls.adds, [
    {
      path: { message_id: 'om_msg_1' },
      data: { reaction_type: { emoji_type: 'DONE' } },
    },
  ]);
  assert.equal(
    entries.some((entry) => entry.level === 'warn'),
    false,
  );
});

test('completeMessageReaction never deletes human user reactions', async () => {
  const { client, calls } = makeReactionClient({
    items: [{ reaction_id: 'user_1', operator: { operator_type: 'user' } }],
  });

  const result = await completeMessageReaction(client, {
    messageId: 'om_msg_1',
    workingEmoji: 'OnIt',
    doneEmoji: 'DONE',
  });

  assert.equal(calls.deletes.length, 0);
  assert.deepEqual(result, { ok: true, removed: 0, added: 1, errors: [] });
});

test('completeMessageReaction respects empty working or done emoji', async () => {
  const workingDisabled = makeReactionClient();
  const onlyDone = await completeMessageReaction(workingDisabled.client, {
    messageId: 'om_msg_1',
    workingEmoji: '',
    doneEmoji: 'DONE',
  });
  assert.equal(workingDisabled.calls.lists.length, 0);
  assert.equal(workingDisabled.calls.deletes.length, 0);
  assert.equal(workingDisabled.calls.adds.length, 1);
  assert.deepEqual(onlyDone, { ok: true, removed: 0, added: 1, errors: [] });

  const doneDisabled = makeReactionClient({
    items: [{ reaction_id: 'app_1', operator: { operator_type: 'app' } }],
  });
  const onlyRemove = await completeMessageReaction(doneDisabled.client, {
    messageId: 'om_msg_1',
    workingEmoji: 'OnIt',
    doneEmoji: '',
  });
  assert.equal(doneDisabled.calls.lists.length, 1);
  assert.equal(doneDisabled.calls.deletes.length, 1);
  assert.equal(doneDisabled.calls.adds.length, 0);
  assert.deepEqual(onlyRemove, { ok: true, removed: 1, added: 0, errors: [] });
});

test('completeMessageReaction swallows list errors, still adds done and logs a warning', async () => {
  const { client, calls } = makeReactionClient({ listError: new Error('reaction list boom') });
  const { entries, logger } = captureLogger();

  const result = await completeMessageReaction(client, {
    messageId: 'om_msg_1',
    workingEmoji: 'OnIt',
    doneEmoji: 'DONE',
    logger,
  });

  assert.equal(result.ok, false);
  assert.equal(result.removed, 0);
  assert.equal(result.added, 1);
  assert.equal(result.errors.length, 1);
  assert.equal(calls.adds.length, 1);
  assert.equal(
    entries.some((entry) => entry.level === 'warn'),
    true,
  );
});

test('completeMessageReaction swallows add and delete errors without throwing', async () => {
  const addFail = makeReactionClient({
    items: [{ reaction_id: 'app_1', operator: { operator_type: 'app' } }],
    addError: new Error('add boom'),
  });
  const { entries: addEntries, logger: addLogger } = captureLogger();
  const addResult = await completeMessageReaction(addFail.client, {
    messageId: 'om_msg_1',
    workingEmoji: 'OnIt',
    doneEmoji: 'DONE',
    logger: addLogger,
  });
  assert.equal(addResult.ok, false);
  assert.equal(addResult.removed, 1);
  assert.equal(addResult.added, 0);
  assert.equal(addResult.errors.length, 1);
  assert.equal(
    addEntries.some((entry) => entry.level === 'warn'),
    true,
  );

  const deleteFail = makeReactionClient({
    items: [
      { reaction_id: 'app_1', operator: { operator_type: 'app' } },
      { reaction_id: 'app_2', operator: { operator_type: 'app' } },
    ],
    deleteError: new Error('delete boom'),
  });
  const { entries: deleteEntries, logger: deleteLogger } = captureLogger();
  const deleteResult = await completeMessageReaction(deleteFail.client, {
    messageId: 'om_msg_1',
    workingEmoji: 'OnIt',
    doneEmoji: '',
    logger: deleteLogger,
  });
  assert.equal(deleteResult.ok, false);
  assert.equal(deleteResult.removed, 0);
  assert.equal(deleteResult.added, 0);
  assert.equal(deleteFail.calls.deletes.length, 2);
  assert.equal(deleteResult.errors.length, 2);
  assert.equal(
    deleteEntries.some((entry) => entry.level === 'warn'),
    true,
  );
});

test('completeMessageReaction tolerates a client without the reaction API', async () => {
  const result = await completeMessageReaction(
    { im: {} },
    { messageId: 'om_msg_1', workingEmoji: 'OnIt', doneEmoji: 'DONE' },
  );
  assert.equal(result.ok, false);
  assert.equal(result.removed, 0);
  assert.equal(result.added, 0);
  assert.ok(result.errors.length >= 1);
});

test('src/index.mjs re-exports the reaction helpers', () => {
  assert.equal(publicSurface.addMessageReaction, addMessageReaction);
  assert.equal(publicSurface.removeMessageReaction, removeMessageReaction);
  assert.equal(publicSurface.listMessageReactions, listMessageReactions);
  assert.equal(publicSurface.completeMessageReaction, completeMessageReaction);
});

test('listMessageReactions follows has_more/page_token pagination across all pages', async () => {
  const pages = [
    {
      code: 0,
      data: {
        items: [{ reaction_id: 'r1', operator: { operator_type: 'app' } }],
        has_more: true,
        page_token: 'page_2',
      },
    },
    {
      code: 0,
      data: {
        items: [{ reaction_id: 'r2', operator: { operator_type: 'app' } }],
        has_more: false,
        page_token: '',
      },
    },
  ];
  const listCalls = [];
  const client = {
    im: {
      messageReaction: {
        list: async (payload) => {
          listCalls.push(payload);
          return pages[listCalls.length - 1] ?? { code: 0, data: { items: [] } };
        },
      },
    },
  };

  const items = await listMessageReactions(client, 'om_paged', 'OnIt');
  assert.deepEqual(
    items.map((item) => item.reaction_id),
    ['r1', 'r2'],
  );
  assert.equal(listCalls.length, 2);
  assert.deepEqual(listCalls[0].params, { reaction_type: 'OnIt', page_size: 50 });
  assert.deepEqual(listCalls[1].params, {
    reaction_type: 'OnIt',
    page_size: 50,
    page_token: 'page_2',
  });
});

test('listMessageReactions stops on repeated page_token and at the page cap', async () => {
  const repeatedCalls = [];
  const repeatedClient = {
    im: {
      messageReaction: {
        list: async (payload) => {
          repeatedCalls.push(payload);
          return {
            code: 0,
            data: {
              items: [{ reaction_id: `r${repeatedCalls.length}`, operator: { operator_type: 'app' } }],
              has_more: true,
              page_token: 'stuck_token',
            },
          };
        },
      },
    },
  };
  const repeatedItems = await listMessageReactions(repeatedClient, 'om_repeat', 'OnIt');
  assert.equal(repeatedCalls.length, 2);
  assert.equal(repeatedItems.length, 2);

  let counter = 0;
  const cappedCalls = [];
  const cappedClient = {
    im: {
      messageReaction: {
        list: async (payload) => {
          cappedCalls.push(payload);
          counter += 1;
          return {
            code: 0,
            data: {
              items: [],
              has_more: true,
              page_token: `token_${counter}`,
            },
          };
        },
      },
    },
  };
  await listMessageReactions(cappedClient, 'om_capped', 'OnIt');
  assert.equal(cappedCalls.length, publicSurface.MAX_REACTION_LIST_PAGES);
  assert.ok(cappedCalls.length <= 100);
});

test('completeMessageReaction removes app reactions found on later pages', async () => {
  const pages = [
    {
      code: 0,
      data: {
        items: [
          { reaction_id: 'app_page1', operator: { operator_type: 'app' } },
          { reaction_id: 'user_page1', operator: { operator_type: 'user' } },
        ],
        has_more: true,
        page_token: 'next',
      },
    },
    {
      code: 0,
      data: {
        items: [
          { reaction_id: 'app_page2', operator: { operator_type: 'app' } },
          { reaction_id: 'user_page2', operator: { operator_type: 'user' } },
        ],
        has_more: false,
      },
    },
  ];
  const listCalls = [];
  const deletes = [];
  const adds = [];
  const client = {
    im: {
      messageReaction: {
        list: async (payload) => {
          listCalls.push(payload);
          return pages[listCalls.length - 1];
        },
        delete: async (payload) => {
          deletes.push(payload);
          return { code: 0 };
        },
        create: async (payload) => {
          adds.push(payload);
          return { code: 0 };
        },
      },
    },
  };

  const result = await completeMessageReaction(client, {
    messageId: 'om_paged',
    workingEmoji: 'OnIt',
    doneEmoji: 'DONE',
  });

  assert.deepEqual(result, { ok: true, removed: 2, added: 1, errors: [] });
  assert.equal(listCalls.length, 2);
  assert.deepEqual(
    deletes.map((call) => call.path.reaction_id),
    ['app_page1', 'app_page2'],
  );
  assert.equal(adds.length, 1);
});

test('completeMessageReaction keeps one existing app reaction when workingEmoji === doneEmoji', async () => {
  const { client, calls } = makeReactionClient({
    items: [
      { reaction_id: 'app_1', operator: { operator_type: 'app' } },
      { reaction_id: 'user_1', operator: { operator_type: 'user' } },
      { reaction_id: 'app_2', operator: { operator_type: 'app' } },
      { reaction_id: 'app_3', operator: { operator_type: 'app' } },
    ],
  });

  const result = await completeMessageReaction(client, {
    messageId: 'om_same',
    workingEmoji: 'DONE',
    doneEmoji: 'DONE',
  });

  assert.deepEqual(result, { ok: true, removed: 2, added: 0, errors: [] });
  assert.deepEqual(
    calls.deletes.map((call) => call.path.reaction_id),
    ['app_2', 'app_3'],
  );
  assert.equal(calls.adds.length, 0);
});

test('completeMessageReaction with workingEmoji === doneEmoji leaves a single reaction untouched', async () => {
  const { client, calls } = makeReactionClient({
    items: [{ reaction_id: 'app_1', operator: { operator_type: 'app' } }],
    addError: new Error('create must not be called'),
  });

  const result = await completeMessageReaction(client, {
    messageId: 'om_same',
    workingEmoji: 'OnIt',
    doneEmoji: 'OnIt',
  });

  assert.deepEqual(result, { ok: true, removed: 0, added: 0, errors: [] });
  assert.equal(calls.lists.length, 1);
  assert.equal(calls.deletes.length, 0);
  assert.equal(calls.adds.length, 0);
});

test('completeMessageReaction with workingEmoji === doneEmoji adds only when none exists', async () => {
  const { client, calls } = makeReactionClient({
    items: [{ reaction_id: 'user_1', operator: { operator_type: 'user' } }],
  });

  const result = await completeMessageReaction(client, {
    messageId: 'om_same',
    workingEmoji: 'OnIt',
    doneEmoji: 'OnIt',
  });

  assert.deepEqual(result, { ok: true, removed: 0, added: 1, errors: [] });
  assert.equal(calls.deletes.length, 0);
  assert.deepEqual(calls.adds, [
    {
      path: { message_id: 'om_same' },
      data: { reaction_type: { emoji_type: 'OnIt' } },
    },
  ]);

  const addFail = makeReactionClient({ items: [], addError: new Error('create boom') });
  const failed = await completeMessageReaction(addFail.client, {
    messageId: 'om_same',
    workingEmoji: 'OnIt',
    doneEmoji: 'OnIt',
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.added, 0);
  assert.equal(failed.errors.length, 1);
  assert.equal(addFail.calls.adds.length, 1);
});

test('completeMessageReaction never rejects when logger.warn throws', async () => {
  const throwingLogger = {
    warn() {
      throw new Error('logger exploded');
    },
  };
  const listFail = makeReactionClient({ listError: new Error('list boom') });
  const listResult = await completeMessageReaction(listFail.client, {
    messageId: 'om_log',
    workingEmoji: 'OnIt',
    doneEmoji: 'DONE',
    logger: throwingLogger,
  });
  assert.equal(listResult.ok, false);
  assert.equal(listResult.added, 1);
  assert.ok(listResult.errors.length >= 1);

  const addFail = makeReactionClient({ addError: new Error('add boom') });
  const addResult = await completeMessageReaction(addFail.client, {
    messageId: 'om_log',
    workingEmoji: '',
    doneEmoji: 'DONE',
    logger: throwingLogger,
  });
  assert.equal(addResult.ok, false);
  assert.equal(addResult.added, 0);

  const deleteFail = makeReactionClient({
    items: [{ reaction_id: 'app_1', operator: { operator_type: 'app' } }],
    deleteError: new Error('delete boom'),
  });
  const deleteResult = await completeMessageReaction(deleteFail.client, {
    messageId: 'om_log',
    workingEmoji: 'OnIt',
    doneEmoji: '',
    logger: throwingLogger,
  });
  assert.equal(deleteResult.ok, false);
  assert.equal(deleteResult.removed, 0);

  const getterLogger = {
    get warn() {
      throw new Error('warn getter exploded');
    },
  };
  const getterResult = await completeMessageReaction(listFail.client, {
    messageId: 'om_log',
    workingEmoji: 'OnIt',
    doneEmoji: 'DONE',
    logger: /** @type {any} */ (getterLogger),
  });
  assert.equal(getterResult.ok, false);
});

test('same-emoji transition never adds or returns ok when list throws', async () => {
  const creates = [];
  const deletes = [];
  const client = {
    im: {
      messageReaction: {
        list: async () => {
          throw new Error('list network failure');
        },
        create: async (payload) => {
          creates.push(payload);
          return { code: 0 };
        },
        delete: async (payload) => {
          deletes.push(payload);
          return { code: 0 };
        },
      },
    },
  };
  const { entries, logger } = captureLogger();

  const result = await completeMessageReaction(client, {
    messageId: 'om_same_list_fail',
    workingEmoji: 'OnIt',
    doneEmoji: 'OnIt',
    logger,
  });

  assert.equal(result.ok, false);
  assert.equal(result.removed, 0);
  assert.equal(result.added, 0);
  assert.ok(result.errors.length >= 1);
  assert.equal(creates.length, 0);
  assert.equal(deletes.length, 0);
  assert.equal(
    entries.some((entry) => entry.level === 'warn'),
    true,
  );
});

test('same-emoji transition skips all mutations when pagination has_more lacks page_token', async () => {
  const listCalls = [];
  const creates = [];
  const deletes = [];
  const client = {
    im: {
      messageReaction: {
        list: async (payload) => {
          listCalls.push(payload);
          return {
            code: 0,
            data: {
              items: [{ reaction_id: 'app_1', operator: { operator_type: 'app' } }],
              has_more: true,
            },
          };
        },
        create: async (payload) => {
          creates.push(payload);
          return { code: 0 };
        },
        delete: async (payload) => {
          deletes.push(payload);
          return { code: 0 };
        },
      },
    },
  };

  const result = await completeMessageReaction(client, {
    messageId: 'om_stalled_missing',
    workingEmoji: 'DONE',
    doneEmoji: 'DONE',
  });

  assert.equal(result.ok, false);
  assert.equal(result.removed, 0);
  assert.equal(result.added, 0);
  assert.equal(listCalls.length, 1);
  assert.equal(creates.length, 0);
  assert.equal(deletes.length, 0);
  assert.ok(result.errors.some((entry) => entry.step === 'list'));
});

test('same-emoji transition skips all mutations when pagination page_token repeats', async () => {
  const listCalls = [];
  const creates = [];
  const deletes = [];
  const client = {
    im: {
      messageReaction: {
        list: async (payload) => {
          listCalls.push(payload);
          return {
            code: 0,
            data: {
              items: [{ reaction_id: 'app_1', operator: { operator_type: 'app' } }],
              has_more: true,
              page_token: 'stuck',
            },
          };
        },
        create: async (payload) => {
          creates.push(payload);
          return { code: 0 };
        },
        delete: async (payload) => {
          deletes.push(payload);
          return { code: 0 };
        },
      },
    },
  };

  const result = await completeMessageReaction(client, {
    messageId: 'om_stalled_repeat',
    workingEmoji: 'OnIt',
    doneEmoji: 'OnIt',
  });

  assert.equal(result.ok, false);
  assert.equal(result.removed, 0);
  assert.equal(result.added, 0);
  assert.equal(listCalls.length, 2);
  assert.equal(creates.length, 0);
  assert.equal(deletes.length, 0);
  assert.ok(result.errors.some((entry) => entry.step === 'list'));
});

test('same-emoji transition skips all mutations when page cap truncates pagination', async () => {
  let page = 0;
  const listCalls = [];
  const creates = [];
  const deletes = [];
  const client = {
    im: {
      messageReaction: {
        list: async (payload) => {
          listCalls.push(payload);
          page += 1;
          return {
            code: 0,
            data: {
              items: [
                {
                  reaction_id: `app_page_${page}`,
                  operator: { operator_type: 'app' },
                },
              ],
              has_more: true,
              page_token: `token_${page}`,
            },
          };
        },
        create: async (payload) => {
          creates.push(payload);
          return { code: 0 };
        },
        delete: async (payload) => {
          deletes.push(payload);
          return { code: 0 };
        },
      },
    },
  };

  const result = await completeMessageReaction(client, {
    messageId: 'om_page_cap',
    workingEmoji: 'OnIt',
    doneEmoji: 'OnIt',
  });

  assert.equal(result.ok, false);
  assert.equal(result.removed, 0);
  assert.equal(result.added, 0);
  assert.equal(listCalls.length, publicSurface.MAX_REACTION_LIST_PAGES);
  assert.equal(creates.length, 0);
  assert.equal(deletes.length, 0);
  assert.ok(result.errors.some((entry) => entry.step === 'list'));
});

test('incomplete pagination never reports ok: true for differing emojis either', async () => {
  const creates = [];
  const deletes = [];
  const client = {
    im: {
      messageReaction: {
        list: async () => ({
          code: 0,
          data: {
            items: [{ reaction_id: 'app_1', operator: { operator_type: 'app' } }],
            has_more: true,
          },
        }),
        create: async (payload) => {
          creates.push(payload);
          return { code: 0 };
        },
        delete: async (payload) => {
          deletes.push(payload);
          return { code: 0 };
        },
      },
    },
  };

  const result = await completeMessageReaction(client, {
    messageId: 'om_incomplete_diff',
    workingEmoji: 'OnIt',
    doneEmoji: 'DONE',
  });

  assert.equal(result.ok, false);
  assert.ok(result.errors.some((entry) => entry.step === 'list'));
});
