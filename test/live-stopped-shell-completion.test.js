'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { liveRun } = require('./helpers/live-turn-runtime.cjs');
const { backgroundOwnedTask } = require('../src/main/sdk/sdk-session-observer');

const jobId = 'daily-report';
const answer = 'The daily report is ready.';
const report = { type: 'result', subtype: 'success', is_error: false, result: answer,
  user_message_uuid: jobId, user_message_uuids: [jobId], stop_reason: 'end_turn',
  terminal_reason: 'completed', num_turns: 2, queued_turn_count: 0 };
const primary = { task_id: 'work', run_id: 'work-02', tool_use_id: 'call-main',
  task_type: 'local_bash', is_backgrounded: true };
const other = { ...primary, task_id: 'format', run_id: 'format-01', tool_use_id: 'call-format' };
const snapshot = tasks => ({ type: 'system', subtype: 'background_tasks_changed', tasks });
const notice = (task, status) => ({ type: 'system', subtype: 'task_notification',
  task_id: task.task_id, run_id: task.run_id, tool_use_id: task.tool_use_id, status });
const done = host => host.events.filter(event => event.type === 'job-done');

function fixture() {
  const pending = new Map();
  const scheduler = {
    setTimeout(callback, ms) {
      const timer = { unref() {} };
      pending.set(timer, { callback, ms });
      return timer;
    },
    clearTimeout(timer) { pending.delete(timer); },
  };
  let closes = 0;
  const host = liveRun(jobId, { scheduler, nativeClose: async () => {
    closes++;
    return { stopConfirmed: true };
  } });
  host.closeCount = () => closes;
  return Object.assign(host, { fireGrace() {
    const timer = host.sess.stoppedShellTimer;
    const entry = pending.get(timer);
    if (!entry) return false;
    assert.ok(entry.ms > 0, 'let a real SDK follow-up arrive before settling');
    pending.delete(timer);
    entry.callback();
    return true;
  } });
}

function launch(host, task, name) {
  host.ingest({ type: 'assistant', user_message_uuid: jobId, message: { content: [
    { type: 'tool_use', id: task.tool_use_id, name, input: { command: 'echo report' } },
  ] } });
  host.ingest({ type: 'system', subtype: 'task_started', ...task });
}

function reportReady(host) {
  host.ingest({ type: 'assistant', user_message_uuid: jobId, message: {
    stop_reason: 'end_turn', content: [{ type: 'text', text: answer }],
  } });
  host.ingest({ ...report });
  assert.equal(host.sess.busy, true);
  assert.equal(done(host).length, 0);
}

function prepare(name = 'PowerShell', tasks = [primary]) {
  const host = fixture();
  for (const task of tasks) launch(host, task, name);
  host.ingest(snapshot(tasks));
  reportReady(host);
  return host;
}

for (const [name, stopFirst] of [['PowerShell', true], ['Bash', false]]) {
  test(name + ' finishes on a confirmed native stop with no extra user or SDK turn', () => {
    const host = prepare(name);
    const stopped = notice(primary, 'stopped'), empty = snapshot([]);
    host.ingest(stopFirst ? stopped : empty);
    host.fireGrace();
    assert.equal(done(host).length, 0, 'both stop and removal from a known snapshot are required');
    host.ingest(stopFirst ? empty : stopped);
    assert.equal(done(host).length, 0);
    assert.ok(host.fireGrace(), 'a short confirmation timer was armed');
    host.ingest(stopped);
    host.ingest(empty);
    host.fireGrace();
    assert.equal(done(host).length, 1);
    assert.equal(done(host)[0].jobId, jobId);
    assert.equal(done(host)[0].finalResult.result, answer);
    assert.equal(done(host)[0].finalResult.relay_pending_background_tasks, undefined);
    assert.equal(host.sess.busy, false);
    assert.equal(host.closeCount(), 1, 'release the Query that still owns the undelivered notification');
    assert.deepEqual(host.pushes, []);
  });
}

for (const [name, status] of [['Bash', 'completed'], ['PowerShell', 'failed'], ['Monitor', 'stopped']]) {
  test(name + ' ' + status + ' still waits for its real notification reply', () => {
    const host = prepare(name);
    host.ingest(notice(primary, status));
    host.ingest(snapshot([]));
    host.fireGrace();
    assert.equal(host.sess.busy, true);
    assert.equal(done(host).length, 0);
  });
}

test('a native killed patch followed by removal can confirm the shell without a second notification', () => {
  const host = prepare();
  host.ingest({ type: 'system', subtype: 'task_updated', task_id: primary.task_id,
    run_id: primary.run_id, tool_use_id: primary.tool_use_id, patch: { status: 'killed' } });
  host.fireGrace();
  assert.equal(done(host).length, 0);
  host.ingest(snapshot([]));
  assert.ok(host.fireGrace());
  assert.equal(done(host).length, 1);
  assert.equal(done(host)[0].finalResult.result, answer);
  assert.equal(host.sess.busy, false);
});

function shellReceipt(host, task, fields) {
  host.ingest({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: task.tool_use_id }] },
    tool_use_result: { backgroundTaskId: task.task_id, ...fields } });
}

test('a manually backgrounded Bash with an SDK final-response lifetime needs no notification at end_turn', async () => {
  const host = fixture();
  launch(host, { ...primary, is_backgrounded: false }, 'Bash');
  host.sess.child.backgroundTasks = async () => true;
  const moved = await backgroundOwnedTask({ session: host.sess, convId: host.sess.convId, jobId,
    toolUseId: primary.tool_use_id, isCurrent: session => session === host.sess });
  assert.equal(moved.ok, true);
  shellReceipt(host, primary, { backgroundEndsWithFinalResponse: true });
  host.ingest(snapshot([primary]));
  assert.deepEqual(host.sess.turnRouter.ownedCommands.activeTaskIds(), [primary.task_id]);
  host.ingest({ ...report, queued_turn_count: 1, result_index: 1 });
  assert.equal(done(host).length, 0);
  host.ingest({ ...report, result_index: 2 });
  assert.equal(done(host).length, 1);
  assert.equal(done(host)[0].finalResult.result, answer);
  assert.equal(host.sess.busy, false);
});

test('the final-response lifetime applies only to the shell named in the native tool result', () => {
  const host = fixture();
  launch(host, primary, 'Bash');
  launch(host, other, 'Bash');
  shellReceipt(host, primary, { backgroundEndsWithFinalResponse: true });
  shellReceipt(host, other, { backgroundWakesOwner: true });
  host.ingest(snapshot([primary, other]));
  reportReady(host);
  assert.deepEqual(host.sess.turnRouter.ownedCommands.activeTaskIds(), [other.task_id]);
  host.ingest(notice(other, 'completed'));
  host.ingest(snapshot([]));
  assert.equal(done(host).length, 0);
  host.ingest({ ...report, user_message_uuid: undefined, user_message_uuids: undefined,
    origin: { kind: 'task-notification', producer: 'session-task', runId: other.run_id }, result: 'Formatting finished.' });
  assert.equal(done(host).length, 1);
  assert.equal(done(host)[0].finalResult.result, 'Formatting finished.');
});

test('a separate command notification cannot end a Bash tied to the user response', () => {
  const host = fixture();
  launch(host, primary, 'Bash');
  shellReceipt(host, primary, { backgroundEndsWithFinalResponse: true });
  launch(host, other, 'Bash');
  host.ingest(snapshot([primary, other]));
  host.ingest(notice(other, 'completed'));
  host.ingest({ ...report, user_message_uuid: undefined, user_message_uuids: undefined,
    origin: { kind: 'task-notification', producer: 'session-task', runId: other.run_id } });
  assert.equal(done(host).length, 0);
  assert.deepEqual(host.sess.turnRouter.ownedCommands.activeTaskIds(), [primary.task_id]);
  host.ingest({ ...report, terminal_reason: undefined });
  assert.equal(done(host).length, 1);
  assert.equal(done(host)[0].finalResult.result, answer);
});

test('moving a shell to the background manually does not double-count a confirmed native stop', async () => {
  const host = fixture();
  launch(host, { ...primary, is_backgrounded: false }, 'Bash');
  host.sess.child.backgroundTasks = async () => true;
  const response = await backgroundOwnedTask({ session: host.sess, convId: host.sess.convId,
    jobId, toolUseId: primary.tool_use_id, isCurrent: session => session === host.sess });
  assert.equal(response.ok, true);
  host.ingest(snapshot([primary]));
  reportReady(host);
  host.ingest({ type: 'system', subtype: 'task_updated', ...primary, patch: { status: 'killed' } });
  host.ingest(snapshot([]));
  assert.ok(host.fireGrace());
  assert.equal(done(host).length, 1);
  assert.equal(done(host)[0].finalResult.result, answer);
});

test('a stale stop or a stop without a subsequent task list cannot prove the current command has ended', () => {
  const host = prepare();
  host.ingest(notice({ ...primary, run_id: 'work-01' }, 'stopped'));
  host.ingest(snapshot([]));
  host.fireGrace();
  assert.equal(host.sess.busy, true);
  assert.equal(done(host).length, 0);
  const unlisted = fixture();
  launch(unlisted, primary, 'PowerShell');
  reportReady(unlisted);
  unlisted.ingest(notice(primary, 'stopped'));
  unlisted.fireGrace();
  assert.equal(done(unlisted).length, 0);
});

test('a second live command prevents publishing the held user result', () => {
  const host = prepare('PowerShell', [primary, other]);
  host.ingest(notice(primary, 'stopped'));
  host.ingest(snapshot([other]));
  host.fireGrace();
  assert.equal(host.sess.busy, true);
  assert.equal(done(host).length, 0);
  assert.equal(host.closeCount(), 0);
});

test('a background task event missing its task list cannot stand in for an empty snapshot', () => {
  const host = prepare();
  host.ingest(notice(primary, 'stopped'));
  host.ingest({ type: 'system', subtype: 'background_tasks_changed' });
  host.fireGrace();
  assert.equal(done(host).length, 0);
  host.ingest(snapshot([]));
  assert.ok(host.fireGrace());
  assert.equal(done(host).length, 1);
});

test('a stream heartbeat does not create a new model turn or discard a confirmed answer', () => {
  const host = prepare();
  host.ingest(notice(primary, 'stopped'));
  host.ingest(snapshot([]));
  host.ingest({ type: 'stream_event', event: { type: 'ping' } });
  assert.ok(host.fireGrace());
  assert.equal(done(host).length, 1);
  assert.equal(done(host)[0].finalResult.result, answer);
});

test('a host-requested stop must wait for its own control acknowledgement', async () => {
  const host = prepare();
  let acknowledge;
  host.sess.child.stopTask = () => new Promise(resolve => { acknowledge = resolve; });
  const request = host.stopTask(primary.task_id);
  host.ingest(notice(primary, 'stopped'));
  host.ingest(snapshot([]));
  host.fireGrace();
  assert.equal(done(host).length, 0);
  assert.equal(host.sess.busy, true);
  acknowledge();
  assert.equal((await request).ok, true);
  assert.equal(done(host).length, 1);
  assert.equal(done(host)[0].finalResult.result, answer);
});

for (const change of ['supplement', 'assistant', 'prompt submission']) {
  test('a new ' + change + ' during confirmation prevents finishing from an older result', () => {
    const host = prepare();
    host.ingest(notice(primary, 'stopped'));
    host.ingest(snapshot([]));
    assert.ok(host.sess.stoppedShellTimer);
    if (change === 'supplement') host.sess.turnRouter.registerSupplement('second-question');
    else if (change === 'prompt submission') {
      host.sess.turnRouter.ownedCommands.observeSubmittedPrompt({ source: 'system', prompt: 'Update the report.' });
    }
    else host.ingest({ type: 'stream_event', user_message_uuid: jobId, event: {
      type: 'message_start', message: { id: 'new-report' },
    } });
    host.fireGrace();
    assert.equal(host.sess.busy, true);
    assert.equal(done(host).length, 0);
  });
}
