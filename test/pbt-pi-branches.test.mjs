import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { readNativeSession } from '../src/host/session-read.mjs';
import { branchTreeRows, createPiBranches } from '../src/client/pi-branches.mjs';
import { apply } from '../src/presets/pi/branches.mjs';

// c5b8b52 27a1805. Every acquired native observation is disposed exactly
// once, including identity mismatch, invalid records and late cancellation.
test('reading inactive session history neither activates an agent nor leaks observation leases', async () => {
  for (const scenario of ['valid', 'stale', 'invalid', 'throw', 'cancel', 'cancel-before']) {
    const stop = new AbortController();
    let acquired = 0, released = 0;
    const sessionQuery = { async observeSession(id, options) {
      assert.equal(options.signal, stop.signal);
      assert.equal(options.projectionMode, 'none');
      if (scenario === 'throw') throw Error('unavailable');
      acquired++;
      if (scenario === 'cancel') stop.abort();
      return { header: { id: scenario === 'stale' ? 'another' : id }, events: scenario === 'invalid' ? null : [],
        inheritedEventCount: 0, [Symbol.dispose]() { released++; } };
    } };
    if (scenario === 'cancel-before') stop.abort();
    const request = readNativeSession({ sessionQuery }, 'source', stop.signal);
    if (scenario === 'valid') assert.deepEqual(await request, { meta: { id: 'source' }, events: [], inheritedEventCount: 0 });
    else await assert.rejects(request);
    assert.equal(acquired, Number(!['throw', 'cancel-before'].includes(scenario)));
    assert.equal(released, acquired);
  }
});

function native(t) {
  const old = process.env.DSH_HOME;
  const home = process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'pi-lineage-'));
  const path = join(home, 'omaa/pi-branch-context');
  let cleanup;
  const list = { items: [] };
  const ctx = { omaa: {}, get() {}, on() {}, effect(fn) { cleanup = fn(); }, systemPrompt: { variable() {}, context() {} },
    sessionController: { async list() { return list; } }, sessionQuery: { async observeSession(id) {
      return { header: { id, cwd: '/current', agentPreset: 'omaa-pi' }, events: [], [Symbol.dispose]() {} };
    } } };
  t.after(() => {
    cleanup?.();
    if (old === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = old;
    rmSync(home, { recursive: true, force: true });
  });
  apply(ctx);
  return { list, inspect: id => ctx.omaa.piBranches.inspect(id), write(id, parentSessionId) {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, createHash('sha256').update(id).digest('hex') + '.json'), JSON.stringify({ version: 1, text: 'context', parentSessionId }));
  } };
}

// 045f4cf 41696b6. The list equals the connected native lineage, in host
// order, even for reversed chains, incomplete catalogs and cyclic imports.
test('Pi family traversal preserves every connected branch once, without losing Pi-owned parents', async t => {
  const f = native(t);
  const row = (sessionId, parentSessionId) => ({ sessionId, parentSessionId, cwd: '/current' });
  for (let n = 1; n <= 42; n++) {
    const rows = Array.from({ length: n }, (_, i) => row('s' + i, i ? 's' + (i - 1) : n % 2 ? 's' + (n - 1) : 'absent')).reverse();
    f.list.items = [...rows, row('independent'), { ...row('other', 's0'), cwd: '/elsewhere' }, { ...row('child', 's0'), origin: 'subagent' }];
    const { branches } = await f.inspect('s' + Math.floor(n / 2));
    assert.deepEqual(branches.map(b => b.sessionId), rows.map(b => b.sessionId));
    const shown = branchTreeRows(branches);
    assert.equal(shown.length, n);
    assert.equal(new Set(shown.map(b => b.sessionId)).size, n);
    assert.equal(shown.filter(b => b.current).length, 1);
    assert(shown.every(b => b.depth >= 0 && b.depth < n));
  }
  f.write('a', 'x');
  f.list.items = [row('a', 'wrong'), row('x'), row('wrong')];
  assert.deepEqual((await f.inspect('x')).branches.map(b => b.sessionId), ['a', 'x']);
  f.write('a', 'wrong');
  assert.deepEqual((await f.inspect('x')).branches.map(b => b.sessionId), ['x']);
});

for (const phase of ['dispose', 'switch', 'preset']) test('Pi cannot submit a prior tree action after ' + phase, async t => {
  const ready = Promise.withResolvers();
  let current = { sessionId: 'a', data: { product: { id: 'pi' } } }, change, issued = 0;
  const settings = { getSnapshot: () => current, subscribe(fn) { change = fn; return () => {}; } };
  const controller = createPiBranches(settings, {}, { using: async (_id, _options, fn) => fn({ ready: ready.promise }) });
  t.after(() => controller.dispose());
  const request = controller.submitTreeText('the old selection');
  if (phase === 'dispose') controller.dispose();
  else {
    const old = current;
    current = phase === 'switch' ? { ...current, sessionId: 'b' } : { ...current, data: null };
    change();
    current = old; change();
  }
  ready.resolve({ session: { getSnapshot: () => ({}), beginSubmission() { issued++; return { requestId: 'stale' }; },
    async prompt() { return { ok: true, value: { accepted: true } }; } } });
  await assert.rejects(request);
  assert.equal(issued, 0);
  if (phase === 'dispose') await assert.rejects(controller.submitTreeText('new'));
});

function ui(t, request) {
  const settings = { getSnapshot: () => ({ sessionId: 'a', data: { product: { id: 'pi' } } }), subscribe: () => () => {} };
  const controller = createPiBranches(settings, { openSession() {} }, { async refresh() {} }, async (_, options) =>
    new Response(JSON.stringify(await request(options.body && JSON.parse(options.body)))));
  t.after(() => controller.dispose());
  return controller;
}
const tree = { sessionId: 'a', head: 5, canFork: true, points: [], tree: { head: 4 }, branches: [] };

test('navigation and compaction retain their receipt if a later refresh fails', async t => {
  for (const action of ['navigate', 'compact']) {
    let requests = 0;
    const result = { editorText: 'retained', newLeafId: 'b' };
    const controller = ui(t, body => {
      requests++;
      if (requests === 1) return tree;
      if (requests === 2) {
        assert.equal(body.action, action);
        assert.equal(body.head, 4);
        return result;
      }
      throw Error('disconnected');
    });
    await controller.refresh();
    assert.deepEqual(await controller.treeAction(action, { action: 'obsolete', head: -1 }), result);
    const state = controller.getSnapshot();
    assert.deepEqual(state.treeResult, result);
    assert.equal(state.editorText, result.editorText);
    assert.match(state.error, /刷新/);
    assert(!state.saving && !state.treeSaving);
    await assert.rejects(controller.treeAction(action));
    assert.equal(requests, 3);
  }
});

test('a pending fork identity survives refresh until the native list actually contains it', async t => {
  const branch = { sessionId: 'b', forkConfirmed: true };
  let branches = [], writes = 0;
  const controller = ui(t, body => {
    if (!body) return { ...tree, branches };
    writes++;
    return branch;
  });
  await controller.refresh();
  await controller.fork();
  await controller.refresh();
  assert.deepEqual(controller.getSnapshot().result, branch);
  await assert.rejects(controller.fork(), /分支已创建/);
  assert.equal(writes, 1);
  branches = [branch];
  await controller.refresh();
  assert.equal(controller.getSnapshot().result, null);
});
