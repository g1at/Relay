'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { once } = require('node:events');
const { createModelHttpTransport } = require('../src/main/sdk/sdk-model-http');
const tlsDirectory = path.join(__dirname, 'fixtures/browser-tls');
const certificate = path.join(tlsDirectory, 'localhost.pem');
const tlsOptions = { key: fs.readFileSync(path.join(tlsDirectory, 'localhost.key')), cert: fs.readFileSync(certificate) };

async function listen(t, server) {
  const sockets = new Set();
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return server;
}
const url = (server, secure = false) => `${secure ? 'https' : 'http'}://127.0.0.1:${server.address().port}`;
async function body(response) { const chunks = []; for await (const chunk of response) chunks.push(chunk); return Buffer.concat(chunks).toString(); }
function transport(t, env) { const instance = createModelHttpTransport(env); t.after(() => instance.close()); return instance; }
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) { if (predicate()) return; await delay(10); }
  assert.fail('Expected socket lifecycle event was not observed');
}

test('HTTP proxy selection snapshots env and keeps provider and proxy credentials separate', async t => {
  const requests = [];
  const proxy = await listen(t, http.createServer((req, res) => {
    let input = ''; req.on('data', chunk => { input += chunk; });
    req.on('end', () => { requests.push({ url: req.url, headers: req.headers, input }); res.end('proxied'); });
  }));
  const env = { http_proxy: url(proxy).replace('://', '://proxy-user:proxy-password@') };
  const client = transport(t, env);
  env.http_proxy = 'http://127.0.0.1:1';
  const response = await client.request('http://synthetic.invalid/v1/messages?beta=true', {
    headers: { Authorization: 'Bearer provider-token', 'Content-Type': 'application/json' }, body: Buffer.from('{"model":"fixture"}'),
  });
  assert.equal(await body(response), 'proxied');
  assert.equal(requests[0].url, 'http://synthetic.invalid/v1/messages?beta=true');
  assert.equal(requests[0].headers.authorization, 'Bearer provider-token');
  assert.equal(requests[0].headers['proxy-authorization'], 'Basic ' + Buffer.from('proxy-user:proxy-password').toString('base64'));
  assert.equal(requests[0].input, '{"model":"fixture"}');
});

test('NO_PROXY matches hosts and ports and ALL_PROXY remains the fallback', async t => {
  let direct = 0, proxied = 0;
  const upstream = await listen(t, http.createServer((req, res) => { direct++; res.end('direct'); }));
  const proxy = await listen(t, http.createServer((req, res) => { proxied++; res.end('proxy'); }));
  for (const noProxy of ['127.0.0.1', 'example.invalid, 127.0.0.1:' + upstream.address().port, '*0.0.1', '*']) {
    const client = transport(t, { ALL_PROXY: url(proxy), no_proxy: noProxy });
    assert.equal(await body(await client.request(url(upstream))), 'direct');
  }
  const mismatchedPort = transport(t, { ALL_PROXY: url(proxy), NO_PROXY: '127.0.0.1:1' });
  assert.equal(await body(await mismatchedPort.request(url(upstream))), 'proxy');
  const noProxy = transport(t, { HTTPS_PROXY: url(proxy) });
  assert.equal(await body(await noProxy.request(url(upstream))), 'direct', 'HTTPS_PROXY does not alter HTTP requests');
  assert.equal(direct, 5); assert.equal(proxied, 1);
  await assert.rejects(transport(t, { ALL_PROXY: 'socks5://127.0.0.1:1080' }).request(url(upstream)), { code: 'MODEL_PROXY_PROTOCOL' });
});

test('explicit CA sources supplement trust and TLS verification stays enabled', async t => {
  const upstream = await listen(t, https.createServer(tlsOptions, (req, res) => res.end('trusted')));
  await assert.rejects(transport(t, {}).request(url(upstream, true)), /self-signed|certificate/i);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-model-ca-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.copyFileSync(certificate, path.join(directory, 'fixture.crt'));
  for (const env of [{ NODE_EXTRA_CA_CERTS: certificate }, { SSL_CERT_FILE: certificate }, { SSL_CERT_DIR: directory }]) {
    assert.equal(await body(await transport(t, env).request(url(upstream, true))), 'trusted');
  }
  assert.throws(() => createModelHttpTransport({ NODE_EXTRA_CA_CERTS: path.join(directory, 'absent.pem') }), { code: 'MODEL_CA_CONFIG' });
});

test('HTTPS requests use CONNECT and explicit CA trust through HTTP and HTTPS proxies', async t => {
  const upstream = await listen(t, https.createServer(tlsOptions, (req, res) => res.end('tunneled')));
  for (const secureProxy of [false, true]) {
    const proxy = await listen(t, secureProxy ? https.createServer(tlsOptions) : http.createServer());
    let connectCount = 0;
    proxy.on('connect', (req, socket, head) => {
      connectCount++;
      assert.equal(req.url, '127.0.0.1:' + upstream.address().port);
      assert.equal(req.headers['proxy-authorization'], 'Basic ' + Buffer.from('proxy:secret').toString('base64'));
      assert.equal(req.headers.authorization, undefined);
      const target = net.connect(upstream.address().port, '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) target.write(head);
        target.pipe(socket); socket.pipe(target);
      });
      target.on('error', () => socket.destroy()); socket.on('error', () => target.destroy());
      socket.once('close', () => target.destroy());
    });
    const client = transport(t, { HTTPS_PROXY: url(proxy, secureProxy).replace('://', '://proxy:secret@'), NODE_EXTRA_CA_CERTS: certificate });
    assert.equal(await body(await client.request(url(upstream, true), { headers: { Authorization: 'Bearer upstream' } })), 'tunneled');
    assert.equal(connectCount, 1);
  }
});

test('HTTP targets can use an HTTPS proxy with the configured custom CA', async t => {
  const proxy = await listen(t, https.createServer(tlsOptions, (req, res) => {
    assert.equal(req.url, 'http://synthetic.invalid/v1/messages'); res.end('secure-proxy');
  }));
  const client = transport(t, { HTTP_PROXY: url(proxy, true), SSL_CERT_FILE: certificate });
  assert.equal(await body(await client.request('http://synthetic.invalid/v1/messages')), 'secure-proxy');
});

test('aborting a stalled CONNECT releases its raw proxy socket before transport close', async t => {
  const proxy = await listen(t, http.createServer());
  let connected = false, disconnected = false;
  proxy.on('connect', (req, socket) => {
    connected = true; socket.resume(); socket.once('end', () => { disconnected = true; socket.end(); });
  });
  const client = transport(t, { HTTPS_PROXY: url(proxy) });
  const controller = new AbortController();
  const pending = client.request('https://synthetic.invalid/v1/messages', { signal: controller.signal });
  const rejected = assert.rejects(pending, { code: 'ABORT_ERR' });
  await until(() => connected);
  controller.abort(); await rejected;
  await until(() => disconnected);
});

test('completed requests release old cancellation signals and close tears down active streams', async t => {
  let requests = 0, streamingResponse;
  const proxy = await listen(t, http.createServer((req, res) => {
    requests++;
    if (requests === 1) res.end('complete');
    else { streamingResponse = res; res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write('data: first\n\n'); }
  }));
  const client = transport(t, { HTTP_PROXY: url(proxy) });
  const firstController = new AbortController();
  assert.equal(await body(await client.request('http://synthetic.invalid/first', { signal: firstController.signal })), 'complete');
  const second = await client.request('http://synthetic.invalid/second');
  firstController.abort();
  await delay(20);
  assert.equal(second.destroyed, false, 'a completed request cannot abort a reused connection');
  const stopped = once(streamingResponse, 'close');
  client.close(); await stopped;
  assert.equal(second.destroyed, true);
  await assert.rejects(client.request('http://synthetic.invalid/after-close'), { code: 'MODEL_TRANSPORT_CLOSED' });
  client.close();
});
