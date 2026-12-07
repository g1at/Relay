'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { tmpdir } = require('node:os');
const vm = require('node:vm');
const { LiveTurnRouter } = require('../src/main/live/live-turn-router');
const { MonitorTurnPresentation } = require('../src/main/live/monitor-turn-presentation');
const { backgroundOwnedTask } = require('../src/main/sdk/sdk-session-observer');
const { liveRun } = require('./helpers/live-turn-runtime.cjs');

const source = fs.readFileSync(path.join(__dirname, '../src/main/bootstrap.js'), 'utf8');

function streamStart(userMessageId, messageId = 'reply') {
  return {
    type: 'stream_event', ...(userMessageId ? { user_message_uuid: userMessageId } : {}),
    event: { type: 'message_start', message: { id: messageId } },
  };
}

function success(extra = {}) {
  return { type: 'result', subtype: 'success', is_error: false, queued_turn_count: 0, ...extra };
}

function orphanResult(extra = {}) {
  return success({
    origin: { kind: 'task-notification' }, num_turns: 0, duration_api_ms: 0, result: '', ...extra,
  });
}

function startDocumentPreview(h, jobId) {
  h.ingest(streamStart(jobId));
  h.ingest({ type: 'assistant', user_message_uuid: jobId,
    message: { content: [{ type: 'tool_use', id: 'preview-call', name: 'Monitor', input: {} }] } });
  h.ingest({ type: 'system', subtype: 'task_started', task_id: 'preview-thumbnail', tool_use_id: 'preview-call',
    task_type: 'local_monitor', is_backgrounded: true });
}

function commandResult(task, result) {
  return { type: 'user', tool_use_result: result, message: { role: 'user',
    content: [{ type: 'tool_result', tool_use_id: task.tool, content: 'Started in the background' }] } };
}

function launchCommand(h, task) {
  h.ingest({ type: 'assistant', message: { content: [{ type: 'tool_use', id: task.tool, name: task.name,
    input: task.name === 'Bash' ? { command: 'sleep 1', run_in_background: true } : { description: task.id } }] } });
  h.ingest({ type: 'system', subtype: 'task_started', task_id: task.id, run_id: task.run,
    tool_use_id: task.tool, task_type: task.type || 'local_bash', is_backgrounded: true });
  h.ingest(commandResult(task, task.name === 'Bash' ? { backgroundTaskId: task.id } : { taskId: task.id, timeoutMs: 25000, persistent: false }));
}

function taskNotification(task, inner) {
  return { type: 'user', uuid: randomUUID(), origin: { kind: 'task-notification', producer: 'session-task', runId: task.run },
    message: { role: 'user', content: `<task-notification><task-id>${task.id}</task-id>${inner}</task-notification>` } };
}

function terminalNotification(h, task) {
  h.ingest({ type: 'system', subtype: 'task_notification', task_id: task.id, run_id: task.run,
    tool_use_id: task.tool, status: 'completed', output_file: '', summary: 'Finished' });
}

function consumeNotification(h, task) {
  h.ingest(taskNotification(task, `<tool-use-id>${task.tool}</tool-use-id><status>completed</status>`));
}

function notificationResult(task, text) {
  return success({ num_turns: 1, origin: { kind: 'task-notification', producer: 'session-task', runId: task.run }, result: text });
}

function assertWaiting(h, jobId) {
  assert.equal(h.sess.busy, true);
  assert.equal(h.sess.jobId, jobId);
  assert.equal(h.events.some(event => event.type === 'job-done'), false);
  assert.equal(h.pushes.length, 0);
}

function assertFinal(h, jobId, text) {
  const done = h.events.filter(event => event.type === 'job-done');
  assert.equal(done.length, 1);
  assert.equal(done[0].jobId, jobId);
  assert.equal(done[0].finalResult.result, text);
  assert.equal(h.sess.busy, false);
  assert.equal(h.pushes.length, 0, 'no extra user or synthetic continue send');
}

function stopBuildInline(h, task) {
  h.ingest({ type: 'assistant', message: { content: [
    { type: 'tool_use', name: 'TaskStop', id: 'stop-build', input: { task_id: task.id } },
  ] } });
  h.ingest({ type: 'system', subtype: 'task_updated', task_id: task.id, run_id: task.run, patch: { status: 'killed' } });
  h.ingest({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  const output = { task_id: task.id, task_type: 'local_bash', command: 'sleep 1',
    message: 'Successfully stopped task: ' + task.id + ' (sleep 1)' };
  h.ingest({ type: 'user', tool_use_result: output, message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'stop-build', content: JSON.stringify(output) },
  ] } });
}

test('an explicitly stopped background command finishes on the normal model result without a second task notification', () => {
  const jobId = 'cancel-obsolete-build', h = liveRun(jobId);
  const task = { name: 'Bash', id: 'build', tool: 'start-build', run: 'build-01' };
  h.ingest(streamStart(jobId));
  launchCommand(h, task);
  stopBuildInline(h, task);
  assertWaiting(h, jobId);
  const text = 'The replacement build finished.';
  h.ingest({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  h.ingest(success({ user_message_uuid: jobId, num_turns: 3, result: text }));
  assertFinal(h, jobId, text);
});

test('a shell moved to the background from the UI and stopped inline settles both ownership records', async () => {
  const jobId = 'manually-backgrounded-build', h = liveRun(jobId);
  const task = { name: 'Bash', id: 'ui-build', tool: 'build-call', run: 'run-01' };
  h.ingest(streamStart(jobId));
  h.ingest({ type: 'assistant', message: { content: [
    { type: 'tool_use', name: task.name, id: task.tool, input: { command: 'sleep 1' } },
  ] } });
  h.ingest({ type: 'system', subtype: 'task_started', task_id: task.id, run_id: task.run,
    tool_use_id: task.tool, task_type: 'local_bash', is_backgrounded: false });
  h.sess.child.backgroundTasks = async id => id === task.tool;
  const request = await backgroundOwnedTask({ session: h.sess, convId: h.sess.convId, jobId,
    toolUseId: task.tool, isCurrent: session => session === h.sess });
  assert.equal(request.ok, true);
  h.ingest({ type: 'system', subtype: 'task_updated', task_id: task.id, run_id: task.run,
    tool_use_id: task.tool, patch: { is_backgrounded: true } });
  h.ingest(commandResult(task, { backgroundTaskId: task.id }));
  h.ingest(success({ user_message_uuid: jobId, num_turns: 1, result: 'The build is running.' }));
  assertWaiting(h, jobId);
  stopBuildInline(h, task);
  assertWaiting(h, jobId);
  const text = 'The build was stopped.';
  h.ingest({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  h.ingest(success({ user_message_uuid: jobId, num_turns: 1, result: text }));
  assertFinal(h, jobId, text);
});

test('document preview keeps the active monitor until its notification has produced an answer', () => {
  const patches = [], jobId = 'preview-run';
  const h = liveRun(jobId);
  h.sess.monitorPresentation = new MonitorTurnPresentation({ update: patch => patches.push(patch) });
  startDocumentPreview(h, jobId);
  h.ingest(success({ user_message_uuid: jobId, result: '文档预览已打开。' }));
  assertWaiting(h, jobId);
  assert.deepEqual(patches, [{ runId: jobId, status: 'running' }]);
  const thumbnail = { id: 'preview-thumbnail', tool: 'preview-call' };
  terminalNotification(h, thumbnail);
  assertWaiting(h, jobId);
  consumeNotification(h, thumbnail);
  h.ingest({ type: 'assistant', message: { content: [{ type: 'text', text: '缩略图已生成。' }] } });
  h.ingest(notificationResult(thumbnail, '缩略图已生成。'));
  assertFinal(h, jobId, '缩略图已生成。');
  assert.equal(h.sess.recycleReason, undefined);
  h.sess.monitorPresentation.recycled('闲置超时');
  assert.deepEqual(patches.map(patch => patch.status), ['running', 'completed']);
});

test('a preview interrupted by native exit is marked recycled only after confirmed process closure', async () => {
  const patches = [], jobId = 'interrupted-preview';
  let confirm;
  const closed = new Promise(resolve => { confirm = resolve; });
  const h = liveRun(jobId, { nativeClose: () => closed });
  h.sess.monitorPresentation = new MonitorTurnPresentation({ update: patch => patches.push(patch) });
  startDocumentPreview(h, jobId);
  h.ingest(success({ user_message_uuid: jobId, result: '文档预览已打开。' }));
  assertWaiting(h, jobId);
  h.exit(-1);
  assert.deepEqual(patches.map(patch => patch.status), ['running']);
  confirm({ stopConfirmed: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(patches.map(patch => patch.status), ['running', 'recycled']);
  assert.equal(patches[1].runId, jobId);
  assert.equal(h.events.filter(event => event.type === 'job-done').length, 1);
});

test('Miracle waits for the batch command and its monitor before running the next stage', () => {
  const jobId = 'miracle-run', h = liveRun(jobId);
  const batch = { name: 'Bash', id: 'batch', tool: 'batch-call', run: 'batch-01' };
  const monitor = { name: 'Monitor', id: 'watch', tool: 'watch-call', run: 'watch-01' };
  h.ingest(streamStart(jobId));
  launchCommand(h, batch);
  launchCommand(h, monitor);
  h.ingest(success({ user_message_uuid: jobId, result: '后台续跑中。' }));
  assertWaiting(h, jobId);

  terminalNotification(h, batch);
  assertWaiting(h, jobId);
  terminalNotification(h, monitor);
  h.ingest(orphanResult());
  h.ingest(success({ user_message_uuid: jobId, result: '较早发送的阶段回复。' }));
  assertWaiting(h, jobId);
  const text = '已读取授权结果并完成下一阶段。';
  h.ingest({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'read-batch', name: 'Read', input: { file_path: 'batch.json' } }] } });
  h.ingest({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read-batch', content: '2/2' }] } });
  // The SDK folds the monitor completion into the ongoing Bash notification reply.
  // Only one result follows, carrying the Bash run id and no new user input.
  consumeNotification(h, monitor);
  h.ingest({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  h.ingest(notificationResult(batch, text));
  assertFinal(h, jobId, text);
  assert.ok(h.events.some(event => event.jobId === jobId && event.message?.content?.[0].id === 'read-batch'));
});

test('Reify progress notifications keep the original turn through the build checks and report write', () => {
  const jobId = 'reify-run', h = liveRun(jobId);
  const monitor = { name: 'Monitor', id: 'build', tool: 'build-watch', run: 'build-01' };
  h.ingest(streamStart(jobId));
  launchCommand(h, monitor);
  h.ingest(success({ user_message_uuid: jobId, result: '已开始监控编译。' }));
  assertWaiting(h, jobId);
  // Monitor samples have no tool-use-id or status. Each can lead to its own SDK result.
  for (const sample of ['编译进行中', '编译即将结束']) {
    const progress = { id: monitor.id };
    h.ingest(taskNotification(progress, `<summary>Monitor event</summary><event>${sample}</event>`));
    h.ingest(notificationResult(progress, sample));
    assertWaiting(h, jobId);
  }
  h.ingest({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  h.ingest(success({ user_message_uuid: jobId, result: '已得到最后一次进度。' }));
  assertWaiting(h, jobId);
  terminalNotification(h, monitor);
  // A separate echoed user frame need not accompany this notification.
  h.ingest(orphanResult());
  assertWaiting(h, jobId);
  const blocks = [
    { type: 'tool_use', id: 'verify-build', name: 'Bash', input: { command: 'check-build' } },
    { type: 'tool_use', id: 'write-report', name: 'Write', input: { file_path: 'report.md', content: 'PASS' } },
  ];
  for (const block of blocks) {
    h.ingest({ type: 'assistant', message: { content: [block] } });
    h.ingest({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: block.id, content: 'OK' }] } });
  }
  const text = '编译成功，已验证并写入报告。';
  h.ingest({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  h.ingest(notificationResult(monitor, text));
  assertFinal(h, jobId, text);
  const accepted = h.events.filter(event => event.jobId === jobId && event.type === 'assistant')
    .flatMap(event => event.message.content).filter(block => block.type === 'tool_use').map(block => block.id);
  assert.deepEqual(accepted, ['build-watch', 'verify-build', 'write-report']);
});

for (const type of ['local_bash', 'monitor_ws']) {
  test(type + ' Monitor finishes on its actual follow-up when the stop notification is late or missing', () => {
    const jobId = 'observe-preview', h = liveRun(jobId);
    const task = { name: 'Monitor', id: 'preview', tool: 'watch', run: 'preview-01', type };
    h.ingest(streamStart(jobId));
    launchCommand(h, task);
    h.ingest(success({ user_message_uuid: jobId, num_turns: 1, result: 'Watching the preview.' }));
    h.ingest({ type: 'system', subtype: 'task_updated', task_id: task.id, run_id: task.run, patch: { status: 'killed' } });
    h.ingest({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
    assertWaiting(h, jobId);

    h.sess.turnRouter.ownedCommands.observeSubmittedPrompt({ prompt:
      '<task-notification><task-id>preview</task-id><summary>Monitor event</summary><event>Closed.</event></task-notification>' });
    h.ingest({ type: 'system', subtype: 'init' });
    if (type === 'local_bash') {
      h.ingest({ type: 'system', subtype: 'task_notification', task_id: task.id, tool_use_id: task.tool,
        run_id: task.run, status: 'stopped' });
    }
    h.ingest(orphanResult());
    assertWaiting(h, jobId);
    const text = 'The preview watcher closed.';
    h.ingest({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    const origin = type === 'monitor_ws' ? { kind: 'task-notification' } : { kind: 'task-notification', producer: 'session-task' };
    h.ingest(success({ num_turns: 1, origin, result: text }));
    assertFinal(h, jobId, text);
  });
}

test('an old human result after the terminal notification echo cannot close the waiting job', () => {
  const jobId = 'deferred-result', h = liveRun(jobId);
  const task = { name: 'Monitor', id: 'thumbnail', tool: 'watch', run: 'thumbnail-01' };
  h.ingest(streamStart(jobId));
  launchCommand(h, task);
  const earlier = success({ user_message_uuid: jobId, user_message_uuids: [jobId], num_turns: 1, result: '缩略图正在生成。' });
  h.ingest(earlier);
  terminalNotification(h, task);
  consumeNotification(h, task);
  h.ingest(earlier);
  assertWaiting(h, jobId);
  h.ingest({ type: 'assistant', message: { content: [{ type: 'text', text: '缩略图生成成功。' }] } });
  h.ingest(notificationResult(task, '缩略图生成成功。'));
  assertFinal(h, jobId, '缩略图生成成功。');
});

test('foreign task replies during an owned wait never reach the running turn', () => {
  const jobId = 'owned-wait', h = liveRun(jobId);
  const task = { name: 'Bash', id: 'current', tool: 'current-call', run: 'current-01' };
  const foreign = { id: 'previous', tool: 'previous-call', run: 'previous-01' };
  h.ingest(streamStart(jobId));
  launchCommand(h, task);
  h.ingest(success({ user_message_uuid: jobId, result: 'waiting' }));
  const count = h.events.length;
  terminalNotification(h, foreign);
  consumeNotification(h, foreign);
  h.ingest({ type: 'assistant', uuid: 'foreign-output', message: { content: [{ type: 'text', text: 'foreign text' }] } });
  h.ingest(notificationResult(foreign, 'foreign result'));
  assert.equal(h.events.length, count, 'no foreign text, result or completion notification is published');
  terminalNotification(h, task);
  consumeNotification(h, task);
  h.ingest({ type: 'assistant', message: { content: [{ type: 'text', text: 'owned text' }] } });
  h.ingest(notificationResult(task, 'owned text'));
  assertFinal(h, jobId, 'owned text');
});

test('a child task notification cannot claim the root stream while a background command is finishing', () => {
  const jobId = 'parent-run', h = liveRun(jobId);
  const task = { name: 'Bash', id: 'job', tool: 'shell-call', run: 'own-01' };
  h.ingest(streamStart(jobId));
  launchCommand(h, task);
  h.ingest(success({ user_message_uuid: jobId, result: 'Waiting for the shell.' }));
  terminalNotification(h, task);
  const childNotice = taskNotification({ id: 'child-job', run: 'child-01' }, '<status>completed</status>');
  h.ingest({ ...childNotice, parent_tool_use_id: 'child-agent' });
  h.ingest({ type: 'assistant', message: { content: [{ type: 'text', text: 'Shell finished.' }] } });
  h.ingest(notificationResult(task, 'Shell finished.'));
  assertFinal(h, jobId, 'Shell finished.');
  assert.ok(h.events.some(event => event.type === 'assistant' && event.message.content[0].text === 'Shell finished.'));
  assert.ok(!h.events.some(event => event.uuid === childNotice.uuid));
});

test('a coalesced result naming the owned command can settle after an unrelated notification echo', () => {
  const jobId = 'coalesced', h = liveRun(jobId);
  const first = { name: 'Bash', id: 'first', tool: 'first-call', run: 'own-01' };
  const last = { name: 'Bash', id: 'last', tool: 'last-call', run: 'own-02' };
  h.ingest(streamStart(jobId));
  launchCommand(h, first); launchCommand(h, last);
  h.ingest(success({ user_message_uuid: jobId, result: 'Both running.' }));
  terminalNotification(h, first); terminalNotification(h, last);
  consumeNotification(h, { id: 'other-turn', run: 'foreign-run', tool: 'foreign-call' });
  h.ingest({ type: 'assistant', message: { content: [{ type: 'text', text: 'Unattributed text.' }] } });
  h.ingest({ ...notificationResult(first, ''), num_turns: 0 });
  assertWaiting(h, jobId);
  h.ingest(notificationResult(last, 'Both finished.'));
  assertFinal(h, jobId, 'Both finished.');
  assert.ok(!h.events.some(event => event.message?.content?.[0]?.text === 'Unattributed text.'));
});

test('a queued task completion without any client input stamp does not answer a newly started supplement', () => {
  const jobId = 'original', h = liveRun(jobId);
  const task = { name: 'Bash', id: 'build', tool: 'shell-call', run: 'build-01' };
  h.ingest({ ...streamStart(jobId), user_message_uuids: [jobId] });
  launchCommand(h, task);
  h.ingest(success({ user_message_uuid: jobId, user_message_uuids: [jobId], result: 'Building.' }));
  terminalNotification(h, task);
  h.sess.turnRouter.registerSupplement('follow-up');
  h.ingest({ type: 'command_lifecycle', command_uuid: 'follow-up', state: 'started' });
  h.ingest(notificationResult(task, 'Build completed.'));
  assertWaiting(h, jobId);
  h.ingest({ ...streamStart('follow-up'), user_message_uuids: ['follow-up'] });
  h.ingest(success({ user_message_uuid: 'follow-up', user_message_uuids: ['follow-up'], num_turns: 1, result: 'Answer to follow-up.' }));
  assertFinal(h, jobId, 'Answer to follow-up.');
});

for (const inline of [false, true]) test(`a fast background Agent waits for its ${inline ? 'inline' : 'separate'} parent summary`, () => {
  const jobId = 'review-document', h = liveRun(jobId);
  const task = { id: 'reviewer', run: 'review-01', tool: 'agent-call' };
  h.ingest(streamStart(jobId));
  h.ingest({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Agent', id: task.tool }] } });
  h.ingest({ type: 'system', subtype: 'task_started', task_id: task.id, tool_use_id: task.tool,
    run_id: task.run, task_type: 'local_agent', is_backgrounded: true });
  terminalNotification(h, task);
  h.ingest({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  h.ingest(success({ num_turns: 1, user_message_uuid: jobId, result: 'Review submitted.' }));
  assertWaiting(h, jobId);
  h.ingest(notificationResult({ ...task, run: 'other-run' }, 'Unrelated summary.'));
  assertWaiting(h, jobId);
  const text = 'The document review is complete.';
  if (inline) {
    consumeNotification(h, task);
    h.ingest({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    h.ingest(success({ num_turns: 1, result: text }));
  } else {
    h.ingest({ ...notificationResult(task, ''), num_turns: 0 });
    assertWaiting(h, jobId);
    h.ingest(notificationResult(task, text));
  }
  assertFinal(h, jobId, text);
});

test('only outstanding background Agent notifications block a host-stopped shell from using its SDK result', () => {
  const router = new LiveTurnRouter();
  router.begin('original');
  router.accept(streamStart('original'));
  const tool = id => router.accept({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Agent', id }] } });
  tool('foreground');
  router.accept({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'foreground' }] },
    tool_use_result: { agentId: 'foreground-agent', status: 'completed' } });
  assert.equal(router.hasUnconsumedAgentNotification(), false);
  const agent = { id: 'worker', tool: 'agent-call', run: '01' };
  tool(agent.tool);
  const start = { type: 'system', subtype: 'task_started', task_id: agent.id, tool_use_id: agent.tool,
    run_id: agent.run, task_type: 'local_agent', is_backgrounded: true };
  router.accept(start);
  const end = { ...start, subtype: 'task_notification', status: 'completed' };
  router.accept(end);
  router.accept({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  router.accept(success({ user_message_uuid: 'original', num_turns: 1, result: 'Started background work.' }));
  router.accept({ ...notificationResult(agent, 'child result'), parent_tool_use_id: agent.tool });
  assert.equal(router.hasUnconsumedAgentNotification(), true, 'the Agent finished, but its notification still awaits the parent');
  router.accept({ ...notificationResult(agent, ''), num_turns: 0 });
  assert.equal(router.hasUnconsumedAgentNotification(), true, 'zero-turn receipt alone cannot consume the model follow-up');
  router.accept(notificationResult(agent, 'The Agent report has been reviewed.'));
  router.accept(end);
  assert.equal(router.hasUnconsumedAgentNotification(), false, 'duplicate completion does not re-arm a finished notification');

  router.accept({ ...start, run_id: '02' });
  router.accept({ ...end, run_id: '02' });
  router.accept(notificationResult(agent, 'Duplicate summary of generation one.'));
  assert.equal(router.hasUnconsumedAgentNotification(), true);
  const next = { ...agent, run: '02' };
  router.accept(taskNotification(next, '<tool-use-id>agent-call</tool-use-id><status>completed</status>'));
  router.accept(success({ user_message_uuid: 'original', num_turns: 1, result: 'Previous reply.' }));
  assert.equal(router.hasUnconsumedAgentNotification(), true);
  router.accept({ type: 'assistant', message: { content: [{ type: 'text', text: 'Reviewed the second report.' }] } });
  router.accept(success({ num_turns: 1, result: 'Reviewed the second report.' }));
  assert.equal(router.hasUnconsumedAgentNotification(), false, 'the root turn consumed the inline notification');
});

test('a coalesced result consumes the preceding Agent receipt and the final Workflow notification', () => {
  const jobId = 'batch-review', h = liveRun(jobId);
  h.ingest(streamStart(jobId));
  const tasks = ['Agent', 'Workflow'].map(name => ({ name, id: name + '-id', run: name + '-run', tool: name + '-tool' }));
  for (const task of tasks) {
    h.ingest({ type: 'assistant', message: { content: [{ type: 'tool_use', name: task.name, id: task.tool }] } });
    h.ingest({ type: 'system', subtype: 'task_started', task_id: task.id, run_id: task.run, tool_use_id: task.tool,
      task_type: task.name === 'Agent' ? 'local_agent' : 'local_workflow', is_backgrounded: true });
    terminalNotification(h, task);
  }
  h.ingest(success({ user_message_uuid: jobId, num_turns: 1, result: 'Both submitted.' }));
  h.ingest({ ...notificationResult(tasks[0], ''), num_turns: 0 });
  assertWaiting(h, jobId);
  h.ingest(notificationResult(tasks[1], 'Both reviews complete.'));
  assertFinal(h, jobId, 'Both reviews complete.');
});

for (const stopFirst of [true, false]) test(`stopping the last shell ${stopFirst ? 'before' : 'after'} an Agent reply respects the parent result`, async () => {
  const jobId = 'review', h = liveRun(jobId);
  const agent = { id: 'worker', tool: 'agent-call', run: '01' };
  const shell = { name: 'Bash', id: 'shell', tool: 'shell-call', run: '02' };
  h.ingest(streamStart(jobId));
  launchCommand(h, shell);
  h.ingest({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Agent', id: agent.tool }] } });
  h.ingest({ type: 'system', subtype: 'task_started', task_id: agent.id, tool_use_id: agent.tool, run_id: agent.run,
    task_type: 'local_agent', is_backgrounded: true });
  terminalNotification(h, agent);
  h.ingest(success({ num_turns: 1, user_message_uuid: jobId, result: 'Work launched.' }));
  assertWaiting(h, jobId);
  const text = 'The Agent report has been reviewed.';
  h.sess.child.stopTask = async () => {
    h.ingest({ type: 'system', subtype: 'task_notification', task_id: shell.id, run_id: shell.run, tool_use_id: shell.tool, status: 'stopped' });
  };
  if (stopFirst) {
    assert.ok((await h.stopTask(shell.id)).ok);
    assertWaiting(h, jobId);
    h.ingest(notificationResult(agent, text));
  } else {
    h.ingest(notificationResult(agent, text));
    assertWaiting(h, jobId);
    assert.ok((await h.stopTask(shell.id)).ok);
  }
  assertFinal(h, jobId, text);
});

for (const [scenario, task, completionQueued] of [
  ['Miracle running shell', { name: 'Bash', id: 'batch', tool: 'batch-call', run: 'batch-01' }, false],
  ['Reify running monitor', { name: 'Monitor', id: 'watch', tool: 'watch-call', run: 'watch-01' }, false],
  ['Reify pending monitor notification', { name: 'Monitor', id: 'watch', tool: 'watch-call', run: 'watch-01' }, true],
]) {
  test(`Stop settles ${scenario} once and later SDK output cannot resume the turn`, async () => {
    const jobId = 'stopped-run';
    let closeCalls = 0, confirm;
    const closed = new Promise(resolve => { confirm = resolve; });
    const h = liveRun(jobId, { nativeClose() {
      closeCalls++;
      queueMicrotask(() => { h.exit(-1); confirm({ exitCode: -1, stopConfirmed: true }); });
      return closed;
    } });
    const stoppedTasks = [];
    h.sess.child.stopTask = async taskId => { stoppedTasks.push(taskId); };
    h.sess.child.whenClosed = () => closed;
    h.ingest(streamStart(jobId));
    launchCommand(h, task);
    h.ingest(success({ user_message_uuid: jobId, result: '等待任务。' }));
    if (completionQueued) terminalNotification(h, task);
    assertWaiting(h, jobId);
    const [response, secondClick] = await Promise.all([h.interrupt(), h.interrupt()]);
    assert.equal(response.aborted, true);
    assert.equal(response.settled, true);
    assert.deepEqual(secondClick, response);
    assert.deepEqual(stoppedTasks, completionQueued ? [] : [task.id]);
    assert.equal(closeCalls, 1);
    assert.equal(h.sess.busy, false);
    consumeNotification(h, task);
    h.ingest({ type: 'assistant', message: { content: [{ type: 'text', text: 'late text' }] } });
    h.ingest(notificationResult(task, 'late text'));
    const done = h.events.filter(event => event.type === 'job-done');
    assert.equal(done.length, 1);
    assert.equal(done[0].jobId, jobId);
    assert.equal(done[0].aborted, true);
    assert.equal(h.events.at(-1), done[0]);
    assert.equal(h.pushes.length, 0);
  });
}

test('a rejected command stop is retryable without closing the live SDK control channel', async () => {
  const jobId = 'retry-stop', task = { name: 'Bash', id: 'work', tool: 'worker', run: 'work-01' };
  let closes = 0;
  const h = liveRun(jobId, { nativeClose: async () => {
    closes++;
    h.exit(-1);
    return { exitCode: -1, stopConfirmed: true };
  } });
  const attempts = [];
  h.sess.child.stopTask = async id => {
    attempts.push(id);
    if (attempts.length === 1) throw new Error('temporary stop failure');
  };
  h.sess.child.interrupt = async () => ({});
  h.ingest(streamStart(jobId));
  launchCommand(h, task);
  h.ingest(success({ user_message_uuid: jobId, result: '任务仍在执行。' }));
  const pending = await h.interrupt();
  assert.equal(pending.settled, false);
  assert.equal(pending.pending, true);
  assert.equal(closes, 0);
  assertWaiting(h, jobId);
  const stopped = await h.interrupt();
  assert.equal(stopped.aborted, true);
  assert.equal(stopped.settled, true);
  assert.deepEqual(attempts, [task.id, task.id]);
  assert.equal(closes, 1);
  assert.equal(h.events.filter(event => event.type === 'job-done' && event.aborted).length, 1);
});

test('late document preview text stays with its finished turn after a new user message', async t => {
  const config = await fs.promises.mkdtemp(path.join(tmpdir(), 'relay-document-preview-'));
  const sessionId = randomUUID(), original = randomUUID(), next = randomUUID();
  const project = path.join(config, 'projects', 'preview-fixture'), file = path.join(project, sessionId + '.jsonl');
  await fs.promises.mkdir(project, { recursive: true });
  await fs.promises.writeFile(file, '');
  const patches = [], h = liveRun(original);
  const presentation = new MonitorTurnPresentation({ update: patch => patches.push(patch) });
  h.sess.monitorPresentation = presentation;
  t.after(async () => { const reader = presentation.reader; presentation.reset(); await reader?.refresh(); await fs.promises.rm(config, { recursive: true, force: true }); });
  presentation.setTranscript({ session_id: sessionId, transcript_path: file }, h.sess.launchSpec, config);
  startDocumentPreview(h, original);
  h.ingest({ type: 'system', subtype: 'task_notification', task_id: 'preview-thumbnail', tool_use_id: 'preview-call', status: 'completed' });
  const boundary = randomUUID();
  const preview = { id: 'preview-thumbnail', tool: 'preview-call' };
  consumeNotification(h, preview);
  h.ingest({ type: 'assistant', uuid: boundary, message: { content: [{ type: 'text', text: '文档预览已打开。' }] } });
  h.ingest(notificationResult(preview, '文档预览已打开。'));
  assert.equal(h.events.at(-1).backgroundActivity.status, 'completed');
  assert.equal(h.sess.busy, false); assert.equal(h.sess.recycleReason, undefined);
  // Establish the cutoff and first tail read before appending the delayed SDK output.
  assert.equal(presentation.turn.boundary.lastMessageUuid, boundary);
  await presentation.reader.refresh();

  h.sess.busy = true; h.sess.jobId = next; h.sess.onEvent = evt => h.events.push(evt); h.sess.turnRouter.begin(next);
  const root = randomUUID(), outputId = randomUUID();
  const row = (uuid, parentUuid, type, fields) => ({ uuid, parentUuid, type, sessionId, isSidechain: false, ...fields });
  const records = [row(root, boundary, 'user', { promptSource: 'system', turnOrigin: 'task_notification',
    origin: { kind: 'task-notification', producer: 'session-task' }, message: { role: 'user',
      content: '<task-notification><task-id>preview-thumbnail</task-id><tool-use-id>preview-call</tool-use-id><status>completed</status></task-notification>' } }),
    row(outputId, root, 'assistant', { message: { role: 'assistant', content: [{ type: 'text', text: '缩略图已生成。' }] } })];
  await fs.promises.appendFile(file, records.map(row => JSON.stringify(row) + '\n').join(''));
  // The new send exists before its own reply starts. Deliver the old native
  // notification and text on the existing SDK path, as well as on disk.
  h.ingest(records[0]); h.ingest(records[1]);
  assert.ok(!h.events.some(evt => evt.jobId === next && evt.uuid === outputId));
  h.ingest(streamStart(next));
  await presentation.reader.refresh();
  h.ingest(success({ user_message_uuid: next, result: '第二份文档已打开。' }));
  assert.deepEqual(patches.filter(patch => patch.text),
    [{ runId: original, messageId: outputId, text: '缩略图已生成。' }]);
  const done = h.events.filter(evt => evt.type === 'job-done');
  assert.deepEqual(done.map(evt => evt.jobId), [original, next]);
  assert.equal(done[1].finalResult.result, '第二份文档已打开。'); assert.equal(done[1].backgroundActivity, undefined);
  assert.equal(h.pushes.length, 0);
});

test('rejected old replies cannot contaminate current timing or recovery diagnostics', () => {
  const { observer, events, ingest } = liveRun();
  ingest({ type: 'system', subtype: 'init', session_id: 'same-session', plugin_errors: [{ plugin: 'inline[0]', type: 'generic-error' }] });
  observer.beginTurn();
  ingest({ type: 'stream_event', session_id: 'same-session', user_message_uuid: 'old-user',
    resume_reason: 'host_draining', first_text_post_ms: 999,
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'stale' } } });
  ingest(success({ session_id: 'same-session', user_message_uuid: 'old-user', startup_failure_reason: 'proxy_invalid' }));
  assert.equal(observer.snapshot().timing.firstVisibleMs, undefined);
  assert.equal(observer.snapshot().diagnostics.recovery, undefined);
  assert.equal(observer.snapshot().diagnostics.startupFailure, undefined);
  ingest(streamStart('new-user'));
  ingest({ type: 'stream_event', session_id: 'same-session',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'current' } } });
  ingest(success({ session_id: 'same-session', result: 'done' }));
  const result = events.find(event => event.type === 'result');
  assert.equal(typeof result.relay_diagnostics.timing.hostFirstTextMs, 'number');
  assert.equal(result.relay_diagnostics.recovery, undefined);
  assert.equal(result.relay_diagnostics.startupFailure, undefined);
  assert.equal(result.relay_diagnostics.pluginErrors.count, 1);
});

for (const [label, terminal] of [
  ['permission denial', { permission_denials: [{ tool_name: 'Agent' }] }],
  ['stream abort', { terminal_reason: 'aborted_streaming' }],
  ['tool abort', { terminal_reason: 'aborted_tools' }],
  ['error flag', { is_error: true }],
  ['error subtype', { subtype: 'error_during_execution' }],
  ['missing success subtype', { subtype: undefined }],
]) {
  test(`orchestrate ${label} finishes without sending a repair even when the result claims to wait`, () => {
    const { sess, events, pushes, ingest } = liveRun('new-user', { orchestrate: true });
    ingest(streamStart('new-user'));
    const result = success({ result: '子任务正在等待完成', ...terminal });
    ingest(result);
    assert.equal(sess.busy, false);
    assert.equal(pushes.length, 0);
    assert.equal(events.filter(event => event.type === 'job-done').length, 1);
    assert.strictEqual(events.at(-1).finalResult, result);
  });
}

test('successful orchestrate false-wait remains eligible for bounded repair within the same run', () => {
  const { sess, events, pushes, ingest } = liveRun('new-user', { orchestrate: true });
  ingest(streamStart('new-user'));
  ingest(success({ result: '子任务正在等待完成' }));
  assert.equal(sess.busy, true);
  assert.equal(sess.jobId, 'new-user');
  assert.equal(pushes.length, 1);
  assert.equal(sess.orchRepairAttempts, 1);
  assert.equal(events.some(event => event.type === 'job-done'), false);
});

test('success with a rejected tool waits for an already-running child and never pushes a repair', () => {
  const { sess, events, pushes, ingest } = liveRun('new-user', { orchestrate: true });
  ingest(streamStart('new-user'));
  ingest({ type: 'system', subtype: 'task_started', task_id: 'already-running', tool_use_id: 'child-call', task_type: 'local_agent' });
  const denial = { permission_denials: [{ tool_name: 'PowerShell' }] };
  ingest(success({ result: '子任务正在等待完成', ...denial }));
  assert.equal(sess.busy, true); assert.equal(pushes.length, 0);
  assert.equal(events.some(event => event.type === 'job-done'), false);
  ingest({ type: 'system', subtype: 'task_notification', task_id: 'already-running', tool_use_id: 'child-call', status: 'completed' });
  ingest(success({ result: 'final answer with limitations', ...denial }));
  assert.equal(sess.busy, false); assert.equal(pushes.length, 0);
  assert.equal(events.at(-1).finalResult.result, 'final answer with limitations');
  assert.equal(events.filter(event => event.type === 'job-done').length, 1);
});

test('success with a rejected tool respects SDK queued turns without injecting a new send', () => {
  const { sess, events, pushes, ingest } = liveRun('new-user', { keepAlive: false });
  ingest(streamStart('new-user'));
  const denial = { permission_denials: [{ tool_name: 'PowerShell' }] };
  ingest(success({ user_message_uuid: 'new-user', result: '', queued_turn_count: 1, ...denial }));
  assert.equal(sess.busy, true); assert.equal(events.some(event => event.type === 'job-done'), false);
  ingest(success({ user_message_uuid: 'new-user', result: 'complete', queued_turn_count: 0, ...denial }));
  assert.equal(sess.busy, false); assert.equal(pushes.length, 0);
});

test('camel-case child result cannot finish its live parent or replace parent timing', () => {
  const { sess, events, ingest } = liveRun();
  ingest(streamStart('new-user'));
  sess.turnRouter.toolIds.add('child-tool');
  ingest(success({ parentToolUseId: 'child-tool', result: 'child output', duration_ms: 5 }));
  assert.equal(sess.busy, true);
  assert.equal(events.filter(event => event.type === 'job-done').length, 0);
  assert.equal(events.at(-1).parent_tool_use_id, 'child-tool');
  ingest(success({ result: 'parent delivered', duration_ms: 300 }));
  assert.equal(sess.busy, false);
  assert.equal(events.at(-1).finalResult.result, 'parent delivered');
});

test('resume orphan notification cannot complete the new send before its actual reply', () => {
  const { sess, events, ingest } = liveRun();
  ingest({
    type: 'system', subtype: 'task_notification', task_id: 'previous-shell', status: 'stopped',
    summary: 'No completion record was found for this background shell command from the previous session.',
  });
  // The send acknowledgement can precede the orphan's synthetic result.
  ingest({ type: 'user', uuid: 'new-user', message: { content: 'new request' } });
  ingest(orphanResult());
  assert.equal(sess.busy, true);
  assert.equal(events.some((event) => event.type === 'job-done'), false);
  assert.equal(events.some((event) => event.subtype === 'task_notification'), false);

  ingest(streamStart('new-user'));
  ingest({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'actual reply' } } });
  ingest({ type: 'assistant', message: { id: 'reply', content: [{ type: 'text', text: 'actual reply' }] } });
  const finalResult = success({ user_message_uuid: 'new-user', result: 'actual reply', num_turns: 1 });
  ingest(finalResult);
  assert.equal(sess.busy, false);
  assert.equal(events.filter((event) => event.type === 'job-done').length, 1);
  assert.strictEqual(events.at(-1).finalResult, finalResult);
  assert.equal(events.filter((event) => event.type === 'stream_event').length, 2);
});

test('an unknown old notification blocks its untagged meta reply until the current send replies', () => {
  const { sess, events, ingest } = liveRun();
  ingest({ type: 'user', message: { content: '<task-notification><task-id>old-shell</task-id></task-notification>' } });
  ingest(streamStart(null, 'old-meta'));
  ingest({ type: 'assistant', message: { content: [{ type: 'text', text: 'old task output' }] } });
  ingest(orphanResult());
  assert.equal(events.length, 0);
  assert.equal(sess.busy, true);
  ingest(streamStart('new-user', 'current'));
  ingest(success({ user_message_uuid: 'new-user', result: 'current reply' }));
  assert.equal(events.at(-1).type, 'job-done');
});

test('foreign first-frame UUID rejects following untagged text and old success/error results', () => {
  const { sess, events, ingest } = liveRun();
  ingest(streamStart('old-user'));
  ingest({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'old' } } });
  ingest(success({ user_message_uuid: 'old-user', result: 'old reply' }));
  ingest({ type: 'result', subtype: 'error_during_execution', is_error: true, origin: { kind: 'task-notification' } });
  assert.equal(sess.busy, true);
  assert.equal(events.length, 0);
  ingest(streamStart('new-user'));
  ingest(success({ user_message_uuid: 'new-user', result: 'new reply' }));
  assert.equal(events.at(-1).finalResult.result, 'new reply');
});

test('idle traffic and a previous completed stream cannot attach themselves to a new run', () => {
  const router = new LiveTurnRouter();
  router.begin('old-user');
  assert.ok(router.accept(streamStart('old-user')));
  router.end();
  assert.equal(router.accept(success({ result: 'idle result' })), null);
  router.begin('new-user');
  assert.equal(router.accept({ type: 'assistant', message: { content: [{ type: 'text', text: 'late old text' }] } }), null);
  assert.ok(router.accept(streamStart('new-user')));
  assert.ok(router.accept({ type: 'stream_event', event: { type: 'message_stop' } }));
});

test('an orphan notification seen during prewarm keeps its foreign boundary across the next send', () => {
  const router = new LiveTurnRouter();
  assert.equal(router.accept({ type: 'system', subtype: 'task_notification', task_id: 'old-task', status: 'stopped' }), null);
  router.begin('new-user');
  assert.equal(router.accept({ type: 'assistant', message: { content: [{ type: 'text', text: 'old meta reply' }] } }), null);
  assert.equal(router.accept(orphanResult()), null);
  assert.ok(router.accept(streamStart('new-user')));
  assert.ok(router.accept(success({ user_message_uuid: 'new-user', result: 'current' })));
});

test('an unrelated meta error without any reply cannot fail the pending user send', () => {
  const { sess, events, ingest } = liveRun();
  ingest({ type: 'result', subtype: 'error_during_execution', is_error: true, origin: { kind: 'task-notification' } });
  assert.equal(sess.busy, true);
  assert.equal(events.length, 0);
});

test('real Agent notification continuation is preserved and only its final result completes the run', () => {
  const { sess, events, ingest } = liveRun();
  ingest(streamStart('new-user'));
  ingest({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-call', name: 'Agent' }] } });
  ingest({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'agent-1', task_type: 'local_agent' }] });
  ingest({ type: 'system', subtype: 'task_started', task_id: 'agent-1', tool_use_id: 'agent-call', task_type: 'local_agent' });
  ingest(success({ user_message_uuid: 'new-user', result: 'waiting' }));
  assert.equal(sess.busy, true);
  ingest({ type: 'system', subtype: 'task_notification', task_id: 'agent-1', tool_use_id: 'agent-call', status: 'completed' });
  ingest({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  ingest(orphanResult());
  assert.equal(sess.busy, true, 'even an owned notification-only result is not the final summary');
  ingest(streamStart(null, 'agent-summary'));
  ingest({ type: 'assistant', message: { id: 'agent-summary', content: [{ type: 'text', text: 'complete summary' }] } });
  const finalResult = success({ origin: { kind: 'task-notification' }, num_turns: 1, duration_api_ms: 20, result: 'complete summary' });
  ingest(finalResult);
  assert.equal(sess.busy, false);
  assert.equal(events.filter((event) => event.type === 'job-done').length, 1);
  assert.strictEqual(events.at(-1).finalResult, finalResult);
});

test('startup/session failures without UUID still settle a waiting run', () => {
  const { sess, events, ingest } = liveRun();
  ingest({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['startup failed'] });
  assert.equal(sess.busy, false);
  assert.equal(events.at(-1).finalResult.is_error, true);
});

test('a zero process exit without a real terminal result is an incomplete run, never success', () => {
  const { sess, events, ingest, exit } = liveRun();
  ingest(orphanResult());
  exit(0);
  assert.equal(sess.busy, false);
  assert.equal(events.at(-1).type, 'job-done');
  assert.equal(events.at(-1).exitCode, -1);
  assert.match(events.at(-1).error, /最终结果/);
  assert.equal(events.at(-1).finalResult, undefined);
});

test('a process exit after a completed run does not emit a second terminal event', () => {
  const { events, ingest, exit } = liveRun();
  ingest(streamStart('new-user'));
  ingest(success({ user_message_uuid: 'new-user', result: 'final' }));
  exit(0);
  assert.equal(events.filter((event) => event.type === 'job-done').length, 1);
});

test('interrupt result without UUID completes even while an old reply was being ignored', () => {
  const { sess, events, ingest } = liveRun();
  ingest(streamStart('old-user'));
  sess.turnRouter.interrupt();
  ingest({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'interrupted' });
  assert.equal(sess.busy, false);
  assert.equal(events.at(-1).type, 'job-done');
  sess.turnRouter.begin('next-user');
  assert.ok(sess.turnRouter.accept(streamStart('next-user')));
});

test('a success-shaped aborted result can settle a pre-reply interrupt despite queued input', () => {
  const { sess, events, ingest } = liveRun();
  ingest(streamStart('old-user'));
  sess.turnRouter.interrupt();
  ingest(success({ terminal_reason: 'aborted_streaming', result: '', queued_turn_count: 1 }));
  assert.equal(sess.busy, false);
  assert.equal(events.at(-1).finalResult.terminal_reason, 'aborted_streaming');
});

test('interrupt receipt with surviving queued sends recycles before reporting a preserved session', async () => {
  const interruptStart = source.indexOf('async function interruptLiveTurn(sess) {');
  const interruptStop = source.indexOf('// IPC: 中止任务', interruptStart);
  let killed = false;
  const router = new LiveTurnRouter();
  router.begin('new-user');
  const context = { TaskClock: require('../src/main/tasks/task-clock').TaskClock,
    console: { log() {}, warn() {} },
    cancelPendingLiveInput: require('../src/main/live/live-mcp-dispatch').cancelPendingLiveInput,
    withLiveControlTimeout: (promise) => promise,
    waitForLiveTurnIdle() { throw new Error('must not reuse a session with surviving input'); },
    killLiveSession() { killed = true; },
  };
  context.liveTurnControls = new (require('../src/main/live/live-turn-control').LiveTurnControls)({
    cancelPendingInput: context.cancelPendingLiveInput, settleUnsent() {},
    withTimeout: context.withLiveControlTimeout, waitForIdle: context.waitForLiveTurnIdle, killSession: context.killLiveSession,
  });
  vm.runInNewContext(`${source.slice(interruptStart, interruptStop)}\nglobalThis.interrupt = interruptLiveTurn;`, context);
  const outcome = await context.interrupt({
    jobId: 'new-user', convId: 'conversation', turnRouter: router,
    child: { async interrupt() { return { still_queued: ['new-user'] }; } },
  });
  assert.equal(killed, true);
  assert.equal(outcome.preservedSession, false);
  assert.equal(outcome.fallback, true);
});

test('queued sends prevent completion even when Agent keep-alive is disabled', () => {
  const { sess, events, ingest } = liveRun('new-user', { keepAlive: false });
  ingest(streamStart('new-user'));
  ingest(success({ user_message_uuid: 'new-user', result: 'first', queued_turn_count: 1 }));
  assert.equal(sess.busy, true);
  sess.turnRouter.addSend('next-send');
  ingest(streamStart('next-send'));
  ingest(success({ user_message_uuid: 'next-send', result: 'second' }));
  assert.equal(events.filter((event) => event.type === 'job-done').length, 1);
  assert.equal(events.at(-1).finalResult.result, 'second');
});

test('internal repair send shares the Relay run but receives its own SDK reply UUID', () => {
  const router = new LiveTurnRouter();
  router.begin('original');
  assert.ok(router.accept(streamStart('original')));
  router.addSend('repair');
  assert.ok(router.accept(streamStart('repair')));
  assert.ok(router.accept({ type: 'assistant', message: { content: [{ type: 'text', text: 'repaired' }] } }));
  assert.ok(router.accept(success({ user_message_uuid: 'repair', result: 'repaired' })));
  assert.equal(router.accept(success({ user_message_uuid: 'unrelated', result: 'foreign' })), null);
});

test('legacy SDK replies without UUID still complete and missing fields do not make orphan results final', () => {
  const { sess, events, ingest } = liveRun();
  ingest({ type: 'assistant', message: { content: [{ type: 'text', text: 'legacy reply' }] } });
  ingest(success({ result: 'legacy reply' }));
  assert.equal(sess.busy, false);
  assert.equal(events.at(-1).finalResult.result, 'legacy reply');
});

test('real live dispatch filters old agent runs before both task state and activity publication', () => {
  const { sess, events, ingest } = liveRun();
  ingest(streamStart('new-user'));
  const start = run_id => ({ type: 'system', subtype: 'task_started', task_id: 'resumed-agent', run_id, task_type: 'local_agent', description: 'Run ' + run_id });
  ingest(start('001')); ingest(start('002'));
  const boundary = events.length;
  ingest({ ...start('001'), subtype: 'task_updated', patch: { status: 'failed', error: 'Old failed' } });
  ingest({ ...start('001'), subtype: 'task_notification', status: 'failed', summary: 'Old failed' });
  ingest({ type: 'user', origin: { kind: 'task-notification', runId: '001' },
    message: { content: '<task-notification><task-id>resumed-agent</task-id><status>failed</status></task-notification>' } });
  assert.equal(events.length, boundary, 'old events never reach renderer, persistence or resource consumers');
  assert.equal(sess.asyncAgentTracker.size, 1); assert.equal(sess.backgroundTaskTracker.size, 1);
  ingest({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'resumed-agent', run_id: '001', task_type: 'local_agent', description: 'Old snapshot' }] });
  assert.equal(events.at(-1).tasks[0].run_id, '002');
  global.window = {}; delete require.cache[require.resolve('../renderer/activity-stream')]; require('../renderer/activity-stream');
  const activity = global.window.RelayActivity, state = activity.createState();
  for (const event of events) activity.ingest(state, event);
  const item = state.items.find(item => item.taskId === 'resumed-agent');
  assert.equal(item.status, 'running'); assert.equal(item.title, 'Run 002');
  ingest(success({ result: 'waiting on newest generation' }));
  assert.equal(sess.busy, true);
  ingest({ ...start('002'), subtype: 'task_notification', status: 'completed', summary: 'Current complete' });
  const closed = events.length;
  ingest(start('002'));
  ingest({ ...start('002'), subtype: 'task_progress', description: 'Late progress' });
  ingest({ ...start('002'), subtype: 'task_updated', patch: { status: 'running' } });
  assert.equal(events.length, closed, 'a terminal generation must not restart the activity row');
  ingest({ type: 'system', subtype: 'background_tasks_changed', tasks: [start('002')] });
  assert.deepEqual(events.at(-1).tasks, []);
  ingest(success({ result: 'All complete' }));
  assert.equal(sess.busy, false);
  assert.equal(events.filter(event => event.type === 'job-done').length, 1);
});

test('a native exit warning follows the finished run even after it is recycled', () => {
  const sessionId = randomUUID(), calls = [];
  const h = liveRun('original', { backgroundTurnHistory: {
    recordSessionWritesLost(conversationId, event, owners) { calls.push([conversationId, event, owners.get(sessionId)]); },
  } });
  h.ingest({ type: 'system', subtype: 'init', session_id: sessionId });
  h.ingest({ ...streamStart('original'), session_id: sessionId });
  h.ingest(success({ result: 'done', session_id: sessionId, user_message_uuid: 'original' }));
  assert.equal(h.sess.busy, false);
  h.sess.dead = true;
  const warning = { type: 'system', subtype: 'session_writes_lost', session_id: sessionId, uuid: randomUUID(),
    error_code: 'ENOSPC', lost: ['transcript'], transcript_session_ids: [sessionId] };
  h.ingest({ ...warning, session_id: randomUUID() });
  h.ingest({ ...warning, agent_id: 'foreign' });
  h.ingest(warning);
  assert.deepEqual(calls, [[h.sess.convId, warning, 'original']]);
  assert.equal(h.events.filter(event => event.type === 'job-done').length, 1);
});
