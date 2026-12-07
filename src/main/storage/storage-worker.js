'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { parentPort, workerData } = require('node:worker_threads');

const { input, readCache } = workerData;
const userDataDir = readCache ? workerData.userDataDir : input.userDataDir;
const cacheFile = path.join(userDataDir, 'storage-usage-v1.json');

// Display metadata is optional. Reading it must not rebuild indexes, hydrate
// conversations or follow a link outside the application's data directory.
async function readLocalJson(file, maxBytes) {
  try {
    const root = await fs.realpath(userDataDir);
    const expected = path.join(root, path.relative(userDataDir, file));
    if (path.relative(await fs.realpath(file), expected) !== '') return null;
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (_) { return null; }
}

function validSnapshot(snapshot) {
  const validTotal = item => Number.isSafeInteger(item?.bytes) && item.bytes >= 0
    && Number.isSafeInteger(item.files) && item.files >= 0;
  const validRow = row => row && typeof row.path === 'string' && path.isAbsolute(row.path)
    && validTotal(row);
  return validTotal(snapshot) && !snapshot.provisional && !snapshot.projectOutputs?.pending
    && typeof snapshot.generatedAt === 'string' && Number.isFinite(Date.parse(snapshot.generatedAt)) && Array.isArray(snapshot.issues)
    && Array.isArray(snapshot.locations) && snapshot.locations.every(validRow)
    && Array.isArray(snapshot.categories) && snapshot.categories.every(category => typeof category?.id === 'string'
      && validTotal(category) && Array.isArray(category.entries) && category.entries.every(validRow))
    && validTotal(snapshot.projectOutputs) && Array.isArray(snapshot.projectOutputs.entries) && snapshot.projectOutputs.entries.every(validRow);
}

async function restore() {
  const cached = await readLocalJson(cacheFile, require('node:buffer').constants.MAX_STRING_LENGTH);
  const valid = cached?.version === 1 && cached.userDataDir === userDataDir && validSnapshot(cached.snapshot);
  parentPort.postMessage({ type: 'restored', snapshot: valid ? cached.snapshot : null });
}

async function scan() {
  const { scanStorage } = require('./storage-scan');
  const { scanProjectOutputs } = require('./project-outputs');
  let lastUpdate = 0;
  function report(progress, force = false) {
    const now = Date.now();
    if (force || now - lastUpdate >= 300) {
      lastUpdate = now;
      parentPort.postMessage({ type: 'progress', progress });
    }
  }
  const hardlinks = new Set();
  const managed = await scanStorage(input, { hardlinks, onProgress: value => report({ ...value, phase: 'managed' }) });
  const progress = { phase: 'projects', bytes: managed.bytes, files: managed.files };
  report(progress, true);
  if (input.registryIssue) {
    managed.issues.push(input.registryIssue);
    managed.issueCount++;
    managed.partial = true;
  }
  const index = await readLocalJson(path.join(userDataDir, 'history', 'index.json'), 64 * 1024 * 1024);
  const conversationTitles = Object.create(null), conversationKinds = Object.create(null);
  if (Array.isArray(index?.items)) for (const row of index.items) {
    if (typeof row?.id !== 'string') continue;
    if (typeof row.title === 'string') conversationTitles[row.id] = row.title;
    if (typeof row.kind === 'string') conversationKinds[row.id] = row.kind;
  }
  const base = { ...managed, conversationTitles, conversationKinds, generatedAt: new Date().toISOString() };
  const empty = { bytes: 0, files: 0, entries: [], partial: false, issues: [] };
  parentPort.postMessage({ type: 'managed', snapshot: {
    ...base, provisional: true, projectOutputs: { ...empty, pending: true },
  } });
  let projectOutputs;
  try {
    projectOutputs = await scanProjectOutputs({ ...input, managedRoots: managed.locations.map(row => row.path) },
      { hardlinks, onProgress: value => report({ ...progress, label: value?.label }) });
  } catch (error) {
    projectOutputs = { ...empty, partial: true, issues: [{ path: path.join(input.userDataDir, 'history'), code: error.code || 'READ_FAILED' }] };
  }
  if (input.registryIssue) {
    projectOutputs.issues.push(input.registryIssue);
    projectOutputs.partial = true;
  }
  const snapshot = { ...base, projectOutputs, generatedAt: new Date().toISOString() };
  const temp = cacheFile + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temp, JSON.stringify({ version: 1, userDataDir: input.userDataDir, snapshot }), { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, cacheFile);
  } catch (_) {
    // Read-only profiles can still display the current scan.
    await fs.unlink(temp).catch(() => {});
  }
  parentPort.postMessage({ type: 'ready', snapshot });
}

(readCache ? restore() : scan()).catch(error => { throw error; });
