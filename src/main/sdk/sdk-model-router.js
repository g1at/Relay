'use strict';

const http = require('node:http');
const os = require('node:os');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { providerApiUrl } = require('../providers/provider-connectivity');
const { createModelHttpTransport } = require('./sdk-model-http');

const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length']);
const PRIVATE_HEADERS = new Set(['authorization', 'x-api-key', 'cookie', 'x-auth-token']);
function copyHeaders(headers, request = false) {
  const blocked = new Set([...HOP_HEADERS, ...(request ? PRIVATE_HEADERS : ['set-cookie'])]);
  for (const key of String(headers.connection || '').split(',')) blocked.add(key.trim().toLowerCase());
  return Object.fromEntries(Object.entries(headers).filter(([key, value]) => value !== undefined && !blocked.has(key.toLowerCase())));
}
function connection(env) {
  return { baseUrl: env.ANTHROPIC_BASE_URL,
    headers: env.ANTHROPIC_AUTH_TOKEN ? { authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}` } : { 'x-api-key': env.ANTHROPIC_API_KEY } };
}
function sameConnection(a, b) {
  return a.baseUrl === b.baseUrl && JSON.stringify(a.headers) === JSON.stringify(b.headers);
}
const retryable = status => [401, 403, 404, 429].includes(status) || status >= 500;
const modelIdOnWire = value => value.replace(/(?:\[1m\])+$/i, '');
const hasLongContext = value => /\[1m\]$/i.test(value);
function auxiliaryHeaders(headers, model) {
  const result = copyHeaders(headers, true);
  const betas = String(result['anthropic-beta'] || '').split(',').map(value => value.trim())
    .filter(value => value && value !== 'context-1m-2025-08-07');
  if (hasLongContext(model)) betas.push('context-1m-2025-08-07');
  if (betas.length) result['anthropic-beta'] = [...new Set(betas)].join(',');
  else delete result['anthropic-beta'];
  return result;
}

// One CLI has one endpoint/auth pair. A query-owned endpoint dispatches its
// small-model sentinel to the global fast route, including that route's key.
// Real credentials remain in this process; the CLI receives only a local token.
async function createSdkModelRouter({ model, env, auxiliaryRuntime, auxiliaryFollowsPrimary = false, canSwitchPrimaryModel = false, signal, logger = console,
  transport = createModelHttpTransport(env), timeoutMs = 600000 } = {}) {
  const primary = { modelId: model, ...connection(env) };
  const auxiliary = auxiliaryRuntime && (auxiliaryFollowsPrimary ? primary
    : { modelId: auxiliaryRuntime.modelId, ...connection(auxiliaryRuntime.env || {}) });
  const sharedConnection = auxiliary && sameConnection(primary, auxiliary);
  const routesCoincide = () => sharedConnection && primary.modelId === auxiliary.modelId;
  if (!auxiliary?.modelId || !auxiliary.baseUrl || (!canSwitchPrimaryModel && routesCoincide())) {
    transport.close();
    return null;
  }
  const token = randomBytes(32).toString('hex');
  const expectedToken = Buffer.from(token);
  const auxiliaryWireModel = `relay-auxiliary-${randomBytes(16).toString('hex')}`;
  // Keep CLI context-window semantics on the sentinel too. The native SDK
  // strips [1m] on the wire and expresses it through an Anthropic beta header.
  const auxiliaryModel = auxiliaryWireModel + (hasLongContext(auxiliary.modelId) ? '[1m]' : '');
  const probePath = `/health/${randomBytes(24).toString('hex')}`;
  const probeResponse = randomBytes(24).toString('hex');
  const servers = new Map(), pending = new Set();
  let closed = false, closing;
  function diagnostic(event, detail = {}) {
    try { logger.info?.('[sdk:model-route] %s %s', event, JSON.stringify({
      auxiliaryProviderId: auxiliaryRuntime.id, auxiliaryModel: auxiliary.modelId, ...detail,
    })); } catch (_) {}
  }
  function respond(response, status, message) {
    if (response.destroyed || response.headersSent) return;
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message } }));
  }
  const handler = async (request, response) => {
    const controller = new AbortController();
    pending.add(controller);
    const abort = () => { if (!response.writableFinished) controller.abort(); };
    request.once('aborted', abort); response.once('close', abort);
    const timer = setTimeout(() => controller.abort(), timeoutMs); timer.unref?.();
    try {
      if (closed) return respond(response, 503, 'Relay model router is closed');
      const local = request.socket.localAddress?.replace(/^::ffff:/, '');
      if (request.headers.origin || request.headers.host !== `${local}:${request.socket.localPort}`) return respond(response, 403, 'Invalid local request');
      if (request.method === 'GET' && request.url === probePath) {
        response.writeHead(200, { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(probeResponse) });
        return response.end(probeResponse);
      }
      const supplied = Buffer.from(typeof request.headers['x-api-key'] === 'string' ? request.headers['x-api-key'] : '');
      if (supplied.length !== expectedToken.length || !timingSafeEqual(supplied, expectedToken)) return respond(response, 401, 'Invalid local credential');
      const target = new URL(request.url, 'http://localhost');
      if (target.origin !== 'http://localhost' || !((request.method === 'POST' && ['/v1/messages', '/v1/messages/count_tokens'].includes(target.pathname))
        || (request.method === 'GET' && target.pathname === '/v1/models'))) return respond(response, 404, 'Unsupported model endpoint');
      let body;
      if (request.method === 'POST') {
        const chunks = []; let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 64 * 1024 * 1024) return respond(response, 413, 'Model request is too large');
          chunks.push(chunk);
        }
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) { return respond(response, 400, 'Invalid model request'); }
        if (!body || typeof body.model !== 'string') return respond(response, 400, 'Missing model');
      }
      const isAuxiliary = body?.model === auxiliaryWireModel || body?.model === auxiliaryModel;
      const send = async route => {
        const outgoing = body ? Buffer.from(JSON.stringify({ ...body, model: isAuxiliary ? modelIdOnWire(route.modelId) : body.model })) : undefined;
        const headers = { ...(isAuxiliary ? auxiliaryHeaders(request.headers, route.modelId) : copyHeaders(request.headers, true)), ...route.headers,
          ...(outgoing ? { 'content-length': outgoing.length, 'content-type': 'application/json' } : {}) };
        return transport.request(providerApiUrl(route.baseUrl, target.pathname + target.search), {
          method: request.method, headers, body: outgoing, signal: controller.signal,
        });
      };
      let upstream, fellBack = false;
      try { upstream = await send(isAuxiliary ? auxiliary : primary); }
      catch (error) {
        if (!isAuxiliary || routesCoincide() || controller.signal.aborted) throw error;
        diagnostic('fallback', { reason: 'connection', fallbackModel: primary.modelId });
        fellBack = true;
        upstream = await send(primary);
      }
      // Retry only before exposing any response bytes. Never restart a partial
      // stream or replay a tool operation after it has been delivered.
      if (isAuxiliary && !fellBack && !routesCoincide() && retryable(upstream.statusCode)) {
        diagnostic('fallback', { reason: 'http', status: upstream.statusCode, fallbackModel: primary.modelId });
        upstream.destroy();
        upstream = await send(primary);
      }
      if (upstream.statusCode >= 300 && upstream.statusCode < 400) { upstream.destroy(); return respond(response, 502, 'Model endpoint redirected the request'); }
      response.writeHead(upstream.statusCode, copyHeaders(upstream.headers));
      await pipeline(upstream, response);
    } catch (_) {
      if (!response.headersSent) respond(response, controller.signal.aborted ? 504 : 502, 'Model route request failed');
      else response.destroy();
    } finally {
      clearTimeout(timer); pending.delete(controller);
      request.removeListener('aborted', abort); response.removeListener('close', abort);
    }
  };
  async function listenOn(host) {
    if (closed || signal?.aborted) throw new Error('Model router canceled');
    if (host !== '127.0.0.1' && !Object.values(os.networkInterfaces()).flat().some(item => item?.family === 'IPv4' && item.address === host && !item.internal)) {
      throw new Error('Model router address is not a host interface');
    }
    if (servers.has(host)) return servers.get(host).ready;
    const server = http.createServer(handler);
    server.requestTimeout = 120000; server.headersTimeout = 15000;
    const entry = { server, url: null, ready: null }; servers.set(host, entry);
    entry.ready = (async () => {
      try {
        await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, host, resolve); });
        server.unref();
        entry.url = `http://${host}:${server.address().port}`;
        if (closed || signal?.aborted) throw new Error('Model router canceled');
        return entry.url;
      } catch (error) { server.closeAllConnections(); server.close(); servers.delete(host); throw error; }
    })();
    return entry.ready;
  }
  const owner = {
    url: '', auxiliaryModel, probePath, probeResponse, listenOn,
    setPrimaryModel(value) { if (typeof value === 'string' && value.trim()) primary.modelId = value.trim(); },
    environment(baseUrl = owner.url) {
      return { ...env, ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: undefined, ANTHROPIC_API_KEY: token,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: auxiliaryModel, ANTHROPIC_SMALL_FAST_MODEL: auxiliaryModel,
        NO_PROXY: [...new Set([env.no_proxy || env.NO_PROXY || '', '127.0.0.1', new URL(baseUrl).hostname].filter(Boolean))].join(','),
        no_proxy: [...new Set([env.no_proxy || env.NO_PROXY || '', '127.0.0.1', new URL(baseUrl).hostname].filter(Boolean))].join(',') };
    },
    close() {
      if (closing) return closing;
      closed = true; signal?.removeEventListener('abort', onAbort);
      for (const controller of pending) controller.abort();
      transport.close();
      closing = Promise.all([...servers.values()].map(async entry => {
        await entry.ready?.catch(() => {});
        await new Promise(resolve => { entry.server.closeAllConnections(); entry.server.close(resolve); });
      }));
      return closing;
    },
  };
  const onAbort = () => { void owner.close(); };
  try {
    signal?.addEventListener('abort', onAbort, { once: true });
    owner.url = await listenOn('127.0.0.1');
    diagnostic('configured', { mainModel: model });
    return owner;
  } catch (error) { await owner.close(); throw error; }
}

module.exports = { createSdkModelRouter };
