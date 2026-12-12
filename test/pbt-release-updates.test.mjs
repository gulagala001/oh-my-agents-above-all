import test from 'node:test';
import assert from 'node:assert/strict';
import { createUpdates } from '../src/updates.mjs';
import { alignedVersion, compareFeatures, splitReleaseVersion, supportsHostVersion } from '../src/host/compatibility.mjs';

const product = 'oh-my-agents-above-all';
const releases = 'https://github.com/gulagala001/' + product + '/releases/';
const hosts = ['0.2.2-rc.3', '0.2.2-rc.5', '0.3.0-alpha.1', '1.0.0', '7.13.0-preview.9'];
const features = ['0.0.0', '0.0.9', '0.0.10', '0.1.0', '1.0.0', '2.0.0', '9007199254740993.99.10'];
function fixture(t, host, choices) {
  const currentVersion = alignedVersion(host, 'omaa', '0.0.0');
  const metadata = new Map(), pages = [], calls = [];
  const rows = choices.map(({ feature, prefix = host, missing = false, forHost = host }) => {
    const tag = 'v' + alignedVersion(prefix, 'omaa', feature), version = alignedVersion(forHost, 'omaa', feature);
    const filename = product + '-' + version + '.tgz', base = releases + 'download/' + tag + '/';
    metadata.set(base + filename + '.metadata.json', { name: product, version, hostVersion: forHost, filename, sha256: 'a'.repeat(64) });
    return { tag_name: tag, draft: false, published_at: '2026-01-03', html_url: releases + 'tag/' + tag,
      assets: (missing ? [] : [filename, filename + '.metadata.json', filename + '.sha256'])
        .map(name => ({ name, state: 'uploaded', browser_download_url: base + name })) };
  });
  const bundle = { name: product, installed: true, version: currentVersion, enabled: true };
  const manager = { listBundles: async () => [{ ...bundle }], async installBundle(url) {
    calls.push(url);
    bundle.version = metadata.get(url + '.metadata.json').version;
    return { bundle: product, application: 'restart-required' };
  } };
  const input = { now: 0, offline: false };
  const service = createUpdates({ hostVersion: host, currentVersion, getManager: () => manager, now: () => input.now,
    async fetchImpl(url) {
      if (input.offline) throw Error('offline');
      if (url.includes('/releases?')) {
        const page = Number(new URL(url).searchParams.get('page') ?? 1);
        pages.push(page);
        return Response.json(rows.slice((page - 1) * 100, page * 100));
      }
      if (input.wait) await input.wait();
      assert(metadata.has(url));
      return Response.json(metadata.get(url));
    } });
  t.after(() => service.close());
  return { service, bundle, manager, pages, calls, input };
}

// 8c7ed347 a414aff7 c91f7bb1 97be1ef8 cadb4ce7 ae78fb4c.
// Host and feature have independent numeric precedence, including pre-releases.
test('all compatible feature triples round trip and compare exactly across host generations', () => {
  for (const host of hosts) for (const kind of ['omaa', 'omd']) {
    assert(supportsHostVersion(host));
    for (const [i, feature] of features.entries()) {
      const version = alignedVersion(host, kind, feature);
      assert.deepEqual(splitReleaseVersion(version, kind), { host, feature: feature.split('.').map(BigInt) });
      assert.throws(() => splitReleaseVersion(version, kind === 'omaa' ? 'omd' : 'omaa'));
      for (const [j, next] of features.entries())
        assert.equal(compareFeatures(version, alignedVersion(hosts[j % hosts.length], kind, next), kind), Math.sign(i - j));
    }
  }
  for (const malformed of [null, undefined, {}, 'v1.2.3', '0.1.03']) assert.throws(() => alignedVersion(malformed, 'omaa', '1.2.3'));
  for (const malformed of [['1.2.3'], null, undefined, {}, '0.1.03']) assert.throws(() => alignedVersion(hosts[0], 'omaa', malformed));
});

test('one paginated discovery serves concurrent readers and reports the numeric maximum after completion', async t => {
  for (const host of hosts) for (const size of [1, 99, 100, 101, 200, 219]) {
    const choices = Array.from({ length: size }, (_, i) => ({ feature: '0.1.' + (size - i) }));
    if (size % 2 === 1) choices.reverse();
    const { service, pages, calls } = fixture(t, host, choices);
    const answers = await Promise.all(Array.from({ length: 4 }, () => service.check()));
    assert(answers.every(view => view.latestVersion === alignedVersion(host, 'omaa', '0.1.' + size) && !view.checking));
    assert.deepEqual(pages, Array.from({ length: Math.floor(size / 100) + 1 }, (_, i) => i + 1));
    assert.equal(calls.length, 0);
  }
});

test('an incomplete native tag cannot hide behind a multi-host artifact with the same feature', async t => {
  for (const reverse of [true, false]) {
    const choices = [{ feature: '9.0.0', missing: true }, { feature: '9.0.0', prefix: hosts[1] }];
    const { service, calls } = fixture(t, hosts[0], reverse ? choices.reverse() : choices);
    assert.match((await service.check()).error, /附件/);
    assert.equal(calls.length, 0);
  }
});

test('a stale release retains its last known value at epoch zero and every caller receives a detached installation receipt', async t => {
  const { service, input, calls } = fixture(t, hosts[2], [{ feature: '1.2.3' }]);
  const result = await service.check();
  input.offline = true;
  const stale = await service.check(true);
  assert(stale.stale && stale.error);
  assert.equal(stale.latestVersion, result.latestVersion);
  input.offline = false;
  await service.start('omaa', result.latestVersion);
  assert.equal(calls.length, 1);
  const snapshot = service.snapshot();
  assert.equal(snapshot.installed[0].version, result.latestVersion);
  snapshot.installed[0].version = 'unrelated';
  service.omdUpdateSnapshot().installed.length = 0;
  assert.equal(service.snapshot().installed[0].version, result.latestVersion);
});

test('a closed updater cannot publish a late successful response', async t => {
  const { service, input } = fixture(t, hosts[0], [{ feature: '1.0.0' }]);
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  input.wait = async () => { started.resolve(); await gate.promise; };
  const pending = service.check();
  await started.promise;
  service.close(); gate.resolve();
  await pending;
  assert.equal(service.snapshot().latestVersion, null);
  assert(!(await service.status()).available);
});

// 6476f912. An inventory observed before admission cannot authorize a
// replacement, a new enabled choice, or an operation after owner shutdown.
for (const change of ['remove', 'upgrade', 'disable', 'readOnly', 'close']) test('installation revalidates ' + change + ' before dispatch', async t => {
  const { manager, bundle, service, calls } = fixture(t, hosts[0], [{ feature: '2.0.0' }]);
  let reads = 0;
  manager.listBundles = async () => {
    const result = [{ ...bundle }];
    if (++reads === 2) {
      if (change === 'remove') bundle.installed = false;
      if (change === 'upgrade') bundle.version = alignedVersion(hosts[0], 'omaa', '3.0.0');
      if (change === 'disable') bundle.enabled = false;
      if (change === 'readOnly') bundle.readOnlyReason = 'managed';
      if (change === 'close') service.close();
    }
    return result;
  };
  await service.start('omaa', alignedVersion(hosts[0], 'omaa', '2.0.0'));
  assert.equal(calls.length, 0);
  assert.equal(service.snapshot().phase, 'failed');
});

test('closing a pending installation cancels exactly its native manager and request', async t => {
  const { service, manager } = fixture(t, hosts[1], [{ feature: '2.1.0' }]);
  const entered = Promise.withResolvers(), gate = Promise.withResolvers(), cancelled = [];
  manager.installBundle = async (_url, { requestId }) => { entered.resolve(requestId); return gate.promise; };
  manager.cancelInstall = async id => { cancelled.push(id); gate.resolve({ application: 'cancelled' }); };
  const job = service.start('omaa', alignedVersion(hosts[1], 'omaa', '2.1.0'));
  const id = await entered.promise;
  service.close(); service.close();
  await job;
  assert.deepEqual(cancelled, [id]);
  assert.equal(service.snapshot().phase, 'cancelled');
});

test('a same-version source replacement is preserved before each paired install', async t => {
  for (const base of hosts.slice(0, 3)) for (const source of ['file:other', 'latest', undefined]) {
    const { service, manager, bundle, calls } = fixture(t, base, [{ feature: '0.0.1' }]);
    bundle.source = 'original';
    const latest = await service.check();
    let admitted = false;
    manager.listBundles = async () => {
      const applying = admitted && service.snapshot().phase === 'checking';
      if (service.snapshot().phase === 'checking') admitted = true;
      return [{ ...bundle, ...(applying ? { source } : {}) }];
    };
    await service.start('omaa', latest.latestVersion);
    assert.equal(calls.length, 0);
    assert.equal(service.snapshot().phase, 'failed');
  }
});

test('OMD preflight can suspend a paired install while native state changes', async t => {
  for (let bits = 0; bits < 32; bits++) {
    const { service, manager, bundle, calls } = fixture(t, hosts[0], [{ feature: '0.0.1' }]);
    let probes = 0;
    manager[Symbol.for('omd.plugin-preflight.transaction.v1')] = async (url, options, apply) => {
      probes++; assert(url.includes(bundle.name)); assert.equal(options.enabled, true);
      if (bits & 1) bundle.source = 'file:replacement';
      if (bits & 2) bundle.enabled = false;
      if (bits & 4) bundle.installed = false;
      if (bits & 8) bundle.readOnlyReason = 'managed';
      if (bits & 16) bundle.version = alignedVersion(hosts[0], 'omaa', '0.0.2');
      return apply();
    };
    await service.start('omaa', alignedVersion(hosts[0], 'omaa', '0.0.1'));
    assert.equal(probes, 1);
    assert.equal(calls.length, Number(!bits));
    assert.equal(service.snapshot().phase, bits ? 'failed' : 'restart-required');
  }
});
