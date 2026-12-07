'use strict';

// Build changes before crossing Electron's context bridge. Passing a conversation
// to a preload helper would already clone all its turns on the renderer thread.
function createHistoryWrites(history) {
  async function save(conv, delta) {
    if (history.supportsDelta !== true || !conv.id) return history.save(conv);
    const result = await history.saveDelta({ id: conv.id, ...delta });
    if (!result || result.error || result.ok === false) {
      throw Object.assign(new Error(result?.error || '无法保存对话更新'), { code: result?.code });
    }
    if (result.historyRevision && conv.historyRevision === result.previousRevision
        && conv.historyTailRevision === result.previousTailRevision) {
      conv.historyRevision = result.historyRevision;
      conv.historyTailRevision = result.historyTailRevision;
    }
    return result;
  }

  async function append(conv, index, before) {
    const fields = {}, unset = [];
    // The shallow snapshot retains the turn array by reference. Only changed
    // metadata is inspected, including small value objects like workingDir.
    for (const key of Object.keys(conv)) {
      if (key === 'turns' || before[key] === conv[key]) continue;
      if (typeof conv[key] === 'object' && JSON.stringify(before[key]) === JSON.stringify(conv[key])) continue;
      fields[key] = conv[key];
    }
    for (const key of Object.keys(before)) if (!Object.hasOwn(conv, key)) unset.push(key);
    try {
      return await save(conv, { baseTurnCount: index, turnCount: index + 1, fields, unset, turns: [{ index, turn: conv.turns[index] }] });
    } catch (error) {
      // A retry must still send route changes from the rejected append.
      // Preserve any newer selection made while the IPC request was pending.
      for (const key of Object.keys(fields)) {
        if (conv[key] !== fields[key]) continue;
        if (Object.hasOwn(before, key)) conv[key] = before[key]; else delete conv[key];
      }
      for (const key of unset) if (!Object.hasOwn(conv, key)) conv[key] = before[key];
      throw error;
    }
  }

  function patchTurn(conv, index, previous, fields, unset = [], metadata = {}) {
    const { runId: expectedRunId, ts: expectedTs } = previous;
    if (!expectedRunId && !expectedTs) {
      if (!conv.historyRevision) return history.save(conv);
      return save(conv, { baseTurnCount: conv.turns.length, fields: metadata,
        knownRevision: conv.historyRevision, knownTailRevision: conv.historyTailRevision, turns: [{ index, fields, unset }] });
    }
    return save(conv, { baseTurnCount: conv.turns.length, fields: metadata,
      turns: [{ index, expectedRunId, expectedTs, fields, unset }] });
  }

  async function generatedTitle(conv, title) {
    if (history.supportsDelta === true) {
      const result = await save(conv, { fields: { title, titleGenerated: true }, ifNotTitleManual: true });
      return result.applied !== false;
    }
    const fresh = await history.load(conv.id);
    if (!fresh || fresh.titleManual) return false;
    fresh.title = title;
    fresh.titleGenerated = true;
    await history.save(fresh);
    return true;
  }

  return { save, append, patchTurn, generatedTitle };
}

if (typeof module !== 'undefined' && module.exports) module.exports = createHistoryWrites;
else window.RelayHistoryWrites = createHistoryWrites(window.api.history);
