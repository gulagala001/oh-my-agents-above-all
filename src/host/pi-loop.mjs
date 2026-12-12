import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { symbols } from '@deepseek-ai/cordis';
import * as llm from '@deepseek-ai/dsh-llm';
import { nativeRegistry as registryHost } from './tool-view.mjs';

const legacy = registryHost ? null : await import('../../lib/pi-native-loop.mjs');

// DSH 0.3 freezes the request before the provider waterfall. Observe the
// public stream and settle the preceding step at the next awaited boundary.
// Do not install a copy of the host's private loop or mutate its requests.
function observePiLoop(agent, hooks) {
  const ctx = agent.ctx;
  const owns = other => (other?.[symbols.original] ?? other) === (agent[symbols.original] ?? agent);
  let start;
  async function finish(signal) {
    if (start === undefined) return;
    const firstSeq = start;
    start = undefined;
    await hooks.afterStep?.(firstSeq, undefined, signal);
  }
  const listeners = [
    ctx.on('agent/pre-step', async ({ agent: current, signal }, next) => {
      if (owns(current)) await finish(signal);
      return next();
    }, { prepend: true }),
    ctx.on('agent/request', ({ agent: current }, next) => {
      if (owns(current)) start = agent.session.seq;
      return next();
    }),
    ctx.on('llm/stream', async function* (request, next) {
      if (request.sessionId !== agent.session.id || !llm.isAgentLoopRequest?.(request) || !hooks.observeStream()) return yield* next();
      const live = new llm.BlockAssembler();
      await hooks.stream('start', live, request, request.signal);
      for await (const chunk of next()) {
        live.push(chunk);
        await hooks.stream('chunk', live, request, request.signal, chunk);
        yield chunk;
      }
    }, { global: true }),
    ctx.on('agent/turn-stopping', async ({ agent: current, signal }) => {
      if (!owns(current)) return;
      await finish(signal);
      await hooks.settle?.(signal);
    }),
    ctx.on('agent/status', ({ agent: current, status }) => {
      if (owns(current) && status === 'idle') start = undefined;
    }),
  ];
  return () => { for (const dispose of listeners) dispose(); };
}

const binding = JSON.parse(readFileSync(new URL('../presets/pi/source.json', import.meta.url), 'utf8')).nativeLoopAdapter;
const hash = value => createHash('sha256').update(value).digest('hex');
let checked = false;
export function installPiLoop(agent, hooks) {
  if (registryHost) return observePiLoop(agent, hooks);
  const { methods, piRequestHook } = legacy;
  const native = agent?.[symbols.original] ?? agent;
  if (!checked) {
    const require = createRequire(import.meta.url);
    const manifest = JSON.parse(readFileSync(require.resolve(binding.package + '/package.json'), 'utf8'));
    if (!binding.reviewedVersions.includes(manifest.version) || hash(readFileSync(require.resolve(binding.package))) !== binding.implementationSha256)
      throw Error('Pi extension boundaries require a reviewed DSH loop: ' + binding.reviewedVersions.join(', '));
    checked = true;
  }
  const prior = Object.fromEntries(Object.keys(binding.methods).map(name => [name, native[name]]));
  if (native[piRequestHook] || Object.entries(prior).some(([name, fn]) => typeof fn !== 'function'
    || hash(Function.prototype.toString.call(fn)) !== binding.methods[name])) throw Error('Pi native loop boundary is already changed or unsupported');
  const request = async (value, signal) => hooks.request(value, signal);
  request.stream = hooks.stream;
  request.messages = hooks.messages;
  request.settle = hooks.settle;
  const step = async function(decision) {
    const firstSeq = native.session.seq;
    const refreshed = await hooks.refreshTools?.(decision, native.phase.abort.signal);
    let result;
    try { result = await methods.step.call(native, refreshed ?? decision); }
    finally { refreshed?.toolSet.dispose(); }
    return hooks.afterStep ? await hooks.afterStep(firstSeq, result, native.phase.abort.signal) : result;
  };
  native[piRequestHook] = request;
  native.step = step; native.buildRequest = methods.buildRequest; native.turn = methods.turn;
  return () => {
    if (native.step === step) native.step = prior.step;
    if (native.buildRequest === methods.buildRequest) native.buildRequest = prior.buildRequest;
    if (native.turn === methods.turn) native.turn = prior.turn;
    if (native[piRequestHook] === request) delete native[piRequestHook];
  };
}
