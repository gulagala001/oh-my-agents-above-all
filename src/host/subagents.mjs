import { randomUUID } from 'node:crypto';
import * as sessionSdk from '../session-api.mjs';
import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope';

const personaRecord = 'plugin:omaa/zcode-actor-persona';
export function actorPersona(events) {
  const descriptor = events.find(event => event.type === 'subagent/descriptor')?.data;
  const record = events.find(event => event.type === personaRecord && event.ignorable === true)?.data;
  return typeof record?.persona === 'string' ? record.persona : descriptor?.persona;
}

export function actorToolFilter(events) {
  const record = events.find(event => event.type === personaRecord && event.ignorable === true)?.data;
  return record?.toolFilter === undefined ? undefined : checkedToolFilter(record.toolFilter);
}

// rc.2 keeps the native child lifecycle and exposes restrictions on the child
// scope. Persist the optional override beside the persona so cold activation
// applies the same restriction before accepting any work.
export function installSubagentOverrides(ctx) {
  return ctx.on('agent/created', ({ agent }) => {
    if (agent.session.header.origin !== 'subagent') return;
    const events = agent.session.snapshotEvents(agent.session.inheritedEventCount);
    const record = events.find(event => event.type === personaRecord && event.ignorable === true)?.data;
    if (record?.toolFilter !== undefined) {
      const filter = checkedToolFilter(record.toolFilter);
      const tools = agent.ctx.get('tools');
      // Some parent capabilities (notably delegation) are absent in children.
      // Native restrict() rejects unknown names; retain the full rule in a
      // scoped guard so a later registration cannot escape the durable deny.
      // restrict() masks inherited definitions only. Preset reselection can
      // leave native child-local controls visible through get(name, agent);
      // those are enforced by the guard below, never passed as global names.
      const parentScope = scopeParentOf(scopeOf(agent.ctx));
      const available = Object.fromEntries(Object.entries(filter).map(([key, values]) => [key, values.filter(name => name !== 'run_code' && tools.get(name, parentScope))]));
      if (available.allow !== undefined || available.deny?.length) tools.restrict(available);
      tools.guard(exec => {
        if (exec.name === 'run_code') return; // Native PTC checks every end capability.
        if (filter.deny?.includes(exec.name) || filter.allow && !filter.allow.includes(exec.name))
          return 'This tool is outside the child profile restriction.';
      });
    }
  }, { global: true, prepend: true });
}

function checkedToolFilter(filter) {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)
    || !Object.keys(filter).length || Object.keys(filter).some(key => !['allow', 'deny'].includes(key))
    || Object.values(filter).some(names => !Array.isArray(names) || names.some(name => typeof name !== 'string' || !name)))
    throw Error('A child tool restriction requires explicit allow or deny tool names.');
  return structuredClone(filter);
}

// Native releases expose ownership either directly or via their admission
// context and durable direct-child catalog. The fresh path is used only after
// a caller has matched its private, single-use launch reservation.
export function ownsReservedChild(ctx, child, parent, source) {
  const agents = ctx.get('agents');
  if (typeof agents?.isOwnedBy === 'function') return agents.isOwnedBy(child.id, parent);
  const liveParent = parent && agents?.get(parent.id), liveChild = child && agents?.get(child.id);
  if (!liveParent || !liveChild || child.session.header.origin !== 'subagent'
    || child.session.header.parentSession !== parent.id
    || scopeOf(liveParent.ctx) !== scopeOf(parent.ctx)
    || scopeOf(liveChild.ctx) !== scopeOf(child.ctx)) return false;
  if (source === 'startup') {
    const initiator = agents.currentInitiator?.();
    return Boolean(initiator && scopeOf(initiator.ctx) === scopeOf(parent.ctx));
  }
  return parent.session.snapshotEvents(parent.session.inheritedEventCount).some(event =>
    event.type === 'subagent/catalog' && event.data.childId === child.id
    && event.data.childCreatedAt === child.session.header.createdAt && event.data.mode === 'continuable');
}

// Native managers retain admission, descendants, delivery and cold activation.
// alpha.3 removed creation-time persona; an owned, ignorable record restores it
// through the same literal prompt hook on the first request and cold resume.
export async function startActivation(ctx, spec) {
  const originalRequest = spec.request;
  const agentOptions = originalRequest && ctx.get?.('omaaOutputLimits')?.inheritOptions(originalRequest.parent, originalRequest.agentOptions);
  if (agentOptions !== undefined && agentOptions !== originalRequest.agentOptions) spec = { ...spec, request: { ...originalRequest, agentOptions } };
  if (typeof ctx.subagents.startActivation === 'function') {
    const { persona, toolFilter, ...request } = spec.request;
    const start = childId => {
      const { request: _request, ...activation } = spec;
      const options = childId === undefined ? activation : { ...activation, childId };
      return ctx.subagents.startActivation(typeof ctx.subagents.namesOf === 'function'
        ? { ...request, ...options } : { ...options, request });
    };
    const restriction = toolFilter === undefined ? undefined : checkedToolFilter(toolFilter);
    if (persona === undefined && restriction === undefined) return start(spec.childId);
    if (typeof sessionSdk.appendPluginRecord !== 'function') throw new Error('The host cannot persist an Actor persona.');
    const childId = spec.childId ?? randomUUID();
    const remove = ctx.on('agent/created', ({ agent }) => {
      if (agent.id === childId && agent.session.header.parentSession === request.parent.id) {
        sessionSdk.appendPluginRecord(agent.session, personaRecord, {
          ...(persona === undefined ? {} : { persona }),
          ...(restriction === undefined ? {} : { toolFilter: restriction }),
        });
      }
    }, { global: true, prepend: true });
    try { return await start(childId); }
    finally { remove(); }
  }
  const { delivery: _delivery, request: original, ...continuable } = spec;
  const { cwd: _cwd, ...request } = original;
  return ctx.subagents.startContinuable({ ...continuable, request });
}
export async function drainChildren(ctx, parent, ids, activations = []) {
  if (typeof ctx.subagents.drainChildren === 'function') return ctx.subagents.drainChildren(parent, ids);
  if (typeof ctx.subagents.drainContinuableChildren === 'function') return ctx.subagents.drainContinuableChildren(parent, ids);
  // On rc.2 drainDescendants closes the entire parent tree. Each Actor keeps
  // its own activation handle, including after result settlement.
  const results = await Promise.allSettled(activations.map(activation => activation.dispose()));
  const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
  if (errors.length) throw new AggregateError(errors, 'Native child cleanup failed.');
}

// DSH 0.3 owns creation of continuable children. Older providers prepare
// them through a method, which must keep the original provider receiver.
export function continuable(provider) {
  return provider?.continuable === true || typeof provider?.prepareContinuable === 'function';
}
