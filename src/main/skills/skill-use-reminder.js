'use strict';

const { randomUUID, createHash } = require('node:crypto');

function sameTask(left, right) {
  return !!left?.conversationId && !!left.runId && left.conversationId === right?.conversationId && left.runId === right?.runId;
}

// Delivery names a specific committed draft and the task that produced the event.
// Skills merely mentioned, selected or invoked do not initiate a search.
async function findCompletedSkillSuggestion(service, { id, conversationId, runId } = {}) {
  if (!id || !conversationId || !runId) return null;
  const ready = (await service.reconcileCandidates([id])).filter(item => item.status === 'draft' && item.canPublish
    && item.readiness === 'ready' && item.learning?.eligible && item.learning.rule?.trim()
    && item.learning.contexts?.some(context => sameTask(context, { conversationId, runId })));
  if (ready.length !== 1) return null;
  const draft = ready[0];
  const { rule, taskCount, contexts } = draft.learning;
  return {
    id: draft.id, skillName: draft.skillName, operation: draft.operation, fingerprint: draft.fingerprint, rule,
    conversationId, runId, taskCount, contexts,
    receipt: createHash('sha256').update(JSON.stringify([draft.skillName, draft.learning.key || rule.trim()])).digest('hex'),
  };
}

// Only a foreground renderer that displayed a verified candidate receives a
// referent for a later “以后都这样做”. A generated/queued proposal is insufficient.
function createSkillPresentationReceipts() {
  const entries = new Map();
  return {
    issue(senderId, draft) {
      const token = randomUUID();
      entries.set(token, { senderId, draft, shown: false });
      if (entries.size > 128) entries.delete(entries.keys().next().value);
      return token;
    },
    present(senderId, token) {
      const entry = entries.get(token);
      if (!entry || entry.senderId !== senderId) return false;
      if ([...entries.values()].some(other => other !== entry && other.shown && sameTask(other.draft, entry.draft))) return false;
      entry.shown = true;
      return true;
    },
    shown(senderId, token) {
      const entry = entries.get(token);
      return entry?.shown && entry.senderId === senderId ? entry.draft : null;
    },
    dismiss(senderId, token) {
      if (entries.get(token)?.senderId === senderId) entries.delete(token);
    },
    last(conversationId, runId, senderId) {
      return [...entries.values()].find(entry => entry.shown && entry.senderId === senderId
        && sameTask(entry.draft, { conversationId, runId }))?.draft || null;
    },
  };
}

function refreshAfterSkillPublication(session, reason, reload) {
  // A new turn may start between the idle check and the worker's commit.
  if (reason === 'skill-use-published' && (session.busy || session.asyncAgentTracker?.size || session.backgroundTaskTracker?.size)) {
    session.reloadSkillCatalogOnNextTurn = true;
    return { deferred: true };
  }
  return reload(session);
}

module.exports = { findCompletedSkillSuggestion, createSkillPresentationReceipts, refreshAfterSkillPublication };
