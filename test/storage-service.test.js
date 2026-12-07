'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { StorageService, registerStorageIpc } = require('../src/main/storage/storage-service');

test('overlapping refreshes during restore start one scan and reopening never restarts it', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const workers = [], changes = [];
  class FakeWorker extends EventEmitter {
    constructor() { super(); workers.push(this); }
    terminate() {}
  }
  const service = new StorageService({
    userDataDir: path.resolve('fixture'), getInput: () => ({}), WorkerClass: FakeWorker,
    onChanged: state => changes.push(state),
  });
  t.after(() => service.close());
  const snapshot = { categories: [], locations: [], projectOutputs: { entries: [] } };
  assert.equal(service.get().status, 'loading');
  service.get();
  service.get(true);
  service.get(true);
  assert.equal(workers.length, 1);
  workers[0].emit('message', { type: 'restored', snapshot });
  workers[0].emit('exit', 0);
  assert.equal(workers.length, 2);
  assert.equal(service.get(true).status, 'scanning');
  workers[1].emit('message', { type: 'progress', progress: { bytes: 12 } });
  assert.equal(Object.hasOwn(changes.at(-1), 'snapshot'), false);
  workers[1].emit('message', { type: 'managed', snapshot: { ...snapshot, provisional: true } });
  assert.equal(service.get().snapshot, snapshot);
  workers[1].emit('exit', 1);
  now += 7 * 86400000;
  assert.equal(service.get().status, 'error');
  assert.equal(workers.length, 2);
  assert.equal(service.get(true).snapshot, snapshot);
  workers[2].emit('message', { type: 'ready', snapshot });
  workers[1].emit('error', Error('late'));
  now += 7 * 86400000;
  assert.equal(service.get().status, 'ready');
  assert.equal(workers.length, 3);
  assert.deepEqual(changes.map(s => s.revision), changes.map((s, i) => i + 1));
});

test('storage IPC accepts only the main settings document and its top frame', () => {
  const handlers = new Map(), frame = {}, contents = {
    mainFrame: frame, getURL: () => 'https://fixture.invalid/', isDestroyed: () => false,
  };
  const entryFile = path.resolve('renderer/index.html');
  const service = registerStorageIpc({
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, shell: {}, entryFile, userDataDir: path.resolve('fixture'),
    getWindow: () => ({ isDestroyed: () => false, webContents: contents }), getInput: () => assert.fail(),
  });
  const get = handlers.get('storage:get');
  assert.throws(() => get({ sender: contents, senderFrame: frame }), /此窗口/);
  contents.getURL = () => require('node:url').pathToFileURL(entryFile).href;
  frame.url = contents.getURL();
  assert.throws(() => get({ sender: contents, senderFrame: {} }), /此窗口/);
  assert.throws(() => get({ sender: {}, senderFrame: frame }), /此窗口/);
  service.close();
  assert.equal(get({ sender: contents, senderFrame: frame }).status, 'idle');
});

async function temporaryProfile(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-storage-service-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function startService(t, userDataDir) {
  const seen = [];
  let settle;
  let inputReads = 0;
  const service = new StorageService({
    userDataDir,
    getInput() { inputReads++; return { userDataDir, locations: [], extraRoots: [] }; },
    onChanged(state) {
      seen.push(state);
      if (state.status === 'ready' || state.status === 'error') settle(state);
    },
  });
  t.after(() => service.close());
  return {
    service, seen,
    get inputReads() { return inputReads; },
    async read(force = false) {
      const done = new Promise(resolve => { settle = resolve; });
      let state = service.get(force);
      if (state.status !== 'ready' && state.status !== 'error') state = await done;
      assert.equal(state.status, 'ready', state.error);
      return state.snapshot;
    },
  };
}

test('a new profile scans once and restores that result across restarts until manually refreshed', { timeout: 30000 }, async t => {
  const userDataDir = await temporaryProfile(t);
  const sdkDir = path.join(userDataDir, 'sdk-runtime', 'tmp');
  await fs.mkdir(sdkDir, { recursive: true });
  await fs.writeFile(path.join(sdkDir, 'scratch.bin'), Buffer.alloc(83));
  await fs.mkdir(path.join(userDataDir, 'history'));
  await fs.writeFile(path.join(userDataDir, 'history', 'index.json'), JSON.stringify({ items: [{ id: 'a', title: '标题' }] }));
  const first = startService(t, userDataDir);
  const result = await first.read();
  assert.equal(first.inputReads, 1);
  assert.equal(result.conversationTitles.a, '标题');
  assert.equal(result.categories.find(c => c.id === 'sdk').bytes, 83);
  assert.equal(result.projectOutputs.bytes, 0);
  assert(first.seen.some(state => state.snapshot?.provisional));
  assert.equal(result.bytes, result.categories.reduce((s, c) => s + c.bytes, 0));
  await first.service.close();
  await fs.writeFile(path.join(sdkDir, 'new.bin'), Buffer.alloc(50));
  // Version 1 already stored completed scans with coverage warnings. They do
  // not expire, and incomplete coverage is distinct from a scan in progress.
  const cacheFile = path.join(userDataDir, 'storage-usage-v1.json');
  const saved = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
  saved.snapshot.generatedAt = '2025-01-01T00:00:00.000Z';
  saved.snapshot.partial = true;
  saved.snapshot.issues = [{ path: path.join(userDataDir, 'offline'), code: 'ENOENT' }];
  saved.snapshot.issueCount = 1;
  await fs.writeFile(cacheFile, JSON.stringify(saved));

  const second = startService(t, userDataDir);
  assert.deepEqual(await second.read(), saved.snapshot);
  assert.deepEqual(await second.read(), saved.snapshot);
  assert.equal(second.inputReads, 0);
  assert(!second.seen.some(state => state.status === 'scanning' || state.progress || state.snapshot?.provisional));
  const opened = [];
  const shell = { openPath: async dir => { opened.push(dir); return ''; } };
  assert.equal((await second.service.openLocation({ path: path.dirname(userDataDir) }, shell)).ok, false);
  const measuredDirectory = result.categories.find(category => category.id === 'sdk').entries[0].path;
  assert.equal((await second.service.openLocation({ path: measuredDirectory }, shell)).ok, true);
  assert.deepEqual(opened, [await fs.realpath(sdkDir)]);
  const refreshed = await second.read(true);
  assert.equal(refreshed.categories.find(c => c.id === 'sdk').bytes, 133);
  assert.equal(second.inputReads, 1);
  assert.deepEqual(await second.read(), refreshed);
  assert.equal(second.inputReads, 1);
});

test('a corrupt or incomplete disk cache falls back to the first scan', { timeout: 30000 }, async t => {
  const totals = { bytes: 0, files: 0 };
  const outputs = { ...totals, entries: [], issues: [] };
  const completed = { ...totals, generatedAt: '2025-01-01T00:00:00Z', categories: [], locations: [], issues: [], projectOutputs: outputs };
  const cases = [
    ['corrupt JSON', null],
    ['missing snapshot fields', {}],
    ['provisional snapshot', { ...completed, provisional: true }],
    ['pending project outputs', { ...completed, projectOutputs: { ...outputs, pending: true } }],
  ];
  for (const [kind, snapshot] of cases) {
    await t.test(kind, async t => {
      const userDataDir = await temporaryProfile(t);
      const contents = snapshot ? JSON.stringify({ version: 1, userDataDir, snapshot }) : '{';
      await fs.writeFile(path.join(userDataDir, 'storage-usage-v1.json'), contents);
      await fs.writeFile(path.join(userDataDir, 'example.txt'), 'example');
      const run = startService(t, userDataDir);
      const result = await run.read();
      assert.equal(run.inputReads, 1);
      assert(result.bytes >= 7);
      assert(run.seen.some(state => state.status === 'scanning'));
    });
  }
});
