'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createHistoryStore } = require('../src/main/app/history-store');
const { MemoryStore } = require('../src/main/memory/memory-store');
const { MemoryLearningService } = require('../src/main/memory/memory-learning');

const ts = '2026-01-01T12:00:00.000Z';
const turn = (i, user) => ({ runId: 'run-' + i, ts, status: 'complete', user, assistant: '好的。' });
function fixture(t, input, generate = () => ({ candidates: [] })) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-memory-deltas-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const history = createHistoryStore({ getUserDataDir: () => dir });
  history.writeHistoryIndex([]);
  history.persistConversationRecord({ id: 'chat', updatedAt: ts, projectId: 'A', turns: input });
  const store = new MemoryStore({ dir: path.join(dir, 'memory') });
  const reads = [], calls = [], options = {
    store, stateDir: path.join(dir, 'learning'), loadConversation() { throw Error('unexpected full history load'); },
    listConversations: history.readHistoryIndex, getConversationVersion: history.learningVersion,
    loadConversationTurns: (id, select) => history.readLearningTurns(id, (ref, index, version, excluded) => {
      const include = select(ref, index, version, excluded);
      if (include) reads.push(ref.runId);
      return include;
    }),
    getMemoryVersions: () => store.catalog(), getProjects: () => ['A','B'], limits: { idleMs: 0 },
    generate: async request => { calls.push(request); return generate(request); },
  };
  return { history, store, reads, calls, options, service: () => new MemoryLearningService(options) };
}

test('a persistent 72-turn backfill subsequently reads no bodies and an appended turn is the only selected part', async t => {
  const f = fixture(t, Array.from({ length: 72 }, (_, i) => turn(i, '议题编号 ' + i)));
  const first = f.service();
  for (let i = 0; i < 10; i++) {
    const result = await first.run();
    assert.equal(result.ok, true, JSON.stringify(result));
    if (!result.pending) break;
  }
  assert.equal(new Set(f.reads).size, 72);
  f.reads.length = 0; f.calls.length = 0;
  // A fresh instance must recover the cursor without hydrating the original chat.
  const second = f.service();
  assert.equal((await second.run()).pending, false);
  assert.deepEqual(f.reads, []); assert.equal(f.calls.length, 0);
  f.history.withTurnChanges('chat', () => false, (record, _old, commit) => {
    record.turns.push(turn(72, '新增一轮')); commit(record); return {};
  });
  assert.equal((await second.run()).calls, 1);
  assert.deepEqual(f.reads, ['run-72']);
  assert.ok(!f.calls[0].prompt.includes('议题编号'));
  f.reads.length = 0;
  assert.equal((await second.run()).calls, 0);
  assert.deepEqual(f.reads, []);
  f.history.withTurnChanges('chat', (_ref, index) => index === 24, (record, _old, commit) => {
    record.turns[24].user = '只修改这一轮'; commit(record); return {};
  });
  assert.equal((await second.run()).calls, 1);
  assert.deepEqual(f.reads, ['run-24']);
  f.history.removeConversationRecord('chat', {loadRecord: false});
  assert.equal((await second.run()).calls, 0);
  assert.equal(second.status().conversations, 0);
});

test('changing a project keeps pre-boundary transcripts out of both extraction and source verification', async t => {
  const f = fixture(t, [turn(1, 'A 专属值')]);
  // Reassignment before even the first learning run must protect the old turn.
  f.history.withTurnChanges('chat', () => false, (record, _old, commit) => {
    record.projectId = 'B';
    record.memoryLearningBoundary = { projectId: 'B', turnCount: 1, afterRunId: 'run-1' };
    record.turns.push(turn(2, 'B 专属值')); commit(record); return {};
  });
  const result = await f.service().run();
  assert.equal(result.calls, 1);
  assert.ok(f.calls[0].prompt.includes('B 专属值'));
  assert.ok(!f.calls[0].prompt.includes('A 专属值'));
  assert.deepEqual(f.reads, ['run-2']);
});

test('a model batch can span disk read windows during the first backfill', async t => {
  const input = Array.from({ length: 11 }, (_, i) => turn(i, 'x'.repeat(70) + i));
  const f = fixture(t, input);
  f.options.limits = { idleMs: 0, evidenceItems: 5, chunkChars: 160 };
  const service = f.service();
  let result;
  do { result = await service.run(); assert.equal(result.ok, true); } while (result.pending);
  // Two turns fit per call. The 5-turn disk window must not force batches
  // of two, two, one before arriving at the next window.
  assert.equal(f.calls.length, 6);
  assert.equal(f.calls.flatMap(call => JSON.parse(call.prompt.split('\n').at(-1)).evidence).length, 22);
});

test('a plan-mode history excluded by its full metadata is skipped on subsequent jobs', async t => {
  const f = fixture(t, [turn(1, '计划草案')]);
  f.history.withTurnChanges('chat', () => false, (record, _old, commit) => {
    record.executionMode = { kind: 'plan' }; commit(record); return {};
  });
  assert.equal((await f.service().run()).calls, 0);
  f.reads.length = 0;
  assert.equal((await f.service().run()).calls, 0);
  assert.deepEqual(f.reads, []);
  f.history.withTurnChanges('chat', () => false, (record, _old, commit) => {
    delete record.executionMode; commit(record); return {};
  });
  assert.equal((await f.service().run()).calls, 1);
});

test('an empty foreground interval does not claim a chunk, and a changed source is rechecked before committing', async t => {
  const f = fixture(t, [turn(1,'当前值是周四。')], request => {
    f.history.withTurnChanges('chat', () => true, (record, _old, commit) => {
      record.turns[0].user = '更正了错误的来源'; commit(record); return {};
    });
    const [q] = JSON.parse(request.prompt.slice(request.prompt.lastIndexOf('\n') + 1)).evidence;
    return { candidates: [{name:'例会', type:'project', description:'例会', body:'当前值是周四。', evidence:[{id:q.id,quote:q.text}]}] };
  });
  let active = false;
  setImmediate(() => { active = true; });
  f.options.isForegroundActive = () => active;
  const foreground = await f.service().run();
  assert.ok(foreground.pending); assert.equal(foreground.calls, 0); assert.deepEqual(f.reads, []);
  f.options.isForegroundActive = () => false;
  const resumed = await f.service().run();
  assert.equal(resumed.skipped, 1);
  assert.deepEqual(f.store.list(), []);
});

test('a known user fact and a plain acknowledgement cost no model call, additional substantive reply remains eligible', async t => {
  const f = fixture(t, [turn(1,'本项目的例会是周四。')]);
  f.store.write('meeting.md', '---\nname: 例会\ndescription: 例会\nscope: project\nprojectId: A\ntype: project\n---\n本项目的例会是周四。');
  assert.equal((await f.service().run()).calls, 0);
  f.history.withTurnChanges('chat', () => false, (record,_old,commit) => {
    record.turns.push({...turn(2,'本项目的例会是周四。'),assistant:'用户另外确认了报告格式。'}); commit(record); return {};
  });
  assert.equal((await f.service().run()).calls, 1);
  assert.ok(f.calls[0].prompt.includes('报告格式'));
  assert.ok(!f.calls[0].prompt.includes('本项目的例会是周四。'));
});
