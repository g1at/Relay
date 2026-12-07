'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_NODES = 2048;
const MAX_RUNS = 64;
const MAX_TASKS_PER_RUN = 128;
const MAX_OUTPUTS_PER_RUN = 512;
const CONTEXT_ATTACHMENTS = new Set(['hook_additional_context', 'task_reminder']);

// Only the SDK's session-task envelope carries provenance. IDs are read from
// its leading protocol fields, never from a summary, tool output or user text.
function notification(origin, content, generation) {
  if (origin?.kind !== 'task-notification' || origin.producer !== 'session-task' || typeof content !== 'string') return null;
  if (generation && origin.runId && generation !== origin.runId) return null;
  const head = content.slice(0, 1024).match(/^<task-notification>\s*<task-id>([\w.:-]{1,256})<\/task-id>\s*(?:<tool-use-id>([\w.:-]{1,256})<\/tool-use-id>|<(?:summary|event)>)/);
  return head && { taskId: head[1], toolUseId: head[2], generation: generation || origin.runId };
}

function createMonitorOutputObserver({ sessionId, transcriptPath, onOutput, historical = false }) {
  const runs = new Map();
  const parents = new Map();
  const nodes = new Map();
  let closed = false;
  let identity;
  let offset = 0;
  let snapshotSize;
  let partial = Buffer.alloc(0);
  let skipPartial = false;
  let pending;
  let requested = false;

  function track({ runId, taskId, toolUseId, isMonitor = false, generation }) {
    if (closed || ![runId, taskId, toolUseId].every(id => typeof id === 'string' && id.length > 0 && id.length <= 256)) return;
    let run = runs.get(runId);
    if (!run) {
      if (!historical && runs.size >= MAX_RUNS) runs.delete(runs.keys().next().value);
      run = { id: runId, tasks: new Map(), boundary: null, seen: new Set() };
      runs.set(runId, run);
    }
    const previous = run.tasks.get(taskId);
    if (!previous && !historical && !isMonitor && run.tasks.size >= MAX_TASKS_PER_RUN) return;
    if (previous && previous.toolUseId !== toolUseId) {
      // Conflicting registrations permanently disqualify this ID for the run.
      previous.toolUseId = null;
      previous.isMonitor = false;
      return;
    }
    run.tasks.set(taskId, { toolUseId, isMonitor: previous?.isMonitor === true || isMonitor === true, generation: generation || previous?.generation });
  }

  function eligible(run) {
    return run?.boundary && runs.get(run.id) === run && [...run.tasks.values()].some(task => task.isMonitor);
  }

  function owner(ids) {
    if (!ids) return null;
    let matched;
    for (const run of runs.values()) {
      const task = run.tasks.get(ids.taskId);
      if (!task) continue;
      if (matched || !task.toolUseId || (ids.toolUseId && ids.toolUseId !== task.toolUseId)
          || (ids.generation && task.generation && ids.generation !== task.generation)) return null;
      matched = run;
    }
    return eligible(matched) ? matched : null;
  }

  async function ingest(record) {
    if (closed || record?.sessionId !== sessionId || record.isSidechain !== false || record.parent_tool_use_id
        || record.parentToolUseId || record.agent_id || record.agentId || !UUID.test(record.uuid) || parents.has(record.uuid)) return;
    if (parents.size >= MAX_NODES) parents.delete(parents.keys().next().value);
    parents.set(record.uuid, record.parentUuid);
    const parent = nodes.get(record.parentUuid);
    let run = parent?.run;
    let tools = [];
    let text;
    const blocks = record.message?.content;
    if (record.type === 'user' && record.message?.role === 'user') {
      if (record.promptSource === 'system' && record.turnOrigin === 'task_notification') {
        const ids = notification(record.origin, blocks);
        run = ids?.toolUseId ? owner(ids) : null;
        if (!run) return;
        // Forks and pre-finish notifications can have the same task IDs. A
        // distinct synthetic turn must descend from the delivered cutoff.
        let cursor = record.parentUuid;
        let depth = 0;
        while (cursor && cursor !== run.boundary && depth++ < MAX_NODES) cursor = parents.get(cursor);
        if (cursor !== run.boundary) return;
      } else if (parent && !record.origin && !record.promptSource && !record.turnOrigin && Array.isArray(blocks)
          && blocks.length && blocks.every(b => b?.type === 'tool_result' && parent.tools.includes(b.tool_use_id))) {
        tools = parent.tools.filter(id => !blocks.some(b => b.tool_use_id === id));
      } else return;
    } else if (record.type === 'attachment' && parent) {
      const item = record.attachment;
      if (item?.type === 'queued_command') {
        if (item.commandMode !== 'task-notification' || owner(notification(item.origin, item.prompt, item.runId)) !== run) return;
      } else if (!CONTEXT_ATTACHMENTS.has(item?.type)) return;
      tools = parent.tools;
    } else if (record.type === 'assistant' && parent && record.message?.role === 'assistant' && Array.isArray(blocks)
        && !record.error && !record.isApiErrorMessage) {
      tools = blocks.filter(b => b?.type === 'tool_use' && typeof b.id === 'string').map(b => b.id).slice(0, 32);
      text = blocks.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n');
    } else return;
    if (!eligible(run)) return;
    if (nodes.size >= MAX_NODES) nodes.delete(nodes.keys().next().value);
    nodes.set(record.uuid, { run, tools });
    if (text?.trim() && !run.seen.has(record.uuid)) {
      await onOutput({ runId: run.id, messageId: record.uuid, text });
      if (run.seen.size >= MAX_OUTPUTS_PER_RUN) run.seen.delete(run.seen.values().next().value);
      run.seen.add(record.uuid);
    }
  }

  async function readTail() {
    if (closed || ![...runs.values()].some(eligible) || typeof transcriptPath !== 'string'
        || !path.isAbsolute(transcriptPath) || !UUID.test(sessionId) || path.basename(transcriptPath) !== sessionId + '.jsonl') return;
    let file;
    try {
      file = await fs.open(transcriptPath, 'r');
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
      throw error;
    }
    try {
      const stat = await file.stat();
      if (!stat.isFile() || closed) return;
      const current = [stat.dev, stat.ino, stat.birthtimeMs].join('/');
      if (identity !== current || stat.size < offset || !historical && stat.size - offset > MAX_BYTES) {
        identity = current;
        snapshotSize = stat.size;
        offset = historical ? 0 : Math.max(0, stat.size - MAX_BYTES);
        skipPartial = offset > 0;
        partial = Buffer.alloc(0);
        parents.clear();
        nodes.clear();
      }
      const endOffset = historical ? Math.min(snapshotSize, stat.size) : stat.size;
      if (endOffset <= offset) return;
      const data = Buffer.alloc(Math.min(MAX_BYTES, endOffset - offset));
      const { bytesRead } = await file.read(data, 0, data.length, offset);
      if (closed) return;
      const base = offset - partial.length;
      offset += bytesRead;
      if (historical && bytesRead > 0 && offset < endOffset) requested = true;
      const input = Buffer.concat([partial, data.subarray(0, bytesRead)]);
      partial = Buffer.alloc(0);
      let start = 0;
      for (let end = input.indexOf(10); end !== -1 && !closed; end = input.indexOf(10, start)) {
        const line = input.subarray(start, end);
        start = end + 1;
        if (skipPartial) { skipPartial = false; continue; }
        if (line.length > MAX_LINE_BYTES) continue;
        let record;
        try { record = JSON.parse(line.toString('utf8')); } catch { continue; }
        try {
          await ingest(record);
        } catch (error) {
          // Keep the failed delivery and remaining bytes for the next read.
          parents.delete(record.uuid);
          nodes.delete(record.uuid);
          offset = base + end - line.length;
          throw error;
        }
      }
      if (input.length - start > MAX_LINE_BYTES) skipPartial = true;
      if (!closed && !skipPartial) partial = Buffer.from(input.subarray(start));
    } finally {
      await file.close();
    }
  }

  function refresh() {
    requested = true;
    if (!pending) pending = (async () => {
      do {
        requested = false;
        await readTail();
      } while (requested && !closed);
    })().finally(() => { pending = null; });
    return pending;
  }

  return {
    track,
    finish(runId, { lastMessageUuid } = {}) {
      const run = runs.get(runId);
      if (run && !run.boundary && UUID.test(lastMessageUuid)) run.boundary = lastMessageUuid;
    },
    refresh,
    close() {
      closed = true;
      runs.clear();
      parents.clear();
      nodes.clear();
      partial = Buffer.alloc(0);
    },
  };
}

module.exports = { createMonitorOutputObserver };
