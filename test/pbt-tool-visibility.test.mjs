import test from 'node:test';
import assert from 'node:assert/strict';
import { presetVisibility } from '../src/preset-agent.mjs';
import { scopedRegistry, toolNames } from '../src/host/tool-view.mjs';

// d315e647, 4c528c98. Per-session enhancements and inherited native Team
// membership are independent of the durable child profile restrictions.
test('every enumerated tool matches direct lookup and a changed owner takes effect immediately', () => {
  const names = ['read', 'workflow', 'codegraph_index', 'mcp__codegraph__node', 'send_message', 'wait_agent',
    'subagent', 'job_list', 'respond_to_coordinator', 'computer_use'];
  const entries = names.map(name => ({ name }));
  for (const product of ['pi', 'zcode', 'cursor']) for (let mask = 0; mask < 64; mask++) {
    let enabled = Boolean(mask & 1), snapshots = 0;
    const member = Boolean(mask & 2), child = Boolean(mask & 4), current = Boolean(mask & 8);
    const allow = mask & 16 ? names.filter((_, i) => i % 2 === 0) : undefined;
    const deny = mask & 32 ? ['workflow', 'computer_use', 'send_message'] : [];
    const agent = { id: 'a', session: { header: { origin: child ? 'subagent' : 'user', parentSession: 'b' },
      inheritedEventCount: 5, snapshotEvents(offset) {
        assert.equal(offset, 5); snapshots++;
        return [{ type: 'plugin:omaa/zcode-actor-persona', ignorable: true, data: { toolFilter: { ...(allow && { allow }), deny } } }];
      } } };
    const parent = { session: {} };
    const registry = { get: id => id === 'a' ? (current ? agent : null) : parent };
    const ctx = { omaa: { enhancementEnabled: () => enabled, product: () => ({ id: product }) },
      get: id => ({ agents: registry, sessions: { get: id => registry.get(id)?.session }, agentTeams: { tryMembership: () => member } })[id] };
    const tools = scopedRegistry({ getAll: () => entries, get: name => entries.find(row => row.name === name) },
      scope => presetVisibility(ctx, product, scope));
    assert.equal(tools.getAll(null), entries);
    for (let change = 0; change < 2; change++) {
      const expected = names.filter(name => {
        if (child && ((allow && !allow.includes(name)) || deny.includes(name))) return false;
        if (name === 'respond_to_coordinator' && product === 'zcode') return child && current;
        if (enabled) return true;
        if (['codegraph_index', 'mcp__codegraph__node', 'computer_use'].includes(name)) return false;
        if (product !== 'pi') return true;
        if (['send_message', 'wait_agent'].includes(name)) return member;
        return !['workflow', 'subagent', 'job_list'].includes(name);
      });
      snapshots = 0;
      assert.deepEqual(toolNames({ tools }, agent), expected);
      assert.equal(snapshots, Number(child));
      for (const tool of entries) assert.equal(tools.get(tool.name, agent), expected.includes(tool.name) ? tool : undefined);
      enabled = !enabled;
    }
  }
});

test('name-only views never materialize schemas and respect the admitted step owner', () => {
  const scope = {}, names = Array.from({ length: 500 }, (_, i) => 'local_' + i);
  const declarations = names.map(name => ({ name, get parameters() { assert.fail('unexpected schema projection'); } }));
  const ctx = { tools: { getAll: () => [{ name: 'other' }] } };
  assert.deepEqual(toolNames(ctx, scope, { agent: scope, declarations }), names);
  assert.deepEqual(toolNames(ctx, scope, { agent: {}, declarations }), ['other']);
});
