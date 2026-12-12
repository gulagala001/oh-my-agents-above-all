import { isDeepStrictEqual } from 'node:util';
const submodeOf = work => work?.savedSubmode ?? work?.submode ?? 'free';

// Both the settings page and draft admission change the same native modes.
// Serialize writers per target, and relinquish rollback if another writer
// replaces our preference file during a native operation.
export async function savePreferences({ store, session, agent, revision, desired, plan, wantedPlan,
  control, mode, submode, flush, validate, transfer }) {
  const id = session.id;
  const conflict = () => Error(transfer ? '目标会话设置已独立修改，草稿已保留' : '预设设置已变化，请重新读取后修改');
  const unchanged = () => store.revision(id) === revision;
  const check = () => {
    if (!unchanged()) throw conflict();
    validate();
  };
  check();
  const existed = revision !== undefined, before = store.get(id), receipt = store.transfer(id);
  if (transfer && existed && !(receipt?.sourceSessionId === transfer.sourceSessionId
    && receipt.requestId === transfer.requestId && isDeepStrictEqual(receipt.preferences, before))) throw conflict();

  const oldWork = control && { ...await control.inspect(session, agent) };
  const oldMode = oldWork?.savedMode ?? 'off', oldSubmode = submodeOf(oldWork);
  const planBefore = plan?.get(agent), oldPlan = planBefore?.pending ?? planBefore?.active ?? false;
  check();
  if (transfer && existed && isDeepStrictEqual(desired, before)
    && oldPlan === wantedPlan && oldMode === mode && oldSubmode === submode) return;
  if (control && oldMode !== 'off' && oldSubmode === 'team' && oldWork.teamAvailable !== true
    && typeof control.restore !== 'function' && (mode !== oldMode || (submode ?? oldSubmode) !== oldSubmode))
    throw Error('当前 OMD 缺少恢复已保存 Agent Team 选择的接口，目标设置已保留');

  const select = control && (mode !== 'off' || oldMode !== 'off' || submode !== undefined && (!transfer || submode !== oldSubmode));
  const temporary = select && mode !== 'off' && desired.mode !== 'default';
  revision = store.set(id, temporary ? { ...desired, mode: 'default' } : desired);
  try {
    if (select) {
      if (oldPlan && mode !== 'off') plan.set(agent, false);
      await control.select(id, mode, submode);
      check();
      if (temporary) revision = store.set(id, desired);
    }
    plan?.set(agent, wantedPlan);
    await flush(session);
    check();
    if (transfer) store.saveTransfer(id, { ...transfer, preferences: desired });
  } catch (failure) {
    if (!unchanged()) throw failure;
    try {
      if (select) {
        const current = await control.inspect(session, agent);
        if (!unchanged()) throw conflict();
        if (current.savedMode !== oldMode || submodeOf(current) !== oldSubmode) {
          revision = store.set(id, { ...before, enhancement: true, mode: 'default' });
          if (typeof control.restore === 'function') await control.restore(id, oldWork);
          else if (oldMode !== 'off' && oldSubmode === 'team' && oldWork.teamAvailable !== true)
            throw Error('当前 OMD 缺少恢复已保存 Agent Team 选择的接口');
          else await control.select(id, oldMode, oldSubmode);
        }
      }
      if (!unchanged()) throw conflict();
      plan?.set(agent, oldPlan);
      await flush(session);
    } catch (rollback) {
      throw new AggregateError([failure, rollback], failure.message + '；恢复目标设置失败：' + rollback.message);
    } finally {
      if (unchanged()) {
        if (existed) store.set(id, before); else store.remove(id);
        if (receipt) store.saveTransfer(id, receipt);
      }
    }
    throw failure;
  }
}
