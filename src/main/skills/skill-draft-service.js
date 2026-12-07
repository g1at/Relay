'use strict';

const crypto = require('crypto');
const { updateLearningEvidence, learningDirectory, proposalDirectory, observationDirectories } = require('./skill-learning-evidence');
const fs = require('fs');
const path = require('path');

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SAFE_SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SUPPORT_DIRS = new Set(['scripts', 'references', 'templates', 'assets']);
const MAX_FILES = 5000;
const MAX_PACKAGE_BYTES = 250 * 1024 * 1024;
const MAX_FILE_BYTES = 50 * 1024 * 1024;

class SkillDraftError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'SkillDraftError';
    this.code = code;
    if (details != null) this.details = details;
  }
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function randomToken() {
  return crypto.randomBytes(8).toString('hex');
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomToken()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), 'utf8');
  try {
    fs.renameSync(temp, file);
  } catch (error) {
    // Windows does not consistently allow rename() to replace an existing file.
    if (!fs.existsSync(file)) throw error;
    const previous = `${file}.${process.pid}.${randomToken()}.old`;
    fs.renameSync(file, previous);
    try {
      fs.renameSync(temp, file);
      try { fs.rmSync(previous, { force: true }); } catch (_) {}
    } catch (replaceError) {
      try { if (!fs.existsSync(file)) fs.renameSync(previous, file); } catch (_) {}
      throw replaceError;
    }
  } finally {
    try { fs.rmSync(temp, { force: true }); } catch (_) {}
  }
}

function assertSafeId(value, label = 'id') {
  const id = String(value || '');
  if (!SAFE_ID.test(id) || id === '.' || id === '..') {
    throw new SkillDraftError('INVALID_ID', `Invalid ${label}`);
  }
  return id;
}

function assertSafeSkillName(value) {
  const name = String(value || '');
  if (!SAFE_SKILL_NAME.test(name) || name === '.' || name === '..' || name.startsWith('.')) {
    throw new SkillDraftError('INVALID_SKILL_NAME', 'Invalid skill name');
  }
  assertWindowsSafeSegment(name);
  return name;
}

function assertWindowsSafeSegment(segment) {
  const value = String(segment || '');
  if (!value || /[<>:"|?*\x00-\x1f]/.test(value) || /[. ]$/.test(value)) {
    throw new SkillDraftError('UNSAFE_PACKAGE_PATH', `Unsafe package path segment: ${value}`);
  }
  const base = value.split('.')[0].toUpperCase();
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(base)) {
    throw new SkillDraftError('UNSAFE_PACKAGE_PATH', `Windows reserved package path: ${value}`);
  }
}

function isWithin(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function toPosix(relativePath) {
  return String(relativePath).split(path.sep).join('/');
}

function sameManifest(left, right) {
  return !!left && !!right
    && !!left.exists === !!right.exists
    && (left.exists ? left.treeHash === right.treeHash : true);
}

function draftFingerprint(skillName, base, proposed) {
  return sha256(Buffer.from(JSON.stringify([skillName, base && base.exists ? base.treeHash : null, proposed && proposed.treeHash])));
}

function draftSourceFields(record) {
  const sourceCount = record.sourceCount || 1;
  const sources = Array.isArray(record.sources) ? record.sources : [
    { sourceRef: clone(record.sourceRef), note: record.note || '', at: record.createdAt, count: sourceCount },
  ];
  return { sourceCount, sources, fingerprint: record.fingerprint || draftFingerprint(record.skillName, record.base, record.proposed) };
}

function reviewSummary(record) {
  const { id, skillName, operation, status, createdAt, updatedAt, sourceRef, note, changes } = record;
  return {
    id, skillName, operation, status, createdAt, updatedAt, sourceRef, note, changes,
    behaviorSummary: record.behaviorSummary || changedFileSummary(changes),
    learning: record.learning || null,
    ...draftSourceFields(record), proposed: { treeHash: record.proposed?.treeHash },
    readiness: (status || 'draft') === 'draft' ? 'checking' : status, canPublish: false,
  };
}

function changedFileSummary(changes = {}) {
  return [['added', '新增'], ['modified', '更新'], ['removed', '移除'], ['modeChanged', '更改权限']]
    .flatMap(([key, verb]) => {
      const files = changes?.[key] || [];
      if (!files.length) return [];
      return [verb + ' ' + files.slice(0, 2).join('、') + (files.length > 2 ? ' 等 ' + files.length + ' 个文件' : '')];
    }).join('，') || '调整技能包目录';
}

// Skill examples and comments can quote the same words as an instruction.
function* skillProseLines(body) {
  let fence = '';
  for (const raw of body.replace(/<!--[^]*?(?:-->|$)/g, '').split('\n')) {
    const line = raw.trim();
    const marker = line.match(/^(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (line.startsWith(fence) && /^[`~]+$/.test(line)) fence = '';
      continue;
    }
    if (fence || !line || /^(?: {4}|\t)/.test(raw) || /^(?:#|<|>|\||!\[|[-*_=]{3,}$)/.test(line)) continue;
    yield line.replace(/^(?:[-*+] |\d+[.)] )/, '');
  }
}

// Quote a changed instruction from the verified snapshots. File-only changes and
// large documents keep their manifest summary without guessing at their purpose.
function skillBehaviorSummary(directory, record) {
  const fallback = changedFileSummary(record.changes);
  if (![...(record.changes?.added || []), ...(record.changes?.modified || [])].includes('SKILL.md')) return fallback;
  function readMarkdown(version) {
    const entry = record[version]?.files?.find(file => file.path === 'SKILL.md');
    if (!entry) return { fields: {}, body: '' };
    if (entry.size > 128 * 1024) return null;
    const file = path.join(directory, version, 'SKILL.md');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size !== entry.size) return null;
    const bytes = fs.readFileSync(file);
    return sha256(bytes) === entry.sha256 ? parseSkillFrontmatter(bytes.toString('utf8')) : null;
  }
  function lines(body) {
    const result = new Set();
    for (const line of skillProseLines(body)) {
      const clean = line.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\*\*(.+?)\*\*/g, '$1').trim();
      if (clean) result.add(clean);
    }
    return result;
  }
  const excerpt = value => value.length > 92 ? value.slice(0, 91) + '…' : value;
  try {
    const before = readMarkdown('base'), after = readMarkdown('proposed');
    if (!before || !after) return fallback;
    const previous = lines(before.body), next = lines(after.body);
    for (const line of next) if (!previous.has(line)) return excerpt(line);
    for (const line of previous) if (!next.has(line)) return '移除要求：' + excerpt(line);
    if (typeof after.fields.description === 'string' && after.fields.description !== before.fields.description) {
      return '更新技能描述：' + excerpt(after.fields.description);
    }
  } catch (_) { /* Missing or unreadable snapshots retain the file summary. */ }
  return fallback;
}

// Merge package trees by path. Text edits must have unambiguous, disjoint
// line boundaries; overlapping edits and structural conflicts need a decision.
function packageTree(root, manifest) {
  if (!manifest.exists) return null;
  const tree = { kind: 'directory', mode: null, children: new Map() };
  function parentFor(relative) {
    const parts = relative.split('/');
    const name = parts.pop();
    let parent = tree;
    for (const part of parts) parent = parent.children.get(part);
    return { parent, name };
  }
  for (const entry of [...manifest.directories].sort((a, b) => a.path.split('/').length - b.path.split('/').length)) {
    const { parent, name } = parentFor(entry.path);
    parent.children.set(name, { kind: 'directory', mode: entry.mode, children: new Map() });
  }
  for (const entry of manifest.files) {
    const { parent, name } = parentFor(entry.path);
    parent.children.set(name, { kind: 'file', mode: entry.mode, sha256: entry.sha256, size: entry.size, source: path.join(root, ...entry.path.split('/')) });
  }
  return tree;
}

function sameNode(left, right) {
  if (!left || !right) return left === right;
  if (left.kind !== right.kind || left.mode !== right.mode) return false;
  if (left.kind === 'file') return left.sha256 === right.sha256 && left.size === right.size;
  if (left.children.size !== right.children.size) return false;
  return [...left.children].every(([name, child]) => sameNode(child, right.children.get(name) || null));
}

function conflictText(node) {
  if (!node) return { text: null, binary: false };
  if (node.kind !== 'file' || node.size > 256 * 1024) return { text: null, binary: true };
  const buffer = fs.readFileSync(node.source);
  const text = buffer.toString('utf8');
  if (buffer.includes(0) || !Buffer.from(text, 'utf8').equals(buffer)) return { text: null, binary: true };
  return { text, binary: false };
}

function conflictVersion(node) {
  if (!node) return { exists: false, kind: null };
  return { exists: true, kind: node.kind, ...(node.kind === 'file' ? { size: node.size } : {}) };
}

// Keep line endings in the tokens so CRLF, trailing whitespace, and a missing
// final newline survive a merge byte for byte. A repeated boundary makes a
// pure insertion/deletion ambiguous; leave those cases for review.
function changedSpan(before, after) {
  const limit = Math.min(before.length, after.length);
  let start = 0, suffix = 0;
  while (start < limit && before[start] === after[start]) start++;
  while (suffix < limit && before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix++;
  if (start + suffix > limit) return null;
  return { start, end: before.length - suffix, newEnd: after.length - suffix };
}

function mergeTextFile(before, live, after) {
  if (![before, live, after].every(node => node?.kind === 'file')) return null;
  const mode = live.mode === after.mode ? live.mode : before.mode === live.mode ? after.mode : before.mode === after.mode ? live.mode : null;
  if (mode == null) return null;
  if (live.sha256 === after.sha256 || before.sha256 === after.sha256) return { ...live, mode };
  if (before.sha256 === live.sha256) return { ...after, mode };
  const versions = [before, live, after].map(conflictText);
  if (versions.some(version => version.binary)) return null;
  const [base, current, proposed] = versions.map(({ text }) => text.match(/[^\r\n]*(?:\r\n|[\r\n])|[^\r\n]+$/g) || []);
  const installed = changedSpan(base, current), suggested = changedSpan(base, proposed);
  if (!installed || !suggested) return null;
  function disjoint(left, right) {
    if (left.end < right.start || right.end < left.start) return true;
    // Adjacent replacements address different lines. Insertions at the same
    // edge have no unique order with respect to the neighbouring edit.
    return left.start < left.end && right.start < right.end
      && (left.end === right.start || right.end === left.start);
  }
  if (disjoint(installed, suggested)) {
    const edits = [{ ...installed, lines: current }, { ...suggested, lines: proposed }].sort((a, b) => a.start - b.start);
    const [first, second] = edits;
    const text = base.slice(0, first.start).join('') + first.lines.slice(first.start, first.newEnd).join('')
      + base.slice(first.end, second.start).join('') + second.lines.slice(second.start, second.newEnd).join('') + base.slice(second.end).join('');
    const content = Buffer.from(text, 'utf8');
    return { kind: 'file', mode, content, size: content.length, sha256: sha256(content) };
  }
  // One version can already include the other edit plus a separate change.
  const extraLive = changedSpan(proposed, current);
  if (extraLive && disjoint({ start: suggested.start, end: suggested.newEnd }, extraLive)) return { ...live, mode };
  const extraProposed = changedSpan(current, proposed);
  if (extraProposed && disjoint({ start: installed.start, end: installed.newEnd }, extraProposed)) return { ...after, mode };
  return null;
}

function mergePackageTrees(base, current, proposed, resolutions = {}, includeConflictText = true) {
  const conflicts = [];
  const usedResolutions = new Set();
  function conflict(relative, before, live, after, structural = false) {
    if (!includeConflictText) {
      conflicts.push({ path: relative || '.' });
      return live;
    }
    const views = [before, live, after].map(conflictText);
    const binary = views.some((view) => view.binary);
    const entry = {
      path: relative || '.', binary, structural,
      base: views[0].text, current: views[1].text, proposed: views[2].text,
      versions: { base: conflictVersion(before), current: conflictVersion(live), proposed: conflictVersion(after) },
    };
    if (!Object.prototype.hasOwnProperty.call(resolutions, entry.path)) {
      conflicts.push(entry);
      return live;
    }
    usedResolutions.add(entry.path);
    const resolution = resolutions[entry.path];
    if (!resolution || typeof resolution !== 'object' || Array.isArray(resolution)) {
      throw new SkillDraftError('INVALID_RESOLUTION', 'A conflict resolution must select a version or provide text', { path: entry.path });
    }
    if (Object.prototype.hasOwnProperty.call(resolution, 'text')) {
      if (binary || structural || typeof resolution.text !== 'string' || 'choice' in resolution || Buffer.byteLength(resolution.text) > MAX_FILE_BYTES || resolution.text.includes('\0')) {
        throw new SkillDraftError('INVALID_RESOLUTION', 'This conflict cannot use the supplied text resolution', { path: entry.path });
      }
      const content = Buffer.from(resolution.text, 'utf8');
      return { kind: 'file', mode: (live || after || before).mode, content, size: content.length, sha256: sha256(content) };
    }
    if (!['base', 'current', 'proposed', 'delete'].includes(resolution.choice)) {
      throw new SkillDraftError('INVALID_RESOLUTION', 'Unknown conflict resolution choice', { path: entry.path });
    }
    return resolution.choice === 'base' ? before : resolution.choice === 'current' ? live : resolution.choice === 'proposed' ? after : null;
  }
  function visit(relative, before, live, after) {
    if (sameNode(live, after)) return live;
    if (sameNode(before, live)) return after;
    if (sameNode(before, after)) return live;
    const mergedFile = mergeTextFile(before, live, after);
    if (mergedFile) return mergedFile;
    if ([before, live, after].every((node) => !node || node.kind === 'directory')) {
      const liveMode = live ? live.mode : before && before.mode;
      const afterMode = after ? after.mode : before && before.mode;
      let mode;
      if (liveMode === afterMode) mode = liveMode;
      else if (before && before.mode === liveMode) mode = afterMode;
      else if (before && before.mode === afterMode) mode = liveMode;
      else return conflict(relative, before, live, after, true);
      const children = new Map();
      const names = new Set([...(before ? before.children.keys() : []), ...(live ? live.children.keys() : []), ...(after ? after.children.keys() : [])]);
      for (const name of [...names].sort()) {
        const child = visit(relative ? `${relative}/${name}` : name, before && before.children.get(name) || null, live && live.children.get(name) || null, after && after.children.get(name) || null);
        if (child) children.set(name, child);
      }
      if (!children.size && (!live || !after)) return null;
      return { kind: 'directory', mode, children };
    }
    return conflict(relative, before, live, after, [before, live, after].some((node) => node && node.kind === 'directory'));
  }
  const tree = visit('', base, current, proposed);
  for (const key of Object.keys(resolutions)) {
    if (!usedResolutions.has(key)) throw new SkillDraftError('INVALID_RESOLUTION', 'The supplied path is not a current conflict', { path: key });
  }
  return { tree, conflicts };
}

function writeMergedTree(root, tree) {
  if (!tree || tree.kind !== 'directory') throw new SkillDraftError('INVALID_RESOLUTION', 'A skill package must remain a directory');
  fs.mkdirSync(root, { recursive: false });
  let totalBytes = 0;
  let fileCount = 0;
  function visit(directory, node) {
    const foldedNames = new Set();
    for (const name of node.children.keys()) {
      const folded = name.toLocaleLowerCase('en-US');
      if (foldedNames.has(folded)) throw new SkillDraftError('CASE_COLLISION', `Merged package paths collide on Windows: ${name}`);
      foldedNames.add(folded);
    }
    for (const [name, child] of node.children) {
      assertWindowsSafeSegment(name);
      const target = path.join(directory, name);
      if (!isWithin(root, target)) throw new SkillDraftError('PATH_ESCAPE', 'Unsafe merged package path');
      if (child.kind === 'file') {
        totalBytes += child.size;
        fileCount += 1;
        if (child.size > MAX_FILE_BYTES || fileCount > MAX_FILES || totalBytes > MAX_PACKAGE_BYTES) {
          throw new SkillDraftError('PACKAGE_TOO_LARGE', 'Merged skill package exceeds the safe copy limit');
        }
      }
      if (child.kind === 'directory') {
        fs.mkdirSync(target, { mode: child.mode });
        visit(target, child);
      } else if (child.content) fs.writeFileSync(target, child.content, { flag: 'wx', mode: child.mode });
      else {
        const stat = fs.lstatSync(child.source);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new SkillDraftError('PACKAGE_CHANGED', 'Package changed during rebase');
        const buffer = fs.readFileSync(child.source);
        if (sha256(buffer) !== child.sha256) throw new SkillDraftError('PACKAGE_CHANGED', 'Package changed during rebase');
        fs.writeFileSync(target, buffer, { flag: 'wx', mode: child.mode });
      }
      try { fs.chmodSync(target, child.mode); } catch (_) {}
    }
  }
  visit(root, tree);
}

function missingManifest() {
  return {
    schemaVersion: 1,
    exists: false,
    treeHash: null,
    fileCount: 0,
    directoryCount: 0,
    totalBytes: 0,
    directories: [],
    files: [],
  };
}

function scanPackage(root, options = {}) {
  const absoluteRoot = path.resolve(root);
  let rootStat;
  try { rootStat = fs.lstatSync(absoluteRoot); } catch (error) {
    if (error && error.code === 'ENOENT' && options.allowMissing) return missingManifest();
    if (error && error.code === 'ENOENT') {
      throw new SkillDraftError('PACKAGE_NOT_FOUND', 'Skill package directory does not exist');
    }
    throw error;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new SkillDraftError('UNSAFE_PACKAGE_ROOT', 'Skill package root must be a real directory');
  }

  const files = [];
  const directories = [];
  const caseInsensitivePaths = new Map();
  let totalBytes = 0;

  function remember(relativePath) {
    const folded = relativePath.toLocaleLowerCase('en-US');
    const previous = caseInsensitivePaths.get(folded);
    if (previous && previous !== relativePath) {
      throw new SkillDraftError('CASE_COLLISION', `Package paths collide on Windows: ${previous}, ${relativePath}`);
    }
    caseInsensitivePaths.set(folded, relativePath);
  }

  function visit(directory, relativeDirectory = '') {
    const entries = fs.readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name, 'en'));
    for (const entry of entries) {
      assertWindowsSafeSegment(entry.name);
      const absolute = path.join(directory, entry.name);
      const relative = toPosix(relativeDirectory ? path.join(relativeDirectory, entry.name) : entry.name);
      if (!isWithin(absoluteRoot, absolute)) {
        throw new SkillDraftError('PATH_ESCAPE', `Package path escapes its root: ${relative}`);
      }
      remember(relative);
      const stat = fs.lstatSync(absolute);
      if (stat.isSymbolicLink()) {
        throw new SkillDraftError('SYMLINK_NOT_ALLOWED', `Symbolic links are not allowed in skill packages: ${relative}`);
      }
      if (stat.isDirectory()) {
        directories.push({ path: relative, mode: stat.mode & 0o777 });
        visit(absolute, relative);
        continue;
      }
      if (!stat.isFile()) {
        throw new SkillDraftError('UNSUPPORTED_FILE_TYPE', `Unsupported file type in skill package: ${relative}`);
      }
      if (stat.size > MAX_FILE_BYTES) {
        throw new SkillDraftError('PACKAGE_TOO_LARGE', `Skill package file is too large: ${relative}`);
      }
      totalBytes += stat.size;
      if (files.length >= MAX_FILES || totalBytes > MAX_PACKAGE_BYTES) {
        throw new SkillDraftError('PACKAGE_TOO_LARGE', 'Skill package exceeds the safe copy limit');
      }
      const bytes = fs.readFileSync(absolute);
      files.push({
        path: relative,
        size: stat.size,
        mode: stat.mode & 0o777,
        sha256: sha256(bytes),
      });
      if (relative === 'SKILL.md') options.onSkillMarkdown?.(bytes);
      if (options.onMarkdown && relative.toLowerCase().endsWith('.md')) options.onMarkdown(relative, bytes);
    }
  }

  visit(absoluteRoot);
  directories.sort((left, right) => left.path.localeCompare(right.path, 'en'));
  files.sort((left, right) => left.path.localeCompare(right.path, 'en'));
  const tree = crypto.createHash('sha256');
  for (const directory of directories) {
    tree.update(`D\0${directory.path}\0${directory.mode}\n`, 'utf8');
  }
  for (const file of files) {
    tree.update(`F\0${file.path}\0${file.mode}\0${file.size}\0${file.sha256}\n`, 'utf8');
  }
  return {
    schemaVersion: 1,
    exists: true,
    treeHash: tree.digest('hex'),
    fileCount: files.length,
    directoryCount: directories.length,
    totalBytes,
    directories,
    files,
  };
}

function copyPackage(sourceRoot, destinationRoot, expectedManifest = null) {
  const source = path.resolve(sourceRoot);
  const destination = path.resolve(destinationRoot);
  if (fs.existsSync(destination)) {
    throw new SkillDraftError('DESTINATION_EXISTS', 'Safe package copy destination already exists');
  }
  const manifest = expectedManifest || scanPackage(source);
  if (!manifest.exists) throw new SkillDraftError('PACKAGE_NOT_FOUND', 'Cannot copy a missing package');
  fs.mkdirSync(destination, { recursive: false });
  try {
    for (const directory of manifest.directories) {
      const target = path.resolve(destination, ...directory.path.split('/'));
      if (!isWithin(destination, target)) throw new SkillDraftError('PATH_ESCAPE', 'Unsafe package directory');
      fs.mkdirSync(target, { recursive: true, mode: directory.mode });
      try { fs.chmodSync(target, directory.mode); } catch (_) {}
    }
    for (const file of manifest.files) {
      const sourceFile = path.resolve(source, ...file.path.split('/'));
      const targetFile = path.resolve(destination, ...file.path.split('/'));
      if (!isWithin(source, sourceFile) || !isWithin(destination, targetFile)) {
        throw new SkillDraftError('PATH_ESCAPE', 'Unsafe package file');
      }
      const sourceStat = fs.lstatSync(sourceFile);
      if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
        throw new SkillDraftError('PACKAGE_CHANGED', `Package changed while copying: ${file.path}`);
      }
      fs.mkdirSync(path.dirname(targetFile), { recursive: true });
      fs.copyFileSync(sourceFile, targetFile, fs.constants.COPYFILE_EXCL);
      try { fs.chmodSync(targetFile, file.mode); } catch (_) {}
    }
    const copied = scanPackage(destination);
    if (!sameManifest(manifest, copied)) {
      throw new SkillDraftError('PACKAGE_CHANGED', 'Package changed while it was being copied');
    }
  } catch (error) {
    fs.rmSync(destination, { recursive: true, force: true });
    throw error;
  }
  return clone(manifest);
}

function parseScalar(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return '';
  if (text.startsWith('"')) {
    try { return JSON.parse(text); } catch (_) {
      throw new SkillDraftError('INVALID_FRONTMATTER', 'Invalid quoted YAML scalar');
    }
  }
  if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replace(/''/g, "'");
  if (/^(null|~)$/i.test(text)) return null;
  if (/^(true|false)$/i.test(text)) return text.toLowerCase() === 'true';
  return text.replace(/\s+#.*$/, '').trim();
}

function parseSkillFrontmatter(text) {
  const normalized = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!normalized.startsWith('---\n')) {
    throw new SkillDraftError('INVALID_FRONTMATTER', 'SKILL.md must start with YAML frontmatter');
  }
  const close = normalized.indexOf('\n---\n', 4);
  if (close < 0) throw new SkillDraftError('INVALID_FRONTMATTER', 'SKILL.md frontmatter is not closed');
  const source = normalized.slice(4, close);
  const lines = source.split('\n');
  const fields = {};
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim() || /^\s*#/.test(line) || /^\s+/.test(line)) continue;
    if (/\t/.test(line)) throw new SkillDraftError('INVALID_FRONTMATTER', 'Tabs are not allowed in YAML frontmatter');
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_-]*):(?:[ \t]*(.*))?$/);
    if (!match) throw new SkillDraftError('INVALID_FRONTMATTER', `Invalid frontmatter line: ${line}`);
    const key = match[1];
    if (Object.prototype.hasOwnProperty.call(fields, key)) {
      throw new SkillDraftError('INVALID_FRONTMATTER', `Duplicate frontmatter field: ${key}`);
    }
    let rawValue = match[2] == null ? '' : match[2];
    if (/^[>|][+-]?$/.test(rawValue.trim())) {
      const folded = rawValue.trim().startsWith('>');
      const block = [];
      while (index + 1 < lines.length && (/^\s+/.test(lines[index + 1]) || !lines[index + 1].trim())) {
        index += 1;
        block.push(lines[index].replace(/^ {1,4}/, ''));
      }
      rawValue = folded ? block.join(' ').replace(/\s+/g, ' ').trim() : block.join('\n').trim();
    }
    fields[key] = parseScalar(rawValue);
  }
  return {
    fields,
    body: normalized.slice(close + 5),
    raw: source,
  };
}

function validationIssue(code, message, file = null) {
  return { code, message, file };
}

function localMarkdownTargets(markdown) {
  const targets = new Set();
  const linkPattern = /!?\[[^\]]*\]\(([^)]+)\)/g;
  let match;
  while ((match = linkPattern.exec(markdown))) {
    let target = match[1].trim();
    if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1);
    else target = target.split(/\s+["']/)[0];
    targets.add(target);
  }
  const supportPattern = /(?:^|[\s`'"(])((?:scripts|references|templates|assets)\/[A-Za-z0-9_@%+.,\-/]+)/g;
  while ((match = supportPattern.exec(markdown))) targets.add(match[1].replace(/[.,;:]+$/, ''));
  return [...targets];
}

function validateLocalTarget(packageRoot, markdownFile, rawTarget) {
  let target = String(rawTarget || '').trim();
  if (!target || target.startsWith('#') || /^(?:https?:|mailto:|data:)/i.test(target)) return null;
  target = target.split('#')[0].split('?')[0];
  try { target = decodeURIComponent(target); } catch (_) {}
  if (!target) return null;
  if (path.isAbsolute(target) || /^[A-Za-z]:[\\/]/.test(target)) return null;
  const sourceDirectory = path.dirname(markdownFile);
  const resolved = path.resolve(sourceDirectory, target.replace(/\//g, path.sep));
  if (!isWithin(packageRoot, resolved)) {
    return validationIssue('REFERENCE_ESCAPE', `Reference escapes the skill package: ${rawTarget}`, toPosix(path.relative(packageRoot, markdownFile)));
  }
  if (!fs.existsSync(resolved)) {
    return validationIssue('BROKEN_REFERENCE', `Referenced package file does not exist: ${rawTarget}`, toPosix(path.relative(packageRoot, markdownFile)));
  }
  return null;
}

function validateDeclaredManifest(packageRoot, generatedManifest, errors) {
  const manifestFile = path.join(packageRoot, 'manifest.json');
  if (!fs.existsSync(manifestFile)) return null;
  let value;
  try { value = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch (error) {
    errors.push(validationIssue('INVALID_MANIFEST', `manifest.json is not valid JSON: ${error.message}`, 'manifest.json'));
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    errors.push(validationIssue('INVALID_MANIFEST', 'manifest.json must contain an object', 'manifest.json'));
    return null;
  }
  if (value.files != null && !Array.isArray(value.files)) {
    errors.push(validationIssue('INVALID_MANIFEST', 'manifest.json files must be an array', 'manifest.json'));
  }
  if (Array.isArray(value.files)) {
    const existing = new Set(generatedManifest.files.map((file) => file.path));
    for (const item of value.files) {
      const declared = typeof item === 'string' ? item : item && item.path;
      if (!declared || typeof declared !== 'string') {
        errors.push(validationIssue('INVALID_MANIFEST', 'manifest.json contains an invalid file entry', 'manifest.json'));
        continue;
      }
      const normalized = toPosix(path.posix.normalize(declared.replace(/\\/g, '/'))).replace(/^\.\//, '');
      if (normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
        errors.push(validationIssue('REFERENCE_ESCAPE', `manifest.json path escapes the package: ${declared}`, 'manifest.json'));
      } else if (!existing.has(normalized)) {
        errors.push(validationIssue('BROKEN_REFERENCE', `manifest.json lists a missing file: ${declared}`, 'manifest.json'));
      }
    }
  }
  return value;
}

function validateSkillPackage(packageRoot, options = {}) {
  const root = path.resolve(packageRoot);
  const errors = [];
  const warnings = [];
  let manifest;
  let source;
  const brokenLinks = new Map();
  // Check links while the hashed bytes are available. Keep only diagnostics
  // for supporting documents, in the same display order as the manifest.
  try {
    manifest = scanPackage(root, { onMarkdown(relative, bytes) {
      const markdown = bytes.toString('utf8');
      if (relative === 'SKILL.md') source = markdown;
      const file = path.join(root, relative);
      const issues = localMarkdownTargets(markdown)
        .map(target => validateLocalTarget(root, file, target)).filter(Boolean);
      if (issues.length) brokenLinks.set(relative, issues);
    } });
  } catch (error) {
    return {
      ok: false,
      errors: [validationIssue(error.code || 'PACKAGE_INVALID', error.message)],
      warnings,
      frontmatter: null,
      manifest: null,
    };
  }
  if (source === undefined) errors.push(validationIssue('SKILL_FILE_MISSING', 'Skill package must contain SKILL.md', 'SKILL.md'));

  let frontmatter = null;
  if (source !== undefined) {
    if (source.includes('\uFFFD')) errors.push(validationIssue('INVALID_UTF8', 'SKILL.md is not valid UTF-8', 'SKILL.md'));
    try {
      const parsed = parseSkillFrontmatter(source);
      frontmatter = parsed.fields;
      const name = typeof frontmatter.name === 'string' ? frontmatter.name.trim() : '';
      const description = typeof frontmatter.description === 'string' ? frontmatter.description.trim() : '';
      if (!name || !SAFE_SKILL_NAME.test(name)) {
        errors.push(validationIssue('INVALID_SKILL_NAME', 'Frontmatter name is missing or invalid', 'SKILL.md'));
      }
      if (!description) errors.push(validationIssue('DESCRIPTION_MISSING', 'Frontmatter description is required', 'SKILL.md'));
      if (description.length > 2048) warnings.push(validationIssue('DESCRIPTION_LONG', 'Frontmatter description is unusually long', 'SKILL.md'));
      if (!parsed.body.trim()) warnings.push(validationIssue('SKILL_BODY_EMPTY', 'SKILL.md has no instruction body', 'SKILL.md'));
      if (options.skillName && name && name !== options.skillName) {
        errors.push(validationIssue('NAME_MISMATCH', `Frontmatter name (${name}) differs from package name (${options.skillName})`, 'SKILL.md'));
      }
    } catch (error) {
      errors.push(validationIssue(error.code || 'INVALID_FRONTMATTER', error.message, 'SKILL.md'));
    }
  }

  // The scan rejects links and special files. Only root files can conflict
  // with support directories. Let the filesystem resolve alternate casing.
  const rootFileNames = new Set(manifest.files.filter(file => !file.path.includes('/')).map(file => file.path.toUpperCase()));
  for (const name of SUPPORT_DIRS) {
    if (!rootFileNames.has(name.toUpperCase())) continue;
    const entry = path.join(root, name);
    if (fs.existsSync(entry) && !fs.statSync(entry).isDirectory()) {
      errors.push(validationIssue('INVALID_SUPPORT_DIRECTORY', `${name}/ must be a directory`, name));
    }
  }

  for (const file of manifest.files) {
    for (const issue of brokenLinks.get(file.path) || []) errors.push(issue);
  }
  const declaredManifest = validateDeclaredManifest(root, manifest, errors);
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    frontmatter,
    declaredManifest,
    manifest,
  };
}

function compareManifests(base, proposed) {
  const before = new Map((base && base.files || []).map((file) => [file.path, file]));
  const after = new Map((proposed && proposed.files || []).map((file) => [file.path, file]));
  const added = [];
  const removed = [];
  const modified = [];
  const modeChanged = [];
  for (const [filePath, file] of after) {
    const old = before.get(filePath);
    if (!old) added.push(filePath);
    else if (old.sha256 !== file.sha256 || old.size !== file.size) modified.push(filePath);
    else if (old.mode !== file.mode) modeChanged.push(filePath);
  }
  for (const filePath of before.keys()) if (!after.has(filePath)) removed.push(filePath);
  return {
    changed: !sameManifest(base, proposed),
    added: added.sort(),
    removed: removed.sort(),
    modified: modified.sort(),
    modeChanged: modeChanged.sort(),
  };
}

function unifiedTextDiff(oldText, newText, labels = {}) {
  const beforeText = String(oldText == null ? '' : oldText).replace(/\r\n?/g, '\n');
  const afterText = String(newText == null ? '' : newText).replace(/\r\n?/g, '\n');
  if (beforeText === afterText) return { changed: false, additions: 0, deletions: 0, text: '' };
  const before = beforeText ? beforeText.split('\n') : [];
  const after = afterText ? afterText.split('\n') : [];
  if (before.length && before[before.length - 1] === '') before.pop();
  if (after.length && after[after.length - 1] === '') after.pop();
  const operations = [];
  if (before.length * after.length <= 2_000_000) {
    const table = Array.from({ length: before.length + 1 }, () => new Uint32Array(after.length + 1));
    for (let left = before.length - 1; left >= 0; left -= 1) {
      for (let right = after.length - 1; right >= 0; right -= 1) {
        table[left][right] = before[left] === after[right]
          ? table[left + 1][right + 1] + 1
          : Math.max(table[left + 1][right], table[left][right + 1]);
      }
    }
    let left = 0;
    let right = 0;
    while (left < before.length && right < after.length) {
      if (before[left] === after[right]) {
        operations.push([' ', before[left]]);
        left += 1;
        right += 1;
      } else if (table[left + 1][right] >= table[left][right + 1]) {
        operations.push(['-', before[left]]);
        left += 1;
      } else {
        operations.push(['+', after[right]]);
        right += 1;
      }
    }
    while (left < before.length) operations.push(['-', before[left++]]);
    while (right < after.length) operations.push(['+', after[right++]]);
  } else {
    for (const line of before) operations.push(['-', line]);
    for (const line of after) operations.push(['+', line]);
  }
  const additions = operations.filter(([type]) => type === '+').length;
  const deletions = operations.filter(([type]) => type === '-').length;
  const oldLabel = labels.oldLabel || 'live/SKILL.md';
  const newLabel = labels.newLabel || 'draft/SKILL.md';
  const text = [
    `--- ${oldLabel}`,
    `+++ ${newLabel}`,
    `@@ -1,${before.length} +1,${after.length} @@`,
    ...operations.map(([type, line]) => `${type}${line}`),
    '',
  ].join('\n');
  return { changed: true, additions, deletions, text };
}

class SkillDraftService {
  constructor(options = {}) {
    if (!options.skillsDir || !options.draftsDir) {
      throw new Error('SkillDraftService requires skillsDir and draftsDir');
    }
    this.skillsDir = path.resolve(options.skillsDir);
    this.draftsDir = path.resolve(options.draftsDir);
    this.draftRecordsDir = path.join(this.draftsDir, 'drafts');
    this.learningRoot = path.join(this.draftsDir, 'learning-index');
    this.historyDir = path.join(this.draftsDir, 'history');
    this.now = typeof options.now === 'function' ? options.now : () => new Date();
    this.idFactory = typeof options.idFactory === 'function' ? options.idFactory : () => crypto.randomUUID();
    fs.mkdirSync(this.skillsDir, { recursive: true });
    fs.mkdirSync(this.draftRecordsDir, { recursive: true });
    fs.mkdirSync(this.historyDir, { recursive: true });
  }

  _at() { return this.now().toISOString(); }

  _newId(prefix, supplied = null) {
    return assertSafeId(supplied || `${prefix}_${this.idFactory()}`, `${prefix} id`);
  }

  _skillDir(skillName) {
    const name = assertSafeSkillName(skillName);
    const result = path.resolve(this.skillsDir, name);
    if (!isWithin(this.skillsDir, result) || result === this.skillsDir) throw new SkillDraftError('PATH_ESCAPE', 'Unsafe skill path');
    return result;
  }

  _draftDir(id) {
    const safeId = assertSafeId(id, 'draft id');
    const result = path.resolve(this.draftRecordsDir, safeId);
    if (!isWithin(this.draftRecordsDir, result) || result === this.draftRecordsDir) throw new SkillDraftError('PATH_ESCAPE', 'Unsafe draft path');
    return result;
  }

  _recordFile(id) { return path.join(this._draftDir(id), 'record.json'); }

  _readRecord(id) {
    try { return JSON.parse(fs.readFileSync(this._recordFile(id), 'utf8')); } catch (error) {
      if (error && error.code === 'ENOENT') return null;
      throw error;
    }
  }

  _requireRecord(id) {
    const record = this._readRecord(id);
    if (!record) throw new SkillDraftError('DRAFT_NOT_FOUND', 'Skill draft does not exist');
    return record;
  }

  _writeRecord(record) {
    if (record.learning && record.status === 'draft') this._learningMarker(learningDirectory(this.learningRoot, record), record.id, true);
    atomicWriteJson(this._recordFile(record.id), record);
    if (record.status !== 'draft') {
      if (record.learning) this._learningMarker(learningDirectory(this.learningRoot, record), record.id, false);
      for (const {sourceRef} of draftSourceFields(record).sources) {
        if (sourceRef?.type === 'sdk-proposal' && sourceRef.conversationId && sourceRef.runId) {
          this._learningMarker(proposalDirectory(this.learningRoot, sourceRef), record.id, false);
        }
      }
    }
    return clone(record);
  }

  // A finished task only needs new observations for its own skill and SDK
  // proposals from its own run. Historic review packages are never indexed.
  _learningMarker(bucket, id, active) {
    const marker = path.join(bucket, assertSafeId(id));
    if (!active) {
      try { fs.unlinkSync(marker); } catch (_) {}
      // Stop at the first nonempty bucket (or missing path). An empty last
      // bucket also removes the fast-path indicator for subsequent plain tasks.
      for (let current = bucket; ; current = path.dirname(current)) {
        try { fs.rmdirSync(current); } catch (_) { break; }
        if (current === this.learningRoot) break;
      }
      return;
    }
    if (fs.existsSync(marker)) return;
    fs.mkdirSync(bucket, { recursive: true });
    fs.writeFileSync(marker, '');
  }

  _trackProposal(sourceRef, id) {
    if (sourceRef?.type === 'sdk-proposal' && sourceRef.conversationId && sourceRef.runId) {
      this._learningMarker(proposalDirectory(this.learningRoot, sourceRef), id, true);
    }
  }

  *_learningRecords(directories) {
    const seen = new Set();
    for (const directory of directories) {
      let entries;
      try { entries = fs.readdirSync(directory); } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      for (const id of entries) {
        if (seen.has(id) || !SAFE_ID.test(id)) continue;
        seen.add(id);
        const record = this._readRecord(id);
        if (record?.id === id && record.status === 'draft' && SAFE_SKILL_NAME.test(record.skillName)) yield record;
      }
    }
  }

  _resolveStagingPackage(stagingDir, skillName) {
    const root = path.resolve(String(stagingDir || ''));
    if (!stagingDir) throw new SkillDraftError('STAGING_REQUIRED', 'A staging directory is required');
    if (fs.existsSync(path.join(root, 'SKILL.md'))) return root;
    const nested = path.join(root, skillName);
    if (fs.existsSync(path.join(nested, 'SKILL.md'))) return nested;
    return root;
  }

  *_matchingRecords(skillName, base, proposed, statuses) {
    const matches = this._listRecords({ skillName }).filter(record => statuses.includes(record.status)
      && sameManifest(record.base, base) && sameManifest(record.proposed, proposed));
    // Legacy stores may already have an active copy of an older rejection.
    // Prefer it, especially after the user explicitly restored that decision.
    matches.sort((a, b) => statuses.indexOf(a.status) - statuses.indexOf(b.status));
    for (const record of matches) {
      try {
        const stored = this._draftDir(record.id);
        if (sameManifest(scanPackage(path.join(stored, 'base'), { allowMissing: true }), base)
          && sameManifest(scanPackage(path.join(stored, 'proposed')), proposed)) yield record;
      } catch (_) { /* Keep damaged packages in the repair queue. */ }
    }
  }

  createDraft(input = {}, rebasedFrom = null, transaction = null) {
    const skillName = assertSafeSkillName(input.skillName);
    const stagingPackage = this._resolveStagingPackage(input.stagingDir, skillName);
    // baseDir is the immutable library captured before generation, never the
    // generated staging tree. Missing nested packages mean a new skill.
    if (Object.prototype.hasOwnProperty.call(input, 'baseDir') && (!input.baseDir || typeof input.baseDir !== 'string')) {
      throw new SkillDraftError('BASE_REQUIRED', 'A valid generation baseline directory is required');
    }
    if (input.baseDir) {
      let stat;
      try { stat = fs.lstatSync(path.resolve(input.baseDir)); } catch (_) {}
      if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) throw new SkillDraftError('BASE_REQUIRED', 'The generation baseline must be an existing real library directory');
    }
    const basePackage = input.baseDir ? path.join(path.resolve(input.baseDir), skillName) : this._skillDir(skillName);
    const proposed = scanPackage(stagingPackage);
    const base = scanPackage(basePackage, { allowMissing: true });
    if (input.expectedBaseTreeHash !== undefined && base.treeHash !== input.expectedBaseTreeHash) {
      throw new SkillDraftError('BASE_CONFLICT', '生成建议时技能已发生变化，请基于当前版本重新生成。');
    }
    if (sameManifest(base, proposed)) throw new SkillDraftError('NO_CHANGES', 'Staged skill package matches the live package');
    const fingerprint = draftFingerprint(skillName, base, proposed);
    const [duplicate] = transaction?.separateRecord ? [] : this._matchingRecords(skillName, base, proposed, ['draft', 'rejected']);
    if (duplicate) {
      if (duplicate.status === 'rejected') return { ...this._viewRecord(duplicate), deduplicated: true, ignored: true };
      const before = transaction ? clone(duplicate) : null;
      this._trackProposal(input.sourceRef, duplicate.id);
      const learned = updateLearningEvidence(this, this._draftDir(duplicate.id), duplicate, input.learningContext, rebasedFrom, parseSkillFrontmatter);
      if (this._recordSources(duplicate, input, rebasedFrom) || learned) {
        this._writeRecord(duplicate);
        if (transaction) transaction.undo = () => this._writeRecord(before);
      }
      return { ...this._viewRecord(duplicate), deduplicated: true };
    }

    const currentManifests = new Map();
    if (input.baseDir && !rebasedFrom && ['conversation-review', 'skill-curator'].includes(input.sourceRef?.type)) {
      // A publication may finish after this review captured its baseline.
      // Keep any existing decision above, but do not store another copy of an
      // already installed proposal. An unreadable live tree still needs review.
      const live = this._liveManifest(skillName, currentManifests);
      if (sameManifest(live.manifest, proposed)) {
        throw new SkillDraftError('NO_CHANGES', 'Generated skill package already matches the live package');
      }
    }

    const id = this._newId('draft', input.id);
    const finalDirectory = this._draftDir(id);
    if (fs.existsSync(finalDirectory)) throw new SkillDraftError('DRAFT_EXISTS', 'Skill draft already exists');

    const temporary = path.join(this.draftRecordsDir, `.creating-${id}-${randomToken()}`);
    fs.mkdirSync(temporary, { recursive: false });
    try {
      copyPackage(stagingPackage, path.join(temporary, 'proposed'), proposed);
      if (base.exists) copyPackage(basePackage, path.join(temporary, 'base'), base);
      const validation = validateSkillPackage(path.join(temporary, 'proposed'), { skillName });
      const at = this._at();
      const record = {
        schemaVersion: 1,
        id,
        skillName,
        status: 'draft',
        operation: base.exists ? 'update' : 'create',
        sourceRef: input.sourceRef == null ? null : clone(input.sourceRef),
        sources: [],
        sourceCount: 0,
        note: String(input.note || '').trim().slice(0, 1000),
        createdAt: at,
        updatedAt: at,
        base,
        proposed,
        fingerprint,
        changes: compareManifests(base, proposed),
        validation: {
          ok: validation.ok,
          errors: validation.errors,
          warnings: validation.warnings,
          frontmatter: validation.frontmatter,
        },
        published: null,
        rejection: null,
      };
      record.behaviorSummary = skillBehaviorSummary(temporary, record);
      updateLearningEvidence(this, temporary, record, input.learningContext, rebasedFrom, parseSkillFrontmatter);
      this._recordSources(record, input, rebasedFrom);
      if (record.learning) this._learningMarker(learningDirectory(this.learningRoot, record), id, true);
      this._trackProposal(input.sourceRef, id);
      fs.writeFileSync(path.join(temporary, 'record.json'), JSON.stringify(record, null, 2), 'utf8');
      fs.renameSync(temporary, finalDirectory);
      if (transaction) transaction.undo = () => fs.rmSync(finalDirectory, { recursive: true, force: true });
      return this._viewRecord(record, currentManifests);
    } catch (error) {
      fs.rmSync(temporary, { recursive: true, force: true });
      throw error;
    }
  }

  _recordSources(record, input, origin) {
    if (origin && (record.id === origin.id || record.rebasedFrom?.includes(origin.id))) return false;
    if (origin) {
      record.rebasedFrom = [...(record.rebasedFrom || []), origin.id];
      for (const source of draftSourceFields(origin).sources) this._addSource(record, source, source.count || 1);
    } else this._addSource(record, input);
    return true;
  }

  _addSource(record, input, count = 1) {
    if (!Array.isArray(record.sources)) {
      record.sources = [{ sourceRef: clone(record.sourceRef), note: record.note || '', at: record.createdAt, count: record.sourceCount || 1 }];
    }
    const sourceRef = input.sourceRef == null ? null : clone(input.sourceRef);
    const note = String(input.note || '').trim().slice(0, 1000);
    const previous = record.sources.find((source) => JSON.stringify(source.sourceRef) === JSON.stringify(sourceRef) && source.note === note);
    const at = this._at();
    if (previous) { previous.count = (previous.count || 1) + count; previous.lastAt = at; }
    else record.sources.push({ sourceRef, note, at: input.at || at, count });
    record.sourceCount = record.sources.reduce((count, source) => count + (source.count || 1), 0);
    record.updatedAt = at;
  }

  _listRecords(filter = {}) {
    let entries = [];
    try { entries = fs.readdirSync(this.draftRecordsDir, { withFileTypes: true }); } catch (_) { return []; }
    return entries.filter((entry) => entry.isDirectory() && SAFE_ID.test(entry.name) && !entry.name.startsWith('.'))
      .map((entry) => {
        try { return JSON.parse(fs.readFileSync(path.join(this.draftRecordsDir, entry.name, 'record.json'), 'utf8')); }
        catch (_) { return null; }
      })
      .filter((record) => record && SAFE_ID.test(record.id) && SAFE_SKILL_NAME.test(record.skillName))
      .filter((record) => !filter.status || record.status === filter.status)
      .filter((record) => !filter.skillName || record.skillName === filter.skillName)
      .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  }

  listDrafts(filter = {}) {
    // A skill may have many archived candidates. Hash its live package once per
    // listing, while still checking each stored draft and every later request.
    const currentManifests = new Map();
    return this._listRecords(filter).map((record) => this._viewRecord(record, currentManifests));
  }

  listSummaries(filter = {}) {
    return this._listRecords(filter).map(reviewSummary);
  }

  observeTaskCompletion(context) {
    if (!context?.conversationId || !context.runId) return [];
    const updated = [];
    for (const record of this._learningRecords(observationDirectories(this.learningRoot, context))) {
      const observed = draftSourceFields(record).sources.some(({ sourceRef }) => sourceRef?.type === 'sdk-proposal'
        && sourceRef.conversationId === context.conversationId && sourceRef.runId === context.runId);
      if ((observed || record.learning) && updateLearningEvidence(this, this._draftDir(record.id), record, context, null, parseSkillFrontmatter)) {
        this._writeRecord(record);
        updated.push({ ...this._viewRecord(record), deduplicated: true });
      }
      if (observed) this._learningMarker(proposalDirectory(this.learningRoot, context), record.id, false);
    }
    return updated;
  }

  generationIssues() {
    const issues = new Map();
    for (const record of this._listRecords({ status: 'draft' })) {
      if (record.validation?.ok !== false || issues.has(record.skillName)) continue;
      const errors = (record.validation.errors || []).slice(0, 2).map(({ code, file, message }) => ({
        code, file: String(file || '').slice(0, 140), message: String(message || '').slice(0, 170),
      }));
      if (errors.length) issues.set(record.skillName, { skillName: record.skillName, errors });
      if (issues.size === 12) break;
    }
    return [...issues.values()];
  }

  reviewCandidates(ids) {
    if (!Array.isArray(ids)) throw new SkillDraftError('INVALID_ID', 'Expected a list of draft ids');
    const items = [];
    const currentManifests = new Map();
    for (const id of new Set(ids)) {
      assertSafeId(id, 'draft id');
      let record;
      // A record can be removed or become unreadable between listing and
      // verification. Isolate it just as the full directory listing does.
      try { record = this._readRecord(id); } catch (_) { continue; }
      if (!record || record.id !== id || !SAFE_SKILL_NAME.test(record.skillName)) continue;
      const { validation, ...state } = this._readiness(record, currentManifests);
      const { ok, errors, warnings } = validation;
      if (!record.behaviorSummary && ok) record.behaviorSummary = skillBehaviorSummary(this._draftDir(id), record);
      items.push({ ...reviewSummary(record), ...state, validation: { ok, errors, warnings } });
    }
    return items;
  }

  getDraft(id) { const record = this._readRecord(id); return record ? this._viewRecord(record) : null; }

  reconcileCandidates(ids) {
    const items = new Map();
    for (const item of this.reviewCandidates(ids)) {
      if (items.has(item.id)) continue;
      items.set(item.id, item.status === 'draft' ? item : { ...item, readiness: item.status });
      if (item.status !== 'draft' || (!item.canReconcileRepair && !['stale', 'already_applied'].includes(item.readiness))) continue;
      try {
        const result = this.rebaseDraft(item.id, { expectedCurrentTreeHash: item.currentTreeHash }, true);
        const previous = result.previous;
        items.set(item.id, { ...item, status: previous.status, updatedAt: previous.updatedAt,
          readiness: previous.status, canPublish: false, reconciled: true });
        if (result.draft.id !== item.id) {
          const next = result.draft;
          const { ok, errors, warnings } = next.validation;
          if (!next.behaviorSummary && ok) next.behaviorSummary = skillBehaviorSummary(this._draftDir(next.id), next);
          items.set(next.id, { ...reviewSummary(next), readiness: next.status === 'draft' ? next.readiness : next.status,
            canPublish: next.canPublish, currentTreeHash: next.currentTreeHash, baseMatches: next.baseMatches,
            validation: { ok, errors, warnings }, reconciled: true });
        }
      } catch (error) {
        if (['REBASE_STALE', 'DRAFT_INVALID', 'PACKAGE_CHANGED', 'PACKAGE_NOT_FOUND', 'ENOENT'].includes(error.code)) {
          // The filesystem changed during the snapshot. Only fresh validation
          // can describe this state; the next change/open can try again.
          for (const fresh of this.reviewCandidates([item.id])) items.set(item.id, fresh);
          continue;
        }
        if (!['REBASE_CONFLICT', 'MERGED_PACKAGE_INVALID', 'CASE_COLLISION', 'PACKAGE_TOO_LARGE', 'INVALID_RESOLUTION', 'UNSAFE_PACKAGE_PATH'].includes(error.code)) throw error;
        const conflict = error.code === 'REBASE_CONFLICT' && !item.canReconcileRepair;
        const record = this._requireRecord(item.id);
        const issue = { readiness: conflict ? 'conflict' : 'invalid', currentTreeHash: item.currentTreeHash,
          fingerprint: item.fingerprint, code: error.code, message: error.message };
        if (error.code === 'MERGED_PACKAGE_INVALID') issue.errors = error.details.slice(0, 3);
        record.reconcileIssue = issue;
        this._writeRecord(record);
        items.set(item.id, { ...item, readiness: issue.readiness, canPublish: false, canReconcileRepair: false, reconciled: true,
          validation: conflict || item.canReconcileRepair ? item.validation : { ...item.validation, ok: false,
            errors: issue.errors || [validationIssue(issue.code, issue.message)] } });
      }
    }
    return [...items.values()];
  }

  diffDraft(id) {
    const record = this._requireRecord(id);
    const draftDirectory = this._draftDir(record.id);
    const baseRoot = path.join(draftDirectory, 'base');
    const proposedRoot = path.join(draftDirectory, 'proposed');
    const baseManifest = scanPackage(baseRoot, { allowMissing: true });
    const proposedManifest = scanPackage(proposedRoot);
    const changes = compareManifests(baseManifest, proposedManifest);
    const beforePaths = new Set(baseManifest.files.map((file) => file.path));
    const afterPaths = new Set(proposedManifest.files.map((file) => file.path));
    const changedPaths = [...new Set([
      ...(changes.added || []),
      ...(changes.modified || []),
      ...(changes.removed || []),
      ...(changes.modeChanged || []),
    ])].sort((left, right) => (
      left === 'SKILL.md' ? -1 : right === 'SKILL.md' ? 1 : left.localeCompare(right, 'en')
    ));
    const files = changedPaths.map((relativePath) => {
      const beforeFile = path.join(baseRoot, ...relativePath.split('/'));
      const afterFile = path.join(proposedRoot, ...relativePath.split('/'));
      const beforeExists = beforePaths.has(relativePath);
      const afterExists = afterPaths.has(relativePath);
      const beforeBuffer = beforeExists ? fs.readFileSync(beforeFile) : Buffer.alloc(0);
      const afterBuffer = afterExists ? fs.readFileSync(afterFile) : Buffer.alloc(0);
      const binary = beforeBuffer.includes(0) || afterBuffer.includes(0);
      if (binary || beforeBuffer.length > 256 * 1024 || afterBuffer.length > 256 * 1024) {
        return {
          path: relativePath,
          changed: true,
          binary: true,
          additions: 0,
          deletions: 0,
          text: `Binary files ${beforeExists ? `${record.skillName}/${relativePath}` : '/dev/null'} and ${afterExists ? `${record.skillName}/${relativePath} (draft)` : '/dev/null'} differ`,
        };
      }
      const diff = unifiedTextDiff(beforeBuffer.toString('utf8'), afterBuffer.toString('utf8'), {
        oldLabel: beforeExists ? `${record.skillName}/${relativePath}` : '/dev/null',
        newLabel: afterExists ? `${record.skillName}/${relativePath} (draft)` : '/dev/null',
      });
      if (!diff.changed && (changes.modeChanged || []).includes(relativePath)) {
        diff.changed = true;
        diff.text = `--- ${record.skillName}/${relativePath}\n+++ ${record.skillName}/${relativePath} (draft)\n# file mode changed`;
      }
      return { path: relativePath, binary: false, ...diff };
    });
    const additions = files.reduce((total, file) => total + (file.additions || 0), 0);
    const deletions = files.reduce((total, file) => total + (file.deletions || 0), 0);
    return {
      draftId: record.id,
      skillName: record.skillName,
      changed: files.some((file) => file.changed),
      additions,
      deletions,
      text: files.map((file) => file.text).filter(Boolean).join('\n\n'),
      files,
    };
  }

  _validateRecord(record) {
    const proposedRoot = path.join(this._draftDir(record.id), 'proposed');
    const validation = validateSkillPackage(proposedRoot, { skillName: record.skillName });
    if (!validation.manifest || !sameManifest(record.proposed, validation.manifest)) {
      validation.ok = false;
      validation.errors.unshift(validationIssue('DRAFT_PACKAGE_CHANGED', 'Draft package changed after it was created'));
    }
    try {
      const base = scanPackage(path.join(this._draftDir(record.id), 'base'), { allowMissing: true });
      if (!sameManifest(base, record.base)) throw new SkillDraftError('DRAFT_BASE_CHANGED', 'Stored generation baseline changed after the draft was created');
    } catch (error) {
      validation.ok = false;
      validation.errors.push(validationIssue(error.code || 'DRAFT_BASE_INVALID', error.message));
    }
    return validation;
  }

  _liveManifest(skillName, cache) {
    if (cache?.has(skillName)) return cache.get(skillName);
    let snapshot;
    try { snapshot = { manifest: scanPackage(this._skillDir(skillName), { allowMissing: true }) }; }
    catch (error) { snapshot = { error }; }
    cache?.set(skillName, snapshot);
    return snapshot;
  }

  _readiness(record, currentManifests = null) {
    let validation;
    let current = null;
    try {
      validation = this._validateRecord(record);
      const live = this._liveManifest(record.skillName, currentManifests);
      if (live.error) throw live.error;
      current = live.manifest;
    } catch (error) {
      validation = validation || { ok: false, errors: [], warnings: [] };
      validation.ok = false;
      validation.errors.push(validationIssue(error.code || 'PACKAGE_UNREADABLE', error.message));
    }
    const baseMatches = sameManifest(current, record.base);
    let readiness = !validation.ok ? 'invalid' : sameManifest(current, record.proposed) ? 'already_applied' : baseMatches ? 'ready' : 'stale';
    const issue = record.reconcileIssue;
    const checked = issue && current && issue.currentTreeHash === current.treeHash
      && issue.fingerprint === draftFingerprint(record.skillName, record.base, record.proposed);
    if (readiness === 'stale' && checked) {
      if (issue.readiness === 'conflict') readiness = 'conflict';
      if (issue.readiness === 'invalid') {
        readiness = 'invalid';
        validation.ok = false;
        validation.errors.push(...(issue.errors || [validationIssue(issue.code, issue.message)]));
      }
    }
    // A newly installed support file may satisfy a broken link. Recheck only
    // intact snapshots and only once per changed live tree. Corruption or a
    // malformed instruction is never repaired by guessing at new content.
    const canReconcileRepair = readiness === 'invalid' && !checked && !baseMatches && !!current?.exists
      && !sameManifest(current, record.proposed) && validation.errors.length > 0
      && validation.errors.every(error => error.code === 'BROKEN_REFERENCE');
    return { validation, readiness, baseMatches, currentTreeHash: current && current.treeHash,
      canReconcileRepair, canPublish: record.status === 'draft' && readiness === 'ready' };
  }

  _viewRecord(record, currentManifests = null) {
    const view = clone(record);
    return { ...view, ...draftSourceFields(view), ...this._readiness(record, currentManifests) };
  }

  validateDraft(id) {
    const { validation, ...readiness } = this._readiness(this._requireRecord(id));
    return { ...validation, ...readiness };
  }

  resolveAndPublish(id, options) {
    if (!options || !Object.hasOwn(options, 'expectedCurrentTreeHash') || !Object.hasOwn(options, 'resolutions')) {
      throw new SkillDraftError('REBASE_EXPECTATION_REQUIRED', '请先核对当前版本和需要采用的改动。');
    }
    return this.rebaseDraft(id, options, false, true);
  }

  rememberInstruction({ skillName, rule, conversationId, runId }) {
    assertSafeSkillName(skillName);
    assertSafeId(conversationId, 'conversation id');
    assertSafeId(runId, 'run id');
    if (typeof rule !== 'string' || !rule.trim() || rule.length > 350 || /[\r\n\x00-\x1f]/.test(rule)) {
      throw new SkillDraftError('INVALID_INSTRUCTION', '这条长期要求需要一句完整、明确的说明。');
    }
    const id = 'rule_' + sha256(JSON.stringify([conversationId, runId]));
    const prior = this._readRecord(id);
    if (prior) {
      if (prior.skillName !== skillName || prior.sourceRef?.type !== 'user-instruction' || prior.sourceRef.instruction !== rule) {
        throw new SkillDraftError('INSTRUCTION_CHANGED', '本轮的技能要求已变化，请重新确认。');
      }
      if (prior.status === 'published') return { alreadySaved: true };
      if (prior.status !== 'draft') throw new SkillDraftError('INVALID_DRAFT_STATE', '这条要求已经处理。');
      return this.publishDraft(id);
    }
    const liveRoot = this._skillDir(skillName);
    const temporary = path.join(this.draftRecordsDir, '.instruction-' + randomToken());
    const transaction = { separateRecord: true };
    try {
      const base = copyPackage(liveRoot, temporary);
      const file = path.join(temporary, 'SKILL.md');
      const raw = fs.readFileSync(file, 'utf8');
      const { body } = parseSkillFrontmatter(raw);
      for (const line of skillProseLines(body)) {
        if (line === rule) return { alreadySaved: true };
      }
      const header = raw.match(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/);
      if (!header) throw new SkillDraftError('INVALID_FRONTMATTER', '无法定位技能正文。');
      const newline = header[0].includes('\r\n') ? '\r\n' : '\n';
      // Insert the user's exact sentence outside any example or code block.
      fs.writeFileSync(file, header[0] + newline + '- ' + rule + newline + newline + raw.slice(header[0].length));
      this.createDraft({ id, skillName, stagingDir: temporary, expectedBaseTreeHash: base.treeHash,
        sourceRef: { type: 'user-instruction', conversationId, runId, instruction: rule } }, null, transaction);
      return this.publishDraft(id);
    } catch (error) {
      transaction.undo?.();
      throw error;
    } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
  }

  publishPresentedInstruction(receipt) {
    const [item] = this.reviewCandidates([receipt.id]);
    if (!item || !item.canPublish || item.skillName !== receipt.skillName || item.fingerprint !== receipt.fingerprint
        || !item.learning?.eligible || item.learning.rule !== receipt.rule
        || !item.learning.contexts.some(context => context.runId === receipt.runId && context.conversationId === receipt.conversationId)) {
      throw new SkillDraftError('SKILL_SUGGESTION_CHANGED', '先前看到的做法已经变化，继续使用当前版本。');
    }
    return this.publishDraft(item.id);
  }

  rebaseDraft(id, options = {}, automatic = false, publishResolution = false) {
    const record = this._requireRecord(id);
    if (record.status !== 'draft') throw new SkillDraftError('INVALID_DRAFT_STATE', 'Only pending drafts can be rebased');
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new SkillDraftError('INVALID_RESOLUTION', 'Invalid rebase options');
    const hasResolutions = Object.prototype.hasOwnProperty.call(options, 'resolutions');
    const hasExpectation = Object.prototype.hasOwnProperty.call(options, 'expectedCurrentTreeHash');
    if (hasResolutions && !hasExpectation) throw new SkillDraftError('REBASE_EXPECTATION_REQUIRED', 'Conflict resolutions require the current tree hash shown during review');
    const resolutions = hasResolutions ? options.resolutions : {};
    if (!resolutions || typeof resolutions !== 'object' || Array.isArray(resolutions) || Object.keys(resolutions).length > MAX_FILES) {
      throw new SkillDraftError('INVALID_RESOLUTION', 'Invalid conflict resolutions');
    }
    const liveRoot = this._skillDir(record.skillName);
    const current = scanPackage(liveRoot, { allowMissing: true });
    const assertCurrent = () => {
      const actual = scanPackage(liveRoot, { allowMissing: true });
      if (!sameManifest(actual, current)) throw new SkillDraftError('REBASE_STALE', 'The live skill changed while this rebase was being reviewed', { currentTreeHash: actual.treeHash, expectedCurrentTreeHash: current.treeHash });
    };
    if (hasExpectation && options.expectedCurrentTreeHash !== current.treeHash) {
      throw new SkillDraftError('REBASE_STALE', 'The live skill changed since conflicts were shown', { currentTreeHash: current.treeHash, expectedCurrentTreeHash: options.expectedCurrentTreeHash });
    }
    const stored = this._draftDir(record.id);
    const baseRoot = path.join(stored, 'base');
    const proposedRoot = path.join(stored, 'proposed');
    const assertStored = () => {
      const base = scanPackage(baseRoot, { allowMissing: true });
      const proposed = scanPackage(proposedRoot);
      if (!sameManifest(base, record.base) || !sameManifest(proposed, record.proposed)) {
        throw new SkillDraftError('DRAFT_INVALID', 'Stored draft or generation baseline changed; rebase cannot use this package');
      }
      return { base, proposed };
    };
    const scannedDraft = assertStored();
    const archiveMerged = reason => {
      assertCurrent();
      const at = this._at();
      record.status = 'merged';
      record.updatedAt = at;
      record.merged = { at, currentTreeHash: current.treeHash, reason };
      this._writeRecord(record);
      const previous = this._viewRecord(record);
      return { ok: true, draft: previous, previous, alreadyApplied: true };
    };
    // Exact matches can be archived without allocating a second on-disk copy
    // of the live library. Check the live state after the stored manifests.
    if (sameManifest(current, scannedDraft.proposed) && !Object.keys(resolutions).length) {
      return archiveMerged('already-applied');
    }
    const temporary = path.join(this.draftRecordsDir, `.rebasing-${record.id}-${randomToken()}`);
    const baselineDir = path.join(temporary, 'baseline');
    const currentRoot = path.join(baselineDir, record.skillName);
    fs.mkdirSync(baselineDir, { recursive: true });
    const transaction = {};
    const requireValidMerge = root => {
      const validation = validateSkillPackage(root, { skillName: record.skillName });
      if (!validation.ok) throw new SkillDraftError('MERGED_PACKAGE_INVALID', '整理后的技能包仍需修复', validation.errors);
    };
    try {
      if (current.exists) copyPackage(liveRoot, currentRoot, current);
      const currentTree = packageTree(currentRoot, current);
      const { tree, conflicts } = mergePackageTrees(
        // The hash is the recorded identity; file paths always come from the
        // fresh safe scan, never from an externally editable JSON file list.
        packageTree(baseRoot, scannedDraft.base), currentTree, packageTree(proposedRoot, scannedDraft.proposed), resolutions, !automatic,
      );
      assertStored();
      assertCurrent();
      if (conflicts.length) throw new SkillDraftError('REBASE_CONFLICT', 'Review the files changed in both versions before creating a new draft', { draftId: record.id, currentTreeHash: current.treeHash, conflicts });

      if (sameNode(tree, currentTree)) {
        if (automatic && current.exists) requireValidMerge(currentRoot);
        return archiveMerged(hasResolutions ? 'rebase-kept-current' : 'already-applied');
      }

      const mergedRoot = path.join(temporary, 'proposed');
      writeMergedTree(mergedRoot, tree);
      // Scan before creating a candidate to reject structural/case collisions,
      // reserved paths, links, and oversized resolutions with the normal rules.
      assertStored();
      assertCurrent();
      if (publishResolution) {
        const validation = validateSkillPackage(mergedRoot, { skillName: record.skillName });
        if (!validation.ok) throw new SkillDraftError('MERGED_PACKAGE_INVALID', '所选改动未通过校验', validation.errors);
        return this._publishPackage(record, mergedRoot, validation.manifest, current, validation);
      }
      if (automatic) requireValidMerge(mergedRoot);
      else scanPackage(mergedRoot);
      const candidate = this.createDraft({
        skillName: record.skillName,
        stagingDir: mergedRoot,
        baseDir: baselineDir,
        sourceRef: clone(record.sourceRef),
        note: record.note,
      }, record, transaction);
      assertCurrent();
      // An unchanged baseline can deduplicate to this very candidate. It is
      // already reviewable and must never point to itself as superseded.
      if (candidate.id === record.id) return { ok: true, draft: candidate, previous: candidate, alreadyApplied: false };
      const at = this._at();
      record.status = 'superseded';
      record.updatedAt = at;
      record.supersededBy = candidate.id;
      record.superseded = { at, draftId: candidate.id, currentTreeHash: current.treeHash };
      this._writeRecord(record);
      transaction.undo = null;
      return { ok: true, draft: candidate, previous: this._viewRecord(record), alreadyApplied: false };
    } catch (error) {
      // This queue still owns the candidate; a failed final baseline check or
      // archive write must not leave an extra suggestion or source behind.
      transaction.undo?.();
      throw error;
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  }

  _historySkillDir(skillName) {
    const name = assertSafeSkillName(skillName);
    const result = path.resolve(this.historyDir, name);
    if (!isWithin(this.historyDir, result) || result === this.historyDir) throw new SkillDraftError('PATH_ESCAPE', 'Unsafe history path');
    return result;
  }

  _assertCallNameUnique(callName, ownSkillName) {
    const target = String(callName || '').trim().toLowerCase();
    if (!target) return;
    let entries = [];
    try { entries = fs.readdirSync(this.skillsDir, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (entry.name.toLowerCase() === String(ownSkillName || '').toLowerCase()) continue;
      const file = path.join(this.skillsDir, entry.name, 'SKILL.md');
      if (!fs.existsSync(file)) continue;
      try {
        const parsed = parseSkillFrontmatter(fs.readFileSync(file, 'utf8'));
        const installed = String(parsed.fields && parsed.fields.name || '').trim().toLowerCase();
        if (installed === target) {
          throw new SkillDraftError(
            'SKILL_NAME_CONFLICT',
            `Skill call name conflicts with installed package: ${entry.name}`,
          );
        }
      } catch (error) {
        if (error instanceof SkillDraftError && error.code === 'SKILL_NAME_CONFLICT') throw error;
        // Existing malformed third-party skills remain inspectable; they do not reserve a call name.
      }
    }
  }

  _captureHistory(skillName, input = {}) {
    const id = this._newId('version', input.id);
    const skillDirectory = this._skillDir(skillName);
    const snapshot = scanPackage(skillDirectory, { allowMissing: true });
    if (input.expectedManifest && !sameManifest(snapshot, input.expectedManifest)) {
      throw new SkillDraftError('BASE_CONFLICT', 'Live skill changed before its history snapshot could be saved');
    }
    const parent = this._historySkillDir(skillName);
    fs.mkdirSync(parent, { recursive: true });
    const target = path.join(parent, id);
    if (fs.existsSync(target)) throw new SkillDraftError('HISTORY_EXISTS', 'Skill history version already exists');
    const temporary = path.join(parent, `.capturing-${id}-${randomToken()}`);
    fs.mkdirSync(temporary, { recursive: false });
    try {
      if (snapshot.exists) copyPackage(skillDirectory, path.join(temporary, 'package'), snapshot);
      const metadata = {
        schemaVersion: 1,
        id,
        skillName,
        capturedAt: this._at(),
        reason: input.reason || 'manual',
        draftId: input.draftId || null,
        snapshot,
        replacedBy: input.replacedBy || null,
        rollback: null,
      };
      fs.writeFileSync(path.join(temporary, 'version.json'), JSON.stringify(metadata, null, 2), 'utf8');
      fs.renameSync(temporary, target);
      return metadata;
    } catch (error) {
      fs.rmSync(temporary, { recursive: true, force: true });
      throw error;
    }
  }

  _historyFile(skillName, versionId) {
    const id = assertSafeId(versionId, 'version id');
    return path.join(this._historySkillDir(skillName), id, 'version.json');
  }

  _readHistory(skillName, versionId) {
    try { return JSON.parse(fs.readFileSync(this._historyFile(skillName, versionId), 'utf8')); } catch (error) {
      if (error && error.code === 'ENOENT') return null;
      throw error;
    }
  }

  _writeHistory(metadata) {
    atomicWriteJson(this._historyFile(metadata.skillName, metadata.id), metadata);
    return clone(metadata);
  }

  listHistory(skillName) {
    const directory = this._historySkillDir(skillName);
    let entries = [];
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch (_) { return []; }
    return entries.filter((entry) => entry.isDirectory() && SAFE_ID.test(entry.name) && !entry.name.startsWith('.'))
      .map((entry) => {
        try { return JSON.parse(fs.readFileSync(path.join(directory, entry.name, 'version.json'), 'utf8')); }
        catch (_) { return null; }
      })
      .filter(Boolean)
      .sort((left, right) => String(right.capturedAt).localeCompare(String(left.capturedAt)))
      .map(clone);
  }

  getHistory(skillName, versionId) { return clone(this._readHistory(skillName, versionId)); }

  _replaceLive(skillName, sourcePackage, sourceManifest, expectedCurrentManifest = null) {
    const live = this._skillDir(skillName);
    const parent = this.skillsDir;
    const prepared = path.join(parent, `.relay-next-${skillName}-${randomToken()}`);
    const previous = path.join(parent, `.relay-previous-${skillName}-${randomToken()}`);
    copyPackage(sourcePackage, prepared, sourceManifest);
    const currentBeforeSwap = scanPackage(live, { allowMissing: true });
    if (expectedCurrentManifest && !sameManifest(currentBeforeSwap, expectedCurrentManifest)) {
      fs.rmSync(prepared, { recursive: true, force: true });
      throw new SkillDraftError('BASE_CONFLICT', 'Live skill changed immediately before replacement');
    }
    const hadLive = currentBeforeSwap.exists;
    try {
      if (hadLive) fs.renameSync(live, previous);
      try {
        fs.renameSync(prepared, live);
      } catch (error) {
        if (hadLive && !fs.existsSync(live)) fs.renameSync(previous, live);
        throw error;
      }
      try { fs.rmSync(previous, { recursive: true, force: true }); } catch (_) {}
    } finally {
      fs.rmSync(prepared, { recursive: true, force: true });
      if (fs.existsSync(previous) && !fs.existsSync(live)) {
        try { fs.renameSync(previous, live); } catch (_) {}
      }
    }
    const current = scanPackage(live);
    if (!sameManifest(current, sourceManifest)) {
      throw new SkillDraftError('PUBLISH_VERIFY_FAILED', 'Published skill package did not match the draft');
    }
    return current;
  }

  _removeLive(skillName, expectedCurrentManifest = null) {
    const live = this._skillDir(skillName);
    const current = scanPackage(live, { allowMissing: true });
    if (expectedCurrentManifest && !sameManifest(current, expectedCurrentManifest)) {
      throw new SkillDraftError('ROLLBACK_CONFLICT', 'Live skill changed immediately before removal');
    }
    if (!current.exists) return missingManifest();
    const removed = path.join(this.skillsDir, `.relay-removed-${skillName}-${randomToken()}`);
    fs.renameSync(live, removed);
    try { fs.rmSync(removed, { recursive: true, force: true }); } catch (_) {}
    return scanPackage(live, { allowMissing: true });
  }

  publishDraft(id) {
    const record = this._requireRecord(id);
    if (record.status !== 'draft') {
      throw new SkillDraftError('INVALID_DRAFT_STATE', 'Only pending drafts can be published');
    }
    const liveManifest = scanPackage(this._skillDir(record.skillName), { allowMissing: true });
    if (!sameManifest(liveManifest, record.base)) {
      throw new SkillDraftError('BASE_CONFLICT', 'The live skill changed after this draft was created', {
        expected: record.base.treeHash,
        actual: liveManifest.treeHash,
      });
    }
    const validation = this.validateDraft(record.id);
    if (!validation.ok) {
      throw new SkillDraftError('DRAFT_INVALID', 'The skill draft did not pass static validation', validation.errors);
    }
    return this._publishPackage(record, path.join(this._draftDir(record.id), 'proposed'), record.proposed, record.base, validation);
  }

  _publishPackage(record, packageRoot, proposed, baseline, validation) {
    this._assertCallNameUnique(
      validation.frontmatter && validation.frontmatter.name,
      record.skillName,
    );
    const history = this._captureHistory(record.skillName, {
      expectedManifest: baseline,
      replacedBy: { exists: true, treeHash: proposed.treeHash },
      reason: 'publish-preimage',
      draftId: record.id,
    });
    const publishedManifest = this._replaceLive(record.skillName, packageRoot, proposed, baseline);
    history.replacedAt = this._at();
    record.status = 'published';
    record.updatedAt = history.replacedAt;
    record.published = {
      at: history.replacedAt,
      historyVersionId: history.id,
      treeHash: publishedManifest.treeHash,
    };
    try {
      this._writeHistory(history);
      this._writeRecord(record);
    } catch (error) {
      // The preimage already contains the replacement hash, so it remains
      // usable even after a crash. Never undo an intervening external edit.
      if (baseline.exists) {
        const previous = path.join(this._historySkillDir(record.skillName), history.id, 'package');
        this._replaceLive(record.skillName, previous, baseline, publishedManifest);
      } else this._removeLive(record.skillName, publishedManifest);
      // The rollback succeeded and the draft is still pending. Only retain a
      // recovery snapshot when the live state could not be restored.
      fs.rmSync(path.join(this._historySkillDir(record.skillName), history.id), { recursive: true, force: true });
      throw error;
    }
    return { draft: this._viewRecord(record), history: clone(history) };
  }

  rejectDraft(id, reason = '') {
    let record = this._requireRecord(id);
    if (record.status !== 'draft') {
      throw new SkillDraftError('INVALID_DRAFT_STATE', 'Only pending drafts can be rejected');
    }
    const at = this._at();
    record = this._foldDecisionCopies(record, at);
    record.status = 'rejected';
    record.updatedAt = at;
    record.rejection = { at, reason: String(reason || '').trim().slice(0, 1000) };
    this._writeRecord(record);
    return this._viewRecord(record);
  }

  restore(id) {
    let record = this._requireRecord(id);
    if (record.status !== 'rejected') throw new SkillDraftError('INVALID_DRAFT_STATE', 'Only ignored drafts can be restored');
    const at = this._at();
    record = this._foldDecisionCopies(record, at);
    record.restored = { at, rejection: record.rejection };
    record.updatedAt = at;
    record.status = 'draft';
    this._writeRecord(record);
    return this._viewRecord(record);
  }

  _foldDecisionCopies(record, at) {
    const matches = [...this._matchingRecords(record.skillName, record.base, record.proposed, ['draft', 'rejected'])];
    if (!matches.some(match => match.id === record.id)) return record;
    // The user can retry on any still-visible copy after an interrupted fold.
    record = matches.find(match => match.status === record.status && match.consolidatedFrom?.includes(record.id)) || record;
    const copies = matches.filter(match => match.id !== record.id);
    if (!copies.length) return record;
    const folded = new Set(record.consolidatedFrom || []);
    for (const copy of copies) {
      if (folded.has(copy.id)) continue;
      for (const source of draftSourceFields(copy).sources) this._addSource(record, source, source.count || 1);
      folded.add(copy.id);
    }
    // Keep the selected record in its old state until the last copy is folded.
    // A retry after any write failure can complete the decision without losing
    // sources, double counting them, or leaving two actionable copies.
    if (folded.size !== (record.consolidatedFrom || []).length) {
      record.consolidatedFrom = [...folded];
      this._writeRecord(record);
    }
    for (const copy of copies) {
      copy.status = 'superseded';
      copy.updatedAt = at;
      copy.supersededBy = record.id;
      copy.superseded = { at, draftId: record.id, reason: 'identical-candidate' };
      this._writeRecord(copy);
    }
    return record;
  }

  rollback(skillName, versionId, options = {}) {
    const name = assertSafeSkillName(skillName);
    const version = this._readHistory(name, versionId);
    if (!version) throw new SkillDraftError('HISTORY_NOT_FOUND', 'Skill history version does not exist');
    const current = scanPackage(this._skillDir(name), { allowMissing: true });
    let expected;
    if (Object.prototype.hasOwnProperty.call(options, 'expectedCurrentTreeHash')) {
      expected = { exists: options.expectedCurrentTreeHash != null, treeHash: options.expectedCurrentTreeHash || null };
    } else if (version.replacedBy) {
      expected = version.replacedBy;
    } else {
      throw new SkillDraftError('ROLLBACK_EXPECTATION_REQUIRED', 'This history version has no known replacement state');
    }
    if (!sameManifest(current, expected)) {
      throw new SkillDraftError('ROLLBACK_CONFLICT', 'The live skill no longer matches the version being rolled back', {
        expected: expected.treeHash,
        actual: current.treeHash,
      });
    }

    const backup = this._captureHistory(name, {
      expectedManifest: current,
      reason: 'rollback-preimage',
    });
    let restored;
    if (version.snapshot.exists) {
      const packageRoot = path.join(this._historySkillDir(name), version.id, 'package');
      const stored = scanPackage(packageRoot);
      if (!sameManifest(stored, version.snapshot)) {
        throw new SkillDraftError('HISTORY_CORRUPT', 'Stored skill history package does not match its manifest');
      }
      restored = this._replaceLive(name, packageRoot, version.snapshot, current);
    } else {
      restored = this._removeLive(name, current);
    }
    const at = this._at();
    backup.replacedBy = { exists: restored.exists, treeHash: restored.treeHash };
    backup.replacedAt = at;
    this._writeHistory(backup);
    version.rollback = {
      at,
      backupVersionId: backup.id,
      restoredTreeHash: restored.treeHash,
      restoredExists: restored.exists,
    };
    this._writeHistory(version);
    return {
      ok: true,
      skillName: name,
      restored: clone(restored),
      sourceVersionId: version.id,
      backupVersionId: backup.id,
    };
  }

  // Short aliases make IPC wiring concise while the explicit methods remain self-documenting.
  list(filter) { return this.listDrafts(filter); }
  get(id) { return this.getDraft(id); }
  diff(id) { return this.diffDraft(id); }
  validate(id) { return this.validateDraft(id); }
  publish(id) { return this.publishDraft(id); }
  reject(id, reason) { return this.rejectDraft(id, reason); }
  rebase(id, options) { return this.rebaseDraft(id, options); }
}

module.exports = {
  SkillDraftService,
  SkillDraftError,
  scanPackage,
  copyPackage,
  compareManifests,
  parseSkillFrontmatter,
  validateSkillPackage,
  unifiedTextDiff,
  sameManifest,
};
