import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

test('the public archive check preserves member boundaries across order, empty files, padding and binary data', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omaa-archive-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const script = fileURLToPath(new URL('../scripts/public-files.mjs', import.meta.url));
  const archive = join(dir, 'owned.tgz');
  const run = members => {
    execFileSync('tar', ['-czf', archive, '-C', dir, ...members], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    return execFileSync(process.execPath, [script, '--archive', archive], { stdio: 'pipe', encoding: 'utf8' });
  };
  const files = ['package/empty', 'package/binary', 'package/padded', 'package/name with spaces', 'package/text'];
  await mkdir(join(dir, 'package'));
  const set = (i, contents) => writeFile(join(dir, files[i]), contents);
  await set(0, '');
  await set(1, Buffer.alloc(513));
  await set(2, 'x'.repeat(511));
  await set(3, '文'.repeat(512));
  await set(4, 'safe');
  for (let i = 0; i < files.length; i++) {
    const names = [...files.slice(i), ...files.slice(0, i)];
    assert.match(run(names), /passed: 5 files/);
    // A deliberately nonfunctional marker must be attributed to the exact text member.
    await set(4, ['-----BEGIN', 'PRIVATE KEY-----'].join(' '));
    assert.throws(() => run(names), /material in: package\/text/);
    await set(4, 'safe');
  }
  assert.throws(() => run([...files, files[0]]), /duplicate archive path|special files/);
});
