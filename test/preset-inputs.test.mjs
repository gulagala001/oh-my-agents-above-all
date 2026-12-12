import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const offline = { offline: true };
const commit = 'c'.repeat(40);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function fixture(t, mutate = () => {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'preset-inputs-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = join(dir, 'omaa');
  const save = async (name, content) => {
    const path = join(project, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  };
  const files = [];
  for (const [index, data] of ['', 'export {}', 'π😀\r\n', 'a\0b', '树'.repeat(4097)].entries()) {
    const path = 'core/d' + index + '/source.ts', file = 'sources/upstream/' + path;
    files.push({ path, file, bytes: Buffer.byteLength(data), sha256: sha256(data),
      url: 'https://github.com/earendil-works/pi/blob/' + commit + '/' + path });
    await save('src/presets/pi/' + file, data);
  }
  mutate(files);
  await save('src/presets/pi/source.json', JSON.stringify({ files }));
  for (const name of ['grok/source.json', 'zcode/sources/source.json', 'zcode/sources/build-inputs.json'])
    await save('src/presets/' + name, '{"files":[]}');
  const module = join(project, 'scripts/preset-inputs.mjs');
  await mkdir(dirname(module));
  await copyFile(new URL('../scripts/preset-inputs.mjs', import.meta.url), module);
  return { project, files: files.map(row => 'src/presets/pi/' + row.file), ...await import(pathToFileURL(module)) };
}

test('a concurrent offline build restores exact input bytes and rejects incomplete, altered and shadow files', async t => {
  const f = await fixture(t);
  const prepare = () => f.preparePresetInputs(offline);
  const roots = await Promise.all(Array.from({ length: 5 }, prepare));
  assert.equal(new Set(roots).size, 1);
  for (const path of f.files) {
    const local = join(f.project, path), contents = await readFile(local), restored = f.presetInput(path);
    assert.deepEqual(await readFile(restored), contents);
    await rm(local);
    await prepare();
    await writeFile(restored, Buffer.concat([contents, Buffer.from([1])]));
    await assert.rejects(prepare, /checksum mismatch/);
    await rm(restored);
    await assert.rejects(prepare, /Missing preset input/);
    await writeFile(restored, contents);
  }
  await writeFile(join(roots[0], 'unexpected.ts'), '');
  await assert.rejects(prepare, /Unexpected preset input/);
});

test('empty offline cache requires the pinned source and never trusts a side copy', async t => {
  const f = await fixture(t);
  const local = join(f.project, f.files[0]);
  await rm(local);
  await assert.rejects(f.preparePresetInputs(offline), /Prepare preset inputs/);
  await writeFile(local, 'stale');
  await assert.rejects(f.preparePresetInputs(offline), /checksum mismatch/);
  if (process.platform !== 'win32') {
    await rm(local);
    await symlink(join(f.project, f.files[1]), local);
    await assert.rejects(f.preparePresetInputs(offline), /Linked local source/);
  }
});

test('inconsistent pin metadata fails before a build can run', async t => {
  for (const mutate of [
    ([row]) => { row.bytes = -1; },
    ([row]) => { row.url = row.url.replace(commit, 'main'); },
    ([row]) => { row.path = 'other.ts'; },
    ([row]) => { row.file = 'sources/../' + row.path; },
    ([row]) => { row.url = row.url.replace('/pi/', '/elsewhere/'); },
    rows => rows.push({ ...rows[0], sha256: 'a'.repeat(64) }),
  ]) await assert.rejects(fixture(t, mutate), /Invalid preset pin|Conflicting preset digests/);
});
