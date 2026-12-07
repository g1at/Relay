'use strict';

// Exercise the actual CLI, Bash and Read against a deterministic loopback model.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createLiveSession } = require('../src/main/sdk/claude-sdk');

const prompt = 'Check the local shell placeholder fixture.';
const hint = '[Relay 工具调用提示]';
const tool = (id, name, input) => ({ type: 'tool_use', id, name, input });

function sendMessage(res, body, block) {
  const stop = block.type === 'text' ? 'end_turn' : 'tool_use';
  const message = { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', model: body.model,
    content: [block], stop_reason: stop, stop_sequence: null, usage: { input_tokens: 24, output_tokens: 12 } };
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(message));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const emit = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  emit('message_start', { message: { ...message, content: [], stop_reason: null } });
  emit('content_block_start', { index: 0, content_block: block.type === 'text' ? { type: 'text', text: '' } : { ...block, input: {} } });
  emit('content_block_delta', { index: 0, delta: block.type === 'text'
    ? { type: 'text_delta', text: block.text } : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
  emit('content_block_stop', { index: 0 });
  emit('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 12 } });
  emit('message_stop', {});
  res.end();
}

// Only consider what the CLI supplied *after* the specific tool call. An
// earlier reminder retained in the transcript cannot satisfy the assertions.
function afterCall(messages, id) {
  const index = messages.findLastIndex(m => m.role === 'assistant' && Array.isArray(m.content)
    && m.content.some(b => b.type === 'tool_use' && b.id === id));
  assert.ok(index >= 0, 'original tool call missing: ' + id);
  const tail = messages.slice(index + 1);
  const receipt = tail.flatMap(m => Array.isArray(m.content) ? m.content : [])
    .find(b => b.type === 'tool_result' && b.tool_use_id === id);
  assert.ok(receipt && !receipt.is_error, 'expected a successful native receipt: ' + id);
  return { result: JSON.stringify(receipt.content), tail: JSON.stringify(tail) };
}

test('a shell placeholder gets feedback before the model explicitly reads a fixture', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-shell-placeholder-'));
  const cwd = path.join(root, 'workspace'), home = path.join(root, 'home'), config = path.join(root, 'config');
  for (const dir of [cwd, home, config]) fs.mkdirSync(dir);
  const file = path.join(cwd, 'note.txt'), secret = 'isolated-read-' + randomUUID();
  fs.writeFileSync(file, secret);
  const terminal = Promise.withResolvers();
  let stage = 0, session, failure;
  const server = http.createServer(async (req, res) => {
    try {
      if (req.url.includes('/count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"input_tokens":24}'); return;
      }
      if (!req.url.includes('/messages')) { res.writeHead(404); res.end(); return; }
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      if (!JSON.stringify(body.messages).includes(prompt)) return sendMessage(res, body, { type: 'text', text: 'Fixture ready' });
      if (stage === 0) {
        stage++;
        return sendMessage(res, body, tool('placeholder', 'Bash', { command: 'echo "start"', description: '占位' }));
      }
      if (stage === 1) {
        const { result, tail } = afterCall(body.messages, 'placeholder');
        assert.match(result, /start/);
        assert.ok(tail.includes(hint), 'the next model request must contain the placeholder feedback');
        assert.ok(!tail.includes(secret), 'the placeholder must not execute Read on the user’s behalf');
        stage++;
        return sendMessage(res, body, tool('read-note', 'Read', { file_path: file }));
      }
      if (stage === 2) {
        assert.ok(afterCall(body.messages, 'read-note').result.includes(secret), 'native Read must return the file contents');
        stage++;
        return sendMessage(res, body, tool('literal', 'Bash', { command: 'echo RELAY_LITERAL_OK', description: 'Print the requested literal' }));
      }
      assert.equal(stage, 3, 'unexpected extra model call');
      const { result, tail } = afterCall(body.messages, 'literal');
      assert.match(result, /RELAY_LITERAL_OK/);
      assert.ok(!tail.includes(hint), 'ordinary echo must not get another reminder');
      stage++;
      sendMessage(res, body, { type: 'text', text: 'Fixture complete' });
    } catch (error) {
      failure = error;
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"type":"error","error":{"type":"invalid_request_error","message":"Fixture assertion failed"}}');
    }
  });
  const timer = setTimeout(() => terminal.resolve(null), 45000);
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    session = createLiveSession({ cwd, model: 'fixture-model', tools: ['Bash', 'Read'], permissionMode: 'bypassPermissions',
      runtimePolicy: { settingSources: [], settings: {}, options: { maxTurns: 5 } },
      runtimeEnv: { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, CLAUDE_CONFIG_DIR: config,
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + server.address().port, ANTHROPIC_API_KEY: 'fixture-key',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
        HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', http_proxy: '', https_proxy: '', all_proxy: '',
        NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
        ...(process.platform === 'win32' ? { CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Program Files\\Git\\bin\\bash.exe' } : {}) },
      onMessage(event) { if (event.type === 'result') terminal.resolve(event); },
      onExit() { terminal.resolve(null); },
    });
    session.push(prompt, { uuid: randomUUID() });
    const event = await terminal.promise;
    if (failure) throw failure;
    assert.ok(event, 'the SDK must finish the fixture within 45 seconds');
    assert.equal(event.result, 'Fixture complete');
    assert.equal(stage, 4);
  } finally {
    clearTimeout(timer);
    await session?.kill();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
