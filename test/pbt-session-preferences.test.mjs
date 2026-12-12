import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPreferencesStore, defaults, validatePreferences } from '../src/host/preferences.mjs';
import { savePreferences } from '../src/host/preference-change.mjs';
import { createSessionTransfer } from '../src/host/session-transfer.mjs';

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'omaa-transfer-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, store: createPreferencesStore(root), other: createPreferencesStore(root) };
}

// da47d8b4 28be093f. Durable preferences belong to one session. Reused
// readers must see independent writers, including same-size replacement.
test('a preference read is a detached snapshot, with shrink, deletion and invalidation across stores', t => {
  const { store, other, root } = setup(t);
  const keys = ['outputStyle', 'projectMemory', 'agentProfileDirectory', 'agentMemory'];
  for (let mask = 0; mask < 16; mask++) {
    const patch = { theme: mask % 2 ? 'host' : 'prod' };
    for (const [i, key] of keys.entries()) if (mask & (1 << i)) patch[key] = i
      ? { root: '/a', workspacePath: '/x' } : { name: 'test', prompt: 'hello' };
    const next = validatePreferences(defaults, patch, ['prod']);
    other.set('a', next);
    const result = store.get('a');
    assert.deepEqual(result, next);
    for (const key of keys) if (result[key]) Object.assign(result[key], { root: 'changed', name: 'changed' });
    result.theme = 'bad';
    assert.deepEqual(store.get('a'), next);
    assert.deepEqual(other.get('b'), defaults);
    assert.deepEqual(validatePreferences(next, Object.fromEntries(keys.map(key => [key, null])), ['prod']), { ...defaults, theme: patch.theme });
  }
  const dir = join(root, 'preferences');
  writeFileSync(join(dir, readdirSync(dir)[0]), '{malformed');
  assert.throws(() => store.get('a'));
  other.remove('a');
  assert.deepEqual(store.get('a'), defaults);
  assert.equal(store.has('a'), false);
});

const request = { sourceSessionId: 'a', targetSessionId: 'b', requestId: 'one' };
function transaction(t, intervene = () => {}) {
  const { store, other } = setup(t);
  const sessions = new Map(['a', 'b'].map(id => [id, { id, snapshotEvents() { return []; } }]));
  const agent = { status: 'idle', inbox: { nextTurn: [], nextStep: [] } };
  let selections = 0, flushes = 0, active = false;
  const control = {
    async inspect(session) {
      if (session.id === 'b') await intervene('inspect', { other, agent });
      return { savedMode: session.id === 'a' || active ? 'ultra' : 'off', submode: 'free' };
    },
    async select(_id, mode) { selections++; active = mode === 'ultra'; await intervene('select', { other, agent }); },
  };
  store.set('a', { ...defaults, enhancement: true });
  const transfer = createSessionTransfer({ store, workControl: () => control, hub: {
    inspect: async id => ({ session: sessions.get(id), agent }), product: () => ({ id: 'pi' }),
    modeFor: () => 'default', planController() {},
  }, async flush() { flushes++; await intervene('flush', { other, agent }); } });
  return { store, transfer, counts: () => [selections, flushes] };
}

test('replaying an admitted request never reissues work selection or an unnecessary flush', async t => {
  const f = transaction(t);
  const receipts = await Promise.all(Array.from({ length: 6 }, () => f.transfer(request)));
  assert(receipts.every(result => result.copied && result.handledWorkMode));
  assert.deepEqual(f.counts(), [1, 1]);
  await assert.rejects(f.transfer({ ...request, requestId: 'other' }), /独立修改/);
});

for (const stage of ['inspect', 'select', 'flush']) for (const reject of [false, true]) {
  test('newer settings survive a suspended ' + stage + (reject ? ' failure' : ' completion'), async t => {
    const next = { ...defaults, theme: 'host' };
    let changed = false;
    const f = transaction(t, (at, { other }) => {
      if (stage !== at || changed) return;
      changed = true;
      other.set('b', next);
      if (reject) throw Error('late failure');
    });
    await assert.rejects(f.transfer(request), /独立修改|late failure/);
    assert(changed);
    assert.deepEqual(f.store.get('b'), next);
    assert.equal(f.store.transfer('b'), null);
  });
}
for (const queue of ['nextTurn', 'nextStep']) test('draft admission stops when work enters ' + queue, async t => {
  const f = transaction(t, (at, { agent }) => { if (at === 'inspect') agent.inbox[queue].push({}); });
  await assert.rejects(f.transfer(request), /尚未发送/);
  assert.deepEqual(f.counts(), [0, 0]);
  assert(!f.store.has('b'));
});

test('the settings page compensates each failed native transition and preserves its prior receipt', async t => {
  const { store } = setup(t);
  for (const at of ['inspect', 'select', 'plan', 'flush']) for (const existed of [false, true]) {
    const session = { id: at + '-' + existed }, id = session.id;
    const receipt = { requestId: 'previous', sourceSessionId: 'old', preferences: { ...defaults } };
    if (existed) { store.set(id, defaults); store.saveTransfer(id, receipt); }
    const work = { savedMode: 'off', savedSubmode: 'team' };
    let planActive = false, failed = false;
    const fail = stage => { if (stage === at && !failed) { failed = true; throw Error('failed ' + at); } };
    const control = {
      inspect: async () => { fail('inspect'); return work; },
      select: async (_, mode, submode) => { work.savedMode = mode; work.savedSubmode = submode; fail('select'); },
      restore: async (_, value) => Object.assign(work, value),
    };
    const plan = { get: () => ({ active: planActive }), set: (_, enabled) => { planActive = enabled; fail('plan'); } };
    await assert.rejects(savePreferences({ store, session, revision: store.revision(id),
      desired: { ...defaults, theme: 'host', enhancement: true }, control, mode: 'ultra', submode: 'free',
      plan, wantedPlan: true, flush: async () => fail('flush'), validate() {},
    }), new RegExp('failed ' + at));
    assert(failed);
    assert.deepEqual(work, { savedMode: 'off', savedSubmode: 'team' });
    assert(!planActive);
    assert.equal(store.has(id), existed);
    assert.deepEqual(store.get(id), defaults);
    assert.deepEqual(store.transfer(id), existed ? receipt : null);
  }
});

test('only writes to the same target wait, and a failed transaction releases its successor', async t => {
  const { store } = setup(t);
  const fence = Promise.withResolvers(), order = [];
  const first = store.transaction('a', async () => { order.push('a'); await fence.promise; throw Error('first'); });
  const next = store.transaction('a', async () => { order.push('after'); });
  await store.transaction('b', () => order.push('b'));
  assert.deepEqual(order, ['a', 'b']);
  fence.resolve();
  await assert.rejects(first, /first/);
  await next;
  assert.deepEqual(order, ['a', 'b', 'after']);
});
