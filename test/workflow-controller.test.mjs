import test from 'node:test';
import assert from 'node:assert/strict';
import * as enhancement from '../src/enhancement.mjs';
import { withController, until, tick, scopes, nativeRoot } from './fixtures/workflow-controller.mjs';

test('failed initial native branch leaves no controller or tool registrations', async () => {
  await withController('initial-failure', async f => {
    await f.nativeEntered.promise;
    await assert.rejects(f.entry.fiber.await(), /fixture-native-failure/);
    assert.equal(f.hub.workflowControllers.size, 0); assert.equal(f.schemas().length, 0);
  });
});
test('disposing during initialization releases the controller and child tools', async () => {
  await withController('initial-dispose', async f => {
    await f.nativeEntered.promise; assert.equal(f.hub.workflowControllers.size, 1);
    const disposal = f.entry.fiber.dispose(); f.nativeGate.resolve(); await disposal;
    assert.equal(f.hub.workflowControllers.size, 0); assert.equal(f.schemas().length, 0);
  });
});
test('a provider removed during mount cannot reach the first queued turn', async () => {
  await withController('provider-removed', async f => {
    await f.entry.fiber.await(); f.setProvider({ name: 'omd-workflow', version: 1 });
    f.root.provide('omd', f.bridge('v1')); f.root.emit('subagent/provider-added', { name: 'omd-workflow' });
    await f.enhancedEntered.promise; f.queue(); f.setProvider(undefined);
    f.root.emit('subagent/provider-removed', 'omd-workflow'); f.enhancedGate.resolve();
    await until(() => f.observations.length === 1);
    assert.deepEqual(f.observations, [['native']]); assert.equal([...f.hub.workflowControllers][0].mode, 'native');
    assert.equal(f.schemas().length, 1);
  });
});
test('async old-owner teardown installs the latest provider before releasing input', async () => {
  await withController('provider-reload', async f => {
    await f.entry.fiber.await(); f.setProvider({ name: 'omd-workflow', version: 1 });
    const remove = f.root.provide('omd', f.bridge('v1')); f.root.emit('subagent/provider-added', { name: 'omd-workflow' });
    await f.oldDisposeEntered.promise; f.queue(); f.setProvider(undefined);
    f.root.emit('subagent/provider-removed', 'omd-workflow'); await remove();
    f.setProvider({ name: 'omd-workflow', version: 2 }); f.root.provide('omd', f.bridge('v2'));
    f.root.emit('subagent/provider-added', { name: 'omd-workflow' }); f.oldDisposeGate.resolve();
    await until(() => f.observations.length === 1);
    assert.deepEqual(f.observations, [['v2']]); assert.equal([...f.hub.workflowControllers][0].mode, 'omd');
    assert.equal(f.schemas().length, 1);
  });
});
test('failed native recovery leaves a retryable failure instead of an abandoned changing state', async () => {
  await withController('native-recovery-failure', async f => {
    await f.entry.fiber.await(); f.setProvider({ name: 'omd-workflow' });
    const remove = f.root.provide('omd', f.bridge('v1')); f.root.emit('subagent/provider-added', { name: 'omd-workflow' });
    const current = [...f.hub.workflowControllers][0];
    await until(() => current.mode === 'omd');
    f.failNative(true); f.setProvider(undefined); await remove();
    f.root.emit('subagent/provider-removed', 'omd-workflow');
    await until(() => current.mode === 'failed');
    assert.match(current.error, /fixture-native-recovery-failure/);
    assert.equal(f.schemas().length, 0);
    f.failNative(false);
    await current.retry();
    await until(() => current.mode === 'native');
    assert.equal(current.error, null); assert.equal(f.schemas().length, 1);
  });
});
test('failed enhancement keeps its outer preset fiber available', async () => {
  const { root } = await nativeRoot();
  try {
    const hub = { enhancementScopes: new Set(), enhancementEnabled: () => false };
    root.provide('omaa', hub); root.provide('systemPrompt', {});
    root.provide('tools', { guard() {} });
    root.provide('omd', { async installOmaaEnhancement() { throw Error('fixture-enhancement-failure'); } });
    const outer = await root.plugin(enhancement); await tick();
    assert.equal(outer.state, 2); assert.equal(hub.enhancementScopes.size, 0);
  } finally { await root.fiber.dispose(); }
});

test('enhancement readiness cannot be registered after its owner is disposed', async () => {
  const { root, native } = await nativeRoot(), gate = Promise.withResolvers(), entered = Promise.withResolvers();
  try {
    const hub = { enhancementScopes: new Set(), enhancementEnabled: () => false };
    for (const [name, value] of Object.entries({ omaa: hub, tools: { guard() {} }, systemPrompt: {} })) root.provide(name, value);
    root.provide('omd', { installOmaaEnhancement: async () => [] });
    native.parent.tree.import = async () => { entered.resolve(); await gate.promise; return scopes; };
    const outer = await root.plugin(enhancement); await entered.promise;
    const runtime = [...root.registry.values()].find(row => row.name === 'omaa-optional-enhancement');
    const disposal = [...runtime.fibers][0].dispose(); gate.resolve(); await disposal;
    assert.equal(hub.enhancementScopes.size, 0); assert.equal(outer.state, 2);
  } finally { gate.resolve(); await root.fiber.dispose(); }
});

test('config reload revisits a failed composition on the same bridge and provider',async()=>{
  await withController('config-reload',async f=>{
    await f.entry.fiber.await();f.setProvider({name:'omd-workflow'});
    let fixed=false;const bridge={omaaWorkflowComposition:()=>fixed?f.bridge('v1').omaaWorkflowComposition():[{name:'tool-v1'}]};
    f.root.provide('omd',bridge);f.root.emit('subagent/provider-added',{name:'omd-workflow'});
    const current=[...f.hub.workflowControllers][0];await until(()=>current.mode==='native'&&current.error);
    fixed=true;f.root.emit('app-boot/config-reload');await until(()=>current.mode==='omd');
    assert.equal(current.error,null);assert.equal(f.schemas().length,1);
  });
});

test('deferring a busy upgrade retains native ownership; retry waits for idle and installs once', async () => {
  await withController('defer-upgrade', async f => {
    await f.entry.fiber.await();
    const idle = Promise.withResolvers(); f.member.status = 'running'; f.member.whenIdle = () => idle.promise;
    f.setProvider({ name: 'omd-workflow' }); f.root.provide('omd', f.bridge('v1'));
    f.root.emit('subagent/provider-added', { name: 'omd-workflow' });
    const [current] = f.hub.workflowControllers;
    await until(() => current.transition?.canDefer);
    assert.equal(current.transition.agents, 1); current.defer();
    await tick(); assert.equal(current.transition.deferred, true); assert.deepEqual(f.schemas().map(row => row.version), ['native']);
    f.member.status = 'idle'; idle.resolve(); await current.retry();
    assert.equal(current.transition, null); assert.deepEqual(f.schemas().map(row => row.version), ['v1']);
  });
});
