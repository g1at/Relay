'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createMonitorOutputObserver } = require('./live-monitor-output-observer');
const { finished } = require('../app/background-turn-history');

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

// Matches the SDK's projects directory name, including its suffix for long paths.
function projectDirectory(cwd) {
  const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  if (slug.length <= 200) return slug;
  let hash = 0;
  for (let i = 0; i < cwd.length; i++) hash = (Math.imul(31, hash) + cwd.charCodeAt(i)) | 0;
  return slug.slice(0, 200) + '-' + Math.abs(hash).toString(36);
}

// Older Relay turns already persisted their SDK tool IDs and final message
// UUID. An Activity row alone is not an ownership record. Reconcile only
// completed turns having both, within their pinned SDK project and session.
function createMonitorHistoryRecovery({ configDir, update, openReader = createMonitorOutputObserver }) {
  const seen = new Map(), pending = new Map();
  async function recover(record) {
    if (!record?.id || !Array.isArray(record.turns)) return;
    const projects = path.resolve(configDir(), 'projects');
    const sessions = new Map();
    let recovered = false;
    for (const turn of record.turns) {
      const scope = turn?.sdkSessionContext;
      if (!uuid.test(turn?.runId) || turn.forkedFromRunId || !uuid.test(scope?.sessionId) || !uuid.test(turn.sdkLastMessageUuid)
          || !finished(turn) || !Array.isArray(turn.sdkToolUseIds) || !Array.isArray(turn.activity?.items)
          || typeof scope.configDir !== 'string' || path.resolve(scope.configDir, 'projects') !== projects
          || typeof scope.cwd !== 'string') continue;
      const owned = new Set(turn.sdkToolUseIds);
      const tasks = turn.activity.items.filter(item => item && item.taskId && owned.has(item.toolUseId) && !item.ambient && !item.subagentType)
        .map(item => ({ runId: turn.runId, taskId: item.taskId, toolUseId: item.toolUseId, generation: item.sdkTaskRunId,
          isMonitor: item.toolName === 'Monitor' || ['monitor', 'local_monitor'].includes(item.taskType) }));
      if (!tasks.some(task => task.isMonitor)) continue;
      const dir = projectDirectory(scope.cwd);
      if (!dir) continue;
      const file = path.join(projects, dir, `${scope.sessionId}.jsonl`);
      if (!sessions.has(file)) sessions.set(file, { sessionId: scope.sessionId, turns: [] });
      sessions.get(file).turns.push({ runId: turn.runId, boundary: turn.sdkLastMessageUuid, tasks });
    }
    for (const [file, group] of sessions) {
      let stat;
      try {
        const directory = await fs.realpath(path.dirname(file));
        if (path.dirname(directory) !== await fs.realpath(projects)) continue;
        stat = await fs.lstat(file);
        if (!stat.isFile()) continue;
      } catch (_) { continue; }
      const key = JSON.stringify([record.id, file]);
      const stamp = JSON.stringify([stat.size, stat.mtimeMs, group.turns]);
      if (seen.get(key) === stamp) continue;
      const reader = openReader({ sessionId: group.sessionId, transcriptPath: file, historical: true,
        onOutput: patch => { if (update({ conversationId: record.id, ...patch })) recovered = true; } });
      try {
        for (const turn of group.turns) {
          for (const task of turn.tasks) reader.track(task);
          reader.finish(turn.runId, { lastMessageUuid: turn.boundary });
        }
        await reader.refresh();
        seen.delete(key); seen.set(key, stamp);
        if (seen.size > 128) seen.delete(seen.keys().next().value);
      } finally { reader.close(); }
    }
    return recovered;
  }
  return record => {
    if (!record?.id) return Promise.resolve();
    if (!pending.has(record.id)) pending.set(record.id, recover(record).finally(() => pending.delete(record.id)));
    return pending.get(record.id);
  };
}

module.exports = { createMonitorHistoryRecovery };
