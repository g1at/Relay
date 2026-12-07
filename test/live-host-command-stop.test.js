'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { liveRun } = require('./helpers/live-turn-runtime.cjs');

function startShell(host, id) {
  host.ingest({ type: 'assistant', user_message_uuid: 'user', message: { content: [
    { type: 'tool_use', name: 'Bash', id: 'tool-' + id, input: { run_in_background: true } },
  ] } });
  host.ingest({ type: 'system', subtype: 'task_started', task_id: id, tool_use_id: 'tool-' + id,
    run_id: 'generation-' + id, task_type: 'local_bash', is_backgrounded: true });
}

const stopped = id => ({ type: 'system', subtype: 'task_notification', task_id: id,
  tool_use_id: 'tool-' + id, run_id: 'generation-' + id, status: 'stopped' });
const result = { type: 'result', subtype: 'success', result: 'The check produced a report.',
  num_turns: 2, queued_turn_count: 0, user_message_uuid: 'user' };
const done = h => h.events.filter(event => event.type === 'job-done');

for (const edgeFirst of [true, false]) {
  test('a UI shell stop requires both a positive control receipt and the native terminal edge (' +
      (edgeFirst ? 'edge' : 'control') + ' first)', async () => {
    const h = liveRun('user'); startShell(h, 'job'); h.ingest(result);
    h.ingest({ type: 'command_lifecycle', state: 'completed', command_uuid: 'user' });
    let resolve, controls = 0;
    h.sess.child.stopTask = () => { controls++; return new Promise(r => { resolve = r; }); };
    const stop = h.stopTask('job'), duplicate = h.stopTask('job');
    if (edgeFirst) h.ingest(stopped('job'));
    assert.equal(done(h).length, 0);
    resolve(); assert.equal((await stop).ok, true); await duplicate;
    if (!edgeFirst) {
      assert.equal(done(h).length, 0);
      h.ingest(stopped('job'));
    }
    h.ingest(stopped('job'));
    assert.equal(controls, 1);
    assert.equal(done(h).length, 1); assert.equal(done(h)[0].jobId, 'user');
    assert.equal(done(h)[0].finalResult.result, result.result);
    assert.equal(done(h)[0].finalResult.relay_pending_background_tasks, undefined);
    assert.equal(h.pushes.length, 0);
  });
}

test('a rejected stop and a stop of only one out of two commands keep the original result waiting', async () => {
  const h = liveRun('user'); startShell(h, 'one'); startShell(h, 'two'); h.ingest(result);
  h.sess.child.stopTask = async () => { throw Error('rejected'); };
  assert.equal((await h.stopTask('one')).ok, false);
  assert.equal(done(h).length, 0);
  h.sess.child.stopTask = async id => { h.ingest(stopped(id)); };
  assert.equal((await h.stopTask('one')).ok, true);
  assert.equal(done(h).length, 0);
  assert.equal((await h.stopTask('two')).ok, true);
  assert.equal(done(h).length, 1);
});

test('a new root reply invalidates the previously held result before the UI stop completes', async () => {
  const h = liveRun('user'); startShell(h, 'job'); h.ingest(result);
  let resolve; h.sess.child.stopTask = () => new Promise(r => { resolve = r; });
  const stop = h.stopTask('job');
  h.ingest({ type: 'stream_event', user_message_uuid: 'user', event: {
    type: 'message_start', message: { id: 'next-message' },
  } });
  h.ingest(stopped('job')); resolve(); await stop;
  assert.equal(done(h).length, 0);
  h.ingest({ ...result, result: 'A fresh model answer' });
  assert.equal(done(h).length, 1);
  assert.equal(done(h)[0].finalResult.result, 'A fresh model answer');
});

test('a replayed SDK result cannot replace the latest genuine result held for a shell', async () => {
  const h = liveRun('user'); startShell(h, 'job');
  h.ingest({ ...result, result_index: 4, result: 'Latest answer.' });
  h.ingest({ ...result, result_index: 3, result: 'Older answer.' });
  h.sess.child.stopTask = async id => { h.ingest(stopped(id)); };
  await h.stopTask('job');
  assert.equal(done(h).length, 1); assert.equal(done(h)[0].finalResult.result, 'Latest answer.');
});

test('a timed out UI stop waits for the actual late acknowledgement of the same generation', async () => {
  const h = liveRun('user'); startShell(h, 'job'); h.ingest(result);
  let resolve; h.sess.child.stopTask = () => new Promise(r => { resolve = r; });
  const stop = h.stopTask('job', 5); h.ingest(stopped('job'));
  assert.equal((await stop).ok, false); assert.equal(done(h).length, 0);
  resolve(); await new Promise(setImmediate);
  assert.equal(done(h).length, 1);
});

test('a native reject after the UI timeout and stopped edge never acknowledges a control', async () => {
  const h = liveRun('user'); startShell(h, 'job'); h.ingest(result);
  let reject; h.sess.child.stopTask = () => new Promise((_, r) => { reject = r; });
  const stop = h.stopTask('job', 5); h.ingest(stopped('job'));
  assert.equal((await stop).ok, false);
  reject(Error('control rejected')); await new Promise(setImmediate);
  assert.equal(done(h).length, 0);
});

test('an SDK prompt already submitted for the next turn disqualifies a previous result', async () => {
  const h = liveRun('user'); startShell(h, 'job');
  h.sess.turnRouter.ownedCommands.observeSubmittedPrompt({ source: 'system', prompt: 'queued context' });
  h.ingest(result);
  h.sess.child.stopTask = async id => { h.ingest(stopped(id)); };
  await h.stopTask('job'); assert.equal(done(h).length, 0);
  h.ingest({ type: 'system', subtype: 'init' });
  h.ingest({ ...result, result: 'The SDK finished processing the queued context.' });
  assert.equal(done(h).length, 1);
});

test('a pending user supplement must get its own result if the waiting command is stopped', async () => {
  const h = liveRun('user'); startShell(h, 'job'); h.ingest(result);
  h.sess.turnRouter.registerSupplement('extra-input');
  h.sess.child.stopTask = async id => { h.ingest(stopped(id)); };
  assert.equal((await h.stopTask('job')).ok, true);
  assert.equal(done(h).length, 0);
  h.ingest({ ...result, result: 'The extra question is answered.', user_message_uuid: 'extra-input',
    user_message_uuids: ['extra-input'] });
  assert.equal(done(h).length, 1);
  assert.equal(done(h)[0].finalResult.result, 'The extra question is answered.');
});

test('a stop for an old generation cannot cancel or deduplicate the replacement stop', async () => {
  const h = liveRun('user'); startShell(h, 'reused'); h.ingest(result);
  const confirms = []; h.sess.child.stopTask = () => new Promise(resolve => confirms.push(resolve));
  const first = h.stopTask('reused');
  h.ingest({ type: 'assistant', user_message_uuid: 'user', message: { content: [
    { type: 'tool_use', name: 'Bash', id: 'new-command', input: { run_in_background: true } },
  ] } });
  h.ingest({ type: 'system', subtype: 'task_started', task_id: 'reused', tool_use_id: 'new-command',
    run_id: 'new-generation', task_type: 'local_bash', is_backgrounded: true });
  const second = h.stopTask('reused'); assert.equal(confirms.length, 2);
  confirms[0](); assert.equal((await first).stale, true); assert.equal(done(h).length, 0);
  h.ingest({ ...stopped('reused'), tool_use_id: 'new-command', run_id: 'new-generation' }); confirms[1]();
  assert.equal((await second).ok, true); assert.equal(done(h).length, 0);
  h.ingest({ ...result, result: 'New generation explicitly stopped' });
  assert.equal(done(h).length, 1);
});
