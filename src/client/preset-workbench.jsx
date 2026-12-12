import React, { useId, useRef, useState, useSyncExternalStore } from 'react';
import { PresetControls } from './preset-controls.jsx';
import { CheckpointControls } from './checkpoint-controls.jsx';
import { GitReview } from './git-review.jsx';
import { PiBranches } from './pi-branches.jsx';
import { Button } from './ui.jsx';

function ScheduleLink({ ctx, run }) {
  const available = () => typeof ctx.get?.('layout')?.selectPanel === 'function'
    && Boolean(ctx.slots.entries?.('main')?.some(entry => entry.options?.key === 'schedules'));
  const enabled = useSyncExternalStore(listener => ctx.slots.subscribe('main', listener), available);
  return enabled ? <Button type="button" onClick={() => run(() => {
    if (available()) ctx.get('layout').selectPanel('schedules');
  })}>打开自动化任务</Button> : null;
}

// These entries only navigate. Running jobs, permissions, draft feedback
// and checkpoint confirmations stay owned by their existing controllers.
function Shortcuts({ ctx, settings, sessionId, product, target, areaId }) {
  const [error, setError] = useState('');
  const current = () => settings.getSnapshot().sessionId === sessionId
    && settings.getSnapshot().data?.product?.id === product && ctx.sidebarRight.mounted.getSnapshot() === sessionId;
  const run = async action => {
    if (!current()) return;
    setError('');
    try { await action(); }
    catch (error) { if (current()) setError(error?.message || '无法打开，请稍后重试。'); }
  };
  const jump = { codex:'查看代码更改', pi:'浏览分支与历史', cursor:'查看文件检查点' }[product];
  const open = kind => run(() => ctx.sidebarRight.openTabIn
    ? ctx.sidebarRight.openTabIn(sessionId, kind) : ctx.sidebarRight.openTab(kind));
  return <>
    <div className="omaa-shortcuts">
      {product === 'cursor' && <Button type="button" onClick={() => open('omaa-cursor-review')}>打开代码审阅</Button>}
      {product === 'zcode' && <Button type="button" onClick={() => open('omaa-zcode-workflows')}>查看工作流产物</Button>}
      {product === 'grok' && <ScheduleLink ctx={ctx} run={run}/>}
      {jump && <Button type="button" aria-controls={areaId} onClick={() => run(() => {
        target.current?.focus({ preventScroll:true });
        target.current?.scrollIntoView({ block:'start' });
      })}>{jump}</Button>}
    </div>
    {error && <p className="omaa-error" role="alert">{error}</p>}
  </>;
}

export function PresetWorkbench({ ctx, settings, getThemeRuntime, visible }) {
  const current = useSyncExternalStore(settings.subscribe, settings.getSnapshot);
  const product = current.data?.product?.id, sessionId = current.sessionId;
  const target = useRef(null), areaId = useId();
  const { sidebarRight, sessions, uiWorkspace } = ctx;
  const pane = product === 'codex' ? <GitReview {...{ settings, sidebarRight, sessions, visible }}/>
    : product === 'cursor' ? <CheckpointControls {...{ settings, sidebarRight, sessions, visible }}/>
    : product === 'pi' ? <PiBranches {...{ settings, uiWorkspace, sessions, visible }}/> : null;
  return <div className="omaa-workbench" data-product={product}>
    <PresetControls {...{ settings, getThemeRuntime, visible }}>
      {visible && product && sessionId && <Shortcuts key={'shortcuts:'+sessionId} {...{ ctx, settings, sessionId, product, target, areaId }}/>}
    </PresetControls>
    {pane && <div ref={target} id={areaId} tabIndex={-1} className="omaa-session-tools">{pane}</div>}
  </div>;
}
