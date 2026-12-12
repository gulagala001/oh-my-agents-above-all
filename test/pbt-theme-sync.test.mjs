import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { syncThemes } from '../scripts/sync-theme-support.mjs';
import provenance from '../src/client/themes/shared/provenance.json' with { type: 'json' };

// 0609dcf9, 338b24d7, 58555a9c. Updating an upstream stylesheet must keep
// local slot adapters, the coordination protocol and redistribution notices.
test('sync follows exact snapshots only, preserving every adaptation and license across retries', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'theme-sync-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'source'), themes = join(dir, 'src/client/themes'), shared = join(themes, 'shared');
  await cp(new URL('../src/client/themes/shared', import.meta.url), shared, { recursive: true });
  const contract = join(source, 'src/client/skins/coordinator.mjs');
  await mkdir(dirname(contract), { recursive: true });
  await writeFile(join(themes, 'coordinator.mjs'), 'shared');
  const snapshots = provenance.snapshots;
  for (const row of snapshots) {
    const file = join(source, row.source);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, 'updated ' + row.path + ' 图');
  }
  const inventory = ['provenance.json', ...snapshots.map(r => r.path)];
  const capture = () => Promise.all(inventory.map(file => readFile(join(shared, file))));
  const original = await capture();
  await writeFile(contract, 'different');
  await assert.rejects(syncThemes(source, dir), /coordinator/);
  assert.equal(await readFile(contract, 'utf8'), 'different');
  assert.deepEqual(await capture(), original);
  await writeFile(contract, 'shared');
  for (const [i, row] of snapshots.entries()) {
    const path = join(shared, row.path);
    await writeFile(path, 'local work');
    const before = await capture();
    await assert.rejects(syncThemes(source, dir), /Unrecorded/);
    assert.deepEqual(await capture(), before);
    await writeFile(path, original[i+1]);
  }
  assert.equal(await syncThemes(source, dir), snapshots.filter(row => !row.adaptation).length);
  const after = await capture();
  const { snapshots: updated, ...notices } = JSON.parse(after[0]);
  const { snapshots: _, ...expected } = provenance;
  assert.deepEqual(notices, expected);
  for (const [i, row] of snapshots.entries()) {
    const actual = after[i+1];
    if (row.adaptation) {
      assert.deepEqual(actual, original[i+1]);
      assert.deepEqual(updated[i], row);
    } else {
      assert.equal(actual.toString(), 'updated ' + row.path + ' 图');
      assert.equal(createHash('sha256').update(actual).digest('hex'), updated[i].sourceSha256);
      assert.equal(updated[i].sourceSha256, updated[i].sha256);
    }
  }
  assert.equal(await syncThemes(source, dir), 0);
  assert.deepEqual(await capture(), after);
});
