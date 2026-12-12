import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as review from '../src/client/cursor-review-state.mjs';
import { createCursorReview } from '../src/presets/cursor/review.mjs';

const data = product => ({ sessionId: 'a', data: { product: { id: product }, mode: 'default' } });
const response = (value, status) => new Response(JSON.stringify(value), { status });
const notes = revision => ({ revision, comments: [], reviewed: [] });
function fixture(t, product) {
  let snapshot = data(product), change;
  const requests = [];
  const settings = { getSnapshot: () => snapshot, subscribe(fn) { change = fn; return () => {}; } };
  const store = review.createCursorReviewState(settings, (url, options) => {
    const request = Promise.withResolvers();
    requests.push({ ...request, url, options });
    return request.promise;
  }, product);
  t.after(() => store.dispose());
  return { store, requests, set(view) { snapshot = view; change(); } };
}

// 6476f912 6e546acb. Reads, save acknowledgements and notifications may be
// delivered in any order. The UI must retain the newest confirmed revision.
for (const product of ['cursor', 'codex']) {
  for (const readFirst of [false, true]) for (const incoming of [1, 3]) {
    test(product + ' retains the newest notes regardless of response order ' + [readFirst, incoming], async t => {
      const { store, requests } = fixture(t, product);
      const load = store.refreshNotes();
      requests[0].resolve(response(notes(1))); await load;
      const save = store.update({ action: 'mark-reviewed' }), refresh = store.refreshNotes();
      const read = async () => { requests[2].resolve(response(notes(incoming))); await refresh; };
      const write = async () => { requests[1].resolve(response(notes(2))); assert.equal((await save).revision, 2); };
      if (readFirst) { await read(); await write(); } else { await write(); await read(); }
      const current = store.getSnapshot();
      assert.equal(current.notes.revision, Math.max(incoming, 2));
      assert(!current.notesLoading && !current.writing);
    });
  }

  test(product + ' cancels metadata, releases a transient preset and refuses work after disposal', async t => {
    const { store, requests, set } = fixture(t, product);
    const reading = store.metadata(), opening = store.open();
    set({ sessionId: 'a', loading: true, data: null, agentPreset: 'omaa-pi' });
    set(data(product));
    for (const request of requests.slice(0, 4)) {
      assert.equal(request.options.signal?.aborted, true);
      request.resolve(response({ files: [], editors: ['outdated'] }));
    }
    await Promise.all([reading, opening]);
    assert.equal(store.getSnapshot().summary, null);
    assert.deepEqual(store.getSnapshot().editors, []);
    store.dispose();
    const action = store.openEditor({ path: 'a.txt' });
    requests[4]?.resolve(response({ opened: true }));
    await assert.rejects(action);
    assert.equal(requests.length, 4);
  });
}

// 1d216fe8 045f4cfc 4251ec08. Only the selected comparison, path and side contribute.
test('review marks equal a direct scan for every file, line and version', () => {
  for (let n = 0; n < 60; n++) {
    const summary = { root: '/src', revision: 'r', scope: 'working', files: Array.from({ length: n }, (_, i) => ({ path: String(i) })) };
    const reviewed = Array.from({ length: n * 2 }, (_, i) => ({
      root: i % 3 ? '/src' : '/other', revision: i % 4 ? 'r' : 'old', scope: i % 5 ? 'working' : 'branch', path: String(i % (n + 4)),
    }));
    const comments = reviewed.map((row, i) => ({ status: i % 8 ? 'draft' : 'resolved',
      target: { ...row, path: i % 3 ? 'file' : 'other', side: i % 2 ? 'new' : 'old', line: 1 + i % 5 } }));
    const marked = review.reviewMarks({ reviewed, comments }, summary, 'file');
    let total = 0;
    for (const { path } of summary.files) {
      const expected = reviewed.some(row => row.path === path && row.root === summary.root && row.scope === summary.scope && row.revision === summary.revision);
      assert.equal(marked.reviewed.has(path), expected);
      if (expected) total++;
    }
    assert.equal(marked.reviewedCount, total);
    for (const side of ['old', 'new']) for (let line = 1; line <= 5; line++) {
      const expected = comments.filter(({ target, status }) => status !== 'resolved' && target.root === summary.root && target.scope === summary.scope
        && target.revision === summary.revision && target.path === 'file' && target.side === side && target.line === line).length;
      assert.equal(marked.counts[side + ':' + line] ?? 0, expected);
    }
  }
});

test('durable note revisions cannot be negative or wrap to an unsafe integer', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'omaa-review-limits-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const id = 'fixture', file = join(directory, createHash('sha256').update(id).digest('hex') + '.json');
  const api = createCursorReview({ directory, hub: { inspect: async () => ({ agent: {}, session: {} }), product: () => ({ id: 'cursor' }) } });
  for (const revision of [-1, Number.MAX_SAFE_INTEGER]) {
    const state = { ...notes(revision), version: 1, comments: [{ id: 'one', status: 'draft', version: 1 }] };
    const text = JSON.stringify(state);
    writeFileSync(file, text);
    await assert.rejects(api.update(id, { revision, action: 'delete-comment', id: 'one' }));
    assert.equal(readFileSync(file, 'utf8'), text);
  }
});

test('an incomplete review receipt keeps the available highlights without counting unrelated lines', () => {
  const revision = { root:'/project', revision:1, scope:'working' };
  const summary = { ...revision, files:[{ path:'app.ts' }] };
  for (const reviewed of [undefined,[],[{ ...revision, path:'app.ts' }]]) {
    for (const comments of [undefined,[],[{ status:'draft',target:{...revision,path:'app.ts',side:'new',line:2} }]]) {
      const result = review.reviewMarks({ reviewed,comments },summary,'app.ts');
      assert.equal(result.reviewedCount,reviewed?.length ?? 0);
      assert.deepEqual(result.counts,comments?.length ? { 'new:2':1 } : {});
    }
  }
});
