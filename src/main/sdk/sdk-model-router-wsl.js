'use strict';

const { isIPv4 } = require('node:net');

const fail = () => Object.assign(new Error('WSL 无法连接 Relay 的辅助模型路由，请检查 Windows 与 WSL 的本机网络连接。'),
  { code: 'WSL_MODEL_ROUTER_UNREACHABLE' });
const canceled = () => Object.assign(new Error('任务已取消。'), { code: 'ABORT_ERR', name: 'AbortError' });
const PROBE_SCRIPT = 'set -eu\nexec 3<>"/dev/tcp/$1/$2"\nprintf \'GET %s HTTP/1.0\\r\\nHost: %s:%s\\r\\nConnection: close\\r\\n\\r\\n\' "$3" "$1" "$2" >&3\nhead -c 4096 <&3';

function endpoint(value, host) {
  let url;
  try { url = new URL(value); } catch (_) { throw fail(); }
  if (url.protocol !== 'http:' || url.hostname !== host || !url.port || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash) throw fail();
  return url;
}

// Verify the query-owned server, not merely an open port: WSL can have an
// unrelated listener at the same loopback port. No provider credential is sent.
async function prepareWslModelRouter(owner, { distribution, wslExecutable, runFile, signal }) {
  const checkCanceled = () => { if (signal?.aborted) throw canceled(); };
  checkCanceled();
  const local = endpoint(owner.url, '127.0.0.1');
  if (!/^\/health\/[a-f0-9]{32,128}$/.test(owner.probePath || '')
    || !/^[a-f0-9]{32,128}$/.test(owner.probeResponse || '')) throw fail();
  async function run(args) {
    checkCanceled();
    let onAbort;
    try {
      const work = Promise.resolve().then(() => {
        checkCanceled();
        return runFile(wslExecutable, ['--distribution', distribution, '--exec', ...args],
          { signal, timeout: 4500, maxBuffer: 8192 });
      });
      const output = signal ? await Promise.race([work, new Promise((_, reject) => {
        onAbort = () => reject(canceled());
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      })]) : await work;
      checkCanceled();
      return String(output);
    } finally { if (onAbort) signal.removeEventListener('abort', onAbort); }
  }
  async function reachable(url) {
    try {
      const response = await run(['timeout', '3', '/bin/bash', '-c', PROBE_SCRIPT, 'relay-model-router-probe',
        url.hostname, url.port, owner.probePath]);
      const boundary = response.indexOf('\r\n\r\n');
      return boundary >= 0 && /^HTTP\/1\.[01] 200(?: |\r\n)/.test(response)
        && response.slice(boundary + 4).trim() === owner.probeResponse;
    } catch (_) { checkCanceled(); return false; }
  }
  if (await reachable(local)) return owner.url;
  let routes;
  try { routes = await run(['ip', '-4', 'route', 'show', 'default']); }
  catch (_) { checkCanceled(); throw fail(); }
  const gateways = [...new Set(routes.split(/\r?\n/).map(line => line.match(/^default\s+via\s+(\S+)(?:\s|$)/)?.[1])
    .filter(host => host && isIPv4(host) && !/^(?:0|127)\./.test(host) && Number(host.split('.')[0]) < 224))].slice(0, 4);
  for (const host of gateways) {
    checkCanceled();
    try {
      // The owner must verify the exact address is a Windows interface before
      // binding it. Never open a wildcard interface or rewrite user networking.
      const url = endpoint(await owner.listenOn(host), host);
      checkCanceled();
      if (await reachable(url)) return url.origin;
    } catch (_) { checkCanceled(); }
  }
  throw fail();
}

module.exports = { prepareWslModelRouter };
