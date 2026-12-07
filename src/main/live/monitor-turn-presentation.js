'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { resourceTarget } = require('../sdk/sdk-task-resources');
const { createMonitorOutputObserver } = require('./live-monitor-output-observer');
const { userTaskNotification } = require('./live-async-agent-tracker');

const monitorType = value => value === 'monitor' || value === 'local_monitor';
const terminal = value => /^(?:completed|failed|stopped|killed|cancelled|canceled)$/.test(value || '');
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

// A root native hook supplies the actual transcript path, including the SDK's
// project directory encoding. Do not accept a tool argument or renderer path.
function rootTranscript(input, launch, configDir) {
  if (input?.agent_id || !uuid.test(input?.session_id || '') || !input.transcript_path) return null;
  try {
    const file = resourceTarget({ uri: input.transcript_path, agentEnvironment: launch.agentEnvironment,
      wslDistribution: launch.wslDistribution }).path;
    if (!file || path.basename(file) !== `${input.session_id}.jsonl`) return null;
    const relative = path.relative(path.resolve(configDir, 'projects'), file).split(path.sep);
    if (relative.length !== 2 || relative[0] === '..' || !relative[0] || path.isAbsolute(relative[0])) return null;
    return { sessionId: input.session_id, transcriptPath: file };
  } catch (_) { return null; }
}

// Presentation-only. Neither terminal results nor tasks are delayed, canceled
// or restarted here. The observer may read output even after a new turn begins.
class MonitorTurnPresentation {
  constructor({ update, openReader = createMonitorOutputObserver }) {
    this.update = update;
    this.openReader = openReader;
    this.turn = null;
    this.scope = null;
    this.reader = null;
    this.timer = null;
    this.watcher = null;
  }

  setTranscript(input, launch, configDir) {
    const scope = rootTranscript(input, launch, configDir);
    if (!scope || this.scope?.sessionId === scope.sessionId) return;
    if (this.scope) this.reset();
    this.scope = scope;
    this.attachReader();
  }

  attachReader() {
    if (this.reader || !this.scope || !this.turn?.hasMonitor) return;
    this.reader = this.openReader({ ...this.scope, onOutput: output => this.update(output) });
    for (const task of this.turn.tasks.values()) this.reader.track(task);
    if (this.turn.finished) this.reader.finish(this.turn.runId, this.turn.boundary);
    // Native transcript writes can land well after the last SDK frame. Watch
    // the one known transcript without keeping the session or the app alive.
    try {
      const file = this.scope.transcriptPath;
      const watcher = fs.watch(path.dirname(file), { persistent: false }, (_event, name) => {
        if (!name || name === path.basename(file)) this.refresh();
      });
      this.watcher = watcher;
      watcher.on('error', () => { watcher.close(); if (this.watcher === watcher) this.watcher = null; });
    } catch (_) { /* SDK frames also trigger reads when the directory cannot be watched. */ }
  }

  publish(patch) {
    try { this.update(patch); }
    catch (error) { console.warn('[monitor] 后台展示记录保存失败', error?.code || 'WRITE_FAILED'); }
  }

  // Coalesce streamed SDK events. The trailing read also covers a transcript
  // append that reaches disk just after its corresponding IPC frame.
  refresh() {
    if (!this.reader || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.reader?.refresh().catch(() => {});
    }, 200);
    this.timer.unref?.();
  }

  observeFinishedTask(event) {
    const turn = this.turn;
    if (!turn?.finished || turn.status !== 'running') return;
    const taskReceipt = event.type === 'system' && ['task_notification', 'task_updated'].includes(event.subtype)
      && turn.tasks.has(event.task_id);
    if (taskReceipt || event.type === 'user' && event.origin?.kind === 'task-notification') {
      this.observe(turn.runId, event);
    }
  }

  observe(runId, event) {
    if (!runId || event.parent_tool_use_id || event.parentToolUseId || event.agent_id || event.subagent_type) return;
    if (this.turn?.runId !== runId) this.turn = { runId, tools: new Map(), tasks: new Map(), hasMonitor: false, status: null };
    const turn = this.turn;
    const register = (id, tool, kind, running, generation) => {
      if (!id || !tool || !turn.tools.has(tool)) return;
      const previous = turn.tasks.get(id);
      if (previous?.generation && generation && generation < previous.generation) return;
      if (previous && previous.toolUseId !== tool && (!generation || !previous.generation || generation <= previous.generation)) return;
      const isMonitor = monitorType(kind) || turn.tools.get(tool) === 'Monitor';
      const task = { runId, taskId: id, toolUseId: tool, isMonitor, running, generation: generation || previous?.generation };
      turn.tasks.set(id, task);
      if (isMonitor) turn.hasMonitor = true;
      this.attachReader();
      this.reader?.track(task);
    };

    if (event.type === 'assistant' || event.type === 'stream_event') {
      const blocks = event.type === 'assistant' ? event.message?.content : [event.event?.content_block];
      for (const block of Array.isArray(blocks) ? blocks : []) {
        if (block?.type === 'tool_use' && block.id) turn.tools.set(block.id, block.name);
      }
    } else if (event.type === 'user' && Array.isArray(event.message?.content)) {
      const results = event.message.content.filter(block => block?.type === 'tool_result' && !block.is_error);
      const result = event.tool_use_result || event.toolUseResult;
      if (results.length === 1 && result) {
        const tool = results[0].tool_use_id;
        const id = result.backgroundTaskId || result.background_task_id || (turn.tools.get(tool) === 'Monitor' && (result.taskId || result.task_id));
        if (id && !turn.tasks.has(id)) register(id, tool, null, true);
      }
    } else if (event.type === 'user' && event.origin?.kind === 'task-notification'
        && event.origin.producer === 'session-task') {
      const receipt = userTaskNotification(event);
      const task = receipt && turn.tasks.get(receipt.taskId);
      if (task && receipt.toolUseId === task.toolUseId
          && (!receipt.runId || !task.generation || receipt.runId === task.generation)) task.running = false;
    } else if (event.type === 'system') {
      if (event.subtype === 'task_started' && !event.ambient && !event.parent_task_id) {
        register(event.task_id, event.tool_use_id, event.task_type, true, event.run_id);
      } else if (event.subtype === 'background_tasks_changed' && Array.isArray(event.tasks)) {
        const listed = new Set();
        for (const row of event.tasks) {
          if (!row || row.ambient || row.parent_task_id) continue;
          listed.add(row.task_id);
          register(row.task_id, row.tool_use_id || turn.tasks.get(row.task_id)?.toolUseId, row.task_type, !terminal(row.status), row.run_id);
        }
        for (const task of turn.tasks.values()) if (!listed.has(task.taskId)) task.running = false;
      } else if (event.subtype === 'task_notification' || event.subtype === 'task_updated') {
        const task = turn.tasks.get(event.task_id);
        if (task && (!event.tool_use_id || event.tool_use_id === task.toolUseId)
            && (!event.run_id || !task.generation || event.run_id >= task.generation)
            && terminal(event.status || event.patch?.status)) task.running = false;
      }
    }
    if (turn.hasMonitor) {
      const status = [...turn.tasks.values()].some(task => task.isMonitor && task.running) ? 'running' : 'completed';
      if (status !== turn.status) {
        turn.status = status;
        this.publish({ runId, status });
      }
    }
  }

  finish(runId, lastMessageUuid) {
    if (this.turn?.runId !== runId || !this.turn.hasMonitor) return null;
    this.turn.finished = true;
    this.turn.boundary = { lastMessageUuid };
    this.reader?.finish(runId, this.turn.boundary);
    this.refresh();
    return { status: this.turn.status };
  }

  recycled(reason) {
    if (this.turn?.hasMonitor && this.turn.status === 'running') {
      this.turn.status = 'recycled';
      this.publish({ runId: this.turn.runId, status: 'recycled', reason });
    }
  }

  reset() {
    this.stopReading();
    this.turn = null; this.scope = null;
  }

  stopReading() {
    clearTimeout(this.timer); this.timer = null;
    this.watcher?.close(); this.watcher = null;
    const reader = this.reader;
    this.reader = null;
    if (reader) void reader.refresh().catch(() => {}).finally(() => reader.close());
  }
}

module.exports = { MonitorTurnPresentation, rootTranscript };
