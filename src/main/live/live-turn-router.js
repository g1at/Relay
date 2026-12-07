'use strict';

const { TaskClock } = require('../tasks/task-clock');
const { LiveOwnedCommandTracker } = require('./live-owned-command-tracker');

const UNATTRIBUTED_TURN = Symbol('unattributed-sdk-turn');

const isAgentTool = name => /^(?:Agent|Task|Workflow)$/i.test(name || '');

function toolUses(event) {
  if (event.type === 'stream_event' && event.event?.type === 'content_block_start') {
    const block = event.event.content_block;
    return block?.type === 'tool_use' && block.id ? [block] : [];
  }
  if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
    return event.message.content.filter(block => block?.type === 'tool_use' && block.id);
  }
  return [];
}

// A Relay run can span several SDK turns (Agent continuations and internal repair
// prompts). SDK reply correlation is stamped when the reply owner changes, so
// keep that binding between stamps instead of requiring a UUID on every frame.
function isErrorResult(event) {
  return event.is_error === true
    || (event.subtype && event.subtype !== 'success')
    || (Array.isArray(event.permission_denials) && event.permission_denials.length > 0);
}

function notificationIds(event) {
  if (event.type === 'system' && event.subtype === 'task_notification') {
    return { taskId: event.task_id, toolId: event.tool_use_id };
  }
  const content = event.type === 'user' && event.message && event.message.content;
  if (typeof content !== 'string' || !/<task-notification>/i.test(content)) return null;
  return {
    taskId: ((content.match(/<task-id>([^<]*)<\/task-id>/i) || [])[1] || '').trim(),
    toolId: ((content.match(/<tool-use-id>([^<]*)<\/tool-use-id>/i) || [])[1] || '').trim(),
  };
}

function isNotificationOnlyResult(event) {
  // SDK 0.3.274+ coalesces queued task completions into one model call. The
  // earlier notifications still produce empty, zero-turn receipts; API duration
  // is not guaranteed to be zero. Resumed orphan notifications have the same shape.
  // Only this explicit origin is excluded: ordinary empty results and commands
  // can be real completions, as can an explicit failure, abort or deferred tool.
  return !!event && event.type === 'result' && event.subtype === 'success' && !isErrorResult(event)
    && event.origin?.kind === 'task-notification' && event.num_turns === 0
    && !event.local_command && !event.deferred_tool_use
    && (!event.terminal_reason || event.terminal_reason === 'completed')
    && !String(event.result || '').trim() && event.structured_output == null;
}

class LiveTurnRouter {
  constructor() {
    this.ownedCommands = new LiveOwnedCommandTracker();
    this.seenReplyUuid = false;
    this.replyOwner = null;
    this.foreignTaskIds = new Set();
    this.end();
  }

  begin(userMessageId) {
    this.end();
    this.active = true;
    this.sentIds = new Set(userMessageId ? [userMessageId] : []);
  }

  addSend(userMessageId) {
    if (userMessageId) this.sentIds.add(userMessageId);
    // A repair prompt starts another SDK turn belonging to the same Relay run.
    this.replyOwner = null;
  }

  registerSupplement(userMessageId) {
    if (!this.active || typeof userMessageId !== 'string' || !userMessageId || this.sentIds.has(userMessageId)) return false;
    this.sentIds.add(userMessageId);
    this.supplementIds.add(userMessageId);
    this.pendingSupplements.add(userMessageId);
    this.awaitingSupplementResults.add(userMessageId);
    // Adding input does not start a new SDK reply. The current turn keeps its
    // owner while the SDK may absorb this supplement at a later tool boundary.
    return true;
  }

  unregisterSupplement(userMessageId) {
    // Roll back a failed local push only; never forget a message already consumed.
    if (!this.pendingSupplements.delete(userMessageId)) return false;
    this.supplementIds.delete(userMessageId);
    this.awaitingSupplementResults.delete(userMessageId);
    this.sentIds.delete(userMessageId);
    return true;
  }

  get pendingSupplementCount() { return this.pendingSupplements.size; }

  hasPendingSupplements() { return this.pendingSupplementCount > 0; }

  pendingSupplementIds() { return [...this.pendingSupplements]; }

  resultPendingSupplementCount() {
    // A started input can still be waiting for the SDK result that answered it.
    return this.awaitingSupplementResults.size;
  }

  consumeSupplement(userMessageId) {
    this.pendingSupplements.delete(userMessageId);
    if (this.supplementFailures.delete(userMessageId)) this.awaitingSupplementResults.add(userMessageId);
  }

  end() {
    this.ownedCommands.reset();
    this.active = false;
    this.sentIds = new Set();
    this.supplementIds = new Set();
    this.pendingSupplements = new Set();
    this.awaitingSupplementResults = new Set();
    this.supplementFailures = new Map();
    this.toolIds = new Set();
    this.agentToolIds = new Set();
    this.taskIds = new Set();
    this.taskRuns = new Map();
    this.agentTaskIds = new Set();
    this.agentNotifications = new Map();
    this.hasReply = false;
    this.reportsConsumedInputs = false;
    this.userAccepted = false;
    this.awaitingAgent = false;
    this.foreignFrameActive = false;
    this.foreignNotificationPending = false;
    this.interruptRequested = false;
  }

  interrupt() { this.interruptRequested = true; }

  resetConversation() {
    // Keep the current run's submitted/queued input IDs: plan exit can reset
    // context while continuing that same send. Reply and task ownership must
    // be learned anew from the replacement session.
    this.replyOwner = null;
    this.seenReplyUuid = false;
    this.foreignTaskIds.clear();
    this.ownedCommands.reset();
    this.taskRuns.clear();
    this.agentNotifications.clear();
    for (const key of ['toolIds', 'agentToolIds', 'taskIds', 'agentTaskIds']) this[key].clear();
    this.hasReply = false;
    this.userAccepted = false;
    this.awaitingAgent = false;
    this.foreignFrameActive = false;
    this.foreignNotificationPending = false;
  }

  noteResult(disposition, pendingTasks = 0) {
    this.awaitingAgent = disposition === 'wait' && pendingTasks > 0;
    // Native task continuations can start without a client message UUID.
    if (this.awaitingAgent) this.replyOwner = null;
  }

  ownsNotification(ids) {
    return !!ids && (this.taskIds.has(ids.taskId) || this.toolIds.has(ids.toolId));
  }

  ownsAgentRun(runId) {
    if (!runId) return false;
    for (const id of this.agentTaskIds) if (this.taskRuns.get(id)?.runId === runId) return true;
    return false;
  }

  hasUnconsumedAgentNotification() {
    for (const notice of this.agentNotifications.values()) if (!notice.answered) return true;
    return false;
  }

  hasPendingAgentResult() {
    // A native terminal edge may precede the launching turn's result. Its
    // run id distinguishes the forthcoming parent summary from that result.
    for (const notice of this.agentNotifications.values()) {
      if (notice.runId && notice.terminal && !notice.answered && this.agentToolIds.has(notice.toolId)) return true;
    }
    return false;
  }

  rememberTask(task, background = false) {
    if (!task || !task.task_id) return;
    this.taskIds.add(task.task_id);
    if (task.subagent_type || /agent|workflow/i.test(String(task.task_type || ''))
        || this.agentToolIds.has(task.tool_use_id)) this.agentTaskIds.add(task.task_id);
    if (!this.agentTaskIds.has(task.task_id) || task.ambient || task.parent_task_id || task.skip_transcript) return;
    if (background || task.is_backgrounded || task.patch?.is_backgrounded) {
      const prior = this.agentNotifications.get(task.task_id);
      const known = this.taskRuns.get(task.task_id);
      const runId = task.run_id || known?.runId;
      const toolId = task.tool_use_id || (known?.runId === runId ? known?.row.tool_use_id : undefined);
      if (!prior || (runId && prior.runId && runId !== prior.runId)) {
        this.agentNotifications.set(task.task_id, { runId, toolId });
      } else {
        prior.runId ||= runId;
        prior.toolId ||= toolId;
      }
    }
  }

  observeAgentDelivery(taskId, event) {
    if (!this.agentNotifications.size || (!taskId && event.type !== 'result')) return;
    const current = this.agentNotifications.get(taskId);
    const origin = event.origin;
    const nativeNotice = origin?.kind === 'task-notification' && !origin.subkind
      && (!origin.producer || origin.producer === 'session-task');
    if (current && (!current.runId || !(event.run_id || origin?.runId) || current.runId === (event.run_id || origin?.runId))) {
      current.runId ||= event.run_id || origin?.runId;
      const header = event.type === 'user' && nativeNotice && typeof event.message?.content === 'string'
        ? event.message.content.split(/<(?:summary|event)>/, 1)[0] : '';
      const status = event.status || event.patch?.status
        || header.match(/<status>([^<]+)<\/status>/)?.[1];
      if (['completed', 'failed', 'killed', 'stopped', 'cancelled', 'canceled'].includes(status)) {
        current.terminal = true;
        if (header && (origin.runId && origin.runId === current.runId
            || current.toolId && notificationIds(event)?.toolId === current.toolId)) {
          current.deliveredAt ??= this.ownedCommands.replySequence;
        }
      }
    }
    if (event.type !== 'result' || event.subtype !== 'success' || event.is_error || /^aborted_/.test(event.terminal_reason || '')
        || Number.isInteger(event.result_index) && event.result_index <= this.ownedCommands.lastResultIndex) return;
    const ownedBatch = nativeNotice && (this.ownsAgentRun(origin.runId) || this.ownedCommands.ownsRun(origin.runId));
    for (const notice of this.agentNotifications.values()) {
      if (!notice.terminal || notice.answered) continue;
      const tagged = nativeNotice && notice.runId && notice.runId === origin.runId;
      if (tagged && isNotificationOnlyResult(event)) {
        notice.batchReceipt = true;
        notice.deliveredAt ??= this.ownedCommands.replySequence;
      }
      if (event.num_turns > 0 && (tagged || ownedBatch && notice.batchReceipt
          || this.ownedCommands.replySequence > notice.deliveredAt)) notice.answered = true;
    }
  }

  rememberTools(event) {
    for (const block of toolUses(event)) {
      this.toolIds.add(block.id);
      if (isAgentTool(block.name)) this.agentToolIds.add(block.id);
    }
  }

  // SDK 0.3.292+ keeps task_id when an agent resumes, while run_id increases
  // lexicographically. Filter before publishing to any tracker, ledger or UI.
  // Keep only task-row metadata so late snapshots can retain the current run
  // without retaining transcripts, tool results or notification bodies.
  rememberTaskRun(task, { active = true } = {}) {
    if (!task?.task_id) return;
    const previous = this.taskRuns.get(task.task_id);
    const runId = typeof task.run_id === 'string' && task.run_id ? task.run_id : previous?.runId;
    if (!runId) return;
    const row = { ...(previous?.row || {}), task_id: task.task_id, run_id: runId };
    if (previous && runId > previous.runId) delete row.tool_use_id;
    for (const key of ['tool_use_id', 'task_type', 'subagent_type', 'description', 'parent_task_id', 'ambient', 'is_backgrounded']) {
      if (task[key] !== undefined) row[key] = task[key];
    }
    const ended = this.agentTaskIds.has(task.task_id) && (!active || (previous?.runId === runId && previous.ended));
    this.taskRuns.set(task.task_id, { runId, row, ended, active: active && !ended && task.ambient !== true });
  }

  endedAgentRun(taskId, runId) {
    const known = this.taskRuns.get(taskId);
    return !!runId && known?.runId === runId && known.ended;
  }

  accept(event) {
    if (!event || typeof event !== 'object') return null;
    const notification = notificationIds(event);
    const taskEvent = event.type === 'system' && /^task_(started|progress|updated|notification)$/.test(event.subtype || '');
    const taskId = taskEvent ? event.task_id : notification?.taskId;
    const runId = taskEvent ? event.run_id : notification && event.origin?.kind === 'task-notification' ? event.origin.runId : null;
    const previous = taskId && this.taskRuns.get(taskId);
    if (typeof runId === 'string' && previous && runId < previous.runId) return null;
    if (taskEvent && this.endedAgentRun(taskId, runId) && (event.subtype === 'task_started' || event.subtype === 'task_progress'
        || /^(pending|running|paused)$/.test(event.patch?.status || event.status))) return null;
    // Child notifications have their own reply stream. An unknown child task
    // must not hide the parent's next unstamped notification reply.
    if (notification && !TaskClock.isRootEvent(event)) {
      return this.active && this.ownsNotification(notification) ? event : null;
    }
    if (event.type === 'system' && event.subtype === 'background_tasks_changed') {
      // This is a full snapshot. Replace only explicitly stale rows; unrelated
      // rows and genuine omissions retain their authoritative snapshot meaning.
      if (!Array.isArray(event.tasks)) return null;
      const tasks = event.tasks.flatMap(task => {
        if (this.endedAgentRun(task?.task_id, task?.run_id)) return [];
        const current = task?.task_id && this.taskRuns.get(task.task_id);
        if (typeof task?.run_id === 'string' && current && task.run_id < current.runId) {
          return current.active ? [{ ...current.row }] : [];
        }
        return [task];
      });
      event = { ...event, tasks };
    }
    const accepted = this.routeEvent(event);
    if (!accepted) return null;
    if (TaskClock.isRootEvent(accepted)) {
      this.observeAgentDelivery(taskId, accepted);
      this.ownedCommands.ingest(accepted, accepted.type === 'result' && this.ownsAgentRun(accepted.origin?.runId));
    }
    if (accepted.type === 'system' && accepted.subtype === 'background_tasks_changed') {
      const activeIds = new Set();
      for (const task of accepted.tasks) {
        if (task?.task_id) activeIds.add(task.task_id);
        this.rememberTaskRun(task);
      }
      for (const [id, current] of this.taskRuns) if (!activeIds.has(id)) current.active = false;
    } else if (taskId) {
      const status = taskEvent ? event.patch?.status || event.status
        : ((event.message?.content?.match?.(/<status>([^<]*)<\/status>/i) || [])[1] || '').trim();
      const active = !/^(completed|failed|stopped|killed|canceled|cancelled)$/i.test(status || '');
      this.rememberTaskRun({ ...event, ...(event.patch || {}), task_id: taskId, run_id: runId }, { active });
    }
    return accepted;
  }

  routeEvent(event) {
    if (!event || typeof event !== 'object') return null;
    const ids = notificationIds(event);
    const child = !!(event.parent_tool_use_id || event.parentToolUseId || event.agent_id || event.subagent_type);
    if (!this.active) {
      if (ids && ids.taskId) this.foreignTaskIds.add(ids.taskId);
      if (ids || ((event.type === 'assistant' || event.type === 'stream_event')
          && !child)) this.replyOwner = UNATTRIBUTED_TURN;
      if (!child && event.user_message_uuid) {
        this.seenReplyUuid = true;
        this.replyOwner = event.user_message_uuid;
      }
      return null;
    }

    const reply = event.type === 'assistant' || event.type === 'stream_event';
    const consumedIds = !child && Array.isArray(event.user_message_uuids)
      ? event.user_message_uuids.filter(id => typeof id === 'string' && this.sentIds.has(id)) : [];
    // New SDKs report every merged input, while the singular stamp names the
    // last member (which may have come from another client). An owned member
    // is sufficient to correlate the shared reply; never trust child frames.
    const singular = !child && event.user_message_uuid;
    const stamp = singular && this.sentIds.has(singular) ? singular : consumedIds.at(-1) || singular;
    if (stamp) {
      this.seenReplyUuid = true;
      if (!this.sentIds.has(stamp)) {
        if (reply) {
          this.replyOwner = stamp;
          this.foreignFrameActive = true;
        }
        return null;
      }
      this.replyOwner = stamp;
      if (Array.isArray(event.user_message_uuids)) this.reportsConsumedInputs = true;
      this.userAccepted = true;
      this.foreignFrameActive = false;
      this.foreignNotificationPending = false;
    }

    const trackedNotifications = this.ownedCommands.size || this.hasPendingAgentResult();
    if (!child && !stamp && event.origin?.kind === 'task-notification' && trackedNotifications
        && (reply || event.type === 'result')) {
      const runId = event.origin.runId;
      const foreign = event.origin.subkind || event.origin.producer && event.origin.producer !== 'session-task'
        || runId && !this.ownedCommands.ownsRun(runId)
        && !this.ownsAgentRun(runId);
      if (foreign || this.foreignNotificationPending && !runId) {
        // Once an unrelated notification's result closes its stream, the
        // next UUID-less reply may belong to our still-pending command.
        if (event.type === 'result' && this.foreignNotificationPending && this.awaitingAgent) {
          this.foreignNotificationPending = false;
          this.replyOwner = null;
        }
        return null;
      }
      // A coalesced SDK batch can end with our task's result even if an
      // unrelated notification was the last user echo. Its run ID identifies
      // this result; earlier unattributed frames stay excluded.
      if (runId && this.foreignNotificationPending && event.type === 'result' && event.num_turns > 0) {
        this.foreignNotificationPending = false;
        this.foreignFrameActive = false;
        this.replyOwner = null;
      }
    }
    if (isNotificationOnlyResult(event)) {
      // A coalesced native batch may give its first command only this receipt.
      // Keep its run identity for the shared model result; never publish the
      // empty receipt as an answer or let it complete the Relay turn.
      if (!child) {
        this.observeAgentDelivery(null, event);
        if (this.ownedCommands.ownsRun(event.origin.runId)) this.ownedCommands.ingest(event);
      }
      return null;
    }
    if (event.type === 'command_lifecycle') {
      if (child || !this.sentIds.has(event.command_uuid)) return null;
      // CLI emits `started` for every absorbed/coalesced UUID. A queued event
      // or replayed user echo can precede suspension checks and is not consumption.
      if (event.state === 'started') this.consumeSupplement(event.command_uuid);
      if (/^(?:cancelled|discarded|refused)$/.test(String(event.state || '')) && this.pendingSupplements.delete(event.command_uuid)) {
        this.supplementFailures.set(event.command_uuid, event.state);
        this.awaitingSupplementResults.delete(event.command_uuid);
      }
      return event;
    }
    const resultCanProveConsumption = event.type === 'result' && event.num_turns !== 0;
    const successfulResult = resultCanProveConsumption && !isErrorResult(event)
      && !/^aborted_(streaming|tools)$/.test(String(event.terminal_reason || ''));
    if (stamp && (reply || (successfulResult && !Array.isArray(event.user_message_uuids)))) {
      this.consumeSupplement(stamp);
      for (const id of consumedIds) this.consumeSupplement(id);
    }
    if (!child && resultCanProveConsumption) {
      if (Array.isArray(event.user_message_uuids)) {
        // Error/abort results also enumerate prompts this turn consumed. This
        // acknowledges delivery, not successful completion of their requests.
        // A singular error stamp can instead name a failed delivery, so only
        // the explicit consumed list is authoritative for unsuccessful turns.
        for (const id of consumedIds) {
          this.consumeSupplement(id);
          this.awaitingSupplementResults.delete(id);
        }
      } else if (successfulResult && (!this.reportsConsumedInputs || stamp)) {
        // Older SDKs lack consumed-input lists. On a producer that reports
        // them, a UUID-less task notification result covers no client send.
        for (const id of this.awaitingSupplementResults) {
          if (!this.pendingSupplements.has(id)) this.awaitingSupplementResults.delete(id);
        }
      }
    }
    if (ids) {
      if (!this.ownsNotification(ids)) {
        if (ids.taskId) this.foreignTaskIds.add(ids.taskId);
        if (!this.hasReply || trackedNotifications && event.type === 'user' && event.origin?.kind === 'task-notification') {
          this.foreignNotificationPending = true;
          this.replyOwner = UNATTRIBUTED_TURN;
        }
        return null;
      }
      if (event.type === 'user' && event.origin?.kind === 'task-notification'
          && trackedNotifications && this.foreignNotificationPending) {
        this.foreignNotificationPending = false;
        this.replyOwner = this.sentIds.values().next().value;
      }
      return event;
    }

    const foreignReply = this.replyOwner && !this.sentIds.has(this.replyOwner);
    if (event.type === 'result') {
      if (this.interruptRequested && /^aborted_(streaming|tools)$/.test(String(event.terminal_reason || ''))) return event;
      if (!stamp && !this.interruptRequested && event.origin && event.origin.kind === 'task-notification'
          && !this.awaitingAgent && !this.ownedCommands.size && !this.agentTaskIds.size && !this.agentToolIds.size) return null;
      // Fatal startup/session failures and interrupt results can have no UUID.
      // An explicitly foreign UUID was rejected above; never leave these real
      // failures running merely because no assistant frame preceded them.
      if (isErrorResult(event)) {
        if (!this.interruptRequested && (this.foreignFrameActive
            || ((foreignReply || this.foreignNotificationPending)
              && event.origin && event.origin.kind === 'task-notification'))) return null;
        return event;
      }
      if (foreignReply && !stamp) return null;
      // Older SDKs have neither first-frame nor result correlation. A concrete
      // reply/result remains the fallback; a bare empty success is not proof.
      if (!stamp && !this.hasReply && !this.userAccepted
          && !String(event.result || '').trim() && !(Number(event.num_turns) > 0)) return null;
      return event;
    }

    if (event.type === 'user' && !child && event.uuid && this.sentIds.has(event.uuid)) {
      this.userAccepted = true;
      // Older emitters may acknowledge the submitted user message but omit
      // reply stamps. Its replay acknowledgement is also a valid turn boundary.
      if (!this.seenReplyUuid) {
        this.replyOwner = event.uuid;
        this.foreignNotificationPending = false;
      }
      return event;
    }
    if (reply) {
      if (child) {
        if (event.parent_tool_use_id && !this.toolIds.has(event.parent_tool_use_id)) return null;
        if (!event.parent_tool_use_id && !this.agentToolIds.size && !this.agentTaskIds.size) return null;
      } else {
        if (this.foreignNotificationPending && !stamp) return null;
        if (foreignReply && !stamp) return null;
        if (!stamp && !this.replyOwner && this.seenReplyUuid && !this.awaitingAgent) return null;
        this.hasReply = true;
        this.rememberTools(event);
      }
      return event;
    }

    if (event.type === 'system' && event.subtype === 'background_tasks_changed') {
      const tasks = (Array.isArray(event.tasks) ? event.tasks : []).filter((task) => (
        task && (this.taskIds.has(task.task_id) || this.toolIds.has(task.tool_use_id)
          || (this.hasReply && !foreignReply && !this.foreignTaskIds.has(task.task_id)))
      ));
      for (const task of tasks) this.rememberTask(task, true);
      return { ...event, tasks };
    }
    if (event.type === 'system' && /^task_(started|updated|progress)$/.test(event.subtype || '')) {
      if (!this.taskIds.has(event.task_id) && !this.toolIds.has(event.tool_use_id)
          && (!this.hasReply || foreignReply || this.foreignTaskIds.has(event.task_id))) return null;
      this.rememberTask(event);
    }
    if (event.type === 'user' && event.message && Array.isArray(event.message.content)) {
      const results = event.message.content.filter((block) => block && block.type === 'tool_result');
      if (results.length && !results.some((block) => this.toolIds.has(block.tool_use_id))) return null;
      const structured = event.tool_use_result || event.toolUseResult || {};
      const taskId = structured.agentId || structured.taskId || structured.task_id
        || structured.backgroundTaskId || structured.background_task_id;
      if (taskId && results.length) this.rememberTask({
        task_id: taskId, tool_use_id: results[0].tool_use_id,
      }, results.length === 1 && !results[0].is_error && (structured.isAsync === true
        || ['async_launched', 'remote_launched'].includes(structured.status)));
    }
    return event;
  }
}

module.exports = { LiveTurnRouter, isNotificationOnlyResult, isAgentTool, toolUses };
