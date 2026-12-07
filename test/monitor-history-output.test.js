'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHistoryStore } = require('../src/main/app/history-store');
const { createBackgroundTurnHistory } = require('../src/main/app/background-turn-history');
const { createMonitorHistoryRecovery } = require('../src/main/live/monitor-history-output');

test('reopening a document preview recovers the original SDK output once without changing subsequent turns or sidebar dates', async t => {
  const config = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-preview-history-'));
  t.after(() => fs.rm(config, { recursive: true, force: true }));
  const cwd = '/preview/' + 'long/'.repeat(44);
  const sdkProjectDirectory = cwd.replace(/[^A-Za-z0-9]/g, '-').slice(0, 200) + '-m9nlqu';
  const dir = path.join(config, 'projects', sdkProjectDirectory);
  await fs.mkdir(dir, { recursive: true });
  const conversationId = randomUUID(), sessionId = randomUUID(), runId = randomUUID();
  const boundary = randomUUID(), notice = randomUUID(), messageId = randomUUID();
  const tool = 'preview-html-tool', task = 'preview-html-task';
  const ts = '2026-11-15T09:00:00Z', updatedAt = '2026-11-15T10:00:00Z';
  const source = { runId, ts, status: 'complete', assistant: '第一份文档预览已打开', sdkLastMessageUuid: boundary,
    sdkSessionContext: { configDir: config, cwd, sessionId }, sdkToolUseIds: [tool],
    activity: { items: [{ toolName: 'Monitor', toolUseId: tool, taskId: task }] } };
  const next = { runId: randomUUID(), ts: updatedAt, status: 'complete', assistant: '第二份文档预览已打开' };
  const store = createHistoryStore({ getUserDataDir: () => config, recoverLegacyOutput: record => record });
  const open = () => store.loadConversation(conversationId);
  const emitted = [];
  const service = createBackgroundTurnHistory({ load: store.loadConversation, persist: store.persistConversationRecord,
    emit: snapshot => emitted.push(snapshot) });
  const recovery = () => createMonitorHistoryRecovery({ configDir: () => config, update: service.update });
  const recover = recovery();
  const file = path.join(dir, sessionId + '.jsonl');
  const row = (uuid, parentUuid, type, fields) => JSON.stringify({ sessionId, isSidechain: false, uuid, parentUuid, type, ...fields });
  const text = '第一份文档的两页预览均已生成。';
  await fs.writeFile(file, [
    row(notice, boundary, 'user', { promptSource: 'system', turnOrigin: 'task_notification',
      origin: { kind: 'task-notification', producer: 'session-task' }, message: { role: 'user',
        content: '<task-notification><task-id>' + task + '</task-id><tool-use-id>' + tool + '</tool-use-id><status>completed</status></task-notification>' } }),
    row(messageId, notice, 'assistant', { message: { role: 'assistant', content: [{ type: 'text', text }] } }),
  ].join('\n') + '\n');
  // More recent SDK traffic can extend well past the live-tail window.
  await fs.appendFile(file, ('{"type":"queue-operation","summary":"' + 'x'.repeat(4000) + '"}\n').repeat(560));
  const write = turn => store.persistConversationRecord({ id: conversationId, updatedAt, turns: [turn, next] });
  for (const excluded of [{ forkedFromRunId: randomUUID() }, { status: 'running' }, { sdkToolUseIds: ['different-call'] }]) {
    write({ ...source, ...excluded });
    await recover(open());
    assert.equal(open().turns[0].backgroundOutput, undefined);
  }
  write(source);
  await Promise.all([recover(open()), recover(open())]);
  assert.deepEqual(open().turns, [{ ...source, backgroundOutput: [{ id: messageId, text }] }, next]);
  assert.equal(open().updatedAt, updatedAt);
  assert.equal(store.readHistoryIndex()[0].updatedAt, updatedAt);
  await recover(open());
  await recovery()(open()); // Fresh app process with an empty scan cache.
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].runId, runId);
});
