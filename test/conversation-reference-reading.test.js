'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHistoryStore } = require('../src/main/app/history-store');
const { registerHistoryIpc } = require('../src/main/app/history-ipc');
const { historyGrants, referenceManifest, createReferenceToolFactory } = require('../src/main/sdk/conversation-reference-tools');

test('a picker selection survives restart and the SDK reads only the selected source turn from local history', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-reference-reading-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function openHistory() {
    const history = createHistoryStore({ getUserDataDir: () => root });
    const handlers = new Map();
    const ipc = registerHistoryIpc({ ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, history });
    return { history, ipc, picker: (name, args) => handlers.get('history:reference' + name)({}, args) };
  }
  const writer = openHistory();
  writer.history.writeHistoryIndex([]);
  const source = { id: 'source', title: '存储设计', turns: [
    { runId: 'first', ts: 't1', user: '未经选择的问题' },
    { runId: 'second', ts: 't2', user: '扫描策略', assistant: '每日扫描',
      activity: { items: [{ type: 'tool', toolName: 'Read', result: '读到了已有统计' }] },
      deliverables: { version: 1, conversationId: 'source', runId: 'second', turnTs: 't2',
        complete: true, items: [{ name: '统计报告', path: '/example/report.md' }] } },
  ] };
  writer.history.persistConversationRecord(source);
  const { revision } = await writer.picker('Page', { conversationId: source.id });
  const ref = await writer.picker('Snapshot', { conversationId: source.id, scope: 'selected', indexes: [1], revision });
  const destination = { id: 'destination', title: '设计评审', turns: [{ user: '当时怎么做的？', conversationReferences: [ref] }] };
  writer.history.persistConversationRecord(destination);
  await writer.ipc.close();

  // Reopen from disk without reusing any picker or grant cache.
  const reader = openHistory();
  const saved = reader.history.loadConversation(destination.id).turns;
  assert.doesNotMatch(JSON.stringify(saved), /未经选择|每日扫描|读到了已有统计|report\.md/);
  const grants = historyGrants(saved);
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const { instance } = createReferenceToolFactory({ getGrants: () => grants, readReference: reader.ipc.readReference,
    searchReference: reader.ipc.searchReference })(sdk)['relay-references'];
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'relay-reference-test', version: '1' });
  t.after(async () => { await client.close(); await instance.close(); await reader.ipc.close(); });
  await instance.connect(serverTransport);
  await client.connect(clientTransport);
  const call = (name, args) => client.callTool({ name, arguments: args });
  const list = JSON.parse((await call('list', {})).content[0].text);
  assert.deepEqual(list.items.map(item => item.rounds), [[2]]);
  const referenceId = list.items[0].referenceId;
  assert.ok(referenceManifest([ref]).includes(referenceId));
  const read = (section, round = 2) => call('read', { referenceId, round, section });
  const search = async query => JSON.parse((await call('search', { referenceId, query, section: 'dialogue' })).content[0].text);
  assert.deepEqual((await search('扫描')).items.map(item => item.round), [2]);
  assert.deepEqual((await search('未经选择')).items, []);
  assert.equal((await read('dialogue', 1)).isError, true);
  assert.match((await read('process')).content[0].text, /读到了已有统计/);
  assert.match((await read('files')).content[0].text, /report\.md/);
  source.turns[1].assistant = '手动刷新';
  reader.history.persistConversationRecord(source);
  assert.match((await read('dialogue')).content[0].text, /手动刷新/);
  reader.history.removeConversationRecord(source.id);
  const deleted = await read('dialogue');
  assert.equal(deleted.isError, true);
  assert.match(deleted.content[0].text, /来源已删除/);
});
