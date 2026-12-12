function requirePi(settings, id, idle = false) {
  const state = settings.getSnapshot();
  if (state.sessionId !== id || state.data?.product?.id !== 'pi') throw new Error('会话已切换，请重新打开分支。');
  if (idle && (state.loading || state.saving || state.error)) throw new Error('请先读取并确认当前会话设置，再创建分支。');
  if (idle && state.data.running) throw new Error('请先停止当前运行，再创建分支。');
}

export function branchTreeRows(branches) {
  const ids = new Set(branches.map(branch => branch.sessionId)), rows = [], visited = new Set();
  const children = new Map();
  for (const branch of branches) {
    const parent = ids.has(branch.parentSessionId) && branch.parentSessionId !== branch.sessionId ? branch.parentSessionId : null;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(branch);
  }
  const walk = root => {
    const pending = [{ branch: root, depth: 0 }];
    while (pending.length) {
      const { branch, depth } = pending.pop();
      if (visited.has(branch.sessionId)) continue;
      visited.add(branch.sessionId); rows.push({ ...branch, depth });
      const list = children.get(branch.sessionId);
      if (list) for (let i = list.length - 1; i >= 0; i--) pending.push({ branch: list[i], depth: depth + 1 });
    }
  };
  for (const branch of children.get(null) || []) walk(branch);
  // Incomplete parent catalogs and corrupt cycles remain navigable without
  // inventing relationships or recursing indefinitely.
  for (const branch of branches) if (!visited.has(branch.sessionId)) walk(branch);
  return rows;
}

export function createPiBranches(settings, uiWorkspace, sessions, request = fetch) {
  let state = { sessionId: settings.getSnapshot().sessionId, data: null, result: null, loading: false, saving: false, treeSaving: false, editorText: '', treeResult: null, error: '' };
  let generation = 0, readController, forkController, disposed = false, productId = settings.getSnapshot().data?.product?.id;
  const listeners = new Set();
  const emit = patch => { state = { ...state, ...patch }; for (const listener of listeners) listener(); };
  const api = async (id, body, signal) => {
    signal?.throwIfAborted();
    const response = await request(`omaa/api/pi-branches?session=${encodeURIComponent(id)}`, { credentials: 'same-origin', signal,
      ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    const value = await response.json();
    if (!response.ok) throw Object.assign(new Error(value.error || `HTTP ${response.status}`), { replyReceived: true });
    return value;
  };
  const off = settings.subscribe(() => {
    const current = settings.getSnapshot(), id = current.sessionId, product = current.data?.product?.id;
    if (id === state.sessionId && product === productId) return;
    productId = product;
    readController?.abort(); forkController?.abort(); ++generation;
    emit({ sessionId: id, data: null, result: null, loading: false, saving: false, treeSaving: false, editorText: '', treeResult: null, error: '' });
  });
  return {
    getSnapshot: () => state,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    async refresh() {
      if (disposed) throw Error('Pi 分支视图已关闭。');
      const id = settings.getSnapshot().sessionId; requirePi(settings, id);
      if (state.saving) return;
      readController?.abort(); readController = new AbortController(); const signal = readController.signal, version = ++generation;
      emit({ sessionId: id, loading: true, error: '' });
      try {
        const data = await api(id, undefined, signal);
        if (!signal.aborted && version === generation && settings.getSnapshot().sessionId === id) {
          const pendingBranch = state.result?.sessionId && !data.branches.some(branch => branch.sessionId === state.result.sessionId);
          const retained = pendingBranch || state.result?.partial || state.result?.forkOutcome === 'unknown' ? state.result : null;
          emit({ data: retained?.forkOutcome === 'unknown' ? { ...data, canFork: false } : data, result: retained,
            loading: false, ...(retained?.message ? { error: retained.message } : {}) });
        }
      } catch (error) { if (!signal.aborted && version === generation && settings.getSnapshot().sessionId === id) emit({ loading: false, error: error.message }); }
    },
    open(sessionId, expectedId = state.sessionId) {
      if (disposed) throw Error('Pi 分支视图已关闭。');
      requirePi(settings, expectedId);
      if (state.sessionId !== expectedId || !(state.result?.sessionId === sessionId || state.data?.branches.some(branch => branch.sessionId === sessionId))) throw new Error('该分支已不在当前分支列表，请刷新。');
      uiWorkspace.openSession(sessionId);
    },
    cancelTree() { if (state.treeSaving) forkController?.abort(); },
    async treeAction(action, options = {}, expectedId = state.sessionId) {
      if (disposed) throw Error('Pi 分支视图已关闭。');
      requirePi(settings, expectedId, true);
      if (state.saving || state.loading || !state.data?.tree) throw Error('请先刷新会话树。');
      const version = ++generation, head = state.data.tree.head; forkController = new AbortController(); const signal = forkController.signal;
      emit({ saving: true, treeSaving: true, error: '' });
      try {
        const result = await api(expectedId, { ...options, action, head }, signal);
        if (version !== generation || settings.getSnapshot().sessionId !== expectedId) return result;
        emit({ treeResult: result ?? { empty: true }, editorText: result?.editorText ?? '' });
        let data;
        try { data = await api(expectedId, undefined, signal); }
        catch (error) {
          if (version === generation) emit({ saving: false, treeSaving: false, data: null,
            error: '已收到操作结果，刷新会话树失败，请刷新后再继续。' + error.message });
          return result;
        }
        if (version === generation && settings.getSnapshot().sessionId === expectedId) emit({ data, saving: false, treeSaving: false, treeResult: result ?? { empty: true },
          editorText: result?.editorText ?? '', error: result?.cancelled ? '扩展已取消导航。' : '' });
        return result;
      } catch (error) { if (version === generation) emit({ saving: false, treeSaving: false, error: error.message }); throw error; }
      finally { if (forkController?.signal === signal) forkController = undefined; }
    },
    async submitTreeText(text, expectedId = state.sessionId) {
      if (disposed) throw Error('Pi 分支视图已关闭。');
      requirePi(settings, expectedId, true);
      if (!text.trim() || state.saving || state.loading) throw Error('请输入要继续的内容并等待读写完成。');
      const version = ++generation;
      const owns = () => !disposed && version === generation && settings.getSnapshot().sessionId === expectedId;
      emit({ saving: true, error: '' });
      try {
        return await sessions.using(expectedId, { source: 'omaa-pi-tree' }, async reference => {
          const { session } = await reference.ready;
          if (!owns()) throw Error('会话已切换，历史输入未发送。');
          requirePi(settings, expectedId, true);
          if (session.getSnapshot().running) throw Error('会话已经开始运行。');
          const submission = session.beginSubmission({ mode: 'queue', text, attachments: [] });
          try { const result = await session.prompt([{ type: 'text', text }], 'queue', undefined, submission.requestId);
            if (!result.ok || result.value?.accepted !== true) throw Error(result.error?.message || '宿主未接受输入。');
            if (owns()) emit({ editorText: '' }); return result;
          } catch (error) { submission.abandon(); throw error; }
        });
      } finally { if (owns()) emit({ saving: false }); }
    },
    async fork({ atSeq, withSummary = false } = {}, expectedId = state.sessionId) {
      if (disposed) throw Error('Pi 分支视图已关闭。');
      requirePi(settings, expectedId, true);
      if (state.result?.sessionId) throw new Error('分支已创建，请先打开该分支或刷新列表。');
      if (state.result?.forkOutcome === 'unknown') throw Error('上次分支创建结果未知，请先检查原生会话列表，勿重复创建。');
      if (state.sessionId !== expectedId || state.loading || state.saving || !state.data?.canFork) throw new Error('当前回合尚不能分叉，请刷新或等待运行结束。');
      if (atSeq !== undefined && !state.data.points.some(point => point.seq === atSeq)) throw new Error('所选回合已不可用，请刷新。');
      const version = ++generation, head = state.data.head;
      forkController = new AbortController();
      const signal = forkController.signal;
      let acknowledged;
      emit({ saving: true, error: '' });
      try {
        const result = await api(expectedId, { head, ...(atSeq === undefined ? {} : { atSeq }), withSummary: Boolean(withSummary) }, signal);
        acknowledged = result;
        if (version !== generation || settings.getSnapshot().sessionId !== expectedId) return result;
        emit({ result });
        if (result.partial || result.interrupted || !result.sessionId || result.forkConfirmed === false) {
          emit({ saving: false, error: result.message || '分支结果未完整确认，请检查已有分支，勿重复创建。',
            ...(result.forkOutcome === 'unknown' ? { data: { ...state.data, canFork: false } } : {}) });
          return result;
        }
        try { await sessions.refresh(); }
        catch (error) {
          if (version === generation && settings.getSnapshot().sessionId === expectedId) emit({ saving: false,
            error: `分支已创建，列表刷新失败：${error.message}。可直接打开该分支或刷新列表。` });
          return result;
        }
        if (version !== generation || settings.getSnapshot().sessionId !== expectedId) return result;
        emit({ saving: false, result }); uiWorkspace.openSession(result.sessionId);
        return result;
      } catch (error) {
        if (version === generation && settings.getSnapshot().sessionId === expectedId) emit({ saving: false, error: error.message,
          ...(acknowledged ? { result: acknowledged } : !error.replyReceived ? { result: { parentSessionId: expectedId, forkConfirmed: false, forkOutcome: 'unknown', partial: true,
            message: '分支请求未获确认，请检查原生会话列表，勿重复创建。' }, data: { ...state.data, canFork: false } } : {}) });
        throw error;
      } finally { if (forkController?.signal === signal) forkController = undefined; }
    },
    dispose() { if (disposed) return; disposed = true; readController?.abort(); forkController?.abort(); ++generation; off(); listeners.clear(); },
  };
}
