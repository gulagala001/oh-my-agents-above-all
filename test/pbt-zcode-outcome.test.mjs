import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunFailure } from '../src/presets/zcode/run-failure.mjs';
import { createRunProgress } from '../src/presets/zcode/run-progress.mjs';

// 5661a16d. Cancellation, an uncertain external effect and cleanup losses
// are independent observations. A job must not lose one while recording another.
test('ZCode retains the first effect diagnostic and the native cancellation owner through shutdown', async () => {
  for (const stop of ['user', 'model', 'interrupted', 'scope', 'cleanup', undefined]) for (const when of ['before', 'after']) {
    for (const code of ['uncertain_effect', 'denied', undefined]) for (const count of [0, 1, 9]) {
      const control = new AbortController(), record = { control };
      const failure = createRunFailure(record);
      const halt = () => {
        if (stop === 'cleanup') return failure.endExecution();
        if (stop && stop !== 'scope') record.stopReason = stop;
        if (stop) control.abort(Error('stopped'));
      };
      if (when === 'before') halt();
      const first = Object.assign(Error('observed'), { code });
      failure.fatal(first);
      if (when === 'after') halt();
      first.message = 'later error'; first.code = 'changed';
      failure.fatal(Error('second exception'));
      failure.endExecution();
      const kind = when === 'before' && stop && stop !== 'cleanup' && code === 'uncertain_effect' ? 'abort' : 'exception';
      let error = failure.value();
      assert.equal(failure.cause, first);
      for (let i = 0; i < count; i++) error = failure.cleanup(error, 'stage-' + i, Error('cleanup-' + i));
      assert.equal(error.kind, kind);
      assert.equal(error.code, code);
      assert.equal(error.message, 'observed');
      assert.equal(error.cleanupFailures?.length ?? 0, count);
      assert.deepEqual(error, failure.value());
      const saved = {};
      const progress = createRunProgress({ parent: { id: 'parent' }, runId: 'run', signal: control.signal,
        stopReason: () => record.stopReason, store: { mutate: async (_parent, _run, apply) => apply(saved) } });
      await progress.start({ phaseNames: [], holes: [] });
      await progress.finish({ error }); await progress.flush();
      assert.equal(saved.runtime.status, kind === 'abort' ? 'stopped' : 'errored');
      assert.equal(saved.runtime.stopReason, kind === 'abort' ? record.stopReason : undefined);
    }
  }
});

test('cleanup diagnostics are serializable and bounded even for repeated, cyclic or throwing causes', () => {
  for (const reason of [0, null, undefined, false, '', { get message() { throw Error('unavailable'); } }]) {
    const control = new AbortController(), failure = createRunFailure({ control });
    failure.fatal(reason);
    assert(failure.cause);
    const cycle = Object.assign(Error('x'.repeat(2048)), { cause: reason, code: 'a'.repeat(256) });
    cycle.errors = Array.from({ length: 10 }, (_, i) => i === 0 ? cycle : new AggregateError([cycle], 'related'));
    let current;
    for (let i = 0; i < 14; i++) current = failure.cleanup(current, 'stage-' + i, cycle);
    assert.doesNotThrow(() => JSON.stringify(current));
    assert.equal(current.cleanupFailures.length, 9);
    for (const detail of current.cleanupFailures) {
      let nodes = 0;
      const visit = (row, depth) => {
        nodes++;
        assert(depth < 3 && row.message.length <= 512 && row.name.length <= 96 && (row.code?.length ?? 0) <= 96);
        for (const child of row.causes ?? []) visit(child, depth + 1);
      };
      visit(detail, 0);
      assert(nodes <= 8);
    }
  }
});

test('an external cancellation stays distinct from routine teardown, regardless of final receipt timing', () => {
  for (const order of ['mode', 'cleanup', 'failure']) for (const stage of ['actors', 'world', 'journal']) {
    const control = new AbortController(), failure = createRunFailure({ control });
    let reads = 0;
    const receipt = { get code() { return ++reads === 1 ? 'uncertain_effect' : undefined; }, message: 'pending result' };
    if (order === 'mode') control.abort(Error('Workflow working mode changed.'));
    if (order !== 'failure') failure.endExecution();
    failure.fatal(receipt);
    failure.endExecution();
    const error = failure.cleanup(failure.value(), stage, Error('additional failure'));
    assert.equal(error.kind, order === 'mode' ? 'abort' : 'exception');
    assert.equal(error.code, 'uncertain_effect');
    assert.equal(error.cleanupFailures[0].stage, stage);
    assert.equal(reads, 1);
  }
});
