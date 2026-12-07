'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const net = require('node:net');
const { X509Certificate } = require('node:crypto');
const { HttpProxyAgent } = require('http-proxy-agent');
const { HttpsProxyAgent } = require('https-proxy-agent');

const failure = (code, message) => Object.assign(new Error(message), { code });
function envValue(env, name) {
  const value = env[name.toLowerCase()] || env[name]
    || Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
  return typeof value === 'string' ? value.trim() : '';
}

function bypassProxy(url, value) {
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return value.split(/[\s,]+/).some(entry => {
    if (!entry) return false;
    if (entry === '*') return true;
    let host = entry.toLowerCase(), requiredPort;
    const bracketed = host.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (bracketed) [, host, requiredPort] = bracketed;
    else if (!net.isIP(host)) {
      const match = host.match(/^(.*):(\d+)$/);
      if (match) [, host, requiredPort] = match;
    }
    if (requiredPort && requiredPort !== port) return false;
    if (host.startsWith('*')) return hostname.endsWith(host.slice(1));
    return host.startsWith('.') ? hostname.endsWith(host) : hostname === host;
  });
}

function proxyFor(url, env) {
  if (bypassProxy(url, envValue(env, 'NO_PROXY'))) return null;
  const value = envValue(env, url.protocol === 'https:' ? 'HTTPS_PROXY' : 'HTTP_PROXY') || envValue(env, 'ALL_PROXY');
  if (!value) return null;
  let proxy;
  try { proxy = new URL(value.includes('://') ? value : 'http://' + value); }
  catch (_) { throw failure('MODEL_PROXY_CONFIG', '模型请求代理地址无效。'); }
  if (!['http:', 'https:'].includes(proxy.protocol)) throw failure('MODEL_PROXY_PROTOCOL', '模型请求代理只支持 HTTP 或 HTTPS。');
  return proxy;
}

function certificateOptions(env) {
  const certificates = [];
  const read = (file, required) => {
    const pem = fs.readFileSync(file, 'utf8');
    const entries = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || [];
    if (required && !entries.length) throw Error('Empty CA bundle');
    for (const certificate of entries) {
      new X509Certificate(certificate);
      certificates.push(certificate);
    }
  };
  try {
    for (const name of ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE']) {
      const file = envValue(env, name);
      if (file) read(file, true);
    }
    const directories = envValue(env, 'SSL_CERT_DIR');
    for (const directory of directories ? directories.split(path.delimiter).filter(Boolean) : []) {
      for (const name of fs.readdirSync(directory)) {
        // OpenSSL hashed CA directories may use symlinks and contain CRLs.
        if (!/\.(?:pem|crt|cer)$/i.test(name) && !/^[a-f0-9]{8}\.\d+$/i.test(name)) continue;
        const file = path.join(directory, name);
        if (fs.statSync(file).isFile()) read(file, false);
      }
    }
  } catch (_) { throw failure('MODEL_CA_CONFIG', '模型请求的自定义 CA 证书无法读取或格式无效。'); }
  if (!certificates.length) return { rejectUnauthorized: true };
  const defaults = typeof tls.getCACertificates === 'function' ? tls.getCACertificates('default') : tls.rootCertificates;
  return { rejectUnauthorized: true, ca: [...new Set([...defaults, ...certificates])] };
}

function createModelHttpTransport(env = process.env) {
  const environment = { ...env }, options = certificateOptions(environment);
  const agents = new Map(), requests = new Set(), responses = new Set(), signals = new WeakMap();
  const shutdown = new AbortController();
  let closed = false;
  function agentFor(url) {
    const proxy = proxyFor(url, environment), key = url.protocol + '|' + (proxy?.href || 'direct');
    if (agents.has(key)) return agents.get(key);
    const config = { ...options, keepAlive: true, maxFreeSockets: 4 };
    let agent;
    if (!proxy) agent = url.protocol === 'https:' ? new https.Agent(config) : new http.Agent(config);
    else {
      const AgentType = url.protocol === 'https:' ? HttpsProxyAgent : HttpProxyAgent;
      agent = new AgentType(proxy, config);
      // Proxy agents otherwise leave a stalled CONNECT socket alive when its
      // ClientRequest is aborted. Scope only connection establishment to that
      // request; an old signal must not abort a subsequently reused socket.
      agent.connect = async (request, connectOptions) => {
        const signal = signals.get(request) || shutdown.signal;
        const connecting = new AbortController();
        const abort = () => connecting.abort();
        if (signal.aborted) throw failure('ABORT_ERR', '模型请求已取消。');
        signal.addEventListener('abort', abort, { once: true });
        try {
          const connector = new AgentType(proxy, { ...config, signal: connecting.signal });
          return await connector.connect(request, connectOptions);
        } finally { signal.removeEventListener('abort', abort); }
      };
    }
    agents.set(key, agent);
    return agent;
  }
  async function request(value, { method = 'POST', headers = {}, body, signal } = {}) {
    if (closed) throw failure('MODEL_TRANSPORT_CLOSED', '模型请求通道已关闭。');
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) throw failure('MODEL_URL_PROTOCOL', '模型服务地址只支持 HTTP 或 HTTPS。');
    if (body !== undefined && !Buffer.isBuffer(body)) throw new TypeError('Model request body must be a Buffer.');
    const combined = signal ? AbortSignal.any([shutdown.signal, signal]) : shutdown.signal;
    if (combined.aborted) throw failure('ABORT_ERR', '模型请求已取消。');
    const agent = agentFor(url);
    return new Promise((resolve, reject) => {
      const outgoing = (url.protocol === 'https:' ? https : http).request(url,
        { ...options, method, headers, agent, signal: combined,
          // CONNECT removes the host from tls.connect's options. Validate the
          // actual destination even for IP literals, for which SNI is omitted.
          ...(url.protocol === 'https:' ? { checkServerIdentity: (_, certificate) =>
            tls.checkServerIdentity(url.hostname.replace(/^\[|\]$/g, ''), certificate) } : {}),
        }, incoming => {
          responses.add(incoming);
          incoming.once('close', () => responses.delete(incoming));
          // The caller still receives stream errors, including cancellation.
          incoming.once('error', () => {});
          resolve(incoming);
        });
      signals.set(outgoing, combined);
      requests.add(outgoing);
      outgoing.once('close', () => requests.delete(outgoing));
      outgoing.once('error', reject);
      outgoing.end(body);
    });
  }
  function close() {
    if (closed) return;
    closed = true;
    shutdown.abort();
    for (const request of requests) request.destroy();
    for (const response of responses) response.destroy();
    for (const agent of agents.values()) agent.destroy();
    requests.clear(); responses.clear(); agents.clear();
  }
  return { request, close };
}

module.exports = { createModelHttpTransport };
