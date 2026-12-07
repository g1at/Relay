'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const renderer = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
const main = fs.readFileSync(path.join(__dirname, '../src/main/bootstrap.js'), 'utf8');
const clone = value => JSON.parse(JSON.stringify(value));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function declaration(source, name) {
  const match = new RegExp('(?:async )?function ' + name + '\\(').exec(source);
  assert.ok(match, name);
  const tail = source.slice(match.index);
  const next = /\n(?:async )?function \w+\(/.exec(tail);
  return next ? tail.slice(0, next.index) : tail;
}
const sdkAlias = { value: 'opus', resolvedModel: 'claude-opus-5', displayName: 'Claude Opus', supportsEffort: true, supportedEffortLevels: ['low', 'high', 'max'] };
const remote = { value: 'xiaomi/mimo-x-pro-preview', displayName: 'Mimo', supportsEffort: true, supportedEffortLevels: ['low', 'high'] };
const tiers = [{ value: 'haiku', label: '快速', preferredEffort: 'low' }, { value: 'opus', label: '专家', preferredEffort: 'max' }];
const route = tier => ({ tier, modelId: tier === 'opus' ? remote.value : 'xiaomi/mimo-v2.5-pro', providerId: 'fixture', providerRevision: 1, configured: true, available: true });

function ui() {
  const calls = [], saved = [], notices = [], routes = tiers.map(t => route(t.value));
  const conv = { id: 'history-a', model: 'haiku', sessionId: 'session-a', sessionProviderId: 'fixture', sessionProviderRevision: 1 };
  const context = {
    console, Map, Object, runs: new Map(),
    currentConv: conv, currentModel: 'haiku', currentEffort: null, currentSessionId: conv.sessionId,
    supportedClaudeModels: [clone(sdkAlias)], supportedClaudeProviderId: 'fixture',
    claudeRuntimeUIRevision: 0, claudeRuntimeReadRevision: 0, pendingClaudeRuntimeSelection: null,
    providerRoutingLoaded: true, contextUsageEnabled: true, contextUsageByConv: new Map(), contextUsageReadRevisions: new Map(),
    btnModelSwitch: { disabled: false }, modelPopup: null,
    EFFORT_LABELS: { low: '低', high: '高', max: '最大' },
    configuredChatRoute: tier => routes.find(item => item.tier === tier) || null,
    currentTier: () => tiers.find(t => t.value === context.currentModel),
    updateModelSwitchUI() {}, rememberModelPopupHome() {}, hideModelPopup() {},
    showToast: text => notices.push(text), isConvRunning: () => false, renderContextUsage() {},
    window: { api: {
      setClaudeRuntime: async (...args) => { calls.push(args); return { ok: true, applied: true, providerId: 'fixture', providerRevision: 1, routeTier: args[1], effort: args[2] }; },
      claudeRuntimeInfo: async () => ({ ok: true, providerId: 'fixture', models: [clone(sdkAlias)], effort: null }),
      history: { save: async value => { saved.push(clone(value)); return value; } },
    } },
  };
  vm.createContext(context);
  for (const name of ['modelCapability', 'runtimeModelForValue', 'effortForTier', 'supportedEffortLevelsForTier', 'refreshClaudeRuntimeInfo', 'selectModelTier', 'selectEffortLevel']) vm.runInContext(declaration(renderer, name), context);
  return { context, conv, routes, calls, saved, notices };
}

test('configured third-party tier never borrows a native alias capability', () => {
  const h = ui();
  assert.equal(h.context.modelCapability('opus'), null);
  assert.equal(h.context.effortForTier(tiers[1]), null);
  assert.deepEqual(clone(h.context.supportedEffortLevelsForTier(tiers[1])), []);
  h.context.supportedClaudeModels = [];
  assert.deepEqual(clone(h.context.supportedEffortLevelsForTier(tiers[1])), []);
});

test('exact remote value or resolvedModel provides its own effort levels before alias rows', () => {
  const h = ui();
  h.context.supportedClaudeModels.push(clone(remote));
  assert.equal(h.context.modelCapability('opus').displayName, 'Mimo');
  assert.equal(h.context.effortForTier(tiers[1]), 'high');
  h.context.supportedClaudeModels = [{ ...clone(remote), value: 'mapped', resolvedModel: remote.value }];
  assert.equal(h.context.modelCapability('opus').value, 'mapped');
  h.context.supportedClaudeProviderId = 'other';
  assert.equal(h.context.modelCapability('opus'), null);
});

test('configured native aliases retain SDK window-suffix compatibility without guessing remote namespaces', () => {
  const h = ui();
  h.routes[1].modelId = 'opus';
  h.context.supportedClaudeModels = [{ ...clone(sdkAlias), value: 'opus[1m]' }];
  assert.equal(h.context.modelCapability('opus').value, 'opus[1m]');
  h.routes[1].modelId = 'provider/claude-opus-5';
  assert.equal(h.context.modelCapability('opus'), null);
});

test('history selection sends the configured tier without fabricated effort and preserves the session', async () => {
  const h = ui();
  h.conv.contextUsage = { totalTokens: 1, maxTokens: 100 };
  h.context.contextUsageByConv.set(h.conv.id, h.conv.contextUsage);
  await h.context.selectModelTier(tiers[1]);
  assert.deepEqual(h.calls, [['history-a', 'opus', null]]);
  assert.equal(h.conv.model, 'opus'); assert.equal(h.conv.sessionModel, 'opus');
  assert.equal(h.conv.sessionId, 'session-a'); assert.equal(h.context.currentSessionId, 'session-a');
  assert.equal(h.conv.contextUsage, undefined); assert.equal(h.context.contextUsageByConv.has(h.conv.id), false);
  assert.equal(h.context.btnModelSwitch.disabled, false); assert.deepEqual(h.notices, []);
});

test('unknown tier is rejected before any runtime call', async () => {
  const h = ui();
  await h.context.selectModelTier({ value: 'sonnet', label: '思考' });
  assert.deepEqual(h.calls, []); assert.match(h.notices[0], /尚未配置/);
});

test('runtime info from a previous conversation cannot pollute the current context or cache', async () => {
  const h = ui(), pending = deferred();
  h.context.window.api.claudeRuntimeInfo = () => pending.promise;
  const request = h.context.refreshClaudeRuntimeInfo(h.conv.id);
  h.context.currentConv = { id: 'history-b', effort: 'low' }; h.context.currentEffort = 'low';
  pending.resolve({ providerId: 'other', effort: 'max', models: [remote], context: { totalTokens: 10, maxTokens: 100 } });
  await request;
  assert.equal(h.context.currentEffort, 'low'); assert.equal(h.context.supportedClaudeProviderId, 'fixture');
  assert.equal(h.context.contextUsageByConv.has('history-a'), false);
  assert.equal(h.context.currentConv.contextUsage, undefined);
});

test('route revision changes invalidate an in-flight runtime capability result', async () => {
  const h = ui(), pending = deferred();
  h.context.window.api.claudeRuntimeInfo = () => pending.promise;
  const request = h.context.refreshClaudeRuntimeInfo(h.conv.id);
  h.routes[0] = { ...h.routes[0], providerRevision: 2 };
  pending.resolve({ providerId: 'fixture', effort: 'max', models: [remote] });
  await request;
  assert.equal(h.context.currentEffort, null); assert.equal(h.context.supportedClaudeModels[0].value, 'opus');
});

test('only the newest runtime read updates capabilities and empty results clear stale models', async () => {
  const h = ui(), first = deferred(), second = deferred(); let count = 0;
  h.context.window.api.claudeRuntimeInfo = () => (++count === 1 ? first : second).promise;
  const a = h.context.refreshClaudeRuntimeInfo(h.conv.id), b = h.context.refreshClaudeRuntimeInfo(h.conv.id);
  second.resolve({ providerId: 'fixture', effort: null, models: [] }); await b;
  first.resolve({ providerId: 'fixture', effort: 'max', models: [sdkAlias] }); await a;
  assert.deepEqual(clone(h.context.supportedClaudeModels), []); assert.equal(h.context.currentEffort, null);
});

test('runtime effort belongs to its actual model and explicit null clears saved legacy effort', async () => {
  const h = ui(); h.conv.effort = 'max'; h.context.currentEffort = 'max';
  h.context.window.api.claudeRuntimeInfo = async () => ({ providerId: 'fixture', routeTier: 'opus', effort: 'high', models: [remote] });
  await h.context.refreshClaudeRuntimeInfo(h.conv.id);
  assert.equal(h.context.currentEffort, 'max'); assert.equal(h.context.supportedClaudeModels[0].value, 'opus');
  h.context.window.api.claudeRuntimeInfo = async () => ({ providerId: 'fixture', routeTier: 'haiku', effort: null, models: [] });
  await h.context.refreshClaudeRuntimeInfo(h.conv.id);
  assert.equal(h.context.currentEffort, null);
});

test('late model success never saves an old conversation snapshot or clears another session', async () => {
  const h = ui(), pending = deferred();
  h.context.window.api.setClaudeRuntime = () => pending.promise;
  const request = h.context.selectModelTier(tiers[1]);
  const other = h.context.currentConv = { id: 'history-b', model: 'haiku' };
  h.context.currentModel = 'haiku'; h.context.currentSessionId = 'session-b';
  pending.resolve({ ok: true, restartRequired: true, providerId: 'another', providerRevision: 1 });
  await request;
  assert.deepEqual(h.saved, []);
  assert.equal(h.conv.model, 'haiku'); assert.equal(h.conv.sessionId, 'session-a');
  assert.deepEqual(other, { id: 'history-b', model: 'haiku' });
  assert.equal(h.context.currentSessionId, 'session-b'); assert.deepEqual(h.notices, []);
});

test('late model errors cannot roll back another conversation selection', async () => {
  const h = ui(), pending = deferred();
  h.context.window.api.setClaudeRuntime = () => pending.promise;
  const request = h.context.selectModelTier(tiers[1]);
  h.context.currentConv = { id: 'history-b' }; h.context.currentModel = 'opus'; h.context.currentEffort = 'low';
  pending.resolve({ ok: false, message: 'actual model rejection' }); await request;
  assert.equal(h.context.currentModel, 'opus'); assert.equal(h.context.currentEffort, 'low');
  assert.deepEqual(h.saved, []); assert.deepEqual(h.notices, []);
});

test('runtime reads during pending selection cannot overwrite effort or leave its button disabled', async () => {
  const h = ui(), pending = deferred();
  h.context.window.api.setClaudeRuntime = () => pending.promise;
  const request = h.context.selectModelTier(tiers[1]);
  h.context.window.api.claudeRuntimeInfo = async () => ({ providerId: 'fixture', effort: 'max', models: [sdkAlias] });
  await h.context.refreshClaudeRuntimeInfo(h.conv.id);
  assert.equal(h.context.currentEffort, null);
  pending.resolve({ ok: true, applied: true, providerId: 'fixture', effort: null }); await request;
  assert.equal(h.context.currentEffort, null); assert.equal(h.context.btnModelSwitch.disabled, false);
});

test('effort success after navigation never writes the old conversation snapshot', async () => {
  const h = ui(), pending = deferred();
  h.context.currentModel = 'opus'; h.context.supportedClaudeModels = [remote];
  h.context.window.api.setClaudeRuntime = () => pending.promise;
  const request = h.context.selectEffortLevel('high');
  h.context.currentConv = { id: 'history-b', model: 'haiku' }; h.context.currentModel = 'haiku'; h.context.currentEffort = 'low';
  pending.resolve({ ok: true, applied: true, effort: 'high' }); await request;
  assert.deepEqual(h.saved, []); assert.equal(h.conv.effort, undefined);
  assert.equal(h.context.currentConv.effort, undefined); assert.equal(h.context.currentEffort, 'low');
});

function backend(initial = {}) {
  const calls = [], routes = tiers.map(t => route(t.value));
  let record = { id: 'history-a', model: 'haiku', sessionId: 'session-a', updatedAt: '2026-09-28T07:00:00.000Z', turns: [], ...initial };
  const sess = { convId: 'history-a', busy: false, dead: false,
    launchSpec: { model: routes[0].modelId, routeTier: 'haiku', providerId: 'fixture', providerRevision: 1, effort: null },
    child: { supportedModels: async () => [clone(sdkAlias)], setModel: async value => calls.push(['model', value]), applyFlagSettings: async value => calls.push(['effort', clone(value)]) },
  };
  let handler;
  const context = {
    Map, Set, JSON, Number, String, Array, Promise,
    console: { warn() {} }, RELAY_MODEL_TIERS: new Set(['haiku', 'sonnet', 'opus']), SDK_EFFORT_LEVELS: new Set(['low', 'medium', 'high', 'xhigh', 'max']),
    liveSessions: new Map([[sess.convId, sess]]), liveTombstones: new Map([[sess.convId, { sessionId: 'old-session' }]]), supportedModelsCache: new Map(),
    loadConversation: () => clone(record), persistConversationRecord: value => { record = clone(value); },
    ...require('../src/main/sdk/sdk-tool-compatibility'),
    withLiveControlTimeout: promise => promise, relayGitBashPath: () => '', readAppSettings: () => ({}),
    providerStore: {
      getRoutingView: () => ({ chatRoutes: routes, defaultModel: 'haiku' }),
      getChatRuntime: tier => { const found = routes.find(r => r.tier === tier && r.configured && r.available); return found ? { id: found.providerId, revision: found.providerRevision, tier, modelId: found.modelId, selectableModelIds: routes.filter(r => r.providerId === found.providerId).map(r => r.modelId), env: { ANTHROPIC_BASE_URL: found.baseUrl } } : null; },
    },
    killLiveSession: async (value, reason) => { calls.push(['kill', reason]); value.dead = true; context.liveSessions.delete(value.convId); return { stopConfirmed: true }; },
    ipcMain: { handle(name, fn) { assert.equal(name, 'claude:setRuntime'); handler = fn; } },
    runtimeMetadataWriter: require('../src/main/app/conversation-mutations').createRuntimeMetadataWriter({
      load: () => clone(record), persist: value => { record = clone(value); },
    }),
  };
  vm.createContext(context);
  for (const name of ['relayModelTier', 'activeRelayProviderRuntime', 'storedModelSwitchContinuity', 'publicModelInfo', 'readSupportedModels', 'sessionFingerprint']) vm.runInContext(declaration(main, name), context);
  const start = main.indexOf("ipcMain.handle('claude:setRuntime'");
  const end = main.indexOf('\nasync function waitForLiveTurnIdle(', start);
  assert.ok(start >= 0 && end > start);
  vm.runInContext(main.slice(start, end), context);
  return { context, sess, calls, routes, get record() { return clone(record); },
    appendTurn: turn => record.turns.push(turn),
    run: options => handler(null, { convId: sess.convId, model: 'opus', ...options }) };
}

test('real main handler switches a restored same-provider custom model absent from SDK aliases', async () => {
  const h = backend(); const result = await h.run();
  assert.equal(result.ok, true); assert.equal(result.applied, true);
  assert.deepEqual(h.calls, [['model', remote.value]]); assert.equal(h.sess.launchSpec.model, remote.value);
});

const mify = 'https://api.llm.mioffice.cn/anthropic';
const kimi = 'moonshot/kimi-k3.1-pro[1m]';
const mimo = 'xiaomi/mimo-v2.6-pro[1m]';
function mifyHistory(environment = 'native', extra = {}) {
  const h = backend({ sessionProviderId: 'fixture', sessionProviderRevision: 1, sessionRouteTier: 'haiku',
    sessionModel: 'haiku', sessionAgentEnvironment: environment, sdkRuntimeFingerprint: 'policy',
    turns: [{ runId: 'r1', activity: [{ toolUseId: 'read-1', result: 'receipt' }] }], ...extra });
  Object.assign(h.routes[0], { baseUrl: mify, modelId: kimi });
  Object.assign(h.routes[1], { baseUrl: mify, modelId: mimo });
  h.context.readAppSettings = () => ({ agentEnvironment: environment });
  Object.assign(h.sess, { sessionId: 'session-a', nativeContextReady: true });
  Object.assign(h.sess.launchSpec, { model: kimi, agentEnvironment: environment });
  return h;
}

test('Mify switches use the same native history and tool receipts in the renderer and next launch', async t => {
  for (const environment of ['native', 'wsl']) await t.test(environment, async () => {
    const h = mifyHistory(environment), front = ui(), before = h.record.turns;
    Object.assign(front.conv, h.record);
    front.context.agentEnvironment = environment;
    vm.runInContext(declaration(renderer, 'conversationSessionMatchesRoute'), front.context);
    front.context.window.api.setClaudeRuntime = (_id, model, effort) => h.run({ model, effort });
    await front.context.selectModelTier(tiers[1]);
    assert.deepEqual(h.calls, [['model', mimo], ['kill', '切换模型工具定义格式']]);
    assert.equal(front.context.currentSessionId, 'session-a');
    assert.equal(front.conv.sessionModel, 'opus');
    assert.equal(front.context.conversationSessionMatchesRoute(front.conv, h.routes[1], 'opus'), true);
    assert.equal(front.conv.carryContextOnNextTurn, undefined);

    Object.assign(h.context, { assertConversationAvailable() {},
      conversationRuntimeContract: () => ({ fingerprint: 'policy' }),
      requiresFreshContract: require('../src/main/sdk/sdk-runtime-contract').requiresFreshContract,
      evictIfNeeded: () => true, getConversationWorkspaces: () => ({ acceptsSession: () => true }),
      spawnLiveSession: options => options });
    for (const name of ['providerSessionRoute', 'sessionRouteMatchesProvider', 'prespawnSession'])
      vm.runInContext(declaration(main, name), h.context);
    const replacement = h.context.prespawnSession({ convId: front.conv.id, model: front.conv.model,
      sessionId: front.context.currentSessionId, sessionRoute: { providerId: front.conv.sessionProviderId,
        providerRevision: front.conv.sessionProviderRevision, routeTier: front.conv.sessionRouteTier,
        agentEnvironment: front.conv.sessionAgentEnvironment } });
    assert.equal(replacement.sessionId, 'session-a');
    assert.equal(replacement.providerRuntime.modelId, mimo);
    assert.equal(replacement.providerRuntime.agentEnvironment, environment);

    const ready = { ...h.sess, dead: false, launchSpec: { ...h.sess.launchSpec, routeTier: 'opus', model: mimo },
      child: { ...h.sess.child, usesTopLevelToolDefinitions: true } };
    h.context.liveSessions.set(front.conv.id, ready);
    await front.context.selectModelTier(tiers[0]);
    assert.equal(ready.launchSpec.model, kimi);
    assert.equal(front.context.conversationSessionMatchesRoute(front.conv, h.routes[0], 'haiku'), true);
    assert.equal(front.context.currentSessionId, replacement.sessionId);
    await front.context.selectModelTier(tiers[1]);
    assert.equal(ready.launchSpec.model, mimo);
    assert.equal(h.calls.filter(([kind]) => kind === 'kill').length, 1);
    assert.deepEqual(h.record.turns, before);
  });
});

test('Mify selections made before the next send reuse only the same provider and environment', async () => {
  const h = mifyHistory();
  const first = await h.run();
  assert.equal(first.deferred, true);
  assert.equal(first.applied, false);
  const back = await h.run({ model: 'haiku' });
  assert.equal(back.resumeOnNextTurn, true);
  assert.equal(h.record.sessionModel, 'haiku');
  assert.equal(h.record.sessionId, 'session-a');
  assert.equal((await h.run()).resumeOnNextTurn, true);
  h.context.readAppSettings = () => ({ agentEnvironment: 'wsl' });
  assert.equal((await h.run({ model: 'haiku' })).resumeOnNextTurn, false);
  h.routes[1].providerId = 'other';
  await h.run();
  assert.equal(h.record.sessionId, null);
});

test('an unconfirmed Mify switch cannot advertise a new model or race another native start', async () => {
  const h = mifyHistory(), entered = deferred(), release = deferred(), before = h.record;
  h.context.killLiveSession = async sess => {
    sess.dead = true; h.context.liveSessions.delete(sess.convId);
    entered.resolve(); await release.promise;
    return { stopConfirmed: false };
  };
  const switching = h.run();
  await entered.promise;
  vm.runInContext(declaration(main, 'prespawnSession'), h.context);
  vm.runInContext(declaration(main, 'runLiveTurn'), h.context);
  h.context.assertConversationAvailable = () => {};
  assert.equal(h.context.prespawnSession({ convId: h.sess.convId }), null);
  assert.equal(h.context.runLiveTurn({ convId: h.sess.convId }).code, 'MODEL_CHANGE_IN_PROGRESS');
  release.resolve();
  assert.equal((await switching).ok, false);
  assert.deepEqual(h.record, before);
  assert.equal(h.context.runtimeMetadataWriter.pending(h.sess.convId), false);
  assert.equal(h.context.prespawnSession({ convId: h.sess.convId }), null);
  assert.equal(h.context.runLiveTurn({ convId: h.sess.convId }).code, 'MODEL_CLOSE_UNCONFIRMED');
  h.sess.child.kill = async () => ({ stopConfirmed: true });
  assert.equal((await h.run()).resumeOnNextTurn, true);
  assert.equal(h.record.sessionId, before.sessionId);
});

test('switching to Mify MiMo preserves running agent, command, and monitor work', async t => {
  for (const job of [{ asyncAgentTracker: { size: 1 } }, { backgroundTaskTracker: { size: 1 } },
    { monitorPresentation: { turn: { status: 'running' } } }]) await t.test(Object.keys(job)[0], async () => {
    const h = mifyHistory(), before = h.record;
    Object.assign(h.sess, job);
    assert.equal((await h.run()).busy, true);
    assert.equal(h.sess.dead, false);
    assert.deepEqual(h.calls, []);
    assert.deepEqual(h.record, before);
  });
  const h = mifyHistory();
  h.sess.child.setModel = async model => {
    h.calls.push(['model', model]);
    h.sess.backgroundTaskTracker = { size: 1 };
  };
  assert.equal((await h.run()).busy, true);
  assert.deepEqual(h.calls, [['model', mimo], ['model', kimi]]);
  assert.equal(h.sess.launchSpec.model, kimi);
});

test('a saved unavailable tier cannot prevent selecting the configured cold destination', async () => {
  const h = mifyHistory('native', { sessionRouteTier: 'sonnet' }), resolve = h.context.providerStore.getChatRuntime;
  h.context.liveSessions.clear();
  h.context.providerStore.getChatRuntime = tier => {
    if (tier === 'sonnet') throw Error('obsolete route');
    return resolve(tier);
  };
  const selected = await h.run({ model: 'haiku' });
  assert.equal(selected.ok, true);
  assert.equal(selected.resumeOnNextTurn, false);
  assert.equal(h.record.model, 'haiku');
});

test('legacy cold histories restore the verified native route or reject conflicting provenance', async t => {
  for (const environment of ['native', 'wsl']) await t.test(environment, async () => {
    const nativeRoute = { providerId: 'fixture', providerRevision: 1, agentEnvironment: environment, routeTier: 'haiku', model: kimi };
    const legacy = { sessionProviderId: null, sessionProviderRevision: null, sessionAgentEnvironment: null,
      sessionRouteTier: null, sessionModel: null,
      sdkSessionContext: { sessionId: 'session-a', agentEnvironment: environment, routing: nativeRoute } };
    for (const header of [{}, { sessionProviderId: 'fixture' }]) {
      const h = mifyHistory(environment, { ...legacy, ...header }), front = ui();
      h.context.liveSessions.clear(); Object.assign(front.conv, h.record);
      front.context.window.api.setClaudeRuntime = (_id, model, effort) => h.run({ model, effort });
      await front.context.selectModelTier(tiers[1]);
      assert.equal(front.conv.sessionId, 'session-a');
      assert.equal(front.context.currentSessionId, 'session-a');
      assert.equal(front.conv.sessionProviderRevision, 1);
      assert.equal(front.conv.sessionAgentEnvironment, environment);
      assert.equal(front.conv.carryContextOnNextTurn, undefined);
      assert.equal(front.conv.sessionModel, 'opus');
      assert.equal(h.record.turns[0].activity[0].toolUseId, 'read-1');
    }
    // History load calls the invalidation IPC before the model menu opens.
    const opened = mifyHistory(environment, legacy), front = ui();
    Object.assign(front.conv, opened.record);
    front.context.agentEnvironment = environment;
    front.context.providerSessionInvalidationVersions = new WeakMap();
    for (const name of ['providerSessionRoute', 'sessionRouteMatchesProvider'])
      vm.runInContext(declaration(main, name), opened.context);
    for (const name of ['conversationSessionMatchesRoute', 'applyConversationSessionState', 'invalidateConversationSessionForProvider'])
      vm.runInContext(declaration(renderer, name), front.context);
    const start = main.indexOf("ipcMain.handle('history:invalidateSessionForProvider'");
    opened.context.ipcMain.handle = (_name, handler) => {
      front.context.window.api.history.invalidateSessionForProvider = (id, routeTier) => handler(null, { id, routeTier });
    };
    vm.runInContext(main.slice(start, main.indexOf('\n});', start) + 4), opened.context);
    await front.context.invalidateConversationSessionForProvider(front.conv, 'haiku');
    assert.equal(front.conv.sessionId, 'session-a');
    assert.equal(front.conv.sessionProviderId, 'fixture');
    assert.equal(front.conv.sessionRouteTier, 'haiku');
    assert.equal(front.conv.sessionAgentEnvironment, environment);
    assert.equal(front.conv.carryContextOnNextTurn, undefined);
    assert.equal(opened.record.turns[0].activity[0].toolUseId, 'read-1');
    for (const conflict of [{ sessionProviderId: 'other' }, { sessionProviderRevision: 5 },
      { sessionAgentEnvironment: environment === 'native' ? 'wsl' : 'native' },
      { sdkSessionContext: { ...legacy.sdkSessionContext, sessionId: 'other-session' } }]) {
      const h = mifyHistory(environment, { ...legacy, ...conflict });
      h.context.liveSessions.clear();
      assert.equal((await h.run()).restartRequired, true);
      assert.equal(h.record.sessionId, null);
      assert.equal(h.record.carryContextOnNextTurn, 'provider');
    }
  });
});

test('real main handler does not turn a model-directory error into a model rejection', async () => {
  const h = backend(); h.sess.child.supportedModels = async () => { throw Error('directory unavailable'); };
  assert.equal((await h.run()).ok, true); assert.deepEqual(h.calls, [['model', remote.value]]);
});

test('real model-switch failures still reach the caller and do not commit new metadata', async () => {
  const h = backend(); h.sess.child.setModel = async () => { throw Error('gateway rejected configured model'); };
  const result = await h.run();
  assert.equal(result.ok, false); assert.match(result.message, /gateway rejected/);
  assert.equal(h.sess.launchSpec.model, h.routes[0].modelId);
});

test('failed effort update restores the actual model and allows retry on the same session', async () => {
  const h = backend(), prior = h.record;
  let actual = h.sess.launchSpec.model;
  h.sess.child.setModel = async value => { actual = value; h.calls.push(value); };
  h.sess.child.applyFlagSettings = async () => { throw Error('effort rejected'); };
  const result = await h.run({ effort: 'high' });
  assert.equal(result.ok, false);
  assert.deepEqual(h.calls, [remote.value, h.routes[0].modelId]);
  assert.equal(actual, h.sess.launchSpec.model);
  assert.deepEqual(h.record, prior);
  assert.equal(h.context.liveSessions.get(h.sess.convId), h.sess);
  assert.equal((await h.run()).applied, true);
  assert.equal(actual, remote.value);
});

test('failed rollback or timed-out control discards the uncertain Query before the next send', async t => {
  for (const failure of ['rollback', 'timeout']) await t.test(failure, async () => {
    const h = backend(), prior = h.record;
    h.sess.child.setModel = async model => {
      if (failure === 'timeout') throw Object.assign(Error('set model timed out'), { code: 'LIVE_CONTROL_TIMEOUT' });
      if (model === h.routes[0].modelId) throw Error('rollback rejected');
    };
    h.sess.child.applyFlagSettings = async () => { throw Error('effort rejected'); };
    assert.equal((await h.run({ effort: 'high' })).ok, false);
    assert.deepEqual(h.record, prior);
    assert.equal(h.context.liveSessions.has(h.sess.convId), false);
    assert.equal((await h.run()).deferred, true);
  });
});

test('a change to the conversation while effort is applying restores both controls without a second selection', async () => {
  const h = backend(), base = h.sess.launchSpec.model;
  let actualModel = base, actualEffort = null;
  h.sess.child.setModel = async value => { actualModel = value; };
  h.sess.child.applyFlagSettings = async value => {
    actualEffort = value.effortLevel;
    if (actualEffort === 'high') h.appendTurn({ runId: 'next-run', ts: 'next-turn' });
  };
  assert.equal((await h.run({ effort: 'high' })).stale, true);
  assert.equal(actualModel, base);
  assert.equal(actualEffort, null);
  assert.equal(h.sess.launchSpec.model, base);
  assert.equal(h.record.model, 'haiku');
  assert.equal(h.record.turns.length, 1);
});

test('real main handler rejects an unconfigured target tier and a busy session', async () => {
  const h = backend();
  assert.equal((await h.run({ model: 'sonnet' })).ok, false); assert.deepEqual(h.calls, []);
  h.sess.busy = true; assert.equal((await h.run()).busy, true); assert.deepEqual(h.calls, []);
});

test('same custom model may change effort without requiring its presence in SDK directory', async () => {
  const h = backend(); h.sess.launchSpec.model = remote.value;
  assert.equal((await h.run({ effort: 'high' })).ok, true);
  assert.deepEqual(h.calls, [['effort', { effortLevel: 'high' }]]);
});

test('exact model effort restrictions remain enforced by the real handler', async () => {
  const h = backend(); h.sess.child.supportedModels = async () => [remote];
  const result = await h.run({ effort: 'max' });
  assert.equal(result.ok, false); assert.match(result.message, /不支持 max/); assert.deepEqual(h.calls, []);
});

test('cross-provider switches still recycle the old session and defer using a fresh route', async () => {
  const h = backend(); h.routes[1].providerId = 'other';
  const result = await h.run();
  assert.equal(result.ok, true); assert.equal(result.restartRequired, true); assert.equal(result.applied, false);
  assert.equal(result.providerId, 'other'); assert.equal(h.context.liveTombstones.has(h.sess.convId), false);
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0][0], 'kill');
});

test('changed same-provider selectable routes require a new Query even at the same provider revision', async () => {
  const h = backend(), getRuntime = h.context.providerStore.getChatRuntime;
  h.sess.launchSpec.modelRoutingRevision = 'old';
  h.context.providerStore.getChatRuntime = tier => ({ ...getRuntime(tier), modelRoutingRevision: 'updated' });
  assert.equal((await h.run()).restartRequired, true);
  assert.deepEqual(h.calls.map(call => call[0]), ['kill']);
});

test('no live session uses the same configured target while an old instance cannot win a capability-read race', async () => {
  const h = backend(); h.context.liveSessions.clear();
  const result = await h.run(); assert.equal(result.deferred, true); assert.equal(result.model, remote.value);
  assert.equal(h.context.liveTombstones.size, 0); assert.deepEqual(h.calls, []);
  h.context.liveSessions.set(h.sess.convId, h.sess);
  h.sess.child.supportedModels = async () => { h.context.liveSessions.set(h.sess.convId, { dead: false }); return [sdkAlias]; };
  assert.equal((await h.run()).ok, false); assert.deepEqual(h.calls, []);
});

test('queued return to the original model reapplies it after an obsolete SDK mutation finishes', async () => {
  const h = backend(), entered = deferred(), release = deferred();
  const original = h.sess.launchSpec.model;
  let actualModel = original;
  h.sess.child.setModel = async value => {
    h.calls.push(['model', value]);
    if (h.calls.length === 1) { entered.resolve(); await release.promise; }
    actualModel = value;
  };
  const oldSelection = h.run({ model: 'opus' });
  await entered.promise;
  const latestSelection = h.run({ model: 'haiku' });
  assert.deepEqual(h.calls, [['model', remote.value]]);
  release.resolve();
  assert.equal((await oldSelection).stale, true);
  assert.equal((await latestSelection).applied, true);
  assert.deepEqual(h.calls, [['model', remote.value], ['model', original]]);
  assert.equal(actualModel, original);
  assert.equal(h.sess.launchSpec.model, original);
  assert.equal(h.record.model, 'haiku');
  assert.equal(h.record.updatedAt, '2026-09-28T07:00:00.000Z');
});

test('queued return to default effort reapplies it after an obsolete SDK flag mutation finishes', async () => {
  const h = backend(), entered = deferred(), release = deferred();
  h.sess.launchSpec.model = remote.value;
  let actualEffort = null;
  h.sess.child.applyFlagSettings = async value => {
    h.calls.push(['effort', clone(value)]);
    if (h.calls.length === 1) { entered.resolve(); await release.promise; }
    actualEffort = value.effortLevel;
  };
  const oldSelection = h.run({ effort: 'high' });
  await entered.promise;
  const latestSelection = h.run({ effort: null });
  assert.deepEqual(h.calls, [['effort', { effortLevel: 'high' }]]);
  release.resolve();
  assert.equal((await oldSelection).stale, true);
  assert.equal((await latestSelection).applied, true);
  assert.deepEqual(h.calls, [['effort', { effortLevel: 'high' }], ['effort', { effortLevel: null }]]);
  assert.equal(actualEffort, null);
  assert.equal(h.sess.launchSpec.effort, null);
  assert.equal(h.record.effort, null);
  assert.equal(h.record.updatedAt, '2026-09-28T07:00:00.000Z');
});
