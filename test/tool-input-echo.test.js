'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const output = require('../renderer/assistant-output');
const activity = require('../renderer/activity-stream');

const textBlock = text => ({ type: 'text', text });
const call = (name, input, id = 'call-1') => ({ type: 'tool_use', id, name, input });
const frame = (content, { id = 'notes', uuid, parent, stop_reason } = {}) => ({
  type: 'assistant', uuid, parent_tool_use_id: parent, message: { id, content, stop_reason },
});
const stream = (type, fields) => ({ type: 'stream_event', event: { type, ...fields } });
const narrations = (state, options) => output.processItems(state, options)
  .filter(item => item.type === 'narration').map(item => item.displayText);

test('streamed argument text and input deltas stay in their own built-in and MCP tool cards', () => {
  for (const [name, input] of [
    ['Read', { file_path: 'meeting-notes.md', offset: 2, limit: 10 }],
    ['Edit', { file_path: 'meeting-notes.md', old_string: 'Monday', new_string: 'Tuesday', replace_all: false }],
    ['mcp__calendar__set_title', { entries: [{ day: 2, title: 'Morning } "sync"' }], enabled: true }],
  ]) {
    const state = output.createState();
    const timeline = activity.createState();
    function send(event) {
      output.ingest(state, event);
      activity.ingest(timeline, event);
      assert.equal(output.preview(state)?.text || '', '', name + ' reply');
      assert.deepEqual(narrations(state), [], name + ' narration');
    }
    const json = JSON.stringify(input);
    send(stream('message_start', { message: { id: 'notes' } }));
    send(stream('content_block_start', { index: 0, content_block: textBlock('') }));
    for (const text of json) send(stream('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }));
    send(stream('content_block_stop', { index: 0 }));
    send(frame([textBlock(json)], { uuid: 'text-frame' }));
    send(stream('content_block_start', { index: 1, content_block: call(name, {}) }));
    for (const partial_json of json) {
      send(stream('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json } }));
    }
    send(stream('content_block_stop', { index: 1 }));
    send(frame([call(name, input)], { uuid: 'tool-frame', stop_reason: 'tool_use' }));
    const cards = timeline.items.filter(item => item.toolName === name);
    assert.equal(cards.length, 1);
    assert.deepEqual(cards[0].input, input);
    assert.deepEqual(narrations(output.createState(output.serialize(state))), []);
  }
});

test('arbitrary MCP tools match nested objects by keys and arrays by value and position', () => {
  const tool = 'mcp__calendar__update_events';
  const input = { events: [{ id: 1, tags: ['a', 'b'], settings: { public: false, zone: null } }], commit: true };
  const equivalent = { commit: true, events: [{ settings: { zone: null, public: false }, tags: ['a', 'b'], id: 1 }] };
  const different = [
    { ...equivalent, events: [{ ...equivalent.events[0], tags: ['b', 'a'] }] },
    { ...equivalent, events: [{ ...equivalent.events[0], id: '1' }] },
    { ...equivalent, events: [{ ...equivalent.events[0], settings: { public: false } }] },
    { ...equivalent, dryRun: false },
  ];
  for (const [candidate, same] of [[equivalent, true], ...different.map(value => [value, false])]) {
    const json = JSON.stringify(candidate, null, 2);
    const state = output.createState();
    output.ingest(state, frame([textBlock(json), call(tool, input)], { stop_reason: 'tool_use' }));
    assert.deepEqual(narrations(state), same ? [] : [json]);
  }
});

test('Bash accepts SDK-added description and timeout only when the original arguments agree', () => {
  const command = 'echo Calendar';
  const actual = { command, description: 'Print the calendar label', timeout: 1000 };
  for (const [name, candidate, input, expectedEcho] of [
    ['Bash', { command }, actual, true],
    ['Bash', { command, timeout: 1000 }, actual, true],
    ['Bash', { command, description: actual.description }, actual, true],
    ['Bash', { command: 'echo Notes' }, actual, false],
    ['Bash', { command, timeout: 100 }, actual, false],
    ['Bash', { command, description: 'Print another label' }, actual, false],
    ['Bash', { command }, { ...actual, run_in_background: true }, false],
    ['Bash', { command, run_in_background: true }, actual, false],
    ['mcp__calendar__run', { command }, actual, false],
  ]) {
    const json = JSON.stringify(candidate);
    const state = output.createState();
    output.ingest(state, frame([textBlock(json), call(name, input)], { stop_reason: 'tool_use' }));
    assert.deepEqual(narrations(state), expectedEcho ? [] : [json]);
  }
});

test('plain JSON, fenced examples and prose remain readable beside a real tool call', () => {
  const input = { file_path: 'notes.md', limit: 3 };
  const json = JSON.stringify(input);
  for (const text of [
    '示例\n' + json,
    '```json\n' + json + '\n```',
    '    ' + json,
    json + '\n保留此示例。',
    JSON.stringify({ file_path: 'notes.md' }),
    JSON.stringify({ ...input, extra: true }),
  ]) {
    const state = output.createState();
    output.ingest(state, frame([textBlock(text), call('Read', input)]));
    assert.deepEqual(narrations(state), [text]);
  }
  const state = output.createState();
  output.ingest(state, frame([textBlock(json)], { stop_reason: 'end_turn' }));
  assert.equal(output.preview(state)?.text, json);
  assert.equal(output.finish(state, { exitCode: 0, finalResult: { type: 'result', subtype: 'success', result: json } }), json);
});

test('nonobject answers continue to stream, including arrays and fenced JSON', () => {
  for (const text of ['[{"day":1', '```json\n{"day":1', '日程如下：{"day":1']) {
    const state = output.createState();
    output.ingest(state, stream('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }));
    assert.equal(output.preview(state)?.text, text);
    assert.deepEqual(narrations(state), [text]);
  }
});

test('an empty streaming placeholder or incomplete argument fragment cannot prove a match', () => {
  const state = output.createState();
  const empty = '{}';
  output.ingest(state, stream('message_start', { message: { id: 'notes' } }));
  output.ingest(state, frame([textBlock(empty)], { uuid: 'text-frame' }));
  output.ingest(state, stream('content_block_start', { index: 1, content_block: call('Read', {}) }));
  output.ingest(state, stream('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{"file_path":' } }));
  output.ingest(state, stream('content_block_stop', { index: 1 }));
  output.ingest(state, frame([call('Read', { file_path: 'notes.md' })], { uuid: 'tool-frame', stop_reason: 'tool_use' }));
  assert.deepEqual(narrations(state), [empty]);
});

test('a tool cannot suppress a nonadjacent block, another message or its parent', () => {
  const input = { file_path: 'notes.md' };
  const json = JSON.stringify(input);
  const state = output.createState();
  output.ingest(state, frame([textBlock(json), textBlock('另有说明。'), call('Read', input)], { id: 'first' }));
  output.ingest(state, frame([textBlock(json)], { id: 'second', stop_reason: 'end_turn' }));
  output.ingest(state, frame([call('Read', input, 'third-read')], { id: 'third' }));
  output.ingest(state, frame([call('Read', input, 'child-read')], { id: 'second', parent: 'agent-1' }));
  assert.deepEqual(narrations(state), [json, '另有说明。', json]);
  assert.deepEqual(narrations(state, { includeChildren: true }), [json, '另有说明。', json]);
});

test('starting a new message invalidates the previous pending JSON row in the live projection', () => {
  const state = output.createState(), changed = new Set();
  const json = '{"agenda":"weekly"}';
  output.ingest(state, frame([textBlock(json)], { id: 'earlier' }));
  assert.deepEqual(narrations(state), []);
  output.ingest(state, stream('message_start', { message: { id: 'later' } }), changed);
  assert.deepEqual([...changed].map(message => message.id), ['earlier', 'later']);
  assert.deepEqual(narrations(state), [json]);
});

test('retracting a matching tool frame releases the original JSON paragraph', () => {
  const state = output.createState();
  const input = { notebook: 'calendar', range: [2, 4] };
  const json = JSON.stringify(input);
  output.ingest(state, frame([textBlock(json)], { uuid: 'text-frame' }));
  output.ingest(state, frame([call('mcp__notes__select', input)], { uuid: 'tool-frame', stop_reason: 'tool_use' }));
  assert.deepEqual(narrations(state), []);
  output.ingest(state, { type: 'system', subtype: 'model_refusal_fallback', retracted_message_uuids: ['tool-frame'] });
  assert.deepEqual(narrations(state), [json]);
  output.ingest(state, stream('message_delta', { delta: { stop_reason: 'end_turn' } }));
  assert.deepEqual(narrations(state), [json]);
  assert.equal(output.preview(state)?.text, json);
});
