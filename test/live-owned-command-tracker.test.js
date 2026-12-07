'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LiveOwnedCommandTracker } = require('../src/main/live/live-owned-command-tracker');

function setup() {
  const tracker = new LiveOwnedCommandTracker();
  const ingest = event => tracker.ingest(event);
  const tool = (id, name) => ingest({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name }] } });
  const system = (subtype, fields) => ingest({ type: 'system', subtype, ...fields });
  const start = (task_id, tool_use_id, run_id, fields) => system('task_started', {
    task_id, tool_use_id, run_id, task_type: 'local_bash', ...fields,
  });
  const ended = (task_id, run_id) => system('task_notification', { task_id, run_id, status: 'completed' });
  const result = (runId, num_turns) => ingest({ type: 'result', subtype: 'success', num_turns,
    origin: { kind: 'task-notification', producer: 'session-task', runId }, result: num_turns ? 'verified' : '' });
  return { tracker, ingest, tool, system, start, ended, result };
}

test('a foreground Bash starts holding only when the SDK confirms its move to the background', () => {
  const { tracker, tool, start, system, result } = setup();
  tool('shell', 'Bash');
  start('job', 'shell', '01', { is_backgrounded: false });
  assert.equal(tracker.size, 0);
  assert.deepEqual(tracker.activeTaskIds(), []);
  system('task_updated', { task_id: 'job', run_id: '01', patch: { is_backgrounded: true } });
  assert.deepEqual(tracker.activeTaskIds(), ['job']);
  system('background_tasks_changed', { tasks: [{ task_id: 'job', run_id: '01', task_type: 'local_bash' }] });
  system('background_tasks_changed', { tasks: [] });
  assert.deepEqual(tracker.activeTaskIds(), []);
  assert.equal(tracker.size, 1, 'exiting the snapshot does not prove delivery');
  result(undefined, 1);
  assert.equal(tracker.size, 1, 'a monitor sample cannot answer a versioned terminal notice');
  result('01', 1);
  assert.equal(tracker.size, 0);
});

test('batch receipts on Windows wait for the real result even when its origin names the other command', () => {
  const { tracker, tool, start, ended, result } = setup();
  tool('batch', 'Bash');
  start('a', 'batch', '01', { is_backgrounded: true });
  tool('watch', 'Monitor');
  start('b', 'watch', '02');
  ended('a', '01'); ended('b', '02');
  result('01', 0);
  assert.equal(tracker.size, 2);
  result('foreign', 1);
  assert.equal(tracker.size, 2);
  result('02', 2);
  assert.equal(tracker.size, 0);
});

test('PowerShell is foreground unless its owned SDK tool result registers a background command', () => {
  const { tracker, tool, start, ingest, ended, result } = setup();
  tool('ps', 'PowerShell');
  start('ps-id', 'ps', '03', { is_backgrounded: false });
  assert.equal(tracker.size, 0);
  ingest({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'ps' }] },
    tool_use_result: { backgroundTaskId: 'ps-id' } });
  assert.deepEqual(tracker.activeTaskIds(), ['ps-id']);
  ended('ps-id', '03');
  result('03', 1);
  assert.equal(tracker.size, 0);
});

test('a quoted notification, stale result and unrelated notification cannot finish an owned command', () => {
  const { tracker, tool, start, ended, ingest, result } = setup();
  tool('shell', 'Bash'); start('job', 'shell', '02', { is_backgrounded: true });
  ended('job', '02');
  const original = { type: 'result', subtype: 'success', num_turns: 1, user_message_uuid: 'original' };
  const echo = { type: 'user', message: { content: '<task-notification><task-id>job</task-id><status>completed</status></task-notification>' } };
  ingest(echo); ingest(original);
  ingest({ ...echo, origin: { kind: 'task-notification', producer: 'session-task', runId: '02' } });
  ingest(original);
  assert.equal(tracker.size, 1);
  ingest({ type: 'assistant', message: { content: [{ type: 'text', text: 'follow-up' }] } });
  result('foreign', 1);
  assert.equal(tracker.size, 1);
  ingest(original); // the same user turn absorbed the terminal notice mid-call
  assert.equal(tracker.size, 0);
});

test('child, ambient, unknown and failed launches cannot retain the turn', () => {
  const { tracker, tool, start, system, ingest } = setup();
  tool('ambient-call', 'Monitor'); tool('child-call', 'Monitor'); tool('failed-call', 'Monitor');
  start('ambient', 'ambient-call', 'a', { ambient: true });
  start('child', 'child-call', 'b', { parent_task_id: 'parent' });
  start('unowned', 'unowned-call', 'c', { is_backgrounded: true });
  system('background_tasks_changed', { tasks: [{ task_id: 'unowned', run_id: 'c', task_type: 'local_bash' }] });
  for (const id of ['ambient', 'child', 'failed']) {
    ingest({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id + '-call', is_error: id === 'failed' }] },
      tool_use_result: { taskId: id } });
  }
  assert.equal(tracker.size, 0);
});

test('an unowned or older run of a reused task id never settles or takes ownership of this run', () => {
  const { tracker, tool, start, ended, result, system } = setup();
  tool('own', 'Monitor'); start('same-id', 'own', '02');
  ended('same-id', '01');
  result('01', 1);
  system('task_started', { task_id: 'same-id', tool_use_id: 'other', run_id: '03' });
  assert.deepEqual(tracker.activeTaskIds(), ['same-id']);
  assert.ok(tracker.ownsRun('02'));
  assert.equal(tracker.ownsRun('03'), false);
  ended('same-id', '02');
  result('02', 1);
  assert.equal(tracker.size, 0);
});

test('only a successful TaskStop receipt for its own requested task acknowledges an explicit stop', () => {
  const { tracker, tool, start, system, ingest } = setup();
  tool('shell', 'Bash'); start('target', 'shell', '01', { is_backgrounded: true });
  tool('other-shell', 'Bash'); start('other', 'other-shell', '02', { is_backgrounded: true });
  const stop = id => ingest({ type: 'assistant', message: { content: [
    { type: 'tool_use', name: 'TaskStop', id, input: { task_id: 'target' } },
  ] } });
  const receipt = (id, target, block = {}) => ({
    type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, ...block }] },
    tool_use_result: { task_id: target, task_type: 'local_bash', message: 'Successfully stopped task' },
  });

  ingest(receipt('unrelated-call', 'target'));
  stop('failed-stop'); ingest(receipt('failed-stop', 'target', { is_error: true }));
  stop('different-target'); ingest(receipt('different-target', 'other'));
  stop('child-receipt'); ingest({ ...receipt('child-receipt', 'target'), parent_tool_use_id: 'child' });
  stop('text-only'); ingest({ ...receipt('text-only', 'target', { content: '{"task_id":"target"}' }), tool_use_result: undefined });
  assert.deepEqual(tracker.activeTaskIds(), ['target', 'other']);

  stop('successful-stop');
  system('task_updated', { task_id: 'target', run_id: '01', patch: { status: 'killed' } });
  assert.equal(tracker.size, 2, 'a terminal edge alone still allows an SDK notification');
  ingest(receipt('successful-stop', 'target'));
  ingest(receipt('successful-stop', 'target')); // duplicate native delivery
  assert.deepEqual(tracker.activeTaskIds(), ['other']);
  ingest({ type: 'result', subtype: 'success', num_turns: 1, result: 'An earlier reply' });
  assert.equal(tracker.size, 2, 'an earlier reply cannot finish the stop');
  ingest({ type: 'assistant', message: { content: [{ type: 'text', text: 'Replacement is running' }] } });
  ingest({ type: 'result', subtype: 'success', num_turns: 0, result: '' });
  assert.equal(tracker.size, 2, 'an empty SDK receipt cannot finish the stop');
  ingest({ type: 'result', subtype: 'success', num_turns: 1, result: 'Replacement is running' });
  assert.equal(tracker.size, 1);
  assert.deepEqual(tracker.activeTaskIds(), ['other']);
});

test('a TaskStop acknowledgement from a previous task generation cannot release the replacement', () => {
  const { tracker, tool, start, ingest } = setup();
  tool('first', 'Bash'); start('job', 'first', '01', { is_backgrounded: true });
  ingest({ type: 'assistant', message: { content: [
    { type: 'tool_use', name: 'TaskStop', id: 'stop-original', input: { task_id: 'job' } },
  ] } });
  tool('second', 'Bash'); start('job', 'second', '02', { is_backgrounded: true });
  ingest({ type: 'user', tool_use_result: { task_id: 'job', task_type: 'local_bash' }, message: { content: [
    { type: 'tool_result', tool_use_id: 'stop-original' },
  ] } });
  ingest({ type: 'assistant', message: { content: [{ type: 'text', text: 'The request to stop has returned' }] } });
  ingest({ type: 'result', subtype: 'success', num_turns: 1 });
  assert.deepEqual(tracker.activeTaskIds(), ['job']);
  assert.equal(tracker.ownsRun('02'), true);
});

for (const taskType of ['local_bash', 'monitor_ws']) {
  test('an explicitly stopped ' + taskType + ' Monitor settles with its inline reply', () => {
    const { tracker, tool, start, system, ingest } = setup();
    tool('watch', 'Monitor'); start('observed', 'watch', '01', { task_type: taskType });
    ingest({ type: 'assistant', message: { content: [
      { type: 'tool_use', name: 'TaskStop', id: 'stop-watch', input: { task_id: 'observed' } },
    ] } });
    const stopped = () => system('task_notification', { task_id: 'observed', run_id: '01', status: 'stopped' });
    if (taskType === 'local_bash') stopped();
    ingest({ type: 'user', tool_use_result: { task_id: 'observed', task_type: taskType }, message: {
      content: [{ type: 'tool_result', tool_use_id: 'stop-watch' }],
    } });
    if (taskType === 'monitor_ws') stopped();
    assert.deepEqual(tracker.activeTaskIds(), []);
    assert.equal(tracker.size, 1);
    ingest({ type: 'result', subtype: 'success', num_turns: 0 });
    assert.equal(tracker.size, 1);
    ingest({ type: 'assistant', message: { content: [{ type: 'text', text: 'Stopped watching' }] } });
    ingest({ type: 'result', subtype: 'success', num_turns: 2, result: 'Stopped watching' });
    stopped();
    assert.equal(tracker.size, 0);
  });
}

const eventPrompt = id => '<task-notification>\n<task-id>' + id + '</task-id>\n<summary>Monitor event</summary>\n'
  + '<event>arbitrary output</event>\n</task-notification>';
const noticeResult = index => ({ type: 'result', subtype: 'success', num_turns: 1, result_index: index,
  origin: { kind: 'task-notification', producer: 'session-task' } });
const reply = { type: 'assistant', message: { content: [{ type: 'text', text: 'Follow-up answer' }] } };

test('a producer-less WebSocket closure result acknowledges only the stopped Monitor whose prompt was consumed', () => {
  const { tracker, tool, start, system, ingest } = setup();
  for (const [id, taskType] of [['socket', 'monitor_ws'], ['socket2', 'monitor_ws'], ['shell', 'local_bash']]) {
    tool(id + '-tool', 'Monitor'); start(id, id + '-tool', id + '-run', { task_type: taskType });
    system('task_notification', { task_id: id, run_id: id + '-run', status: 'stopped' });
  }
  const close = index => ingest({ ...noticeResult(index), origin: { kind: 'task-notification' } });
  const submit = id => { tracker.observeSubmittedPrompt({ prompt: eventPrompt(id) }); system('init', {}); };
  system('init', {}); ingest(reply); close(1);
  assert.equal(tracker.size, 3);
  submit('shell'); ingest(reply); close(2);
  assert.equal(tracker.size, 3);
  submit('socket'); ingest(reply); close(3);
  assert.equal(tracker.size, 2);
  assert.equal(tracker.ownsRun('socket2-run'), true);
  assert.equal(tracker.ownsRun('shell-run'), true);
  submit('socket2'); ingest(reply); close(3);
  assert.equal(tracker.size, 2);
  close(4);
  assert.equal(tracker.size, 1);
});

test('stopped Monitors settle after their SDK notification turns while a normal background command stays owned', () => {
  const { tracker, tool, start, system, ingest, ended, result } = setup();
  tool('main', 'Bash'); start('main-task', 'main', '01', { is_backgrounded: true });
  for (let i = 1; i <= 5; i++) {
    const id = 'watch-' + i, toolId = 'tool-' + i, runId = 'run-' + i;
    tool(toolId, 'Monitor'); start(id, toolId, runId);
    system('task_updated', { task_id: id, run_id: runId, patch: { status: 'killed' } });
    system('task_notification', { task_id: id, run_id: runId, status: 'stopped' });
    system('background_tasks_changed', { tasks: [{ task_id: 'main-task', run_id: '01' }] });
    tracker.observeSubmittedPrompt({ prompt: eventPrompt(id) }); // SDK 0.3.326 omits source.
    ingest(noticeResult(i - 1)); // Still in the previous model turn.
    system('init', {});
    ingest(noticeResult(i - 1)); // No follow-up output yet.
    ingest(reply);
    ingest({ ...noticeResult(i), num_turns: 0 }); // Empty coalesced receipt.
    assert.equal(tracker.size, 2);
    ingest({ ...noticeResult(i), result_index: i * 10 });
    assert.equal(tracker.size, 1);
    tracker.observeSubmittedPrompt({ prompt: eventPrompt(id) }); // Duplicate expired notification.
    assert.deepEqual(tracker.activeTaskIds(), ['main-task']);
  }
  ended('main-task', '01'); result('01', 1);
  assert.equal(tracker.size, 0);
});

test('an ordinary progress sample, quoted input, foreign event or stale turn cannot acknowledge Monitor expiry', () => {
  const { tracker, tool, start, system, ingest } = setup();
  tool('watch', 'Monitor'); start('job', 'watch', '02');
  const prompt = eventPrompt('job');
  tracker.observeSubmittedPrompt({ prompt }); // The Monitor is still running.
  system('init', {}); ingest(reply); ingest(noticeResult(1));
  assert.equal(tracker.size, 1);
  system('task_notification', { task_id: 'job', run_id: '02', status: 'stopped' });
  for (const input of [{ source: 'user', prompt }, { agent_id: 'child', prompt },
    { prompt: eventPrompt('other').replace('arbitrary output', prompt) }]) {
    tracker.observeSubmittedPrompt(input);
    system('init', {}); ingest(reply); ingest(noticeResult(2));
    assert.equal(tracker.size, 1);
  }
  tracker.observeSubmittedPrompt({ prompt });
  system('init', { user_message_uuids: ['user'] }); ingest(reply); ingest(noticeResult(3));
  assert.equal(tracker.size, 1);
  tracker.observeSubmittedPrompt({ prompt });
  system('init', {}); ingest(reply);
  ingest({ ...noticeResult(4), origin: { kind: 'task-notification', producer: 'peer' } });
  ingest({ ...noticeResult(5), origin: undefined }); // Ordinary result has no notification origin.
  ingest(noticeResult(3)); // Replayed result from an earlier turn.
  ingest(noticeResult(6)); // Cannot close a second model result on an already consumed init.
  assert.equal(tracker.size, 1);
  tracker.observeSubmittedPrompt({ prompt });
  system('init', {}); ingest(reply); ingest(noticeResult(5));
  assert.equal(tracker.size, 1);
  ingest(noticeResult(7));
  assert.equal(tracker.size, 0);
});

test('an unversioned prompt for a reused task id never acknowledges a later Monitor generation', () => {
  const { tracker, tool, start, system, ingest, result } = setup();
  tool('first', 'Monitor'); start('same', 'first', '01');
  tool('second', 'Monitor'); start('same', 'second', '02');
  system('task_notification', { task_id: 'same', run_id: '01', status: 'stopped' });
  assert.deepEqual(tracker.activeTaskIds(), ['same']);
  system('task_notification', { task_id: 'same', run_id: '02', status: 'stopped' });
  tracker.observeSubmittedPrompt({ source: 'system', prompt: eventPrompt('same') });
  system('init', {}); ingest(reply); ingest(noticeResult(1));
  assert.equal(tracker.size, 1);
  result('02', 1);
  assert.equal(tracker.size, 0);
});
