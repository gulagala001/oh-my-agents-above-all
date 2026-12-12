// Capture the original failure at the point of observation. An asynchronous
// cleanup may fail too, but it cannot turn an uncertain command into a safe
// replay, or change who cancelled the run.
const read = (value, key) => { try { return value?.[key]; } catch { return undefined; } };
function diagnostic(value, kind) {
  const name = read(value, 'name'), message = read(value, 'message'), code = read(value, 'code');
  let text = message;
  if (typeof text !== 'string') {
    try { text = String(value); } catch { text = 'Unknown workflow failure'; }
  }
  return { kind, name: typeof name === 'string' ? name : 'Error', message: text, ...(typeof code === 'string' ? { code } : {}) };
}

export function createRunFailure(record) {
  const { control } = record, cleanupFailures = [];
  let cause, first, ending = false;
  const interrupted = () => control.signal.aborted && !ending;
  const fatal = error => {
    if (first) return;
    const stopped = interrupted();
    first = diagnostic(error, 'exception');
    // A user stop, mode change or scope teardown can race the final
    // receipt. Keep both the cancellation and any uncertainty about effects.
    if (stopped && (first.code === 'uncertain_effect' || error === control.signal.reason || first.name === 'AbortError'))
      first.kind = 'abort';
    cause = error || Object.assign(Error(first.message), first);
    control.abort(cause);
  };
  const value = error => ({ ...(first ?? diagnostic(error, interrupted() ? 'abort' : 'exception')),
    ...(cleanupFailures.length ? { cleanupFailures: [...cleanupFailures] } : {}) });
  return {
    fatal, value, get cause() { return cause; },
    endExecution() {
      if (control.signal.aborted) return;
      ending = true;
      control.abort(Error('Workflow execution ended.'));
    },
    cleanup(current, stage, error) {
      const detail = describeCleanup(error);
      if (cleanupFailures.length < 9) cleanupFailures.push({ stage, ...detail });
      return { ...(first ?? current ?? diagnostic(detail, 'exception')), cleanupFailures: [...cleanupFailures] };
    },
  };
}

// Bound persisted cleanup evidence to eight nodes and three levels per stage.
function describeCleanup(error) {
  let remaining = 8;
  const seen = new Set();
  const describe = (value, depth = 0) => {
    remaining--;
    const name = read(value, 'name'), message = read(value, 'message'), code = read(value, 'code');
    const raw = typeof message === 'string' ? message
      : value === null || typeof value !== 'object' && typeof value !== 'function' ? String(value) : 'Unknown cleanup failure';
    const row = { name: typeof name === 'string' ? name.slice(0, 96) : 'Error', message: raw.slice(0, 512),
      ...(typeof code === 'string' ? { code: code.slice(0, 96) } : {}) };
    if (raw.length > 512 || typeof name === 'string' && name.length > 96 || typeof code === 'string' && code.length > 96) row.truncated = true;
    if (seen.has(value)) { row.truncated = true; return row; }
    seen.add(value);
    const errors = read(value, 'errors'), cause = read(value, 'cause');
    const children = [];
    if (Array.isArray(errors)) {
      const count = read(errors, 'length');
      for (let index = 0; index < Math.min(count, 4); index++) children.push(read(errors, index));
      if (count > 4) row.truncated = true;
    }
    if (cause !== undefined) children.push(cause);
    for (const child of children) {
      if (depth >= 2 || remaining === 0) { row.truncated = true; break; }
      (row.causes ??= []).push(describe(child, depth + 1));
    }
    return row;
  };
  return describe(error);
}
