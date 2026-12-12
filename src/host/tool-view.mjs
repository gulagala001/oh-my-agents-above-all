import * as sdk from '@deepseek-ai/dsh-tools';

export const nativeRegistry = typeof sdk.ToolsService?.prototype?.setRoot === 'function';

// Capability display only. Invocation still requires an enabled definition.
export function offersTool(agent, name) {
  const tools = agent?.ctx?.get?.('tools');
  if (typeof tools?.get === 'function') return Boolean(tools.get(name, agent));
  const list = tools?.schemas?.(agent) ?? tools?.getAll?.(agent);
  return Array.isArray(list) && list.some(tool => tool?.name === name);
}

export function toolNames(ctx, scope, step) {
  const rows = typeof ctx.tools.schemas === 'function' ? ctx.tools.schemas(scope, step) : declarations(ctx, scope, step);
  return rows.map(tool => tool.name);
}

function declarations(ctx, scope, step) {
  return step?.agent === scope && step?.declarations ? step.declarations : ctx.tools.getAll(scope);
}

export function toolSchemas(ctx, scope, step) {
  if (typeof ctx.tools.schemas === 'function') return ctx.tools.schemas(scope, step);
  const definitions = declarations(ctx, scope, step);
  return definitions.map(tool => sdk.projectToolSchema(tool, false));
}

// Take one admission snapshot per enumeration. A later direct lookup must
// observe the latest settings and session ownership, even within one turn.
export function scopedRegistry(root, select) {
  return {
    register: tool => root.register(tool),
    include: source => root.include(source),
    getAll(scope) {
      const all = root.getAll(scope);
      if (!scope?.session || !all.length) return all;
      const accepts = select(scope);
      return all.filter(tool => accepts(tool.name));
    },
    get(name, scope) {
      const tool = root.get(name, scope);
      return tool && (!scope?.session || select(scope)(tool.name)) ? tool : undefined;
    },
  };
}
