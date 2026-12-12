import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { parseInterval } from '../src/presets/grok/scheduler.mjs';
import { createGrokScheduleExpiry } from '../src/presets/grok/schedule-expiry.mjs';
import { parseGrokScheduleDue } from '../src/presets/grok/schedule-runtime.mjs';
import { grokUpdatedTarget } from '../src/host/grok-schedule-transaction.mjs';

const instant = ms => new Date(ms).toISOString();
const epoch = Date.UTC(2028, 1, 29);
const units = { s: 1n, m: 60n, h: 3600n, d: 86400n };

// a1c2b71 466a0b3. Input arithmetic is exact before crossing the native
// minimum, integer and date-range boundaries, including already due tasks.
test('schedule intervals and their first future target follow integer arithmetic', () => {
  for (const [unit, scale] of Object.entries(units)) {
    const limit = BigInt(Number.MAX_SAFE_INTEGER) / scale;
    for (const count of [0n, 1n, 59n, 60n, 61n, 756n, 56789n, limit - 1n, limit, limit + 1n, 10n ** 200n]) {
      const seconds = count * scale, text = ' +000' + count + unit + ' ';
      if (seconds === 0n || seconds > BigInt(Number.MAX_SAFE_INTEGER)) {
        assert.throws(() => parseInterval(text));
        continue;
      }
      const duration = Math.max(60, Number(seconds));
      assert.equal(parseInterval(text), duration);
      if (duration > 1e10) {
        assert.throws(() => grokUpdatedTarget(instant(epoch), duration, epoch));
        continue;
      }
      const target = epoch + duration * 1000;
      for (const now of [epoch - 1, target - 1, target, target + 1, target + 3 * duration * 1000]) {
        const result = Date.parse(grokUpdatedTarget(instant(epoch), duration, now));
        assert.equal(result, target > now ? target : now + duration * 1000);
        assert(result > now);
      }
    }
  }
  for (const duration of ['60', 60.25, NaN, 59, null]) assert.throws(() => grokUpdatedTarget(instant(epoch), duration, epoch));
  for (const now of [NaN, '0', 1.2]) assert.throws(() => grokUpdatedTarget(instant(epoch), 60, now));
});

test('only a canonical single native text frame round trips schedule identities and Unicode prompts', () => {
  const header = '[SCHEDULE REMINDER BATCH]\nThis is a scheduled message from the user\nreminders_json: ';
  const frame = (text, kind = 'schedule') => ({ source: { kind }, content: [{ type: 'text', text }] });
  for (const id of ['id', '任务🎛', 'next\nline', 'a'.repeat(512)]) for (const prompt of ['', '\n', '"test"', 'é🙌']) {
    const rows = [{ schedule_id: id, occurrence_at: instant(epoch), reminder_prompt: prompt }];
    const text = header + JSON.stringify(rows);
    assert.deepEqual(parseGrokScheduleDue(frame(text)), rows);
    for (const kind of ['user', 'agent-message', 'plugin']) assert.equal(parseGrokScheduleDue(frame(text, kind)), undefined);
    for (const invalid of [text + '\n', text + ' ', header + JSON.stringify([{ ...rows[0], extra: true }]), header + '[]'])
      assert.equal(parseGrokScheduleDue(frame(invalid)), undefined);
    for (const content of [[null], Array(1), { length: 1, 0: { type: 'text', text } }, null, []])
      assert.equal(parseGrokScheduleDue({ source: { kind: 'schedule' }, content }), undefined);
  }
});

for (const change of ['remove', 'postpone', 'replace']) test('expiry rechecks later owners after notification during another callback ' + change, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: epoch });
  const first = { id: 'first', expiresAt: instant(epoch) }, second = { id: 'second', expiresAt: instant(epoch) };
  const gate = Promise.withResolvers(), log = [];
  let rows = [first, second];
  const driver = createGrokScheduleExpiry({}, { list: () => rows, async expire(id) {
    log.push(id);
    if (id === first.id) await gate.promise;
  } });
  t.after(() => { gate.resolve(); return driver.close(); });
  t.mock.timers.tick(1);
  await tick();
  assert.deepEqual(log, ['first']);
  rows = change === 'remove' ? [] : [{ id: change === 'postpone' ? second.id : 'new', expiresAt: instant(epoch + 500) }];
  driver.notify();
  gate.resolve();
  await tick();
  t.mock.timers.tick(400);
  await tick();
  assert.deepEqual(log, ['first']);
  t.mock.timers.tick(100);
  await tick();
  assert.deepEqual(log, ['first', ...rows.map(row => row.id)]);
  await driver.close();
});
