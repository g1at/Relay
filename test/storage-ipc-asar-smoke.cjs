'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');
const asar = require('@electron/asar');
const mm = require('minimatch');
const matches = typeof mm === 'function' ? mm : mm.minimatch;
const root = path.resolve(__dirname, '..');
const out = path.join(root, '.codex-tmp', 'storage-ipc-asar');
fs.mkdirSync(out, { recursive: true });
const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(out, 'run-')));
app.setPath('userData', path.join(dir, 'profile'));
app.commandLine.appendSwitch('disable-gpu');
const timeout = setTimeout(() => { console.error('Storage IPC smoke timed out'); app.exit(1); }, 45000);

async function run() {
  const archive = path.join(dir, 'app.asar');
  const entryFile = path.join(dir, 'index.html');
  fs.writeFileSync(entryFile, '<!doctype html><title>Local storage fixture</title>');
  const files = [
    'preload.js', 'src/main/app/paths.js', 'src/main/app/history-record.js', 'src/main/app/history-json-bytes.js', 'renderer/task-continuity.js',
    'src/main/projects/workspace-identity.js', 'src/main/projects/owned-directory-cleanup.js',
    ...fs.readdirSync(path.join(root, 'src/main/storage')).filter(f => f.endsWith('.js')).map(f => 'src/main/storage/' + f),
  ];
  const directories = new Set();
  for (const file of files) for (let parent = path.posix.dirname(file); parent !== '.'; parent = path.posix.dirname(parent)) directories.add(parent);
  const rules = require('../package.json').build.asarUnpack;
  await asar.createPackageFromStreams(archive, [
    ...[...directories].sort().map(dir => ({ path: dir, type: 'directory', unpacked: false })),
    ...files.map(file => ({ path: file, type: 'file', unpacked: rules.some(rule => matches(file, rule)),
      stat: fs.statSync(path.join(root, file)), streamGenerator: () => fs.createReadStream(path.join(root, file)) })),
  ]);
  const data = path.join(dir, 'relay-data');
  fs.mkdirSync(path.join(data, 'generated_images'), { recursive: true });
  fs.writeFileSync(path.join(data, 'generated_images', 'image.png'), Buffer.alloc(999));
  const cwd = path.join(dir, 'user-project'), conversationId = 'storage-chat';
  fs.mkdirSync(cwd);
  const deliverable = path.join(cwd, 'report.txt');
  fs.writeFileSync(deliverable, 'file');
  fs.writeFileSync(path.join(cwd, 'unrelated.txt'), 'existing project content');
  fs.mkdirSync(path.join(data, 'history'));
  const runId = 'storage-turn', ts = '2026-12-01T00:00:00Z';
  fs.writeFileSync(path.join(data, 'history', conversationId + '.json'), JSON.stringify({
    id: conversationId, turns: [{ runId, ts, deliverables: { version: 1, conversationId, runId, turnTs: ts,
      complete: true, items: [{ path: deliverable, source: 'write-tool' }] } }],
  }));
  const window = new BrowserWindow({ show: false, webPreferences: {
    preload: path.join(archive, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true,
  } });
  let opened = null, revealed = null, scans = 0;
  const service = require(path.join(archive, 'src/main/storage/storage-service')).registerStorageIpc({
    ipcMain, entryFile, userDataDir: data, getWindow: () => window, getInput: () => {
      scans++;
      return { userDataDir: data, locations: [{ conversationId, managed: false, cwd, outputDir: cwd }], extraRoots: [] };
    },
    shell: { openPath: async dir => { opened = dir; return ''; }, showItemInFolder: file => { revealed = file; } },
  });
  try {
    await window.loadFile(entryFile);
    const result = await window.webContents.executeJavaScript(`(async () => {
      const api = window.api.storage;
      const snapshot = await new Promise((resolve, reject) => {
        const off = api.onChanged(state => {
          if (state.status === 'ready') { off(); resolve(state.snapshot); }
          if (state.status === 'error') { off(); reject(Error(state.error)); }
        });
        api.get().catch(reject);
      });
      const output = snapshot.categories.find(c => c.id === 'output');
      const action = await api.openLocation({path:output.entries[0].path});
      const project = snapshot.projectOutputs;
      const reveal = await api.openLocation({path:project.entries[0].path});
      return {bytes:output.bytes,files:snapshot.files,opened:action.ok,project:project.bytes,revealed:reveal.ok};
    })()`);
    assert.deepEqual(result, { bytes: 999, files: 2, opened: true, project: 4, revealed: true });
    assert.equal(opened, fs.realpathSync(path.join(data, 'generated_images')));
    assert.equal(revealed, fs.realpathSync(deliverable));
    assert.equal(scans, 1);
    fs.writeFileSync(path.join(data, 'generated_images', 'image.png'), Buffer.alloc(2048));
    const reopened = await window.webContents.executeJavaScript(`(async () => {
      const first = await window.api.storage.get();
      const second = await window.api.storage.get();
      return [first.status, second.status, first.revision === second.revision,
        second.snapshot.categories.find(c => c.id === 'output').bytes];
    })()`);
    assert.deepEqual(reopened, ['ready', 'ready', true, 999]);
    assert.equal(scans, 1);
    const refreshed = await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const api = window.api.storage;
      const off = api.onChanged(state => {
        if (state.status === 'ready') { off(); resolve(state.snapshot.categories.find(c => c.id === 'output').bytes); }
        if (state.status === 'error') { off(); reject(Error(state.error)); }
      });
      api.refresh().catch(reject);
    })`);
    assert.equal(refreshed, 2048);
    assert.equal(scans, 2);
  } finally {
    await service.close();
    window.destroy();
  }
}

app.whenReady().then(run).then(() => {
  clearTimeout(timeout);
  console.log('Packaged worker, production preload, IPC, cached opens, refresh and reveal passed');
  app.exit(0);
}, error => { console.error(error); app.exit(1); });
