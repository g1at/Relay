'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Worker } = require('node:worker_threads');
const { resourcePath, unpackedPath } = require('../app/paths');

// Restore the saved snapshot on first access. A scan runs on a cache miss or an
// explicit refresh. Progress notifications omit the snapshot to avoid copying it.
class StorageService {
  constructor({ userDataDir, getInput, onChanged = () => {}, WorkerClass = Worker }) {
    this.userDataDir = userDataDir;
    this.getInput = getInput;
    this.onChanged = onChanged;
    this.WorkerClass = WorkerClass;
    this.worker = null;
    this.closed = false;
    this.refreshAfterLoad = false;
    this.state = { revision: 0, status: 'idle', progress: null, snapshot: null, error: null };
    this.targets = new Set();
  }

  update(patch) {
    this.state = { ...this.state, ...patch, revision: this.state.revision + 1 };
    if (Object.hasOwn(patch, 'snapshot')) this.onChanged(this.state);
    else {
      const { snapshot, ...notification } = this.state;
      this.onChanged(notification);
    }
  }

  setSnapshot(snapshot, status) {
    const targets = new Set();
    const add = row => { if (typeof row?.path === 'string' && path.isAbsolute(row.path)) targets.add(row.path); };
    snapshot.locations.forEach(add);
    for (const category of snapshot.categories) category.entries.forEach(add);
    snapshot.projectOutputs.entries.forEach(add);
    this.targets = targets;
    this.update({ snapshot, status, ...(status === 'ready' ? { progress: null } : {}) });
  }

  get(force = false) {
    if (this.closed) return this.state;
    if (this.worker) {
      if (force && this.state.status === 'loading') this.refreshAfterLoad = true;
      return this.state;
    }
    if (!force && this.state.status !== 'idle') return this.state;
    const readCache = !force;
    this.update({ status: readCache ? 'loading' : 'scanning',
      progress: readCache ? null : { phase: 'managed', bytes: 0, files: 0 }, error: null });
    const fail = message => {
      this.refreshAfterLoad = false;
      this.update({ status: 'error', progress: null, error: message || '统计中断，请重新统计。' });
    };
    try {
      const worker = new this.WorkerClass(unpackedPath('src', 'main', 'storage', 'storage-worker.js'), {
        workerData: readCache ? { readCache: true, userDataDir: this.userDataDir } : { input: this.getInput(this.userDataDir) },
      });
      this.worker = worker;
      worker.on('message', event => {
        if (this.worker !== worker) return;
        if (event.type === 'restored') {
          this.worker = null;
          const refresh = this.refreshAfterLoad || !event.snapshot;
          this.refreshAfterLoad = false;
          if (event.snapshot) this.setSnapshot(event.snapshot, refresh ? 'scanning' : 'ready');
          if (refresh) this.get(true);
        } else if (event.type === 'progress') this.update({ progress: event.progress });
        else if (event.type === 'managed') {
          // A refresh keeps the previous complete result available until its replacement is ready.
          if (!this.state.snapshot || this.state.snapshot.provisional) this.setSnapshot(event.snapshot, 'scanning');
        } else if (event.type === 'ready') {
          this.worker = null;
          this.setSnapshot(event.snapshot, 'ready');
        }
      });
      worker.once('error', error => {
        if (this.worker !== worker) return;
        this.worker = null;
        fail(error.message);
      });
      worker.once('exit', () => {
        if (this.worker !== worker) return;
        this.worker = null;
        fail();
      });
    } catch (error) { fail(error.message); }
    return this.state;
  }

  async openLocation(input, shell) {
    const target = input?.path;
    if (typeof target !== 'string' || !this.targets.has(target)) return { ok: false, error: '请从存储明细中选择位置。' };
    try {
      const real = await fs.realpath(target);
      const stat = await fs.lstat(target);
      if (stat.isSymbolicLink() || path.relative(real, target) !== '' || !this.targets.has(target)) {
        return { ok: false, error: '位置已变更，请重新统计。' };
      }
      if (stat.isDirectory()) {
        const error = await shell.openPath(real);
        if (error) return { ok: false, error };
      } else if (stat.isFile()) shell.showItemInFolder(real);
      else return { ok: false, error: '无法定位此文件。' };
      return { ok: true };
    } catch (_) { return { ok: false, error: '位置不存在或暂时无法访问。' }; }
  }

  close() {
    this.closed = true;
    const worker = this.worker;
    this.worker = null;
    return worker?.terminate();
  }
}

function registerStorageIpc({ ipcMain, shell, getWindow, userDataDir, getInput, entryFile = resourcePath('renderer', 'index.html') }) {
  const expected = pathToFileURL(entryFile).href;
  const mainContents = () => {
    const win = getWindow();
    if (!win || win.isDestroyed()) return null;
    const contents = win.webContents;
    return !contents.isDestroyed() && contents.mainFrame?.url?.split(/[?#]/)[0] === expected
      && contents.getURL().split(/[?#]/)[0] === expected ? contents : null;
  };
  const service = new StorageService({ userDataDir, getInput, onChanged: update => {
    mainContents()?.send('storage:changed', update);
  } });
  for (const [channel, run] of [
    ['storage:get', () => service.get()],
    ['storage:refresh', () => service.get(true)],
    ['storage:openLocation', input => service.openLocation(input, shell)],
  ]) {
    ipcMain.handle(channel, (event, input) => {
      const contents = mainContents();
      if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame) {
        throw new Error('此窗口不能访问存储设置。');
      }
      return run(input);
    });
  }
  return service;
}

module.exports = { StorageService, registerStorageIpc };
