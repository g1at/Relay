'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHistoryStore } = require('../src/main/app/history-store');
const { registerHistoryIpc } = require('../src/main/app/history-ipc');
const { hydrateHistoryFile } = require('../src/main/app/history-record');
const { protectSdkMetadata } = require('../src/main/sdk/sdk-session-provenance');
const { readConversationForCleanup } = require('../src/main/projects/scratch-protection');
const { completeConversationTurn } = require('../src/main/app/conversation-mutations');
const { createHistorySearchCore } = require('../src/main/app/history-search-core');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-history-delta-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const options = { getUserDataDir: () => dir, recoverLegacyOutput: value => value };
  const store = createHistoryStore(options);
  const record = { id: 'legacy', title: 'old', pinned: true, sdkTitleSync: 'synced',
    permissionRevision: 4, turns: [{ runId: 'r0', ts: 't0', assistant: 'large earlier reply '.repeat(20000) }] };
  store.writeHistoryIndex([]); store.persistConversationRecord(record);
  const file = store.convFilePath(record.id), handlers = new Map();
  let allowed = true, mini = false, blocked = false;
  registerHistoryIpc({ ipcMain: { handle: (key, cb) => handlers.set(key, cb) },
    history: store, projects: { projectConversation: value => value }, isMiniChatActive: () => mini,
    isHistoryWriter: () => allowed, assertConversationAvailable: () => {
      if (blocked) throw Object.assign(new Error('busy'), { code: 'CONVERSATION_DELETING' });
    }, protectSdkMetadata, preparePresentation: protectSdkMetadata, saveConversation: store.persistConversationRecord });
  return { store, file, record, reload: () => createHistoryStore(options).loadConversation(record.id),
    delta: input => handlers.get('history:saveDelta')({}, { id: record.id, ...input }),
    full: input => handlers.get('history:save')({}, input),
    setAccess: (a, b, c) => { allowed = a; mini = b; blocked = c; } };
}
const appended = { runId: 'r1', ts: 't1', status: 'running' };
const append = { baseTurnCount: 1, turnCount: 2, turns: [{ index: 1, turn: appended }] };

test('send routing reads detached headers, invalidates on edit and never opens unchanged turn parts', t => {
  const f = fixture(t), read = fs.readFileSync, reads = [];
  fs.readFileSync = (file, ...args) => { reads.push(String(file)); return read(file, ...args); };
  const header = () => f.store.loadConversation('legacy', { metadataOnly: true });
  try {
    assert.equal(header().turns, undefined);
    reads.length = 0;
    header().title = 'local mutation';
    assert.equal(header().title, 'old');
    assert.deepEqual(reads, []);
    assert.equal(f.delta(append).applied, true);
    assert.equal(f.delta({ fields: { title: 'updated' } }).applied, true);
    reads.length = 0;
    assert.equal(header().title, 'updated');
    assert.deepEqual(reads, [f.file]);
    assert.equal(f.store.loadConversation('legacy').turns[0].assistant, f.record.turns[0].assistant);
  } finally { fs.readFileSync = read; }
});

test('opening a legacy chat and appending or saving metadata never reads or rewrites earlier turn bytes', t => {
  const f = fixture(t), before = fs.statSync(f.file), legacy = f.store.loadForRenderer('legacy');
  const read = fs.readFileSync, reads = [];
  fs.readFileSync = (file, ...rest) => { reads.push(file); return read(file, ...rest); };
  let ack;
  try {
    ack = f.delta(append);
    assert.equal(ack.applied, true); assert.equal(ack.previousRevision, legacy.historyRevision);
    assert.equal(ack.previousTailRevision, legacy.historyTailRevision);
    assert.ok(!reads.includes(f.file), 'warm first append should reuse the header obtained at open');
    reads.length = 0;
    const updated = f.delta({ fields: { title: 'New title' } });
    assert.equal(updated.historyRevision, ack.historyRevision);
    assert.equal(updated.historyTailRevision, ack.historyTailRevision);
    assert.ok(!reads.some(file => String(file).includes('.parts/')));
  } finally { fs.readFileSync = read; }
  const raw = JSON.parse(read(f.file, 'utf8'));
  assert.ok(fs.statSync(f.file).size < 2048);
  const baseline = path.join(f.file + '.parts', raw.base);
  assert.equal(fs.statSync(baseline).size, before.size);
  assert.equal(ack.turns, undefined); assert.equal(ack.conversation, undefined);
  assert.deepEqual(f.reload().turns, [...f.record.turns, appended]);
  assert.equal(f.store.rebuildHistoryIndex()[0].turnCount, 2);
  assert.equal(f.store.readHistoryIndex()[0].title, 'New title');
});

test('turn mutation is identity guarded and preserves later append, host fields and independent changes', t => {
  const f = fixture(t);
  assert.equal(f.delta(append).applied, true);
  const wrong = f.delta({ turns: [{ index: 1, expectedRunId: 'other', expectedTs: 't1', fields: { status: 'failed' } }] });
  assert.equal(wrong.code, 'HISTORY_DELTA_CONFLICT');
  assert.equal(f.delta(append).code, 'HISTORY_DELTA_CONFLICT');
  const patched = f.delta({ baseTurnCount: 1, turns: [{ index: 1, expectedRunId: 'r1', expectedTs: 't1',
    fields: { status: 'complete', assistant: 'needle latest', sdkAgentIds: ['forged'] } }] });
  assert.equal(patched.applied, true);
  assert.equal(f.reload().turns[1].sdkAgentIds, undefined);
  assert.equal(f.delta({ fields: { pinned: false } }).code, 'HISTORY_DELTA_CONFLICT');
  assert.equal(f.delta({ fields: { title: 'stale' }, expectedFields: { title: 'other' } }).code, 'HISTORY_DELTA_CONFLICT');
  assert.equal(f.delta({ baseTurnCount: 2, turnCount: 1, turns: [{ index: 1, remove: true, expectedTs: 't1', expectedRunId: 'wrong' }] }).code, 'HISTORY_DELTA_CONFLICT');
  assert.equal(f.delta({ baseTurnCount: 2, turnCount: 1, turns: [{ index: 1, remove: true, expectedTs: 't1', expectedRunId: 'r1' }] }).code, 'HISTORY_DELTA_CONFLICT');
  assert.equal(f.reload().turns[1].assistant, 'needle latest', 'a late launch rollback cannot remove a finalized turn');
  for (const [a, b, c, code] of [[false, false, false, 'FORBIDDEN'], [true, true, false, 'MINI_TURN_ACTIVE'], [true, false, true, 'CONVERSATION_DELETING']]) {
    f.setAccess(a, b, c); assert.equal(f.delta({ fields: { title: 'denied' } }).code, code);
  }
});

test('identityless legacy files bind by index only against the exact version that was opened', t => {
  const f = fixture(t);
  f.store.persistConversationRecord({ ...f.record, turns: [{ prompt: 'old picture' }] });
  const opened = f.store.loadForRenderer('legacy');
  const patch = { baseTurnCount: 1, knownRevision: opened.historyRevision, knownTailRevision: opened.historyTailRevision,
    turns: [{ index: 0, fields: { runId: 'media-runtime', resultPaths: ['image.png'] } }] };
  assert.equal(f.delta({ ...patch, knownTailRevision: 'stale' }).code, 'HISTORY_DELTA_CONFLICT');
  assert.equal(f.delta(patch).applied, true);
  assert.deepEqual(f.reload().turns, [{ prompt: 'old picture', runId: 'media-runtime', resultPaths: ['image.png'] }]);
  assert.equal(f.delta(patch).code, 'HISTORY_DELTA_CONFLICT');
});

test('whole-snapshot compatibility and launch rollback retain a concurrently finished native reply', t => {
  const f = fixture(t);
  f.delta(append);
  const stale = f.store.loadForRenderer('legacy');
  f.store.withTurnChanges('legacy', turn => turn?.runId === 'r1', (record, old, commit) =>
    completeConversationTurn({ load: () => record, persist: commit }, 'legacy', 'r1', 't1', {
      turn: { assistant: 'native finish', status: 'complete' },
    }));
  assert.equal(f.full(structuredClone(stale)).code, 'HISTORY_DELTA_CONFLICT');
  delete stale.historyRevision; delete stale.historyTailRevision;
  assert.equal(f.full(stale).code, 'HISTORY_DELTA_CONFLICT');
  const rollback = (index, runId, ts) => f.delta({ baseTurnCount: index + 1, turnCount: index,
    turns: [{ index, expectedRunId: runId, expectedTs: ts, remove: true }] });
  assert.equal(rollback(1, 'r1', 't1').code, 'HISTORY_DELTA_CONFLICT');
  assert.equal(f.delta({ baseTurnCount: 2, turnCount: 3, turns: [{ index: 2, turn: { runId: 'r2', ts: 't2' } }] }).applied, true);
  assert.equal(rollback(2, 'r2', 't2').applied, true);
  assert.equal(f.reload().turns.length, 2);
  assert.equal(f.reload().turns[1].assistant, 'native finish');
});

test('failed manifest publication preserves the old body, metadata and makes the append retryable', t => {
  const f = fixture(t), original = fs.readFileSync(f.file), rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === f.file) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    return rename(from, to);
  };
  try { assert.equal(f.delta(append).code, 'ENOSPC'); }
  finally { fs.renameSync = rename; }
  assert.deepEqual(fs.readFileSync(f.file), original);
  assert.equal(f.store.readHistoryIndex()[0].turnCount, 1);
  assert.deepEqual(fs.readdirSync(f.file + '.parts'), []);
  assert.equal(f.delta(append).applied, true);
  assert.deepEqual(f.reload().turns, [...f.record.turns, appended]);
  f.store.removeConversationRecord('legacy', { loadRecord: false });
  assert.equal(fs.existsSync(f.file + '.parts'), false);
});

test('a reentrant save cannot commit a preexisting draft over a newer edit', t => {
  const f = fixture(t);
  assert.throws(() => f.store.withTurnChanges('legacy', () => false, (record, old, commit) => {
    record.title = 'stale title';
    assert.equal(f.delta({ fields: { title: 'current title' } }).applied, true);
    commit(record);
  }), { code: 'HISTORY_DELTA_CONFLICT' });
  assert.equal(f.reload().title, 'current title');
  assert.equal(f.store.readHistoryIndex()[0].title, 'current title');
});

test('workers retry a retired turn reference and bounded cleanup consumes the full current record', async t => {
  const f = fixture(t);
  assert.equal(f.delta(append).applied, true);
  const stale = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  const update = { turns: [{ index: 1, expectedRunId: 'r1', expectedTs: 't1', fields: { assistant: 'latest answer' } }] };
  assert.equal(f.delta(update).applied, true);
  assert.deepEqual(await hydrateHistoryFile(f.file, stale), f.reload());
  assert.deepEqual(await readConversationForCleanup(f.file), f.reload());
  await assert.rejects(readConversationForCleanup(f.file, { maxBytes: 8192 }), { code: 'CLEANUP_HISTORY_TOO_LARGE' });
  const search = createHistorySearchCore({ historyDir: f.store.getHistoryDir() });
  assert.equal((await search.search({ query: 'latest answer' })).items[0].id, 'legacy');
  const manifest = JSON.parse(fs.readFileSync(f.file));
  fs.unlinkSync(path.join(f.file + '.parts', manifest.turns[1].blob));
  await assert.rejects(readConversationForCleanup(f.file), { code: 'HISTORY_RECORD_INVALID' });
});

test('native completion reads one selected turn, preserves other revisions and returns the result without transcript stubs', t => {
  const f = fixture(t);
  const a = f.delta(append);
  const result = f.store.withTurnChanges('legacy', ref => ref.runId === 'r1', (record, previous, commit, revision) => {
    assert.equal(revision, a.historyRevision); assert.equal(previous.turns[0].assistant, undefined);
    const done = completeConversationTurn({ load: () => record, persist: commit }, 'legacy', 'r1', 't1',
      { turn: { status: 'complete', assistant: 'finished' }, session: { sessionId: 'new-session' } });
    return { turn: done.conversation.turns[1], sessionId: done.conversation.sessionId };
  });
  assert.equal(result.turn.assistant, 'finished'); assert.equal(result.sessionId, 'new-session');
  assert.equal(result.historyRevision, a.historyRevision); assert.notEqual(result.historyTailRevision, a.historyTailRevision);
  assert.deepEqual(f.reload().turns[0], f.record.turns[0]);
  const loaded = f.reload(); loaded.turns[0].assistant = 'changed earlier'; f.store.persistConversationRecord(loaded);
  assert.notEqual(f.store.revisionFor('legacy').historyRevision, result.historyRevision);
});
