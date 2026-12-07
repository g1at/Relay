'use strict';

// Explicit acceptance check: actual pinned native SDK, Relay's runOneShot,
// two loopback model endpoints, synthetic keys, and a temporary configuration.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const relay = require('../src/main/sdk/claude-sdk');
const { ProviderStore } = require('../src/main/providers/provider-store');

const outputDir = path.join(__dirname, '../.codex-tmp/aux-routing-evidence');
fs.mkdirSync(outputDir, { recursive: true });
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-auxiliary-routing-'));
const model = 'fixture/shared-model', marker = 'SYNTHETIC_AUX_ROUTER_STOP';
const primaryKey = 'synthetic-primary-only', fastKey = 'synthetic-fast-only';
const observations = [], scenarios = [], checks = [], activeHandles = new Set();
const report = { startedAt: new Date().toISOString(), platform: process.platform,
  sdkVersion: JSON.parse(fs.readFileSync(path.join(__dirname, '../node_modules/@anthropic-ai/claude-agent-sdk/package.json'), 'utf8')).version,
  runtimeVersion: relay.bundledClaudeVersion(), executable: relay.bundledExecutable(),
  scope: 'Actual Relay one-shot and live sessions, ProviderStore routes, pinned native SDK and a Stop prompt hook. Loopback upstreams and isolated configuration.',
  observations, scenarios, checks, failures: [] };
let activeCase, rejectFast = false, deniedExternal = 0;
const check = (name, condition) => { assert.ok(condition, name); checks.push(name); };

function message(response, body, helper) {
  const text = helper ? '{"ok":true}' : 'MAIN_OK';
  const result = { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', model: body.model,
    content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 8, output_tokens: 8 } };
  if (!body.stream) { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(result)); return; }
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const emit = (event, data) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  emit('message_start', { type: 'message_start', message: { ...result, content: [], stop_reason: null } });
  emit('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  emit('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
  emit('content_block_stop', { type: 'content_block_stop', index: 0 });
  emit('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } });
  emit('message_stop', { type: 'message_stop' }); response.end();
}
function upstream(label) {
  return http.createServer(async (request, response) => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const helper = JSON.stringify(body).includes(marker);
      const record = { case: activeCase, endpoint: label, path: request.url, model: body.model, helper,
        credential: request.headers['x-api-key'] === primaryKey ? 'primary' : request.headers['x-api-key'] === fastKey ? 'fast' : 'unexpected',
        authorizationPresent: !!request.headers.authorization, stream: body.stream === true,
        liveTurn: JSON.stringify(body.messages || []).includes('VERIFY_LIVE_MODEL'),
        beta: String(request.headers['anthropic-beta'] || '').split(',').map(value => value.trim()).filter(Boolean) };
      observations.push(record);
      if (request.url.includes('count_tokens')) { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"input_tokens":8}'); return; }
      if (!request.url.includes('/messages')) { response.writeHead(404); response.end('{}'); return; }
      if (label === 'fast' && rejectFast) {
        record.status = 401; response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'Synthetic fast-route rejection.' } })); return;
      }
      record.status = 200; message(response, body, helper);
    } catch (_) { response.writeHead(400); response.end('{}'); }
  });
}
const primary = upstream('primary'), fast = upstream('fast');
const denyProxy = http.createServer((_request, response) => { deniedExternal++; response.writeHead(502); response.end(); });
denyProxy.on('connect', (_request, socket) => { deniedExternal++; socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
const listen = server => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const url = server => 'http://127.0.0.1:' + server.address().port;

function environment(directory) {
  // buildRelayRuntimeEnv merges process.env. Explicitly clear inherited values
  // for this fixture, then supply only OS launch basics and isolated paths.
  const env = Object.fromEntries(Object.keys(process.env).map(key => [key, '']));
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(path|pathext|systemroot|windir|comspec|os|programfiles|programfiles\(x86\)|programw6432)$/i.test(key)) env[key] = value;
  }
  Object.assign(env, { HOME: directory, USERPROFILE: directory, APPDATA: directory, LOCALAPPDATA: directory,
    XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory, TMPDIR: directory, TEMP: directory, TMP: directory,
    CLAUDE_CONFIG_DIR: directory, ANTHROPIC_API_KEY: primaryKey, ANTHROPIC_BASE_URL: url(primary), ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model, ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
    OTEL_SDK_DISABLED: 'true', CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1', CLAUDE_CODE_MAX_RETRIES: '0',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '256', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(directory, '.gitconfig'),
    HTTP_PROXY: url(denyProxy), HTTPS_PROXY: url(denyProxy), ALL_PROXY: url(denyProxy),
    http_proxy: url(denyProxy), https_proxy: url(denyProxy), all_proxy: url(denyProxy),
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', RELAY_AGENT_ENVIRONMENT: 'native' });
  if (process.platform === 'win32') env.CLAUDE_CODE_GIT_BASH_PATH = 'C:\\Program Files\\Git\\bin\\bash.exe';
  return env;
}
async function scenario(name, failFast, auxiliaryModel = model) {
  activeCase = name; rejectFast = failFast;
  const directory = path.join(temporary, name); fs.mkdirSync(directory);
  const env = environment(directory), events = [], errors = [];
  const { handle } = relay.runOneShot({ prompt: 'Reply MAIN_OK without using tools.', cwd: directory, model, tools: [],
    runtimeEnv: env, auxiliaryRuntime: { id: 'synthetic-global-fast', modelId: auxiliaryModel,
      env: { ...env, ANTHROPIC_BASE_URL: url(fast), ANTHROPIC_API_KEY: fastKey } },
    runtimePolicy: { settingSources: [], options: { persistSession: false, strictMcpConfig: true, maxTurns: 2 },
      settings: { hooks: { Stop: [{ hooks: [{ type: 'prompt', prompt: `${marker}. Return JSON {"ok":true}.`, timeout: 10 }] }] } } },
    onEvent: event => { events.push(event); }, stderr: text => { if (errors.length < 12) errors.push(text.slice(0, 500)); },
  });
  activeHandles.add(handle);
  let timer, receipt;
  try {
    receipt = await Promise.race([handle.whenClosed(), new Promise((_, reject) => {
      timer = setTimeout(() => { void handle.kill(); reject(Error(name + ': real SDK timed out')); }, 35000);
    })]);
  } finally { clearTimeout(timer); if (receipt?.stopConfirmed) activeHandles.delete(handle); }
  const done = events.filter(event => event.type === 'job-done');
  const row = { name, primaryModel: model, auxiliaryModel, stopConfirmed: receipt.stopConfirmed, exitCode: receipt.exitCode,
    terminalCount: done.length, result: done[0]?.finalResult?.result, stderr: errors };
  scenarios.push(row);
  check(name + ': actual native process stopped', receipt.stopConfirmed === true);
  check(name + ': exactly one successful terminal event', done.length === 1 && done[0].exitCode === 0 && row.result === 'MAIN_OK');
  const messages = observations.filter(item => item.case === name && /\/messages(?:\?|$)/.test(item.path));
  check(name + ': every upstream sees the same exact model ID', messages.every(item => item.model === model));
  check(name + ': endpoint credentials remain isolated', messages.every(item => item.credential === item.endpoint && !item.authorizationPresent));
  const main = messages.filter(item => !item.helper), helpers = messages.filter(item => item.helper);
  check(name + ': the ordinary request stays on primary', main.length === 1 && main[0].endpoint === 'primary');
  check(name + ': the real Stop hook calls the fast endpoint exactly once', helpers.filter(item => item.endpoint === 'fast').length === 1);
  check(name + ': fallback count matches the fast response', helpers.filter(item => item.endpoint === 'primary').length === (failFast ? 1 : 0));
  check(name + ': no extra model requests were issued', messages.length === (failFast ? 3 : 2));
  check(name + ': context beta follows the selected endpoint including fallback', messages.every(item =>
    item.beta.includes('context-1m-2025-08-07') === (item.endpoint === 'fast' && auxiliaryModel.endsWith('[1m]'))));
}
async function main() {
  await Promise.all([listen(primary), listen(fast), listen(denyProxy)]);
  relay.configureRuntimeEnvironment(null);
  await scenario('same-model-distinct-routes', false);
  await scenario('fast-401-falls-back-once', true);
  await scenario('fast-context-tag-keeps-same-wire-model', false, model + '[1m]');
  await scenario('fast-context-tag-401-restores-main-context', true, model + '[1m]');
  await hotSwitch('haiku');
  await hotSwitch('sonnet');
  check('no request attempted to leave loopback', deniedExternal === 0);
}

async function hotSwitch(startTier) {
  const name = 'live-switch-from-' + startTier, directory = path.join(temporary, name);
  fs.mkdirSync(directory);
  const ids = { haiku: 'xiaomi/mimo-v2.6-pro[1m]', sonnet: 'moonshot/kimi-k3.1-pro[1m]', opus: 'unused-profile-field' };
  const store = new ProviderStore({ userDataDir: directory, safeStorage: { isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(value), decryptString: value => value.toString() } });
  store.createProfile({ name: 'Loopback', baseUrl: url(primary), authMode: 'api-key', apiKey: primaryKey,
    models: ids, routeTiers: ['haiku', 'sonnet'], claimUnassignedRoutes: false });
  const runtime = store.getChatRuntime(startTier);
  activeCase = name; rejectFast = false;
  let resolveResult;
  const session = relay.createLiveSession({ cwd: directory, model: runtime.modelId, tools: [], includeRelayInstructions: false,
    runtimeEnv: { ...environment(directory), ...runtime.env }, selectableModelIds: runtime.selectableModelIds, auxiliaryRuntime: runtime.auxiliaryRuntime,
    runtimePolicy: { settingSources: [], options: { persistSession: false, strictMcpConfig: true, maxTurns: 2 },
      settings: { hooks: { Stop: [{ hooks: [{ type: 'prompt', prompt: marker + '. Return JSON {"ok":true}.', timeout: 10 }] }] } } },
    onMessage(event) { if (event.type === 'result') resolveResult?.(event); }, onExit() {},
  });
  activeHandles.add(session);
  const sessionIds = [], tiers = [startTier, startTier === 'haiku' ? 'sonnet' : 'haiku', startTier];
  try {
    await session.whenReady({ timeoutMs: 15000 });
    for (const [index, tier] of tiers.entries()) {
      const selected = store.getChatRuntime(tier).modelId;
      if (index) await session.setModel(selected);
      const start = observations.length;
      const result = new Promise(resolve => { resolveResult = resolve; });
      assert.equal(session.push('VERIFY_LIVE_MODEL ' + index, { uuid: randomUUID() }), true);
      let timer;
      try {
        const event = await Promise.race([result, new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error(name + ': no turn result')), 30000);
        })]);
        assert.equal(event.is_error, false); assert.equal(event.result, 'MAIN_OK'); assert.ok(event.session_id);
        sessionIds.push(event.session_id);
      } finally { clearTimeout(timer); }
      const messages = observations.slice(start).filter(item => /\/messages(?:\?|$)/.test(item.path));
      const main = messages.filter(item => item.liveTurn && !item.helper), helpers = messages.filter(item => item.helper);
      const phase = name + ' turn ' + (index + 1);
      check(phase + ': the main request uses the selected wire ID',
        main.length === 1 && main[0].model === selected.replace('[1m]', ''));
      check(phase + ': the stop-hook request stays on the global fast model',
        helpers.length === 1 && helpers[0].model === ids.haiku.replace('[1m]', ''));
      check(phase + ': primary and auxiliary requests use the expected credential, endpoint and 1m header',
        messages.length === 2 && messages.every(item => item.endpoint === 'primary' && item.credential === 'primary' &&
          item.beta.includes('context-1m-2025-08-07')));
    }
    check(name + ': all three turns retain the same native session', new Set(sessionIds).size === 1);
    const start = observations.length;
    await assert.rejects(session.setModel(ids.opus), /restricted/i);
    check(name + ': unassigned profile model never reaches the gateway', !observations.slice(start).some(item => item.model === ids.opus));
    scenarios.push({ name, models: tiers.map(tier => ids[tier]), sessionIds });
  } finally {
    const receipt = await session.kill(); assert.equal(receipt.stopConfirmed, true); activeHandles.delete(session);
  }
}
main().catch(error => { report.failures.push(error.stack); process.exitCode = 1; }).finally(async () => {
  for (const handle of activeHandles) await handle.kill().catch(() => {});
  await Promise.all([primary, fast, denyProxy].map(server => new Promise(resolve => {
    server.closeAllConnections(); server.close(resolve);
  })));
  fs.rmSync(temporary, { recursive: true, force: true });
  report.finishedAt = new Date().toISOString(); report.deniedExternal = deniedExternal;
  report.ok = report.failures.length === 0;
  const file = path.join(outputDir, 'relay-routing-result-' + process.platform + '.json');
  fs.writeFileSync(file, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ ok: report.ok, platform: process.platform, checks: checks.length,
    observations: observations.length, deniedExternal, evidence: file, failures: report.failures }));
});
