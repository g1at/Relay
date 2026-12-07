'use strict';

const fs = require('fs');

function normalizeCreationComposer(value) {
  const invalid = () => Object.assign(new Error('创作模型或参数格式无效'), { code: 'INVALID_CREATION_COMPOSER' });
  const object = item => item !== null && typeof item === 'object' && !Array.isArray(item)
    && Object.prototype.toString.call(item) === '[object Object]';
  if (!object(value) || Object.keys(value).some(key => !['model', 'parameters'].includes(key))
    || typeof value.model !== 'string' || !value.model.trim() || value.model.length > 1024
    || /[\u0000-\u001f\u007f]/.test(value.model) || !object(value.parameters)) throw invalid();
  const entries = Object.entries(value.parameters);
  if (entries.length > 128) throw invalid();
  const excluded = new Set(['key', 'apikey', 'authorization', 'auth', 'token', 'accesstoken', 'refreshtoken',
    'secret', 'password', 'credential', 'credentials', 'cookie', 'ref', 'refs', 'reference', 'references',
    'refpaths', 'referencepaths', 'image', 'images', 'imageurl', 'imageurls', 'videourl', 'audiourl', 'dataurl', 'base64']);
  const parameters = {};
  for (const [key, item] of entries) {
    if (!key || key.length > 128 || /[\u0000-\u001f\u007f]/.test(key)
      || ['__proto__', 'prototype', 'constructor'].includes(key)
      || excluded.has(key.replace(/[-_]/g, '').toLowerCase())) throw invalid();
    if (item !== null && typeof item !== 'string' && typeof item !== 'boolean' && typeof item !== 'number') throw invalid();
    if (typeof item === 'number' && !Number.isFinite(item)) throw invalid();
    if (typeof item === 'string' && (item.length > 4096 || /^\s*data:/i.test(item))) throw invalid();
    parameters[key] = item;
  }
  const normalized = { model: value.model.trim(), parameters };
  if (JSON.stringify(normalized).length > 32768) throw invalid();
  return normalized;
}

// Disk access, project projection and native title sync remain separate services.
function registerHistoryIpc({
  ipcMain, history, projects, nativeHistory, isMiniChatActive,
  saveConversation, deleteConversation, genId, protectSdkMetadata, assertConversationAvailable = () => {}, searchService = null,
  hydrateConversation = value => value, completionState = null,
  preparePresentation = protectSdkMetadata, persistTurnChanges = (record, commit) => commit(record),
  isHistoryWriter = () => true,
}) {
  const { readHistoryIndex, loadConversation, convFilePath } = history;
  function editMetadata(id, edit) {
    try {
      return history.withTurnChanges(id, () => false, edit);
    } catch (error) {
      if (error.code === 'CONVERSATION_NOT_FOUND') return { ok: false, code: error.code, error: error.message };
      throw error;
    }
  }
  // Completion acknowledgements never rewrite conversation content or activity dates.
  ipcMain.handle('history:completionSnapshot', () => completionState?.snapshot() || { revision: 0, items: [] });
  ipcMain.handle('history:markCompletionRead', (_event, input) => completionState
    ? completionState.markRead(input?.id, input?.runId)
    : { ok: false, changed: false, code: 'COMPLETION_STATE_UNAVAILABLE', revision: 0, items: [] });
  ipcMain.handle('history:list', () => {
    projects.initialize();
    // 列表只读索引,零正文 IO(v2 目录式存储的核心收益)
    return readHistoryIndex().map(m => ({
      id: m.id,
      title: m.title,
      sessionId: m.sessionId,
      projectId: projects.getStore().binding(m.id) || null,
      updatedAt: m.updatedAt,
      turnCount: m.turnCount || 0,
      kind: m.kind || 'chat',   // 'chat'=普通对话 / 'create'=AI 创作,前端据此切换视图与图标
      mode: m.mode || 'plain',  // 'plain'=普通 / 'agent'=Agent 对话,前端据此选图标
      fromScheduled: m.fromScheduled || null,  // 定时任务产出的会话,前端用时钟图标
      pinned: !!m.pinned,       // 置顶标记:列表里排在最前
    })).sort((a, b) => {
      // 置顶优先;同组内按更新时间倒序
      if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
      return (b.updatedAt || '').localeCompare(a.updatedAt || '');
    });
  });

  // 置顶/取消置顶一条会话。只改 pinned 标记,不动 updatedAt(避免影响"最近更新"语义)。
  //   pinned 写进正文而非只改索引 —— 索引可由正文完整重建,这个不变量不能破。
  ipcMain.handle('history:setPinned', (_e, { id, pinned } = {}) => {
    return editMetadata(id, (record, old, commit) => {
      record.pinned = !!pinned;
      commit(record);
      return { ok: true, pinned: record.pinned };
    });
  });

  // IPC: 手动重命名会话。仿 setPinned:只改字段、不刷 updatedAt(重命名不该把会话顶到列表最前)。
  //   titleManual 标记「用户手动起的名」——渲染层的 AI 摘要标题回写前会检查它,防止覆盖手动命名。
  //   返回 c.title(saveConversation 收口后的值,可能被截到 64 视觉宽),渲染层以它回显。
  ipcMain.handle('history:rename', (_e, { id, title } = {}) => {
    const t = String(title || '').trim();
    if (!t) return { ok: false };
    const result = editMetadata(id, (record, old, commit) => {
      Object.assign(record, { title: t, titleGenerated: true, titleManual: true });
      preparePresentation(record, old);
      commit(record);
      return { ok: true, title: record.title, syncNative: !!record.sdkSessionContext };
    });
    if (!result.ok) return result;
    if (result.syncNative) {
      void nativeHistory.getManagement().rename(id, result.title).then(() => 'synced', () => 'pending')
        .then(status => editMetadata(id, (latest, old, commit) => {
          if (latest.title !== result.title) return;
          latest.sdkTitleSync = status;
          commit(latest);
        })).catch(error => console.warn('[history] 原生标题同步状态保存失败', error.code || error.name));
    }
    return { ok: true, title: result.title };
  });

  ipcMain.handle('history:load', async (_e, id) => projects.projectConversation(await hydrateConversation((history.loadForRenderer || loadConversation)(id))));
  ipcMain.handle('history:loadPage', async (_event, id, options) => {
    const record = await history.loadPageForRenderer(id, options || {});
    if (!record?.historyPage) return projects.projectConversation(await hydrateConversation(record));
    // Keep every turn identity for ownership checks during journal recovery.
    // A recovered journal can return a newly committed full record; reread
    // the page at that revision before exposing it to the renderer.
    const hydrated = await hydrateConversation(record);
    if (!hydrated) return null;
    if (!hydrated.historyPage) {
      return projects.projectConversation(await history.loadPageForRenderer(id, options || {}));
    }
    return projects.projectConversation(hydrated);
  });

  ipcMain.handle('history:updateCreationComposer', (_e, input) => {
    try {
      const id = input?.id;
      if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(id) || id.toLowerCase() === 'index') {
        return { ok: false, code: 'INVALID_CONVERSATION_ID', error: '会话标识无效' };
      }
      assertConversationAvailable(id);
      const mediaComposer = normalizeCreationComposer(input?.mediaComposer);
      return editMetadata(id, (record, old, commit) => {
        if (record.kind !== 'create') return { ok: false, code: 'NOT_CREATION_CONVERSATION', error: '只能更新创作会话的模型和参数' };
        record.mediaComposer = mediaComposer;
        if (commit(record) === false) throw new Error('创作设置保存失败');
        return { ok: true, id, mediaComposer: normalizeCreationComposer(mediaComposer) };
      });
    } catch (error) {
      return { ok: false, code: error.code || 'CREATION_COMPOSER_SAVE_FAILED',
        error: error.code ? error.message : '创作设置保存失败，请重试' };
    }
  });

  ipcMain.handle('history:save', (_e, conv) => {
    try { if (conv?.id) assertConversationAvailable(conv.id); }
    catch (error) { return { ok: false, code: error.code, error: error.message }; }
    if (isMiniChatActive(conv.id)) {
      return { error: '这个对话正在快捷小窗中运行，请在小窗中继续补充要求。', code: 'MINI_TURN_ACTIVE' };
    }
    if (conv.turns?.some(turn => turn?.$historyStub) || conv.historyPage && (conv.historyPage.start !== 0
      || conv.historyPage.end !== conv.historyPage.total || conv.historyPage.total !== conv.turns?.length)) {
      return { ok: false, code: 'HISTORY_PARTIAL_RECORD', error: '请先读取完整对话再整份保存' };
    }
    delete conv.historyPage;
    const knownRevision = conv.historyRevision, knownTailRevision = conv.historyTailRevision;
    delete conv.historyRevision; delete conv.historyTailRevision; delete conv.$relayHistory;
    const now = new Date().toISOString();
    if (!conv.id) conv.id = genId();
    if (!conv.createdAt) conv.createdAt = now;
    conv.updatedAt = now;
    // 置顶由专用 setPinned 入口维护；运行中旧快照整存不能撤销最新的置顶操作。
    // 正文是权威来源，避免索引暂未同步时读回旧标记；新记录保留初始化值。
    const existing = fs.existsSync(convFilePath(conv.id)) ? loadConversation(conv.id) : null;
    if (existing) {
      const current = knownRevision && history.revisionFor?.(conv.id);
      if (current && (current.historyRevision !== knownRevision || current.historyTailRevision !== knownTailRevision)
          || (existing.turns || []).some((prior, i) => {
            const next = conv.turns?.[i];
            return !next || prior?.runId && prior.runId !== next.runId || prior?.ts && prior.ts !== next.ts
              || !knownRevision && regressesOutcome(prior, next);
          })) return { ok: false, code: 'HISTORY_DELTA_CONFLICT', error: '对话已发生变化，请重新打开后重试。' };
      if (existing.titleManual) {
        conv.title = existing.title; conv.titleManual = true; conv.titleGenerated = existing.titleGenerated;
      }
      conv.pinned = !!existing.pinned;
      // Composer changes have their own metadata-only entry point. Old result
      // writers must not restore the model or parameters captured at submission.
      if (Object.prototype.hasOwnProperty.call(existing, 'mediaComposer')) {
        conv.mediaComposer = JSON.parse(JSON.stringify(existing.mediaComposer));
      } else delete conv.mediaComposer;
    } else if (Object.prototype.hasOwnProperty.call(conv, 'mediaComposer')) {
      try {
        if (conv.kind !== 'create') return { ok: false, code: 'NOT_CREATION_CONVERSATION', error: '只能更新创作会话的模型和参数' };
        conv.mediaComposer = normalizeCreationComposer(conv.mediaComposer);
      } catch (error) { return { ok: false, code: error.code, error: error.message }; }
    }
    protectSdkMetadata(conv, existing);
    conv = projects.projectConversation(conv);
    if (saveConversation(conv) === false) return { ok: false, code: 'HISTORY_SAVE_FAILED', error: '会话暂不可写' };
    return { ...ack(conv), ...history.revisionFor?.(conv.id) };
  });

  const terminal = new Set(['complete', 'completed', 'succeeded', 'success', 'failed', 'error',
    'paused', 'interrupted', 'aborted', 'canceled', 'cancelled']);
  function settled(turn) {
    return !!(turn && (terminal.has(turn.status) || terminal.has(turn.output?.status) || turn.assistant || turn.resultPaths?.length));
  }
  function regressesOutcome(previous, next) {
    if (!settled(previous)) return false;
    return !!(previous.assistant && previous.assistant !== next.assistant
      || terminal.has(previous.status) && previous.status !== next.status
      || previous.resultPaths?.some(item => !next.resultPaths?.includes(item)));
  }
  function ack(conv) {
    return { id: conv.id, updatedAt: conv.updatedAt, projectId: conv.projectId || null,
      permissionMode: conv.permissionMode, permissionRevision: conv.permissionRevision,
      permissionLegacyPlan: conv.permissionLegacyPlan, executionMode: conv.executionMode };
  }

  const presentationFields = new Set(['sessionId', 'model', 'effort', 'sessionModel', 'workingDir', 'title',
    'sessionProviderId', 'sessionProviderRevision', 'sessionRouteTier', 'sessionAgentEnvironment', 'projectId',
    'executionMode', 'paused', 'carryContextOnNextTurn', 'skillReviewThroughTurn', 'lastSkillReviewReason',
    'titleGenerated', 'terminalWorkspaceOnly']);
  function conflict() {
    throw Object.assign(new Error('对话已发生变化，请重新打开后重试。'), { code: 'HISTORY_DELTA_CONFLICT' });
  }
  function patch(target, fields, unset, allowed) {
    for (const key of [...Object.keys(fields || {}), ...(unset || [])]) {
      if (['__proto__', 'constructor', 'prototype'].includes(key) || allowed && !allowed.has(key)) conflict();
    }
    Object.assign(target, fields);
    for (const key of unset || []) delete target[key];
  }
  ipcMain.handle('history:saveDelta', (event, input = {}) => {
    try {
      if (!isHistoryWriter(event)) return { ok: false, code: 'FORBIDDEN', error: '无权修改会话历史' };
      const { id, turns = [] } = input;
      if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(id) || id.toLowerCase() === 'index') conflict();
      assertConversationAvailable(id);
      if (isMiniChatActive(id)) return { code: 'MINI_TURN_ACTIVE', error: '这个对话正在快捷小窗中运行，请在小窗中继续补充要求。' };
      if (!Array.isArray(turns)) conflict();
      const indexes = new Set(turns.map(change => change?.index));
      if (indexes.size !== turns.length || [...indexes].some(index => !Number.isSafeInteger(index) || index < 0)) conflict();
      return history.withTurnChanges(id, (_, i) => indexes.has(i), (draft, old, commit, revision, tailRevision) => {
        if (input.ifNotTitleManual && old.titleManual) return { ...ack(old), applied: false };
        for (const [key, value] of Object.entries(input.expectedFields || {})) {
          if (!presentationFields.has(key) || JSON.stringify(old[key] ?? null) !== JSON.stringify(value ?? null)) conflict();
        }
        patch(draft, input.fields, input.unset, presentationFields);
        if (input.clearPausedRunId && draft.paused?.runId === input.clearPausedRunId) delete draft.paused;
        if (input.clearCarryContextReason && draft.carryContextOnNextTurn === input.clearCarryContextReason) delete draft.carryContextOnNextTurn;
        for (const change of turns) {
          if (change?.turn?.$historyStub || change?.fields?.$historyStub !== undefined) conflict();
          if (Object.hasOwn(change, 'turn') && (!change.turn || typeof change.turn !== 'object' || Array.isArray(change.turn))) conflict();
          const index = change.index;
          if (change.remove || index >= old.turns.length) {
            if (input.baseTurnCount !== old.turns.length) conflict();
          }
          if (index === draft.turns.length && !change.remove && change.turn) {
            if (change.expectedRunId || change.expectedTs || change.turn.runId && draft.turns.some(t => t?.runId === change.turn.runId)) conflict();
            draft.turns.push(change.turn);
            continue;
          }
          const prior = old.turns[index];
          // Some early creation turns have neither identity field. Require the
          // exact version opened by this renderer before binding a run by index.
          const versionedLegacy = prior && !prior.ts && !prior.runId && !change.remove
            && input.baseTurnCount === old.turns.length && typeof revision === 'string'
            && input.knownRevision === revision && input.knownTailRevision === tailRevision;
          if (!prior || !change.expectedTs && !change.expectedRunId && !versionedLegacy
            || change.expectedTs && change.expectedTs !== prior.ts || change.expectedRunId && change.expectedRunId !== prior.runId) conflict();
          if (change.remove === true) {
            if (index !== draft.turns.length - 1 || settled(prior)) conflict();
            draft.turns.pop();
          } else {
            if (change.turn) draft.turns[index] = change.turn;
            else patch(draft.turns[index], change.fields, change.unset);
            const next = draft.turns[index];
            if (regressesOutcome(prior, next) || prior.ts !== next.ts || prior.runId && prior.runId !== next.runId
              || !prior.runId && next.runId && draft.turns.some((item, i) => i !== index && item?.runId === next.runId)) conflict();
          }
        }
        if (input.turnCount !== undefined && input.turnCount !== draft.turns.length) conflict();
        draft.updatedAt = new Date().toISOString();
        const record = projects.projectConversation(draft);
        preparePresentation(record, old);
        if (persistTurnChanges(record, commit) === false) conflict();
        return { ...ack(record), applied: true };
      });
    } catch (error) {
      return { ok: false, error: error.message, code: error.code || 'HISTORY_SAVE_FAILED' };
    }
  });

  ipcMain.handle('history:delete', async (_e, id) => {
    try { return await deleteConversation(id) || { ok: true }; }
    catch (error) { return { ok: false, code: error.code || 'CONVERSATION_DELETE_FAILED', error: error.message }; }
  });

  let search = searchService;
  const senders = new WeakMap();
  const clientId = (event, prefix = '') => {
    const sender = event?.sender;
    const id = prefix + (sender?.id == null ? 'default' : String(sender.id));
    if (sender && typeof sender.once === 'function') {
      if (!senders.has(sender)) {
        const clients = new Set();
        senders.set(sender, clients);
        sender.once('destroyed', () => { for (const client of clients) search?.cancel(client); });
      }
      senders.get(sender).add(id);
    }
    return id;
  };
  const getSearch = () => search ||= new (require('./history-search-client').HistorySearchClient)({ historyDir: history.getHistoryDir() });
  let references;
  const getReferences = () => references ||= require('./history-references').createHistoryReferences({
    history, projects, assertConversationAvailable, getSearch, cancelSearch: id => search?.cancel(id),
  });
  function referenceHandler(method, handler) {
    ipcMain.handle('history:reference' + method, (event, input) => {
      if (!isHistoryWriter(event)) throw new Error('无权读取引用对话。');
      return handler(input, event);
    });
  }
  referenceHandler('List', (input, event) => getReferences().list(input, clientId(event, 'reference:')));
  referenceHandler('Page', input => getReferences().page(input));
  referenceHandler('Snapshot', input => getReferences().snapshot(input));
  const readReference = (reference, options) => getReferences().readRecords(reference, options);
  referenceHandler('Read', input => readReference(input?.reference, input));
  referenceHandler('Cancel', (_input, event) => search?.cancel(clientId(event, 'reference:')) || false);
  ipcMain.handle('history:search', async (event, { query, limit, offset } = {}) => {
    const source = clientId(event);
    try {
      const result = await getSearch().search(query, limit, source, ...(offset === undefined ? [] : [offset]));
      if (!result.ok || result.canceled) return result;
      // A deletion can start while the worker is searching. Its durable
      // admission barrier also excludes the result from this late reply.
      return { ...result, items: result.items.filter(item => {
        try { assertConversationAvailable(item.id); return true; } catch (error) {
          if (['CONVERSATION_DELETED', 'CONVERSATION_DELETING', 'INVALID_CONVERSATION_ID'].includes(error.code)) return false;
          throw error;
        }
      }) };
    } catch (_) { return { ok: false, items: [], code: 'HISTORY_SEARCH_FAILED', error: '搜索暂时不可用，请重试。' }; }
  });
  ipcMain.handle('history:search:cancel', event => ({ ok: true, canceled: search?.cancel(clientId(event)) || false }));
  return { close: () => search?.close(), readReference,
    searchReference: (reference, options) => getReferences().searchRecords(reference, options) };



}

module.exports = { registerHistoryIpc };
