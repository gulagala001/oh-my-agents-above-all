import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, stat, lstat, symlink, cp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { npmCommand } from '../../scripts/npm-runner.mjs';
import { unpackReport } from '../../scripts/public-files.mjs';

const runFile = promisify(execFile);
const repo = fileURLToPath(new URL('../../', import.meta.url));
const defaultCli = join(repo, 'node_modules/@deepseek-ai/dsh/lib/bin.js');
export function fixtureEnvironment(home, safe = false) {
  const env = safe ? Object.fromEntries(['PATH', 'SystemRoot', 'LANG', 'LC_ALL', 'PNPM_HOME', 'COREPACK_HOME'].filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]])) : { ...process.env };
  // Path ownership is mandatory for ordinary fixtures as well. SAFE controls
  // inherited credentials and remote model permission, never the user's HOME.
  Object.assign(env, { DSH_HOME: home, HOME: join(home, 'user-home'), USERPROFILE: join(home, 'user-home'),
    TEMP: join(home, 'tmp'), TMP: join(home, 'tmp'), TMPDIR: join(home, 'tmp'),
    XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'),
    XDG_DATA_HOME: join(home, 'data'), XDG_STATE_HOME: join(home, 'state'),
    APPDATA: join(home, 'config'), LOCALAPPDATA: join(home, 'cache'),
    PI_CODING_AGENT_DIR: join(home, 'pi-agent'), PNPM_HOME: join(home, 'bin'), COREPACK_HOME: join(home, 'cache/corepack'),
    npm_config_userconfig: join(home, 'fixture-empty.npmrc'), NPM_CONFIG_USERCONFIG: join(home, 'fixture-empty.npmrc'),
    npm_config_cache: join(home, 'cache/npm'), NPM_CONFIG_CACHE: join(home, 'cache/npm'),
    npm_config_prefix: join(home, 'npm-global'), NPM_CONFIG_PREFIX: join(home, 'npm-global') });
  if (safe) {
    Object.assign(env, { DSH_TELEMETRY_DISABLED: '1', npm_config_ignore_scripts: 'true' });
  }
  // An ambient Node hook/module path can run user code before the owned CLI.
  delete env.NODE_OPTIONS; delete env.NODE_PATH;
  delete env.NODE_TEST_CONTEXT; delete env.NODE_TEST_WORKER_ID;
  return env;
}
async function regularPath(path, label) {
  const absolute = resolve(path);
  if (!(await stat(absolute)).isFile()) throw new Error(label + ' must be a regular file: ' + absolute);
  return realpath(absolute);
}
// In the isolated profile the native computer service and its browser
// enhancement are off. Only classic bundles register their own pair.
export function nativeComputerUse(artifact) {
  return artifact.files.some(file => file.path === 'src/client/computer-use.mjs');
}

export async function packageEvidence(path) {
  const absolute = await regularPath(path, 'Package tarball');
  const { stdout } = await runFile('tar', ['-xOf', absolute, 'package/package.json'], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  const manifest = JSON.parse(stdout);
  const listing = (await runFile('tar', ['-tf', absolute], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })).stdout.trim().split('\n');
  return { path: absolute, filename: basename(absolute), name: manifest.name, version: manifest.version, manifest, files: listing.map(path => ({ path: path.replace(/^package\//, '') })), sha256: createHash('sha256').update(await readFile(absolute)).digest('hex') };
}
const sanitize = text => String(text).replace(/token=[\w-]+/g, 'token=[redacted]');
export async function until(check, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await check(); if (value) return value; await delay(50); }
  throw new Error('Installed DSH fixture timed out');
}
export const textOf = message => typeof message?.content === 'string' ? message.content : (message?.content ?? []).map(part => part.text ?? '').join('\n');
export const textReply = content => ({ delta: { role: 'assistant', content }, finish_reason: 'stop' });
export const toolReply = (name, args) => ({ delta: { role: 'assistant', tool_calls: [{ index: 0, id: crypto.randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' });

export async function stopFixtureChild(child, timeoutMs = 5000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return { alreadyStopped: true, forced: false };
  const exited = once(child, 'exit'); child.kill('SIGTERM'); let timer;
  try {
    const stopped = await Promise.race([exited.then(() => true), new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); })]);
    if (!stopped) {
      child.kill('SIGKILL'); await exited;
      throw new Error('Fixture host required forced SIGKILL after ' + timeoutMs + 'ms; cleanup is not a pass');
    }
    return { alreadyStopped: false, signal: 'SIGTERM', forced: false };
  } finally { clearTimeout(timer); }
}

// Cache versions and pnpm releases do not share a numbering scheme.
// Copy only registry metadata. The fixture has its own settings and store.
export async function seedOfflineMetadata(cacheDir, home) {
  const root = join(await realpath(cacheDir), 'pnpm');
  const versions = await readdir(root, { withFileTypes: true });
  for (const version of versions) {
    if (!version.isDirectory() || !/^v\d+$/.test(version.name)) continue;
    for (const name of ['metadata', 'metadata-full']) {
      const source = join(root, version.name, name);
      if ((await lstat(source).catch(error => { if (error.code !== 'ENOENT') throw error; }))?.isDirectory())
        await cp(source, join(home, 'cache/pnpm', version.name, name), { recursive: true, force: false, errorOnExist: true });
    }
  }
}

export async function installedHost(t, { enabledPresets = ['codex', 'grok', 'cursor', 'pi', 'zcode'], liveSettings, piResources = true, cliPath = process.env.OMAA_TEST_HOST_CLI ?? defaultCli, packagePath = process.env.OMAA_TEST_HOST_PACKAGE, omdPackagePath, expectedHostVersion = process.env.OMAA_TEST_HOST_VERSION, safeEnvironment = process.env.OMAA_TEST_SAFE === '1', isolatedHome = true, storeDir = process.env.OMAA_TEST_PUBLIC_STORE, installTimeoutMs = 600000, sourceLinked = process.env.OMAA_TEST_SOURCE_LINKED === '1', sessionSandboxMode = process.env.OMAA_TEST_SESSION_SANDBOX_MODE, offlineInstall = false, offlineCacheDir = process.env.OMAA_TEST_OFFLINE_CACHE } = {}) {
  if (safeEnvironment && liveSettings) throw new Error('Safe host matrix only permits the localhost fixture provider');
  if (sourceLinked && (!safeEnvironment || omdPackagePath || liveSettings)) throw new Error('Cache-linked acceptance requires safe isolation without OMD or live providers');
  if (sessionSandboxMode !== undefined && (sessionSandboxMode !== 'danger-full-access' || !safeEnvironment
    || !sourceLinked && !(offlineInstall && packagePath) || liveSettings))
    throw new Error('Session policy selection requires an explicitly authorized safe source route or owned offline package');
  if (offlineInstall && (!safeEnvironment || sourceLinked || !packagePath || omdPackagePath || liveSettings))
    throw new Error('Offline installation requires one explicit owned package and a safe native fixture');
  if (offlineCacheDir && !offlineInstall) throw new Error('Registry metadata seeding requires explicit offline installation');
  const cli = await regularPath(cliPath, 'DSH CLI');
  const artifact = packagePath ? await packageEvidence(packagePath) : undefined;
  const omdArtifact = omdPackagePath ? await packageEvidence(omdPackagePath) : undefined;
  if (artifact && artifact.name !== 'oh-my-agents-above-all') throw new Error('Expected an OMAA tarball');
  if (omdArtifact && omdArtifact.name !== 'oh-my-dsh') throw new Error('Expected an OMD tarball');
  const root = await realpath(await mkdtemp(join(process.env.OMAA_TEST_ROOT_DIR ?? tmpdir(), 'omaa-installed-')));
  const home = join(root, 'dsh-home'), workspace = join(root, 'workspace');
  await mkdir(home); await mkdir(workspace);
  for (const directory of ['user-home', 'tmp', 'config', 'cache', 'cache/npm', 'cache/corepack', 'data', 'state', 'bin', 'npm-global', 'pi-agent', 'chrome-profile']) await mkdir(join(home, directory), { recursive: true });
  await writeFile(join(home, 'user-home', '.npmrc'), '');
  await writeFile(join(home, 'fixture-empty.npmrc'), '');
  if (offlineCacheDir) await seedOfflineMetadata(offlineCacheDir, home);
  const env = fixtureEnvironment(home, safeEnvironment);
  // CLI installs and the host's in-process bundle manager must use one store.
  if (storeDir) env.PNPM_CONFIG_STORE_DIR = resolve(storeDir);
  env.GIT_CEILING_DIRECTORIES = root; // The synthetic workspace may itself be inside a checkout.
  if (offlineInstall) Object.assign(env, { npm_config_offline: 'true', COREPACK_ENABLE_NETWORK: '0' });
  // Legacy false options no longer opt into the personal HOME/Pi directory.
  // They remain recorded so old callers are reviewable without losing APIs.
  const userHome = env.HOME, piAgentDir = env.PI_CODING_AGENT_DIR;
  // The host is a separate application, not a node:test worker. These markers
  // make a workspace's nested `node --test` skip discovery and report 0 tests.
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  await mkdir(join(workspace, '.git'));
  if (safeEnvironment) {
    // User-scope resource filters apply to both this temporary agentDir and
    // the owned ~/.agents/skills. Project .pi/.agents resources remain available.
    // This is environment isolation, not OS filesystem isolation.
    await writeFile(join(piAgentDir, 'settings.json'), JSON.stringify({ skills: ['!**'] }));
  }
  const protectedValues = [liveSettings?.apiKey, liveSettings?.baseUrl];
  if (liveSettings?.baseUrl) try { protectedValues.push(new URL(liveSettings.baseUrl).origin); } catch {}
  const redact = value => protectedValues.filter(value => typeof value === 'string' && value.length).sort((a, b) => b.length - a.length).reduce((text, secret) => text.replaceAll(secret, '[redacted]'), sanitize(value));
  const liveProviderId = liveSettings?.providerId ?? 'configured-dsh';
  const liveModel = liveSettings?.modelDefinition ?? { id: liveSettings?.model, name: liveSettings?.model, contextWindow: liveSettings?.contextWindow || 128000, maxTokens: liveSettings?.maxTokens || 8192, input: ['text'] };
  let child, origin, cookie, loginUrl, log = '', responder, gate;
  const requests = [], errors = [], sessionPolicies = [];
  const provider = createServer(async (req, res) => {
    try {
      let body = ''; for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body); requests.push(payload);
      const choice = await responder?.(payload) ?? textReply('Local fixture completed.');
      if (gate && payload.tools?.length) { const held = gate; gate = undefined; await held.promise; }
      if (res.destroyed) return;
      if (Number.isInteger(choice.httpStatus) && choice.httpStatus >= 400 && choice.httpStatus <= 599) { res.writeHead(choice.httpStatus, { 'content-type': 'application/json' }); res.end(JSON.stringify(choice.body)); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model: 'fixture', choices: [{ index: 0, ...choice }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }) + '\n\ndata: [DONE]\n\n');
    } catch (error) { errors.push(error.message); if (!res.destroyed) { res.writeHead(500); res.end(error.message); } }
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  let releaseHeld, retired = false;
  const cleanup = { stopReceipts: [], rootRemoved: false };
  const stop = async timeoutMs => {
    releaseHeld?.(); releaseHeld = undefined;
    try { const receipt = await stopFixtureChild(child, timeoutMs); cleanup.stopReceipts.push(receipt); }
    catch (error) { cleanup.stopReceipts.push({ forced: true, error: error.message }); throw error; }
  };
  t.after(async () => {
    retired = true;
    try { await stop(); } finally {
      provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve));
      if (t.passed === false) t.diagnostic(redact(log.slice(-12000)));
      if (process.platform === 'darwin') {
        const bridge = join('/private/tmp', 'omd-cu-' + createHash('sha256').update(join(home, 'oh-my-dsh/computer-use')).digest('hex').slice(0, 24));
        try { const info = await lstat(bridge); if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid()) throw new Error('Unexpected fixture bridge directory ownership'); await rm(bridge, { recursive: true }); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      await rm(root, { recursive: true, force: true });
      cleanup.rootRemoved = true;
      if (cleanup.stopReceipts.some(receipt => receipt.forced)) throw new Error('Fixture cleanup included a forced host shutdown; cleanup is not a pass');
    }
  });
  await writeFile(join(home, 'settings.yaml'), JSON.stringify({
    'oh-my-dsh': { computerUseChromeUserDataDir: join(home, 'chrome-profile'), ...(safeEnvironment ? { componentAutoSetup: false, computerUseNativeBinary: join(root, 'missing-native-driver'), computerUseNativeSocket: join(root, 'missing-native.sock'), computerUseBrowserExecutable: join(root, 'missing-browser-driver') } : {}) },
    'llm-pi-ai': { providers: { fixture: { api: 'openai-completions', baseURL: `http://127.0.0.1:${provider.address().port}/v1`, apiKeyEnv: 'OMAA_INSTALL_FIXTURE', models: [{ id: 'fixture', name: 'Local installation fixture', contextWindow: 1000000, maxTokens: 8192, input: ['text', 'image'] }] } } },
    ...liveSettings ? { 'llm-pi-ai': {providers: { [liveProviderId]: {api: liveSettings.api, baseURL:liveSettings.baseUrl, ...(liveSettings.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: liveSettings.streamIdleTimeoutMs } : {}), apiKeyEnv:'OMAA_LIVE_CONFIGURED_KEY', compat:liveSettings.compat||{}, models:[liveModel]} }}, 'agent-default-model':{provider:liveProviderId,model:liveModel.id} } : { 'agent-default-model':{provider:'fixture',model:'fixture'} },
  }));
  await writeFile(join(home, '.credentials.yaml'), JSON.stringify({ version: 1, refs: liveSettings ? { OMAA_LIVE_CONFIGURED_KEY: liveSettings.apiKey } : { OMAA_INSTALL_FIXTURE:'local-dummy-key' } }), { mode: 0o600 });
  const command = async args => {
    // The fixture installs the already-built archive. Match the offline path
    // and avoid interactive approval of transitive build scripts on pnpm 11.
    if (args[0] === 'plugin' && args.includes('add')) {
      args = [...args, ...(offlineInstall ? ['--offline'] : []), '--ignore-scripts'];
    }
    if (storeDir && args[0] === 'plugin' && (args.includes('add') || args.includes('remove'))) args = [...args, '--store-dir', resolve(storeDir)];
    try { return await runFile(process.execPath, [cli, ...args], { cwd: workspace, env, encoding: 'utf8', timeout: installTimeoutMs, maxBuffer: 16 * 1024 * 1024 }); }
    catch (error) { throw new Error(redact([error.stdout, error.stderr].filter(Boolean).join('\n') || error.message)); }
  };
  const versionOutput = (await command(['--version'])).stdout.trim();
  if (expectedHostVersion && versionOutput !== expectedHostVersion) throw new Error('CLI version mismatch: expected ' + expectedHostVersion + ', received ' + versionOutput);
  const hostManifest = JSON.parse(await readFile(join(dirname(dirname(cli)), 'package.json'), 'utf8'));
  if (hostManifest.name !== '@deepseek-ai/dsh' || hostManifest.version !== versionOutput) throw new Error('CLI package and --version disagree');
  await command(['--profile', 'omaa-fixture', '--from-default-profile', 'web', '--dump-config']);
  const installArtifact = async value => {
    const hash = async () => createHash('sha256').update(await readFile(value.path)).digest('hex');
    if (await hash() !== value.sha256) throw new Error('Tarball changed after evidence capture');
    await command(['plugin', '--profile', 'omaa-fixture', 'add', 'file:' + value.path]);
    if (await hash() !== value.sha256) throw new Error('Tarball changed during native installation');
    return value;
  };
  const configureSessionPolicy = async () => {
    if (!sessionSandboxMode) return;
    const patch = join(home, 'profiles', 'omaa-fixture', 'cordis.patch.yml');
    const prior = await readFile(patch, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
    const priorRows = prior.split('\n').filter(line => !line.trimStart().startsWith('#')).join('\n').trim();
    if (priorRows && priorRows !== '[]') throw Error('Refusing to overwrite an existing fixture profile patch');
    const nativeRequire = createRequire(cli);
    const policyModule = pathToFileURL(nativeRequire.resolve('@deepseek-ai/dsh-sandbox-policy')).href;
    await writeFile(patch, JSON.stringify([{ insert: [{ id: 'omaa-fixture-session-policy',
      name: new URL('./session-sandbox-policy.mjs', import.meta.url).href,
      config: { workspace, policyModule } }] }], null, 2) + '\n');
  };
  let installationReady = false;
  const install = async () => {
    installationReady = true;
    if (sourceLinked) {
      const profile = join(home, 'profiles', 'omaa-fixture');
      const manifestPath = join(profile, 'package.json');
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      await mkdir(join(profile, 'node_modules'), { recursive: true });
      let pluginRoot = repo;
      if (artifact) {
        if (artifact.files.some(row => row.path.startsWith('/') || row.path.split('/').includes('..'))) throw Error('Package member is outside the owned extraction directory');
        const unpack = join(root, 'frozen-plugin'); await mkdir(unpack);
        await runFile('tar', ['-xzf', artifact.path, '-C', unpack]);
        pluginRoot = join(unpack, 'package');
        await symlink(join(repo, 'node_modules'), join(pluginRoot, 'node_modules'), 'dir');
      }
      await symlink(pluginRoot, join(profile, 'node_modules', 'oh-my-agents-above-all'), 'dir');
      manifest.dependencies['oh-my-agents-above-all'] = 'file:' + pluginRoot;
      manifest.dsh.profile.bundles.push('oh-my-agents-above-all');
      await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
      await configureSessionPolicy();
      return { ...artifact, mode: artifact ? 'frozen-package-cache-linked' : 'source-linked', path: pluginRoot, installedPackage: false };
    }
    if (artifact) { const installed = await installArtifact(artifact); await configureSessionPolicy(); return installed; }
    const npm = npmCommand(['pack', '--json', '--ignore-scripts', '--pack-destination', root], { env });
    const result = await runFile(npm.program, npm.args, { cwd: repo, env, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
    const packed = unpackReport(result.stdout);
    await command(['plugin', '--profile', 'omaa-fixture', 'add', 'file:' + join(root, packed.filename)]);
    return packed;
  };
  const call = async (method, args) => {
    const response = await fetch(origin + '/api/' + method, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args } }) });
    const value = await response.json().catch(error => { throw Error('HTTP '+response.status+' '+response.url+'\n'+redact(log.slice(-6000)), { cause: error }); });
    if (!value.result?.ok) throw new Error(redact(JSON.stringify(value)) + '\n' + redact(log.slice(-4000)));
    return value.result.value;
  };
  const rpc = async (method, request) => {
    const value = await call(method, { request });
    // Faulty optional bundles can race the composition's default selection.
    // Every fixture chooses its declared route through the native selector
    // before admitting a request, including ordinary local and explicit live tests.
    if (method === 'session/create') {
      const providerId = liveSettings ? liveProviderId : 'fixture', modelId = liveSettings ? liveModel.id : 'fixture';
      const model = await call('session/selectModel', { request: { sessionId: value.sessionId, provider: providerId, model: modelId } });
      if (model.selected?.provider !== providerId || model.selected?.model !== modelId) throw new Error('Fixture did not select its declared model');
      if (sessionSandboxMode) await policy(value.sessionId, true);
    }
    return value;
  };
  const api = async (sessionId, patch) => {
    const response = await fetch(origin + '/omaa/api/session?session=' + encodeURIComponent(sessionId), { headers: { cookie, 'content-type': 'application/json' }, ...(patch === undefined ? {} : { method: 'POST', body: JSON.stringify(patch) }) });
    return { status: response.status, value: await response.json().catch(error => { throw Error('HTTP '+response.status+' '+response.url+'\n'+redact(log.slice(-6000)), { cause: error }); }) };
  };
  const policy = async (sessionId, change = false, mode = sessionSandboxMode) => {
    const response = await fetch(origin + '/omaa-fixture/session-policy?' + new URLSearchParams({ session: sessionId }), {
      headers: { cookie, 'content-type': 'application/json' },
      ...(change ? { method: 'POST', body: JSON.stringify({ sessionId, mode }) } : {}) });
    const value = await response.json().catch(error => { throw Error('HTTP '+response.status+' '+response.url+'\n'+redact(log.slice(-6000)), { cause: error }); });
    if (!response.ok) throw Error('Fixture session policy refused: ' + JSON.stringify(value));
    if (change) sessionPolicies.push(value);
    return value;
  };
  const presets = async patch => {
    const response = await fetch(origin + '/omaa-base/api/presets', { headers: { cookie, 'content-type': 'application/json' },
      ...(patch === undefined ? {} : { method: 'POST', body: JSON.stringify(patch) }) });
    return { status: response.status, value: await response.json().catch(error => { throw Error('HTTP '+response.status+' '+response.url+'\n'+redact(log.slice(-6000)), { cause: error }); }) };
  };
  let initializedPresets = false;
  const boot = async () => {
    // An install can finish after a cancelled test. Its profile and provider
    // may already have been removed by the cleanup hook.
    if (retired) throw Error('Cannot start a retired fixture');
    t.signal?.throwIfAborted();
    log = '';
    child = spawn(process.execPath, [cli, '--profile', 'omaa-fixture', '--no-open', '--port', '0'], { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', data => { log = (log + data).slice(-30000); });
    child.stderr.on('data', data => { log = (log + data).slice(-30000); });
    const url = await until(() => {
      if (child.exitCode !== null) throw new Error(redact(log));
      return log.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[\w-]+/)?.[0];
    }, 45000).catch(error => { throw new Error(error.message + '\n' + redact(log)); });
    origin = new URL(url).origin;
    const login = await fetch(url, { redirect: 'manual' });
    loginUrl = url;
    cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    await until(async () => (await call('llm/listProviders', {})).some(value => value.id === (liveSettings ? liveProviderId : 'fixture')));
    // Feature fixtures explicitly opt in. Default-install coverage passes [];
    // subsequent boots always preserve the actual saved activation choices.
    if (installationReady && !initializedPresets && enabledPresets.length && (!artifact || artifact.files.some(row => row.path === 'src/host/preset-activation.mjs'))) {
      await until(async () => (await fetch(origin + '/omaa-base/api/presets', { headers: { cookie } })).status !== 404);
      const state = await presets();
      const selected = await presets({ enabled: enabledPresets, revision: state.value.revision });
      if (selected.status !== 200) throw Error('Fixture preset activation failed: ' + JSON.stringify(selected.value) + '\n' + redact(log.slice(-6000)));
      initializedPresets = true;
    }
  };
  const snapshot = async sessionId => {
    const projections = await rpc('session/projections', { sessionId });
    const page = await rpc('session/page', { address: { kind: 'session', sessionId }, throughSeq: projections.asOfSeq, maxMessages: 100 });
    return { ...page, projections };
  };
  const send = (sessionId, text, mode = 'queue') => rpc('session/prompt', { sessionId, requestId: crypto.randomUUID(), mode, content: [{ type: 'text', text }] });
  const prompt = async (sessionId, text, { timeout = liveSettings ? 180000 : 20000 } = {}) => {
    const before = (await snapshot(sessionId)).projections.asOfSeq;
    await send(sessionId, text);
    return until(async () => {
      const value = await snapshot(sessionId);
      const end = value.records.findLast(record => record.event?.type === 'turn/end' && record.event.seq > before)?.event;
      if (end?.data.reason?.kind === 'error') throw new Error(redact(JSON.stringify(end.data.reason)) + '\n' + redact(log.slice(-4000)));
      return end && value;
    }, timeout).catch(async error => {
      const last = await snapshot(sessionId).catch(() => undefined);
      throw new Error(error.message + '\n' + redact(JSON.stringify({
        fixtureRequests: requests.length, providerErrors: errors,
        recentEvents: last?.records.slice(-6), hostLog: log.slice(-3000),
      })));
    });
  };
  return {
    get origin() { return origin; }, get cookie() { return cookie; }, get loginUrl() { return loginUrl; },
    root, home, userHome, workspace, piAgentDir, requests, errors, sessionPolicies, install, boot, stop, call, rpc, api, presets, policy, snapshot, prompt, send,
    evidence: { cli, version: versionOutput, node: process.version, platform: process.platform, arch: process.arch, artifact, omdArtifact, cleanup, loadMode: sourceLinked ? artifact ? 'frozen-package-cache-linked' : 'source-linked' : 'installed-package', isolation: { safeEnvironment, isolatedHome: true, requestedIsolatedHome: isolatedHome, requestedPiResources: piResources, piAgentDir, userHome, paths: Object.fromEntries(['DSH_HOME','HOME','USERPROFILE','XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_DATA_HOME','XDG_STATE_HOME','APPDATA','LOCALAPPDATA','TEMP','TMP','TMPDIR','PI_CODING_AGENT_DIR','PNPM_HOME','COREPACK_HOME','npm_config_userconfig','npm_config_cache','npm_config_prefix'].map(key => [key, env[key]])), userPiSkillBodiesExcluded: safeEnvironment, projectResourcesEnabled: true, ancestorBoundary: true, metadataScanning: 'Owned HOME/Pi/config/cache/Chrome paths; this is environment isolation, not OS-level filesystem isolation.', omd: { chromeUserDataDir: join(home, 'chrome-profile'), automaticSetupDisabled: safeEnvironment, ...(safeEnvironment ? { componentAutoSetup: false, nativeBinary: join(root, 'missing-native-driver') } : {}) } } },
    command,
    installOmd: () => { if (!omdArtifact) throw new Error('No explicit OMD tarball configured'); return installArtifact(omdArtifact); },
    removeOmd: () => command(['plugin', '--profile', 'omaa-fixture', 'remove', 'oh-my-dsh']),
    async exemptions() { return JSON.parse((await command(['plugin', '--profile', 'omaa-fixture', 'version-exemptions'])).stdout); },
    async installedEvidence(name = 'oh-my-agents-above-all') {
      const { stdout } = await runFile(process.execPath, [fileURLToPath(new URL('./host-sdk-evidence.mjs', import.meta.url)), cli, home, name], { cwd: workspace, env, encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
      return JSON.parse(stdout);
    },
    async bundleEnabled(enabled, name = 'oh-my-agents-above-all') {
      const path = join(home, 'profiles', 'omaa-fixture', 'package.json');
      const manifest = JSON.parse(await readFile(path, 'utf8'));
      const bundles = manifest.dsh.profile.bundles.filter(value => value !== name);
      if (enabled) bundles.push(name);
      manifest.dsh.profile.bundles = bundles;
      await writeFile(path, JSON.stringify(manifest, null, 2) + '\n');
    },
    async crash() {
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
    },
    uninstall: () => command(['plugin', '--profile', 'omaa-fixture', 'remove', 'oh-my-agents-above-all']),
    create: agentPreset => rpc('session/create', { cwd: workspace, agentPreset }),
    replyWith(fn) { responder = fn; },
    holdNextReply() { let resolve; const promise = new Promise(value => { resolve = value; }); releaseHeld = resolve; gate = { promise }; return resolve; },
    readWorkspace: path => readFile(join(workspace, path), 'utf8'),
  };
}

// Native named trees address a direct child by its committed catalog name.
// Older hosts accept the stable session id in a different tool parameter.
export async function childMessageArgs(fixture, parentId, childId, message) {
  const tool = fixture.requests.flatMap(request => request.tools ?? []).findLast(tool => tool.function?.name === 'send_message');
  if (tool?.function.parameters.properties.agent_id) return { agent_id: childId, message };
  if (!tool?.function.parameters.properties.agent) throw Error('Native send_message parameter schema is required');
  const catalog = (await fixture.snapshot(parentId)).records.findLast(row =>
    row.event?.type === 'subagent/catalog' && row.event.data.childId === childId);
  if (!catalog?.event.data.name) throw Error('Missing native child catalog name');
  return { agent: catalog.event.data.name, message };
}
