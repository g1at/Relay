'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const output = require('../renderer/assistant-output');
const activity = require('../renderer/activity-stream');

const args = { message: '已确认 "周会"，资料位于 A\\B。', summary: '日程', to: 'calendar-peer' };
const echo = JSON.stringify(args);
const input = { type: 'message', recipient: args.to, recipient_kind: 'agent', content: '补充记录', ...args };
const tool = { type: 'tool_use', id: 'send-one', name: 'SendMessage', input };
const frame = (blocks, fields = {}) => ({ type: 'assistant', message: { id: 'm', content: blocks }, ...fields });
const stream = (type, fields) => ({ type: 'stream_event', event: { type, ...fields } });
const visibleNarration = state => output.processItems(state)
  .filter(item => item.type === 'narration').map(item => item.displayText ?? item.result).join('');

test('SendMessage argument deltas stay out of the reply and narration while the full input remains in the tool card', () => {
  const state = output.createState(), timeline = activity.createState();
  function send(event) {
    output.ingest(state, event);
    activity.ingest(timeline, event);
    assert.equal(output.preview(state)?.text || '', '', 'live reply');
    assert.equal(visibleNarration(state), '', 'inline narration');
  }
  send(stream('message_start', { message: { id: 'm' } }));
  const thinking = { type: 'thinking', thinking: '核对日程' };
  send(stream('content_block_start', { index: 0, content_block: thinking }));
  send(stream('content_block_stop', { index: 0 }));
  send(frame([thinking], { uuid: 'thinking-frame' }));
  send(stream('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }));
  for (const text of echo) send(stream('content_block_delta', { index: 1, delta: { type: 'text_delta', text } }));
  send(stream('content_block_stop', { index: 1 }));
  send(frame([{ type: 'text', text: echo }], { uuid: 'text-frame' }));
  send(stream('content_block_start', { index: 2, content_block: { ...tool, input: {} } }));
  send(stream('content_block_delta', { index: 2, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }));
  send(stream('content_block_stop', { index: 2 }));
  const completeTool = frame([tool], { uuid: 'tool-frame' });
  send(completeTool);
  send(stream('message_delta', { delta: { stop_reason: 'tool_use' } }));
  const replay = output.createState(output.serialize(state));
  output.ingest(replay, completeTool);
  assert.deepEqual(output.processItems(replay).filter(item => item.type === 'narration'), []);
  assert.deepEqual(timeline.items.filter(item => item.toolName === 'SendMessage').map(item => item.input), [input]);
});

test('a final JSON reply matching the SendMessage shape is released when there is no tool call', () => {
  const state = output.createState();
  output.ingest(state, frame([{ type: 'text', text: echo }]));
  output.ingest(state, stream('message_delta', { delta: { stop_reason: 'end_turn' } }));
  assert.equal(output.preview(state)?.text, echo);
  assert.equal(output.finish(state, { exitCode: 0, finalResult: { type: 'result', subtype: 'success', result: echo } }), echo);
});

test('a potential argument object is released as soon as trailing prose arrives', () => {
  const state = output.createState();
  const push = text => output.ingest(state, stream('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }));
  push(echo);
  assert.equal(output.preview(state)?.text || '', '');
  push(' 见附件。');
  assert.equal(output.preview(state)?.text, echo + ' 见附件。');
  assert.equal(visibleNarration(state), echo + ' 见附件。');
});

test('a full assistant frame suppresses only standalone text matching the immediately following SendMessage', () => {
  const mismatches = Object.keys(args).map(key => JSON.stringify({ ...args, [key]: 'different' }));
  const texts = [...mismatches, JSON.stringify({ ...args, attachment: 'calendar.csv' }), '```json\n' + echo + '\n```', '格式示例\n' + echo];
  for (const text of texts) {
    const state = output.createState();
    output.ingest(state, frame([{ type: 'text', text }, tool]));
    assert.equal(visibleNarration(state), text);
  }
  for (const [blocks, expected] of [
    [[{ type: 'text', text: echo }, tool], ''],
    [[{ type: 'text', text: echo }, { ...tool, name: 'OtherTool' }], echo],
    [[{ type: 'text', text: echo }, { type: 'text', text: '另附说明。' }, tool], echo + '另附说明。'],
  ]) {
    const state = output.createState();
    output.ingest(state, frame(blocks));
    assert.equal(visibleNarration(state), expected);
  }
});

test('legacy output without tool inputs uses the matching activity receipt and leaves source records intact', () => {
  const saved = { version: 5, status: 'complete', messages: [{ id: 'm', parent: '', contextEpoch: 0, order: 1,
    stopReason: 'tool_use', blocks: [
      { index: 0, type: 'thinking', text: '', order: 2, full: true, wireUuids: ['thinking-frame'] },
      { index: 1, type: 'text', text: echo, order: 3, full: true, wireUuids: ['text-frame'] },
      { index: 2, type: 'tool_use', text: '', order: 4, full: true, wireUuids: ['tool-frame'] },
    ] }] };
  const original = JSON.stringify(saved);
  const timeline = activity.createState();
  activity.ingest(timeline, frame([tool], { uuid: 'tool-frame' }));
  const restored = output.createState(saved);
  output.restoreSendMessageEchoes(restored, timeline.items);
  assert.equal(visibleNarration(restored), '');
  assert.deepEqual(timeline.items[0].input, input);
  assert.equal(JSON.stringify(saved), original);
  const unmatched = output.createState(saved);
  output.restoreSendMessageEchoes(unmatched, [{ ...timeline.items[0], sourceMessageId: 'another-message' }]);
  assert.equal(visibleNarration(unmatched), echo);
});
