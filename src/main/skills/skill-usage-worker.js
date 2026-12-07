'use strict';

const { parentPort, workerData } = require('worker_threads');
const fs = require('fs');
const path = require('path');
const { StringDecoder } = require('node:string_decoder');

const INDEX_VERSION = 2;
const MEMORY_ROOT = workerData.memoryDir ? path.resolve(String(workerData.memoryDir)) : '';
const CORRECTION_RE = /(不对|不是(?:这个|这样|我的意思)|我说的是|你理解错|搞错了|别再|不要再|怎么又|应该改成|应该是|重新来|并没有|仍然不对|还是不对|that'?s not what i meant|you misunderstood|not like that)/i;
const POSITIVE_RE = /(可以了|这次对了|这样就对了|很好|搞定了|谢谢|正是这样|works now|that works|perfect)/i;

function emptySkillStats() {
  return {
    useCount: 0, lastUsedAt: null,
    feedbackOpportunities: 0, correctionCount: 0, retryCount: 0,
    toolErrorCount: 0, positiveCount: 0, lastNegativeAt: null,
  };
}

function statsArrayToMap(items) {
  const map = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item.name !== 'string' || !item.name) continue;
    const value = emptySkillStats();
    for (const key of ['useCount', 'feedbackOpportunities', 'correctionCount', 'retryCount', 'toolErrorCount', 'positiveCount']) {
      value[key] = Math.max(0, Number(item[key]) || 0);
    }
    value.lastUsedAt = typeof item.lastUsedAt === 'string' ? item.lastUsedAt : null;
    value.lastNegativeAt = typeof item.lastNegativeAt === 'string' ? item.lastNegativeAt : null;
    map.set(item.name, value);
  }
  return map;
}

function statsMapToArray(map) {
  return [...map.entries()]
    .map(([name, value]) => ({
      name,
      ...emptySkillStats(),
      ...value,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function bumpSkillUse(map, name, timestamp) {
  const current = map.get(name) || emptySkillStats();
  current.useCount += 1;
  if (timestamp && (!current.lastUsedAt || timestamp > current.lastUsedAt)) {
    current.lastUsedAt = timestamp;
  }
  map.set(name, current);
}

function bumpSkillSignal(map, names, field, timestamp) {
  for (const name of new Set(Array.isArray(names) ? names : [])) {
    if (!name) continue;
    const current = map.get(name) || emptySkillStats();
    current[field] = Math.max(0, Number(current[field]) || 0) + 1;
    if (field === 'correctionCount' || field === 'retryCount' || field === 'toolErrorCount') {
      if (timestamp && (!current.lastNegativeAt || timestamp > current.lastNegativeAt)) current.lastNegativeAt = timestamp;
    }
    map.set(name, current);
  }
}

function statsMemoryArrayToMap(items) {
  const map = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item.name !== 'string' || !item.name) continue;
    map.set(item.name, {
      readCount: Math.max(0, Number(item.readCount) || 0),
      lastReadAt: typeof item.lastReadAt === 'string' ? item.lastReadAt : null,
    });
  }
  return map;
}

function memoryMapToArray(map) {
  return [...map.entries()].map(([name, value]) => ({ name, ...value })).sort((a, b) => a.name.localeCompare(b.name));
}

function bumpMemoryRead(map, name, timestamp) {
  const current = map.get(name) || { readCount: 0, lastReadAt: null };
  current.readCount += 1;
  if (timestamp && (!current.lastReadAt || timestamp > current.lastReadAt)) current.lastReadAt = timestamp;
  map.set(name, current);
}

function memoryFileFromInput(input) {
  if (!MEMORY_ROOT) return null;
  const candidate = input && (input.file_path || input.path);
  if (typeof candidate !== 'string' || !candidate) return null;
  let abs;
  try { abs = path.resolve(candidate); } catch (_) { return null; }
  const rel = path.relative(MEMORY_ROOT, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !rel.toLowerCase().endsWith('.md')) return null;
  const base = path.basename(rel);
  return base.toLowerCase() === 'memory.md' ? null : base;
}

function normalizeUserText(value) {
  let text = String(value || '');
  const taskMarker = '用户的任务：\n';
  if (text.includes(taskMarker)) text = text.slice(text.lastIndexOf(taskMarker) + taskMarker.length);
  // Relay 会在真实用户输入后追加运行须知、图片规则、飞书提示和长期记忆。
  // 这些固定文本若参与相似度计算，会让两条毫不相关的请求看起来高度相似。
  for (const marker of [
    '\n\n---\n用户上传了以下文件',
    '\n\n---\n[交互须知]',
    '\n\n---\n[图片处理须知]',
    '\n\n---\n[系统提示]',
    '\n\n---\n[长期记忆]',
  ]) {
    const at = text.indexOf(marker);
    if (at >= 0) text = text.slice(0, at);
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, 8000);
}

function textSimilarity(a, b) {
  const clean = (value) => String(value || '').toLowerCase().replace(/\s+/g, '').replace(/[^a-z0-9\u3400-\u9fff]/g, '');
  const left = clean(a), right = clean(b);
  if (left.length < 12 || right.length < 12) return 0;
  const grams = (value) => {
    const set = new Set();
    for (let i = 0; i < value.length - 1; i++) set.add(value.slice(i, i + 2));
    return set;
  };
  const x = grams(left), y = grams(right);
  let hit = 0;
  for (const token of x) if (y.has(token)) hit++;
  return hit / Math.max(1, x.size + y.size - hit);
}

function textBlocks(content) {
  return (Array.isArray(content) ? content : [])
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text).join('\n');
}

function recordUsage(data, skillStats, memoryStats, context) {
  const message = data && data.message;
  const blocks = message && Array.isArray(message.content) ? message.content : null;
  if (!blocks) return;
  const timestamp = typeof data.timestamp === 'string' ? data.timestamp : null;
  for (const block of blocks) {
    if (block && block.type === 'tool_use' && block.name === 'Skill') {
      const skill = block.input && block.input.skill;
      if (typeof skill === 'string' && skill) {
        bumpSkillUse(skillStats, skill, timestamp);
        if (!context.activeSkills.includes(skill)) context.activeSkills.push(skill);
      }
    }
    if (block && block.type === 'tool_use' && block.name === 'Read') {
      const file = memoryFileFromInput(block.input);
      if (file) bumpMemoryRead(memoryStats, file, timestamp);
    }
  }

  const role = message.role || data.type;
  if (role !== 'user') return;
  const toolErrors = blocks.filter((block) => block && block.type === 'tool_result' && block.is_error);
  if (toolErrors.length && context.activeSkills.length) {
    for (let i = 0; i < toolErrors.length; i++) bumpSkillSignal(skillStats, context.activeSkills, 'toolErrorCount', timestamp);
  }
  const userText = normalizeUserText(textBlocks(blocks));
  if (!userText) return; // tool_result 不是新一轮用户反馈
  if (context.activeSkills.length) {
    bumpSkillSignal(skillStats, context.activeSkills, 'feedbackOpportunities', timestamp);
    if (CORRECTION_RE.test(userText)) bumpSkillSignal(skillStats, context.activeSkills, 'correctionCount', timestamp);
    if (textSimilarity(userText, context.lastUserText) >= 0.72) bumpSkillSignal(skillStats, context.activeSkills, 'retryCount', timestamp);
    if (POSITIVE_RE.test(userText)) bumpSkillSignal(skillStats, context.activeSkills, 'positiveCount', timestamp);
  }
  context.activeSkills = [];
  context.lastUserText = userText;
}

async function collectJsonlFiles(root, integrity) {
  const files = [];
  const walk = async (dir) => {
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (_) { integrity.directoryErrors++; return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(full);
      else if (entry.isSymbolicLink()) integrity.directoryErrors++;
    }
  };
  await walk(root);
  files.sort();
  return files;
}

// Read only the snapshotted byte range. Keep the tail of one unfinished record
// between reads, including any incomplete UTF-8 sequence. Checkpoints use the
// original byte positions even when the input contains invalid UTF-8. This
// dedicated worker can read synchronously without blocking the UI or main loop.
function scanRange(file, start, end, buffer, skillStats, memoryStats, context) {
  let position = start, offset = start, parseErrors = 0;
  const pending = [];
  const decoder = new StringDecoder('utf8');
  if (position < end) {
    const handle = fs.openSync(file, 'r');
    try {
      while (position < end) {
        const length = Math.min(buffer.length, end - position);
        const bytesRead = fs.readSync(handle, buffer, 0, length, position);
        if (!bytesRead) break;
        const chunk = buffer.subarray(0, bytesRead);
        const lastNewline = chunk.lastIndexOf(0x0a);
        if (lastNewline >= 0) {
          const complete = decoder.write(chunk.subarray(0, lastNewline + 1));
          const lines = complete.split('\n');
          if (pending.length) {
            pending.push(lines[0]);
            lines[0] = pending.join('');
            pending.length = 0;
          }
          for (const line of lines) {
            if (!line.trim()) continue;
            let data;
            try { data = JSON.parse(line); } catch (_) { parseErrors++; continue; }
            recordUsage(data, skillStats, memoryStats, context);
          }
          offset = position + lastNewline + 1;
        }
        if (lastNewline + 1 < bytesRead) pending.push(decoder.write(chunk.subarray(lastNewline + 1)));
        position += bytesRead;
      }
    } finally {
      fs.closeSync(handle);
    }
  }
  // A valid final record need not end in a newline. Leave an incomplete tail
  // uncommitted so a later scan can pick it up once the writer finishes.
  if (offset < position) {
    pending.push(decoder.end());
    let data;
    try { data = JSON.parse(pending.join('')); } catch (_) { /* still being written */ }
    if (data !== undefined) {
      recordUsage(data, skillStats, memoryStats, context);
      offset = position;
    }
  }
  return { scanned: position - start, offset, parseErrors };
}

async function scan() {
  const projectsRoot = String(workerData.projectsRoot || '');
  const previous = workerData.previous && workerData.previous.version === INDEX_VERSION
    ? workerData.previous
    : { version: INDEX_VERSION, files: {} };
  const previousFiles = previous.files && typeof previous.files === 'object' ? previous.files : {};
  const nextFiles = Object.create(null);
  const integrity = { directoryErrors: 0, fileErrors: 0, parseErrors: 0, incompleteFiles: 0 };
  const targets = await collectJsonlFiles(projectsRoot, integrity);
  let changed = previous.version !== INDEX_VERSION;
  let scannedFiles = 0;
  let scannedBytes = 0;
  const readBuffer = Buffer.allocUnsafe(64 * 1024);

  for (const file of targets) {
    const relative = path.relative(projectsRoot, file);
    let stat;
    try { stat = await fs.promises.stat(file); } catch (_) { integrity.fileErrors++; continue; }
    const old = previousFiles[relative];
    const same = old
      && old.complete === true
      && Number(old.size) === stat.size
      && Math.round(Number(old.mtimeMs) || 0) === Math.round(stat.mtimeMs);
    if (same) {
      nextFiles[relative] = old;
      continue;
    }

    changed = true;
    scannedFiles += 1;
    const canAppend = old
      && old.complete === true
      && stat.size > Number(old.size)
      && Number(old.offset) >= 0
      && Number(old.offset) <= Number(old.size);
    const start = canAppend ? Number(old.offset) : 0;
    const skillStats = canAppend ? statsArrayToMap(old.skills) : new Map();
    const memoryStats = canAppend ? statsMemoryArrayToMap(old.memories) : new Map();
    const context = canAppend && old.context && typeof old.context === 'object'
      ? {
          lastUserText: String(old.context.lastUserText || ''),
          activeSkills: Array.isArray(old.context.activeSkills) ? [...old.context.activeSkills] : [],
        }
      : { lastUserText: '', activeSkills: [] };
    let range;
    try { range = scanRange(file, start, stat.size, readBuffer, skillStats, memoryStats, context); }
    catch (_) { integrity.fileErrors++; continue; }
    scannedBytes += range.scanned;
    integrity.parseErrors += range.parseErrors;
    let stable = range.scanned === stat.size - start;
    try {
      const after = await fs.promises.stat(file);
      stable = stable && after.size === stat.size && after.mtimeMs === stat.mtimeMs;
    } catch (_) { stable = false; }
    if (!stable) integrity.fileErrors++;
    const complete = stable && range.offset === stat.size && range.parseErrors === 0;
    if (!complete) integrity.incompleteFiles++;
    nextFiles[relative] = {
      complete,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      offset: range.offset,
      skills: statsMapToArray(skillStats),
      memories: memoryMapToArray(memoryStats),
      context,
    };
  }

  if (!changed) {
    const previousNames = Object.keys(previousFiles);
    changed = previousNames.length !== Object.keys(nextFiles).length
      || previousNames.some((name) => !nextFiles[name]);
  }

  const aggregate = new Map();
  for (const record of Object.values(nextFiles)) {
    for (const item of Array.isArray(record.skills) ? record.skills : []) {
      const current = aggregate.get(item.name) || emptySkillStats();
      for (const key of ['useCount', 'feedbackOpportunities', 'correctionCount', 'retryCount', 'toolErrorCount', 'positiveCount']) {
        current[key] += Number(item[key]) || 0;
      }
      if (item.lastUsedAt && (!current.lastUsedAt || item.lastUsedAt > current.lastUsedAt)) {
        current.lastUsedAt = item.lastUsedAt;
      }
      if (item.lastNegativeAt && (!current.lastNegativeAt || item.lastNegativeAt > current.lastNegativeAt)) {
        current.lastNegativeAt = item.lastNegativeAt;
      }
      aggregate.set(item.name, current);
    }
  }

  const memoryAggregate = new Map();
  for (const record of Object.values(nextFiles)) {
    for (const item of Array.isArray(record.memories) ? record.memories : []) {
      const current = memoryAggregate.get(item.name) || { readCount: 0, lastReadAt: null };
      current.readCount += Number(item.readCount) || 0;
      if (item.lastReadAt && (!current.lastReadAt || item.lastReadAt > current.lastReadAt)) current.lastReadAt = item.lastReadAt;
      memoryAggregate.set(item.name, current);
    }
  }

  return {
    index: {
      version: INDEX_VERSION,
      updatedAt: new Date().toISOString(),
      files: nextFiles,
      skills: statsMapToArray(aggregate),
      memories: memoryMapToArray(memoryAggregate),
    },
    changed,
    totalFiles: targets.length,
    scannedFiles,
    scannedBytes,
    complete: Object.values(integrity).every(count => count === 0),
    integrity,
  };
}

scan()
  .then((result) => parentPort.postMessage({ ok: true, ...result }))
  .catch(() => parentPort.postMessage({ ok: false, complete: false, message: '技能用量扫描失败', integrity: { scanErrors: 1 } }));
