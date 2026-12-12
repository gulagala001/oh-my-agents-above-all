import { readFile } from 'node:fs/promises';
import graphAliases from './zcode-graph-ui-aliases.json' with { type: 'json' };
import { presetInput } from './preset-inputs.mjs';

// The component tests and the shipped client must resolve the same pinned
// graph modules, including their relative references and CSS.
export const zcodeClientInputs = {
  alias: Object.fromEntries([
    ['@/ErrorBoundary.js', 'src/client/zcode-artifact-primitives.jsx'],
    ['@/components/lib/utils.js', 'src/presets/zcode/sources/upstream/packages/ui/src/components/lib/utils.ts'],
    ['@/components/ui/chart.js', 'src/presets/zcode/sources/upstream/packages/ui/src/components/ui/chart.tsx'],
    ...['apply', 'spec', 'palette', 'parts'].map(name => ['@/app-shell/workflow-artifacts/presets/' + name + '.js', 'src/presets/zcode/sources/upstream/packages/ui/src/app-shell/workflow-artifacts/presets/' + name + (name === 'parts' ? '.tsx' : '.ts')]),
    ...Object.entries(graphAliases),
  ].map(([name, path]) => [name, presetInput(path)])),
  plugins: [{ name: 'preset-inputs', setup(builder) {
    builder.onResolve({ filter: /^\.\.\/presets\/zcode\/sources\/upstream/ }, args => ({ path: presetInput('src/' + args.path.slice(3)) }));
  } }, { name: 'css-text', setup(builder) { builder.onLoad({ filter: /\.css$/ }, async args => ({ contents: `export default ${JSON.stringify(await readFile(args.path, 'utf8'))}`, loader: 'js' })); } }],
};
