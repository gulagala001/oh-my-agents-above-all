import { symbols } from '@deepseek-ai/cordis';

// Chromium may return a UTC offset instead of an IANA identifier.
export function normalizePromptTimeZone(request) {
  if (!['GMT', '+00:00', '-00:00'].includes(request?.clientTimeZone)) return request;
  return { ...request, clientTimeZone: 'UTC' };
}

export function applySessionTimeZone(ctx) {
  for (const key of ['remote.session', 'remote.subagents']) {
    ctx.inject([key], scope => {
      const traced = scope.get(key);
      const service = traced[symbols.original] ?? traced;
      const descriptor = Object.getOwnPropertyDescriptor(service, 'prompt');
      if (!descriptor?.configurable) return;
      let active = true;
      // Gateway captures the caller's Agent context in the native getter.
      // Keep that receiver and resolve the native method afresh on each read.
      function get() {
        const prompt = descriptor.get ? descriptor.get.call(this) : descriptor.value;
        return function (request, ...args) {
          return prompt.call(this, active ? normalizePromptTimeZone(request) : request, ...args);
        };
      }
      Object.defineProperty(service, 'prompt', { configurable: true, enumerable: descriptor.enumerable, get });
      scope.effect(() => () => {
        active = false;
        if (Object.getOwnPropertyDescriptor(service, 'prompt')?.get === get) Object.defineProperty(service, 'prompt', descriptor);
      });
    });
  }
}
