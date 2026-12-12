import test from 'node:test';
import assert from 'node:assert/strict';
import { appearanceCoordinator } from '../src/client/themes/coordinator.mjs';

const orders = [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]];
// f7d7657, cfcf456. The provider owns its cleanup even after losing the
// election. Mounting the replacement requires a confirmed retirement.
test('only one painter owns a surface across registration, observation and teardown orders', () => {
  for (const start of orders) for (const stop of orders) for (const resume of orders) {
    const scope = {}, broker = appearanceCoordinator(scope), mounted = new Set(), releases = [];
    const ids = ['omd','standalone','omaa'], observers = ids.map(id => broker.observeForeground(id));
    const clients = new Set(), visible = new Set([0,1,2]);
    for (const i of start) {
      observers[i].set({ sessionId: String(i), mode: ids[i] });
      const mount = ({ key }) => { mounted.add(key); return () => mounted.delete(key); };
      releases[i] = broker.register({ id:ids[i], priority:i, select:() => ({ key:ids[i] }), mount });
      clients.add(i);
      assert.deepEqual([...mounted], [ids[Math.max(...clients)]]);
    }
    for (const [k, i] of resume.entries()) {
      const j = stop[k];
      visible.delete(i); observers[i].dispose(); observers[i].set({ sessionId:'late',mode:'late' });
      assert.equal(broker.getSnapshot().foreground.sessionId, visible.size ? String(Math.max(...visible)) : null);
      clients.delete(j); releases[j](); releases[j]();
      assert.deepEqual([...mounted], clients.size ? [ids[Math.max(...clients)]] : []);
      assert.equal(broker.getSnapshot().owner, [...mounted][0] ?? null);
    }
  }
});

test('a view cannot rewrite foreground identity, live owner key or unchanged snapshot revisions', () => {
  const broker = appearanceCoordinator({}), observer = broker.observeForeground('chat');
  assert.ok(Object.isFrozen(broker.getSnapshot().foreground));
  observer.set({sessionId:'first',mode:'codex'});
  const selection = {key:'v1'}, log = [];
  broker.register({ id:'renderer', select: state => {
    Reflect.set(state, 'sessionId', 'foreign');
    return selection;
  }, mount: ({ key }) => { log.push('on '+key); return () => log.push('off '+key); } });
  assert.equal(broker.getSnapshot().foreground.sessionId, 'first');
  let notifications = 0;
  broker.subscribe(() => { if (++notifications < 15) broker.invalidate(); });
  const settled = broker.getSnapshot();
  broker.invalidate();
  assert.equal(broker.getSnapshot(), settled);
  selection.key = 'v2'; broker.invalidate();
  assert.deepEqual(log, ['on v1','off v1','on v2']);
  assert.equal(notifications, 1);
  const remove = broker.register({id:'inactive',select:()=>null,mount:()=>()=>{}});
  assert.equal(notifications, 2, 'other owners also need provider availability');
  remove(); assert.equal(notifications, 3);
});

test('observer errors cannot strand a provider or block a later listener', t => {
  const broker = appearanceCoordinator({}), seen = [];
  t.mock.method(console, 'warn', () => {});
  const off = broker.subscribe(() => { throw Error('observer removed'); });
  broker.subscribe(() => seen.push(broker.getSnapshot().owner));
  const release = broker.register({ id:'omd',select:()=>({key:'shell'}),mount:()=>()=>{} });
  release(); off();
  assert.deepEqual(seen, ['omd',null]);
  assert.equal(broker.hasProvider('omd'), false);
});
