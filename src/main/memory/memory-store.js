'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { FactEvidence, identifyFact } = require('./memory-facts');
const { generatedMemoryFields, memoryDisplay } = require('./memory-display');
const { memoryHealth } = require('./memory-health');
const { MemoryRecovery } = require('./memory-recovery');
const { describeMemoryFact } = require('./memory-instruction');
const {
  VALID_STATUS, VALID_TYPES, MAX_MEMORY_SOURCES, MAX_MEMORY_REPLACES, normalizeMemoryMeta, parseMemoryDocument, serializeMemoryFrontmatter,
  memoryEligibility, memoryScopeEligibility,
} = require('./memory-schema');

function fail(code, message) { const error = new Error(message); error.code = code; throw error; }
function revision(content) { return content == null ? null : crypto.createHash('sha256').update(content).digest('hex'); }
function fileKey(file) { return process.platform === 'win32' ? file.toLowerCase() : file; }
function sameFile(a, b) { return fileKey(a) === fileKey(b); }
function diskVersion(stat) {
  return stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : null;
}
function isUser(options) { return !options.actor || options.actor === 'user'; }
function memoryView(entry, options) {
  if (isUser(options) || !entry.meta.sources.some(source => source.kind === 'conversation')) return entry;
  // A correction may quote both the old and the new value. Evidence remains
  // available in the user's inspector, separately from what the model reads.
  const sourceRefs = entry.meta.sources.map(source => source.kind === 'conversation'
    ? { kind: source.kind, conversationId: source.conversationId, turnId: source.turnId, turnIndex: source.turnIndex }
    : source);
  const meta = { ...entry.meta, sources: [], sourceRefs };
  if (entry.content === undefined) return { ...entry, meta };
  return { ...entry, meta, content: serializeMemoryFrontmatter(meta) + '\n' + parseMemoryDocument(entry.content).body };
}
function requireUser(options) { if (!isUser(options)) fail('MEMORY_PERMISSION', '请在 Relay 记忆管理中确认此操作。'); }
function replacements(meta) {
  const targets = [...(meta.replaces || [])];
  if (meta.supersedes && meta.supersedesRevision && !targets.some((item) => sameFile(item.file, meta.supersedes))) {
    targets.push({ file: meta.supersedes, revision: meta.supersedesRevision });
  }
  return targets;
}
function mergeSources(...groups) {
  const unique = new Map();
  for (const source of groups.flat()) unique.set(JSON.stringify(source), source);
  const result = [...unique.values()];
  if (result.length > MAX_MEMORY_SOURCES) fail('MEMORY_SCHEMA', '来源超过 32 条，请缩小归并范围；原始证据未被丢弃。');
  return result;
}
function legacyFields(parsed) {
  if (parsed.errors.includes('invalid_frontmatter')) return [];
  return ['scope', 'status', 'confidence'].filter((key) => String(parsed.frontmatter[key] ?? '').trim() === '');
}

// A library can carry plugin-specific metadata and manually curated names.
// An active copy is only archived when all those fields are preserved.
function activeCopyKey(entry, fact) {
  const { frontmatter } = parseMemoryDocument(entry.content);
  for (const field of ['source_ref', 'sourceRef', 'sources', 'core', 'pinned']) delete frontmatter[field];
  return JSON.stringify([fact.key, Object.entries(frontmatter).sort(([a], [b]) => a.localeCompare(b))]);
}

const DRAFT_SUFFIX = /-draft-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function comparableFact(value) {
  return value.normalize('NFKC').trim().replace(/[。.!！]+$/, '').trim();
}

// Old entries may be named arbitrarily. Only a single statement in the body
// can be replaced automatically. Matching a heading alone is insufficient.
function matchExplicitFact(body, intent) {
  const lines = body.split(/\r?\n/).filter(line => line.trim());
  const prose = lines.filter(line => !/^#{1,6}\s/.test(line.trim()));
  const headings = lines.filter(line => /^#{1,6}\s/.test(line.trim()));
  const simple = prose.length === 1 && !/^(?: {4}|\t|\s*[>`~])/.test(prose[0])
    && headings.length <= 1 && headings.every(line => !describeMemoryFact(line.trim().replace(/^#{1,6}\s+/, '')));
  const expected = comparableFact(intent.fact);
  for (const line of prose) {
    const text = line.trim().replace(/^(?:[-*+]|>)\s+/, '').trim();
    const clauses = text.split(/(?<=[。！？!?；;，,])\s*(?=\S)|(?<=\.)\s+(?=\S)/u);
    for (const clause of clauses) {
      const statement = clause.replace(/[；;，,]$/, '').trim();
      const exact = comparableFact(statement) === expected;
      const fact = describeMemoryFact(statement, intent.scopeProjectName);
      if (exact || (intent.subject && fact?.subject === intent.subject)) {
        return { statement, value: fact?.value, exact, single: simple && clauses.length === 1 };
      }
    }
  }
  return null;
}

class MemoryStore {
  constructor({ dir, isCore, now = () => Date.now() } = {}) {
    if (!dir) throw new TypeError('MemoryStore requires dir');
    this.dir = path.resolve(dir);
    this.now = now;
    this.factEvidence = new FactEvidence(this);
    this.recovery = new MemoryRecovery(this, now);
    this.recoveryPath = this.recovery.path;
    this.lockPath = path.join(this.dir, '.relay-memory.lock');
    this.isCore = typeof isCore === 'function' ? isCore : () => false;
    this.catalogCache = new Map();
    this.catalogGeneration = undefined;
    this.catalogEntries = [];
    this.writtenIndex = null;
  }

  _checkNode(abs, directory = false) {
    try {
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : (!stat.isFile() || stat.nlink > 1))) {
        fail('MEMORY_PATH', '记忆路径不能是链接或特殊文件。');
      }
      return stat;
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }

  _file(file, allowIndex = false) {
    if (typeof file !== 'string' || !/^[^<>:"/\\|?*\x00-\x1f]+\.md$/i.test(file)
      || file.startsWith('.') || /[. ]\.md$/i.test(file) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(file)) {
      fail('MEMORY_PATH', '非法记忆文件名，须为记忆库内的单个 .md 文件。');
    }
    if (!allowIndex && file.toLowerCase() === 'memory.md') fail('MEMORY_INDEX', 'MEMORY.md 由 Relay 自动维护。');
    const abs = path.join(this.dir, file);
    this._checkNode(abs);
    return abs;
  }

  _atomic(abs, content, stagingDir = path.dirname(abs)) {
    this._checkNode(abs);
    // Keep temporary paths short even when updating a long legacy filename.
    // The .md.PID.UUID.tmp suffix is recognized by recovery's cleanup.
    const tmp = path.join(stagingDir, `.relay-memory-write.md.${process.pid}.${crypto.randomUUID()}.tmp`);
    let fd;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd); fd = undefined;
      fs.renameSync(tmp, abs);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      try { fs.unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }

  _lock(fn, { recover = true } = {}) {
    this._checkNode(this.dir, true);
    fs.mkdirSync(this.dir, { recursive: true });
    this._checkNode(this.lockPath);
    let fd;
    try { fd = fs.openSync(this.lockPath, 'wx', 0o600); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // A crashed host must not leave the library permanently locked. Never steal a live lock.
      let stale = false;
      try {
        const owner = JSON.parse(fs.readFileSync(this.lockPath, 'utf8'));
        if (Number.isInteger(owner.pid) && owner.pid > 0) {
          try { process.kill(owner.pid, 0); } catch (probe) { stale = probe.code === 'ESRCH'; }
        }
      } catch (_) { stale = Date.now() - fs.statSync(this.lockPath).mtimeMs > 60000; }
      if (!stale) fail('MEMORY_BUSY', '记忆库正在更新，请重试。');
      fs.unlinkSync(this.lockPath);
      fd = fs.openSync(this.lockPath, 'wx', 0o600);
    }
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid }));
      fs.closeSync(fd); fd = undefined;
      this.recovery.open({ recover });
      return fn();
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      fs.unlinkSync(this.lockPath);
    }
  }

  _commit(changes, operation, options = {}) {
    return this.recovery.commit(changes, operation, options);
  }

  _purge(file, previous) {
    return this.recovery.purge(file, previous);
  }

  _read(file, includeBody = false) {
    const abs = this._file(file);
    let content;
    try { content = fs.readFileSync(abs, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    const parsed = parseMemoryDocument(content);
    return { file, content, ...(includeBody && { body: parsed.body }), meta: parsed.meta, legacyFields: legacyFields(parsed),
      revision: revision(content), mtime: fs.statSync(abs).mtimeMs };
  }

  _access(entry, options, activeOnly = false) {
    if (isUser(options)) return;
    const context = options.context || {};
    if (!memoryScopeEligibility(entry.meta, context).eligible) fail('MEMORY_SCOPE', '当前任务不可访问这条记忆。');
    if (activeOnly && entry.meta.status === 'superseded' && !entry.meta.schemaErrors.length) {
      const replacementFiles = this._replacementFiles(entry, context);
      const message = replacementFiles.length
        ? `这条记忆已被替代。请读取当前已生效的替代记忆 ${replacementFiles.map(file => JSON.stringify(file)).join('、')}。修改时请使用新文件返回的 file 和 revision。`
        : '这条记忆已被替代，当前没有可读取的已生效替代记忆。请重新检索当前可用记忆。';
      throw Object.assign(new Error(message), { code: 'MEMORY_SUPERSEDED', file: entry.file, replacementFiles });
    }
    const check = activeOnly ? memoryEligibility(entry.meta, context) : { eligible: true };
    if (!check.eligible) fail('MEMORY_SCOPE', '当前任务不可访问这条记忆。');
  }

  _replacementFiles(entry, context) {
    const successors = new Map();
    for (const item of fs.readdirSync(this.dir, { withFileTypes: true })) {
      if (!item.isFile() || !/\.md$/i.test(item.name) || item.name.toLowerCase() === 'memory.md') continue;
      let candidate;
      try { candidate = this._read(item.name); }
      catch (_) { continue; } // An unrelated unreadable file must not hide a valid successor.
      const meta = candidate?.meta;
      if (!meta || meta.schemaErrors.length || meta.confidence !== 'user_confirmed'
        || meta.scope !== entry.meta.scope || meta.projectId !== entry.meta.projectId
        || !['active', 'superseded'].includes(meta.status)) continue;
      for (const target of replacements(meta)) {
        const key = fileKey(target.file);
        if (!successors.has(key)) successors.set(key, []);
        successors.get(key).push(candidate);
      }
    }
    const pending = [entry.file], seen = new Set(), files = new Set();
    for (let index = 0; index < pending.length; index++) {
      const key = fileKey(pending[index]);
      if (seen.has(key)) continue;
      seen.add(key);
      for (const candidate of successors.get(key) || []) {
        if (candidate.meta.status === 'superseded') pending.push(candidate.file);
        else if (memoryEligibility(candidate.meta, context).eligible) files.add(candidate.file);
      }
    }
    return [...files].sort();
  }

  _expected(entry, options) {
    if (options.expectedRevision !== undefined && options.expectedRevision !== (entry ? entry.revision : null)) {
      throw Object.assign(new Error('记忆已发生变化，请重新读取后再保存。'), {
        code: 'MEMORY_CONFLICT', targetExists: !!entry, targetStatus: entry?.meta?.status || null,
        actualRevision: entry?.revision || null,
      });
    }
  }

  _protectCore(entry, options = {}) {
    const names = new Set([entry.file]);
    // The sidecar may keep the original spelling while Windows accepts an alias.
    if (process.platform === 'win32') {
      for (const file of fs.readdirSync(this.dir)) if (sameFile(file, entry.file)) names.add(file);
    }
    if (entry.meta.core || [...names].some(file => this.isCore(file)
      || typeof options.isCore === 'function' && options.isCore(file))) {
      fail('MEMORY_CORE', '核心记忆只报告问题，由用户决定是否修改。');
    }
  }

  _replacementEntries(targets, meta, candidateFile, options = {}) {
    return targets.map((target) => {
      if (sameFile(target.file, candidateFile)) fail('MEMORY_CONFLICT', '候选记忆不能替代自身。');
      const original = this._read(target.file);
      if (!original || original.revision !== target.revision) fail('MEMORY_CONFLICT', '原记忆已变化，请重新审核候选内容。');
      this._protectCore(original, options);
      if (original.meta.scope !== meta.scope || original.meta.projectId !== meta.projectId) {
        fail('MEMORY_SCOPE', '归并记忆必须属于同一作用域和项目。');
      }
      const confirmed = original.meta.status === 'active' && original.meta.confidence === 'user_confirmed';
      const sourcedDraft = original.meta.status === 'draft' && original.meta.confidence === 'inferred' && original.meta.sources.length;
      if (original.meta.schemaErrors.length || !(confirmed || sourcedDraft)) {
        fail('MEMORY_CONFLICT', '只能替代当前已确认的记忆或带来源的待确认候选。');
      }
      return original;
    });
  }

  _expandReplacementTargets(targets, meta, candidateFile, options) {
    const all = [], seen = new Map();
    const pending = [...targets];
    for (let index = 0; index < pending.length; index++) {
      const target = pending[index], key = fileKey(target.file);
      if (seen.has(key)) {
        if (seen.get(key) !== target.revision) fail('MEMORY_CONFLICT', '归并链包含不同的原记忆修订。');
        continue;
      }
      if (all.length >= MAX_MEMORY_REPLACES) fail('MEMORY_SCHEMA', '归并链超过 16 条，请缩小归并范围。');
      const [entry] = this._replacementEntries([target], meta, candidateFile, options);
      seen.set(key, target.revision); all.push(entry);
      // A draft that already replaces an older fact has not retired it yet. Include that
      // dependency so approving the merged candidate cannot leave the older fact active.
      if (entry.meta.status === 'draft') pending.push(...replacements(entry.meta));
    }
    return all;
  }

  _catalogFiles() {
    const files = new Map();
    if (!this._checkNode(this.dir, true)) return files;
    for (const item of fs.readdirSync(this.dir, { withFileTypes: true })) {
      if (!item.isFile() || !/\.md$/i.test(item.name) || item.name.toLowerCase() === 'memory.md') continue;
      const stat = this._checkNode(path.join(this.dir, item.name));
      if (stat) files.set(item.name, diskVersion(stat));
    }
    return files;
  }

  _catalogLocked() {
    const next = new Map();
    for (const [file, stamp] of this._catalogFiles()) {
      let cached = this.catalogCache.get(file);
      if (!cached || cached.stamp !== stamp) {
        const entry = this._read(file, true);
        if (!entry) continue;
        // Keep provenance identities available to the planner. Full quotations
        // and Markdown bodies are read only for the selected files.
        const { sources, ...meta } = entry.meta;
        const sourceRefs = sources.map(({ quote, title, ...ref }) => ref);
        const fact = identifyFact(entry.meta, entry.body);
        cached = { stamp, fact, row: { file, revision: entry.revision, mtime: entry.mtime,
          legacyFields: entry.legacyFields, meta: { ...meta, sources: [], sourceRefs } } };
      }
      next.set(file, cached);
    }
    this.catalogCache = next;
    this.catalogEntries = [...next.values()].map(item => item.row)
      .sort((a, b) => b.mtime - a.mtime || a.file.localeCompare(b.file));
    this.catalogGeneration = diskVersion(this._checkNode(this.recoveryPath));
    return this.catalogEntries;
  }

  catalog() {
    // In-place external edits do not change a directory mtime. Check each
    // file identity, and re-enter journal recovery if another writer ran.
    if (this.catalogGeneration !== undefined && !this._checkNode(this.lockPath)) {
      const files = this._catalogFiles();
      if (files.size === this.catalogCache.size
          && [...files].every(([file, stamp]) => this.catalogCache.get(file)?.stamp === stamp)
          && diskVersion(this._checkNode(this.recoveryPath)) === this.catalogGeneration
          && !this._checkNode(this.lockPath)) return this.catalogEntries;
    }
    return this._lock(() => this._catalogLocked());
  }

  list(context = {}, options = {}) {
    return this._lock(() => fs.readdirSync(this.dir, { withFileTypes: true })
      .filter((item) => item.isFile() && /\.md$/i.test(item.name) && item.name.toLowerCase() !== 'memory.md')
      .map((item) => this._read(item.name, isUser(options)))
      .filter((entry) => entry && (isUser(options) && !options.eligibleOnly || memoryEligibility(entry.meta, context).eligible))
      .map(raw => { const { content, ...entry } = isUser(options) ? this._withEvidence(raw, options) : raw; return memoryView(entry, options); })
      .sort((a, b) => b.mtime - a.mtime || a.file.localeCompare(b.file)), { recover: options.readOnly !== true });
  }

  read(file, options = {}) {
    return this._lock(() => {
      const entry = this._read(file, isUser(options));
      if (!entry) fail('MEMORY_NOT_FOUND', '记忆文件不存在。');
      this._access(entry, options, true);
      return memoryView(isUser(options) ? this._withEvidence(entry, options) : entry, options);
    });
  }

  _withEvidence({ body, ...entry }, options = {}) {
    body ??= parseMemoryDocument(entry.content).body;
    const fact = identifyFact(entry.meta, body);
    const view = this.factEvidence.view(entry, fact);
    if (!options.presentation) return view;
    const ignored = entry.meta.status === 'expired' && fact && this.recovery.state.factDecisions?.[fact.key]?.ignored;
    return { ...view, ...memoryDisplay(entry.file, entry.meta, body, fact),
      ...(ignored && { reviewDisposition: 'ignored' }) };
  }

  _factProjectName(projectId, name) {
    return name || (projectId && this.recovery.state.projectLabels?.[revision(projectId)]);
  }

  _factRows(context = {}) {
    const rows = [];
    const projectName = this._factProjectName(context.projectId, context.projectName);
    for (const row of this._catalogLocked()) {
      if (row.meta.schemaErrors.length || row.meta.scope !== (context.projectId ? 'project' : 'global')
        || row.meta.projectId !== (context.projectId || null)) continue;
      const cached = this.catalogCache.get(row.file).fact;
      const fact = projectName && cached?.statement
        ? identifyFact(row.meta, cached.statement, projectName) : cached;
      if (fact) rows.push({ row, fact });
    }
    return rows;
  }

  _reviewGenerated(file, meta, body, options) {
    const fields = generatedMemoryFields(file, meta, body);
    const rows = this._factRows({ ...options.context, projectId: meta.projectId });
    if (fields.name !== meta.name) {
      // Old opaque notes include their original name in their durable fact key.
      // Keep an existing identity (including an ignored/retired decision) when
      // this write would otherwise give the same note a second identity.
      const prior = identifyFact(meta, body, this._factProjectName(meta.projectId, options.context?.projectName));
      if (prior && !prior.statement && (this.recovery.state.factDecisions?.[prior.key]
          || rows.some(item => item.fact.key === prior.key))) fields.name = meta.name;
    }
    Object.assign(meta, fields);
    return this._reviewCandidate(meta, body, options, rows);
  }

  _reviewCandidate(meta, body, options, rows = this._factRows({ ...options.context, projectId: meta.projectId })) {
    const fact = identifyFact(meta, body, this._factProjectName(meta.projectId, options.context?.projectName));
    if (!fact) return {};
    const targets = replacements(meta);
    const equivalentTargets = existing => {
      const links = replacements(existing);
      return links.length === targets.length && links.every(link =>
        targets.some(target => sameFile(link.file, target.file) && link.revision === target.revision));
    };
    const sameFact = rows.filter(item => item.fact.key === fact.key);
    const active = item => memoryEligibility(item.row.meta, { projectId: meta.projectId, now: this.now() }).eligible;
    const confirmed = sameFact.find(item => active(item) && (!targets.length
      || targets.length === 1 && sameFile(targets[0].file, item.row.file) && targets[0].revision === item.row.revision));
    if (confirmed) return { fact, row: confirmed.row, state: 'matched' };
    const decisions = this.recovery.state.factDecisions || {};
    if (decisions[fact.key]?.ignored || sameFact.some(item => item.row.meta.status === 'expired' && item.row.meta.confidence === 'inferred')) {
      return { fact, state: 'ignored' };
    }
    // A user decision is authoritative over observations made before it. A
    // later model restatement cannot count as fresh user evidence for an old value.
    const sources = options.observedSources || meta.sources;
    const conversationSources = sources.filter(s => s.kind === 'conversation');
    const statements = conversationSources.filter(s => s.role === 'user');
    const evidenceTimes = (statements.length ? statements : conversationSources).map(s => Date.parse(s.at));
    const cutoff = decisions[fact.topic]?.cutoff || decisions[fact.key]?.cutoff;
    if (cutoff && (evidenceTimes.length && Math.max(...evidenceTimes) <= cutoff || !statements.length && decisions[fact.key]?.retired)) {
      return { fact, state: 'stale' };
    }
    const applicable = rows.filter(item => fact.topic && item.fact.topic === fact.topic && active(item));
    const target = !targets.length && applicable.length === 1 ? applicable[0].row : null;
    const pending = sameFact.find(item => {
      if (item.row.meta.status !== 'draft' || item.row.meta.confidence !== 'inferred') return false;
      const links = replacements(item.row.meta);
      if (links.some(link => !rows.some(other => sameFile(other.row.file, link.file) && other.row.revision === link.revision))) return false;
      return equivalentTargets(item.row.meta) || !targets.length && target && links.length === 1
        && sameFile(links[0].file, target.file) && links[0].revision === target.revision;
    });
    return pending ? { fact, row: pending.row, state: 'matched' } : { fact, target };
  }

  _observationResult(review, meta, file) {
    if (!review.state) return null;
    if (!review.row) return { file, revision: null, meta: { ...meta, status: 'expired' }, deduplicated: true, suppressed: review.state };
    const existing = this._read(review.row.file);
    const fact = identifyFact(existing.meta, parseMemoryDocument(existing.content).body);
    this.factEvidence.collect(existing.file, fact, existing.meta, meta.sources, [meta.sourceRef]);
    return { ...existing, deduplicated: true };
  }

  _attachFactTarget(meta, target, options) {
    if (!target) return;
    const existing = this._read(target.file);
    this._protectCore(existing, options);
    meta.replaces = [{ file: target.file, revision: existing.revision }];
    meta.supersedes = target.file;
    meta.supersedesRevision = existing.revision;
    // The revision link preserves access to the original evidence even if
    // the fresh candidate already carries the maximum number of quotations.
    const original = { kind: 'memory', ...meta.replaces[0] };
    if (meta.sources.length < MAX_MEMORY_SOURCES) meta.sources = mergeSources(meta.sources, [original]);
  }

  _retireFactDrafts(changes, { meta, body, previous, context, linkedOnly = false }) {
    const fact = identifyFact(meta, body, this._factProjectName(meta.projectId, context.projectName));
    const touched = new Set(changes.map(c => fileKey(c.file)));
    for (const { row, fact: other } of this._factRows(context)) {
      if (touched.has(fileKey(row.file)) || row.meta.status !== 'draft' || row.meta.confidence !== 'inferred'
        || row.meta.core || this.isCore(row.file)) continue;
      const refs = replacements(row.meta);
      const sameBase = previous && refs.length === 1 && sameFile(refs[0].file, previous.file) && refs[0].revision === previous.revision;
      const sameSubject = !linkedOnly && !refs.length && fact && (other.key === fact.key || fact.topic && other.topic === fact.topic);
      if (!sameBase && !sameSubject) continue;
      const old = this._read(row.file), parsed = parseMemoryDocument(old.content);
      changes.push({ file: old.file, before: old.content,
        after: serializeMemoryFrontmatter({ ...old.meta, status: 'superseded' }, parsed.frontmatter) + '\n' + parsed.body });
    }
  }

  _factDecisions(changes, operation, undoSnapshot, projectName = undoSnapshot?.projectName) {
    const patch = { ...(undoSnapshot?.previousDecisions || {}) }, now = this.now();
    const update = (key, fields) => {
      if (!key) return;
      const old = Object.hasOwn(patch, key) ? patch[key] : this.recovery.state.factDecisions?.[key];
      patch[key] = { ...old, ...fields };
    };
    for (const change of changes) {
      const before = change.before && parseMemoryDocument(change.before);
      const after = change.after && parseMemoryDocument(change.after);
      // A named project and “this project” can denote the same scoped subject.
      // Keep both keys, including the literal key used by offline maintenance.
      const id = before?.meta.projectId || after?.meta.projectId;
      for (const name of new Set([undefined, this._factProjectName(id, projectName) || id])) {
        const old = before && identifyFact(before.meta, before.body, name), next = after && identifyFact(after.meta, after.body, name);
        if (before?.meta.status === 'active' && old && (next?.key !== old.key || after?.meta.status !== 'active')) {
          update(old.topic, { cutoff: now }); update(old.key, { retired: true, cutoff: now });
        }
        if (!next) continue;
        if (after.meta.status === 'active') {
          update(next.topic, { cutoff: now }); update(next.key, { ignored: false, retired: false, cutoff: now });
        } else if (operation === 'status' && after.meta.status === 'expired') {
          update(next.key, { ignored: true });
        } else if (operation === 'status' && after.meta.status === 'draft') {
          update(next.key, { ignored: false });
        }
      }
    }
    return patch;
  }

  observeKnownFacts(observations, options = {}) {
    if (!observations.length) return [];
    return this._lock(() => {
      const context = options.context || {}, rows = this._factRows(context);
      return observations.map(({ text, userText, source }) => {
        const body = (text ?? userText)?.trim();
        if (!body || source?.role !== 'user' || source.quote?.trim() !== body) return null;
        const meta = normalizeMemoryMeta({ scope: context.projectId ? 'project' : 'global', projectId: context.projectId,
          status: 'draft', confidence: 'inferred', sources: [source] });
        const fact = identifyFact(meta, body, context.projectName);
        if (meta.schemaErrors.length || !fact?.statement) return null;
        if (fact.typed) {
          const types = new Set(rows.filter(item => item.fact.statement === fact.statement).map(item => item.row.meta.type));
          for (const type of VALID_TYPES) {
            const scoped = identifyFact({ ...meta, type }, body, context.projectName);
            const decision = this.recovery.state.factDecisions?.[scoped.key];
            if (decision?.ignored || decision?.retired) types.add(type);
          }
          if (types.size !== 1) return null;
          [meta.type] = types;
        }
        const review = this._reviewCandidate(meta, body, options, rows);
        if (!review.state) return null;
        this._observationResult(review, meta, null);
        return review.state;
      });
    });
  }

  observeKnownFact(observation, options) { return this.observeKnownFacts([observation], options)[0]; }

  compactDuplicateDrafts({ projectId, limit = 50 } = {}) {
    return this._lock(() => {
      const catalog = this._catalogLocked();
      const receipts = [this.recovery.state.undo, ...(this.recovery.state.factUndos || [])].filter(Boolean);
      const referenced = new Set([
        ...catalog.flatMap(row => [...replacements(row.meta), ...row.meta.sourceRefs.filter(source => source.kind === 'memory')].map(link => fileKey(link.file))),
        ...receipts.flatMap(receipt => receipt.changes.map(change => fileKey(change.file))),
      ]);
      for (const row of catalog) if (row.meta.core || this.isCore(row.file)) referenced.add(fileKey(row.file));
      const protectedFile = row => referenced.has(fileKey(row.file));
      const seen = new Map(), activeCopies = new Map(), ignored = new Map(), remove = [], archiveFiles = [];
      let remaining = false;
      // Confirmed facts win over drafts. For equal drafts keep the oldest
      // identity, which preserves the first review link displayed to the user.
      const sorted = [...catalog].sort((a, b) => Number(a.meta.status === 'draft') - Number(b.meta.status === 'draft')
        || Number(protectedFile(b)) - Number(protectedFile(a))
        || a.mtime - b.mtime || a.file.localeCompare(b.file));
      for (const row of sorted) {
        if (projectId !== undefined && row.meta.projectId !== projectId || row.meta.schemaErrors.length) continue;
        const fact = this.catalogCache.get(row.file).fact;
        if (!fact) continue;
        let existing;
        if (memoryEligibility(row.meta, { projectId: row.meta.projectId, now: this.now() }).eligible) {
          if (!seen.has(fact.key)) { seen.set(fact.key, row); continue; }
          if (!activeCopies.has(fact.key)) {
            const first = seen.get(fact.key);
            activeCopies.set(fact.key, new Map([[activeCopyKey(this._read(first.file), fact), first]]));
          }
          const variants = activeCopies.get(fact.key), key = activeCopyKey(this._read(row.file), fact);
          existing = variants.get(key);
          if (!existing) { variants.set(key, row); continue; }
        } else {
          if (row.meta.status === 'expired' && row.meta.confidence === 'inferred') ignored.set(fact.key, row);
          if (row.meta.status !== 'draft' || row.meta.confidence !== 'inferred') continue;
          const links = replacements(row.meta).map(link => [fileKey(link.file), link.revision]).sort();
          const key = links.length ? fact.key + JSON.stringify(links) : fact.key;
          const active = seen.get(fact.key);
          existing = ignored.get(fact.key) || (active?.meta.status === 'active' && links.length === 1
            && fileKey(active.file) === links[0][0] && active.revision === links[0][1] ? active : seen.get(key));
          if (!existing) { seen.set(key, row); continue; }
        }
        if (protectedFile(row)) continue;
        if (this.recovery.state.archives.some(item => sameFile(item.file, row.file))) continue;
        if (remove.length >= limit) { remaining = true; break; }
        const old = this._withEvidence(this._read(row.file)), keep = this._read(existing.file);
        this.factEvidence.collect(keep.file, fact, keep.meta, old.meta.sources, [old.meta.sourceRef], this.factEvidence.read(old.file, fact.key).ids);
        remove.push({ file: row.file, before: old.content, after: null });
        if (row.meta.status === 'active') archiveFiles.push(row.file);
      }
      if (remove.length) {
        this._commit(remove, 'deduplicate', { archiveFiles });
      }
      return { changed: remove.length, remaining };
    });
  }

  _prepare(content, options, proposalFor = null, previous = null) {
    const parsed = parseMemoryDocument(content);
    if (parsed.errors.length) fail('MEMORY_SCHEMA', `记忆元数据无效：${parsed.errors.join(', ')}`);
    if (isUser(options)) {
      const inherited = previous && previous.meta;
      if (previous && !parsed.hasFrontmatter && (options.correction || options.expectedProjectId !== undefined)) {
        const original = parseMemoryDocument(previous.content);
        if (original.hasFrontmatter) return serializeMemoryFrontmatter(inherited, original.frontmatter) + '\n' + parsed.body;
      }
      const targets = inherited ? replacements(inherited) : [];
      if (!(inherited && inherited.sources.length) && !targets.length
        && !Object.hasOwn(parsed.frontmatter, 'sources') && !Object.hasOwn(parsed.frontmatter, 'replaces')) return String(content);
      // Editing text cannot fabricate evidence or silently apply a linked approval.
      const meta = { ...(inherited && !parsed.hasFrontmatter ? inherited : parsed.meta),
        sources: inherited ? inherited.sources : [], replaces: targets,
        supersedes: inherited ? inherited.supersedes : null, supersedesRevision: inherited ? inherited.supersedesRevision : null,
        ...(targets.length ? { status: inherited.status, confidence: inherited.confidence,
          scope: inherited.scope, projectId: inherited.projectId } : {}) };
      return `${serializeMemoryFrontmatter(meta, parsed.hasFrontmatter ? parsed.frontmatter : parseMemoryDocument(previous.content).frontmatter)}\n${parsed.body}`;
    }
    if (Object.hasOwn(options, 'memoryType') && !VALID_TYPES.has(options.memoryType)) {
      fail('MEMORY_SCHEMA', '记忆 type 无效，必须选择 user、feedback、project 或 reference。');
    }
    const bodyType = Object.hasOwn(parsed.frontmatter, 'type') ? parsed.meta.type : null;
    if (options.memoryType && parsed.meta.type && options.memoryType !== parsed.meta.type) {
      fail('MEMORY_SCHEMA', '记忆正文 type 与工具参数不一致，请按正文主旨选择同一类型。');
    }
    const type = options.memoryType || bodyType;
    if (!VALID_TYPES.has(type)) fail('MEMORY_SCHEMA', '新生成的记忆必须明确填写 type：user、feedback、project 或 reference。');
    const context = options.context || {};
    const trusted = normalizeMemoryMeta({ sources: context.sources });
    if (trusted.schemaErrors.length) fail('MEMORY_SCHEMA', '宿主记忆来源格式无效。');
    const inherited = previous || proposalFor;
    const targets = proposalFor && (!previous || previous.file === proposalFor.file)
      ? [{ file: proposalFor.file, revision: proposalFor.revision }]
      : previous ? replacements(previous.meta) : [];
    const meta = { ...parsed.meta, type, core: false,
      scope: inherited ? inherited.meta.scope : (context.projectId ? 'project' : 'global'),
      projectId: inherited ? inherited.meta.projectId : (context.projectId || null),
      sourceRef: context.sourceRef || inherited && inherited.meta.sourceRef || null,
      sources: mergeSources(inherited && inherited.meta.sources || [], trusted.sources,
        proposalFor && (!previous || previous.file === proposalFor.file) ? [{ kind: 'memory', file: proposalFor.file, revision: proposalFor.revision }] : []),
      replaces: targets,
      status: 'draft',
      confidence: 'inferred',
      supersedes: targets.length ? targets[0].file : null,
      supersedesRevision: targets.length ? targets[0].revision : null,
    };
    return `${serializeMemoryFrontmatter(meta)}\n${parsed.body}`;
  }

  _propose(file, content, options, previous) {
    if (!previous) fail('MEMORY_NOT_FOUND', '被替代的记忆不存在。');
    this._access(previous, options);
    this._expected(previous, options);
    this._protectCore(previous, options);
    const parsed = parseMemoryDocument(this._prepare(content, { ...options, actor: 'model' }, previous, previous));
    const observation = this._observationResult(this._reviewGenerated(file, parsed.meta, parsed.body, {
      ...options, observedSources: options.context?.sources || [],
    }), parsed.meta, file);
    if (observation) return { ...observation, proposalFor: file };
    const stem = this._proposalStem(previous);
    let proposal;
    do { proposal = `${stem}-draft-${crypto.randomUUID()}.md`; }
    while (fs.existsSync(this._file(proposal)));
    const after = serializeMemoryFrontmatter(parsed.meta) + '\n' + parsed.body;
    this._commit([{ file: proposal, before: null, after }], 'propose', options);
    return { ...this._read(proposal), proposalFor: file };
  }

  _proposalStem(previous) {
    let original = previous;
    const seen = new Set([fileKey(previous.file)]);
    // Old candidates inherited a truncated predecessor filename. Follow only
    // that exact generated naming relation, preserving literal draft names.
    for (let depth = 0; depth < MAX_MEMORY_SOURCES; depth++) {
      const parentFile = original.meta.supersedes;
      const stem = original.file.slice(0, -3), suffix = stem.match(DRAFT_SUFFIX)?.[0];
      if (!parentFile || !suffix || seen.has(fileKey(parentFile))
        || stem !== parentFile.slice(0, -3).slice(0, 130) + suffix) break;
      seen.add(fileKey(parentFile));
      const parent = this._read(parentFile);
      if (!parent || parent.meta.scope !== previous.meta.scope || parent.meta.projectId !== previous.meta.projectId) break;
      original = parent;
    }
    let stem = original.file.slice(0, -3);
    // A linked orphan can still have complete generated suffix chains. Literal
    // filenames without replacement metadata retain their original stem.
    if (original.meta.supersedes && original.meta.supersedesRevision) {
      while (DRAFT_SUFFIX.test(stem)) stem = stem.replace(DRAFT_SUFFIX, '');
    }
    let prefix = '';
    for (const character of stem) {
      if (Buffer.byteLength(prefix + character, 'utf8') > 96) break;
      prefix += character;
    }
    return prefix || 'memory';
  }

  propose(file, content, options = {}) {
    return this._lock(() => memoryView(this._propose(file, content, options, this._read(file)), options));
  }

  // Host-only. The intent is derived from the user's own input before any
  // model call. Model proposals never enter this transaction.
  applyExplicitFact(intent, { conversationId, runId, userText, turnIndex, at, expectedRevision } = {}) {
    if (intent?.route !== 'memory' || !['remember', 'correct'].includes(intent.operation)
      || !VALID_TYPES.has(intent.type) || typeof intent.fact !== 'string' || !intent.fact.trim()
      || intent.fact.length > 2000 || /[\r\n\x00-\x1f]/.test(intent.fact)
      || typeof userText !== 'string' || !userText.trim()
      || ![conversationId, runId].every(id => typeof id === 'string' && /^[\w-]{1,128}$/.test(id))) {
      fail('MEMORY_SCHEMA', '需要一条用户明确指定的事实。');
    }
    const { scope, projectId = null, fact, operation } = intent;
    if (!(scope === 'global' && projectId === null || scope === 'project' && typeof projectId === 'string'
      && projectId.trim() === projectId && projectId.length > 0 && projectId.length <= 128)) {
      fail('MEMORY_SCOPE', '长期记忆的适用范围不明确。');
    }
    const request = { key: revision(JSON.stringify([conversationId, runId])),
      signature: revision(JSON.stringify([scope, projectId, operation, fact, userText])) };
    return this._lock(() => {
      const receiptPath = this.recovery.requestFile(request.key);
      if (fs.existsSync(receiptPath)) {
        if (fs.readFileSync(receiptPath, 'utf8') !== request.signature) fail('MEMORY_CONFLICT', '本轮已经处理过另一项记忆要求。');
        // A crash after the disk commit but before the UI acknowledgement
        // can recover the same undo receipt while that exact write is active.
        const receipt = this.recovery.state.factUndos?.find(item => item.requestKey === request.key);
        const current = receipt && this._read(receipt.file);
        if (current && current.revision === receipt.changes[0].afterRevision
          && memoryEligibility(current.meta, { projectId, now: this.now() }).eligible) {
          return { changed: false, alreadyApplied: true, file: receipt.file, revision: current.revision, fact,
            undoId: receipt.id, undoExpiresAt: receipt.expiresAt };
        }
        return { changed: false, alreadyApplied: true };
      }
      const matches = [];
      for (const item of fs.readdirSync(this.dir, { withFileTypes: true })) {
        if (!item.isFile() || !/\.md$/i.test(item.name) || item.name.toLowerCase() === 'memory.md') continue;
        const entry = this._read(item.name);
        if (!entry || entry.meta.scope !== scope || entry.meta.projectId !== projectId
          || !memoryEligibility(entry.meta, { projectId, now: this.now() }).eligible) continue;
        const parsed = parseMemoryDocument(entry.content);
        const match = matchExplicitFact(parsed.body, intent);
        if (match) matches.push({ ...match, entry, frontmatter: parsed.frontmatter });
      }
      if (matches.length > 1 || matches.length && !matches[0].single) {
        fail('MEMORY_TARGET_AMBIGUOUS', '找到多条可能相关的事实，请说明要更改哪一条。');
      }
      const match = matches[0], previous = match?.entry;
      if (!previous && operation === 'correct') fail('MEMORY_TARGET_MISSING', '当前范围内没有找到可明确更正的记忆。');
      this._expected(previous, { expectedRevision });
      const expectedValue = intent.previousValueLiteral ?? intent.previousValue;
      const storedValue = intent.previousValueLiteral && match
        ? describeMemoryFact(match.statement, intent.scopeProjectName, true)?.value : match?.value;
      if (expectedValue && expectedValue !== storedValue)
        fail('MEMORY_CONFLICT', '当前记忆与指定的旧值不同，请核对后再更正。');
      // A literal correction to a path, code or name can change only its case.
      if (match && (match.exact || operation === 'remember' && intent.value && intent.value === match.value)) {
        this.recovery.recordRequest(request);
        return { changed: false, alreadyApplied: true, file: previous.file, revision: previous.revision, fact: match.statement };
      }
      if (previous && operation !== 'correct') fail('MEMORY_CONFLICT', '当前范围已有不同的值，请明确是否要更正。');
      const file = previous?.file || `fact-${crypto.randomUUID()}.md`;
      const sourceRef = 'conversation:' + conversationId + '/run:' + runId;
      const quote = intent.quote || fact;
      const sources = Number.isSafeInteger(turnIndex) && turnIndex >= 0 && quote.length <= 2000 && userText.includes(quote)
        ? [{ kind: 'conversation', conversationId, turnId: runId, turnIndex, role: 'user', quote,
          at: new Date(at ?? this.now()).toISOString(), revision: revision(userText) }] : [];
      // Replace stale titles and summaries as well as the body. The source
      // inspector and undo retain their respective evidence and preimage.
      const meta = { ...previous?.meta, name: intent.subject || fact, description: fact, type: previous?.meta.type || intent.type,
        scope, projectId, sourceRef, sources, status: 'active', confidence: 'user_confirmed' };
      const after = serializeMemoryFrontmatter(meta, match?.frontmatter) + '\n' + fact + '\n';
      this._expected(this._read(file), { expectedRevision: previous?.revision || null });
      const changes = [{ file, before: previous?.content ?? null, after }];
      this._retireFactDrafts(changes, { meta, body: fact, previous, context: { projectId, projectName: intent.scopeProjectName } });
      const projectName = intent.scopeProjectName;
      const receipt = this._commit(changes, 'explicit', { undoFile: file, request, projectName,
        decisions: this._factDecisions(changes, 'explicit', null, projectName) });
      return { file, revision: revision(after), fact, ...(previous && { previousFact: match.statement }), changed: true, ...receipt };
    });
  }

  // Host-only entry point. The history learner supplies already verified transcript evidence;
  // this is deliberately absent from the model-facing memory MCP tools.
  proposeLearning(candidate, options = {}) {
    return this._lock(() => {
      if (!candidate || typeof candidate !== 'object') fail('MEMORY_SCHEMA', '学习候选内容无效。');
      const { file, name, description, type, body, sources, replaces: targets = [] } = candidate;
      this._file(file);
      if (!VALID_TYPES.has(type) || typeof name !== 'string' || !name.trim() || name.length > 120
        || typeof description !== 'string' || description.length > 500
        || typeof body !== 'string' || !body.trim() || body.length > 32000) fail('MEMORY_SCHEMA', '学习候选须有明确类型、名称和正文。');
      const context = options.context || {};
      const meta = normalizeMemoryMeta({ name, description, type, sources, replaces: targets,
        scope: context.projectId ? 'project' : 'global', projectId: context.projectId || null,
        status: 'draft', confidence: 'inferred' });
      if (meta.schemaErrors.length || !meta.sources.length) fail('MEMORY_SCHEMA', '学习候选必须附带有效来源和替换修订。');
      const originals = this._expandReplacementTargets(meta.replaces, meta, file, options);
      meta.replaces = originals.map(({ file: targetFile, revision: targetRevision }) => ({ file: targetFile, revision: targetRevision }));
      meta.sources = mergeSources(...originals.map((entry) => entry.meta.sources), meta.sources,
        originals.map((entry) => ({ kind: 'memory', file: entry.file, revision: entry.revision })));
      if (meta.replaces.length) {
        meta.supersedes = meta.replaces[0].file;
        meta.supersedesRevision = meta.replaces[0].revision;
      }
      const previous = this._read(file);
      const review = this._reviewGenerated(file, meta, body, { ...options, observedSources: sources });
      if (previous) {
        const saved = parseMemoryDocument(previous.content);
        if (identifyFact(saved.meta, saved.body)?.key !== identifyFact(meta, body)?.key) {
          fail('MEMORY_CONFLICT', '学习候选文件已存在不同内容，已保留原文件。');
        }
      }
      const observed = this._observationResult(review, meta, file);
      if (observed) return observed;
      this._attachFactTarget(meta, review.target, options);
      const content = `${serializeMemoryFrontmatter(meta)}\n${body}`;
      if (previous) {
        if (previous.content !== content) fail('MEMORY_CONFLICT', '学习候选文件已存在不同内容，已保留原文件。');
        return { ...previous, deduplicated: true };
      }
      this._commit([{ file, before: null, after: content }], 'learn', { actor: 'model', context });
      return this._read(file);
    });
  }

  write(file, content, options = {}) {
    return this._lock(() => {
      const previous = this._read(file);
      this._expected(previous, options);
      if (previous) this._access(previous, options);
      if (previous && !isUser(options)) this._protectCore(previous, options);
      if (!isUser(options) && previous && previous.meta.confidence === 'user_confirmed') {
        return memoryView(this._propose(file, content, options, previous), options);
      }
      const proposalFor = previous && previous.meta.supersedes && previous.meta.supersedesRevision
        ? { file: previous.meta.supersedes, revision: previous.meta.supersedesRevision, meta: previous.meta } : null;
      let next = this._prepare(content == null ? '' : content, options, proposalFor, previous);
      if (options.correction || options.expectedProjectId !== undefined) {
        requireUser(options);
        if (!previous || typeof options.expectedRevision !== 'string') fail('MEMORY_CONFLICT', '请重新打开这条记忆后再修改。');
        const parsed = parseMemoryDocument(next);
        if (options.expectedProjectId !== undefined) {
          const scope = options.expectedProjectId === null ? 'global' : 'project';
          const inView = meta => meta.scope === scope && meta.projectId === options.expectedProjectId;
          if (!inView(previous.meta) || !inView(parsed.meta)) fail('MEMORY_SCOPE', '记忆不属于当前范围，无法在这里修改。');
        }
        const context = { projectId: previous.meta.projectId, now: this.now() };
        if (options.correction && !memoryEligibility(previous.meta, context).eligible) {
          fail('MEMORY_CONFLICT', '这条记忆已不再生效，请重新核对其状态。');
        }
        // The full-library editor can also explicitly change a memory's ownership or lifecycle.
        // Such edits keep the existing ordinary-write semantics.
        if (options.correction && previous.meta.scope === parsed.meta.scope && previous.meta.projectId === parsed.meta.projectId
          && memoryEligibility(parsed.meta, context).eligible) {
          if (content === previous.content || next === previous.content) return previous;
          const oldBody = parseMemoryDocument(previous.content).body.trim();
          const newBody = parsed.body.trim();
          if (newBody !== oldBody && oldBody) {
            // Explicit facts may have copied the full old value into their index title or summary.
            const mirrors = ['name', 'description'].filter(k => previous.meta[k] === oldBody && parsed.meta[k] === oldBody);
            if (mirrors.length) {
              for (const k of mirrors) parsed.meta[k] = newBody;
              next = serializeMemoryFrontmatter(parsed.meta, parsed.frontmatter) + '\n' + parsed.body;
            }
          }
          const changes = [{ file, before: previous.content, after: next }];
          this._retireFactDrafts(changes, { meta: parsed.meta, body: parsed.body, previous, context });
          const receipt = this._commit(changes, 'correction', { undoFile: file, decisions: this._factDecisions(changes, 'correction') });
          return { ...this._read(file), ...receipt };
        }
      }
      if (!isUser(options)) {
        const parsed = parseMemoryDocument(next);
        const review = this._reviewGenerated(file, parsed.meta, parsed.body, { ...options, observedSources: options.context?.sources || [] });
        const observed = this._observationResult(review, parsed.meta, file);
        if (observed) return memoryView(observed, options);
        if (!previous && review.target) this._attachFactTarget(parsed.meta, review.target, options);
        next = serializeMemoryFrontmatter(parsed.meta) + '\n' + parsed.body;
      }
      this._commit([{ file, before: previous ? previous.content : null, after: next }], 'write', options);
      return memoryView(this._read(file), options);
    });
  }

  setStatus(file, status, options = {}) {
    requireUser(options);
    if (!VALID_STATUS.has(status)) fail('MEMORY_SCHEMA', '不支持的记忆状态。');
    return this._lock(() => {
      const previous = this._read(file);
      if (!previous) fail('MEMORY_NOT_FOUND', '记忆文件不存在。');
      this._expected(previous, options);
      if (previous.meta.status === status && (status !== 'active' || previous.meta.confidence === 'user_confirmed')) return previous;
      const parsed = parseMemoryDocument(previous.content);
      if (parsed.errors.length) fail('MEMORY_SCHEMA', '请先修正记忆元数据。');
      const changes = [];
      if (status === 'active' && replacements(previous.meta).length) {
        // Validate every participant before producing changes or recovery data.
        const originals = this._replacementEntries(replacements(previous.meta), previous.meta, file, options);
        for (const original of originals) {
          const old = parseMemoryDocument(original.content);
          changes.push({ file: original.file, before: original.content,
            after: `${serializeMemoryFrontmatter({ ...old.meta, status: 'superseded' })}\n${old.body}` });
        }
      }
      changes.push({ file, before: previous.content,
        after: `${serializeMemoryFrontmatter({ ...parsed.meta, status, confidence: status === 'active' ? 'user_confirmed' : parsed.meta.confidence })}\n${parsed.body}` });
      const needsConfirmation = previous.meta.status === 'draft' || previous.meta.confidence === 'inferred';
      const undoFile = needsConfirmation && ['active', 'expired'].includes(status) ? file : null;
      if (status === 'active') {
        const original = replacements(previous.meta).length === 1 ? this._read(replacements(previous.meta)[0].file) : null;
        this._retireFactDrafts(changes, { meta: previous.meta, body: parsed.body, previous: original, context: { projectId: previous.meta.projectId } });
      }
      const result = this._commit(changes, 'status', { ...options, undoFile, decisions: this._factDecisions(changes, 'status') });
      return { ...this._read(file), ...result };
    });
  }

  archive(file, options = {}) { return this.remove(file, { ...options, permanent: false }); }

  purgeInactive(file, options = {}) {
    requireUser(options);
    return this._lock(() => {
      const previous = this._read(file);
      if (!previous || previous.revision !== options.expectedRevision
        || memoryHealth({ meta: previous.meta }, { now: this.now() }).state !== 'inactive') {
        fail('MEMORY_CONFLICT', '这条记忆的状态或内容已变化，请刷新回收站后重试。');
      }
      return this._purge(file, previous);
    });
  }

  purgeArchived(file, options = {}) {
    requireUser(options);
    return this._lock(() => {
      this._file(file);
      const snapshot = this.recovery.state.archives.find(item => sameFile(item.file, file));
      if (this._read(file) || !snapshot || typeof options.expectedArchiveId !== 'string'
        || snapshot.id !== options.expectedArchiveId) fail('MEMORY_CONFLICT', '这条记忆的移除状态已变化，请刷新回收站后重试。');
      return { ...this._purge(snapshot.file, null), purgedArchiveId: snapshot.id };
    });
  }

  remove(file, options = {}) {
    requireUser(options);
    return this._lock(() => {
      const previous = this._read(file);
      this._expected(previous, options);
      if (options.permanent === true) return this._purge(file, previous);
      if (!previous) return { file, archived: true, archiveId: null };
      const result = this._commit([{ file, before: previous.content, after: null }], 'archive', options);
      return { file, archived: true, ...result };
    });
  }

  archived(options = {}) {
    requireUser(options);
    return this._lock(() => this.recovery.state.archives.filter(snapshot => !this._read(snapshot.file)).map(snapshot => {
      const parsed = parseMemoryDocument(snapshot.content);
      return { file: snapshot.file, meta: parsed.meta, legacyFields: legacyFields(parsed),
        ...(options.presentation && memoryDisplay(snapshot.file, parsed.meta, parsed.body, identifyFact(parsed.meta, parsed.body))),
        archiveId: snapshot.id, createdAt: snapshot.createdAt };
    }).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.file.localeCompare(b.file)), { recover: options.readOnly !== true });
  }

  restoreArchived(file, archiveId, options = {}) {
    requireUser(options);
    return this._lock(() => {
      this._file(file);
      // Restoring an archive must never replace a live or recreated memory.
      if (this._read(file)) fail('MEMORY_CONFLICT', '已有同名记忆，无法恢复覆盖。');
      const snapshot = this.recovery.state.archives.find(item => sameFile(item.file, file));
      if (!snapshot || typeof archiveId !== 'string' || snapshot.id !== archiveId) fail('MEMORY_CONFLICT', '这条记忆的移除状态已变化，请刷新后重试。');
      this._commit([{ file: snapshot.file, before: null, after: snapshot.content }], 'restoreArchive', options);
      return this._read(snapshot.file);
    });
  }

  undo(file, undoId, options = {}) {
    requireUser(options);
    return this._lock(() => {
      this._file(file);
      const factUndo = this.recovery.state.factUndos?.find(item => item.id === undoId);
      const snapshot = factUndo || this.recovery.state.undo;
      if (!snapshot || Date.parse(snapshot.expiresAt) <= this.now()) fail('MEMORY_UNDO_EXPIRED', '这次操作已无法撤销，请刷新后查看当前记忆。');
      if (typeof undoId !== 'string' || snapshot.id !== undoId || !sameFile(snapshot.file, file)) fail('MEMORY_CONFLICT', '撤销目标已变化，请刷新后重试。');
      this._expected(this._read(file), options);
      const changes = snapshot.changes.map(change => {
        const current = this._read(change.file);
        if ((current?.revision || null) !== change.afterRevision) fail('MEMORY_CONFLICT', '关联记忆已发生变化，不能撤销这次操作。');
        return { file: change.file, before: current?.content ?? null, after: change.before };
      });
      for (const change of [...changes]) {
        if (!change.before) continue;
        const before = parseMemoryDocument(change.before);
        if (before.meta.status !== 'active') continue;
        this._retireFactDrafts(changes, { meta: before.meta, body: before.body, linkedOnly: true,
          previous: { file: change.file, revision: revision(change.before) }, context: { projectId: before.meta.projectId } });
      }
      this._commit(changes, 'undo', { ...options, decisions: this._factDecisions(changes, 'undo', snapshot) });
      return { file, revision: null, ...this._read(file), restoredFiles: changes.map(change => change.file) };
    });
  }

  writeIndex(content) {
    this._checkNode(this.dir, true);
    const abs = this._file('MEMORY.md', true);
    const stamp = diskVersion(this._checkNode(abs));
    if (!content && !stamp || this.writtenIndex?.stamp === stamp && this.writtenIndex.content === content) return;
    return this._lock(() => {
      if (!content) fs.rmSync(abs, { force: true });
      else if (!this._checkNode(abs) || fs.readFileSync(abs, 'utf8') !== content) this._atomic(abs, String(content));
      this.writtenIndex = { content, stamp: diskVersion(this._checkNode(abs)) };
    });
  }
}

function guardMemoryToolInput(toolName, input = {}, { memoryDir, cwd = process.cwd() } = {}) {
  if (!memoryDir) return null;
  cwd = typeof cwd === 'string' && cwd ? cwd : process.cwd();
  const name = String(toolName || '').split('__').pop();
  const read = /^(Read|Glob|Grep|LS)$/i.test(name);
  const write = /^(Write|Edit|MultiEdit|NotebookEdit|Delete|Move)$/i.test(name);
  if (!read && !write) return null;
  const win = /^[a-z]:[\\/]|^\\\\/i.test(memoryDir);
  const paths = win ? path.win32 : path.posix;
  const portable = (value) => {
    const normalized = String(value).replace(/\\/g, '/');
    return win ? normalized.replace(/^\/mnt\/([a-z])(?:\/|$)/i, (_, drive) => `${drive}:/`) : normalized;
  };
  const normalize = (value) => {
    let resolved = paths.resolve(portable(cwd), portable(value));
    let ancestor = resolved;
    const suffix = [];
    while (true) {
      try { resolved = paths.join(fs.realpathSync(ancestor), ...suffix); break; }
      catch (_) {
        const parent = paths.dirname(ancestor);
        if (parent === ancestor) break;
        suffix.unshift(paths.basename(ancestor)); ancestor = parent;
      }
    }
    return resolved.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
  };
  const root = normalize(memoryDir);
  const candidates = [input.file_path, input.path, input.notebook_path, input.destination, input.source];
  if (/^Glob$/i.test(name) && typeof input.pattern === 'string' && /[\\/]/.test(input.pattern)) candidates.push(input.pattern);
  if (Array.isArray(input.edits)) candidates.push(...input.edits.map((edit) => edit.file_path));
  if (read && !candidates.some(Boolean)) candidates.push(cwd);
  for (const candidate of candidates.filter((value) => typeof value === 'string' && value)) {
    const abs = normalize(candidate);
    const inside = abs === root || abs.startsWith(`${root}/`);
    const recursiveParent = /^(Glob|Grep|LS)$/i.test(name) && root.startsWith(`${abs}/`);
    const sdkMemory = /(?:^|\/)\.claude\/(?:projects\/[^/]+\/)?memory(?:\/|$)/i.test(abs);
    if (inside || recursiveParent || (write && sdkMemory)) {
      return { behavior: 'deny', message: '记忆由 Relay 管理，请使用 Relay 记忆工具；索引、归档和 SDK 记忆目录不能直接修改。' };
    }
  }
  return null;
}

module.exports = { MemoryStore, guardMemoryToolInput };
