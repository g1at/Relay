'use strict';

const fs = process.versions.electron ? require('original-fs') : require('node:fs');
const path = require('node:path');
const Record = require('../app/history-record');
const { jsonBytes } = require('../app/history-json-bytes');
const { nativePath } = require('../app/paths');
const { workspaceKey, validConversationId } = require('../projects/workspace-identity');
const { isWithinDirectory } = require('./storage-roots');

const sources = new Set(['write-tool', 'output-delta', 'final-reference']);
const missing = error => ['ENOENT', 'ENOTDIR'].includes(error?.code);
const failure = code => Object.assign(new Error(code), { code });
const stamp = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
const MAX_JSON_BYTES = 128 * 1024 * 1024;

// Old conversations and the immutable baseline of a split conversation are
// single JSON documents. Limit each individual allocation, not the number of
// histories or parts. Only delivery metadata survives the read of a part.
async function readHistoryBytes(file) {
  if (workspaceKey(await fs.promises.realpath(file)) !== workspaceKey(file)) throw failure('INVALID_PROJECT_HISTORY');
  const before = await fs.promises.lstat(file, { bigint: true });
  if (!before.isFile()) throw failure('INVALID_PROJECT_HISTORY');
  if (before.size > MAX_JSON_BYTES) throw failure('PROJECT_HISTORY_TOO_LARGE');
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    if (stamp(await handle.stat({ bigint: true })) !== stamp(before)) throw failure('PROJECT_HISTORY_CHANGED');
    const buffer = Buffer.allocUnsafe(Number(before.size));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) throw failure('PROJECT_HISTORY_CHANGED');
      offset += bytesRead;
    }
    if (stamp(await handle.stat({ bigint: true })) !== stamp(before)) throw failure('PROJECT_HISTORY_CHANGED');
    return buffer;
  } finally { await handle.close(); }
}

const idField = new Set(['id']);
const turnFields = new Set(['runId', 'ts', 'blob', 'baseIndex', 'deliverables']);
const recordFields = new Set(['id', '$relayHistory', 'record', 'turns', 'base', ...turnFields]);

// Read actual properties at the expected JSON depth. Quoted file paths,
// nested tool results and example "deliverables" in chat text stay opaque.
// Both blob turns and old whole-record baselines use this same projection.
function decodeDeliveryRecord(bytes) {
  const json = jsonBytes(bytes);
  function pick(start, fields) {
    const value = {};
    const after = json.members(start, (key, at, end) => {
      if (!fields.has(key)) return;
      if (key === 'record') value.record = pick(at, idField);
      else if (key === 'turns') {
        value.turns = [];
        json.elements(at, item => value.turns.push(pick(item, turnFields)));
      } else value[key] = json.parse(at, end);
    });
    if (start === 0 && json.ws(after) !== bytes.length) json.fail();
    return value;
  }
  return pick(0, recordFields);
}

async function conversationReceipts(file, conversationId) {
  const before = stamp(await fs.promises.lstat(file, { bigint: true }));
  const raw = decodeDeliveryRecord(await readHistoryBytes(file));
  const recordId = Record.isManifest(raw) ? raw.record?.id : raw?.id;
  if (recordId !== conversationId || !Array.isArray(raw.turns)) throw failure('INVALID_PROJECT_HISTORY');
  const turns = Record.isManifest(raw)
    ? (await Record.hydrateHistoryFile(file, raw, { readFile: readHistoryBytes, decode: decodeDeliveryRecord })).turns
    : raw.turns;
  if (before !== stamp(await fs.promises.lstat(file, { bigint: true }))) throw failure('PROJECT_HISTORY_CHANGED');
  return turns;
}

// Paths classified in Relay's own scan belong to its main total, even when a
// registered project contains them. The managed scan skips an external project
// nested inside a managed location, so stop looking at ancestors at the project.
function belongsTo(file, roots, projectRoot) {
  for (let cursor = file; ; cursor = path.dirname(cursor)) {
    if (roots.has(workspaceKey(cursor))) return true;
    if (workspaceKey(cursor) === workspaceKey(projectRoot) || cursor === path.dirname(cursor)) return false;
  }
}

async function projectDirectory(location) {
  const cwd = nativePath(location.cwd);
  const scope = location.browseScope;
  const stat = await fs.promises.lstat(cwd);
  if (!stat.isDirectory()) throw failure('PROJECT_DIRECTORY_CHANGED');
  const real = await fs.promises.realpath(cwd);
  if (scope && (workspaceKey(cwd) !== workspaceKey(nativePath(scope.cwd))
    || workspaceKey(real) !== workspaceKey(nativePath(scope.realCwd)))) throw failure('PROJECT_DIRECTORY_CHANGED');
  return { cwd, real };
}

async function scanProjectOutputs({ userDataDir, locations = [], managedRoots = [], extraRoots = [] }, { onProgress, hardlinks } = {}) {
  const result = { bytes: 0, files: 0, entries: [], issues: [], partial: false, missingFiles: 0, legacyTurns: 0 };
  const projects = locations.filter(item => item?.managed === false && validConversationId(item.conversationId)
    && nativePath(item.cwd) && (!item.outputDir || workspaceKey(nativePath(item.outputDir)) === workspaceKey(nativePath(item.cwd))));
  if (!projects.length) return result;
  const roots = new Set();
  for (const root of [userDataDir, ...managedRoots, ...extraRoots.map(item => item.path)]) {
    const value = nativePath(root);
    if (value) roots.add(workspaceKey(value));
  }
  const seenIssues = new Set(), missingPaths = new Set(), byFile = new Map(), filesByPath = new Map();
  function issue(target, code) {
    result.partial = true;
    const key = code + ':' + target;
    if (result.issues.length < 64 && !seenIssues.has(key)) {
      seenIssues.add(key);
      result.issues.push({ path: target, code });
    }
  }
  let history = path.join(userDataDir, 'history');
  try {
    const realData = await fs.promises.realpath(userDataDir);
    roots.add(workspaceKey(realData));
    history = path.join(realData, 'history');
    if (!(await fs.promises.lstat(history)).isDirectory()
      || workspaceKey(await fs.promises.realpath(history)) !== workspaceKey(history)) throw failure('INVALID_HISTORY_DIRECTORY');
  } catch (error) {
    issue(history, error.code || 'HISTORY_UNAVAILABLE');
    return result;
  }

  async function collect(item, project, id) {
    const candidate = nativePath(item?.path);
    if (!sources.has(item?.source) || !candidate) return;
    const base = isWithinDirectory(project.cwd, candidate) ? project.cwd : project.real;
    if (!isWithinDirectory(base, candidate) || belongsTo(candidate, roots, base)) return;
    const expected = path.join(project.real, path.relative(base, candidate));
    const cached = filesByPath.get(workspaceKey(candidate));
    if (cached && workspaceKey(expected) === workspaceKey(candidate)) {
      cached.conversationIds.add(id);
      cached.sources.add(item.source);
      return;
    }
    try {
      const stat = await fs.promises.lstat(candidate, { bigint: true });
      if (!stat.isFile()) return;
      const real = await fs.promises.realpath(candidate);
      // Refuse redirected parents and junctions between the project and file.
      if (workspaceKey(real) !== workspaceKey(expected) || belongsTo(real, roots, project.real)) return;
      const current = await fs.promises.lstat(real, { bigint: true });
      if (!current.isFile() || current.ino !== stat.ino || current.dev !== stat.dev) throw failure('PROJECT_FILE_CHANGED');
      const inode = current.nlink > 1n && current.ino !== 0n ? String(current.dev) + ':' + String(current.ino) : null;
      if (inode && hardlinks?.has(inode)) return;
      const key = inode ? 'inode:' + inode : 'path:' + workspaceKey(real);
      let entry = byFile.get(key);
      if (!entry) {
        entry = { path: real, label: path.basename(real), bytes: Number(current.size), files: 1, conversationIds: new Set(), sources: new Set() };
        byFile.set(key, entry);
      }
      entry.conversationIds.add(id);
      entry.sources.add(item.source);
      filesByPath.set(workspaceKey(real), entry);
    } catch (error) {
      if (missing(error)) missingPaths.add(workspaceKey(candidate));
      else issue(candidate, error.code || 'PROJECT_FILE_UNAVAILABLE');
    }
  }

  for (const location of projects) {
    const id = location.conversationId;
    const file = path.join(history, id + '.json');
    if (roots.has(workspaceKey(nativePath(location.cwd)))) continue;
    onProgress?.({ label: '项目中的成果' });
    let project;
    try { project = await projectDirectory(location); }
    catch (error) { issue(location.cwd, error.code || 'PROJECT_UNAVAILABLE'); continue; }
    if (roots.has(workspaceKey(project.real))) continue;
    let turns;
    try { turns = await conversationReceipts(file, id); }
    catch (error) { issue(file, error.code || 'INVALID_PROJECT_HISTORY'); continue; }
    const runs = new Set(), duplicates = new Set();
    for (const turn of turns) {
      if (runs.has(turn.runId)) duplicates.add(turn.runId);
      runs.add(turn.runId);
    }
    for (const turn of turns) {
      const snapshot = turn.deliverables;
      if (!snapshot) { result.legacyTurns++; continue; }
      if (!turn.runId || !turn.ts || duplicates.has(turn.runId) || !Record.validDeliverySnapshot(snapshot, id, turn)) {
        issue(file, 'INVALID_DELIVERY_SNAPSHOT');
        continue;
      }
      if (snapshot.complete === false || ['running', 'finishing'].includes(snapshot.status)) issue(file, 'DELIVERY_SNAPSHOT_PARTIAL');
      for (const item of snapshot.items) await collect(item, project, id);
    }
  }
  result.missingFiles = missingPaths.size;
  for (const entry of byFile.values()) {
    result.bytes += entry.bytes;
    result.entries.push({ ...entry, conversationIds: [...entry.conversationIds].sort(), sources: [...entry.sources].sort() });
  }
  result.files = result.entries.length;
  result.entries.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
  return result;
}

module.exports = { scanProjectOutputs };
