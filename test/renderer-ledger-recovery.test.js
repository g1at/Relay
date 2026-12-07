'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { harness, clone, full, result, stream } = require('./renderer-activity-harness.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TaskEventJournal } = require('../src/main/tasks/task-event-journal');
const { TaskProgressStore } = require('../src/main/tasks/task-progress-store');
const { completeConversationTurn } = require('../src/main/app/conversation-mutations');

const ledgerTask = (runId, state, turnIndex) => ({
  runId, kind: 'chat', state, source: { conversationId: 'conv', turnIndex },
});
const laterTurn = () => ({
  runId: 'later-job', user: 'synthetic later request', assistant: 'synthetic saved reply', status: 'complete',
});

function recoveryFixture(turns, tasks, events = []) {
  const h = harness('plain'), c = h.context;
  Object.assign(h.conv, { kind: 'chat', updatedAt: 'synthetic-original-order', turns: clone(turns).map((turn, index) => ({
    ...turn, ts: turn.ts || new Date(Date.UTC(2026, 8, 28, 9, 0, index)).toISOString(),
  })) });
  c.runs.clear(); c.recoveryRuns.clear(); c.jobToConv.clear(); c.currentConv = null;
  const saved = [], registered = [], warnings = [];
  Object.assign(c, {
    activeView: 'settings', pendingConversationViewReloads: new Set(), cvJobs: new Map(), cvIsRunning: () => false,
    pendingConversationSends: new Set(), pendingConversationSaves: new Map(),
    restoringActiveRuns: true, restoringTaskLifecycle: true,
    bufferedClaudeEvents: [], bufferedTaskLifecycleEvents: [],
    TERMINAL_LEDGER_STATES: new Set(['succeeded', 'failed', 'canceled', 'interrupted']),
    handleTaskLifecycleEvent: async () => {},
    historyTaskEventRevision: 0, syncHistoryTaskDeletionSnapshot() {},
    console: { ...console, warn: (...args) => warnings.push(args), error: (...args) => warnings.push(args) },
  });
  c.window.api.history.load = async () => h.conv;
  c.window.api.history.save = async (value) => {
    const next = { ...clone(value), updatedAt: `synthetic-save-${saved.length + 1}` };
    Object.assign(h.conv, next); saved.push(clone(next));
    return { updatedAt: next.updatedAt };
  };
  c.window.api.history.completeTurn = async (...args) => completeConversationTurn({
    load: () => clone(h.conv),
    persist(value) { Object.assign(h.conv, clone(value)); saved.push(clone(value)); },
  }, ...args);
  c.window.api.tasks = {
    snapshot: async () => ({ ok: true, epoch: 'synthetic-new-instance', items: tasks }),
    replayStream: async () => {
      registered.push(...c.runs.values(), ...c.recoveryRuns.values());
      return { ok: true, hasMore: false, events: events.map((event, index) => ({
        seq: index + 1, runId: event.jobId, payload: { event },
      })) };
    },
  };
  for (const name of ['claudeEventFingerprint', 'taskSource', 'taskIsTerminal', 'taskIsCreation',
    'taskCanRestoreChat', 'taskTurnHasPersistedOutcome', 'taskCanRepairInterruption', 'taskIsAppInterrupted',
    'recoveryTime', 'recoveredRunFinishedAt', 'recoveredTerminalSucceeded', 'finishRecoveredChatRun',
    'runForJob', 'isConvRunning', 'isMountedChatJob', 'taskTurnLocation', 'taskErrorText', 'applyRunSupplement',
    'finishRun', 'reconcileRestoredChatTask', 'restoreActiveRunsFromLedger']) h.loadFunction(name);
  return {
    ...h, saved, registered, warnings,
    async restore() {
      c.restoringActiveRuns = true; c.restoringTaskLifecycle = true;
      await c.restoreActiveRunsFromLedger();
      await Promise.all(registered.map(run => run.finishPromise).filter(Boolean));
      assert.deepEqual(warnings, [], 'production recovery completes without swallowed errors');
    },
  };
}

test('saved empty error in an older turn is not replayed, registered or saved across repeated starts', async () => {
  const h = recoveryFixture([
    { runId: 'old-job', user: 'synthetic old request', assistant: '', status: 'error' },
    { runId: 'middle-job', user: 'synthetic middle request', assistant: 'saved middle reply', status: 'complete' },
    laterTurn(),
  ], [ledgerTask('old-job', 'canceled', 0), ledgerTask('middle-job', 'succeeded', 1), ledgerTask('later-job', 'succeeded', 2)], [
    { jobId: 'old-job', ...full('obsolete', 'obsolete replay must not replace saved error') },
  ]);
  const before = clone(h.conv);
  for (let startup = 0; startup < 3; startup += 1) {
    await h.restore();
    assert.equal(h.context.runs.size, 0);
    assert.equal(h.context.jobToConv.size, 0);
    assert.equal(h.registered.length, 0, 'old terminal never briefly becomes a running sidebar item');
    assert.equal(h.saved.length, 0);
    assert.deepEqual(h.conv, before, 'history contents and updatedAt remain unchanged');
  }
});

test('explicit saved terminal statuses protect empty replies in both legacy turns and structured output', async () => {
  for (const status of ['complete', 'completed', 'succeeded', 'success', 'error', 'failed',
    'canceled', 'cancelled', 'aborted', 'paused', 'interrupted']) {
    for (const field of ['turn', 'output']) {
      const turn = { runId: 'old-job', user: 'synthetic', assistant: '' };
      if (field === 'turn') turn.status = status;
      else turn.output = { status, final: '' };
      const h = recoveryFixture([turn, laterTurn()], [ledgerTask('old-job', 'interrupted', 0)]);
      const before = clone(h.conv);
      await h.restore();
      assert.equal(h.registered.length, 0, `${field}.${status} is already persisted`);
      assert.equal(h.saved.length, 0);
      assert.deepEqual(h.conv, before);
    }
  }
});

test('skipping an old canceled turn allows the actual active later turn to restore', async () => {
  const h = recoveryFixture([
    { runId: 'old-job', user: 'synthetic old request', assistant: '', status: 'error' },
    { runId: 'live-job', user: 'synthetic active request', assistant: '', status: 'running' },
  ], [ledgerTask('old-job', 'canceled', 0), ledgerTask('live-job', 'running', 1)], [
    { jobId: 'live-job', ...full('live-message', 'synthetic live progress') },
  ]);
  const before = clone(h.conv);
  await h.restore();
  assert.deepEqual(h.registered.map(run => run.jobId), ['live-job']);
  assert.equal(h.context.runForJob('live-job').turnIndex, 1);
  assert.equal(h.context.runForJob('live-job').restoredFromLedger, true);
  assert.equal(h.context.runForJob('old-job'), undefined);
  assert.equal(h.saved.length, 0);
  assert.deepEqual(h.conv, before);
});

test('an unmarked historical placeholder recovers its final journal reply without changing later turns', async () => {
  const h = recoveryFixture([
    { runId: 'old-job', user: 'synthetic unsaved request', assistant: '' }, laterTurn(),
  ], [ledgerTask('old-job', 'succeeded', 0), ledgerTask('later-job', 'succeeded', 1)], [
    { jobId: 'old-job', ...full('recovered-message', 'synthetic recovered final') },
    { jobId: 'old-job', ...result('synthetic recovered final') },
    { jobId: 'old-job', type: 'job-done', exitCode: 0, finalResult: result('synthetic recovered final') },
  ]);
  const laterBefore = clone(h.conv.turns[1]);
  await h.restore();
  assert.deepEqual(h.registered.map(run => run.jobId), ['old-job']);
  assert.equal(h.saved.length, 1);
  assert.equal(h.conv.turns[0].assistant, 'synthetic recovered final');
  assert.equal(h.conv.turns[0].output.status, 'complete');
  assert.equal(h.conv.updatedAt, 'synthetic-original-order', 'repair preserves sidebar order');
  assert.deepEqual(h.conv.turns[1], laterBefore);
  assert.equal(h.context.runs.size, 0);
  const savedBeforeRestart = clone(h.conv);
  await h.restore();
  assert.equal(h.saved.length, 1, 'recovered final is not saved again on the next startup');
  assert.deepEqual(clone(h.conv), savedBeforeRestart);
});

test('terminal ledger without a saved turn outcome still settles an interrupted placeholder', async () => {
  const h = recoveryFixture([
    { runId: 'old-job', user: 'synthetic interrupted request', assistant: '' }, laterTurn(),
  ], [ledgerTask('old-job', 'interrupted', 0)]);
  await h.restore();
  assert.equal(h.registered.length, 1);
  assert.equal(h.saved.length, 1);
  assert.equal(h.conv.turns[0].output.status, 'error');
  assert.equal(h.context.runs.size, 0);
  await h.restore();
  assert.equal(h.saved.length, 1);
});

test('live authoritative ledger remains recoverable even with a stale saved output status', async () => {
  const h = recoveryFixture([
    { runId: 'live-job', user: 'synthetic active request', assistant: '', output: { status: 'error', final: '' } },
  ], [ledgerTask('live-job', 'running', 0)]);
  await h.restore();
  assert.equal(h.context.runForJob('live-job').restoredFromLedger, true);
  assert.equal(h.saved.length, 0);
});


test('recovering a WSL placeholder retains its original session environment and provider route', async () => {
  const h = recoveryFixture([{ runId: 'wsl-job', user: 'synthetic pending', assistant: '' }],
    [ledgerTask('wsl-job', 'succeeded', 0)], [
      { jobId: 'wsl-job', ...full('wsl-final', 'recovered WSL reply') },
      { jobId: 'wsl-job', ...result('recovered WSL reply') },
      { jobId: 'wsl-job', type: 'job-done', exitCode: 0, finalResult: result('recovered WSL reply') },
    ]);
  Object.assign(h.conv, { sessionId: 'synthetic-wsl-session', sessionAgentEnvironment: 'wsl',
    sessionProviderId: 'synthetic-provider', sessionProviderRevision: 3, sessionRouteTier: 'haiku' });
  await h.restore();
  assert.equal(h.saved.length, 1);
  assert.equal(h.registered[0].sessionAgentEnvironment, 'wsl');
  assert.equal(h.saved[0].sessionAgentEnvironment, 'wsl');
  assert.equal(h.saved[0].sessionProviderId, 'synthetic-provider');
  assert.equal(h.saved[0].sessionProviderRevision, 3);
  assert.equal(h.saved[0].sessionRouteTier, 'haiku');
});

const interruptedTask = (runId = 'old-job') => ({
  ...ledgerTask(runId, 'interrupted', 0), execution: { appInstanceId: 'previous-process' },
  result: { error: { code: 'APP_RESTART', message: 'Relay restarted before the task reached a terminal state' } },
});
const processFrames = (jobId = 'old-job') => [
  { jobId, type: 'assistant', uuid: 'process-message', message: { id: 'm1', content: [
    { type: 'thinking', thinking: 'Synthetic already-visible reasoning' },
    { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'synthetic.txt' } },
  ] } },
  { jobId, type: 'user', uuid: 'tool-receipt', message: { content: [
    { type: 'tool_result', tool_use_id: 'tool-1', content: 'Synthetic file contents' },
  ] } },
  { jobId, ...full('partial', 'Synthetic progress, work still pending', { uuid: 'partial-message' }) },
];

function journalFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-crash-replay-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { rootDir: path.join(root, 'events'), logger: { warn() {} } };
  return { root, before: new TaskEventJournal({ ...options, epoch: 'previous-process' }),
    restart: () => new TaskEventJournal({ ...options, epoch: 'new-process' }) };
}

test('a real previous-process journal restores thinking, tool receipts and partial output after a crash', async t => {
  const disk = journalFixture(t);
  disk.before.appendMany(processFrames().map(event => ({ type: 'claude.event', runId: 'old-job', payload: { event } })));
  const journal = disk.restart();
  const h = recoveryFixture([{ runId: 'old-job', user: 'synthetic request', assistant: '' }, laterTurn()], [interruptedTask()]);
  const requests = [];
  h.context.window.api.tasks.replayStream = async request => {
    requests.push(request);
    h.registered.push(...h.context.runs.values(), ...h.context.recoveryRuns.values());
    return { ok: true, ...journal.replayEpoch(clone(request)) };
  };
  const later = clone(h.conv.turns[1]);
  await h.restore();
  assert.equal(requests[0].epoch, 'previous-process');
  assert.equal(requests[0].runId, 'old-job');
  const turn = h.conv.turns[0];
  assert.equal(turn.status, 'paused');
  assert.equal(turn.assistant, '', 'partial narration must never become a final answer');
  assert.ok(turn.activity.items.some(item => item.type === 'thinking'));
  assert.equal(turn.activity.items.find(item => item.toolUseId === 'tool-1').result, 'Synthetic file contents');
  assert.ok(turn.activity.items.some(item => item.result === 'Synthetic progress, work still pending'));
  assert.deepEqual(h.conv.turns[1], later);
  await h.restore();
  assert.equal(h.saved.length, 1, 'completed recovery is idempotent');
});

test('a durable progress snapshot survives missing old journals and repairs an already-saved empty restart error', async t => {
  const disk = journalFixture(t);
  const writer = new TaskProgressStore({ rootDir: path.join(disk.root, 'progress') });
  writer.observe(disk.before.appendMany(processFrames().map(event => ({ type: 'claude.event', runId: 'old-job', payload: { event } }))));
  await writer.close();
  fs.rmSync(disk.before.journalPath);
  const reader = new TaskProgressStore({ rootDir: path.join(disk.root, 'progress') });
  t.after(() => reader.close());
  const h = recoveryFixture([{ runId: 'old-job', user: 'synthetic request', assistant: '', status: 'error',
    error: 'Relay restarted before the task reached a terminal state', activity: { items: [] },
    output: { status: 'error', messages: [] } }], [interruptedTask()]);
  h.context.window.api.tasks.progress = async runId => ({ ok: true, progress: await reader.load(runId) });
  h.context.window.api.tasks.replayStream = async request => {
    h.registered.push(...h.context.runs.values(), ...h.context.recoveryRuns.values());
    assert.ok(request.sinceSeq > 0);
    return { ok: true, missing: true, resetRequired: true, events: [], hasMore: false };
  };
  await h.restore();
  assert.equal(h.conv.turns[0].assistant, '');
  assert.equal(h.conv.turns[0].status, 'paused');
  assert.equal(h.conv.turns[0].activity.items.filter(item => item.type === 'thinking').length, 1);
  assert.ok(h.conv.turns[0].activity.items.some(item => item.toolUseId === 'tool-1'));
  assert.match(h.conv.turns[0].outputNotice, /部分执行过程/);
  await h.restore();
  assert.equal(h.saved.length, 1);
});

test('a blank historical restart error becomes a single resumable pause without fabricating output', async () => {
  const h = recoveryFixture([{ runId: 'old-job', assistant: '', status: 'error', activity: { items: [] } }], [interruptedTask()]);
  await h.restore();
  assert.equal(h.saved.length, 1);
  assert.equal(h.conv.turns[0].status, 'paused');
  assert.equal(h.conv.turns[0].assistant, '');
  assert.equal(h.conv.paused.runId, 'old-job');
  await h.restore();
  assert.equal(h.saved.length, 1);
});

test('app exit restores SDK replies around an applied supplement before scanning unrelated history', async t => {
  const timeline = require('../renderer/supplement-timeline');
  const display = require('../renderer/history-search-text');
  const disk = journalFixture(t), jobId = 'old-job';
  const writer = new TaskProgressStore({ rootDir: path.join(disk.root, 'progress') });
  const reply = (id, text, userId) => [
    { type: 'assistant', jobId, uuid: id + '-frame', message: { id, stop_reason: 'end_turn', content: [{ type: 'text', text }] } },
    { ...result(text, { user_message_uuid: userId, num_turns: 1, relay_pending_background_tasks: 5 }), jobId },
  ];
  const earlier = [...processFrames(jobId), ...reply('original-reply', 'Report ready.', jobId)];
  const newer = reply('supplement-reply', 'The report has been checked.', 'second-input');
  writer.observe(disk.before.appendMany([...earlier, ...newer].map(event => ({ type: 'claude.event', runId: jobId, payload: { event } }))));
  await writer.close();
  const reader = new TaskProgressStore({ rootDir: path.join(disk.root, 'progress') });
  t.after(() => reader.close());
  const task = { ...interruptedTask(), result: { error: { code: 'APP_EXIT' } } };
  const supplement = { id: 'second-input', text: 'Please check it.', status: 'applied',
    presentation: { version: 1, order: earlier.length, messageId: 'original-reply', textLength: 'Report ready.'.length } };
  const h = recoveryFixture([{ runId: jobId, user: 'Prepare report.', assistant: '', supplements: [supplement] }, laterTurn()],
    [task, { ...interruptedTask('other-job'), source: { conversationId: 'unrelated' } }]);
  h.context.window.api.tasks.progress = async id => ({ ok: true, progress: await reader.load(id) });
  const expectedLater = clone(h.conv.turns[1]);
  h.context.window.api.history.load = async id => {
    if (id === 'conv') return h.conv;
    assert.equal(h.conv.turns[0].status, 'paused', 'an unrelated load must not delay saving this turn');
    return null;
  };
  await h.restore();
  const turn = h.conv.turns[0];
  assert.equal(turn.status, 'paused');
  assert.equal(turn.output.final, '', 'there was no successful whole-run completion');
  assert.equal(display.savedAssistant(turn), 'Report ready.\n\nThe report has been checked.');
  assert.deepEqual(timeline.plan({ output: turn.output, supplements: turn.supplements }).map(segment => segment.text),
    ['Report ready.', 'The report has been checked.']);
  assert.ok(turn.activity.items.some(item => item.toolUseId === 'tool-1' && item.result === 'Synthetic file contents'));
  assert.ok(turn.activity.items.some(item => item.result === 'Synthetic progress, work still pending'));
  assert.deepEqual(h.conv.turns[1], expectedLater);
  await h.restore();
  assert.equal(h.saved.length, 1);
});

test('an older exit recovery with saved SDK replies can be repaired once without its progress file', async () => {
  const output = require('../renderer/assistant-output'), state = output.createState();
  output.ingest(state, { type: 'assistant', uuid: 'root-frame', message: {
    id: 'root', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Verified report.' }],
  } });
  output.ingest(state, result('Verified report.', { user_message_uuid: 'old-job', relay_pending_background_tasks: 1 }));
  output.finish(state, { exitCode: -1 }, { aborted: true });
  const previous = { runId: 'old-job', assistant: '', status: 'paused', output: output.serialize(state),
    outputNotice: '任务因 Relay 关闭而暂停，已保留执行过程。' };
  const h = recoveryFixture([previous], [interruptedTask()]);
  await h.restore();
  assert.equal(h.conv.turns[0].assistant, 'Verified report.');
  assert.equal(h.conv.turns[0].status, 'paused');
  await h.restore();
  assert.equal(h.saved.length, 1);
});

test('snapshot cursor prevents buffered stream deltas from being appended twice', async () => {
  const seed = harness();
  const events = [
    stream({ type: 'message_start', message: { id: 'streaming' } }),
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'first ' } }),
  ];
  events.forEach(event => seed.send(event));
  const h = recoveryFixture([{ runId: 'live-job', assistant: '' }], [{
    ...ledgerTask('live-job', 'running', 0), execution: { appInstanceId: 'synthetic-new-instance' },
  }]);
  h.context.window.api.tasks.progress = async () => ({ ok: true, progress: {
    runId: 'live-job', epoch: 'synthetic-new-instance', seq: 3,
    output: seed.output.serialize(seed.run.outputState), activity: seed.context.window.RelayActivity.serialize(seed.run.activityState),
  } });
  h.context.bufferedClaudeEvents.push(
    { jobId: 'live-job', ...events[2], relay_stream_epoch: 'synthetic-new-instance', relay_stream_seq: 3 },
    { jobId: 'live-job', ...stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'second' } }),
      relay_stream_epoch: 'synthetic-new-instance', relay_stream_seq: 4 },
  );
  await h.restore();
  const output = h.context.runForJob('live-job').outputState;
  assert.equal(h.output.textFor(output.messages[0]), 'first second');
  assert.equal(h.saved.length, 0);
});

test('a checkpoint after the only job-done frame retains its authoritative final result', async t => {
  const disk = journalFixture(t);
  const store = new TaskProgressStore({ rootDir: path.join(disk.root, 'progress') });
  const done = { jobId: 'old-job', type: 'job-done', exitCode: 0, finalResult: result('Synthetic confirmed result') };
  store.observe(disk.before.appendMany([{ type: 'claude.event', runId: 'old-job', payload: { event: done } }]));
  await store.close();
  const task = { ...interruptedTask(), state: 'succeeded', result: {} };
  const h = recoveryFixture([{ runId: 'old-job', assistant: '' }], [task]);
  h.context.window.api.tasks.progress = async runId => ({ ok: true, progress: await store.load(runId) });
  await h.restore();
  assert.equal(h.conv.turns[0].assistant, 'Synthetic confirmed result');
  assert.equal(h.conv.turns[0].status, 'complete');
});

test('a journal read failure is disclosed when settling an interrupted run', async () => {
  const h = recoveryFixture([{ runId: 'old-job', assistant: '' }], [interruptedTask()]);
  h.context.window.api.tasks.replayStream = async () => {
    h.registered.push(...h.context.runs.values(), ...h.context.recoveryRuns.values());
    return { ok: false, error: 'Synthetic unavailable journal' };
  };
  await h.restore();
  assert.equal(h.conv.turns[0].status, 'paused');
  assert.match(h.conv.turns[0].outputNotice, /部分执行过程/);
});

const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

test('known interruption stays off live UI during replay and settles before an unavailable second snapshot', async () => {
  const h = recoveryFixture([{ runId: 'old-job', user: 'durable original input', assistant: '' }], [interruptedTask()]);
  const gate = deferred(), entered = deferred();
  let snapshots = 0, launches = 0;
  h.context.currentConv = h.conv; h.context.activeView = 'chat';
  h.context.loadConversation = async () => true;
  h.context.maybeGenerateTitle = h.context.maybeAutoReviewSkills = () => { launches++; };
  h.context.window.api.tasks.snapshot = async () => {
    if (++snapshots === 1) return { ok: true, epoch: 'new-process', items: [interruptedTask()] };
    assert.equal(h.conv.turns[0].status, 'paused', 'first known terminal settled before the second snapshot');
    return { ok: false };
  };
  h.context.window.api.tasks.replayStream = async () => {
    entered.resolve(); await gate.promise;
    return { ok: true, events: [], hasMore: false };
  };
  const restoring = h.restore(); await entered.promise;
  assert.equal(h.context.runs.size, 0);
  assert.equal(h.context.recoveryRuns.size, 1);
  assert.equal(h.context.isConvRunning('conv'), false);
  assert.equal(h.context.isMountedChatJob('old-job'), false);
  assert.equal(h.saved.length, 0);
  gate.resolve(); await restoring;
  assert.equal(h.context.recoveryRuns.size, 0);
  assert.equal(h.conv.paused.runId, 'old-job');
  assert.equal(h.conv.turns[0].user, 'durable original input');
  assert.equal(h.conv.updatedAt, 'synthetic-original-order');
  assert.equal(launches, 0, 'repair never starts title generation or a curator');
});

test('a new user run and later turn retain ownership while the old journal is recovered', async () => {
  const h = recoveryFixture([{ runId: 'old-job', user: 'old input', assistant: '' }], [interruptedTask()]);
  const newer = { runId: 'new-job', user: 'new independent request', ts: '2026-09-28T10:00:00.000Z', status: 'running' };
  const live = { jobId: 'new-job', convId: 'conv', turn: newer };
  h.context.currentConv = h.conv; h.context.activeView = 'chat';
  h.context.loadConversation = async () => { assert.fail('old repair must not reload the new live transcript'); };
  h.context.window.api.tasks.replayStream = async () => {
    h.conv.turns.push(clone(newer));
    h.context.runs.set('conv', live); h.context.jobToConv.set('new-job', 'conv');
    return { ok: true, events: [], hasMore: false };
  };
  await h.restore();
  assert.equal(h.context.runForJob('new-job'), live);
  assert.equal(h.context.isConvRunning('conv'), true);
  assert.equal(h.conv.paused, undefined, 'an older paused turn cannot become the current resume target');
  assert.deepEqual(h.conv.turns[1], newer);
  assert.equal(h.conv.turns[0].status, 'paused');
});

test('a competing completion after replay wins the atomic recovery write', async () => {
  const h = recoveryFixture([{ runId: 'old-job', user: 'original', assistant: '' }], [interruptedTask()]);
  const complete = h.context.window.api.history.completeTurn;
  h.context.window.api.history.completeTurn = async (...args) => {
    Object.assign(h.conv.turns[0], { status: 'complete', assistant: 'another writer confirmed this result' });
    return complete(...args);
  };
  await h.restore();
  assert.equal(h.conv.turns[0].assistant, 'another writer confirmed this result');
  assert.equal(h.conv.turns[0].status, 'complete');
  assert.equal(h.conv.paused, undefined);
  assert.equal(h.saved.length, 0, 'stale outcome is not written a second time');
  assert.equal(h.context.recoveryRuns.size, 0);
});

test('deleting the original during replay cannot reconstruct or save the removed history', async () => {
  const h = recoveryFixture([{ runId: 'old-job', user: 'original', assistant: '' }], [interruptedTask()]);
  let recoveries = 0;
  h.context.window.api.history.recoverTurn = async () => { recoveries++; return { ok: false }; };
  h.context.window.api.tasks.replayStream = async () => {
    h.context.window.api.history.load = async () => null;
    return { ok: true, events: [], hasMore: false };
  };
  await h.restore();
  assert.equal(recoveries, 0);
  assert.equal(h.saved.length, 0);
  assert.equal(h.context.recoveryRuns.size, 0);
});

test('old restart errors with process evidence become paused and remove previously charged downtime', async () => {
  const start = Date.parse('2026-09-28T09:00:00.000Z'), stop = start + 30000;
  const continuity = require('../renderer/task-continuity');
  const polluted = continuity.finish(continuity.begin({ runId: 'old-job', startedAt: start }), { finishedAt: start + 86400000 });
  const task = { ...interruptedTask(), recovery: { lastActiveAt: new Date(stop).toISOString() } };
  const original = { runId: 'old-job', user: 'original question', files: [{ name: 'attachment.txt', path: 'synthetic.txt' }],
    assistant: '', status: 'error', error: 'Relay 在任务完成前关闭，本次任务已中断。', taskRun: polluted,
    activity: { phase: 'error', error: 'Relay 在任务完成前关闭，本次任务已中断。', taskRun: polluted,
      taskFinishedAt: start + 86400000, items: [{ id: 'saved-tool', type: 'tool', title: 'Read', status: 'success', result: 'retained receipt' }] } };
  const h = recoveryFixture([original], [task]); await h.restore();
  const turn = h.conv.turns[0];
  assert.equal(turn.status, 'paused'); assert.equal(turn.error, null);
  assert.equal(turn.taskRun.segmentFinishedAt, stop); assert.equal(turn.taskRun.elapsedMs, 30000);
  assert.equal(turn.activity.taskFinishedAt, stop);
  assert.equal(turn.activity.items[0].result, 'retained receipt');
  assert.deepEqual(turn.files, original.files);
  assert.equal(turn.user, original.user);
  const resumed = continuity.begin({ runId: 'resume-job', startedAt: start + 86410000, conversation: h.conv, resumedFromRunId: 'old-job' });
  assert.equal(resumed.elapsedBeforeMs, 30000, 'manual continuation excludes a day of downtime');
  const saved = clone(h.conv); await h.restore();
  assert.deepEqual(h.conv, saved); assert.equal(h.saved.length, 1);
});

test('a successful terminal checkpoint wins an interrupted ledger without starting auxiliary work', async () => {
  const h = recoveryFixture([{ runId: 'old-job', user: 'original', assistant: '' }], [interruptedTask()]);
  h.context.maybeGenerateTitle = h.context.maybeAutoReviewSkills = () => assert.fail('recovery cannot launch SDK work');
  h.context.window.api.tasks.progress = async () => ({ ok: true, progress: {
    runId: 'old-job', epoch: 'previous-process', seq: 1, activity: { items: [] }, output: {},
    terminalEvent: { type: 'job-done', exitCode: 0, finalResult: result('already completed final answer') },
  } });
  await h.restore();
  assert.equal(h.conv.turns[0].status, 'complete');
  assert.equal(h.conv.turns[0].assistant, 'already completed final answer');
  assert.equal(h.conv.paused, undefined);
});

test('true provider failure receipts and deliberate user cancellations remain failures or cancellations', async () => {
  for (const prior of [
    { status: 'error', error: 'Provider authentication failed' },
    { status: 'canceled', output: { status: 'canceled' } },
    { status: 'paused', output: { status: 'canceled' } },
  ]) {
    const h = recoveryFixture([{ runId: 'old-job', user: 'original', assistant: '', ...prior }], [interruptedTask()]);
    const before = clone(h.conv); await h.restore();
    assert.deepEqual(h.conv, before); assert.equal(h.saved.length, 0);
  }
  const h = recoveryFixture([{ runId: 'old-job', user: 'original', assistant: '' }], [interruptedTask()], [
    { jobId: 'old-job', type: 'job-done', exitCode: 1, error: 'Provider unavailable' },
  ]);
  await h.restore();
  assert.equal(h.conv.turns[0].status, 'error');
  assert.equal(h.conv.turns[0].error, 'Provider unavailable');
  assert.equal(h.conv.paused, undefined);
});

test('an unavailable progress checkpoint falls back to the journal without blocking other recoveries', async () => {
  const second = { ...interruptedTask('second-job'), source: { conversationId: 'conv', turnIndex: 1 } };
  const h = recoveryFixture([{ runId: 'old-job', user: 'first', assistant: '' },
    { runId: 'second-job', user: 'second', assistant: '' }], [interruptedTask(), second]);
  h.context.window.api.tasks.progress = async () => { throw new Error('synthetic unavailable checkpoint'); };
  await h.restore();
  assert.deepEqual(h.conv.turns.map(turn => turn.status), ['paused', 'paused']);
  assert.equal(h.conv.paused.runId, 'second-job');
  assert.equal(h.saved.length, 2);
  assert.equal(h.context.recoveryRuns.size, 0);
});

test('a restored live run pauses when the APP_EXIT lifecycle precedes its shutdown frame', async () => {
  const task = { ...ledgerTask('live-job', 'running', 0), execution: { appInstanceId: 'synthetic-new-instance' } };
  const h = recoveryFixture([{ runId: 'live-job', user: 'original', assistant: '' }], [task]);
  await h.restore(); assert.equal(h.context.isConvRunning('conv'), true);
  await h.context.reconcileRestoredChatTask({ ...task, state: 'interrupted',
    result: { error: { code: 'APP_EXIT', message: 'Relay is shutting down' } },
    recovery: { lastActiveAt: '2026-09-28T09:00:30.000Z' } });
  assert.equal(h.context.runs.size, 0);
  assert.equal(h.conv.turns[0].status, 'paused');
  assert.equal(h.conv.paused.runId, 'live-job');
});
