import { z } from 'zod';
import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';

export const outputStyleSchema = z.object({
  name: z.string().trim().min(1).max(128),
  prompt: z.string().min(1).max(16384).refine(value => value.trim().length > 0),
  keepCodingInstructions: z.boolean().optional(),
}).strict();
export const projectMemoryRootSchema = z.string().min(1).max(4096).refine(value => !value.includes('\0')
  && (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(value)), 'Directory paths must be absolute and contain no NUL.');
export const projectMemorySchema = z.object({ root: projectMemoryRootSchema, workspacePath: projectMemoryRootSchema }).strict();
export const preferenceSchema = z.object({ enhancement: z.boolean(), theme: z.string(), mode: z.enum(['default', 'ask']),
  outputStyle: outputStyleSchema.optional(), projectMemory: projectMemorySchema.optional(),
  agentProfileDirectory: projectMemorySchema.optional(), agentMemory: projectMemorySchema.optional() }).strict();
export const defaults = Object.freeze({ enhancement: false, theme: 'product', mode: 'default' });
export function createPreferencesStore(directory) {
  const folder = join(directory, 'preferences');
  const cache = new Map(), pending = new Map();
  const entry = id => {
    if (cache.has(id)) return cache.get(id);
    const name = createHash('sha256').update(id).digest('hex') + '.json';
    const record = { file: join(folder, name), transfer: join(directory, 'transfers', name) };
    if (cache.size >= 256) cache.delete(cache.keys().next().value);
    cache.set(id, record);
    return record;
  };
  // Atomic replacement changes identity even for same-size data. Check the
  // live path on every read, including the empty and cross-process cases.
  const revision = id => {
    const stat = statSync(entry(id).file, { bigint: true, throwIfNoEntry: false });
    return stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
  };
  const transferFor = id => entry(id).transfer;
  const fileFor = id => entry(id).file;
  const atomic = (file, value) => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = file + '.' + randomUUID() + '.tmp';
    try { writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' }); renameSync(temporary, file); }
    finally { rmSync(temporary, { force: true }); }
  };
  return {
    revision,
    async transaction(id, action) {
      const work = (pending.get(id) ?? Promise.resolve()).catch(() => {}).then(() => action());
      pending.set(id, work);
      try { return await work; }
      finally { if (pending.get(id) === work) pending.delete(id); }
    },
    has: id => revision(id) !== undefined,
    get(id) {
      const record = entry(id), version = revision(id);
      if (version === undefined) return { ...defaults };
      if (record.version !== version) {
        try { record.value = preferenceSchema.parse(JSON.parse(readFileSync(record.file, 'utf8'))); }
        catch (error) { if (error.code !== 'ENOENT') throw error; return { ...defaults }; }
        record.version = version;
      }
      // Preferences contain scalar fields and flat, optional child objects.
      const value = { ...record.value };
      for (const key in value) if (typeof value[key] === 'object') value[key] = { ...value[key] };
      return value;
    },
    set(id, value) {
      atomic(fileFor(id), preferenceSchema.parse(value));
      entry(id).version = undefined;
      rmSync(transferFor(id), { force: true });
      return revision(id);
    },
    remove(id) { rmSync(fileFor(id), { force: true }); rmSync(transferFor(id), { force: true }); cache.delete(id); },
    transfer(id) {
      try { return JSON.parse(readFileSync(transferFor(id), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    saveTransfer(id, value) { atomic(transferFor(id), value); },
  };
}
export function validatePreferences(previous, patch, themes) {
  const keys = ['enhancement', 'theme', 'mode', 'outputStyle', 'projectMemory', 'agentProfileDirectory', 'agentMemory'];
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some(key => !keys.includes(key))) throw new Error('无效的预设设置');
  const merged = { ...previous, ...patch };
  if (patch.outputStyle === null) delete merged.outputStyle;
  if (patch.projectMemory === null) delete merged.projectMemory;
  if (patch.agentProfileDirectory === null) delete merged.agentProfileDirectory;
  if (patch.agentMemory === null) delete merged.agentMemory;
  const value = preferenceSchema.parse(merged);
  if (!new Set(['product', 'host', 'omd', ...themes]).has(value.theme)) throw new Error('此主题不可用');
  return value;
}
