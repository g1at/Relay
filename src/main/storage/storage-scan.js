'use strict';

const fs = process.versions.electron ? require('original-fs') : require('node:fs');
const path = require('node:path');
const { validConversationId, UUID, workspaceKey } = require('../projects/workspace-identity');
const { storageRoots, isWithinDirectory } = require('./storage-roots');

const labels = {
  process: '过程文件', output: '产出结果', history: '对话历史', ledger: '任务运行记录',
  inputs: '附件与参考素材', browser: '内置浏览器', sdk: 'SDK 运行文件', other: '其他应用数据',
};
const dataDirectories = new Map(Object.entries({
  checkpoints: ['process', '检查点'], 'delivery-progress': ['process', '交付进度暂存'],
  'task-ledger': ['ledger', '任务账本与事件'], 'media-tasks': ['ledger', '媒体任务记录'],
  generated_images: ['output', '生成的图片和视频'], attachments: ['inputs', '附件副本'],
  reference_images: ['inputs', '媒体参考图'], 'usage-stats': ['other', '使用统计索引'],
  logs: ['other', '应用日志'], 'memory-learning': ['other', '记忆学习记录'],
}));
const browserDirectories = new Map(Object.entries({
  'Service Worker': '网站 Service Worker 数据', 'Code Cache': '代码缓存', Cache: 'HTTP 缓存',
  IndexedDB: '网站数据库', GPUCache: '图形缓存', 'Local Storage': '网站本地存储', 'Session Storage': '网站会话存储',
}));
const sdkLabels = { tmp: 'SDK 临时文件', cache: 'SDK 缓存', debug: 'SDK 调试日志' };

function dataFile(base, components, folders) {
  const [top, child, nested] = components;
  const inDirectory = components.length > 1;
  const dir = inDirectory ? path.join(base, top) : base;
  if (top === 'history' && inDirectory) {
    const match = /^([\w-]+)\.json(?:\.parts)?$/.exec(child);
    if (match && match[1] !== 'index' && validConversationId(match[1])) {
      return { id: 'history', label: '会话历史', path: dir, conversationIds: [match[1]] };
    }
    return { id: 'history', label: '历史索引与其他历史数据', path: dir };
  }
  if (!inDirectory && /^history\.json(?:\.bak(?:-.+)?)?$/.test(top)) return { id: 'history', label: '旧版历史及备份', path: base };
  if (/^conversation-scratch(?:-[a-f\d]{8})?$/i.test(top) && inDirectory) {
    const id = folders.get(child) || (UUID.test(child) ? child.toLowerCase() : null);
    return { id: 'process', label: '会话过程文件', path: components.length > 2 ? path.join(dir, child) : dir, conversationIds: id ? [id] : [] };
  }
  if (top === 'browser' && inDirectory) {
    if (child === 'session' && components.length > 3 && browserDirectories.has(nested)) {
      return { id: 'browser', label: browserDirectories.get(nested), path: path.join(dir, child, nested) };
    }
    return child === 'session' && components.length > 2
      ? { id: 'browser', label: '其他网站数据', path: path.join(dir, child) }
      : { id: 'browser', label: '浏览器资料', path: dir };
  }
  if (top === 'sdk-runtime' && inDirectory) {
    return Object.hasOwn(sdkLabels, child) && components.length > 2
      ? { id: 'sdk', label: sdkLabels[child], path: path.join(dir, child) }
      : { id: 'sdk', label: '其他 SDK 运行文件', path: dir };
  }
  const known = dataDirectories.get(top);
  if (known && inDirectory) return { id: known[0], label: known[1], path: dir };
  return { id: 'other', label: inDirectory ? top : '设置与应用文件', path: dir };
}

function classify(root, file, folders) {
  const parts = path.relative(root.path, file).split(path.sep);
  if (root.kind === 'data') return dataFile(root.path, parts, folders);
  if (root.kind === 'workspace') {
    const output = parts.length > 1 && parts[0] === 'outputs';
    return { id: output ? 'output' : 'other', label: output ? '会话成果目录' : '其他托管工作区文件',
      path: output ? path.join(root.path, 'outputs') : root.path, conversationIds: root.conversationIds };
  }
  const id = root.kind === 'scratch' ? 'process' : root.kind === 'output' ? 'output' : root.category;
  return { id: Object.hasOwn(labels, id) ? id : 'other', label: root.label, path: root.path, conversationIds: root.conversationIds };
}

// Called in a dedicated worker. Directory iteration and stat are physical FS
// operations even in packaged Electron (archives count as one regular file).
async function scanStorage(input, { onProgress, hardlinks = new Set() } = {}) {
  let bytes = 0, files = 0, issueCount = 0, lastProgress = 0;
  const issues = [], locations = [];
  const categories = new Map(Object.entries(labels).map(([id, label]) =>
    [id, { id, label, bytes: 0, files: 0, entries: new Map() }]));
  function issue(where, code) {
    issueCount++;
    if (issues.length < 128) issues.push({ path: where, code });
  }
  function progress(phase, label, force = false) {
    const now = Date.now();
    if (onProgress && (force || now - lastProgress >= 150)) {
      lastProgress = now;
      const summary = [...categories.values()].map(({ id, label, bytes, files }) => ({ id, label, bytes, files }));
      onProgress({ bytes, files, phase, label, categories: summary });
    }
  }
  progress('roots', '正在核实存储位置', true);
  const { roots, folders, externalProjects } = await storageRoots(input, issue, () => progress('roots', '正在核实存储位置'));
  for (const [rootKey, root] of roots) {
    const location = { path: root.path, label: root.label, bytes: 0, files: 0, conversationIds: [...root.conversationIds] };
    locations.push(location);
    const pending = [root.path];
    while (pending.length) {
      const dir = pending.pop(), key = workspaceKey(dir);
      if (key !== rootKey && (roots.has(key) || externalProjects.has(key))) continue;
      let handle;
      try {
        // Never descend through a link/junction, including a directory which
        // disappeared and was replaced while earlier siblings were being read.
        const stat = fs.lstatSync(dir);
        if (stat.isSymbolicLink() || !stat.isDirectory() || workspaceKey(fs.realpathSync.native(dir)) !== key) {
          issue(dir, 'DIRECTORY_CHANGED'); continue;
        }
        handle = fs.opendirSync(dir);
        for (let item = handle.readSync(); item; item = handle.readSync()) {
          if (item.isSymbolicLink()) continue;
          const file = path.join(dir, item.name);
          if (item.isDirectory()) { pending.push(file); continue; }
          if (!item.isFile()) continue;
          try {
            const stat = fs.lstatSync(file, { bigint: true });
            if (!stat.isFile()) continue;
            if (stat.nlink > 1n && stat.ino !== 0n) {
              const identity = stat.dev + ':' + stat.ino;
              if (hardlinks.has(identity)) continue;
              hardlinks.add(identity);
            }
            const info = classify(root, file, folders);
            const category = categories.get(info.id);
            const ids = [...(info.conversationIds || [])];
            const id = JSON.stringify([info.path, info.label, ids]);
            let entry = category.entries.get(id);
            if (!entry) {
              entry = { label: info.label, path: info.path, files: 0, bytes: 0,
                ...(ids.length ? { conversationId: ids[0], conversationIds: ids } : {}) };
              category.entries.set(id, entry);
            }
            const size = Number(stat.size);
            files++; bytes += size;
            entry.files++; entry.bytes += size;
            category.files++; category.bytes += size;
            location.files++; location.bytes += size;
          } catch (error) { issue(file, error.code || 'READ_FAILED'); }
          progress('scan', root.label);
        }
      } catch (error) { issue(dir, error.code || 'READ_FAILED'); }
      finally { if (handle) handle.closeSync(); }
      progress('scan', root.label);
    }
  }
  const largestFirst = (a, b) => b.bytes - a.bytes || a.label.localeCompare(b.label) || (a.path || '').localeCompare(b.path || '');
  const rows = [...categories.values()].map(category => ({
    ...category, entries: [...category.entries.values()].sort(largestFirst),
  })).sort(largestFirst);
  progress('scan', '已统计文件', true);
  return { bytes, files, categories: rows, locations: locations.sort(largestFirst), issues, issueCount, partial: issueCount > 0 };
}

module.exports = { scanStorage, isWithinDirectory };
