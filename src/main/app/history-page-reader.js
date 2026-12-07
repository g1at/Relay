'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const Record = require('./history-record');
const { unpackPath } = require('./paths');

const indexThreshold = 512 * 1024;
const versionOf = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
const stale = () => Object.assign(new Error('会话历史已变化，请重试'), { code: 'HISTORY_PAGE_CHANGED' });
const invalid = () => new Error('会话历史格式无效');

function pageRange(refs, options = {}) {
  const total = refs.length;
  const limit = Number.isSafeInteger(options.limit) ? Math.max(1, Math.min(64, options.limit)) : 10;
  let start = options.start;
  if (!Number.isSafeInteger(start)) {
    let target = -1;
    if (typeof options.turnId === 'string' && options.turnId) {
      target = refs.findIndex(ref => [ref?.id, ref?.userMessageId, ref?.runId, ref?.ts].includes(options.turnId));
    }
    if (target < 0 && Number.isSafeInteger(options.turnIndex)) target = options.turnIndex;
    start = target >= 0 && target < total ? Math.min(total - limit, target - Math.floor(limit / 2)) : total - limit;
  }
  start = Math.min(total, Math.max(0, start));
  return { start, end: Math.min(total, start + limit), total };
}

function buildIndex(file, version) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(unpackPath(__dirname), 'history-page-index-worker.js'), { workerData: { file, version } });
    worker.once('message', result => result.changed ? reject(stale()) : resolve(result));
    worker.once('error', reject);
    worker.once('exit', () => reject(stale()));
  });
}

function stub(ref) {
  return { ...Record.identity(ref), $historyStub: true, ...(ref.label ? { $historyLabel: ref.label } : {}),
    ...(ref.taskRun ? { taskRun: ref.taskRun } : {}), ...(ref.inputKind === 'resume' ? { inputKind: 'resume' } : {}) };
}

function createHistoryPageReader() {
  // The index contains only offsets, turn identities and short labels. Keep a
  // bounded number across A → B → A. One-shot workers release their raw bytes.
  const indexes = new Map();
  let scanQueue = Promise.resolve();
  async function openDocument(file) {
    const stat = await fs.promises.lstat(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) throw invalid();
    const version = versionOf(stat);
    if (stat.size < indexThreshold) {
      const raw = JSON.parse(await fs.promises.readFile(file, 'utf8'));
      return { raw, version };
    }
    const key = file + '\n' + version;
    let pending = indexes.get(key);
    if (!pending) {
      pending = scanQueue.then(() => buildIndex(file, version));
      scanQueue = pending.then(() => {}, () => {});
      pending.catch(() => { if (indexes.get(key) === pending) indexes.delete(key); });
    }
    indexes.delete(key);
    indexes.set(key, pending);
    if (indexes.size > 8) indexes.delete(indexes.keys().next().value);
    const index = await pending;
    return { raw: { ...index.header, turns: index.refs }, index, version };
  }
  async function readIndexedTurns(file, doc, positions) {
    if (positions.some(i => !Number.isSafeInteger(i) || i < 0 || i >= doc.raw.turns.length)) throw invalid();
    if (!doc.index) return positions.map(i => doc.raw.turns[i]);
    const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      if (versionOf(await handle.stat({ bigint: true })) !== doc.version) throw stale();
      const turns = [];
      for (const index of positions) {
        const [start, end] = doc.index.bounds.subarray(2 * index, 2 * index + 2);
        if (end === undefined || end <= start) throw invalid();
        const buffer = Buffer.allocUnsafe(end - start);
        let filled = 0;
        while (filled < buffer.length) {
          const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, start + filled);
          if (!bytesRead) throw stale();
          filled += bytesRead;
        }
        turns.push(JSON.parse(buffer.toString('utf8')));
      }
      return turns;
    } finally { await handle.close(); }
  }
  async function readPage(file, id, options, forReference = false) {
    const doc = await openDocument(file);
    if (forReference && options.revision && options.revision !== doc.version) throw stale();
    const raw = doc.raw, manifest = Record.isManifest(raw);
    if (manifest) Record.checkManifest(raw);
    const header = manifest ? raw.record : raw;
    if (header.id !== id) throw invalid();
    const refs = raw.turns || [];
    const historyPage = pageRange(refs, options);
    const selected = forReference && options.indexes ? options.indexes : Array.from(
      { length: historyPage.end - historyPage.start }, (_, i) => historyPage.start + i);
    if (selected.some(i => !Number.isSafeInteger(i) || i < 0 || i >= refs.length)) throw invalid();
    if (!forReference && refs.length && selected.at(-1) !== refs.length - 1) selected.push(refs.length - 1);
    const turnRefs = manifest || doc.index || forReference ? refs : refs.map(Record.turnReference);
    const turns = forReference ? [] : turnRefs.map(stub);
    if (manifest && selected.length) {
      Record.checkDirectory(await fs.promises.lstat(Record.partsDir(file)));
      const fromBase = selected.filter(i => !refs[i].blob);
      const missingLabels = [];
      if (!forReference) refs.forEach((ref, i) => {
        if (!ref.blob && !Object.hasOwn(ref, 'label')) missingLabels.push(i);
      });
      if (fromBase.length || missingLabels.length) {
        const baseFile = Record.partFile(file, raw.base);
        const base = await openDocument(baseFile).catch(error => {
          // Labels are optional when every requested body lives in a blob.
          if (fromBase.length) throw error;
          return null;
        });
        if (base && (base.raw.id !== id || !Array.isArray(base.raw.turns))) throw invalid();
        if (fromBase.length) {
          const bodies = await readIndexedTurns(baseFile, base, fromBase.map(i => refs[i].baseIndex));
          fromBase.forEach((i, j) => { turns[i] = Record.observedTurn(bodies[j], refs[i]); });
        }
        // Earlier migrations stored only identities. Recover their labels
        // and task grouping from the baseline index, including on blob-only pages.
        if (base) for (const i of missingLabels) {
          const source = base.raw.turns[refs[i].baseIndex];
          if (turns[i]?.$historyStub && source) {
            Record.observedTurn(source, refs[i]);
            turns[i] = stub(base.index ? source : Record.turnReference(source));
          }
        }
      }
      for (const i of selected) {
        if (!refs[i].blob) continue;
        const part = Record.partFile(file, refs[i].blob);
        const handle = await fs.promises.open(part, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        try {
          if (!(await handle.stat()).isFile()) throw invalid();
          turns[i] = Record.observedTurn(JSON.parse(await handle.readFile('utf8')), refs[i]);
        } finally { await handle.close(); }
      }
    } else if (selected.length) {
      const bodies = await readIndexedTurns(file, doc, selected);
      selected.forEach((i, j) => { turns[i] = bodies[j]; });
    }
    if (versionOf(await fs.promises.stat(file, { bigint: true })) !== doc.version) throw stale();
    return { raw, turnRefs, version: doc.version, record: { ...Record.metadata(header),
      turns: forReference ? selected.map(i => turns[i]) : turns, historyPage } };
  }
  readPage.forget = file => {
    for (const key of indexes.keys()) {
      if (key.startsWith(file + '\n') || key.startsWith(Record.partsDir(file) + path.sep)) indexes.delete(key);
    }
  };
  return readPage;
}

module.exports = { createHistoryPageReader };
