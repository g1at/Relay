'use strict';

const terminal = status => ['completed', 'failed', 'killed', 'stopped', 'cancelled', 'canceled'].includes(status);
const sessionNotice = origin => origin?.kind === 'task-notification' && !origin.subkind
  && (!origin.producer || origin.producer === 'session-task');

// Only consume the SDK's envelope. Monitor stdout can contain arbitrary text
// (including XML), and ordinary user prompts can quote a notification verbatim.
function terminalNotice(event) {
  if (!sessionNotice(event.origin) || typeof event.message?.content !== 'string') return null;
  const header = event.message.content.split(/<(?:summary|event)>/, 1)[0];
  const taskId = header.match(/^<task-notification>\s*<task-id>([^<>]+)<\/task-id>/)?.[1];
  const status = header.match(/<status>([^<>]+)<\/status>/)?.[1];
  if (!taskId || !terminal(status)) return null;
  return { task_id: taskId, tool_use_id: header.match(/<tool-use-id>([^<>]+)<\/tool-use-id>/)?.[1],
    run_id: event.origin.runId };
}

// A terminal task edge can precede both the current model result and the
// separate model turn that consumes its notification. Keep ownership across
// that gap, including when multiple completions share a single model call.
class LiveOwnedCommandTracker {
  constructor() { this.reset(); }

  reset() {
    this.tools = new Map();
    this.tasks = new Map();
    this.stopRequests = new Map();
    this.heldResult = null;
    this.submittedBeforeInit = false;
    this.snapshot = new Map();
    this.replySequence = 0;
    this.modelTurn = 0;
    this.repliesAtInit = 0;
    this.unstampedTurnOpen = false;
    this.lastResultIndex = -1;
    this.freshResult = false;
  }

  get size() {
    let count = 0;
    for (const task of this.tasks.values()) {
      if (['running', 'ended', 'delivered'].includes(task.phase)) count++;
    }
    return count;
  }

  activeTaskIds() {
    return [...this.tasks].filter(([, task]) => task.phase === 'running').map(([id]) => id);
  }

  manualRequestSettled(taskId, toolId) {
    const task = this.tasks.get(taskId);
    return !!task && task.toolId === toolId
      && (task.phase === 'answered' || task.stopReceivedAt != null || this.isStoppedShell(task));
  }

  isStoppedShell(task) {
    return task.phase === 'ended' && task.stoppedNatively === true && task.absentFromSnapshot === true
      && !task.hostStopRequested && ['Bash', 'PowerShell'].includes(this.tools.get(task.toolId));
  }

  hostStopTarget(taskId) {
    const task = this.tasks.get(taskId);
    // Query.stopTask emits only a stopped edge for shell jobs; WebSocket
    // Monitors additionally start a model turn to process their notification.
    return task?.type === 'local_bash' && task.phase === 'running' ? task : null;
  }

  confirmHostStop(taskId, target) {
    if (!target || this.tasks.get(taskId) !== target) return;
    target.hostStopConfirmed = true;
    if (target.sdkStopped) target.phase = 'answered';
  }

  holdResultForCommands(event) {
    if (!this.freshResult || this.submittedBeforeInit || event.num_turns === 0 || event.num_turns == null && !String(event.result || '').trim()) return;
    const tasks = [...this.tasks].filter(([, task]) => ['running', 'ended', 'delivered'].includes(task.phase));
    if (tasks.length && tasks.every(([, task]) => task.type === 'local_bash')) this.heldResult = { event, tasks };
  }

  takeHostStoppedResult() {
    const held = this.heldResult;
    if (!held || this.size || !held.tasks.every(([id, task]) => this.tasks.get(id) === task
        && task.hostStopConfirmed && task.sdkStopped && task.phase === 'answered')) return null;
    this.heldResult = null;
    return held.event;
  }

  // A killed shell's model notification can stay queued until the next user
  // prompt. Confirm both the terminal edge and absence from a subsequent SDK
  // task snapshot. Neither signal alone establishes that this run is done.
  stoppedShellResult() {
    const held = this.heldResult;
    if (!held || held.event.stop_reason !== 'end_turn'
        || held.event.terminal_reason !== 'completed' || !(held.event.num_turns > 0)
        || held.event.queued_turn_count > 0 || !String(held.event.result || '').trim()) return null;
    let stopped = 0;
    for (const [id, task] of held.tasks) {
      if (this.tasks.get(id) !== task || !['Bash', 'PowerShell'].includes(this.tools.get(task.toolId))) return null;
      if (task.phase === 'answered' && task.hostStopConfirmed && task.sdkStopped) continue;
      if (!this.isStoppedShell(task)) return null;
      stopped++;
    }
    return stopped && stopped === this.size ? held.event : null;
  }

  ownsRun(runId) {
    if (!runId) return false;
    for (const task of this.tasks.values()) {
      if (task.runId === runId && ['running', 'ended', 'delivered'].includes(task.phase)) return true;
    }
    return false;
  }

  bind(row, background = false) {
    const id = row.task_id;
    if (!id) return;
    let task = this.tasks.get(id);
    const runId = row.run_id;
    if (task?.runId && runId && runId < task.runId) return;
    if (task?.runId && runId && runId > task.runId) {
      // A resumed task ID alone cannot transfer an old turn's ownership.
      if (!this.tools.has(row.tool_use_id)) return;
      task = null;
    }
    const toolId = row.tool_use_id || task?.toolId;
    if (!this.tools.has(toolId) || (task && toolId !== task.toolId)) return;
    let listing = this.snapshot.get(id);
    if (runId && listing?.run_id && runId !== listing.run_id) listing = null;
    if (!task) {
      task = { toolId, runId: null, phase: 'foreground', reusedId: this.tasks.has(id) };
      this.tasks.set(id, task);
    }
    task.runId = runId || task.runId || listing?.run_id;
    task.type = row.task_type || listing?.task_type || task.type;
    if (row.ambient || row.skip_transcript || row.parent_task_id || listing?.ambient || listing?.parent_task_id) {
      task.phase = 'excluded';
    }
    if (task.phase === 'excluded') return;
    const inBackground = background || row.is_backgrounded || listing || this.tools.get(toolId) === 'Monitor';
    if (task.phase === 'foreground' && inBackground) {
      task.absentFromSnapshot = false;
      task.phase = task.terminalSeen ? 'ended' : 'running';
    }
    return task;
  }

  observeSystem(event) {
    if (event.subtype === 'init') {
      this.submittedBeforeInit = false;
      this.modelTurn++;
      this.repliesAtInit = this.replySequence;
      this.unstampedTurnOpen = !(event.user_message_uuid || event.user_message_uuids?.length);
      return;
    }
    if (event.subtype === 'background_tasks_changed') {
      if (!Array.isArray(event.tasks)) return;
      this.snapshot = new Map(event.tasks.filter(row => row?.task_id).map(row => [row.task_id, row]));
      for (const [id, task] of this.tasks) {
        task.absentFromSnapshot = !this.snapshot.has(id);
        if (task.absentFromSnapshot && task.phase === 'running') task.phase = 'ended';
      }
      for (const row of this.snapshot.values()) {
        const task = this.bind(row, true);
        if (task?.phase === 'ended' && !task.terminalSeen) task.phase = 'running';
      }
      return;
    }
    if (!['task_started', 'task_updated', 'task_notification'].includes(event.subtype)) return;
    const task = this.bind(event, event.patch?.is_backgrounded);
    const status = event.status || event.patch?.status;
    if (task && terminal(status)) {
      task.terminalSeen = true;
      if (status !== 'killed' && status !== 'stopped') task.stoppedNatively = false;
      else if (event.run_id ? event.run_id === task.runId : !task.reusedId && event.tool_use_id === task.toolId) {
        task.stoppedNatively = true;
      }
      if (task.phase === 'running') task.phase = 'ended';
      if (event.subtype === 'task_notification' && event.status === 'stopped') {
        task.sdkStopped = true;
        if (task.hostStopConfirmed) task.phase = 'answered';
      }
    }
  }

  observeSubmittedPrompt(input) {
    if (!input.agent_id) {
      this.submittedBeforeInit = true;
      this.heldResult = null;
    }
    if (input.agent_id || input.source && input.source !== 'system' || typeof input.prompt !== 'string') return;
    // 0.3.326 delivers Monitor expiry through UserPromptSubmit, before the
    // consuming turn's init. Its envelope has a task ID but no generation.
    // Never infer a stop from untrusted stdout inside the summary or event.
    const id = input.prompt.slice(0, 512).match(/^<task-notification>\s*<task-id>([\w.:-]{1,256})<\/task-id>\s*<summary>/)?.[1];
    const task = id && this.tasks.get(id);
    // A killed task_updated can precede the prompt while task_notification
    // arrives later. Both are native evidence of the same Monitor's stop.
    if (task?.phase === 'ended' && !task.reusedId && this.tools.get(task.toolId) === 'Monitor'
        && (task.stoppedNatively || task.sdkStopped)) task.promptTurn = this.modelTurn + 1;
  }

  observeUser(event) {
    const notice = terminalNotice(event);
    if (notice) {
      const task = this.bind(notice, true);
      if (task && task.phase !== 'answered') {
        task.phase = 'delivered';
        task.receivedAt = this.replySequence;
      }
      return;
    }
    const output = event.tool_use_result || event.toolUseResult;
    if (!Array.isArray(event.message?.content)) return;
    const results = event.message.content.filter(block => block.type === 'tool_result');
    if (results.length !== 1) return;
    const toolId = results[0].tool_use_id;
    const stopTarget = this.stopRequests.get(toolId);
    if (stopTarget) {
      this.stopRequests.delete(toolId);
      // TaskStop delivers command and WebSocket Monitor stops inline. The
      // system stopped edge need not start a separate notification turn.
      const knownType = output?.task_type === 'local_bash'
        || (output?.task_type === 'monitor_ws' && this.tools.get(stopTarget.toolId) === 'Monitor');
      if (!results[0].is_error && knownType
          && this.tasks.get(output.task_id) === stopTarget
          && !['answered', 'excluded'].includes(stopTarget.phase) && stopTarget.stopReceivedAt == null) {
        stopTarget.phase = 'delivered';
        stopTarget.stopReceivedAt = this.replySequence;
      }
      return;
    }
    if (!output || results[0].is_error) return;
    const id = output.backgroundTaskId || output.background_task_id
      || (this.tools.get(toolId) === 'Monitor' && (output.taskId || output.task_id));
    if (!id) return;
    const task = this.bind({ task_id: id, tool_use_id: toolId }, true);
    if (task && output.backgroundEndsWithFinalResponse === true && ['Bash', 'PowerShell'].includes(this.tools.get(toolId))) {
      task.endsWithFinalResponse = true;
      if (sessionNotice(event.origin)) task.callerRunId = event.origin.runId;
    }
  }

  observeResult(event, ownedOtherRun) {
    const index = event.result_index;
    const fresh = !Number.isInteger(index) || index > this.lastResultIndex;
    this.freshResult = fresh;
    if (fresh) this.heldResult = null;
    if (Number.isInteger(index)) this.lastResultIndex = Math.max(this.lastResultIndex, index);
    const consumedTurn = this.unstampedTurnOpen && fresh && event.num_turns > 0;
    if (consumedTurn) this.unstampedTurnOpen = false;
    if (event.subtype !== 'success' || event.is_error) return;
    const notice = sessionNotice(event.origin);
    const runId = notice && event.origin.runId;
    if (event.origin?.kind === 'task-notification' && !notice) return;
    if (runId && !this.ownsRun(runId) && !ownedOtherRun) return;
    // The SDK explicitly identifies shells it terminates at the caller's
    // final reply. They remain stoppable until then and have no later receipt.
    if (fresh && !this.submittedBeforeInit && event.stop_reason === 'end_turn'
        && (!event.terminal_reason || event.terminal_reason === 'completed')
        && event.num_turns > 0 && !(event.queued_turn_count > 0)) {
      for (const task of this.tasks.values()) {
        if (task.endsWithFinalResponse && (!notice || (runId && task.callerRunId === runId))
            && (task.phase === 'running' || task.phase === 'ended')) task.phase = 'answered';
      }
    }
    let matching = null;
    for (const task of this.tasks.values()) {
      if (task.phase !== 'ended' && task.phase !== 'delivered') continue;
      if (runId && task.runId === runId) { matching = task; break; }
      // Older CLIs did not stamp task generations. Attribute at most one
      // untagged completion per receipt, and never use it for a versioned task.
      if (notice && !runId && !task.runId && !matching) matching = task;
    }
    if (matching && matching.phase !== 'delivered') {
      matching.phase = 'delivered';
      matching.receivedAt = this.replySequence;
    }
    if (event.num_turns === 0) return; // batch receipt, the model's result follows
    if (event.num_turns == null && !String(event.result || '').trim()) return;
    // A user may quote the exact envelope and older hooks omit source. Only
    // the SDK's notification result, after actual output from that same
    // model turn, acknowledges an unversioned Monitor input.
    const monitorReply = consumedTurn && notice
      && !event.user_message_uuid && !event.user_message_uuids?.length && this.replySequence > this.repliesAtInit;
    for (const task of this.tasks.values()) {
      // A WebSocket close in 0.3.326 has neither producer nor runId on its
      // result. The matching submitted prompt and stopped task still identify it.
      if (monitorReply && task.phase === 'ended' && task.promptTurn === this.modelTurn
          && (event.origin.producer === 'session-task' || (task.type === 'monitor_ws' && !event.origin.producer && !runId))) {
        task.phase = 'answered';
      }
      // A notification echo may arrive before the previous user turn's final
      // result. Require the consuming model turn or an actual reply after the
      // echo. A tagged batch result also acknowledges preceding zero receipts.
      if (task.phase !== 'delivered') continue;
      const answered = task.stopReceivedAt != null
        ? fresh && this.replySequence > task.stopReceivedAt
        : matching || ownedOtherRun || this.replySequence > task.receivedAt;
      if (answered) task.phase = 'answered';
    }
  }

  ingest(event, ownedOtherRun = false) {
    if (!event || event.parent_tool_use_id || event.parentToolUseId || event.agent_id || event.subagent_type) return;
    // The completed lifecycle of the very input just answered follows its
    // result. Only a new input/turn invalidates that result.
    if (['assistant', 'user'].includes(event.type) || event.type === 'stream_event' && event.event?.type !== 'ping'
        || (event.type === 'command_lifecycle' && ['queued', 'started'].includes(event.state))
        || (event.type === 'system' && event.subtype === 'init')) this.heldResult = null;
    if (event.type === 'system') this.observeSystem(event);
    else if (event.type === 'user') this.observeUser(event);
    else if (event.type === 'result') this.observeResult(event, ownedOtherRun);
    else {
      const blocks = event.type === 'assistant' ? event.message?.content
        : event.type === 'stream_event' && event.event?.type === 'content_block_start' ? [event.event.content_block] : null;
      if (event.type === 'assistant' && Array.isArray(blocks) && blocks.length && !event.error) this.replySequence++;
      for (const block of Array.isArray(blocks) ? blocks : []) {
        if (block?.type !== 'tool_use' || !block.id) continue;
        if (['Bash', 'PowerShell', 'Monitor'].includes(block.name)) {
          this.tools.set(block.id, block.name);
        } else if (block.name === 'TaskStop') {
          const target = this.tasks.get(block.input?.task_id || block.input?.shell_id);
          if (target) this.stopRequests.set(block.id, target);
        }
      }
    }
  }
}

module.exports = { LiveOwnedCommandTracker };
