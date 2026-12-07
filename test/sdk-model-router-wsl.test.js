'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { prepareWslModelRouter } = require('../src/main/sdk/sdk-model-router-wsl');
const { createAgentEnvironment } = require('../src/main/sdk/agent-environment');

const nonce = 'b'.repeat(32);
const health = `HTTP/1.1 200 OK\r\nContent-Length: 32\r\nConnection: close\r\n\r\n${nonce}`;
function owner(overrides = {}) {
  return { url: 'http://127.0.0.1:32123', probePath: '/health/' + 'a'.repeat(32), probeResponse: nonce,
    listenOn() { throw Error('Unexpected listener'); }, ...overrides };
}
const parameters = runFile => ({ distribution: 'Pinned-WSL', wslExecutable: 'wsl.exe', runFile });
const command = args => args[3];

test('mirrored WSL verifies router identity with a bounded credential-free probe', async () => {
  const calls = [], route = owner();
  const url = await prepareWslModelRouter(route, parameters(async (file, args, options) => {
    calls.push({ file, args, options }); return health;
  }));
  assert.equal(url, route.url);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.slice(0, 7), ['--distribution', 'Pinned-WSL', '--exec', 'timeout', '3', '/bin/bash', '-c']);
  assert.deepEqual(calls[0].args.slice(-3), ['127.0.0.1', '32123', route.probePath]);
  assert.equal(calls[0].options.timeout, 4500);
  assert.equal(calls[0].options.maxBuffer, 8192);
  assert.equal(calls[0].args.join(' ').includes('Authorization'), false);
});

test('NAT WSL uses only its gateway and verifies the newly bound endpoint', async () => {
  const calls = [], bound = [];
  const route = owner({ listenOn: async host => { bound.push(host); return `http://${host}:32124`; } });
  const url = await prepareWslModelRouter(route, parameters(async (_file, args) => {
    calls.push(args);
    if (command(args) === 'ip') return 'default via 172.24.16.1 dev eth0 proto kernel\n';
    return args.at(-3) === '127.0.0.1' ? health.replace(nonce, 'c'.repeat(32)) : health;
  }));
  assert.equal(url, 'http://172.24.16.1:32124');
  assert.deepEqual(bound, ['172.24.16.1']);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(args => args[1] === 'Pinned-WSL'));
});

test('unknown interfaces and malformed route text never become an unrestricted listener', async () => {
  const bound = [];
  const route = owner({ listenOn: async host => { bound.push(host); throw Error('Host interface rejected, sensitive detail'); } });
  await assert.rejects(prepareWslModelRouter(route, parameters(async (_file, args) => command(args) === 'ip'
    ? 'default via 0.0.0.0 dev eth0\ndefault via 127.0.0.1 dev lo\ndefault via 224.0.0.1 dev eth0\ndefault via 172.16.0.1;touch /tmp/no\ndefault via 172.16.0.1 dev eth0\n'
    : health.replace('200 OK', '403 Forbidden'))), error => error.code === 'WSL_MODEL_ROUTER_UNREACHABLE'
      && !error.message.includes('sensitive'));
  assert.deepEqual(bound, ['172.16.0.1']);
});

test('a gateway listener cannot redirect the SDK to another endpoint', async () => {
  let probes = 0;
  await assert.rejects(prepareWslModelRouter(owner({ listenOn: async () => 'http://unexpected.example:32123' }),
    parameters(async (_file, args) => {
      if (command(args) === 'ip') return 'default via 172.16.0.1 dev eth0';
      probes++; throw Error('No listener');
    })), { code: 'WSL_MODEL_ROUTER_UNREACHABLE' });
  assert.equal(probes, 1);
});

test('only the intended router health response proves reachability', async () => {
  for (const response of [health.replace('200 OK', '503 Error'), health.replace(nonce, 'c'.repeat(32)), nonce]) {
    await assert.rejects(prepareWslModelRouter(owner(), parameters(async (_file, args) => command(args) === 'ip' ? '' : response)),
      { code: 'WSL_MODEL_ROUTER_UNREACHABLE' });
  }
});

test('invalid health paths and canceled launches never execute a probe', async () => {
  let calls = 0;
  const runFile = async () => { calls++; return health; };
  await assert.rejects(prepareWslModelRouter(owner({ probePath: '/health/\r\nAuthorization: secret' }), parameters(runFile)),
    { code: 'WSL_MODEL_ROUTER_UNREACHABLE' });
  const abort = new AbortController(); abort.abort();
  await assert.rejects(prepareWslModelRouter(owner(), { ...parameters(runFile), signal: abort.signal }), { code: 'ABORT_ERR' });
  assert.equal(calls, 0);
});

test('canceling a pending reachability probe cannot later open a gateway listener', async () => {
  const abort = new AbortController(); let release, announce, bound = 0, inheritedSignal;
  const started = new Promise(resolve => { announce = resolve; });
  const result = prepareWslModelRouter(owner({ listenOn() { bound++; } }), {
    ...parameters((_file, _args, options) => { inheritedSignal = options.signal; announce(); return new Promise(resolve => { release = resolve; }); }),
    signal: abort.signal,
  });
  await started; abort.abort();
  await assert.rejects(result, { code: 'ABORT_ERR' });
  release('unrelated response');
  await new Promise(setImmediate);
  assert.equal(inheritedSignal, abort.signal);
  assert.equal(bound, 0);
});

function environment(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-model-router-wsl-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const configDir = path.join(homeDir, 'config'); fs.mkdirSync(configDir);
  const linuxExecutable = path.join(homeDir, 'claude'); fs.writeFileSync(linuxExecutable, 'fixture');
  let distro = 'First-WSL', selectedEnvironment = 'wsl'; const calls = [], launches = [];
  const service = createAgentEnvironment({ platform: 'win32', homeDir, configDir, linuxExecutable, expectedVersion: '9.8.7',
    env: { SystemRoot: 'C:\\Windows' }, getEnvironment: () => selectedEnvironment,
    runFile: async (_file, args) => {
      calls.push(args);
      if (args.includes('sh')) return `${distro}\nx86_64`;
      if (args.includes('--version')) return '9.8.7 (Claude Code)';
      if (args.includes('timeout')) return health;
      throw Error('Unexpected command');
    },
    spawn: (file, args, options) => { const child = { file, args, options }; launches.push(child); return child; },
  });
  return { service, calls, launches, setDistro(value) { distro = value; }, setEnvironment(value) { selectedEnvironment = value; } };
}

test('native provider snapshots bypass WSL model router probes', async t => {
  const f = environment(t), route = owner();
  assert.equal(await f.service.prepareModelRouter(route, { env: { RELAY_AGENT_ENVIRONMENT: 'native' } }), route.url);
  assert.deepEqual(f.calls, []);
});

test('a preference change after router preparation cannot move a native query into WSL', async t => {
  const f = environment(t), input = { env: {} };
  f.setEnvironment('native');
  input.env.ANTHROPIC_BASE_URL = await f.service.prepareModelRouter(owner(), input);
  f.setEnvironment('wsl');
  assert.equal(await f.service.prepareOptions(input), input);
  assert.deepEqual(f.calls, []);
});

test('router reachability and SDK spawning pin the same distro and preserve the mapped endpoint', async t => {
  const f = environment(t);
  const input = { cwd: 'D:\\Task', env: { RELAY_AGENT_ENVIRONMENT: 'wsl' } };
  input.env.ANTHROPIC_BASE_URL = await f.service.prepareModelRouter(owner(), input);
  f.setDistro('Second-WSL'); await f.service.probe({ runtimeOnly: true, refresh: true });
  const before = f.calls.length, prepared = await f.service.prepareOptions(input);
  assert.equal(f.calls.length, before, 'preparing SDK options must not repeat reachability or distro probes');
  assert.equal(prepared.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:32123');
  prepared.spawnClaudeCodeProcess({ args: [], env: {} });
  assert.deepEqual(f.launches[0].args.slice(0, 2), ['--distribution', 'First-WSL']);
  assert.equal(f.launches[0].options.env.ANTHROPIC_BASE_URL, input.env.ANTHROPIC_BASE_URL);
  assert.equal(f.launches[0].options.env.WSLENV.split(':').includes('ANTHROPIC_BASE_URL'), true);
  assert.ok(!Object.hasOwn(prepared, 'modelRouterOwner'));
});
