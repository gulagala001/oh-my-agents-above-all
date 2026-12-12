import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const root = fileURLToPath(new URL('../', import.meta.url));

// Only unmodified snapshots follow OMD automatically. Adapted files have
// their own origins and are merged explicitly alongside their provenance.
export async function syncThemes(sourceRoot, project = root) {
  const themes = join(project, 'src/client/themes'), shared = join(themes, 'shared');
  const manifest = join(shared, 'provenance.json');
  const data = JSON.parse(await readFile(manifest, 'utf8'));
  const updates = [];
  const contract = await readFile(join(themes, 'coordinator.mjs'));
  if (!contract.equals(await readFile(join(sourceRoot, 'src/client/skins/coordinator.mjs')))) {
    throw Error('Review coordinator.mjs in both repositories before synchronizing themes.');
  }
  for (const row of data.snapshots) {
    if (!/^[\w.-]+\.(?:mjs|jsx|css)$/.test(row.path)) throw Error('Invalid theme path ' + row.path);
    const destination = join(shared, row.path);
    const current = await readFile(destination);
    if (hash(current) !== row.sha256) throw Error('Unrecorded theme edits in ' + row.path);
    if (row.adaptation || row.adaptationSource || row.sourceSha256 !== row.sha256) continue;
    const bytes = await readFile(join(sourceRoot, row.source));
    if (current.equals(bytes)) continue;
    row.sourceSha256 = row.sha256 = hash(bytes);
    if (row.bytes !== undefined) row.bytes = bytes.length;
    updates.push({ destination, bytes });
  }
  for (const { destination, bytes } of updates) await writeFile(destination, bytes);
  if (updates.length) await writeFile(manifest, JSON.stringify(data, null, 2) + '\n');
  return updates.length;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw Error('Usage: node scripts/sync-theme-support.mjs /path/to/oh-my-dsh');
  console.log('Updated theme snapshots:', await syncThemes(resolve(process.argv[2])));
}
