import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ScheduleService, decodeScheduleRecord } from '@deepseek-ai/dsh-schedule';
import { scheduleOriginal, scheduleRecord, sessionScheduleRow } from './native-schedule.mjs';

// rc.2's public update re-anchors intervals, and delete has no expected-record
// condition. This narrow, version-pinned seam joins the ORIGINAL FIFO used by
// create/update/delete/delivery/archive. It never replaces a service or timer.
// Keep both the complete package implementation and the live method identities
// checked: a different host must be reviewed before this seam can write.
const binding = JSON.parse(readFileSync(new URL('../presets/grok/source.json', import.meta.url), 'utf8')).schedulerAdapter.transactionCompatibility;
const versions = [...binding.reviewedVersions, ...Object.keys(binding.variants ?? {})];
const methods = Object.fromEntries(Object.keys(binding.methods)
  .map(name => [name, ScheduleService.prototype[name]]));
let verified;
const hash = value => createHash('sha256').update(value).digest('hex');
const catalogRow = (task, service) => task.target ? sessionScheduleRow(service.entry(task)) : ({ ...task.record, sessionId: task.sessionId, status: task.status,
  ...(task.lastDelivery === undefined ? {} : { lastDelivery: task.lastDelivery }) });
export const scheduleConflict = () => Object.assign(Error('Native schedule changed; refresh its current record before retrying.'), { code: 'schedule_conflict' });

export function verifyGrokScheduleImplementation() {
  if (!verified) {
    const require = createRequire(import.meta.url);
    const manifest = JSON.parse(readFileSync(require.resolve('@deepseek-ai/dsh-schedule/package.json'), 'utf8'));
    const variant = binding.variants?.[manifest.version];
    const implementationSha256 = variant?.implementationSha256 ?? binding.implementationSha256;
    const expected = { ...binding.methods, ...variant?.methods };
    if (!versions.includes(manifest.version) || hash(readFileSync(require.resolve('@deepseek-ai/dsh-schedule'))) !== implementationSha256
      || Object.entries(methods).some(([name, method]) => typeof method !== 'function' || hash(Function.prototype.toString.call(method)) !== expected[name]))
      throw Error('Grok phase-preserving schedule transactions require a reviewed DSH Schedule implementation: ' + versions.join(', '));
    verified = { version: manifest.version, implementationSha256 };
  }
  return { ...verified };
}

export function assertGrokScheduleTransaction(schedule) {
  const service = scheduleOriginal(schedule);
  verifyGrokScheduleImplementation();
  if (!service || Object.getPrototypeOf(service) !== ScheduleService.prototype
    || Object.entries(methods).some(([name, method]) => service[name] !== method)
    || service.stopping || typeof service.runtime?.requestDrive !== 'function')
    throw Error('The reviewed native Schedule queue is unavailable or has been replaced.');
  return service;
}

// `expected` is a complete catalog row, including status and last delivery.
// The callback may persist its own intent/result while retaining the queue.
// Cross-domain persistence is NOT atomic: callers must fence an unknown result.
export async function withGrokScheduleTransaction(schedule, { sessionId, id, expected, signal, check = () => {} }, work) {
  const service = assertGrokScheduleTransaction(schedule);
  return service.serialize(async () => {
    const domain = await service.getDomain();
    const guard = () => { signal?.throwIfAborted(); assertGrokScheduleTransaction(schedule); check(); };
    guard();
    const tasks = domain.table('tasks'), current = tasks.get(id);
    if (!current || (current.target ? current.target.kind !== 'session' || current.target.sessionId !== sessionId : current.sessionId !== sessionId)) {
      if (expected !== undefined) throw scheduleConflict();
      return work({ current: undefined });
    }
    if (!isDeepStrictEqual(catalogRow(current, service), expected)) throw scheduleConflict();
    let used = false;
    const beginWrite = () => {
      guard();
      if (used || tasks.get(id) !== current) throw scheduleConflict();
      used = true;
    };
    const notify = (task, action) => { service.emitChanged(); service.runtime.requestDrive(); if (task.target) service.queueNotification(task, sessionId, action); };
    return work({ current: structuredClone(catalogRow(current, service)), check: guard,
      async replace(record) {
        if (current.target) await service.validateTarget(current.target, signal);
        else {
          const refusal = service.reminderTargetRefusal(sessionId);
          if (refusal) throw Error(refusal.message ?? refusal.code);
        }
        const next = decodeScheduleRecord(current.target ? scheduleRecord(record) : record);
        if (current.status !== 'active' || next.id !== id) throw scheduleConflict();
        beginWrite();
        const updated = { ...current, record: next, ...(current.target ? { updatedAt: new Date().toISOString() } : {}) };
        await tasks.put(id, updated);
        notify(updated, 'updated');
        return catalogRow(updated, service);
      },
      async remove() {
        beginWrite();
        await tasks.delete(id);
        notify(current, 'deleted');
        return { id, deleted: true };
      },
    });
  });
}

// Fixed Grok actor.rs Update and types.rs next_fire_at: keep the creation or
// last-fire anchor. If the proposed next fire is already due, move the anchor
// to the accepted update time; do not replay missed occurrences.
export function grokUpdatedTarget(anchorAt, seconds, now = Date.now()) {
  const anchor = typeof anchorAt === 'string' ? Date.parse(anchorAt) : NaN;
  if (!Number.isSafeInteger(anchor) || !Number.isSafeInteger(now) || !Number.isSafeInteger(seconds)
    || seconds < 60 || !Number.isSafeInteger(seconds * 1000)) throw Error('Invalid Grok schedule anchor or interval.');
  const interval = seconds * 1000;
  const next = (anchor + interval <= now ? now : anchor) + interval;
  const date = new Date(next), year = date.getUTCFullYear();
  if (!Number.isFinite(year) || year < 0 || year > 9999) throw Error('Grok schedule target is outside the supported date range.');
  return date.toISOString();
}
