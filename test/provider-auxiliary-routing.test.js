'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ProviderStore } = require('../src/main/providers/provider-store');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-provider-auxiliary-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let id = 0;
  const store = new ProviderStore({ userDataDir: directory, randomId: () => `fixture-${++id}`,
    safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() },
    logger: { log() {}, warn() {} } });
  const primary = store.createProfile({ name: 'Primary', baseUrl: 'https://primary.invalid/anthropic',
    apiKey: 'synthetic-primary-key', authMode: 'api-key',
    models: { haiku: 'unused-fast-model', sonnet: 'primary-think-model', opus: 'primary-expert-model' },
    routeTiers: ['sonnet', 'opus'], claimUnassignedRoutes: false }).profile;
  const addFast = (overrides = {}) => store.createProfile({ name: 'Fast', baseUrl: 'https://fast.invalid/anthropic',
    apiKey: 'synthetic-fast-token', authMode: 'auth-token', models: { haiku: 'global-fast-model' },
    routeTiers: ['haiku'], claimUnassignedRoutes: false, ...overrides }).profile;
  return { store, primary, addFast };
}

function assertPrimaryAliases(runtime) {
  for (const tier of ['OPUS', 'SONNET', 'HAIKU']) assert.equal(runtime.env[`ANTHROPIC_DEFAULT_${tier}_MODEL`], runtime.modelId);
}

test('auxiliary requests use the global fast model and its complete connection, including direct profile runtimes', t => {
  const { store, primary, addFast } = fixture(t), fast = addFast();
  for (const runtime of [store.getChatRuntime('sonnet'), store.getRuntime(primary.id, 'opus'), store.getActiveRuntime()]) {
    assert.equal(runtime.id, primary.id);
    assert.equal(runtime.env.ANTHROPIC_API_KEY, 'synthetic-primary-key');
    assert.equal(runtime.env.ANTHROPIC_AUTH_TOKEN, undefined);
    assertPrimaryAliases(runtime);
    assert.deepEqual(runtime.auxiliaryRuntime, { id: fast.id, revision: fast.revision, modelId: 'global-fast-model',
      env: { ANTHROPIC_AUTH_TOKEN: 'synthetic-fast-token', ANTHROPIC_BASE_URL: 'https://fast.invalid/anthropic' } });
  }
  const fastRuntime = store.getChatRuntime('haiku');
  assert.equal(fastRuntime.auxiliaryRuntime.id, fastRuntime.id);
  assert.equal(fastRuntime.auxiliaryRuntime.modelId, fastRuntime.modelId);
  assert.equal(Object.hasOwn(fastRuntime.auxiliaryRuntime, 'auxiliaryRuntime'), false);
});

test('auxiliary model comes from the authoritative route even when an old profile field differs', t => {
  const { store, addFast } = fixture(t), fast = addFast();
  const state = store.readState();
  state.chatRoutes.haiku.modelId = 'fast-route-model';
  store.writeState(state);
  assert.equal(store.getChatRuntime('sonnet').auxiliaryRuntime.modelId, 'fast-route-model');
  assert.equal(store.getProfile(fast.id).models.haiku, 'global-fast-model');
});

test('switchable models come only from assigned chat routes on the same provider', t => {
  const { store, primary, addFast } = fixture(t), fast = addFast();
  const mimo = 'xiaomi/mimo-v2.6-pro[1m]', kimi = 'moonshot/kimi-k3.1-pro[1m]';
  const state = store.readState();
  state.chatRoutes.sonnet.modelId = kimi;
  state.chatRoutes.opus.modelId = mimo;
  store.writeState(state);
  const first = store.getChatRuntime('sonnet');
  assert.deepEqual(first.selectableModelIds, [kimi, mimo]);
  assert.deepEqual(store.getRuntime(primary.id, 'opus').selectableModelIds, [kimi, mimo]);
  assert.equal(first.modelRoutingRevision, store.getChatRuntime('opus').modelRoutingRevision);
  assert.deepEqual(store.getChatRuntime('haiku').selectableModelIds, ['global-fast-model']);
  assert.equal(first.auxiliaryRuntime.id, fast.id);
  assert.equal(first.auxiliaryFollowsPrimary, false);

  state.chatRoutes.opus.modelId = kimi;
  store.writeState(state);
  const deduped = store.getChatRuntime('sonnet');
  assert.deepEqual(deduped.selectableModelIds, [kimi]);
  assert.equal(deduped.revision, first.revision);
  assert.notEqual(deduped.routeRevision, first.routeRevision);
  assert.notEqual(deduped.modelRoutingRevision, first.modelRoutingRevision);
});

test('missing or unusable fast routes fall back to the current model and connection', async t => {
  for (const reason of ['unassigned', 'disabled', 'missing-credential', 'empty-credential', 'missing-provider', 'empty-model']) {
    await t.test(reason, t => {
      const { store, primary, addFast } = fixture(t);
      if (reason !== 'unassigned') {
        const fast = addFast();
        const state = store.readState(), profile = state.profiles.find(item => item.id === fast.id);
        if (reason === 'disabled') profile.enabled = false;
        if (reason === 'missing-credential') store.vault.delete(profile.credentialRef);
        if (reason === 'empty-credential') {
          const secrets = store.vault.readState();
          secrets.records[profile.credentialRef].value = Buffer.from('   ').toString('base64');
          store.vault.writeState(secrets);
        }
        if (reason === 'missing-provider') state.profiles = state.profiles.filter(item => item.id !== fast.id);
        if (reason === 'empty-model') { state.chatRoutes.haiku.modelId = ''; profile.models.haiku = ''; }
        store.writeState(state);
      }
      const runtime = store.getChatRuntime('sonnet');
      assertPrimaryAliases(runtime);
      assert.equal(runtime.auxiliaryFollowsPrimary, true);
      assert.equal(store.getChatRuntime('opus').modelRoutingRevision, runtime.modelRoutingRevision);
      assert.deepEqual(runtime.auxiliaryRuntime, { id: primary.id, revision: primary.revision, modelId: 'primary-think-model',
        env: { ANTHROPIC_API_KEY: 'synthetic-primary-key', ANTHROPIC_BASE_URL: 'https://primary.invalid/anthropic' } });
      assert.equal(store.getRuntime(primary.id, 'opus').auxiliaryRuntime.modelId, 'primary-expert-model');
    });
  }
});

test('auxiliary route changes invalidate runtime signatures without changing the primary provider revision', t => {
  const { store, primary, addFast } = fixture(t), fast = addFast();
  const initial = store.getChatRuntime('sonnet');
  store.updateProfile(fast.id, { models: { haiku: 'global-fast-v2' } });
  const modelChanged = store.getChatRuntime('sonnet');
  store.updateProfile(fast.id, { apiKey: 'synthetic-fast-replacement', baseUrl: 'https://fast-v2.invalid/anthropic' });
  const credentialChanged = store.getChatRuntime('sonnet');
  const replacement = addFast({ name: 'Other fast', apiKey: 'synthetic-other-key', authMode: 'api-key' });
  const routeChanged = store.getChatRuntime('sonnet');
  assert.equal(routeChanged.auxiliaryRuntime.id, replacement.id);
  assert.equal(routeChanged.auxiliaryRuntime.env.ANTHROPIC_API_KEY, 'synthetic-other-key');
  assert.equal(routeChanged.auxiliaryRuntime.env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(new Set([initial, modelChanged, credentialChanged, routeChanged].map(runtime => runtime.routeRevision)).size, 4);
  for (const runtime of [initial, modelChanged, credentialChanged, routeChanged]) {
    assert.equal(runtime.revision, primary.revision);
    assert.equal(runtime.routeRevision.includes('synthetic-'), false);
  }
  assert.equal(initial.auxiliaryRuntime.env.ANTHROPIC_AUTH_TOKEN, 'synthetic-fast-token', 'Existing snapshots retain their own connection');
});

test('auxiliary credentials stay out of public provider views and runtime snapshots are independent', t => {
  const { store, addFast } = fixture(t); addFast();
  const runtime = store.getChatRuntime('sonnet');
  runtime.auxiliaryRuntime.env.ANTHROPIC_AUTH_TOKEN = 'changed-in-caller';
  assert.equal(store.getChatRuntime('sonnet').auxiliaryRuntime.env.ANTHROPIC_AUTH_TOKEN, 'synthetic-fast-token');
  const views = JSON.stringify([store.listProfiles(), store.getRoutingView(), store.getSettingsView()]);
  assert.equal(views.includes('auxiliaryRuntime'), false);
  assert.equal(views.includes('synthetic-primary-key'), false);
  assert.equal(views.includes('synthetic-fast-token'), false);
  assert.equal(fs.readFileSync(store.paths().profiles, 'utf8').includes('auxiliaryRuntime'), false);
  const profile = store.readState().profiles.find(item => item.id === runtime.id);
  assert.equal(store.runtimeForProfile(profile, 'sonnet').auxiliaryRuntime.id, runtime.id, 'A private call without state falls back without reloading or recursion');
});
