import test from 'node:test';
import assert from 'node:assert/strict';
import { withController, until, tick } from './fixtures/workflow-controller.mjs';

// c0c1ba2 f9730eb8 da4bead9 92afeeb. Provider add/remove, failed
// native recovery and retries keep exactly one active engine on success.
test('all four-change provider histories converge to the last accepted composition', async () => {
  for (let mask = 0; mask < 16; mask++) await withController('branch-history', async f => {
    await f.entry.fiber.await();
    const [controller] = f.hub.workflowControllers;
    f.root.provide('omd', f.bridge('v1'));
    await tick();
    for (let step = 0; step < 4; step++) {
      const present = (mask & (1 << step)) !== 0;
      const fail = controller.mode === 'omd' && !present && step % 2;
      f.failNative(fail);
      f.setProvider(present ? { name: 'omd-workflow', generation: step } : undefined);
      f.root.emit(present ? 'subagent/provider-added' : 'subagent/provider-removed', { name: 'omd-workflow' });
      await tick();
      const expected = present ? 'omd' : 'native';
      await until(() => controller.mode === (fail ? 'failed' : expected));
      if (fail) {
        assert.equal(f.schemas().length, 0);
        f.failNative(false);
        await controller.retry();
      }
      assert.equal(controller.mode, expected);
      assert.equal(controller.error, null);
      assert.deepEqual(f.schemas().map(t => t.version), [present ? 'v1' : 'native']);
      assert.equal(f.hub.workflowControllers.size, 1);
    }
  });
});

for (const synchronous of [false, true]) test('workflow jobs can become idle during subscription ' + synchronous, async () => {
  await withController('job-subscribe', async f => {
    await f.entry.fiber.await();
    let busy = true, releases = 0;
    const [controller] = f.hub.workflowControllers;
    f.root.provide('jobs', {
      list: () => busy ? [{ kind: 'workflow', status: 'stopping' }] : [],
      events: { subscribe(_, notify) {
        const finish = () => { busy = false; notify(); };
        if (synchronous) finish(); else queueMicrotask(finish);
        return () => { releases++; };
      } },
    });
    f.setProvider({ name: 'omd-workflow' });
    f.root.provide('omd', f.bridge('v1'));
    f.root.emit('subagent/provider-added', { name: 'omd-workflow' });
    await until(() => ['omd', 'failed'].includes(controller.mode));
    assert.equal(controller.mode, 'omd', controller.error);
    assert.equal(releases, 1);
    assert.deepEqual(f.schemas().map(t => t.version), ['v1']);
  });
});
