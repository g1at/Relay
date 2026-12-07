'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createHistoryStore } = require('../src/main/app/history-store');
const { createBackgroundTurnHistory, protectBackgroundTurnHistory } = require('../src/main/app/background-turn-history');
const { completeConversationTurn } = require('../src/main/app/conversation-mutations');

const original = { conversationId: 'fixture', runId: 'old-run', turnTs: '2026-10-01T09:00:00.000Z' };
function fixture(t, status) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-background-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const updatedAt = '2026-10-02T10:00:00.000Z';
  const turn = { runId: original.runId, ts: original.turnTs, user: 'original', status };
  const later = { runId: 'new-run', ts: updatedAt, user: 'new task', assistant: 'new reply', status: 'complete' };
  const issued = [], existing = new Set(['fixture']);
  let writes = 0;
  function open() {
    const store = createHistoryStore({ getUserDataDir: () => dir, canWrite: id => existing.has(id) });
    const service = createBackgroundTurnHistory({
      load: store.loadConversation, persist: record => { writes++; return store.persistConversationRecord(record); },
      edit: (id, select, operation) => store.withTurnChanges(id, select, (record, old, commit) => ({
        value: operation(record, updated => { writes++; return commit(updated); }),
      })).value,
      canWrite: id => existing.has(id), emit: value => issued.push(structuredClone(value)),
    });
    return { store, service, read: () => store.loadConversation('fixture') };
  }
  const first = open();
  first.store.persistConversationRecord({ id: 'fixture', title: 'Original title', updatedAt, turns: [turn, later] });
  return { ...first, issued, open, existing, later, updatedAt, writes: () => writes };
}

test('an open or newly loaded active turn shows confirmed status immediately but publishes follow-up text only after its reply', t => {
  const f = fixture(t, 'running');
  const stale = f.read();
  assert.equal(f.service.update({ ...original, status: 'running' }), true);
  const activeUpdate = { ...original, backgroundActivity: { status: 'running' }, backgroundOutput: [], foregroundActive: true };
  assert.deepEqual(f.issued, [activeUpdate]);
  const reopened = f.open().read().turns[0];
  assert.equal(reopened.status, 'running');
  assert.deepEqual(reopened.backgroundActivity, { status: 'running' });
  const receipt = { ...original, messageId: 'sdk-envelope-1', text: 'Document preview is ready.' };
  assert.equal(f.service.update(receipt), true);
  assert.equal(f.service.update(receipt), false);
  assert.equal(f.read().turns[0].backgroundOutput, undefined);
  assert.deepEqual(f.issued, [activeUpdate]);
  const fork = f.read();
  fork.id = 'fork';
  f.existing.add(fork.id);
  Object.assign(fork.turns[0], { runId: 'fork-turn', status: 'complete' });
  f.service.persist(fork);
  assert.equal(f.store.loadConversation('fork').turns[0].backgroundOutput, undefined);
  assert.deepEqual(f.issued, [activeUpdate]);
  const restart = f.open();
  protectBackgroundTurnHistory(stale, restart.read());
  restart.service.persist(stale);
  const final = completeConversationTurn({ load: restart.store.loadConversation, persist: restart.service.persist },
    original.conversationId, original.runId, original.turnTs, { turn: { assistant: 'foreground reply', status: 'complete' } });
  const turn = final.conversation.turns[0];
  assert.deepEqual(turn.backgroundActivity, { status: 'running' });
  assert.deepEqual(turn.backgroundOutput, [{ id: receipt.messageId, text: receipt.text }]);
  assert.equal(turn.pendingBackgroundUpdate, undefined);
  assert.equal(turn.assistant, 'foreground reply');
  assert.deepEqual(final.conversation.turns[1], f.later);
  assert.equal(f.issued.length, 2);
  assert.deepEqual(f.issued[1], { ...original, backgroundActivity: turn.backgroundActivity, backgroundOutput: turn.backgroundOutput });
  assert.equal(restart.service.update({ ...original, status: 'completed' }), true);
  assert.equal(restart.service.update({ ...original, status: 'running' }), false);
  assert.equal(restart.service.update({ ...original, status: 'recycled', reason: 'idle' }), true);
  assert.equal(restart.service.update({ ...original, status: 'running' }), false);
  assert.equal(restart.service.update({ ...original, status: 'completed' }), false);
  assert.equal(restart.service.update({ ...receipt, text: 'duplicate delivery' }), false);
  const writes = f.writes();
  assert.equal(f.open().service.update({ ...original, status: 'recycled', reason: 'idle' }), false);
  assert.equal(f.writes(), writes);
  assert.equal(restart.read().updatedAt, f.updatedAt);
  assert.equal(restart.store.readHistoryIndex().find(item => item.id === original.conversationId).updatedAt, f.updatedAt);
});

test('only verified stored identities own background fields and stale renderer saves preserve the original answer', t => {
  const f = fixture(t, 'complete');
  f.service.update({ ...original, status: 'completed', messageId: 'one', text: 'real output' });
  const saved = f.read();
  saved.turns[0].assistant = 'real foreground answer';
  const candidate = structuredClone(saved);
  const turn = candidate.turns[0];
  Object.assign(turn, { assistant: '', status: 'running', backgroundActivity: { status: 'running' },
    pendingBackgroundUpdate: { backgroundOutput: [{ id: 'forged', text: 'changed' }] } });
  delete turn.backgroundOutput;
  protectBackgroundTurnHistory(candidate, saved);
  assert.deepEqual(candidate, saved);
  candidate.turns[0].ts = 'other';
  assert.throws(() => protectBackgroundTurnHistory(candidate, saved), { code: 'TURN_IDENTITY_MISMATCH' });
  candidate.turns.shift();
  assert.throws(() => protectBackgroundTurnHistory(candidate, saved), { code: 'TURN_IDENTITY_MISMATCH' });
  const fork = { ...structuredClone(saved), id: 'another' };
  protectBackgroundTurnHistory(fork, saved);
  assert.equal(fork.turns[0].backgroundActivity, undefined);
  assert.equal(fork.turns[0].backgroundOutput, undefined);
  assert.equal(f.service.update({ ...original, turnTs: 'other', status: 'running' }), false);
  assert.equal(f.service.update({ ...original, runId: 'missing', status: 'running' }), false);
  saved.turns.push({ ...saved.turns[0], ts: 'duplicate' });
  f.store.persistConversationRecord(saved);
  assert.equal(f.service.update({ ...original, text: 'ambiguous', messageId: 'two' }), false);
  f.existing.clear();
  assert.equal(f.service.update({ ...original, text: 'deleted', messageId: 'three' }), false);
  assert.equal(f.issued.length, 1);
});

test('successive Monitors can change confirmed status during a foreground turn without exposing or losing queued text', t => {
  const f = fixture(t, 'running');
  const receipt = { ...original, status: 'running', text: 'first', messageId: 'one' };
  assert.equal(f.service.update(receipt), true);
  assert.equal(f.service.update(receipt), false);
  f.service.update({ ...original, status: 'completed' });
  f.service.update({ ...original, status: 'running', text: 'second', messageId: 'two' });
  assert.deepEqual(f.issued.map(event => event.backgroundActivity.status), ['running', 'completed', 'running']);
  assert.ok(f.issued.every(event => event.foregroundActive && !event.backgroundOutput.length));
  assert.equal(f.open().read().turns[0].backgroundActivity.status, 'running');
  const saved = completeConversationTurn({ load: f.store.loadConversation, persist: f.service.persist },
    original.conversationId, original.runId, original.turnTs, { turn: { status: 'complete', assistant: 'main reply' } });
  assert.deepEqual(saved.conversation.turns[0].backgroundOutput, [{ id: 'one', text: 'first' }, { id: 'two', text: 'second' }]);
  assert.equal(f.issued.length, 4);
  assert.equal(f.issued.at(-1).foregroundActive, undefined);
});

test('renderer merges the original turn while previewing a document and while a history read is in flight', () => {
  const script = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  const start = script.indexOf('if (window.api.history?.onBackgroundTurnChanged)');
  const end = script.indexOf('// Quick chat writes its own history;', start);
  assert.ok(start >= 0 && end > start);
  let receive, navigation;
  const render = [];
  const turn = { runId: original.runId, ts: original.turnTs, assistant: 'main' };
  const newer = { runId: 'newer', ts: 'later', assistant: 'newer answer' };
  // The workspace document preview is a side panel of the chat view.
  const preview = Object.freeze({ path: 'report.md', tab: 'files' });
  const ctx = { currentConv: { id: original.conversationId, turns: [turn, newer] }, activeView: 'chat',
    runs: new Map([[original.conversationId, { turn: newer }]]),
    window: { relayWorkspacePanel: { preview, open: () => assert.fail('unexpected document navigation') },
      api: { history: { onBackgroundTurnChanged: fn => { receive = fn; } } },
      addEventListener: (name, fn) => { assert.equal(name, 'relay:conversation-changed'); navigation = fn; } },
    taskTurnHasPersistedOutcome: value => value.status === 'complete',
    refreshBackgroundTurn: (...args) => render.push(args) };
  const merge = require('./renderer-activity-harness.cjs').declaration('mergeTurnBackgroundSnapshot');
  vm.runInNewContext(merge + script.slice(start, end), ctx);
  const update = { ...original, backgroundActivity: { status: 'completed' }, backgroundOutput: [{ id: 'one', text: 'late reply' }] };
  const older = structuredClone(ctx.currentConv);
  navigation({ detail: { loading: true } });
  receive(update);
  assert.deepEqual(render, [[turn, 0]]);
  assert.equal(ctx.window.relayWorkspacePanel.preview, preview);
  assert.deepEqual(turn.backgroundOutput, update.backgroundOutput);
  assert.equal(turn.assistant, 'main');
  assert.equal(newer.backgroundActivity, undefined);
  ctx.currentConv = older;
  navigation({ detail: { conversationId: original.conversationId } });
  assert.deepEqual(older.turns[0].backgroundOutput, update.backgroundOutput);
  ctx.activeView = 'settings';
  receive({ ...update, backgroundActivity: { status: 'recycled', reason: 'idle' } });
  assert.equal(render.length, 1);
  ctx.activeView = 'chat';
  receive({ ...update, turnTs: 'wrong' });
  receive({ ...update, conversationId: 'another' });
  assert.equal(render.length, 1);
  receive(update);
  assert.deepEqual(older.turns[0].backgroundActivity, { status: 'recycled', reason: 'idle' });
  assert.deepEqual(render, [[turn, 0], [older.turns[0], 0]]);

  const live = { runId: 'another-run', ts: 'other-time', status: 'running' };
  ctx.runs.set('other-conversation', { turn: live });
  const running = { conversationId: 'other-conversation', runId: live.runId, turnTs: live.ts,
    foregroundActive: true, backgroundActivity: { status: 'running' }, backgroundOutput: [] };
  navigation({ detail: { loading: true } });
  receive(running);
  assert.equal(live.backgroundActivity.status, 'running');
  assert.equal(render.length, 2);
  const activePlaceholder = { runId: live.runId, ts: live.ts };
  ctx.currentConv = { id: running.conversationId, turns: [activePlaceholder] };
  navigation({ detail: { conversationId: running.conversationId } });
  assert.equal(activePlaceholder.backgroundActivity.status, 'running');
  receive({ ...running, backgroundActivity: { status: 'completed' } });
  receive(running);
  assert.equal(live.backgroundActivity.status, 'running');
  assert.equal(activePlaceholder.backgroundActivity.status, 'running');
  assert.deepEqual(render.at(-1), [activePlaceholder, 0]);
});

test('exit warning after clear is routed by affected transcript and stale saves preserve the warning', t => {
  const f = fixture(t, 'complete');
  const owners = new Map([['before-clear', original.runId], ['after-clear', f.later.runId]]);
  const warning = { type: 'system', subtype: 'session_writes_lost', session_id: 'after-clear', uuid: 'warn',
    lost: ['transcript', 'global_config'], error_code: 'ENOSPC', transcript_session_ids: ['before-clear', 'foreign'] };
  const stale = f.read();
  f.service.recordSessionWritesLost(original.conversationId, warning, owners);
  assert.equal(f.issued.length, 2);
  const saved = f.open().read();
  assert.deepEqual(saved.turns[0].sdkSessionWritesLost.lost, ['transcript']);
  assert.deepEqual(saved.turns[0].sdkSessionWritesLost.transcript_session_ids, ['before-clear']);
  assert.deepEqual(saved.turns[1].sdkSessionWritesLost.lost, ['global_config']);
  f.service.recordSessionWritesLost(original.conversationId, warning, owners);
  assert.equal(f.issued.length, 2);
  protectBackgroundTurnHistory(stale, saved);
  assert.deepEqual(stale, saved);
  assert.equal(saved.updatedAt, f.updatedAt);
  owners.set('after-clear', original.runId);
  f.service.recordSessionWritesLost(original.conversationId, { ...warning, uuid: 'next' }, owners);
  assert.deepEqual(f.read().turns[0].sdkSessionWritesLost.lost, ['transcript', 'global_config']);
});

test('a late warning cannot recreate a deleted or retried run or attach to a later run', t => {
  const f = fixture(t, 'complete');
  const warning = { type: 'system', subtype: 'session_writes_lost', session_id: 'old-session', uuid: 'late',
    lost: ['transcript'], error_code: 'ENOSPC', transcript_session_ids: ['old-session'] };
  const owners = new Map([['old-session', original.runId]]);
  f.existing.delete(original.conversationId);
  f.service.recordSessionWritesLost(original.conversationId, warning, owners);
  assert.equal(f.issued.length, 0);
  f.existing.add(original.conversationId);
  const replaced = f.read();
  replaced.turns[0].runId = 'new-retry-run';
  f.store.persistConversationRecord(replaced);
  f.service.recordSessionWritesLost(original.conversationId, warning, owners);
  assert.deepEqual(f.read(), replaced);
  assert.equal(f.issued.length, 0);
});

test('older chat saves and terminal events retain the host memory receipt and its undo', () => {
  const turn = { runId: 'source', ts: '2026-11-26T00:00:00Z', status: 'running' };
  const receipt = { owner: 'memory', undoId: 'once', undone: true };
  const latest = { id: 'chat', turns: [{ ...turn, memoryInstruction: receipt }] };
  const stale = { id: 'chat', turns: [{ ...turn }, { runId: 'another', ts: 'later', memoryInstruction: receipt }] };
  protectBackgroundTurnHistory(stale, latest);
  assert.deepEqual(stale.turns[0].memoryInstruction, receipt);
  assert.throws(() => protectBackgroundTurnHistory({ id: 'chat', turns: [] }, latest), { code: 'TURN_IDENTITY_MISMATCH' });
  assert.equal(stale.turns[1].memoryInstruction, undefined);
  const saved = completeConversationTurn({ load: () => latest, persist() {} }, 'chat', turn.runId, turn.ts, {
    turn: { status: 'complete', memoryInstruction: { ...receipt, undone: false } },
  });
  assert.deepEqual(saved.conversation.turns[0].memoryInstruction, receipt);
});
