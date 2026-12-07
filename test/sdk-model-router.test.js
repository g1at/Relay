'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { gzipSync } = require('node:zlib');
const { createSdkModelRouter } = require('../src/main/sdk/sdk-model-router');

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const json = (response, status, value) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
const noProxy = { HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', http_proxy: '', https_proxy: '', all_proxy: '', NO_PROXY: '*', no_proxy: '*' };

async function upstream(t, handler = (_record, response) => json(response, 200, { ok: true })) {
  const records = [];
  const server = http.createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const record = { method: request.method, path: request.url, headers: request.headers, bytes,
        body: bytes.length ? JSON.parse(bytes.toString('utf8')) : null };
      records.push(record);
      await handler(record, response, request);
    } catch (error) { if (!response.destroyed) response.destroy(error); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { url: `http://127.0.0.1:${server.address().port}`, records };
}

async function fixture(t, options = {}) {
  const primary = await upstream(t, options.primary), auxiliary = await upstream(t, options.auxiliary);
  const model = options.model || 'primary-model', auxiliaryModel = options.auxiliaryModel || 'fast-model';
  const env = { ...noProxy, ANTHROPIC_BASE_URL: primary.url + (options.primarySuffix ?? '/anthropic'),
    ANTHROPIC_API_KEY: 'synthetic-primary-key', ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model, ANTHROPIC_DEFAULT_HAIKU_MODEL: model };
  const logs = [];
  const router = await createSdkModelRouter({ model, env, signal: options.signal, timeoutMs: options.timeoutMs,
    auxiliaryRuntime: { id: 'synthetic-fast-provider', revision: 1, modelId: auxiliaryModel,
      env: { ANTHROPIC_BASE_URL: (options.sharedEndpoint ? primary.url : auxiliary.url) + (options.auxiliarySuffix ?? '/v1'),
        ANTHROPIC_AUTH_TOKEN: 'synthetic-fast-token' } },
    logger: { info: (...values) => logs.push(values.join(' ')) } });
  t.after(() => router.close());
  return { primary, auxiliary, router, env, logs };
}

function request(router, options = {}) {
  const body = options.rawBody !== undefined ? options.rawBody
    : options.method === 'GET' ? undefined : JSON.stringify(options.body || { model: router.auxiliaryModel, messages: [{ role: 'user', content: 'fixture' }] });
  return new Promise((resolve, reject) => {
    const outgoing = http.request(router.url, { method: options.method || 'POST', path: options.path || '/v1/messages',
      agent: false, signal: options.signal,
      headers: { 'content-type': 'application/json', 'x-api-key': router.environment().ANTHROPIC_API_KEY, ...options.headers } }, response => {
      const chunks = [];
      response.on('data', chunk => { chunks.push(chunk); options.onChunk?.(chunk); });
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, bytes: Buffer.concat(chunks) }));
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

test('same-named primary and auxiliary models route through independent upstreams and credentials', async t => {
  const f = await fixture(t, { model: 'shared-model', auxiliaryModel: 'shared-model' });
  const headers = { authorization: 'Bearer caller-must-not-leak', cookie: 'private-cookie', 'x-auth-token': 'private-token',
    'anthropic-version': '2023-06-01', 'anthropic-beta': 'fixture-beta', connection: 'close, x-fixture-hop', 'x-fixture-hop': 'drop-me' };
  assert.equal((await request(f.router, { headers, body: { model: 'shared-model', max_tokens: 3, messages: [] } })).status, 200);
  assert.equal((await request(f.router, { headers })).status, 200);
  assert.equal(f.primary.records.length, 1); assert.equal(f.auxiliary.records.length, 1);
  const main = f.primary.records[0], aux = f.auxiliary.records[0];
  assert.equal(main.body.model, 'shared-model'); assert.equal(aux.body.model, 'shared-model');
  assert.equal(main.headers['x-api-key'], 'synthetic-primary-key'); assert.equal(main.headers.authorization, undefined);
  assert.equal(aux.headers.authorization, 'Bearer synthetic-fast-token'); assert.equal(aux.headers['x-api-key'], undefined);
  for (const record of [main, aux]) {
    assert.equal(record.headers.cookie, undefined); assert.equal(record.headers['x-auth-token'], undefined);
    assert.equal(record.headers['x-fixture-hop'], undefined);
    assert.equal(record.headers['anthropic-version'], '2023-06-01'); assert.equal(record.headers['anthropic-beta'], 'fixture-beta');
  }
  const local = f.router.environment();
  assert.equal(local.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.notEqual(local.ANTHROPIC_API_KEY, f.env.ANTHROPIC_API_KEY);
  assert.equal(local.ANTHROPIC_SMALL_FAST_MODEL, f.router.auxiliaryModel);
  assert.equal(local.ANTHROPIC_DEFAULT_HAIKU_MODEL, f.router.auxiliaryModel);
  assert.equal(f.logs.join('\n').includes('synthetic-primary-key'), false);
  assert.equal(f.logs.join('\n').includes('synthetic-fast-token'), false);
});

test('same endpoint and same model still distinguish the global fast credential', async t => {
  const f = await fixture(t, { sharedEndpoint: true, model: 'shared-model', auxiliaryModel: 'shared-model', primarySuffix: '/v1' });
  await request(f.router, { body: { model: 'shared-model' } }); await request(f.router);
  assert.equal(f.primary.records.length, 2); assert.equal(f.auxiliary.records.length, 0);
  assert.equal(f.primary.records[0].headers['x-api-key'], 'synthetic-primary-key');
  assert.equal(f.primary.records[1].headers.authorization, 'Bearer synthetic-fast-token');
});

test('auxiliary context tags survive SDK model normalization and follow the selected fast model', async t => {
  const contextBeta = 'context-1m-2025-08-07';
  const tagged = await fixture(t, { model: 'primary-model', auxiliaryModel: 'fast-model[1m]' });
  const sentinel = tagged.router.environment().ANTHROPIC_SMALL_FAST_MODEL;
  assert.match(sentinel, /\[1m\]$/);
  for (const model of [sentinel.replace(/\[1m\]$/, ''), sentinel]) {
    assert.equal((await request(tagged.router, { body: { model }, headers: { 'anthropic-beta': 'fixture-beta' } })).status, 200);
  }
  assert.equal(tagged.primary.records.length, 0);
  for (const record of tagged.auxiliary.records) {
    assert.equal(record.body.model, 'fast-model');
    assert.equal(record.headers['anthropic-beta'], `fixture-beta,${contextBeta}`);
  }

  const ordinary = await fixture(t, { model: 'primary-model[1m]', auxiliaryModel: 'fast-model' });
  assert.doesNotMatch(ordinary.router.environment().ANTHROPIC_SMALL_FAST_MODEL, /\[1m\]$/);
  await request(ordinary.router, { headers: { 'anthropic-beta': `${contextBeta},fixture-beta` } });
  await request(ordinary.router, { headers: { 'anthropic-beta': contextBeta } });
  assert.equal(ordinary.primary.records.length, 0);
  assert.equal(ordinary.auxiliary.records[0].body.model, 'fast-model');
  assert.equal(ordinary.auxiliary.records[0].headers['anthropic-beta'], 'fixture-beta');
  assert.equal(ordinary.auxiliary.records[1].headers['anthropic-beta'], undefined);
});

test('auxiliary fallback uses the primary context tag and credential instead of the fast model context', async t => {
  const contextBeta = 'context-1m-2025-08-07';
  for (const primaryLongContext of [true, false]) {
    const f = await fixture(t, {
      model: 'primary-model' + (primaryLongContext ? '[1m]' : ''),
      auxiliaryModel: 'fast-model' + (primaryLongContext ? '' : '[1m]'),
      auxiliary: (_record, response) => json(response, 401, { error: 'model unavailable' }),
    });
    const sentinel = f.router.environment().ANTHROPIC_SMALL_FAST_MODEL.replace(/\[1m\]$/, '');
    assert.equal((await request(f.router, { body: { model: sentinel },
      headers: { 'anthropic-beta': primaryLongContext ? 'fixture-beta' : `fixture-beta,${contextBeta}` } })).status, 200);
    assert.equal(f.auxiliary.records.length, 1); assert.equal(f.primary.records.length, 1);
    assert.equal(f.auxiliary.records[0].body.model, 'fast-model');
    assert.equal(f.primary.records[0].body.model, 'primary-model');
    assert.equal(f.primary.records[0].headers['anthropic-beta'], primaryLongContext ? `fixture-beta,${contextBeta}` : 'fixture-beta');
    assert.equal(f.primary.records[0].headers['x-api-key'], 'synthetic-primary-key');
    assert.equal(f.primary.records[0].headers.authorization, undefined);
  }
});

test('primary requests retain their original wire model and beta header across context settings', async t => {
  const f = await fixture(t, { model: 'primary-model[1m]', auxiliaryModel: 'fast-model' });
  const beta = 'fixture-beta, context-1m-2025-08-07,fixture-beta';
  await request(f.router, { body: { model: 'primary-model' }, headers: { 'anthropic-beta': beta } });
  await request(f.router, { body: { model: 'primary-model' } });
  assert.equal(f.auxiliary.records.length, 0);
  assert.equal(f.primary.records[0].body.model, 'primary-model');
  assert.equal(f.primary.records[0].headers['anthropic-beta'], beta);
  assert.equal(f.primary.records[1].headers['anthropic-beta'], undefined);
});

test('count_tokens and models preserve endpoint prefixes, query strings and request fields', async t => {
  const f = await fixture(t);
  const body = { model: f.router.auxiliaryModel, messages: [{ role: 'user', content: '计数 🧪' }], tools: [{ name: 'fixture' }], thinking: { type: 'enabled', budget_tokens: 1024 } };
  await request(f.router, { path: '/v1/messages/count_tokens?beta=true', body });
  await request(f.router, { path: '/v1/messages/count_tokens', body: { ...body, model: 'primary-model' } });
  await request(f.router, { method: 'GET', path: '/v1/models?limit=10' });
  assert.equal(f.auxiliary.records[0].path, '/v1/messages/count_tokens?beta=true');
  assert.deepEqual(f.auxiliary.records[0].body, { ...body, model: 'fast-model' });
  assert.equal(f.primary.records[0].path, '/anthropic/v1/messages/count_tokens');
  assert.equal(f.primary.records[1].path, '/anthropic/v1/models?limit=10');
  assert.equal(f.primary.records[1].method, 'GET'); assert.equal(f.primary.records[1].body, null);
});

test('SSE reaches the client before upstream completion and retains exact response bytes', { timeout: 10000 }, async t => {
  const release = deferred(), firstChunk = deferred();
  const first = Buffer.from('event: content_block_delta\r\ndata: {"text":"你好 🧪"}\r\n\r\n');
  const second = Buffer.from('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  const f = await fixture(t, { auxiliary: async (_record, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'fixture-request',
      'set-cookie': 'never-forward', connection: 'keep-alive, x-private-hop', 'x-private-hop': 'never-forward' });
    response.write(first); await release.promise; response.end(second);
  } });
  t.after(() => release.resolve());
  let completed = false;
  const result = request(f.router, { onChunk: chunk => firstChunk.resolve(chunk) }).then(value => { completed = true; return value; });
  await firstChunk.promise;
  assert.equal(completed, false, 'The response must stream rather than buffer to completion');
  release.resolve();
  const response = await result;
  assert.deepEqual(response.bytes, Buffer.concat([first, second]));
  assert.equal(response.headers['content-type'], 'text/event-stream');
  assert.equal(response.headers['x-request-id'], 'fixture-request');
  assert.equal(response.headers['set-cookie'], undefined); assert.equal(response.headers['x-private-hop'], undefined);
});

test('compressed upstream responses retain encoded bytes and content encoding', async t => {
  const bytes = gzipSync(Buffer.from('{"result":"字节保持 🧪"}'));
  const f = await fixture(t, { auxiliary: (_record, response) => {
    response.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': bytes.length }); response.end(bytes);
  } });
  const response = await request(f.router);
  assert.equal(response.headers['content-encoding'], 'gzip'); assert.deepEqual(response.bytes, bytes);
});

test('retryable auxiliary HTTP failures fall back exactly once with the current primary model and key', async t => {
  for (const status of [401, 403, 404, 429, 500, 503]) await t.test(String(status), async t => {
    const f = await fixture(t, { auxiliary: (_record, response) => json(response, status, { error: 'synthetic-upstream-private-body' }),
      primary: (_record, response) => json(response, 401, { error: 'primary failure' }) });
    f.router.setPrimaryModel('primary-model-after-switch');
    const response = await request(f.router);
    assert.equal(response.status, 401);
    assert.equal(f.auxiliary.records.length, 1); assert.equal(f.primary.records.length, 1);
    assert.equal(f.primary.records[0].body.model, 'primary-model-after-switch');
    assert.equal(f.primary.records[0].headers['x-api-key'], 'synthetic-primary-key');
    assert.equal(f.primary.records[0].headers.authorization, undefined);
    assert.equal(f.logs.filter(line => line.includes('fallback')).length, 1);
    assert.equal(f.logs.join('\n').includes('synthetic-upstream-private-body'), false);
  });
});

test('a switchable session keeps its fast model and only falls back when the current primary differs', async t => {
  const fast = 'fixture/fast[1m]', other = 'fixture/other[1m]';
  const gateway = await upstream(t, (entry, res) => json(res, entry.body.model === 'fixture/fast' ? 503 : 200, {}));
  const env = { ...noProxy, ANTHROPIC_BASE_URL: gateway.url, ANTHROPIC_API_KEY: 'fixture-key' };
  const router = await createSdkModelRouter({ model: fast, env, canSwitchPrimaryModel: true,
    auxiliaryRuntime: { modelId: fast, env }, logger: {} });
  t.after(() => router.close());
  assert.equal((await request(router)).status, 503);
  router.setPrimaryModel(other);
  assert.equal((await request(router)).status, 200);
  router.setPrimaryModel(fast);
  assert.equal((await request(router)).status, 503);
  assert.deepEqual(gateway.records.map(entry => entry.body.model), ['fixture/fast', 'fixture/fast', 'fixture/other', 'fixture/fast']);
  for (const entry of gateway.records) assert.match(entry.headers['anthropic-beta'], /context-1m-2025-08-07/);
});

test('without an assigned fast route auxiliary requests follow the current primary and its 1m header', async t => {
  const initial = 'fixture/standard', other = 'fixture/long[1m]';
  const gateway = await upstream(t);
  const env = { ...noProxy, ANTHROPIC_BASE_URL: gateway.url, ANTHROPIC_API_KEY: 'fixture-key' };
  const router = await createSdkModelRouter({ model: initial, env, canSwitchPrimaryModel: true,
    auxiliaryRuntime: { modelId: initial, env }, auxiliaryFollowsPrimary: true, logger: {} });
  t.after(() => router.close());
  for (const primary of [initial, other, initial]) {
    router.setPrimaryModel(primary);
    assert.equal((await request(router, { headers: { 'anthropic-beta': 'other-beta' } })).status, 200);
  }
  assert.deepEqual(gateway.records.map(entry => [entry.body.model, entry.headers['anthropic-beta']]), [
    ['fixture/standard', 'other-beta'], ['fixture/long', 'other-beta,context-1m-2025-08-07'], ['fixture/standard', 'other-beta'],
  ]);
});

test('an auxiliary connection failure falls back once even when the fallback also fails', async t => {
  const f = await fixture(t, { auxiliary: (_record, _response, request) => request.socket.destroy(),
    primary: (_record, response) => json(response, 503, { error: 'still unavailable' }) });
  assert.equal((await request(f.router)).status, 503);
  assert.equal(f.auxiliary.records.length, 1); assert.equal(f.primary.records.length, 1);
  assert.equal(f.logs.filter(line => line.includes('fallback')).length, 1);
});

test('primary failures and non-retryable auxiliary errors are returned without fallback', async t => {
  const f = await fixture(t, { primary: (_record, response) => json(response, 503, { source: 'primary' }),
    auxiliary: (_record, response) => json(response, 400, { source: 'auxiliary' }) });
  assert.equal((await request(f.router, { body: { model: 'primary-model' } })).status, 503);
  assert.equal(f.auxiliary.records.length, 0);
  assert.equal((await request(f.router)).status, 400);
  assert.equal(f.primary.records.length, 1); assert.equal(f.auxiliary.records.length, 1);
  assert.equal(f.logs.some(line => line.includes('fallback')), false);
});

test('absent or identical auxiliary routes keep the direct connection and close unused transport', async () => {
  const env = { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/v1', ANTHROPIC_API_KEY: 'synthetic-direct-key' };
  for (const auxiliaryRuntime of [undefined, { modelId: '' }, { modelId: 'primary', env: { ...env } }]) {
    let closes = 0;
    const router = await createSdkModelRouter({ model: 'primary', env, auxiliaryRuntime,
      transport: { close() { closes++; }, request() { assert.fail('Direct mode must not issue requests'); } } });
    assert.equal(router, null); assert.equal(closes, 1);
  }
});

test('redirects are rejected without visiting another endpoint or switching credentials', async t => {
  const destination = await upstream(t);
  const redirect = (_record, response) => { response.writeHead(302, { location: destination.url + '/stolen' }); response.end(); };
  const f = await fixture(t, { primary: redirect, auxiliary: redirect });
  assert.equal((await request(f.router)).status, 502);
  assert.equal((await request(f.router, { body: { model: 'primary-model' } })).status, 502);
  assert.equal(destination.records.length, 0); assert.equal(f.primary.records.length, 1); assert.equal(f.auxiliary.records.length, 1);
});

test('invalid local credentials, origins, hosts, endpoints and JSON bodies never reach either upstream', async t => {
  const f = await fixture(t);
  for (const headers of [{ 'x-api-key': '' }, { 'x-api-key': '0'.repeat(64) }, { 'x-api-key': '', authorization: 'Bearer wrong' }]) {
    assert.equal((await request(f.router, { headers })).status, 401);
  }
  for (const headers of [{ origin: 'https://foreign.invalid' }, { origin: 'null' }, { host: 'foreign.invalid' }]) {
    assert.equal((await request(f.router, { headers })).status, 403);
  }
  for (const rawBody of ['{broken', '{}', 'null', '[]', '{"model":42}']) {
    assert.equal((await request(f.router, { rawBody })).status, 400);
  }
  for (const options of [{ method: 'DELETE' }, { path: '/unsupported' }, { path: 'http://foreign.invalid/v1/messages' }]) {
    assert.equal((await request(f.router, options)).status, 404);
  }
  const probe = await request(f.router, { method: 'GET', path: f.router.probePath, headers: { 'x-api-key': '' } });
  assert.equal(probe.status, 200); assert.equal(probe.bytes.toString(), f.router.probeResponse);
  assert.equal(f.primary.records.length, 0); assert.equal(f.auxiliary.records.length, 0);
});

test('a partially delivered SSE failure never retries the auxiliary operation', { timeout: 10000 }, async t => {
  const firstChunk = deferred(); let upstreamResponse;
  const f = await fixture(t, { auxiliary: (_record, response) => {
    upstreamResponse = response; response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write('data: started\n\n');
  } });
  const pending = request(f.router, { onChunk: () => firstChunk.resolve() });
  const rejected = assert.rejects(pending);
  await firstChunk.promise; upstreamResponse.destroy(); await rejected;
  assert.equal(f.auxiliary.records.length, 1); assert.equal(f.primary.records.length, 0);
  assert.equal(f.logs.some(line => line.includes('fallback')), false);
});

test('client cancellation aborts the upstream without fallback and leaves the router available', { timeout: 10000 }, async t => {
  const entered = deferred(), upstreamClosed = deferred(), abort = new AbortController();
  const f = await fixture(t, { auxiliary: (_record, response) => { response.once('close', () => upstreamClosed.resolve()); entered.resolve(); } });
  const pending = request(f.router, { signal: abort.signal }); const rejected = assert.rejects(pending);
  await entered.promise; abort.abort(); await rejected; await upstreamClosed.promise;
  assert.equal(f.primary.records.length, 0); assert.equal(f.auxiliary.records.length, 1);
  assert.equal((await request(f.router, { method: 'GET', path: f.router.probePath })).status, 200);
});

test('close and query cancellation retire pending upstreams and the owned listener', { timeout: 15000 }, async t => {
  for (const kind of ['close', 'signal']) await t.test(kind, async t => {
    const entered = deferred(), upstreamClosed = deferred(), abort = new AbortController();
    const f = await fixture(t, { signal: abort.signal,
      auxiliary: (_record, response) => { response.once('close', () => upstreamClosed.resolve()); entered.resolve(); } });
    const pending = request(f.router); const rejected = assert.rejects(pending);
    await entered.promise;
    if (kind === 'signal') abort.abort();
    const closing = f.router.close(); assert.equal(f.router.close(), closing);
    await closing; await rejected; await upstreamClosed.promise;
    await assert.rejects(request(f.router, { method: 'GET', path: f.router.probePath }));
    assert.equal(f.primary.records.length, 0); assert.equal(f.auxiliary.records.length, 1);
  });
});

test('a canceled router launch closes transport without making a model request', async () => {
  const abort = new AbortController(); abort.abort(); let closes = 0;
  await assert.rejects(createSdkModelRouter({ model: 'main', env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', ANTHROPIC_API_KEY: 'fake-main' },
    auxiliaryRuntime: { modelId: 'fast', env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:2', ANTHROPIC_API_KEY: 'fake-fast' } }, signal: abort.signal,
    transport: { close() { closes++; }, request() { assert.fail('Canceled launch must not issue requests'); } } }), /cancel/i);
  assert.equal(closes, 1);
});
