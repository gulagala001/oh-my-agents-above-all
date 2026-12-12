import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPresetActivation, validateEnabledPresets } from '../src/host/preset-activation.mjs';
import { products } from '../src/shared/products.mjs';
const ids = products.map(product => product.id);
const subset = mask => ids.filter((_, i) => (1 << i) & mask);
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'omaa-activation-'));
  const admitted = new Set(), supports = new Set(), registry = {
    async resolve() { return {}; },
    async register(def) {
      if (def.id === registry.broken) throw Error('unavailable ' + def.id);
      assert(!admitted.has(def.id));
      admitted.add(def.id);
      return () => {
        if (registry.busy) { registry.busy = false; throw Error('busy during teardown'); }
        assert(admitted.delete(def.id));
      };
    },
  };
  const ctx = { agents: { list: () => [] }, agentPresets: registry, get() {},
    fiber: { assertActive() {} }, logger: { warn() {} },
    plugin() {
      const owner = Promise.resolve();
      supports.add(owner);
      return Object.assign(owner, { dispose: async () => { assert(supports.delete(owner)); } });
    } };
  const api = createPresetActivation(ctx, directory);
  const file = join(directory, 'presets.json');
  t.after(async () => {
    try { await api.close(); assert.equal(admitted.size, 0); assert.equal(supports.size, 0); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  });
  return { api, registry, admitted, disk: () => existsSync(file) ? JSON.parse(readFileSync(file)) : null };
}

// d59f690 da4bead9. Every subset is legal and has one stable ordering.
// At a given revision exactly one concurrent change can be acknowledged.
test('preset choices, native registrations and durable revisions agree through every subset', async t => {
  const { api, admitted, disk } = fixture(t);
  await api.start();
  for (let revision = 0; revision < 2 ** ids.length; revision++) {
    const enabled = subset((revision * 13 + 3) % (1 << ids.length));
    assert.deepEqual(validateEnabledPresets([...enabled].reverse()), enabled);
    for (const id of enabled) assert.throws(() => validateEnabledPresets([...enabled, id]));
    const results = await Promise.allSettled([api.update({ revision, enabled }), api.update({ revision, enabled: [] })]);
    assert.equal(results[0].status, 'fulfilled', results[0].reason?.message);
    assert.equal(results[1].reason?.code, 'revision-conflict');
    assert.deepEqual(disk(), { enabled, revision: revision + 1 });
    const current = api.inspect();
    assert.deepEqual(new Set(current.mounted), new Set(enabled));
    for (const product of products) {
      assert.equal(api.enabled(product.id), enabled.includes(product.id));
      assert.equal(admitted.has(product.preset), api.enabled(product.id));
    }
    assert.equal(admitted.has('omaa-zcode-profile-skills-local'), enabled.includes('zcode'));
  }
  assert.throws(() => validateEnabledPresets(Array(1)));
});

test('queued mutations and inspection results are independent of caller-owned arrays and metadata', async t => {
  const { api, disk } = fixture(t);
  const input = { revision: 0, enabled: ['pi'] };
  const pending = api.update(input);
  input.revision++;
  input.enabled[0] = 'grok';
  const value = await pending;
  assert.deepEqual(value.enabled, ['pi']);
  value.enabled.length = 0;
  const view = api.inspect();
  assert.deepEqual(view.enabled, ['pi']);
  view.enabled.push('cursor');
  assert.deepEqual(api.inspect().enabled, disk().enabled);
  assert(Object.isFrozen(view.products[0]) || view.products[0] !== products[0]);
});

test('a shutdown during activation cannot commit a choice after closure', async t => {
  const { api, registry, disk } = fixture(t);
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  registry.resolve = async () => { entered.resolve(); await finish.promise; return {}; };
  const update = api.update({ enabled: ['codex'], revision: 0 });
  await entered.promise;
  const closed = api.close();
  finish.resolve();
  await assert.rejects(update, /停用/);
  await closed;
  assert.equal(disk(), null);
  assert.equal(api.inspect().revision, 0);
});

test('partial registration remains owned when the first rollback disposer fails', async t => {
  const { api, registry, admitted } = fixture(t);
  registry.broken = 'omaa-zcode-profile-skills-local';
  registry.busy = true;
  await assert.rejects(api.update({ enabled: ['zcode'], revision: 0 }));
  assert.equal(admitted.size, 0);
  registry.broken = null;
  await api.update({ enabled: ['zcode'], revision: 0 });
  assert.equal(admitted.size, 2);
});
