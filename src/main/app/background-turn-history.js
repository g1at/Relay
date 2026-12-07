'use strict';

const { matchingTurn } = require('./turn-delivery-service');
const { outcomeKeys } = require('./conversation-mutations');

const terminal = new Set(['complete', 'completed', 'succeeded', 'success', 'error', 'failed',
  'canceled', 'cancelled', 'aborted', 'paused', 'interrupted']);
const statusOrder = { running: 1, completed: 2, recycled: 3 };
const owned = ['backgroundActivity', 'backgroundOutput', 'pendingBackgroundUpdate', 'sdkSessionWritesLost'];

function finished(turn) {
  return terminal.has(turn?.status) || terminal.has(turn?.output?.status);
}

// Renderer saves may lag behind native updates. Only the persisted turn with
// the same identity owns these fields, including a receipt awaiting completion.
function protectBackgroundTurnHistory(record, saved) {
  const savedTurns = new Map();
  const memoryInstructions = new Map();
  if (record?.id && record.id === saved?.id) {
    for (const turn of saved.turns || []) {
      if (turn?.runId && turn.memoryInstruction) memoryInstructions.set(turn.runId, turn);
      if (turn?.runId && owned.some(key => Object.hasOwn(turn, key))) {
        savedTurns.set(turn.runId, turn);
      }
    }
  }
  for (const previous of savedTurns.values()) {
    if (matchingTurn(saved, previous.runId, previous.ts) !== previous || !matchingTurn(record, previous.runId, previous.ts)) {
      const error = new Error('历史快照缺少原始后台轮次，请重新打开对话后保存。');
      error.code = 'TURN_IDENTITY_MISMATCH';
      throw error;
    }
  }
  for (const turn of record?.turns || []) {
    if (!turn || typeof turn !== 'object') continue;
    // Chat and Mini can save older presentation state after a host write or undo.
    const memoryTurn = memoryInstructions.get(turn.runId);
    if (turn.ts && memoryTurn?.ts === turn.ts) {
      turn.memoryInstruction = memoryTurn.memoryInstruction;
      memoryInstructions.delete(turn.runId);
    } else delete turn.memoryInstruction;
    const previous = savedTurns.get(turn.runId);
    const matches = turn.ts && previous?.ts === turn.ts;
    if (matches && finished(previous) && !finished(turn)) {
      for (const key of outcomeKeys) {
        if (Object.hasOwn(previous, key)) turn[key] = previous[key];
        else delete turn[key];
      }
    }
    for (const key of owned) {
      if (matches && Object.hasOwn(previous, key)) turn[key] = previous[key];
      else delete turn[key];
    }
  }
  if (memoryInstructions.size) {
    const error = new Error('历史快照缺少原始记忆轮次，请重新打开对话后保存。');
    error.code = 'TURN_IDENTITY_MISMATCH';
    throw error;
  }
}

function createBackgroundTurnHistory({ load, persist, edit = (id, select, action) => action(load(id), persist), canWrite = () => true, emit = () => {} }) {
  // Native task status is immediately visible. Follow-up text belongs after
  // the foreground reply, which the renderer may still be committing.
  function save(record, write = persist) {
    const changed = [];
    for (const turn of record?.turns || []) {
      const receipt = turn?.pendingBackgroundUpdate;
      if (!receipt) continue;
      // A history fork copies older turns under fresh run IDs.
      if (receipt.conversationId !== record.id || receipt.runId !== turn.runId || receipt.turnTs !== turn.ts) {
        delete turn.pendingBackgroundUpdate;
        continue;
      }
      if (!turn.ts || matchingTurn(record, turn.runId, turn.ts) !== turn) continue;
      const terminalTurn = finished(turn);
      const status = receipt.backgroundActivity;
      const visibleOutput = terminalTurn && receipt.backgroundOutput?.length;
      if (status) {
        turn.backgroundActivity = status;
        delete receipt.backgroundActivity;
      }
      if (visibleOutput) turn.backgroundOutput = receipt.backgroundOutput;
      if (terminalTurn || !receipt.backgroundOutput?.length) delete turn.pendingBackgroundUpdate;
      if (status || visibleOutput) changed.push({ conversationId: record.id, runId: turn.runId, turnTs: turn.ts,
        backgroundActivity: turn.backgroundActivity, backgroundOutput: turn.backgroundOutput || [],
        ...(!terminalTurn ? { foregroundActive: true } : {}) });
    }
    const result = write(record);
    if (result !== false) for (const snapshot of changed) emit(snapshot);
    return result;
  }

  function update(change = {}) {
    const { conversationId, runId } = change;
    if (!conversationId || !runId || !canWrite(conversationId)) return false;
    return edit(conversationId, turn => turn?.runId === runId,
      (record, write) => applyUpdate(record, write, change)) === true;
  }

  function applyUpdate(record, write, { conversationId, runId, turnTs, status, reason, text, messageId }) {
    if (record?.id !== conversationId) return false;
    const matches = (record.turns || []).filter(turn => turn?.runId === runId);
    if (matches.length !== 1 || !matches[0].ts || turnTs && matches[0].ts !== turnTs) return false;
    const turn = matches[0], pending = turn.pendingBackgroundUpdate;
    const oldActivity = pending?.backgroundActivity || turn.backgroundActivity;
    const oldOutput = pending?.backgroundOutput || turn.backgroundOutput;
    let activity = oldActivity, output = oldOutput;
    const sealed = finished(turn) || activity?.status === 'recycled';
    if (Object.hasOwn(statusOrder, status) && (!sealed || statusOrder[status] >= (statusOrder[activity?.status] || 0))) {
      const detail = typeof reason === 'string' && reason.trim() ? reason.trim() : undefined;
      if (activity?.status !== status || detail && detail !== activity?.reason) {
        activity = detail ? { status, reason: detail } : { status };
      }
    }
    if (typeof text === 'string' && text.trim() && typeof messageId === 'string' && messageId.trim()
      && !output?.some(block => block.id === messageId)) {
      output = [...(output || []), { id: messageId, text }];
    }
    if (activity === oldActivity && output === oldOutput) return false;
    turn.pendingBackgroundUpdate = { conversationId, runId, turnTs: turn.ts,
      backgroundActivity: activity !== turn.backgroundActivity ? activity : undefined,
      backgroundOutput: output !== turn.backgroundOutput ? output : undefined };
    return save(record, write) !== false;
  }

  // A query can outlive its run and /clear can change its native session ID.
  // Only turns observed on that particular query may receive its exit warning.
  function recordSessionWritesLost(conversationId, event, owners) {
    if (!owners?.size || !canWrite(conversationId) || !Array.isArray(event.lost)) return;
    const transcriptIds = event.lost.includes('transcript')
      ? [...new Set(Array.isArray(event.transcript_session_ids) ? event.transcript_session_ids : [event.session_id])] : [];
    const configRun = event.lost.includes('global_config') ? owners.get(event.session_id) : null;
    const affectedRuns = new Set(transcriptIds.map(id => owners.get(id)).filter(Boolean));
    if (configRun) affectedRuns.add(configRun);
    if (!affectedRuns.size) return;
    return edit(conversationId, turn => affectedRuns.has(turn?.runId), (record, write) => {
      if (record?.id !== conversationId) return;
      saveWriteWarnings(record, write, event, owners, transcriptIds, configRun, affectedRuns);
    });
  }

  function saveWriteWarnings(record, write, event, owners, transcriptIds, configRun, affectedRuns) {
    const updates = [];
    for (const runId of affectedRuns) {
      const matches = record.turns?.filter(turn => turn.runId === runId);
      if (matches?.length !== 1 || !matches[0].ts) continue;
      const turn = matches[0];
      if (turn.sdkSessionWritesLost && turn.sdkSessionWritesLost.uuid === event.uuid) continue;
      const affectedIds = transcriptIds.filter(id => owners.get(id) === runId);
      const lost = [];
      if (affectedIds.length) lost.push('transcript');
      if (runId === configRun) lost.push('global_config');
      const warning = { type: 'system', subtype: 'session_writes_lost', uuid: event.uuid,
        session_id: event.session_id, error_code: event.error_code, lost,
        ...(affectedIds.length ? { transcript_session_ids: affectedIds } : {}) };
      turn.sdkSessionWritesLost = warning;
      updates.push({ conversationId: record.id, runId, turnTs: turn.ts, sdkSessionWritesLost: warning });
    }
    if (!updates.length) return;
    // Relay's own history may be on the full volume too. The open window
    // should still learn that the native transcript or config was lost.
    try { write(record); } finally { for (const update of updates) emit(update); }
  }

  return { update, recordSessionWritesLost, persist: save };
}

module.exports = { createBackgroundTurnHistory, protectBackgroundTurnHistory, finished };
