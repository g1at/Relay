'use strict';

// Keep review undo, short-lived conversation undo, removed memories and the
// incomplete transaction journal separate from the searchable memory files.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const UNDO_TTL_MS = 5 * 60 * 1000;
const key = file => process.platform === 'win32' ? file.toLowerCase() : file;
const same = (a, b) => key(a) === key(b);
const digest = content => content == null ? null : crypto.createHash('sha256').update(content).digest('hex');
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const legacyName = name => /^[0-9a-f-]{36}\.json$/.test(name);
const purgeName = name => /^\.purge-[0-9a-f-]{36}\.json$/.test(name);
const empty = () => ({ format: 1, archives: [], undo: null, pending: null });

class MemoryRecovery {
  constructor(store, now) {
    this.store = store;
    this.now = now;
    this.path = path.join(store.dir, '.relay-memory-recovery.json');
    this.requestsDir = path.join(store.dir, '.relay-memory-requests');
    this.legacyDir = path.join(store.dir, '.history');
    this.state = null;
  }

  _json(abs) {
    if (!this.store._checkNode(abs)) return undefined;
    try { return JSON.parse(fs.readFileSync(abs, 'utf8')); }
    catch (error) { fail('MEMORY_RECOVERY', '记忆恢复数据无法读取，已停止修改。'); }
  }

  _validateFile(file) { this.store._file(file); }

  _validate(state) {
    const objectOrNull = value => value === null || value && typeof value === 'object' && !Array.isArray(value);
    if (!state || state.format !== 1 || !Array.isArray(state.archives)
      || !objectOrNull(state.undo) || !objectOrNull(state.pending)
      || state.legacyCleanup !== undefined && typeof state.legacyCleanup !== 'boolean') fail('MEMORY_RECOVERY', '记忆恢复数据格式无效。');
    const names = new Set();
    for (const item of state.archives) {
      this._validateFile(item.file);
      if (names.has(key(item.file)) || typeof item.id !== 'string' || !item.id || typeof item.content !== 'string'
        || !Number.isFinite(Date.parse(item.createdAt))) fail('MEMORY_RECOVERY', '已移除记忆的恢复数据无效。');
      names.add(key(item.file));
    }
    const validateChanges = changes => {
      if (!Array.isArray(changes) || !changes.length) fail('MEMORY_RECOVERY', '记忆事务数据无效。');
      const files = new Set();
      for (const change of changes) {
        this._validateFile(change.file);
        if (files.has(key(change.file)) || !(change.before === null || typeof change.before === 'string')
          || !(change.afterRevision === null || /^[0-9a-f]{64}$/.test(change.afterRevision))) fail('MEMORY_RECOVERY', '记忆事务数据无效。');
        files.add(key(change.file));
      }
    };
    if (state.factUndos !== undefined && (!Array.isArray(state.factUndos)
      || state.factUndos.some(item => !item || !objectOrNull(item)))) fail('MEMORY_RECOVERY', '对话记忆撤销数据无效。');
    const validateDecisions = (decisions, allowMissing) => {
      if (decisions === undefined) return;
      if (!decisions || !objectOrNull(decisions) || Object.entries(decisions).some(([key, value]) =>
        !isDigest(key) || !(allowMissing && value === null || value && objectOrNull(value)
          && Object.entries(value).every(([field, data]) => field === 'cutoff' ? Number.isFinite(data)
            : ['ignored', 'retired'].includes(field) && typeof data === 'boolean')))) fail('MEMORY_RECOVERY', '记忆决定格式无效。');
    };
    validateDecisions(state.factDecisions, false);
    if (state.projectLabels !== undefined && (!state.projectLabels || !objectOrNull(state.projectLabels)
      || Object.entries(state.projectLabels).some(([key, name]) => !isDigest(key) || typeof name !== 'string' || !name || name.length > 256))) {
      fail('MEMORY_RECOVERY', '记忆项目名称记录无效。');
    }
    if (state.evidenceCleanup !== undefined) {
      if (!Array.isArray(state.evidenceCleanup)) fail('MEMORY_RECOVERY', '待清理来源格式无效。');
      state.evidenceCleanup.forEach(file => this._validateFile(file));
    }
    for (const undo of [state.undo, ...(state.factUndos || [])].filter(Boolean)) {
      this._validateFile(undo.file);
      if (typeof undo.id !== 'string' || !Number.isFinite(Date.parse(undo.expiresAt))) fail('MEMORY_RECOVERY', '记忆撤销数据无效。');
      if (undo.requestKey !== undefined && !isDigest(undo.requestKey)) fail('MEMORY_RECOVERY', '记忆请求标识无效。');
      validateDecisions(undo.previousDecisions, true);
      validateChanges(undo.changes);
      if (!undo.changes.some(change => same(change.file, undo.file))) fail('MEMORY_RECOVERY', '记忆撤销目标无效。');
    }
    if (state.pending) {
      if (state.pending.operation === 'purge') {
        this._validateFile(state.pending.file);
        if (!(state.pending.previousRevision === null || /^[0-9a-f]{64}$/.test(state.pending.previousRevision))) fail('MEMORY_RECOVERY', '永久删除事务无效。');
      } else if (state.pending.operation === 'write') {
        validateChanges(state.pending.changes);
        if (state.pending.requestKey !== undefined && !isDigest(state.pending.requestKey)) fail('MEMORY_RECOVERY', '记忆请求标识无效。');
      } else fail('MEMORY_RECOVERY', '未知的记忆恢复事务。');
    }
    return state;
  }

  _save(state) {
    this._validate(state);
    this.store._atomic(this.path, JSON.stringify(state));
    this.state = state;
  }

  // One opaque receipt per explicit user turn. Its contents are hashes only.
  // Ordinary lookup never opens this directory or enumerates old receipts.
  requestFile(requestKey) {
    if (!isDigest(requestKey)) fail('MEMORY_RECOVERY', '记忆请求标识无效。');
    this.store._checkNode(this.requestsDir, true);
    const file = path.join(this.requestsDir, requestKey);
    this.store._checkNode(file);
    return file;
  }

  recordRequest(request) {
    const file = this.requestFile(request.key);
    fs.mkdirSync(this.requestsDir, { recursive: true });
    // Abandoned writes are cleaned in the root without scanning receipts.
    this.store._atomic(file, request.signature, this.store.dir);
  }

  _legacyEntries() {
    if (!this.store._checkNode(this.legacyDir, true)) return [];
    return fs.readdirSync(this.legacyDir).filter(legacyName).map(name => {
      const abs = path.join(this.legacyDir, name), record = this._json(abs);
      if (!record || !Array.isArray(record.changes) || !['pending', 'committed', 'rolled_back'].includes(record.state)) fail('MEMORY_HISTORY', '旧记忆恢复记录无效，已保留原数据。');
      for (const change of record.changes) {
        this._validateFile(change.file);
        if (![change.before, change.after].every(value => value === null || typeof value === 'string')) fail('MEMORY_HISTORY', '旧记忆恢复内容无效。');
      }
      const mtime = Number.isFinite(record.historyOrderMtimeMs) ? record.historyOrderMtimeMs : fs.statSync(abs).mtimeMs;
      return { abs, record, mtime };
    });
  }

  _legacyPurges() {
    if (!this.store._checkNode(this.legacyDir, true)) return [];
    return fs.readdirSync(this.legacyDir).filter(purgeName).map(name => {
      const abs = path.join(this.legacyDir, name), record = this._json(abs);
      if (!record || record.version !== 1 || record.operation !== 'purge'
        || !(record.previousRevision === null || /^[0-9a-f]{64}$/.test(record.previousRevision))) fail('MEMORY_HISTORY', '旧永久删除记录无效。');
      this._validateFile(record.file);
      return { abs, record };
    });
  }

  _recoverLegacy() {
    // A durable deletion intent always wins over older rollback snapshots.
    for (const { abs, record } of this._legacyPurges()) {
      const current = this.store._read(record.file);
      if (current && current.revision !== record.previousRevision) fail('MEMORY_PURGE_CONFLICT', '永久删除期间出现了同名新记忆，已保留新文件。');
      const entries = this._legacyEntries();
      for (const item of entries) {
        const changes = item.record.changes.filter(change => !same(change.file, record.file));
        if (changes.length === item.record.changes.length) continue;
        if (changes.length) this.store._atomic(item.abs, JSON.stringify({ ...item.record, historyOrderMtimeMs: item.mtime, changes }));
        else fs.unlinkSync(item.abs);
      }
      fs.rmSync(this.store._file(record.file), { force: true });
      fs.unlinkSync(abs);
    }
    for (const { abs, record } of this._legacyEntries()) {
      if (record.state !== 'pending') continue;
      this._rollback(record.changes.map(change => ({ file: change.file, before: change.before, afterRevision: digest(change.after) })));
      this.store._atomic(abs, JSON.stringify({ ...record, state: 'rolled_back' }));
    }
  }

  _cleanLegacy() {
    if (!this.store._checkNode(this.legacyDir, true)) return;
    for (const name of fs.readdirSync(this.legacyDir)) {
      // Only files owned by the old store, including abandoned atomic writes.
      if (!legacyName(name) && !purgeName(name) && !/^(?:\.purge-)?[0-9a-f-]{36}\.json\.\d+\.[0-9a-f-]{36}\.tmp$/.test(name)) continue;
      const abs = path.join(this.legacyDir, name);
      this.store._checkNode(abs);
      fs.unlinkSync(abs);
    }
    if (!fs.readdirSync(this.legacyDir).length) fs.rmdirSync(this.legacyDir);
  }

  _cleanupTemporaryWrites() {
    for (const name of fs.readdirSync(this.store.dir)) {
      if (!/^(?:\.relay-memory-recovery\.json|[^/\\]+\.md)\.\d+\.[0-9a-f-]{36}\.tmp$/.test(name)) continue;
      const abs = path.join(this.store.dir, name);
      this.store._checkNode(abs);
      fs.unlinkSync(abs);
    }
  }

  open({ recover = true } = {}) {
    const saved = this._json(this.path);
    this.state = saved === undefined ? empty() : this._validate(saved);
    if (this.state.pending) {
      if (!recover) fail('MEMORY_RECOVERY_REQUIRED', '记忆库有未完成的更新，请先打开记忆页完成恢复。');
      if (this.state.pending.operation === 'purge') this._completePurge();
      else {
        this._rollback(this.state.pending.changes);
        if (this.state.pending.requestKey) fs.rmSync(this.requestFile(this.state.pending.requestKey), { force: true });
        this._save({ ...this.state, pending: null });
      }
    }
    if (this.state.legacyCleanup) {
      if (!recover) fail('MEMORY_RECOVERY_REQUIRED', '旧记忆恢复数据正在迁移，请先打开记忆页完成清理。');
      this._cleanLegacy();
      this._save({ ...this.state, legacyCleanup: false });
    }
    let entries = this._legacyEntries();
    const purges = this._legacyPurges();
    if (entries.length || purges.length) {
      if (!recover && (purges.length || entries.some(item => item.record.state === 'pending'))) fail('MEMORY_RECOVERY_REQUIRED', '旧记忆库有未完成的更新，请先打开记忆页完成恢复。');
      if (recover) { this._recoverLegacy(); entries = this._legacyEntries(); }
      const latest = new Map();
      entries.filter(item => item.record.state === 'committed')
        .sort((a, b) => String(a.record.createdAt).localeCompare(String(b.record.createdAt)) || a.mtime - b.mtime)
        .forEach(item => item.record.changes.forEach(change => latest.set(key(change.file), { record: item.record, change })));
      const archives = new Map(this.state.archives.map(item => [key(item.file), item]));
      for (const [file, { record, change }] of latest) {
        if (['archive', 'remove'].includes(record.operation) && change.after === null && change.before !== null) {
          archives.set(file, { id: record.id, file: change.file, createdAt: record.createdAt || new Date(this.now()).toISOString(), content: change.before });
        }
      }
      const migrated = { ...this.state, archives: [...archives.values()], undo: null, legacyCleanup: true };
      if (recover) {
        // Persist every surviving archive before deleting any old version. This
        // marker makes a crash halfway through cleanup safe and idempotent.
        this._save(migrated);
        this._cleanLegacy();
        this._save({ ...migrated, legacyCleanup: false });
      } else this.state = { ...migrated, legacyCleanup: false };
    }
    const undo = this.state.undo;
    const expired = undo && Date.parse(undo.expiresAt) <= this.now();
    const stale = undo && undo.changes.some(change => (this.store._read(change.file)?.revision || null) !== change.afterRevision);
    const factUndos = (this.state.factUndos || []).filter(item => Date.parse(item.expiresAt) > this.now());
    if (expired || stale || factUndos.length !== (this.state.factUndos || []).length) {
      const next = { ...this.state, undo: expired || stale ? null : undo, factUndos };
      if (recover) this._save(next); else this.state = next;
    } else if (saved === undefined && recover && !fs.existsSync(this.path)) this._save(this.state);
    if (recover) { this._cleanupEvidence(); this._cleanupTemporaryWrites(); }
  }

  _cleanupEvidence() {
    if (!this.state.evidenceCleanup?.length) return;
    for (const file of this.state.evidenceCleanup) this.store.factEvidence.forget(file);
    const { evidenceCleanup, ...cleaned } = this.state;
    this._save(cleaned);
  }

  _rollback(changes) {
    for (const change of changes) {
      const current = this.store._read(change.file)?.revision || null;
      if (current !== digest(change.before) && current !== change.afterRevision) fail('MEMORY_RECOVERY_CONFLICT', '异常更新后记忆已被其他操作修改，已保留当前内容并停止恢复。');
    }
    for (const change of changes) {
      if (change.before === null) fs.rmSync(this.store._file(change.file), { force: true });
      else this.store._atomic(this.store._file(change.file), change.before);
    }
  }

  commit(changes, operation, options = {}) {
    const before = this.state;
    const request = operation === 'explicit' ? options.request : null;
    const id = crypto.randomUUID();
    const now = this.now(), createdAt = new Date(now).toISOString();
    const touched = file => changes.some(change => same(change.file, file));
    const snapshots = changes.map(change => ({ file: change.file, before: change.before, afterRevision: digest(change.after) }));
    let undo = before.undo?.changes.some(change => touched(change.file)) ? null : before.undo;
    const factUndos = (before.factUndos || []).filter(item => !item.changes.some(change => touched(change.file)));
    const factDecisions = { ...before.factDecisions };
    const previousDecisions = {};
    for (const [key, value] of Object.entries(options.decisions || {})) {
      if (!isDigest(key)) fail('MEMORY_RECOVERY', '记忆决定的标识无效。');
      previousDecisions[key] = factDecisions[key] || null;
      if (value) factDecisions[key] = value;
      else delete factDecisions[key];
    }
    let result = {};
    if (['status', 'explicit', 'correction'].includes(operation) && options.undoFile) {
      const receipt = { id, file: options.undoFile, createdAt, expiresAt: new Date(now + UNDO_TTL_MS).toISOString(),
        changes: snapshots, ...(options.projectName ? { projectName: options.projectName } : {}),
        ...(Object.keys(previousDecisions).length ? { previousDecisions } : {}) };
      if (request) factUndos.push({ ...receipt, requestKey: request.key });
      else undo = receipt;
      result = { undoId: id, undoExpiresAt: receipt.expiresAt };
    }
    // A newly created same-name memory must not silently destroy a removed
    // memory's recovery copy. Only explicit archive/restore/purge consumes it.
    const archives = ['archive', 'restoreArchive'].includes(operation)
      ? before.archives.filter(item => !touched(item.file)) : [...before.archives];
    const archivedCopies = new Set(operation === 'deduplicate' ? options.archiveFiles : []);
    for (const change of changes) {
      if ((operation === 'archive' || archivedCopies.has(change.file)) && change.before !== null && change.after === null) {
        archives.push({ id, file: change.file, createdAt, content: change.before });
      }
    }
    if (operation === 'archive') result.archiveId = id;
    const evidenceCleanup = operation === 'deduplicate' ? changes.filter(c => !archivedCopies.has(c.file)).map(c => c.file) : [];
    const pending = { operation: 'write', changes: snapshots };
    // Review buttons may be used outside of the project. Remember its display
    // name so that "Orion 项目" and "本项目" use the same scoped decisions.
    const projectName = options.context?.projectName, projectId = options.context?.projectId;
    const projectLabels = typeof projectName === 'string' && projectName.length && projectName.length <= 256 && typeof projectId === 'string'
      ? { ...before.projectLabels, [digest(projectId)]: projectName } : before.projectLabels;
    if (request) pending.requestKey = request.key;
    this._save({ ...before, pending });
    try {
      for (const change of changes) {
        if (change.after === null) fs.rmSync(this.store._file(change.file), { force: true });
        else this.store._atomic(this.store._file(change.file), change.after);
      }
      if (request) this.recordRequest(request);
      this._save({ ...before, generation: id, archives, undo, factUndos,
        ...(projectLabels ? { projectLabels } : {}),
        ...(evidenceCleanup.length ? { evidenceCleanup } : {}),
        ...(Object.keys(factDecisions).length || before.factDecisions ? { factDecisions } : {}), pending: null });
    } catch (error) {
      // An I/O wrapper can throw after a successful atomic rename. A committed
      // generation must never be rolled back after its journal disappeared.
      const durable = this._json(this.path);
      if (durable?.generation === id && !durable.pending) { this.state = this._validate(durable); return result; }
      this._rollback(snapshots);
      if (request) fs.rmSync(this.requestFile(request.key), { force: true });
      this._save(before);
      throw error;
    }
    this._cleanupEvidence();
    return result;
  }

  _completePurge() {
    const pending = this.state.pending;
    const current = this.store._read(pending.file);
    if (current && current.revision !== pending.previousRevision) fail('MEMORY_PURGE_CONFLICT', '永久删除期间出现了同名新记忆，已保留新文件。');
    fs.rmSync(this.store._file(pending.file), { force: true });
    this.store.factEvidence.forget(pending.file);
    this._save({ ...this.state, generation: pending.id, pending: null,
      archives: this.state.archives.filter(item => !same(item.file, pending.file)),
      factUndos: (this.state.factUndos || []).filter(item => !item.changes.some(change => same(change.file, pending.file))),
      undo: this.state.undo?.changes.some(change => same(change.file, pending.file)) ? null : this.state.undo });
  }

  purge(file, previous) {
    const id = crypto.randomUUID();
    let accepted = false;
    try {
      this._save({ ...this.state, pending: { operation: 'purge', id, file, previousRevision: previous?.revision || null } });
      accepted = true;
      this._completePurge();
    }
    catch (cause) {
      if (cause.code === 'MEMORY_PURGE_CONFLICT') throw cause;
      let durable;
      try { durable = this._json(this.path); }
      catch (readError) { if (!accepted) throw readError; }
      if (durable?.generation === id && !durable.pending) {
        this.state = this._validate(durable);
        return { file, permanent: true };
      }
      if (durable?.pending?.id === id) { accepted = true; this.state = this._validate(durable); }
      if (!accepted) throw cause;
      const error = new Error('永久删除尚未完成，下次打开记忆库时会继续清理。');
      error.code = 'MEMORY_PURGE_PENDING'; error.cause = cause; throw error;
    }
    return { file, permanent: true };
  }
}

module.exports = { MemoryRecovery, UNDO_TTL_MS };
