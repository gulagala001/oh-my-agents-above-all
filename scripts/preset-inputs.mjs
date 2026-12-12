// Raw reference code is a build input. The runtime only reads the selected
// templates, license notices and prompt sources retained in src/presets.
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const inputs = new Map(), repositories = {
  grok: 'xai-org/grok-build', pi: 'earendil-works/pi', zcode: 'zai-org/ZCode',
};
const validPath = name => typeof name === 'string' && !/[\\:\0\r\n]/.test(name) && name.split('/').every(part => part && part !== '.' && part !== '..' && part !== '.git');

for (const name of ['grok/source.json', 'pi/source.json', 'zcode/sources/source.json', 'zcode/sources/build-inputs.json']) {
  const product = name.split('/')[0], repository = repositories[product];
  const manifest = JSON.parse(readFileSync(join(root, 'src/presets', name)));
  for (const row of manifest.files) {
    const source = row.file ?? row.snapshot;
    const path = source.startsWith('src/') ? source : 'src/presets/' + product + '/' + source;
    if (!/\.(?:tsx?|rs|mjs|css)$/.test(path) || path.includes('/marked-16.4.2/')) continue;
    const parts = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/blob\/([a-f0-9]{40})\/(.+)$/.exec(row.url);
    if (!parts || parts[1] !== repository || !validPath(path) || !validPath(row.path) || parts[3] !== row.path
      || !path.startsWith('src/presets/' + product + '/sources/') || !path.endsWith('/' + row.path)
      || !/^[a-f0-9]{64}$/.test(row.sha256) || !Number.isSafeInteger(row.bytes) || row.bytes < 0)
      throw Error('Invalid preset pin in ' + name + ' for ' + path);
    const prior = inputs.get(path);
    if (prior && prior.sha256 !== row.sha256) throw Error('Conflicting preset digests for ' + path);
    inputs.set(path, { repository, commit: parts[2], path: row.path, bytes: row.bytes, sha256: row.sha256 });
  }
}

// The original package metadata controls module resolution in esbuild.
const metadata = 'src/presets/zcode/sources/';
for (const file of readdirSync(join(root, metadata), { recursive: true })) {
  const path = metadata + file.split(sep).join('/');
  if (!/^src\/presets\/zcode\/sources\/upstream(?:-3\.15\.1)?\/.*\.json$/.test(path)) continue;
  const bytes = readFileSync(join(root, path));
  inputs.set(path, { bytes: bytes.length, sha256: sha256(bytes) });
}
const key = sha256(JSON.stringify([...inputs].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
const cache = join(root, '.cache/preset-inputs'), target = join(cache, key);
export const inputRoot = target + sep;
export const cachePrefix = '.cache/preset-inputs/' + key + '/';
export const presetInput = path => join(inputs.has(path) ? target : root, path);

function checked(path, bytes) {
  const pin = inputs.get(path);
  if (!pin || pin.bytes !== bytes.length || sha256(bytes) !== pin.sha256) throw Error('Preset checksum mismatch: ' + path);
  return bytes;
}

function verify(directory) {
  if (realpathSync(directory) !== directory) throw Error('Linked preset input root');
  const seen = new Set();
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const file = join(entry.parentPath, entry.name), path = file.slice(directory.length + 1).split(sep).join('/');
    if (!entry.isFile() || !inputs.has(path)) throw Error('Unexpected preset input: ' + path);
    checked(path, readFileSync(file));
    seen.add(path);
  }
  for (const path of inputs.keys()) if (!seen.has(path)) throw Error('Missing preset input: ' + path);
}

async function download(dir, repository, commit, rows, save) {
  const git = (args, input) => new Promise((resolve, reject) => {
    const child = execFile('git', args, {
      cwd: dir, maxBuffer: 32 * 1024 * 1024, encoding: 'buffer', timeout: 180000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }, (error, bytes) => error ? reject(error) : resolve(bytes));
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
    child.stdin.end(input);
  });
  // Two batched fetches per reviewed revision. No checkout, hooks, submodules,
  // full repository history or GitHub API token are needed.
  mkdirSync(dir);
  await git(['init', '--bare', '--quiet']);
  await git(['remote', 'add', 'origin', 'https://github.com/' + repository + '.git']);
  await git(['config', 'remote.origin.promisor', 'true']);
  await git(['config', 'remote.origin.partialclonefilter', 'blob:none']);
  const fetch = ['fetch', '--no-tags', '--quiet', '--filter=blob:none'];
  await git([...fetch, '--depth=1', 'origin', commit]);
  const tree = new Map();
  for (const line of (await git(['ls-tree', '-r', '-z', commit])).toString().split('\0')) {
    const entry = /^100(?:644|755) blob ([0-9a-f]{40})\t(.+)$/.exec(line);
    if (entry) tree.set(entry[2], entry[1]);
  }
  const files = new Map();
  for (const [path, pin] of rows) {
    const oid = tree.get(pin.path);
    if (!oid) throw Error('Missing pinned blob: ' + pin.path);
    if (!files.has(oid)) files.set(oid, []);
    files.get(oid).push(path);
  }
  const ids = [...files.keys()].join('\n') + '\n';
  await git([...fetch, '--no-write-fetch-head', '--stdin', 'origin'], ids);
  const bytes = await git(['cat-file', '--batch'], ids);
  let pos = 0;
  for (const [oid, paths] of files) {
    const end = bytes.indexOf(10, pos), header = bytes.toString('ascii', pos, end);
    const size = inputs.get(paths[0]).bytes;
    if (header !== oid + ' blob ' + size || bytes[end + size + 1] !== 10) throw Error('Invalid Git batch response for ' + oid);
    for (const path of paths) save(path, bytes.subarray(end + 1, end + size + 1));
    pos = end + size + 2;
  }
  if (pos !== bytes.length) throw Error('Unexpected trailing preset input');
}

export async function preparePresetInputs({ offline = process.env.npm_config_offline === 'true' } = {}) {
  // Keep the raw sources used by runtime prompts identical to their pins.
  for (const path of inputs.keys()) if (existsSync(join(root, path))) {
    const local = join(root, path);
    if (realpathSync(local) !== local) throw Error('Linked local source: ' + path);
    checked(path, readFileSync(local));
  }
  if (lstatSync(target, { throwIfNoEntry: false })) { verify(target); return inputRoot; }
  mkdirSync(cache, { recursive: true });
  if (realpathSync(cache) !== cache) throw Error('Refusing linked input cache');
  const scratch = join(root, '../.local/preset-inputs-' + new Date().toISOString().slice(0, 10).replaceAll('-', ''));
  mkdirSync(scratch, { recursive: true });
  const work = mkdtempSync(join(scratch, 'prepare-')), stage = join(work, 'verified');
  try {
    const save = (path, bytes) => {
      const dest = join(stage, path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, checked(path, bytes), { flag: 'wx' });
    };
    const groups = new Map();
    for (const [path, pin] of inputs) {
      const local = join(root, path);
      if (existsSync(local)) {
        if (realpathSync(local) !== local) throw Error('Linked local source: ' + path);
        save(path, readFileSync(local));
      } else {
        if (!pin.commit || offline) throw Error('Missing ' + path + '. Prepare preset inputs on a connected computer first.');
        if (!groups.has(pin.commit)) groups.set(pin.commit, []);
        groups.get(pin.commit).push([path, pin]);
      }
    }
    const results = await Promise.allSettled([...groups].map(([commit, rows]) =>
      download(join(work, commit), rows[0][1].repository, commit, rows, save)));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    verify(stage);
    try { renameSync(stage, target); }
    catch (error) { if (!existsSync(target)) throw error; verify(target); }
    return inputRoot;
  } finally { rmSync(work, { recursive: true, force: true, maxRetries: 4 }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await preparePresetInputs({ offline: process.argv.includes('--offline') || process.env.npm_config_offline === 'true' });
  console.log('Verified ' + inputs.size + ' pinned preset inputs in ' + inputRoot);
}
