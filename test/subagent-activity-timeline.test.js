'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const activity = require('../renderer/activity-stream');

const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
const assistant = (state, ...content) => activity.ingest(state, { type: 'assistant', message: { id: 'm' + state.received, content } });
const agent = name => use('call-' + name, 'Agent', { name, description: '检查文档 ' + name });
const lifecycle = (state, subtype, name, extra = {}) => activity.ingest(state, { type: 'system', subtype, task_id: 'task-' + name,
  tool_use_id: 'call-' + name, task_type: 'local_agent', ...extra });
function rows(state) {
  return activity.groupSubagentItems(state.items).map(entry => entry.members
    ? Array.from(entry.members.values(), event => [activity.subagentDetail(event.item).displayName, event.status])
    : entry.toolName || entry.type);
}

test('adjacent launches share one stable group while parent tools and thinking keep their positions', () => {
  const state = activity.createState();
  assistant(state, agent('目录'), agent('版式'), agent('引用'), agent('插图'));
  for (const name of ['目录', '版式', '引用', '插图']) lifecycle(state, 'task_started', name);
  assistant(state, { type: 'text', text: '分项检查已启动。' });
  lifecycle(state, 'task_notification', '目录', { status: 'completed' });
  assistant(state, use('preview', 'Read', { file_path: '文档预览.md' }));
  lifecycle(state, 'task_notification', '版式', { status: 'completed' });
  assistant(state, { type: 'thinking', thinking: '核对引用' });
  lifecycle(state, 'task_updated', '引用', { patch: { status: 'completed' } });
  lifecycle(state, 'task_notification', '引用', { status: 'completed' });
  lifecycle(state, 'task_notification', '插图', { status: 'completed' });
  const expected = [
    [['目录', 'success'], ['版式', 'success'], ['引用', 'success'], ['插图', 'success']], 'Read', 'thinking',
  ];
  assert.deepEqual(rows(state), expected);
  state.items.push({ id: 'untimed', type: 'status' });
  assert.deepEqual(rows(state), [...expected, 'status']);
  activity.finish(state);
  assert.deepEqual(rows(activity.hydrate(activity.serialize(state))), [...expected, 'status']);
  const html = activity.renderItem(activity.groupSubagentItems(state.items)[0]);
  assert.equal((html.match(/class="process-subagent-name"/g) || []).length, 4);
  const [iconStack, label] = html.split('<div class="process-subagent-label">');
  assert.equal((iconStack.match(/class="subagent-glyph /g) || []).length, 4);
  assert.equal((label.match(/class="subagent-glyph /g) || []).length, 2);
  assert.match(html, /另外 2 个/);
});

test('early task, late tool-use frames and native agent identity resolve to the same stable owner', () => {
  const state = activity.createState();
  lifecycle(state, 'task_started', 'early');
  const original = state.items[0], originalSeed = activity.subagentDetail(original).seed;
  assistant(state, agent('early'));
  activity.ingest(state, { type: 'user', tool_use_result: { isAsync: true, agentId: 'native-agent' }, message: {
    content: [{ type: 'tool_result', tool_use_id: 'call-early', content: 'started' }],
  } });
  activity.ingest(state, { type: 'assistant', agent_id: 'native-agent', parent_tool_use_id: 'call-early',
    message: { content: [{ type: 'text', text: '目录已核对' }] } });
  lifecycle(state, 'task_notification', 'early', { status: 'completed' });
  assistant(state, use('send-again', 'SendMessage', {}));
  lifecycle(state, 'task_started', 'early', { tool_use_id: 'send-again', run_id: 'next' });
  activity.ingest(state, { type: 'system', subtype: 'task_progress', tool_use_id: 'send-again', summary: '继续处理' });
  assert.equal(state.items.length, 2);
  assert.equal(state.items[0].detail, '继续处理');
  assert.equal(state.items[1].type, 'tool');
  assert.deepEqual(rows(state), [[['early', 'running']], 'SendMessage']);
  for (const saved of [state, activity.hydrate(activity.serialize(state))]) {
    const item = saved.items[0];
    assert.deepEqual(activity.subagentDetail(item), {
      item, itemId: original.id, seed: originalSeed, agentId: 'native-agent', taskId: 'task-early', toolUseId: 'call-early',
      displayName: 'early',
    });
  }
});

test('a progress frame that first links native task and tool IDs reconciles both placeholders in the initial slot', () => {
  const state = activity.createState();
  lifecycle(state, 'task_started', 'late-alias', { tool_use_id: undefined });
  const [initial] = activity.groupSubagentItems(state.items);
  assistant(state, use('read-first', 'Read', {}), agent('late-alias'));
  lifecycle(state, 'task_progress', 'late-alias', { summary: '已定位' });
  assert.deepEqual(rows(state), [[['late-alias', 'running']], 'Read']);
  assert.equal(activity.groupSubagentItems(state.items)[0].id, initial.id);
  assert.equal(state.items[1].detail, '已定位');
});

test('progress, pauses and delayed heartbeats update the original Agent slot and preserve parent steps', () => {
  const state = activity.createState();
  assistant(state, agent('预览'));
  lifecycle(state, 'task_started', '预览', { description: '读取目录' });
  assistant(state, use('probe', 'Glob', {}));
  lifecycle(state, 'task_updated', '预览', { patch: { description: '核对页码', status: 'running' } });
  lifecycle(state, 'task_updated', '预览', { patch: { description: '核对页码', status: 'running' } });
  assistant(state, { type: 'text', text: '请稍候。' });
  lifecycle(state, 'task_progress', '预览', { description: '核对页码', summary: '第 6 页' });
  lifecycle(state, 'task_progress', '预览', { description: '核对页码', summary: '第 6 页' });
  lifecycle(state, 'task_updated', '预览', { patch: { status: 'paused' } });
  assert.deepEqual(rows(state), [[['预览', 'paused']], 'Glob']);
  assert.equal(state.items[0].subagentEvents.length, 2);
  assert.match(activity.renderItem(activity.groupSubagentItems(state.items)[0]), /已暂停/);
  lifecycle(state, 'task_notification', '预览', { status: 'completed' });
  lifecycle(state, 'task_progress', '预览', { summary: '滞后的进度' });
  assert.deepEqual(rows(state), [[['预览', 'success']], 'Glob']);
  assert.equal(state.items[0].detail, '第 6 页');
});

test('different launch batches keep their positions; old progress receipts project once even across user input', () => {
  const timeline = require('../renderer/supplement-timeline');
  const state = activity.createState();
  assistant(state, agent('甲'), agent('乙'));
  assistant(state, use('read', 'Read', {}));
  assistant(state, agent('丙'));
  lifecycle(state, 'task_notification', '甲', { status: 'completed' });
  const saved = activity.serialize(state);
  // A previous Relay version recorded a running receipt after every parent step.
  const legacy = saved.items[1];
  for (let i = 0; i < 35; i++) legacy.subagentEvents.push({ status: 'running', order: 10 + i, prose: 5 + i });
  legacy.subagentEvents.push({ status: 'error', order: 45, prose: 40 });
  const restored = activity.hydrate(saved);
  assert.deepEqual(rows(restored), [[['甲', 'success'], ['乙', 'error']], 'Read', [['丙', 'running']]]);
  const [earlier, later] = timeline.plan({ activityItems: activity.projectSubagentItems(restored.items),
    supplements: [{ id: 'supplement', presentation: {version: 1, order: 2, textLength: 0, messageId: null} }] });
  assert.deepEqual(earlier.items.filter(e => e.item).map(e => e.item.input.name), ['甲', '乙']);
  assert.deepEqual(later.items.map(e => e.item?.input.name), ['丙']);
  assert.equal(legacy.subagentEvents.length, 37);
});

test('legacy complete statuses, escaped names, Monitor and distinct agents with the same visible name', () => {
  const state = activity.hydrate({ phase: 'complete', items: [
    { id: 'x', toolUseId: 'x', toolName: 'Agent', type: 'task', status: 'complete', input: { name: '<同名>' } },
    { id: 'y', taskId: 'y', taskType: 'local_agent', type: 'task', status: 'completed', title: '<同名>' },
    { id: 'z', taskType: 'local_monitor', toolName: 'Monitor', type: 'task', status: 'running', title: '监听文件' },
  ] });
  const [group, monitor] = activity.groupSubagentItems(state.items);
  assert.equal(group.members.size, 2);
  assert.equal(monitor, state.items[2]);
  const html = activity.renderItem(group);
  assert.match(html, /已完成/); assert.match(html, /&lt;同名&gt;/); assert.doesNotMatch(html, /<同名>/);
  assert.deepEqual(Array.from(group.members.keys(), item => activity.subagentDetail(item).seed), ['x', 'y']);
});

test('stream snapshots do not split a status group by replaying earlier prose or revive a finished agent', () => {
  const state = activity.createState();
  const stream = event => activity.ingest(state, { type: 'stream_event', event });
  const content = [{ type: 'text', text: '开始核对' }, agent('预览')];
  stream({ type: 'message_start', message: { id: 'streamed' } });
  for (const [index, block] of content.entries()) {
    stream({ type: 'content_block_start', index, content_block: block });
    stream({ type: 'content_block_stop', index });
  }
  activity.ingest(state, { type: 'assistant', message: { id: 'streamed', content } });
  lifecycle(state, 'task_notification', '预览', { status: 'completed' });
  activity.ingest(state, { type: 'user', tool_use_result: { isAsync: true, agentId: 'native-preview' },
    message: { content: [{ type: 'tool_result', tool_use_id: 'call-预览', content: '后台启动成功' }] } });
  activity.ingest(state, { type: 'assistant', parent_tool_use_id: 'call-预览', agent_id: 'native-preview',
    message: { id: 'late-transcript', content: [{ type: 'text', text: '预览记录' }] } });
  assert.deepEqual(rows(state), [[['预览', 'success']]]);
  assert.equal(state.items[0].status, 'success');
  assert.match(state.items[0].result, /预览记录/);
  assert.equal(activity.subagentDetail(state.items[0]).agentId, 'native-preview');
});
