'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('node:crypto');
const HistoryRecord = require('./history-record');
const { createHistoryPageReader } = require('./history-page-reader');

function createHistoryStore({
  getUserDataDir, recoverLegacyOutput, canWrite = () => true,
}) {
  let HISTORY_DIR = null;
  let indexCache = null;
  let indexNeedsRebuild = false;
  // The header keeps metadata and short turn references for routing and the
  // first legacy append. Full turns stay on disk.
  let historyHeader = null;
  const swept = new Set();
  const readPage = createHistoryPageReader();
  function fileVersion(file) {
    const stat = fs.statSync(file, { bigint: true });
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  }
  function getHistoryDir() {
    if (!HISTORY_DIR) HISTORY_DIR = path.join(getUserDataDir(), 'history');
    if (!fs.existsSync(HISTORY_DIR)) { try { fs.mkdirSync(HISTORY_DIR, { recursive: true }); } catch (_) {} }
    return HISTORY_DIR;
  }

  function historyIndexPath() { return path.join(getHistoryDir(), 'index.json'); }

  function convFilePath(id) {
    return path.join(getHistoryDir(), String(id).replace(/[^\w-]/g, '_') + '.json');
  }

  function writeJsonAtomic(file, obj) {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }

  function convMeta(c) {
    return {
      id: c.id,
      title: c.title,
      sessionId: c.sessionId || null,
      createdAt: c.createdAt || null,
      updatedAt: c.updatedAt || null,
      turnCount: Array.isArray(c.turns) ? c.turns.length : 0,
      kind: c.kind || 'chat',
      mode: c.mode || 'plain',
      fromScheduled: c.fromScheduled || null,
      pinned: !!c.pinned,
    };
  }

  function indexSnapshot(items, signature) {
    const positions = new Map();
    for (let i = 0; i < items.length; i++) if (!positions.has(items[i]?.id)) positions.set(items[i]?.id, i);
    return { items, serialized: null, signature, positions };
  }

  function readIndexSnapshot() {
    if (indexNeedsRebuild) {
      const items = rebuildHistoryIndex();
      return indexCache || indexSnapshot(items, null);
    }
    try {
      const signature = fileVersion(historyIndexPath());
      if (indexCache?.signature === signature) return indexCache;
      const data = JSON.parse(fs.readFileSync(historyIndexPath(), 'utf8'));
      if (!data || !Array.isArray(data.items)) throw new Error('历史索引格式无效');
      indexCache = indexSnapshot(data.items, signature);
      return indexCache;
    } catch (e) {
      indexCache = null;
      console.warn('[history] 索引读取失败,将重建: %s', e.message);
    }
    const items = rebuildHistoryIndex(); // 正文仍是索引缺失/损坏时的权威来源。
    return indexCache || indexSnapshot(items, null);
  }

  function readHistoryIndex() {
    // Callers receive detached metadata; only the private snapshot is cached.
    // A filesystem signature preserves visibility of external/rollback writes.
    const snapshot = readIndexSnapshot();
    if (snapshot.serialized === null) snapshot.serialized = JSON.stringify(snapshot.items);
    return JSON.parse(snapshot.serialized);
  }

  function hasIndexedConversation(id) {
    return readIndexSnapshot().positions.has(id);
  }

  function commitHistoryIndex(items, owned = false) {
    try {
      // Internal updates already own their metadata. Detach public inputs once,
      // without cloning every unchanged entry on each conversation save.
      const detached = owned ? items : JSON.parse(JSON.stringify(items));
      writeJsonAtomic(historyIndexPath(), { version: 2, items: detached });
      indexCache = indexSnapshot(detached, fileVersion(historyIndexPath()));
      indexNeedsRebuild = false;
    } catch (e) {
      indexCache = null;
      // A conversation body may already be committed while the old index is
      // still valid JSON. Repair from bodies on the next read after a failure.
      indexNeedsRebuild = true;
      console.error('[history] 索引写入失败:', e.message);
    }
  }

  function writeHistoryIndex(items) { commitHistoryIndex(items); }

  function rebuildHistoryIndex() {
    const items = [];
    try {
      for (const name of fs.readdirSync(getHistoryDir())) {
        if (!name.endsWith('.json') || name === 'index.json') continue;
        try {
          const c = JSON.parse(fs.readFileSync(path.join(getHistoryDir(), name), 'utf8'));
          if (HistoryRecord.isManifest(c)) items.push(convMeta({ ...c.record, turns: c.turns }));
          else if (c && c.id) items.push(convMeta(c));
        } catch (e) { console.error('[history] 会话文件解析失败,跳过:', name, e.message); }
      }
    } catch (_) {}
    writeHistoryIndex(items);
    return items;
  }

  function cacheLegacyHeader(file, stamp, raw, refs = (raw.turns || []).map(HistoryRecord.turnReference)) {
    historyHeader = { file, stamp, legacy: true, raw: { ...HistoryRecord.clone(HistoryRecord.metadata(raw)), turns: refs } };
  }

  function loadConversation(id, options) {
    try {
      const file = convFilePath(id);
      if (options?.metadataOnly) {
        const stamp = fileVersion(file);
        if (historyHeader?.file !== file || historyHeader.stamp !== stamp) {
          const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
          const manifest = HistoryRecord.isManifest(raw);
          if ((manifest ? raw.record : raw)?.id !== id) throw Error('会话标识与正文不匹配');
          if (manifest) {
            HistoryRecord.checkManifest(raw);
            historyHeader = { file, stamp, raw: raw.record, legacy: false };
          } else cacheLegacyHeader(file, stamp, raw);
        }
        // Only explicit full reads expose turns. A caller using this route
        // cannot accidentally supply identity-only turns to a text bridge.
        return HistoryRecord.clone(HistoryRecord.metadata(historyHeader.raw));
      }
      const conversation = HistoryRecord.hydrateSync(file, JSON.parse(fs.readFileSync(file, 'utf8')));
      try { return recoverLegacyOutput(conversation, { rootDir: path.join(getUserDataDir(), 'task-ledger') }); }
      catch (_) { return conversation; }
    } catch (e) {
      // 新会话尚未落盘、已删除会话仍被任务账本引用时，缺失正文是正常的查询结果。
      // 只容忍 ENOENT；权限、I/O 和 JSON 损坏仍需保留诊断。
      if (e.code !== 'ENOENT') console.warn('[history] 加载会话失败: %s id=%s', e.message, id);
      return null;
    }
  }

  function commitRecord(file, raw, old, record, changed) {
    const legacyReferences = historyHeader?.legacy && historyHeader.raw === raw ? raw.turns : null;
    const manifest = HistoryRecord.commitRecord(file, raw, old, record, changed, writeJsonAtomic, legacyReferences);
    if (manifest && !swept.has(file)) {
      try {
        HistoryRecord.sweepParts(file, manifest);
        swept.add(file);
        if (swept.size > 512) swept.delete(swept.values().next().value);
      } catch (error) { console.warn('[history] 暂不能清理旧分片:', error.code || error.message); }
    }
    return manifest;
  }

  function persistConversationRecord(conv) {
    if (!canWrite(conv?.id)) return false;
    if (conv.historyPage || conv.turns?.some(turn => turn?.$historyStub)) throw new Error('分页视图不能作为完整历史保存');
    const file = convFilePath(conv.id);
    if (!fs.existsSync(file) || !Array.isArray(conv.turns)) writeJsonAtomic(file, conv);
    else {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const old = HistoryRecord.shell(file, raw, () => true);
      commitRecord(file, raw, old, conv, conv.turns.keys());
    }
    updateIndex(conv);
  }

  function updateIndex(conv) {
    const snapshot = readIndexSnapshot();
    const i = snapshot.positions.get(conv.id), metadata = JSON.parse(JSON.stringify(convMeta(conv)));
    // Output/parameter edits often leave sidebar metadata unchanged. The body
    // is already committed; avoid rewriting the whole library for those edits.
    if (i !== undefined && JSON.stringify(snapshot.items[i]) === JSON.stringify(metadata)) return;
    const items = snapshot.items.slice();
    if (i !== undefined) items[i] = metadata; else items.unshift(metadata);
    commitHistoryIndex(items, true);
  }

  function revisions(file, raw) {
    // Only earlier turns determine whether a compact completion can reuse the
    // renderer snapshot. Changes to the current run and metadata are returned.
    let baseline;
    function base() {
      if (baseline) return baseline;
      const stat = fs.statSync(HistoryRecord.isManifest(raw) ? HistoryRecord.partFile(file, raw.base) : file, { bigint: true });
      return baseline = [stat.ino, stat.size, stat.mtimeNs].join(':');
    }
    const refs = raw.turns || [], digest = createHash('sha256');
    const version = (ref, index) => HistoryRecord.isManifest(raw) && ref.blob ? ref.blob : base() + ':' + index;
    for (let i = 0; i + 1 < refs.length; i++) digest.update(version(refs[i], i) + '\n');
    return { historyRevision: digest.digest('base64url'), historyTailRevision: refs.length ? version(refs.at(-1), refs.length - 1) : null };
  }

  // All selection, identity checks, native ownership guards and publication run
  // synchronously on the history-owning main thread. Unselected turn bodies
  // are represented only by identity and cannot be accidentally persisted.
  function withTurnChanges(id, select, operation) {
    if (!canWrite(id)) throw Object.assign(new Error('会话暂不可写'), { code: 'CONVERSATION_DELETING' });
    const file = convFilePath(id);
    let raw, stamp;
    try {
      stamp = fileVersion(file);
      if (historyHeader?.legacy && historyHeader.file === file && historyHeader.stamp === stamp
          && !historyHeader.raw.turns.some(select)) raw = historyHeader.raw;
      else raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    catch (error) {
      if (error.code === 'ENOENT') throw Object.assign(new Error('会话不存在'), { code: 'CONVERSATION_NOT_FOUND' });
      throw error;
    }
    if ((HistoryRecord.isManifest(raw) ? raw.record : raw)?.id !== id) throw new Error('会话标识与正文不匹配');
    const changed = new Set();
    const old = HistoryRecord.shell(file, raw, (ref, index) => {
      if (!select(ref, index)) return false;
      changed.add(index); return true;
    });
    const previous = revisions(file, raw);
    let current = previous;
    let recovered = old;
    try { recovered = recoverLegacyOutput?.(old, { rootDir: path.join(getUserDataDir(), 'task-ledger') }) || old; } catch (_) {}
    const draft = HistoryRecord.clone(recovered);
    const commit = record => {
      if (!canWrite(id) || fileVersion(file) !== stamp) {
        throw Object.assign(new Error('保存期间对话已变化，请重试'), { code: 'HISTORY_DELTA_CONFLICT' });
      }
      for (let i = old.turns.length; i < record.turns.length; i++) changed.add(i);
      const published = commitRecord(file, raw, old, record, changed);
      updateIndex(record);
      if (published) current = revisions(file, published);
      return true;
    };
    const result = operation(draft, recovered, commit, previous.historyRevision, previous.historyTailRevision);
    return { ...result, ...current, previousRevision: previous.historyRevision, previousTailRevision: previous.historyTailRevision };
  }

  function revisionFor(id) {
    const file = convFilePath(id);
    return revisions(file, JSON.parse(fs.readFileSync(file, 'utf8')));
  }

  // The manifest and its immutable part identities are the durable change
  // journal. An idle maintenance run only stats the manifest. A legacy
  // document's original inode becomes the baseline on its first delta write.
  function learningVersion(id) {
    try { return fileVersion(convFilePath(id)); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }

  function readLearningTurns(id, select) {
    const file = convFilePath(id);
    let raw;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    const manifest = HistoryRecord.isManifest(raw);
    if ((manifest ? raw.record : raw)?.id !== id) throw new Error('会话标识与正文不匹配');
    let base;
    const turnVersions = (raw.turns || []).map((ref, index) => {
      if (manifest && ref.blob) return ref.blob;
      if (!base) {
        const stat = fs.statSync(manifest ? HistoryRecord.partFile(file, raw.base) : file, { bigint: true });
        base = [stat.ino, stat.size, stat.mtimeNs].join(':');
      }
      return base + ':' + (manifest ? ref.baseIndex : index);
    });
    const first = HistoryRecord.memoryLearningStart((manifest ? raw.record : raw).memoryLearningBoundary, raw.turns || []);
    const selected = HistoryRecord.shell(file, raw, (ref, index) => select(ref, index, turnVersions[index], index < first) && index >= first);
    let recovered = selected;
    try { recovered = recoverLegacyOutput?.(selected, { rootDir: path.join(getUserDataDir(), 'task-ledger') }) || selected; } catch (_) {}
    return { ...recovered, turnVersions };
  }

  function loadForRenderer(id) {
    const file = convFilePath(id);
    let raw, version;
    try { version = fileVersion(file); raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (_) { return loadConversation(id); }
    const stamp = revisions(file, raw);
    if (!HistoryRecord.isManifest(raw) && Array.isArray(raw.turns)) {
      cacheLegacyHeader(file, version, raw);
    }
    const record = HistoryRecord.hydrateSync(file, raw);
    let recovered = record;
    try { recovered = recoverLegacyOutput(record, { rootDir: path.join(getUserDataDir(), 'task-ledger') }); } catch (_) {}
    return { ...recovered, ...stamp };
  }

  async function loadPageForRenderer(id, options = {}) {
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(id) || id.toLowerCase() === 'index') return null;
    const file = convFilePath(id);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { raw, version, record, turnRefs } = await readPage(file, id, options);
        if (record.kind === 'create') return loadForRenderer(id);
        if (fileVersion(file) !== version) throw Object.assign(new Error('历史已更新'), { code: 'HISTORY_PAGE_CHANGED' });
        const stamp = revisions(file, raw);
        if (!HistoryRecord.isManifest(raw)) {
          cacheLegacyHeader(file, version, raw, turnRefs);
        }
        let recovered = record;
        try { recovered = recoverLegacyOutput?.(record, { rootDir: path.join(getUserDataDir(), 'task-ledger') }) || record; } catch (_) {}
        return { ...recovered, ...stamp };
      } catch (error) {
        if (!attempt && (error.code === 'HISTORY_PAGE_CHANGED' || error.code === 'ENOENT')) continue;
        if (error.code === 'ENOENT' && !fs.existsSync(file)) return null;
        throw error;
      }
    }
  }

  async function readReferencePage(id, options) {
    if (options.identitiesOnly) {
      // Even a sparse selection from a long conversation can usually be bound
      // using the manifest/legacy index, without opening any turn bodies.
      const { raw, record, version } = await readPage(convFilePath(id), id, { indexes: [], revision: options.revision }, true);
      return { title: record.title, total: record.historyPage.total, revision: version,
        identities: (raw.turns || []).map(HistoryRecord.identity) };
    }
    const { raw, record, version } = await readPage(convFilePath(id), id, options, true);
    // Recover only persisted answer evidence. A reference does not need the
    // running session, task journal, or attachments from the source workspace.
    const recovered = recoverLegacyOutput?.(record) || record;
    return { title: recovered.title, kind: recovered.kind, turns: recovered.turns, total: record.historyPage.total, revision: version,
      ...(options.includeIdentities ? { identities: (raw.turns || []).map(HistoryRecord.identity) } : {}) };
  }

  function removeConversationRecord(id, { loadRecord = true } = {}) {
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(id) || id.toLowerCase() === 'index') {
      throw Object.assign(new Error('会话标识无效'), { code: 'INVALID_CONVERSATION_ID' });
    }
    // Ordinary deletion needs no transcript, legacy recovery, or global rebuild.
    const conversation = loadRecord ? loadConversation(id) : null;
    let index;
    try {
      index = JSON.parse(fs.readFileSync(historyIndexPath(), 'utf8'));
      if (!index || !Array.isArray(index.items)) throw new Error('历史索引格式无效');
    } catch (cause) {
      throw Object.assign(new Error('历史索引暂不可用，会话记录已保留'), { code: 'HISTORY_INDEX_UNAVAILABLE', cause });
    }
    const items = index.items;
    const sameId = value => value === id || (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
      && typeof value === 'string' && value.toLowerCase() === id.toLowerCase());
    // Commit the small index first so a write failure cannot lose the body.
    // Both operations are synchronous: another history write cannot interleave
    // with the removal or its rollback. Filesystem workspaces are independent.
    writeJsonAtomic(historyIndexPath(), { version: 2, items: items.filter(item => !sameId(item.id)) });
    try {
      // The disposable search projection contains a copy of visible messages.
      // Remove it before the body, so a cache cleanup failure can still restore
      // the index without losing the original conversation. A concurrent worker
      // also checks the body after installing a projection and removes late writes.
      const searchDir = path.join(getHistoryDir(), '.search-index');
      let searchStat;
      try { searchStat = fs.lstatSync(searchDir); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (searchStat?.isDirectory() && !searchStat.isSymbolicLink()) {
        fs.rmSync(path.join(searchDir, id + '.json'), { force: true });
        for (const name of fs.readdirSync(searchDir)) {
          const temporary = /^\.([a-z0-9][a-z0-9_-]{0,127})\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.tmp$/i.exec(name);
          if (temporary && sameId(temporary[1])) fs.rmSync(path.join(searchDir, name), { force: true });
        }
      }
      fs.rmSync(convFilePath(id), { force: true });
    }
    catch (error) {
      try { writeJsonAtomic(historyIndexPath(), { version: 2, items }); }
      catch (rollbackError) {
        throw Object.assign(new Error(`删除会话历史失败，正文已保留，但恢复历史索引失败：${rollbackError.message}`), {
          code: 'HISTORY_DELETE_ROLLBACK_FAILED', cause: error, rollbackError,
        });
      }
      throw error;
    }
    if (historyHeader?.file === convFilePath(id)) historyHeader = null;
    readPage.forget(convFilePath(id));
    swept.delete(convFilePath(id));
    const parts = HistoryRecord.partsDir(convFilePath(id));
    if (fs.existsSync(parts)) fs.rmSync(parts, { recursive: true, force: true });
    return conversation;
  }

  function forEachConversation(fn) {
    const items = [...readHistoryIndex()].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    for (const m of items) {
      const c = loadConversation(m.id);
      if (!c) continue;
      if (fn(c) === false) return;
    }
  }

  function migrateHistoryV1() {
    const legacy = path.join(getUserDataDir(), 'history.json');
    if (!fs.existsSync(legacy)) return;
    try {
      const d = JSON.parse(fs.readFileSync(legacy, 'utf8'));
      const convs = Array.isArray(d && d.conversations) ? d.conversations : [];
      let n = 0;
      for (const c of convs) {
        if (!c || !c.id || !canWrite(c.id)) continue;
        if (fs.existsSync(convFilePath(c.id))) continue;   // 上次迁移中断过 → 跳过已迁条目
        writeJsonAtomic(convFilePath(c.id), c);
        n++;
      }
      rebuildHistoryIndex();
      // 改名保底(不删)。.bak 已存在(极端:迁移后用户又放回一个 history.json)则带时间戳避让。
      const bak = legacy + '.bak';
      try { fs.renameSync(legacy, fs.existsSync(bak) ? `${legacy}.bak-${Date.now()}` : bak); } catch (_) {}
      console.log(`[history] v1 迁移完成:${n} 条会话已转为目录式存储`);
    } catch (e) {
      console.error('[history] v1 迁移失败(原文件保留,下次启动重试):', e.message);
    }
  }
  return { getHistoryDir, historyIndexPath, convFilePath, writeJsonAtomic, convMeta, readHistoryIndex, hasIndexedConversation, writeHistoryIndex, rebuildHistoryIndex, loadConversation, loadForRenderer, loadPageForRenderer, readReferencePage, revisionFor, learningVersion, readLearningTurns, withTurnChanges, persistConversationRecord, removeConversationRecord, forEachConversation, migrateHistoryV1 };
}

module.exports = { createHistoryStore };
