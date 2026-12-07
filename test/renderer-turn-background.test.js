'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { harness, full, result } = require('./renderer-activity-harness.cjs');
const marked = require('../renderer/vendor/marked.umd.js');

function previewFixture() {
  const h = harness('plain', { mounted: true });
  const element = () => ({ dataset: {}, children: [], textContent: '',
    append(node) { this.children.push(node); },
    remove() {
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(node => node !== this);
      this.parentNode = null;
    },
    replaceChildren(...nodes) { this.children = nodes; },
    get nextSibling() {
      return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1] || null;
    },
  });
  const messages = element();
  messages.querySelector = selector => {
    const [, name, index] = selector.match(/^\.(conversation-turn-anchor|turn-background)\[data-[\w-]+="(\d+)"\]$/);
    const field = name === 'turn-background' ? 'turn' : 'turnAnchor';
    return messages.children.find(node => node.className === name && node.dataset[field] === index) || null;
  };
  messages.insertBefore = (node, before) => {
    messages.children = messages.children.filter(item => item !== node);
    messages.children.splice(before ? messages.children.indexOf(before) : messages.children.length, 0, node);
    node.parentNode = messages;
  };
  const first = element(), second = element();
  first.className = second.className = 'conversation-turn-anchor';
  first.dataset.turnAnchor = '0'; second.dataset.turnAnchor = '1';
  messages.insertBefore(first, null); messages.insertBefore(second, null);
  Object.assign(h.context, { messagesEl: messages, document: { createElement: element }, renderMarkdown: text => marked.parse(text) });
  h.loadFunction('refreshBackgroundTurn');
  return { h, messages, first, second, panel: () => messages.children.find(node => node.className === 'turn-background') };
}

test('document preview keeps Monitor activity and the finished reply, then renders late output on the original turn', async () => {
  const { h, messages, first, second, panel } = previewFixture();
  h.send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'preview-tool', name: 'Monitor', input: {} }] } });
  h.send({ type: 'system', subtype: 'task_started', task_id: 'preview-job', task_type: 'local_monitor', tool_use_id: 'preview-tool', is_backgrounded: true });
  h.send(full('answer', '文档预览已打开。')); h.send(result('文档预览已打开。'));
  h.conv.turns[0].backgroundActivity = { status: 'running' };
  await h.context.finishRunUnsafe('job', { exitCode: 0, finalResult: result('文档预览已打开。'), backgroundActivity: { status: 'running' } });
  assert.equal(h.persisted.turns[0].assistant, '文档预览已打开。');
  assert.equal(h.persisted.turns[0].status, 'complete');
  assert.equal(h.run.activityState.items.find(row => row.taskId === 'preview-job').status, 'unconfirmed');
  assert.equal(h.context.window.RelayActivity.summaryFor(h.run.activityState).title, '本轮回复已结束');
  assert.deepEqual(messages.children, [first, second]);

  const saved = { ...h.persisted.turns[0], backgroundActivity: { status: 'recycled', reason: '预览会话已关闭 <fixture>' },
    backgroundOutput: [{ id: 'preview-ready', text: '**缩略图**已生成。' }] };
  const state = h.context.activityStateForTurn(saved, { settled: true });
  assert.equal(h.context.window.RelayActivity.summaryFor(state).title, '本轮回复已结束');
  h.context.refreshBackgroundTurn(saved, 0); h.context.refreshBackgroundTurn(saved, 0);
  assert.deepEqual(messages.children, [first, panel(), second]);
  assert.equal(panel().children.length, 2);
  assert.equal(panel().children[0].textContent, '后台后续输出');
  assert.match(panel().children[1].innerHTML, /<strong>缩略图<\/strong>已生成。/);
  assert.equal(saved.assistant, '文档预览已打开。');
});

test('running, completed and recycled status alone never add a footer or reserve space', async () => {
  const { h, messages, first, second, panel } = previewFixture();
  h.context.refreshBackgroundTurn({ assistant: '一段普通回复' }, 0);
  assert.equal(panel(), undefined);
  const recycled = { status: 'recycled', reason: '本轮回复结束时仍有 1 个后台任务' };
  h.context.refreshBackgroundTurn({ backgroundActivity: recycled }, 0);
  assert.deepEqual(messages.children, [first, second]);
  h.context.refreshBackgroundTurn({ backgroundActivity: { status: 'running' } }, 0);
  assert.deepEqual(messages.children, [first, second]);
  h.run.turn.backgroundActivity = h.conv.turns[0].backgroundActivity = recycled;
  await h.context.finishRunUnsafe('job', { exitCode: 0, backgroundActivity: { status: 'running' } });
  assert.deepEqual(messages.children, [first, second]);
  assert.equal(h.persisted.turns[0].backgroundActivity.status, 'recycled');
  h.context.refreshBackgroundTurn({ backgroundActivity: { status: 'completed' } }, 0);
  assert.deepEqual(messages.children, [first, second]);
});

test('reopening a busy conversation restores its stored Monitor status and keeps new foreground content before the panel', async () => {
  const { h, messages, first, panel } = previewFixture();
  h.conv.turns[0].backgroundActivity = { status: 'running' };
  assert.equal(h.run.turn.backgroundActivity, undefined);
  const activity = { dataset: {}, isConnected: true };
  Object.assign(h.context, {
    currentConv: { id: 'previous-view', turns: [] }, pageNavigationVersion: 0,
    currentModel: 'fixture', providerRoutingLoaded: false, contextUsageByConv: new Map(), chatTitle: {},
    currentTier: () => 'fixture', effortForTier: () => 'default', sessionRouteSnapshot: () => null,
    showChatView: () => true, jumpToHistoryMatch: () => false, requestAnimationFrame() {},
    clearConversationMessages: () => { messages.children = []; },
    appendConversationTurnAnchor: index => { assert.equal(index, 0); messages.insertBefore(first, null); },
    appendActivityState: () => { messages.insertBefore(activity, null); return activity; },
  });
  for (const name of ['emitConversationChanged', 'activateComposerDraft', 'refreshComposerPermission', 'hideSkillQuickPopup',
    'renderContextUsage', 'applyWorkdirUI', 'updateModelSwitchUI', 'updateComposerForMode', 'clearConversationIndex',
    'refreshConversationIndex', 'syncRunningUI']) h.context[name] = () => {};
  for (const name of ['mergeTurnBackgroundSnapshot', 'taskTurnHasPersistedOutcome', 'renderHistoryTurn', 'loadConversation']) h.loadFunction(name);
  assert.equal(await h.context.loadConversation('conv'), true);
  assert.equal(h.run.turn.backgroundActivity.status, 'running');
  assert.deepEqual(messages.children, [first, activity]);

  h.run.turn.backgroundOutput = [{ id: 'ready', text: '**预览**已就绪。' }];
  h.context.refreshBackgroundTurn(h.run.turn, 0);
  assert.match(panel().children[1].innerHTML, /<strong>预览<\/strong>已就绪。/);

  const body = { dataset: {} };
  h.context.renderRunOutput = () => messages.insertBefore(body, null);
  h.flush();
  assert.deepEqual(messages.children, [first, activity, body, panel()]);
});

test('a native history write warning survives completion and history replay once, outside the collapsed activity', async () => {
  const { h, messages, first, second, panel } = previewFixture();
  h.send(full('answer', '已生成预览。')); h.send(result('已生成预览。'));
  const event = {
    type: 'system', subtype: 'session_writes_lost', session_id: 'sdk-session', uuid: 'write-warning',
    error_code: 'ENOSPC', lost: ['transcript'], transcript_session_ids: ['sdk-session'],
  };
  h.send(event); h.send(event);
  await h.context.finishRunUnsafe('job', { exitCode: 0, finalResult: result('已生成预览。') });
  const saved = h.persisted.turns[0];
  assert.equal(saved.status, 'complete');
  assert.equal(saved.assistant, '已生成预览。');
  assert.deepEqual(saved.activity.sdkSessionWritesLost.lost, ['transcript']);
  h.context.refreshBackgroundTurn(saved, 0);
  assert.deepEqual(messages.children, [first, panel(), second]);
  assert.equal(panel().children.length, 1);
  assert.equal(panel().children[0].textContent, '磁盘空间不足，原生会话历史可能不完整。');
});

test('a targeted late warning and an independent Monitor update coexist in either receipt order', () => {
  const { h, panel } = previewFixture();
  h.loadFunction('mergeTurnBackgroundSnapshot');
  const warning = { sdkSessionWritesLost: { error_code: 'EDQUOT', lost: ['global_config'] } };
  const monitor = { backgroundActivity: { status: 'completed' } };
  for (const events of [[warning, monitor], [monitor, warning]]) {
    const turn = { status: 'complete', assistant: '回答' };
    for (const event of events) h.context.mergeTurnBackgroundSnapshot(turn, event);
    h.context.refreshBackgroundTurn(turn, 0);
    assert.deepEqual(panel().children.map(node => node.textContent),
      ['磁盘配额已用完，Claude Code 的全局配置更改可能未保存。']);
    h.context.mergeTurnBackgroundSnapshot(turn, { backgroundActivity: { status: 'recycled', reason: '回收会话' } });
    h.context.refreshBackgroundTurn(turn, 0);
    assert.deepEqual(panel().children.map(node => node.textContent), ['磁盘配额已用完，Claude Code 的全局配置更改可能未保存。']);
  }
});
