import test from 'node:test';
import assert from 'node:assert/strict';

import { getTemplate, registerTemplate } from '../src/index.mjs';

test('Round3: registry method wrappers preserve this and stay frozen and isolated', () => {
  const source = {
    name: 'this-bound-template',
    version: '2.3',
    compile(input) {
      return {
        ok: true,
        template: this.name,
        version: this.version,
        schema_ok: this.getSchema().ok === true,
        input,
      };
    },
    validate(input) {
      return { ok: true, validator: this.name, input };
    },
    getSchema() {
      return { ok: true, name: this.name, version: this.version };
    },
  };

  const registered = registerTemplate(source);
  const stored = getTemplate('this-bound-template');

  assert.deepEqual(registered.compile({ a: 1 }), {
    ok: true,
    template: 'this-bound-template',
    version: '2.3',
    schema_ok: true,
    input: { a: 1 },
  });
  assert.deepEqual(registered.validate({ a: 1 }), {
    ok: true,
    validator: 'this-bound-template',
    input: { a: 1 },
  });
  assert.deepEqual(registered.getSchema(), {
    ok: true,
    name: 'this-bound-template',
    version: '2.3',
  });
  assert.deepEqual(stored.getSchema(), {
    ok: true,
    name: 'this-bound-template',
    version: '2.3',
  });

  for (const method of ['compile', 'validate', 'getSchema']) {
    assert.notEqual(registered[method], source[method], method);
    assert.equal(Object.isFrozen(registered[method]), true, method);
    assert.equal(Object.isFrozen(stored[method]), true, method);
    assert.throws(() => {
      registered[method].polluted = true;
    }, TypeError);
    assert.throws(() => {
      stored[method].polluted = true;
    }, TypeError);
    assert.equal(source[method].polluted, undefined, method);
    assert.equal(registered[method].polluted, undefined, method);
    assert.equal(stored[method].polluted, undefined, method);
  }

  /** @type {any} */ (source.compile).afterRegistration = true;
  assert.equal(stored.compile.afterRegistration, undefined);
});
