import { createThemeRuntime } from './runtime.mjs';
import { applyCodexIntegration } from './shared/codex-integration.jsx';
import { adapterCss, layouts, shellCss } from './styles.mjs';

export function applyThemes(ctx, settings) {
  let runtime;
  ctx.effect(() => {
    runtime = createThemeRuntime(ctx, settings, adapterCss, layouts, shellCss);
    return () => runtime.dispose();
  });
  applyCodexIntegration(ctx, () => runtime);
  return () => runtime;
}
