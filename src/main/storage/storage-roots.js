'use strict';

const fs = process.versions.electron ? require('original-fs') : require('node:fs');
const path = require('node:path');
const { conversationFolder, validConversationId, workspaceKey, UUID } = require('../projects/workspace-identity');
const { inspectDirectory } = require('../projects/owned-directory-cleanup');

const absolute = value => typeof value === 'string' && !value.includes('\0') && path.isAbsolute(value);
function samePath(a, b) { return absolute(a) && absolute(b) && workspaceKey(a) === workspaceKey(b); }
function isWithinDirectory(parent, candidate) {
  if (!absolute(parent) || !absolute(candidate)) return false;
  const relative = path.relative(parent, candidate);
  return relative === '' || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

// Registry locations may predate the current preferences. Only accept the
// allocated child; choosing a parent as a preference never establishes ownership.
async function storageRoots(input, issue, progress) {
  const roots = new Map(), folders = new Map(), externalProjects = new Set();
  const records = (input.locations || []).filter(record => validConversationId(record?.conversationId));
  const forks = [];
  function add(real, meta) {
    const key = workspaceKey(real), previous = roots.get(key);
    if (previous) {
      if (previous.kind === meta.kind) {
        for (const id of meta.conversationIds || []) previous.conversationIds.add(id);
      } else if (!(previous.kind === 'workspace' && meta.kind === 'output')) issue(real, 'OVERLAPPING_OWNERSHIP');
      return previous;
    }
    const root = { ...meta, path: real, conversationIds: new Set(meta.conversationIds || []) };
    roots.set(key, root); return root;
  }
  async function privateRoot(dir, meta, optional = false) {
    if (!absolute(dir)) { issue(null, 'INVALID_ROOT'); return; }
    try {
      const stat = await fs.promises.lstat(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) { issue(dir, 'UNSAFE_ROOT'); return; }
      add(await fs.promises.realpath(dir), meta);
    } catch (error) { if (!(optional && error.code === 'ENOENT')) issue(dir, error.code || 'READ_FAILED'); }
  }
  async function registered(target, meta, optional = false) {
    try {
      const checked = await inspectDirectory(target);
      if (checked) return add(checked.realDir, meta);
      if (!optional) issue(target.dir, 'ENOENT');
    } catch (error) { issue(target.dir, error.code || 'UNSAFE_ROOT'); }
    return null;
  }
  await privateRoot(input.userDataDir, { kind: 'data', label: '应用数据目录' });
  for (const extra of input.extraRoots || []) {
    await privateRoot(extra.path, { kind: 'extra', category: extra.category, label: extra.label }, !!extra.optional);
  }
  for (const item of records) {
    const id = item.conversationId, folder = conversationFolder(id);
    folders.set(folder, id);
    const ids = [id];
    const { cwd, browseScope: scope } = item;
    if (item.managed) {
      const base = item.managedRoot || (absolute(cwd) && path.dirname(cwd));
      if (!absolute(base) || !samePath(cwd, path.join(base, folder)) || scope?.cwd && !samePath(scope.cwd, cwd)) {
        issue(absolute(cwd) ? cwd : null, 'WORKSPACE_NOT_OWNED');
      } else {
        await registered({ root: base, dir: cwd, realDir: scope?.realCwd },
          { kind: 'workspace', label: '会话工作区', conversationIds: ids });
      }
    } else if (absolute(cwd)) {
      forks.push(item);
      externalProjects.add(workspaceKey(cwd));
      if (absolute(scope?.realCwd)) externalProjects.add(workspaceKey(scope.realCwd));
    }
    async function scratch(root, dir, realRoot, label, marker, optional = false) {
      const name = marker && samePath(dir, item.scratchMigration.stagingDir)
        ? '.relay-migrate-' + folder + '-' + marker.token : folder;
      if (!absolute(root) || !samePath(dir, path.join(root, name)) || realRoot && !absolute(realRoot)) {
        issue(absolute(dir) ? dir : null, 'SCRATCH_NOT_OWNED'); return;
      }
      await registered({ root, dir, realRoot, marker }, { kind: 'scratch', label, conversationIds: ids }, optional);
    }
    if (item.scratchDir) await scratch(item.scratchRoot, item.scratchDir, item.scratchRootReal, '会话过程文件');
    for (const previous of Array.isArray(item.scratchPrevious) ? item.scratchPrevious : []) {
      await scratch(previous?.root, previous?.dir, previous?.realRoot, '迁移前的过程文件');
    }
    const txn = item.scratchMigration;
    if (txn) {
      const { token, root, realRoot, sourceDir, targetDir, stagingDir } = txn;
      if (!/^[0-9a-f]{32}$/.test(token) || !absolute(root) || !samePath(sourceDir, item.scratchDir)
          || !samePath(targetDir, path.join(root, folder)) || !samePath(stagingDir, path.join(root, '.relay-migrate-' + folder + '-' + token))) {
        issue(absolute(targetDir) ? targetDir : null, 'SCRATCH_NOT_OWNED');
      } else {
        const marker = { conversationId: id, token, source: sourceDir, target: targetDir };
        // The rename changes which of these two paths exists during a migration.
        for (const dir of [stagingDir, targetDir]) await scratch(root, dir, realRoot, '迁移中的过程文件', marker, true);
      }
    }
    progress();
  }
  for (const item of forks) {
    const { cwd, outputDir, conversationId, browseScope: scope } = item;
    const real = absolute(scope?.realCwd) ? scope.realCwd : cwd;
    const owner = roots.get(workspaceKey(real));
    if (owner?.kind === 'workspace' && (!outputDir || samePath(outputDir, path.join(cwd, 'outputs')))) {
      owner.conversationIds.add(conversationId);
      continue;
    }
    // A surviving fork can retain its pinned, dedicated outputs even after
    // removal of the owning chat. Its working directory is still out of scope.
    if (!owner && (UUID.test(path.basename(cwd)) || /^conversation-[0-9a-f]{32}$/.test(path.basename(cwd)))
      && samePath(cwd, scope?.cwd) && absolute(scope.realCwd) && samePath(outputDir, scope.outputDir)
      && samePath(outputDir, path.join(cwd, 'outputs')) && samePath(scope.realOutput, path.join(scope.realCwd, 'outputs'))) {
      await registered({ root: cwd, realRoot: scope.realCwd, dir: outputDir, realDir: scope.realOutput },
        { kind: 'output', label: '共享会话成果', conversationIds: [conversationId] });
    }
  }
  for (const [key, root] of roots) {
    if (root.kind === 'workspace') externalProjects.delete(key);
    if (root.kind === 'scratch' && externalProjects.has(key)) { roots.delete(key); issue(root.path, 'SCRATCH_NOT_OWNED'); }
  }
  return { roots, folders, externalProjects };
}

module.exports = { storageRoots, isWithinDirectory };
