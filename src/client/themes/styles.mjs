import adapterCss from './shared/adapter.css';
import codexCss from './shared/codex-layout.css';
import conversationCss from './shared/conversation.css';
import responsiveCss from './responsive.css';
import cursorAgentCss from './cursor-agent.css';
import grokCss from './grok-build.css';
import piCss from './pi-coding-agent.css';
import zcodeCss from './zcode.css';

export { adapterCss };
export const shellCss = responsiveCss + '\n' + conversationCss;
export const layouts = {
  'codex-desktop': codexCss, 'cursor-agent': cursorAgentCss,
  'grok-build': grokCss, 'pi-coding-agent': piCss, zcode: zcodeCss,
};
