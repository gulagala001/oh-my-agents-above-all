import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { seedOfflineMetadata } from './fixtures/installed-host.mjs';

test('offline installs copy only registry metadata in every numeric cache generation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'omaa-seed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'public'), home = join(root, 'home');
  const versions = ['v1', 'v10', 'v11', 'v12', 'v123', 'v', 'v13-next', 'local', 'meta-v1'];
  const expected = [];
  for (const [i, version] of versions.entries()) {
    for (const name of ['metadata', 'metadata-full', 'metadata-other', 'store', 'config']) {
      if (i % 2 && name === 'metadata') continue;
      const folder = join(source, 'pnpm', version, name);
      await mkdir(folder, { recursive: true });
      const file = join(version, name, 'index.json');
      await writeFile(join(folder, 'index.json'), JSON.stringify(file));
      if (i < 5 && ['metadata', 'metadata-full'].includes(name)) expected.push(file);
    }
  }
  await seedOfflineMetadata(source, home);
  const destination = join(home, 'cache/pnpm');
  const actual = (await readdir(destination, { recursive: true })).filter(file => file.endsWith('index.json'));
  assert.deepEqual(actual.sort(), expected.sort());
  for (const name of actual) assert.equal(JSON.parse(await readFile(join(destination, name), 'utf8')), name);
});
