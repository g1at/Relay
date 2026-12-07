'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createMonitorOutputObserver } = require('../src/main/live/live-monitor-output-observer');

const monitor = { runId: 'run-1', taskId: 'monitor-task', toolUseId: 'monitor-use', isMonitor: true };
const sibling = { runId: 'run-1', taskId: 'sibling-task', toolUseId: 'sibling-use' };
const origin = { kind: 'task-notification', producer: 'session-task' };

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-monitor-output-'));
  const sessionId = randomUUID();
  const file = path.join(dir, sessionId + '.jsonl');
  const outputs = [];
  const observer = createMonitorOutputObserver({ sessionId, transcriptPath: file, onOutput: row => outputs.push(row) });
  t.after(async () => { observer.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const row = (parent, fields) => ({ sessionId, isSidechain: false, uuid: randomUUID(), parentUuid: parent?.uuid || null, ...fields });
  const boundary = row(null, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'foreground' }] } });
  const finish = (id, last = boundary) => observer.finish(id, { lastMessageUuid: last.uuid });
  const prompt = task => '<task-notification>\n<task-id>' + task.taskId + '</task-id>\n'
    + (task.toolUseId ? '<tool-use-id>' + task.toolUseId + '</tool-use-id>\n' : '')
    + '<summary>fixture</summary>\n</task-notification>';
  const user = (parent, content, fields) => row(parent, { type: 'user', message: { role: 'user', content }, ...fields });
  const notification = (parent, task) => user(parent || boundary, prompt(task), { turnOrigin: 'task_notification', promptSource: 'system', origin });
  const assistant = (parent, blocks) => row(parent, { type: 'assistant', message: { role: 'assistant', content: blocks } });
  const answer = (parent, text) => assistant(parent, [{ type: 'text', text }]);
  const attachment = (parent, item) => row(parent, { type: 'attachment', attachment: item });
  const fold = (parent, task) => attachment(parent, { type: 'queued_command', commandMode: 'task-notification', origin, prompt: prompt(task) });
  const append = (...rows) => fs.appendFile(file, rows.map(r => JSON.stringify(r) + '\n').join(''));
  return { observer, file, outputs, row, user, prompt, notification, assistant, answer, attachment, fold, append, boundary, finish };
}

test('reads only completed root text descending from a registered session-task notification', async t => {
  const f = await fixture(t);
  f.observer.track(sibling);
  f.observer.track(monitor);
  const root = f.notification(null, sibling);
  const context = f.attachment(root, { type: 'hook_additional_context' });
  const thought = f.assistant(context, [{ type: 'thinking', thinking: 'private' }]);
  const first = f.answer(thought, 'first');
  const use = f.assistant(first, [{ type: 'tool_use', id: 'tool1', input: { data: 'private' } }]);
  const result = f.user(use, [{ type: 'tool_result', tool_use_id: 'tool1', content: 'private' }]);
  const event = f.fold(result, { taskId: monitor.taskId });
  const completed = f.fold(event, monitor);
  const second = f.answer(completed, '已完成');
  await f.append(root, context, thought, first, use, result, event, completed);
  const bytes = Buffer.from(JSON.stringify(second) + '\n');
  const split = bytes.indexOf(Buffer.from('已')) + 1;
  await fs.appendFile(f.file, bytes.subarray(0, split));
  await f.observer.refresh();
  assert.deepEqual(f.outputs, []);
  f.finish(monitor.runId);
  await f.observer.refresh();
  assert.deepEqual(f.outputs, [{ runId: monitor.runId, messageId: first.uuid, text: 'first' }]);
  await fs.appendFile(f.file, bytes.subarray(split));
  await f.append(second);
  await Promise.all([f.observer.refresh(), f.observer.refresh()]);
  assert.deepEqual(f.outputs[1], { runId: monitor.runId, messageId: second.uuid, text: '已完成' });
  assert.equal(f.outputs.length, 2);
});

test('excludes human and foreign inputs, including a human message folded into an owned turn', async t => {
  const f = await fixture(t);
  f.observer.track(monitor);
  f.finish(monitor.runId);
  const root = f.notification(null, monitor);
  const first = f.answer(root, 'visible');
  const typed = f.user(first, f.prompt(monitor));
  const stranger = f.notification(first, { ...monitor, toolUseId: 'unknown' });
  const untrusted = { ...f.notification(first, monitor), origin: { kind: 'task-notification' } };
  const shallow = f.notification(first, { taskId: monitor.taskId });
  const humanFold = f.attachment(first, { type: 'queued_command', commandMode: 'prompt', prompt: f.prompt(monitor) });
  const mixed = f.user(first, [{ type: 'tool_result', tool_use_id: 'x' }, { type: 'text', text: 'human' }]);
  const cross = f.notification(first, monitor);
  cross.sessionId = randomUUID();
  const side = { ...f.answer(first, 'side'), isSidechain: true };
  const sub = { ...f.answer(first, 'sub'), parent_tool_use_id: 'child' };
  const detached = f.answer(null, 'no parent');
  const unregistered = f.fold(first, { taskId: 'unknown' });
  const metadata = f.row(first, { type: 'queue-operation', operation: 'enqueue', content: f.prompt(monitor) });
  await f.append(root, first);
  for (const boundary of [typed, stranger, untrusted, shallow, humanFold, mixed, cross, side, sub, detached, unregistered, metadata]) {
    const followup = f.fold(boundary, monitor);
    await f.append(boundary, followup, f.answer(followup, 'unattributed'));
  }
  await f.observer.refresh();
  assert.deepEqual(f.outputs, [{ runId: monitor.runId, messageId: first.uuid, text: 'visible' }]);
});

test('distinct runs, contradictory registrations and mixed task folds do not share ownership', async t => {
  const f = await fixture(t);
  const other = { runId: 'run-2', taskId: 'other', toolUseId: 'other-use', isMonitor: true };
  for (const task of [monitor, other, sibling]) f.observer.track(task);
  const noMonitor = { runId: 'normal', taskId: 'normal', toolUseId: 'normal-tool' };
  f.observer.track(noMonitor);
  for (const id of [monitor.runId, other.runId, noMonitor.runId]) f.finish(id);
  const root = f.notification(null, monitor);
  const mixed = f.fold(root, other);
  const ordinary = f.notification(null, noMonitor);
  const secondRoot = f.notification(null, other);
  const answer = f.answer(secondRoot, 'other');
  f.observer.track({ ...sibling, toolUseId: 'conflicting' });
  const collision = f.notification(null, sibling);
  await f.append(root, mixed, f.answer(mixed, 'mixed'), ordinary, f.answer(ordinary, 'ordinary'),
    collision, f.answer(collision, 'collision'), secondRoot, answer);
  await f.observer.refresh();
  assert.deepEqual(f.outputs, [{ runId: other.runId, messageId: answer.uuid, text: 'other' }]);
});

test('rotation, incomplete or oversized old lines, and closing never carry ownership into a new file', async t => {
  const f = await fixture(t);
  f.observer.track(monitor);
  f.finish(monitor.runId);
  await f.observer.refresh();
  const start = f.notification(null, monitor);
  await fs.writeFile(f.file, 'x'.repeat(3 * 1024 * 1024) + '\n{broken}\n');
  const first = f.answer(start, 'first');
  await f.append(start, first);
  await f.observer.refresh();
  await fs.rename(f.file, f.file + '.previous');
  await f.append(f.answer(first, 'stale parent'), start, first);
  await f.observer.refresh();
  f.observer.close();
  await f.append(f.answer(start, 'after close'));
  await f.observer.refresh();
  assert.equal(f.outputs.length, 1);
});

test('prior visible text and a sibling fork cannot pass the original run’s SDK UUID cutoff', async t => {
  const f = await fixture(t);
  f.observer.track(monitor);
  const earlier = f.notification(null, monitor);
  const visible = f.answer(earlier, 'previously delivered');
  const boundary = f.answer(visible, 'original foreground end');
  const summary = f.row(boundary, { type: 'system', subtype: 'stop_hook_summary' });
  const good = f.notification(summary, monitor);
  const recent = f.answer(good, 'new owned text');
  const fork = f.notification(visible, monitor);
  await f.append(earlier, visible, boundary, summary, good, recent, fork, f.answer(fork, 'wrong branch'));
  f.observer.finish(monitor.runId);
  await f.observer.refresh();
  assert.deepEqual(f.outputs, []);
  f.finish(monitor.runId, boundary);
  await f.observer.refresh();
  assert.deepEqual(f.outputs, [{ runId: monitor.runId, messageId: recent.uuid, text: 'new owned text' }]);
});

test('a callback write failure is reported and the next read retries from the failed entry', async t => {
  const f = await fixture(t);
  const received = [];
  let fail = true;
  const observer = createMonitorOutputObserver({ sessionId: f.boundary.sessionId, transcriptPath: f.file, onOutput: async (row) => {
    if (row.text === 'two' && fail) {
      fail = false;
      throw Object.assign(new Error('fixture write failed'), { code: 'ENOENT' });
    }
    received.push(row.text);
  } });
  t.after(() => observer.close());
  observer.track(monitor);
  observer.finish(monitor.runId, { lastMessageUuid: f.boundary.uuid });
  const root = f.notification(null, monitor);
  const one = f.answer(root, 'one');
  const two = f.answer(one, 'two');
  const three = f.answer(two, 'three');
  await f.append(root, one, two, three);
  await assert.rejects(observer.refresh(), { code: 'ENOENT' });
  assert.deepEqual(received, ['one']);
  await observer.refresh();
  assert.deepEqual(received, ['one', 'two', 'three']);
});

test('rejects conflicting native task generations in a notification root or queued attachment', async t => {
  const f = await fixture(t);
  f.observer.track({ ...monitor, generation: 'current' });
  f.finish(monitor.runId);
  const old = { ...f.notification(null, monitor), origin: { ...origin, runId: 'old' } };
  const good = { ...f.notification(null, monitor), origin: { ...origin, runId: 'current' } };
  const folded = f.fold(good, monitor);
  folded.attachment.runId = 'other';
  const ok = f.answer(good, 'current');
  await f.append(old, f.answer(old, 'stale'), good, folded, f.answer(folded, 'conflicting'), ok);
  await f.observer.refresh();
  assert.deepEqual(f.outputs, [{ runId: monitor.runId, messageId: ok.uuid, text: 'current' }]);
});
