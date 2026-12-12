import { Group } from '@deepseek-ai/cordis-plugin-loader';

// Native filesystem/shell tools capture the policy when they mount. The loader
// starts sibling rows concurrently, so their group must wait for our isolated
// provider instead of relying on the order of rows in the patch.
export default class WorkingTools extends Group {
  static inject = ['sandboxPolicy', 'omaa'];
  // Keep the preset's native workflow provider and its tool in the same group.
  // The OMD enhancement is scoped independently of workflow execution.
}
