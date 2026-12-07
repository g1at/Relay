'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const TaskContinuity = require('../../../renderer/task-continuity');

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalid = () => Object.assign(new Error('会话历史分片无效'), { code: 'HISTORY_RECORD_INVALID' });
const clone = value => value == null ? value : JSON.parse(JSON.stringify(value));
const identity = turn => ({ runId: turn?.runId, ts: turn?.ts,
  ...(turn?.id ? { id: turn.id } : {}), ...(turn?.userMessageId ? { userMessageId: turn.userMessageId } : {}) });
function turnReference(turn) {
  const fileNames = Array.isArray(turn?.files) ? turn.files.slice(0, 8).map(file => file?.name).filter(Boolean).join('、') : '';
  const text = String(turn?.user || fileNames || '').trim().slice(0, 160).replace(/\s+/g, ' ');
  const taskRun = TaskContinuity.normalize(turn?.taskRun);
  return { ...identity(turn), ...(text ? { label: text.slice(0, 74) } : {}),
    ...(taskRun ? { taskRun } : {}), ...(taskRun && turn.inputKind === 'resume' ? { inputKind: 'resume' } : {}) };
}
const partsDir = file => file + '.parts';
const isManifest = raw => raw?.$relayHistory === 3;
function validDeliverySnapshot(value, conversationId, turn) {
  return value?.version === 1 && value.conversationId === conversationId
    && value.runId === turn?.runId && value.turnTs === turn?.ts && Array.isArray(value.items);
}

function metadata(record) {
  const { turns, historyRevision, historyTailRevision, ...fields } = record;
  return fields;
}
function memoryLearningStart(boundary, turns) {
  if (!boundary) return 0;
  const index = boundary.afterRunId ? turns.findIndex(turn => turn?.runId === boundary.afterRunId) : -1;
  return index >= 0 ? index + 1 : Math.max(0, Number(boundary.turnCount) || 0);
}
function checkDirectory(stat) {
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw invalid();
}
function partFile(file, name) {
  if (typeof name !== 'string' || !uuid.test(name)) throw invalid();
  return path.join(partsDir(file), name);
}
function checkManifest(raw) {
  if (!Array.isArray(raw.turns) || !raw.record?.id) throw invalid();
  for (const ref of raw.turns) {
    if (!ref || !(ref.blob ? uuid.test(ref.blob) : uuid.test(raw.base) && Number.isSafeInteger(ref.baseIndex) && ref.baseIndex >= 0)) throw invalid();
  }
}
function observedTurn(turn, ref) {
  if ((turn?.runId ?? null) !== (ref.runId ?? null) || (turn?.ts ?? null) !== (ref.ts ?? null)) throw invalid();
  return turn;
}
function readPartSync(file, name) {
  const part = partFile(file, name);
  const stat = fs.lstatSync(part);
  if (!stat.isFile() || stat.isSymbolicLink()) throw invalid();
  return JSON.parse(fs.readFileSync(part, 'utf8'));
}
function readSync(file, raw, select) {
  if (!isManifest(raw)) return raw;
  checkManifest(raw);
  let base, checkedDir = false;
  const turns = raw.turns.map((ref, index) => {
    if (select && !select(ref, index)) return identity(ref);
    if (!checkedDir) { checkDirectory(fs.lstatSync(partsDir(file))); checkedDir = true; }
    if (ref.blob) return observedTurn(readPartSync(file, ref.blob), ref);
    base ||= readPartSync(file, raw.base);
    if (!Array.isArray(base.turns) || ref.baseIndex >= base.turns.length || base.id !== raw.record.id) throw invalid();
    return observedTurn(base.turns[ref.baseIndex], ref);
  });
  return { ...raw.record, turns };
}

function hydrateSync(file, raw, select) {
  try { return readSync(file, raw, select); }
  catch (error) {
    if (error.code === 'ENOENT') throw invalid();
    throw error;
  }
}

// Workers and bounded export/cleanup readers consume the same visible records as
// the main process. Their existing byte budgets also cover every referenced part.
async function readManifest(file, raw, { readFile, maxBytes = Infinity, onBytes = () => {}, decode = JSON.parse } = {}) {
  if (!isManifest(raw)) return raw;
  checkManifest(raw);
  checkDirectory(await fs.promises.lstat(partsDir(file)));
  let remaining = maxBytes, base;
  async function read(name) {
    const part = partFile(file, name);
    let handle;
    try {
      const stat = await fs.promises.lstat(part);
      if (!stat.isFile() || stat.isSymbolicLink()) throw invalid();
      if (stat.size > remaining) throw Object.assign(new Error('会话历史过大'), { code: 'CLEANUP_HISTORY_TOO_LARGE' });
      let text;
      if (readFile) text = await readFile(part);
      else {
        handle = await fs.promises.open(part, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        const atOpen = await handle.stat();
        if (!atOpen.isFile() || atOpen.size !== stat.size || atOpen.ino !== stat.ino) throw invalid();
        const buffer = Buffer.alloc(atOpen.size + 1);
        let offset = 0;
        while (offset < buffer.length) {
          const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset !== atOpen.size) throw invalid();
        text = buffer.toString('utf8', 0, offset);
      }
      if (typeof text !== 'string' && !Buffer.isBuffer(text)) throw invalid();
      const bytes = Buffer.byteLength(text);
      if (bytes !== stat.size || bytes > remaining) throw invalid();
      remaining -= bytes; onBytes(bytes);
      return decode(text);
    } catch (error) {
      // A missing part means an incomplete record, never an absent conversation.
      if (error.code === 'ENOENT') throw invalid();
      throw error;
    } finally { if (handle) await handle.close(); }
  }
  const turns = [];
  for (const ref of raw.turns) {
    if (ref.blob) turns.push(observedTurn(await read(ref.blob), ref));
    else {
      base ||= await read(raw.base);
      if (base.id !== raw.record.id || !Array.isArray(base.turns) || ref.baseIndex >= base.turns.length) throw invalid();
      turns.push(observedTurn(base.turns[ref.baseIndex], ref));
    }
  }
  return { ...raw.record, turns };
}

async function hydrateHistoryFile(file, raw, options = {}) {
  if (!isManifest(raw)) return raw;
  let remaining = options.maxBytes ?? Infinity;
  const onBytes = bytes => { remaining -= bytes; options.onBytes?.(bytes); };
  try { return await readManifest(file, raw, { ...options, maxBytes: remaining, onBytes }); }
  catch (error) {
    // Publication can retire a part after this worker has read its old manifest.
    // Retry against the current generation once, still within the original budget.
    if (error.code !== 'HISTORY_RECORD_INVALID' && error.code !== 'ENOENT') throw error;
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > remaining) throw error;
    const text = options.readFile ? await options.readFile(file) : await fs.promises.readFile(file, 'utf8');
    if (typeof text !== 'string' && !Buffer.isBuffer(text) || Buffer.byteLength(text) > remaining) throw error;
    onBytes(Buffer.byteLength(text));
    const latest = (options.decode || JSON.parse)(text);
    if (isDeepStrictEqual(latest, raw)) throw error.code === 'ENOENT' ? invalid() : error;
    return readManifest(file, latest, { ...options, maxBytes: remaining, onBytes });
  }
}

function shell(file, raw, select) {
  if (isManifest(raw)) return hydrateSync(file, raw, select);
  return { ...metadata(raw), turns: (raw.turns || []).map((turn, index) => select(turn, index) ? turn : identity(turn)) };
}
function referenced(manifest) {
  const names = new Set(manifest.turns.map(ref => ref.blob).filter(Boolean));
  if (manifest.turns.some(ref => !ref.blob)) names.add(manifest.base);
  return names;
}

// Interrupted writers may leave a staged part behind. A store sweeps this
// private directory once on its first successful commit after restart.
function sweepParts(file, manifest) {
  const live = referenced(manifest);
  for (const name of fs.readdirSync(partsDir(file))) {
    if (uuid.test(name) && !live.has(name)) fs.unlinkSync(partFile(file, name));
  }
}

// Publish the reference table last. The original JSON remains an immutable
// baseline. A crash before rename leaves the previous transcript authoritative.
function commitRecord(file, raw, old, record, changed, writeAtomic, legacyReferences = null) {
  const previous = isManifest(raw) ? raw : null;
  const refs = previous ? previous.turns.slice() : (legacyReferences || (raw.turns || []).map(turnReference))
    .map((ref, baseIndex) => ({ ...ref, label: ref.label || '', baseIndex }));
  refs.length = record.turns.length;
  const dirty = [...changed].filter(index => index < record.turns.length && (!refs[index] || !isDeepStrictEqual(old.turns[index], record.turns[index])));
  if (!dirty.length && old.turns.length === refs.length && isDeepStrictEqual(metadata(old), metadata(record))) return;
  const dir = partsDir(file);
  fs.mkdirSync(dir, { recursive: true });
  checkDirectory(fs.lstatSync(dir));
  let base = previous?.base, committed = false;
  const staged = [];
  try {
    for (const index of dirty) {
      const blob = randomUUID(), part = partFile(file, blob);
      staged.push(part);
      fs.writeFileSync(part, JSON.stringify(record.turns[index]), { flag: 'wx' });
      refs[index] = { ...turnReference(record.turns[index]), blob };
    }
    if (refs.some(ref => !ref.blob) && !base) {
      base = randomUUID();
      const part = partFile(file, base);
      staged.push(part);
      // Linking the authoritative old inode costs no transcript copy. FAT and
      // installations without hard-link support fall back to a one-time copy.
      try { fs.linkSync(file, part); }
      catch (error) {
        if (!['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK', 'EINVAL', 'ENOSYS'].includes(error.code)) throw error;
        fs.copyFileSync(file, part, fs.constants.COPYFILE_EXCL);
      }
    }
    const manifest = { $relayHistory: 3, record: metadata(record), turns: refs };
    if (refs.some(ref => !ref.blob)) manifest.base = base;
    writeAtomic(file, manifest);
    committed = true;
    if (previous) {
      const keep = referenced(manifest);
      for (const name of referenced(previous)) if (!keep.has(name)) {
        try { fs.unlinkSync(partFile(file, name)); } catch (_) { /* Also removed by conversation deletion. */ }
      }
    }
    return manifest;
  } finally {
    if (!committed) for (const part of staged) {
      try { fs.unlinkSync(part); } catch (_) {}
    }
  }
}
module.exports = { isManifest, metadata, memoryLearningStart, partsDir, partFile, hydrateSync, hydrateHistoryFile, shell, commitRecord, sweepParts, clone, validDeliverySnapshot,
  identity, turnReference, observedTurn, checkManifest, checkDirectory };
