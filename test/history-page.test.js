'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHistoryStore } = require('../src/main/app/history-store');
const { registerHistoryIpc } = require('../src/main/app/history-ipc');

function setup(t, hydrateConversation) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-history-page-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createHistoryStore({ getUserDataDir: () => directory, recoverLegacyOutput: record => record });
  store.writeHistoryIndex([]);
  const handlers = new Map();
  registerHistoryIpc({ ipcMain: { handle: (key, handler) => handlers.set(key, handler) }, history: store,
    projects: { projectConversation: value => value }, hydrateConversation,
    isMiniChatActive: () => false, protectSdkMetadata: () => {}, saveConversation: store.persistConversationRecord });
  const call = (name, ...args) => handlers.get('history:' + name)({}, ...args);
  return { store, file: store.convFilePath('a'), call };
}

function legacy() {
  const turns = Array.from({ length: 20 }, (_, i) => ({
    runId: 'run' + i, userMessageId: 'msg' + i, ts: 'time' + i,
    user: '轮次 ' + i, assistant: i === 1 ? '😀"\\[]{}\n'.repeat(70000) : '回答 ' + i,
  }));
  // A nested field named turns and metadata following the main array must
  // survive indexing compact and pretty-printed JSON with non-ASCII bytes.
  return { id: 'a', nested: { turns: ['a "turns" property'] }, turns, title: '会话甲' };
}
test('large legacy documents seek absolute pages and stable targets, keep the tail, and invalidate on replacement', async t => {
  const { store, file, call } = setup(t), record = legacy();
  fs.writeFileSync(file, JSON.stringify(record));
  const tail = await call('loadPage', 'a', { limit: 4 });
  assert.deepEqual(tail.historyPage, { start: 16, end: 20, total: 20 });
  assert.equal(tail.turns[1].$historyLabel, '轮次 1');
  assert.equal(tail.turns[1].assistant, undefined);
  assert.deepEqual(tail.turns.slice(16), record.turns.slice(16));
  assert.deepEqual(tail.nested, record.nested);
  assert.equal(tail.title, record.title);
  const found = await call('loadPage', 'a', { turnId: 'msg1', turnIndex: 17, limit: 3 });
  assert.deepEqual(found.historyPage, { start: 0, end: 3, total: 20 });
  assert.equal(found.turns[1].assistant, record.turns[1].assistant);
  assert.deepEqual(found.turns[19], record.turns[19]);
  assert.equal(found.turns[3].$historyStub, true);
  assert.equal(JSON.stringify(tail).length < JSON.stringify(record).length / 100, true);
  assert.equal(call('save', structuredClone(found)).code, 'HISTORY_PARTIAL_RECORD');
  assert.throws(() => store.persistConversationRecord(found), /分页/);
  assert.equal(call('saveDelta', { id: 'a', turns: [{ index: 4, expectedRunId: 'run4', turn: found.turns[4] }] }).code, 'HISTORY_DELTA_CONFLICT');
  assert.equal(store.loadConversation('a').turns[4].assistant, '回答 4');
  record.turns.unshift({ runId: 'new', ts: 'earlier', assistant: '插入' });
  fs.writeFileSync(file + '.next', JSON.stringify(record, null, 2));
  fs.renameSync(file + '.next', file);
  const moved = await call('loadPage', 'a', { turnId: 'run4', limit: 1 });
  assert.equal(moved.historyPage.start, 5);
  assert.equal(moved.turns[5].assistant, '回答 4');
  assert.equal(await call('loadPage', '../a', {}), null);
  assert.equal(await call('loadPage', 'missing', {}), null);
});

test('a manifest page reads only selected blobs and baseline offsets, and keeps prior revisions usable for appends', async t => {
  const { store, file, call } = setup(t), record = legacy();
  store.persistConversationRecord(record);
  const opened = await call('loadPage', 'a', { limit: 3 });
  const delta = (i, value) => call('saveDelta', { id: 'a', turns: [{ index: i,
    expectedRunId: 'run' + i, fields: { label: value } }] });
  assert.equal(delta(3, '三').applied, true);
  assert.equal(delta(18, '十八').applied, true);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(path.join(file + '.parts', raw.turns[3].blob), 'intentionally unreadable outside this page');
  const middle = await call('loadPage', 'a', { start: 5, limit: 2 });
  assert.equal(middle.turns[5].assistant, record.turns[5].assistant);
  assert.equal(middle.turns[18].$historyStub, true);
  const appended = call('saveDelta', { id: 'a', baseTurnCount: 20, turnCount: 21,
    knownRevision: opened.historyRevision, turns: [{ index: 20, turn: { runId: 'new', ts: 'new', user: '新消息' } }] });
  assert.equal(appended.applied, true);
  const last = await call('loadPage', 'a', { limit: 3 });
  assert.equal(last.turns[18].label, '十八');
  assert.equal(last.turns.at(-1).user, '新消息');
  assert.equal(last.turns[3].$historyStub, true);
});

test('the first append from a legacy header preserves the labels and task grouping of off-page turns', async t => {
  for (const open of ['loadPageForRenderer', 'loadForRenderer', 'metadataOnly']) {
    const { store, call } = setup(t);
    const record = legacy();
    record.turns[0].taskRun = { version: 1, taskId: 'task-1', resumedFromRunId: 'prior',
      rootStartedAt: 100, segmentStartedAt: 200, elapsedBeforeMs: 50 };
    record.turns[0].inputKind = 'resume';
    store.persistConversationRecord(record);
    if (open === 'metadataOnly') store.loadConversation('a', { metadataOnly: true });
    else await store[open]('a', { limit: 1 });
    const result = call('saveDelta', { id: 'a', baseTurnCount: 20, turnCount: 21,
      turns: [{ index: 20, turn: { runId: 'new', ts: 'new', user: '新消息' } }] });
    assert.equal(result.applied, true);
    const page = await call('loadPage', 'a', { limit: 1 });
    assert.equal(page.turns[0].$historyLabel, '轮次 0', open);
    assert.equal(page.turns[0].taskRun.taskId, 'task-1', open);
    assert.equal(page.turns[0].inputKind, 'resume', open);
    // Previously migrated files could keep only the old turn identities.
    const file = store.convFilePath('a');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const ref of manifest.turns.filter(ref => !ref.blob)) {
      delete ref.label; delete ref.taskRun; delete ref.inputKind;
    }
    fs.writeFileSync(file, JSON.stringify(manifest));
    const reopened = await call('loadPage', 'a', { limit: 1 });
    assert.deepEqual(reopened.turns[0], page.turns[0], open);
    const earlier = await call('loadPage', 'a', { start: 0, limit: 1 });
    assert.deepEqual(earlier.turns[0], record.turns[0], open);
  }
});

test('recovery retains absolute identities and projects a replacement full record back onto the requested page', async t => {
  let store, seen;
  const h = setup(t, record => {
    assert.equal(record.turns.length, 20);
    seen = record.turns.filter(turn => !turn.$historyStub).map(turn => turn.runId);
    return store.loadForRenderer('a');
  });
  store = h.store;
  const record = legacy(); record.turns[1].assistant = 'small';
  store.persistConversationRecord(record);
  const page = await h.call('loadPage', 'a', { start: 1, limit: 2 });
  assert.deepEqual(seen, ['run1', 'run2', 'run19']);
  assert.equal(page.turns[0].$historyStub, true);
  assert.equal(page.turns[2].assistant, '回答 2');
});
