'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHistoryStore } = require('../src/main/app/history-store');
const { createLegacyOutputRecovery } = require('../src/main/projects/legacy-output-recovery');
const { registerHistoryIpc } = require('../src/main/app/history-ipc');
const { MAX_TURNS, MAX_CHARS } = require('../renderer/reference-content');

function fixture(t, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-reference-'));
  const history = createHistoryStore({ getUserDataDir: () => root, recoverLegacyOutput: createLegacyOutputRecovery() });
  history.writeHistoryIndex([]);
  const handlers = new Map();
  const projects = { initialize() {}, getStore: () => ({
    binding: id => id === 'old' ? 'p' : null, get: () => ({ name: '海湾', path: '/private/project' }),
  }) };
  const service = registerHistoryIpc({ ipcMain: { handle: (n, f) => handlers.set(n, f) }, history, projects,
    isHistoryWriter: event => event.trusted, ...extra });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const invoke = (event, name, input) => handlers.get('history:' + name)(event, input);
  const call = (name, input) => invoke({ trusted: true, sender: { id: 7 } }, name, input);
  const save = (id, title, date, turns, extra = {}) => history.persistConversationRecord({ id, title,
    updatedAt: '2026-01-0' + date, sessionId: 'private-session', turns, ...extra });
  const read = (reference, index, section, options) => call('referenceRead', { reference, index, section, ...options });
  return { history, call, read, invoke, save, search: service.searchReference };
}

test('reference list searches saved bodies, titles and project display names in a worker, with exclusion and paging', async t => {
  const { save, call } = fixture(t);
  save('old', '较早的历史', 1, [{ user: '查收目标词', assistant: '正文', thinking: '私密内容' }]);
  save('mid', '有目标词的对话', 2, []);
  save('new', '当前对话', 3, [{ assistant: '另一个目标词' }]);
  const query = { excludeId: 'new', limit: 1 };
  const old = { id: 'old', project: '海湾', title: '较早的历史', updatedAt: '2026-01-01' };
  const mid = { id: 'mid', project: '', title: '有目标词的对话', updatedAt: '2026-01-02' };
  for (const search of ['', '目标词']) {
    assert.deepEqual(await call('referenceList', { ...query, query: search }), { items: [mid], hasMore: true });
    assert.deepEqual(await call('referenceList', { ...query, query: search, offset: 1 }), { items: [old], hasMore: false });
  }
  assert.deepEqual(await call('referenceList', { query: '海湾' }), { items: [old], hasMore: false });
  assert.deepEqual(await call('referenceList', { query: '私密内容' }), { items: [], hasMore: false });
});

test('picker previews visible messages but persists only anchored turn locators, and checks revision at confirmation', async t => {
  const { save, history, call, invoke, read } = fixture(t);
  const turns = [
    { user: '问题', assistant: '过期回复', output: { status: 'complete', final: '可见答复' },
      supplements: [{ id: 's', text: '补充' }, { id: 's', text: '重复' }], activity: ['机密工具日志'],
      references: [{ title: '嵌套引用' }], files: [{ name: '私有附件' }], thinking: '不应传递' },
    { chat: ['旧版过程'], assistant: '旧版过程' },
    { user: '尾部', assistant: '答复二' },
  ];
  save('old', '标题', 1, turns);
  const initial = await call('referencePage', { conversationId: 'old', offset: 0, limit: 2 });
  assert.deepEqual(initial.turns.map(({ key, ...turn }) => turn), [{ index: 0, user: '问题\n\n补充', assistant: '可见答复' }, { index: 1, user: '', assistant: '' }]);
  assert.deepEqual(Object.keys(initial).sort(), ['hasMore', 'revision', 'title', 'total', 'turns']);
  assert.equal(initial.hasMore, true);
  const selected = { conversationId: 'old', scope: 'selected', indexes: [2, 0], revision: initial.revision };
  const next = await call('referencePage', { conversationId: 'old', offset: 2, limit: 2, revision: initial.revision });
  assert.equal(next.hasMore, false);
  const snapshot = await call('referenceSnapshot', selected);
  assert.deepEqual(snapshot, { version: 2, conversationId: 'old', title: '标题', scope: 'selected',
    turns: [initial.turns[0], next.turns[0]].map(({ index, key }) => ({ index, key })) });
  for (const turn of snapshot.turns) assert.match(turn.key, /^[0-9a-f]{64}$/);
  assert.match((await read(snapshot, 0, 'dialogue')).text, /问题[\s\S]*用户补充\n补充[\s\S]*助手\n可见答复/);
  await assert.rejects(read(snapshot, 1, 'dialogue'), /不在引用范围/);
  assert.equal((await read(snapshot, 0, 'process')).text, '');
  assert.equal((await read(snapshot, 0, 'files')).text, '');
  assert.throws(() => invoke({}, 'referencePage', { conversationId: 'old' }), /无权/);
  assert.throws(() => invoke({}, 'referenceRead', { reference: snapshot, index: 0, section: 'dialogue' }), /无权/);
  const source = history.loadConversation('old'); source.turns[2].assistant = '新答复';
  history.persistConversationRecord(source);
  await assert.rejects(call('referenceSnapshot', selected), /已更新/);
  await assert.rejects(call('referencePage', { conversationId: 'old', revision: initial.revision }), /已更新/);
  await assert.rejects(read(snapshot, 2, 'dialogue'), /轮次已删除或无法确认/); // No durable identity in this legacy turn.
  history.writeHistoryIndex([]);
  await assert.rejects(read(snapshot, 0, 'dialogue'), /来源已删除/);
  for (const id of ['../old', 'index', 'INDEX']) await assert.rejects(call('referencePage', { conversationId: id }), /无法读取/);
});

test('sparse references load only selected manifest parts, including a large indexed legacy baseline', async t => {
  const { history, save, call, read } = fixture(t);
  const turns = Array.from({ length: 20 }, (_, i) => ({ ts: 'ts' + i, user: '问题' + i,
    assistant: i === 10 ? '大'.repeat(200000) : '答复' + i }));
  save('large', '长对话', 1, turns);
  const updated = history.loadConversation('large');
  updated.turns[1].assistant = '分片答复';
  updated.turns[19].assistant = '新尾部';
  history.persistConversationRecord(updated);
  const file = history.convFilePath('large'), manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(path.join(file + '.parts', manifest.turns[19].blob), 'unrelated damaged tail');
  const first = await call('referencePage', { conversationId: 'large', offset: 0, limit: 3 });
  const selected = await call('referenceSnapshot', { conversationId: 'large', scope: 'selected',
    indexes: [1, 17], revision: first.revision });
  assert.match((await read(selected, 1, 'dialogue')).text, /分片答复/);
  assert.match((await read(selected, 17, 'dialogue')).text, /答复17/);
  await assert.rejects(call('referenceSnapshot', { conversationId: 'large', scope: 'selected', indexes: [20], revision: first.revision }));
});

test('long source text is bound without the inline text budget and can be read in bounded pages', async t => {
  const { call, save, read } = fixture(t);
  save('large', '过长', 1, [{ user: '能够引用' }, { assistant: 'x'.repeat(MAX_CHARS) }]);
  const { revision } = await call('referencePage', { conversationId: 'large', limit: 1 });
  const source = await call('referenceSnapshot', { conversationId: 'large', scope: 'all', revision });
  assert.equal(source.turns.length, 2);
  const first = await read(source, 1, 'dialogue', { limit: MAX_CHARS });
  assert.equal(first.text.length, 16000);
  assert.equal(first.nextOffset, 16000);
  const tail = await read(source, 1, 'dialogue', { offset: first.total - 10, revision: first.revision });
  assert.equal(tail.text, 'xxxxxxxxxx');
  assert.equal(tail.nextOffset, null);
  save('many', '很多轮', 1, Array.from({ length: MAX_TURNS + 1 }, (_, i) => ({ user: String(i) })));
  const page = await call('referencePage', { conversationId: 'many', offset: MAX_TURNS, limit: 1 });
  assert.equal(page.turns[0].index, MAX_TURNS);
  await assert.rejects(call('referenceSnapshot', { conversationId: 'many', scope: 'all', revision: page.revision }), /512 轮/);
  save('media', '创作', 1, [{ prompt: '月亮', resultPaths: ['/art/moon.png'], artifact: 'secretURL', model: 'private' }], { kind: 'create' });
  const mediaPage = await call('referencePage', { conversationId: 'media' });
  const media = await call('referenceSnapshot', { conversationId: 'media', scope: 'all', revision: mediaPage.revision });
  assert.equal((await read(media, 0, 'dialogue')).text, '用户\n月亮');
  assert.equal((await read(media, 0, 'files')).text, '/art/moon.png');
});

test('scoped reads follow durable turns across edits and moves and expose only public process and verified file records', async t => {
  const { save, call, read, history } = fixture(t);
  const first = { user: '无权限读取的轮次', runId: 'run-0', ts: 'first' };
  const target = { runId: 'run-1', ts: 'second', user: '当时怎样检查？', assistant: '通过',
    activity: { items: [
      { type: 'tool', toolName: 'Bash', status: 'success', input: { command: 'npm test' }, result: '通过了三项' },
      { type: 'tool', toolName: 'Edit', input: { truncated: true, preview: '部分输入' }, error: '写入失败' },
      { type: 'thinking', title: '不可见的思考' },
      { type: 'tool', toolName: 'mcp__relay-references__read', result: '嵌套引用的资料' },
    ], session: { id: 'private-session' } },
    deliverables: { version: 1, conversationId: 'old', runId: 'run-1', turnTs: 'second', complete: true,
      items: [{ name: 'report.md', path: '/project/report.md', size: 57, unrelated: 'private' }] } };
  save('old', '日志', 1, [first, target]);
  const preview = await call('referencePage', { conversationId: 'old' });
  const ref = await call('referenceSnapshot', { conversationId: 'old', scope: 'selected', indexes: [1], revision: preview.revision });
  const process = await read(ref, 1, 'process');
  for (const text of ['Bash', 'npm test', '通过了三项', '部分输入', '已截断', '写入失败']) assert.ok(process.text.includes(text));
  assert.doesNotMatch(process.text, /private|不可见|嵌套|无权限/);
  assert.equal((await read(ref, 1, 'files')).text, 'report.md · 57 B · /project/report.md');
  const source = history.loadConversation('old');
  source.turns.shift();
  source.turns[0].assistant = '已更新';
  source.turns[0].deliverables.runId = 'another-run';
  history.persistConversationRecord(source);
  assert.equal((await read(ref, 1, 'dialogue')).text, '用户\n当时怎样检查？\n\n助手\n已更新');
  assert.equal((await read(ref, 1, 'files')).text, '');
  await assert.rejects(read(ref, 1, 'process', { revision: process.revision }), /已更新/);
  await assert.rejects(read(ref, 0, 'dialogue'), /不在引用范围/);
  save('old', '日志', 2, [first, { user: '替代轮次', runId: 'different', ts: 'third' }]);
  await assert.rejects(read(ref, 1, 'dialogue'), /轮次已删除或无法确认/);
});

test('reference search reads bounded batches of selected turns, finds deep matches and pins the source revision', async t => {
  const { history, save, call, search, read } = fixture(t);
  const turns = Array.from({ length: 28 }, (_, i) => ({
    runId: 'r-' + i, user: i % 2 === 0 ? '不能搜索这轮 Match' : '这是选中的轮次',
    assistant: i === 27 ? 'x'.repeat(45000) + 'Match here' : '',
    activity: { items: [{ type: 'tool', toolName: 'Bash', result: i === 1 ? 'Deep FIND' : 'log' }] },
  }));
  save('local', '历史', 1, turns);
  const page = await call('referencePage', { conversationId: 'local', limit: 1 });
  const indexes = turns.flatMap((_, i) => i % 2 ? [i] : []);
  const ref = await call('referenceSnapshot', { conversationId: 'local', scope: 'selected', indexes, revision: page.revision });
  const reads = [];
  const original = history.readReferencePage;
  history.readReferencePage = (id, options) => {
    if (options.indexes) reads.push(options.indexes);
    return original(id, options);
  };
  const first = await search(ref, { query: 'MATCH' });
  assert.deepEqual(first.items, []);
  assert.equal(first.nextOffset, 12);
  const last = await search(ref, { query: 'match', offset: first.nextOffset, revision: first.revision });
  assert.equal(last.nextOffset, null);
  assert.deepEqual(last.items.map(item => item.round), [28]);
  assert.match(last.items[0].snippet, /Match here/);
  assert.ok(last.items[0].offset > 40000);
  assert.deepEqual(reads, [indexes.slice(0, 12), indexes.slice(12)]);
  assert.match((await read(ref, 27, 'dialogue', { offset: last.items[0].offset, revision: last.revision })).text, /Match here/);
  const process = await search(ref, { query: 'deep find', section: 'process' });
  assert.deepEqual(process.items.map(item => item.round), [2]);
  save('local', '历史', 2, [turns[0], { runId: 'replacement', user: 'Deep FIND', assistant: '替代' }, ...turns.slice(2)]);
  await assert.rejects(search(ref, { query: 'match', offset: 12, revision: first.revision }), /已更新/);
  const updated = await search(ref, { query: 'Deep FIND' });
  assert.deepEqual(updated.items, []);
  assert.deepEqual(updated.unavailableRounds, [2]);
  assert.ok(!reads.at(-1).includes(1));
});

test('reference search cancellation cannot cancel global search in the same window', async t => {
  const seen = [];
  const { call } = fixture(t, { searchService: {
    search: async (_query, _limit, id) => { seen.push(id); return { ok: true, items: [] }; },
    cancel: id => { seen.push('cancel/' + id); return true; }, close() {},
  } });
  await call('search', { query: '查找' });
  await call('referenceList', { query: '查找' });
  await call('referenceCancel');
  assert.deepEqual(seen, ['7', 'reference:7', 'cancel/reference:7']);
});
