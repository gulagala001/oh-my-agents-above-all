import { savePreferences } from './preference-change.mjs';
const started = session => session.snapshotEvents().some(event => event.type === 'user/message' || event.type === 'turn/start');

// A projectless draft is admitted into a new native Session. Copy only the
// preset's private preferences; native permissions/model selection stay owned
// by the host. The receipt permits retries without overwriting later UI edits.
export function createSessionTransfer({ store, hub, workControl, flush }) {
  return async function transfer(request) {
    const { sourceSessionId, targetSessionId, requestId } = request ?? {};
    if ([sourceSessionId, targetSessionId, requestId].some(value => typeof value !== 'string' || !value || value.length > 200)
      || sourceSessionId === targetSessionId) throw new Error('无效的草稿会话迁移');
    return store.transaction(targetSessionId, async () => {
      const [source, target] = await Promise.all([hub.inspect(sourceSessionId), hub.inspect(targetSessionId)]);
      const product = hub.product(source.session);
      if (!product) return { copied: false, handledWorkMode: false };
      const sourceRevision = store.revision(sourceSessionId), revision = store.revision(targetSessionId);
      const validate = () => {
        if (sourceRevision !== store.revision(sourceSessionId)) throw Error('来源会话设置已变化，草稿已保留');
        if (hub.product(source.session)?.id !== product.id || hub.product(target.session)?.id !== product.id)
          throw Error('目标会话预设不同，草稿已保留');
        const inbox = target.agent?.inbox;
        if (target.agent?.status === 'running' || inbox?.nextTurn?.length || inbox?.nextStep?.length || started(target.session))
          throw Error('目标会话必须是尚未发送的空闲草稿');
      };
      validate();
      const desired = store.get(sourceSessionId);
      const control = workControl(), sourceWork = await control?.inspect(source.session, source.agent);
      const mode = desired.enhancement ? sourceWork?.savedMode ?? 'off' : 'off';
      const submode = (mode === 'off' ? sourceWork?.savedSubmode : sourceWork?.submode) ?? sourceWork?.submode ?? 'free';
      const wantedPlan = hub.modeFor(source.session, source.agent) === 'plan', plan = hub.planController(target.agent);
      if (wantedPlan && !plan) throw Error('目标会话没有原生计划模式');
      await savePreferences({ store, session: target.session, agent: target.agent, desired, revision,
        mode, submode, control, plan, wantedPlan, flush, validate, transfer: { sourceSessionId, requestId } });
      return { copied: true, handledWorkMode: true };
    });
  };
}
