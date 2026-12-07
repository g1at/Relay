'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const sdkPath = path.join(__dirname, '../src/main/sdk/claude-sdk.js');

async function fixture(t, { prepareOptions, prepareModelRouter } = {}) {
  const received = [], queries = [];
  const upstream = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    received.push({ path: req.url, key: req.headers['x-api-key'], body: JSON.parse(body) });
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => { upstream.closeAllConnections(); return new Promise(resolve => upstream.close(resolve)); });
  const base = `http://127.0.0.1:${upstream.address().port}`;
  const runtimeEnv = { ANTHROPIC_BASE_URL: `${base}/main`, ANTHROPIC_API_KEY: 'fixture-main',
    ANTHROPIC_MODEL: 'fixture-model', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'fixture-model',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'fixture-model', ANTHROPIC_DEFAULT_OPUS_MODEL: 'fixture-model', NO_PROXY: '*' };
  const inputs = { model: 'fixture-model', cwd: os.tmpdir(), runtimeEnv, tools: [],
    auxiliaryRuntime: { id: 'fixture-fast', revision: 1, modelId: 'fixture-model',
      env: { ANTHROPIC_BASE_URL: `${base}/fast`, ANTHROPIC_API_KEY: 'fixture-fast' } } };
  const fixtureSdk = { query({ options }) {
    queries.push(options);
    return { close() {}, async initializationResult() { return {}; }, async *[Symbol.asyncIterator]() {
      for (const model of [options.model, options.env.ANTHROPIC_DEFAULT_HAIKU_MODEL]) {
        const response = await fetch(`${options.env.ANTHROPIC_BASE_URL}/v1/messages`, { method: 'POST',
          headers: { 'x-api-key': options.env.ANTHROPIC_API_KEY, 'content-type': 'application/json' }, body: JSON.stringify({ model, messages: [] }) });
        assert.equal(response.status, 200); await response.text();
      }
      yield { type: 'result', subtype: 'success', is_error: false, result: 'fixture text', structured_output: { label: 'fixture' } };
    } };
  } };
  const source = fs.readFileSync(sdkPath, 'utf8').replace('let sdkPromise = null;', 'let sdkPromise = Promise.resolve(globalThis.fixtureSdk);');
  const context = vm.createContext({ fixtureSdk, process, AbortController, setTimeout, clearTimeout, console: { warn() {}, error() {} } });
  const loaded = { exports: {} };
  new vm.Script(`(function(require,module,exports,__dirname){\n${source}\n})`, { filename: sdkPath }).runInContext(context)(createRequire(sdkPath), loaded, loaded.exports, path.dirname(sdkPath));
  if (prepareOptions) loaded.exports.configureRuntimeEnvironment({ prepareOptions, prepareModelRouter });
  return { sdk: loaded.exports, inputs, received, queries };
}

for (const kind of ['oneShot', 'live', 'text', 'structured']) {
  test(`${kind} dispatches internal model to global fast credentials and closes its endpoint`, async t => {
    const f = await fixture(t, { prepareOptions: async options => ({ ...options, env: { ...options.env } }) });
    if (kind === 'live') {
      f.inputs.selectableModelIds = ['fixture-model', 'other-chat-model[1m]'];
      f.inputs.runtimeEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL = 'superseded-fast-alias';
    }
    const before = JSON.stringify(f.inputs);
    if (kind === 'oneShot') {
      const run = f.sdk.runOneShot({ ...f.inputs, prompt: 'fixture', onEvent() {} });
      assert.equal((await run.handle.whenClosed()).exitCode, 0);
    } else if (kind === 'live') {
      const run = f.sdk.createLiveSession({ ...f.inputs, onMessage() {}, onExit() {} });
      assert.equal((await run.whenClosed()).exitCode, 0);
    } else if (kind === 'text') {
      assert.equal(await f.sdk.runText({ ...f.inputs, prompt: 'fixture' }), 'fixture text');
    } else {
      const result = await f.sdk.runStructured({ ...f.inputs, prompt: 'fixture', schema: { type: 'object' },
        validate: value => ({ success: true, data: value }) });
      assert.equal(result.label, 'fixture');
    }
    assert.deepEqual(f.received.map(item => [item.path, item.key, item.body.model]), [
      ['/main/v1/messages', 'fixture-main', 'fixture-model'], ['/fast/v1/messages', 'fixture-fast', 'fixture-model'],
    ]);
    const options = f.queries[0];
    if (kind === 'live') {
      assert.deepEqual(new Set(options.settings.availableModels), new Set(['fixture-model', 'other-chat-model[1m]', options.env.ANTHROPIC_DEFAULT_HAIKU_MODEL]));
      assert.equal(options.settings.modelOverrides['other-chat-model'], 'other-chat-model');
      assert.equal(options.selectableModelIds, undefined);
    }
    assert.equal(options.auxiliaryRuntime, undefined, 'credentials must not be serialized into SDK options');
    assert.doesNotMatch(JSON.stringify(options.settings), /fixture-main|fixture-fast/);
    assert.equal(JSON.stringify(f.inputs), before, 'caller route snapshot stays immutable');
    await assert.rejects(fetch(options.env.ANTHROPIC_BASE_URL));
  });
}

test('cancel during environment preparation closes routing endpoint before late preparation returns', async t => {
  let release, started, localUrl;
  const gate = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  const f = await fixture(t, { prepareOptions: async options => {
    localUrl = options.env.ANTHROPIC_BASE_URL; started(); await gate; return options;
  } });
  const run = f.sdk.createLiveSession({ ...f.inputs, onMessage() {}, onExit() {} });
  await entered;
  const stopped = run.kill();
  await assert.rejects(fetch(localUrl));
  release(); await stopped; await run.whenClosed();
  assert.equal(f.queries.length, 0);
});

test('environment preparation failure releases routing endpoint without launching a query', async t => {
  let localUrl;
  const f = await fixture(t, { prepareOptions: async options => {
    localUrl = options.env.ANTHROPIC_BASE_URL; throw new Error('fixture preparation failure');
  } });
  const result = await f.sdk.runText({ ...f.inputs, prompt: 'fixture' });
  assert.equal(result, ''); assert.equal(f.queries.length, 0);
  await assert.rejects(fetch(localUrl));
});

test('unreachable WSL model bridge falls back to the unchanged main connection and closes its unused listener', async t => {
  let localUrl;
  const f = await fixture(t, {
    prepareModelRouter: async owner => {
      localUrl = owner.url;
      throw Object.assign(new Error('fixture unreachable'), { code: 'WSL_MODEL_ROUTER_UNREACHABLE' });
    },
    prepareOptions: async options => options,
  });
  assert.equal(await f.sdk.runText({ ...f.inputs, prompt: 'fixture' }), 'fixture text');
  assert.deepEqual(f.received.map(item => [item.path, item.key, item.body.model]), [
    ['/main/v1/messages', 'fixture-main', 'fixture-model'], ['/main/v1/messages', 'fixture-main', 'fixture-model'],
  ]);
  assert.equal(f.queries[0].env.ANTHROPIC_BASE_URL, f.inputs.runtimeEnv.ANTHROPIC_BASE_URL);
  assert.equal(f.queries[0].env.ANTHROPIC_API_KEY, 'fixture-main');
  await assert.rejects(fetch(localUrl));
});
