import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { splitReleaseVersion as parseRelease, compareFeatureParts, alignedVersion, supportsHostVersion, validationHosts } from './host/compatibility.mjs';

const transaction = Symbol.for('omd.plugin-preflight.transaction.v1');
const installationOf = row => row && ({ enabled: row.enabled, installed: row.installed, source: row.source, version: row.version });
const sameInstall = (before, after) => before?.version === after?.version && before?.enabled === after?.enabled
  && before?.installed === after?.installed && before?.source === after?.source;
const REPO = 'gulagala001/oh-my-agents-above-all';
export const RELEASES_URL = `https://github.com/${REPO}/releases`;
const OMD_REPO = 'gulagala001/oh-my-dsh';
const OMD_BRIDGE = JSON.parse(readFileSync(new URL('./host/compatibility.json', import.meta.url), 'utf8')).omdBridge;
const PACKAGE = { omaa: 'oh-my-agents-above-all', omd: 'oh-my-dsh' };
const RUNNING_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const fail = message => Object.assign(new Error(message), { statusCode: 409 });
export function splitReleaseVersion(version, product = 'omaa') {
  try { return parseRelease(version, product); }
  catch { throw fail('发行版本或 DSH 宿主格式无效'); }
}
function compare(left, right, product) {
  const a = splitReleaseVersion(left, product), b = splitReleaseVersion(right, product);
  if (a.host !== b.host && product === 'omd') throw fail('发行与当前 DSH 宿主不匹配');
  return compareFeatureParts(a.feature, b.feature);
}
function published(release, product = 'omaa', repository = REPO) {
  if (!release || release.draft !== false || !release.published_at || !Array.isArray(release.assets)) throw fail('GitHub 发行尚未发布或附件无效');
  const version = release.tag_name?.replace(/^v/, '');
  const parsed = splitReleaseVersion(version, product);
  if (release.tag_name !== `v${version}` || release.html_url !== `https://github.com/${repository}/releases/tag/${release.tag_name}`) throw fail('GitHub 发行来源或 tag 无效');
  return { version, ...parsed };
}
function asset(release, filename, repository = REPO) {
  const found = release.assets.filter(row => row?.name === filename && row.state === 'uploaded');
  const expected = `https://github.com/${repository}/releases/download/${release.tag_name}/${filename}`;
  if (found.length !== 1 || found[0].browser_download_url !== expected) throw fail(`发行缺少匹配附件：${filename}`);
  return expected;
}
async function boundedText(response, limit) {
  if (!response.ok) { await response.body?.cancel(); throw fail(`GitHub 更新检查失败（HTTP ${response.status}）`); }
  if (Number(response.headers.get('content-length')) > limit) { await response.body?.cancel(); throw fail('GitHub 更新资料过大'); }
  const chunks = []; let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > limit) { await response.body?.cancel().catch(() => {}); throw fail('GitHub 更新资料过大'); }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Only discover public release metadata here. Package download, installation,
// profile transactions and cancellation remain the native plugin manager's job.
export function createUpdates({ currentVersion = RUNNING_VERSION, hostVersion = splitReleaseVersion(currentVersion).host, getManager, getOmdVersion = () => null,
  isRunning = () => false, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  if (!supportsHostVersion(hostVersion)) throw fail('当前 DSH 尚未在兼容范围内验证');
  const shutdown = new AbortController();
  let pair = null, checkedAt = null, checkError = '', checking = null, job = null, closed = false;
  let installation;
  let currentOmdVersion = getOmdVersion(), state = { phase: 'idle', target: null, targetVersion: null, error: '', installed: [] };
  const request = url => fetchImpl(url, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'OhMyAgentsAboveAll-Updates' },
    signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(10000)]), redirect: 'follow',
  });
  const read = async (url, limit = 1024 * 1024) => JSON.parse(await boundedText(await request(url), limit));
  const readText = async (url, limit = 65536) => boundedText(await request(url), limit);
  async function readTogether(requests) {
    const settled = await Promise.allSettled(requests);
    const failed = settled.find(row => row.status === 'rejected');
    if (failed) throw failed.reason;
    return settled.map(row => row.value);
  }
  async function latest(repository, product) {
    const seenPages = new Set();
    let best;
    // GitHub orders by publication, not product version. Complete pagination
    // for both products; new feature series and growing history need no code edit.
    for (let page = 1; ; page++) {
      shutdown.signal.throwIfAborted();
      const rows = await read(`https://api.github.com/repos/${repository}/releases?per_page=100${page === 1 ? '' : '&page=' + page}`, 8 * 1024 * 1024);
      if (!Array.isArray(rows) || rows.length > 100) throw fail('GitHub 发行列表无效');
      const key = JSON.stringify(rows.map(row => row?.tag_name));
      if (seenPages.has(key)) throw fail('GitHub 发行分页重复，尚未确认最新兼容版本');
      seenPages.add(key);
      for (const release of rows) {
        let candidate;
        try { candidate = published(release, product, repository); } catch { continue; }
        const order = best ? compareFeatureParts(candidate.feature, best.feature) : 1;
        if (order < 0 || order === 0 && best.host === hostVersion) continue;
        // An OMAA tag can contain packages for multiple hosts. At equal
        // feature versions the current host's own tag is authoritative, even
        // if incomplete. Never silently downgrade past a broken latest tag.
        if (candidate.host !== hostVersion) {
          if (product !== 'omaa') continue;
          const filename = PACKAGE.omaa + '-' + alignedVersion(hostVersion, 'omaa', candidate.feature.join('.')) + '.tgz';
          if (!release.assets.some(item => item?.name === filename && item.state === 'uploaded')) continue;
        }
        best = { ...candidate, release };
      }
      if (rows.length < 100) return best;
    }
  }
  async function readPackage(release, product, version) {
    if (splitReleaseVersion(version, product).host !== hostVersion) throw fail('发行附件与当前宿主不匹配');
    const filename = `${PACKAGE[product]}-${version}.tgz`;
    const url = asset(release, filename);
    const metadata = await read(asset(release, `${filename}.metadata.json`), 65536);
    asset(release, `${filename}.sha256`);
    if (metadata.name !== PACKAGE[product] || metadata.version !== version || metadata.hostVersion !== hostVersion || metadata.filename !== filename || !/^[a-f0-9]{64}$/.test(metadata.sha256)) throw fail('发行附件元数据与目标包不一致');
    const baselines = validationHosts.find(row => row.version === hostVersion)?.omdBaselines ?? [];
    if (product === 'omd' && (!baselines.some(row => metadata.baseVersion === row.version && metadata.sourceCommit === row.commit) || metadata.nativeHostFactories !== 'preserved' || !/^[a-f0-9]{64}$/.test(metadata.overlaySha256))) throw fail('兼容 OMD 来源尚未受支持，请先审阅新的官方基线');
    return { version, url, sha256: metadata.sha256, filename };
  }
  async function currentOfficialOmd() {
    const selected = await latest(OMD_REPO, 'omd');
    if (!selected) throw fail('尚未找到已发布且匹配当前宿主的官方 OMD 发行');
    const { version, release } = selected, tag = release.tag_name;
    const filename = `${PACKAGE.omd}-${version}.tgz`, url = asset(release, filename, OMD_REPO);
    const metadataUrl = asset(release, 'metadata.json', OMD_REPO);
    const sumsUrl = asset(release, 'SHA256SUMS', OMD_REPO);
    const [metadata, sums, tagRef] = await readTogether([read(metadataUrl, 65536), readText(sumsUrl),
      read(`https://api.github.com/repos/${OMD_REPO}/git/ref/tags/${tag}`)]);

    if (metadata.schema !== 1 || metadata.name !== PACKAGE.omd || metadata.version !== version || metadata.hostVersion !== hostVersion
      || metadata.file !== filename || !/^[a-f0-9]{64}$/.test(metadata.sha256) || !/^[a-f0-9]{40}$/.test(metadata.sourceCommit)) throw fail('官方 OMD 元数据与目标包不一致');
    const matches = sums.split(/\r?\n/).filter(line => line === `${metadata.sha256}  ${filename}`);
    if (matches.length !== 1) throw fail('官方 OMD checksum 与元数据不一致');
    let object = tagRef.object;
    const seen = new Set();
    while (object?.type === 'tag') {
      if (!/^[a-f0-9]{40}$/.test(object.sha) || seen.has(object.sha) || seen.size >= 8) throw fail('官方 OMD tag 链无效');
      seen.add(object.sha);
      object = (await read(`https://api.github.com/repos/${OMD_REPO}/git/tags/${object.sha}`)).object;
    }
    if (object?.type !== 'commit' || object.sha !== metadata.sourceCommit) throw fail('官方 OMD tag 与来源提交不一致');
    return { version, url, sha256: metadata.sha256, filename, checksumsUrl: sumsUrl, releaseNotesUrl: release.html_url };
  }
  async function inventory() {
    const manager = getManager?.();
    if (!manager) throw fail('原生插件管理尚未加载，请稍后重试');
    const bundles = await manager.listBundles();
    const omaa = bundles.find(row => row.name === PACKAGE.omaa), omd = bundles.find(row => row.name === PACKAGE.omd && row.installed);
    if (!currentOmdVersion && omd?.version) currentOmdVersion = getOmdVersion() ?? omd.version;
    if (currentOmdVersion && splitReleaseVersion(currentOmdVersion, 'omd').host !== hostVersion) throw fail('当前 OMD 与 DSH 宿主不匹配，请通过原安装方式修复');
    return { manager, omaa: omaa && { ...omaa }, omd: omd && { ...omd } };
  }
  const newer = (left, right, product) => { try { return compare(left, right, product) > 0; } catch { return false; } };
  const operation = () => ({ ...state, installed: state.installed.map(item => ({ ...item })) });
  const snapshot = () => ({ ...operation(), currentVersion, hostVersion,
    currentOmdVersion, latestVersion: pair?.omaa.version ?? null, latestOmdVersion: pair?.omd?.version ?? null,
    releaseTag: pair?.tag ?? null, releaseNotesUrl: pair?.url ?? RELEASES_URL, checkedAt,
    error: state.error || checkError, checking: Boolean(checking), stale: Boolean(checkError && checkedAt !== null),
    updateAvailable: Boolean(pair && newer(pair.omaa.version, currentVersion, 'omaa')),
    omdUpdateAvailable: Boolean(pair?.omd && currentOmdVersion && newer(pair.omd.version, currentOmdVersion, 'omd')),
  });
  async function check(force = false) {
    if (closed) throw fail('更新服务已停止，请重启 DSH');
    if (checking) { await checking; return snapshot(); }
    const age = now() - checkedAt;
    if (!force && checkedAt !== null && age >= 0 && age < 5 * 60 * 1000) return snapshot();
    checking = (async () => {
      try {
        const { omaa: original, omd } = await inventory();
        const selected = await latest(REPO, 'omaa');
        if (!selected) throw fail('尚未找到已发布且受支持的 OMAA 发行');
        const { release, feature } = selected;
        const version = alignedVersion(hostVersion, 'omaa', feature.join('.'));
        const omdNames = release.assets.map(row => row?.name).filter(name => {
          if (typeof name !== 'string' || !name.startsWith(`${PACKAGE.omd}-`) || !name.endsWith('.tgz')) return false;
          try { return splitReleaseVersion(name.slice(PACKAGE.omd.length + 1, -4), 'omd').host === hostVersion; } catch { return false; }
        });
        const official = omd && OMD_BRIDGE?.officialHosts?.includes(hostVersion);
        if (!official && omdNames.length > 1) throw fail('发行有多份兼容 OMD，无法确认配对版本');
        if (omd && !official && omdNames.length !== 1) throw fail('最新发行缺少当前宿主的配对兼容 OMD');
        const [omaa, compat] = await readTogether([
          readPackage(release, 'omaa', version),
          official ? currentOfficialOmd() : omdNames.length ? readPackage(release, 'omd', omdNames[0].slice(PACKAGE.omd.length + 1, -4)) : null,
        ]);
        shutdown.signal.throwIfAborted();
        pair = { omaa, omd: compat, tag: release.tag_name, url: release.html_url, previous: { omaa: installationOf(original), omd: installationOf(omd) } };
        checkedAt = now(); checkError = '';
      } catch (error) { if (!closed) checkError = error.message; }
    })().finally(() => { checking = null; });
    await checking;
    return snapshot();
  }
  async function status() {
    const before = state;
    try {
      const { omaa, omd } = await inventory();
      if (state === before && !job && state.installed.length && omaa?.version === currentVersion &&
          (!omd || omd.version === currentOmdVersion)) state = { ...state, phase:'idle', installed:[], error:'' };
      let reason = '';
      if (!omaa?.installed || omaa.readOnlyReason) reason = '此 OMAA 安装由宿主管理，请通过原安装方式更新';
      else if (omaa.version !== currentVersion || (omd && omd.version !== currentOmdVersion)) reason = '安装版本已改变，请先重启当前 DSH';
      else if (omd?.readOnlyReason) reason = '当前 OMD 由宿主管理，请通过原安装方式更新';
      else if (pair && compare(currentVersion, pair.omaa.version, 'omaa') > 0) reason = '当前 OMAA 高于已发布的配对版本，请确认对应兼容发行';
      else if (omd && pair?.omd && compare(omd.version, pair.omd.version, 'omd') > 0) reason = '当前 OMD 高于已发布的配对版本，请确认对应兼容发行';
      else if (isRunning()) reason = '有任务正在运行，请先结束任务再更新';
      else if (job) reason = '更新正在进行，请稍候';
      else if (closed) reason = '更新服务已停止，请重启 DSH';
      return { ...snapshot(), available: !reason && !checkError && checkedAt !== null, blockedReason: reason,
        omdInstalled: Boolean(omd), restartRequired: Boolean(state.installed.length || (omaa?.version && omaa.version !== currentVersion) || (omd?.version && currentOmdVersion && omd.version !== currentOmdVersion)),
      };
    } catch (error) { return { ...snapshot(), available: false, blockedReason: error.message }; }
  }
  async function installOne(product, candidate, previous, manager) {
    if (closed || isRunning()) throw fail('更新已停止或有任务正在运行');
    // Keep the final inventory check inside OMD's admission callback. A
    // pending decision can outlive a user's change of the installed source.
    const apply = async () => {
      const latest = (await manager.listBundles()).find(row => row.name === PACKAGE[product]);
      if (!latest?.installed || latest.readOnlyReason || !sameInstall(previous, latest))
        throw fail('安装来源、版本或启用状态已改变，请重新检查更新');
      if (closed || isRunning()) throw fail('更新已停止或有任务正在运行');
      if (checkError || pair?.[product]?.url !== candidate.url || pair[product].sha256 !== candidate.sha256)
        throw fail('发行状态已改变，请重新检查更新');
      return manager.installBundle(candidate.url, options);
    };
    const requestId = randomUUID(), options = { enabled: previous.enabled, requestId };
    state = { ...state, phase: 'installing', requestId, installing: product };
    installation = { manager, requestId };
    let result;
    try {
      result = await (typeof manager[transaction] === 'function'
        ? manager[transaction](candidate.url, options, apply) : apply());
    }
    finally { installation = undefined; }
    if (result.application === 'cancelled') throw Object.assign(fail(result.error?.diagnostic || '更新已取消'), { cancelled: true });
    if (!['applied', 'restart-required'].includes(result.application) || result.bundle !== PACKAGE[product]) throw fail(result.pendingBuilds?.length ? '安装脚本需要授权，请在原生插件页面处理' : result.packageResult?.output?.slice(-1000) || result.error?.message || '原生插件安装未成功');
    const installed = (await manager.listBundles()).find(row => row.name === PACKAGE[product]);
    if (!installed?.installed || installed.version !== candidate.version) throw fail('原生安装结果与目标版本不一致，请到插件页面检查');
    state = { ...state, installed: [...state.installed, { product, version: installed.version }], requestId: null };
  }
  function start(target, version) {
    if (!['omaa', 'omd'].includes(target)) throw fail('更新目标无效');
    splitReleaseVersion(version, target);
    if (closed || job) throw fail('更新已停止或正在进行');
    if (state.installed.length) return Promise.resolve(snapshot());
    state = { phase: 'checking', target, targetVersion: version, error: '', installed: [] };
    job = (async () => {
      await check(true);
      if (checkError || !pair) throw fail(checkError || '无法确认已发布的配对发行');
      const selected = pair;
      const wanted = selected[target];
      const current = target === 'omaa' ? currentVersion : currentOmdVersion;
      if (!wanted || !current || wanted.version !== version || compare(wanted.version, current, target) <= 0) throw fail('目标发行已改变，请重新检查更新');
      const { manager, omaa, omd } = await inventory();
      if (target === 'omd' && !omd) throw fail('目标 OMD 已不在当前安装中，请重新检查更新');
      if (!sameInstall(selected.previous.omaa, omaa) || !sameInstall(selected.previous.omd, omd))
        throw fail('安装来源、版本或启用状态已改变，请重新检查更新');
      if (!omaa?.installed || omaa.readOnlyReason || omaa.version !== currentVersion || (omd && (omd.readOnlyReason || omd.version !== currentOmdVersion))) throw fail('安装状态已改变，请先重启或检查原生插件页面');
      if (compare(currentVersion, selected.omaa.version, 'omaa') > 0) throw fail('当前 OMAA 高于配对附件，请先确认对应兼容发行；不会降级或混装');
      if (omd && selected.omd && compare(selected.omd.version, omd.version, 'omd') < 0) throw fail('当前 OMD 高于配对附件，请先确认对应兼容发行；不会降级或混装');
      if (isRunning()) throw fail('有任务正在运行，请先结束任务再更新');
      // The explicit action updates one published pair. Each package uses the
      // native transaction; a partial success remains visible and needs restart.
      if (omd && selected.omd && compare(selected.omd.version, omd.version, 'omd') > 0) await installOne('omd', selected.omd, omd, manager);
      if (compare(selected.omaa.version, currentVersion, 'omaa') > 0) await installOne('omaa', selected.omaa, omaa, manager);
      state = { ...state, phase: 'restart-required', requestId: null };
    })().catch(error => { state = { ...state, phase: error.cancelled ? 'cancelled' : 'failed', error: error.message, requestId: null }; }).finally(() => { job = null; });
    return job;
  }
  function omdVersionSnapshot() {
    const view = snapshot(), update = view.omdUpdateAvailable;
    return { currentVersion: currentOmdVersion, hostVersion, latestVersion: pair?.omd?.version ?? null,
      status: checkError || !pair?.omd || !currentOmdVersion ? 'unknown' : update ? 'update' : compare(currentOmdVersion, pair.omd.version, 'omd') > 0 ? 'ahead' : 'current',
      severity: update ? 'normal' : 'none', checkedAt, stale: view.stale, error: checkError || null,
      releaseNotesUrl: pair?.omd?.releaseNotesUrl ?? pair?.url ?? RELEASES_URL, currentRelease: null,
      releases: update ? [{ version: pair.omd.version, title: 'OMAA 配对兼容更新', notes: [
        `与 OMAA ${pair.omaa.version} 配对；保留当前 DSH ${hostVersion}。`,
        '更新同时安装此配对中需要更新的 OMD／OMAA，完成后重启当前 DSH。',
      ] }] : [],
    };
  }
  const omdUpdateSnapshot = () => ({ ...operation(), targetVersion: state.installed.find(row => row.product === 'omd')?.version ?? pair?.omd?.version ?? currentOmdVersion });
  return { check, status, snapshot, start,
    progress({ requestId, phase }) { if (job && requestId === state.requestId && ['decision', 'installing', 'applying'].includes(phase)) state = { ...state, phase }; },
    omdVersionSnapshot, async omdVersionCheck(force) { await check(force); return omdVersionSnapshot(); }, omdUpdateSnapshot,
    async omdUpdateStatus() { const view = await status(); return { ...omdUpdateSnapshot(), available: Boolean(view.available && view.omdInstalled && view.omdUpdateAvailable), blockedReason: view.blockedReason || view.error, installed: view.installed }; },
    close() {
      if (closed) return;
      closed = true; shutdown.abort();
      const active = installation;
      if (active) void Promise.resolve().then(() => active.manager.cancelInstall?.(active.requestId)).catch(() => {});
    },
  };
}
