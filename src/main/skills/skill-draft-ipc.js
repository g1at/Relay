'use strict';

const { createSkillPresentationReceipts, findCompletedSkillSuggestion } = require('./skill-use-reminder');

function registerSkillDraftIpc({
  ipcMain, getSkillDraftService, broadcastSkillDraftEvent,
  readSkillUsage, writeSkillUsage, getSkillMaintenanceHost, notifySkillUsageUpdated,
  reloadSkillsInLiveSessions, recordSkillActivity, skillPresentationReceipts = createSkillPresentationReceipts(), getExplicitSkillInstruction,
}) {

  async function skillDraftResult(fn, key = null) {
    try {
      if (!getSkillDraftService()) throw new Error('Skill 草稿服务不可用');
      const value = await fn();
      return key ? { ok: true, [key]: value } : { ok: true, data: value };
    } catch (e) {
      return { ok: false, error: e.message, code: e.code || null, details: e.details || null };
    }
  }

  ipcMain.handle('skillDrafts:list', (_e, filter = {}) => skillDraftResult(
    () => getSkillDraftService().list(filter), 'items',
  ));
  ipcMain.handle('skillDrafts:afterTurn', (event, reference) => skillDraftResult(async () => {
    const draft = await findCompletedSkillSuggestion(getSkillDraftService(), reference);
    return draft && { ...draft, token: skillPresentationReceipts.issue(event.sender.id, draft) };
  }, 'suggestion'));
  ipcMain.handle('skillDrafts:presented', (event, token) => ({
    ok: skillPresentationReceipts.present(event.sender.id, token),
  }));
  ipcMain.handle('skillDrafts:skipPresented', (event, token) => {
    skillPresentationReceipts.dismiss(event.sender.id, token);
    return { ok: true };
  });
  ipcMain.handle('skillDrafts:listSummaries', () => skillDraftResult(
    () => getSkillDraftService().listSummaries(), 'items',
  ));
  ipcMain.handle('skillDrafts:reviewCandidates', (_e, ids) => skillDraftResult(
    () => getSkillDraftService().reviewCandidates(ids), 'items',
  ));
  ipcMain.handle('skillDrafts:reconcileCandidates', (_e, ids) => skillDraftResult(
    () => getSkillDraftService().reconcileCandidates(ids), 'items',
  ));
  ipcMain.handle('skillDrafts:diff', (_e, id) => skillDraftResult(
    () => getSkillDraftService().diff(id), 'diff',
  ));
  ipcMain.handle('skillDrafts:validate', (_e, id) => skillDraftResult(
    () => getSkillDraftService().validate(id), 'validation',
  ));
  ipcMain.handle('skillDrafts:rebase', async (_e, { id, options } = {}) => {
    const result = await skillDraftResult(() => getSkillDraftService().rebaseDraft(id, options || {}), 'result');
    if (result.ok) broadcastSkillDraftEvent('skillDraft.rebased', { draftId: id, result: result.result });
    return result;
  });
  function onPublished(published) {
    if (published.alreadyApplied) {
      broadcastSkillDraftEvent('skillDraft.rebased', { draftId: published.draft.id, result: published });
      return;
    }
    const draft = published.draft;
    try {
      if (draft && draft.skillName) {
        const sidecar = readSkillUsage();
        const record = sidecar[draft.skillName] || {};
        record.state = 'active';
        record.archivedAt = null;
        if (!record.firstSeenAt) record.firstSeenAt = new Date().toISOString();
        record.lastPatchedAt = new Date().toISOString();
        if (!record.createdBy && draft.sourceRef && draft.sourceRef.type === 'conversation-review') {
          record.createdBy = 'agent';
        }
        sidecar[draft.skillName] = record;
        writeSkillUsage(sidecar);
        getSkillMaintenanceHost().recordPublished(published);
        notifySkillUsageUpdated({ reason: 'draft-published', skillName: draft.skillName });
      }
    } catch (e) { console.warn('[skill-draft] 更新技能生命周期失败: %s', e.message); }
    broadcastSkillDraftEvent('skillDraft.published', { draftId: draft.id, result: published });
  }

  ipcMain.handle('skillDrafts:resolveAndPublish', async (_e, { id, options } = {}) => {
    const result = await skillDraftResult(() => getSkillDraftService().resolveAndPublish(id, options, onPublished), 'result');
    if (result.ok && !result.result.alreadyApplied) result.liveReload = await reloadSkillsInLiveSessions('draft-published');
    return result;
  });

  ipcMain.handle('skills:rememberInstruction', async (_e, context = {}) => {
    const result = await skillDraftResult(async () => {
      // The renderer supplies identity only. The host reads the user's own
      // statement and its skill target from the completed conversation turn.
      const instruction = await getExplicitSkillInstruction(context, _e.sender?.id);
      if (!instruction) return { saved: false };
      const onSaved = published => {
        if (published.alreadySaved) return;
        onPublished(published);
        broadcastSkillDraftEvent('skillDraft.instructionSaved', {
          conversationId: instruction.conversationId, runId: instruction.runId, skillName: instruction.skillName,
          behaviorSummary: instruction.rule, versionId: published.history.id,
        });
      };
      const service = getSkillDraftService();
      const receipt = instruction.presented
        ? await service.publishPresentedInstruction(instruction.presented, onSaved)
        : await service.rememberInstruction(instruction, onSaved);
      return { saved: true, alreadySaved: !!receipt.alreadySaved };
    });
    if (!result.ok) return result;
    if (result.data.saved && !result.data.alreadySaved) await reloadSkillsInLiveSessions('skill-use-published');
    return { ok: true, ...result.data };
  });
  ipcMain.handle('skillDrafts:publishPresented', async (event, token) => {
    const draft = skillPresentationReceipts.shown(event.sender.id, token);
    if (!draft) return { ok: false, code: 'SKILL_SUGGESTION_CHANGED', error: '这条建议已过期，可在维护的改进记录中查看。' };
    const result = await skillDraftResult(() => getSkillDraftService().publishPresentedInstruction(draft, onPublished), 'result');
    if (result.ok) {
      skillPresentationReceipts.dismiss(event.sender.id, token);
      result.liveReload = await reloadSkillsInLiveSessions('skill-use-published');
    }
    return result;
  });
  ipcMain.handle('skillDrafts:publish', async (_e, id) => {
    const result = await skillDraftResult(() => getSkillDraftService().publish(id, onPublished), 'result');
    if (result.ok) result.liveReload = await reloadSkillsInLiveSessions('draft-published');
    return result;
  });
  ipcMain.handle('skillDrafts:reject', async (_e, { id, reason } = {}) => {
    const result = await skillDraftResult(() => getSkillDraftService().reject(id, reason), 'draft');
    if (result.ok) broadcastSkillDraftEvent('skillDraft.rejected', { draft: result.draft });
    return result;
  });
  ipcMain.handle('skillDrafts:restore', async (_e, id) => {
    const result = await skillDraftResult(() => getSkillDraftService().restore(id), 'draft');
    if (result.ok) broadcastSkillDraftEvent('skillDraft.restored', { draftId: id, draft: result.draft });
    return result;
  });
  ipcMain.handle('skillDrafts:history', (_e, skillName) => skillDraftResult(
    () => getSkillDraftService().listHistory(skillName), 'items',
  ));
  ipcMain.handle('skillDrafts:rollback', async (_e, { skillName, versionId, options } = {}) => {
    const result = await skillDraftResult(() => getSkillDraftService().rollback(skillName, versionId, options || {}, restored => {
      try {
        const sidecar = readSkillUsage();
        if (restored && restored.restored && restored.restored.exists) {
          const record = sidecar[skillName] || {};
          record.state = 'active';
          record.archivedAt = null;
          record.restoredAt = new Date().toISOString();
          sidecar[skillName] = record;
          recordSkillActivity(skillName, 'restored');
        } else {
          delete sidecar[skillName];
          getSkillMaintenanceHost().forget(skillName);
        }
        writeSkillUsage(sidecar);
        notifySkillUsageUpdated({ reason: 'history-rollback', skillName });
      } catch (e) { console.warn('[skill-draft] 回滚后生命周期同步失败: %s', e.message); }
      broadcastSkillDraftEvent('skillDraft.rolledBack', { skillName, versionId, result: restored });
    }), 'result');
    if (result.ok) result.liveReload = await reloadSkillsInLiveSessions('history-rollback');
    return result;
  });


}

module.exports = { registerSkillDraftIpc };
