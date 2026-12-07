'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { scanPackage, sameManifest, copyPackage, SkillDraftError } = require('./skill-draft-service');

const activeRoots = new Map();
const pendingRemoval = new Set();
let retryTimer;

function scheduleRemovalRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(async () => {
    const batch = [...pendingRemoval];
    pendingRemoval.clear();
    for (const item of batch) {
      if (!activeRoots.has(item)) await removeWorkspace(item);
    }
    retryTimer = null;
    if (pendingRemoval.size) scheduleRemovalRetry();
  }, 60000);
  retryTimer.unref?.();
}

async function removeWorkspace(root) {
  try {
    // Do not descend through a staging root replaced by a symlink or junction.
    if (!(await fs.promises.lstat(path.dirname(root))).isDirectory()) return;
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    pendingRemoval.delete(root);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn('[skill-staging] 清理 %s 失败，将重试: %s', path.basename(root), error.code);
      pendingRemoval.add(root);
      scheduleRemovalRetry();
    }
  }
}

async function releaseSkillGenerationWorkspace(workspaceRoot) {
  const root = path.resolve(workspaceRoot);
  const state = activeRoots.get(root);
  if (!state) return;
  state.closing = true;
  try {
    // A timed-out SDK invocation may have abandoned its pre-write callback.
    await Promise.allSettled(state.freezes.values());
    await removeWorkspace(root);
  }
  finally { activeRoots.delete(root); }
}

// Called only by the owner of Relay's profile-wide single-instance lock.
// Previous versions used the same run names but wrote no ownership metadata.
async function recoverSkillGenerationWorkspaces(userData) {
  for (const kind of ['review', 'curator']) {
    const parent = path.join(userData, 'skill-' + kind + '-staging');
    try {
      if (!(await fs.promises.lstat(parent)).isDirectory()) continue;
      const names = await fs.promises.readdir(parent, { withFileTypes: true });
      const runName = new RegExp('^' + kind + '-[0-9]{13}-[a-f0-9]{8}$');
      for (const entry of names) {
        const root = path.resolve(parent, entry.name);
        if (entry.isDirectory() && runName.test(entry.name) && !activeRoots.has(root)) {
          await removeWorkspace(root);
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('[skill-staging] 恢复 %s 失败: %s', kind, error.code);
    }
  }
}


// These three operations also run on the existing draft worker. Only names and
// initial tree hashes cross the thread boundary; full manifests stay local.
function captureGenerationLibrary({ skillsDir, baseDir, stagingRoot, lazyBase }) {
  const initial = new Map();
  const entries = fs.existsSync(skillsDir) ? fs.readdirSync(skillsDir, { withFileTypes: true }) : [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const source = path.join(skillsDir, entry.name);
    if (!fs.existsSync(path.join(source, 'SKILL.md'))) continue;
    const original = scanPackage(source);
    const candidate = path.join(stagingRoot, entry.name);
    const first = lazyBase ? candidate : path.join(baseDir, entry.name);
    fs.cpSync(source, first, { recursive: true, force: false, errorOnExist: true });
    if (!sameManifest(original, scanPackage(first)) || !sameManifest(original, scanPackage(source))) {
      throw new SkillDraftError('BASE_CAPTURE_CONFLICT', 'Skill changed while its generation baseline was captured');
    }
    if (!lazyBase) {
      fs.cpSync(first, candidate, { recursive: true, force: false, errorOnExist: true });
      if (!sameManifest(original, scanPackage(candidate))) {
        throw new SkillDraftError('BASE_CAPTURE_CONFLICT', 'Candidate copy does not match its generation baseline');
      }
    }
    initial.set(entry.name, original.treeHash);
  }
  return initial;
}

function freezeGenerationBase({ baseDir, stagingRoot, skillName, treeHash }) {
  const source = path.join(stagingRoot, skillName);
  const manifest = scanPackage(source);
  if (manifest.treeHash !== treeHash) {
    throw new SkillDraftError('BASE_CAPTURE_CONFLICT', 'Skill was modified before its original package could be captured');
  }
  copyPackage(source, path.join(baseDir, skillName), manifest);
}

function auditGenerationWrites({ stagingRoot, initial, touched }) {
  // Detect a missing SDK write hook or a concurrent external edit. An
  // unobserved change has no trustworthy old bytes and cannot become a draft.
  const entries = fs.readdirSync(stagingRoot, { withFileTypes: true });
  const seen = new Set();
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (touched.has(entry.name)) continue;
    if (!initial.has(entry.name) && !(entry.isDirectory() && fs.existsSync(path.join(stagingRoot, entry.name, 'SKILL.md')))) continue;
    const manifest = scanPackage(path.join(stagingRoot, entry.name));
    if (!initial.has(entry.name) || manifest.treeHash !== initial.get(entry.name)) {
      throw new SkillDraftError('UNCAPTURED_SKILL_WRITE', 'A skill changed outside the generation write hook: ' + entry.name);
    }
    seen.add(entry.name);
  }
  for (const name of initial.keys()) {
    if (!touched.has(name) && !seen.has(name)) throw new SkillDraftError('UNCAPTURED_SKILL_WRITE', 'A generation package was removed: ' + name);
  }
}

const localIO = { captureGenerationLibrary, freezeGenerationBase, auditGenerationWrites };

function writableSkillName(stagingRoot, filePath) {
  if (typeof filePath !== 'string' || !filePath) throw new Error('Missing skill write path');
  if (!fs.lstatSync(stagingRoot).isDirectory()) throw new Error('技能工作区已替换');
  const relative = path.relative(stagingRoot, path.resolve(stagingRoot, filePath));
  const parts = relative.split(path.sep);
  if (path.isAbsolute(relative) || parts.length < 2 || parts[0].startsWith('.')
      || parts.some(part => !part || /[<>:"|?*\x00-\x1f]|[. ]$/.test(part)
        || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error('Write must target a file inside the isolated skill package');
  }
  let current = stagingRoot, name = parts[0];
  for (const part of parts) {
    current = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(current); }
    catch (error) { if (error.code === 'ENOENT') break; throw error; }
    if (stat.isSymbolicLink()) throw new Error('A skill write cannot follow a symbolic link');
    if (current === path.join(stagingRoot, parts[0])) name = path.basename(fs.realpathSync.native(current));
  }
  return name;
}

function prepareSkillGenerationWorkspace({ skillsDir, workspaceRoot, lazyBase = false, io = localIO }) {
  const root = path.resolve(workspaceRoot);
  const baseDir = path.join(root, 'base'), stagingRoot = path.join(root, 'proposed');
  fs.mkdirSync(path.dirname(root), { recursive: true });
  if (!fs.lstatSync(path.dirname(root)).isDirectory()) throw new Error('技能工作区父目录无效');
  fs.mkdirSync(root);
  const state = { closing: false, freezes: new Map() };
  activeRoots.set(root, state);

  const ready = initial => {
    const touched = new Set();
    const workspace = { workspaceRoot: root, stagingRoot, baseDir };
    // Concurrent first writes can spell a new NTFS directory differently
    // before it exists. Resolve its actual directory name after the tools exit.
    const writtenPackages = () => {
      const result = new Set();
      for (const supplied of touched) {
        const folder = path.join(stagingRoot, supplied);
        try {
          if (fs.lstatSync(folder).isDirectory()) result.add(path.basename(fs.realpathSync.native(folder)));
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      return result;
    };
    workspace.draftCandidates = () => {
      const names = lazyBase ? [...writtenPackages()] : fs.readdirSync(stagingRoot, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('.')).map(entry => entry.name);
      return names.filter(name => fs.existsSync(path.join(stagingRoot, name, 'SKILL.md'))).map(skillName => ({
        skillName, stagingDir: path.join(stagingRoot, skillName), baseDir, expectedBaseTreeHash: initial.get(skillName) ?? null,
      }));
    };
    if (lazyBase) {
      workspace.beforeSkillWrite = async filePath => {
        if (state.closing || !activeRoots.has(root)) throw new Error('技能工作区已关闭');
        const name = writableSkillName(stagingRoot, filePath);
        if (!state.freezes.has(name)) {
          const freeze = Promise.resolve().then(() => {
            if (initial.has(name)) return io.freezeGenerationBase({ baseDir, stagingRoot, skillName: name, treeHash: initial.get(name) });
          }).then(() => { touched.add(name); });
          state.freezes.set(name, freeze);
        }
        const freeze = state.freezes.get(name);
        try { await freeze; }
        catch (error) {
          if (state.freezes.get(name) === freeze) state.freezes.delete(name);
          throw error;
        }
      };
      workspace.auditWrites = async () => io.auditGenerationWrites({ stagingRoot, initial, touched: writtenPackages() });
    }
    return workspace;
  };
  const failed = error => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
      activeRoots.delete(root);
    } catch (_) { void releaseSkillGenerationWorkspace(root); }
    throw error;
  };
  try {
    fs.mkdirSync(baseDir);
    fs.mkdirSync(stagingRoot);
    const capture = io.captureGenerationLibrary({ skillsDir, baseDir, stagingRoot, lazyBase });
    if (capture && typeof capture.then === 'function') return capture.then(ready).catch(async error => {
      await releaseSkillGenerationWorkspace(root);
      throw error;
    });
    return ready(capture);
  } catch (error) { return failed(error); }
}

module.exports = { prepareSkillGenerationWorkspace, releaseSkillGenerationWorkspace, recoverSkillGenerationWorkspaces,
  captureGenerationLibrary, freezeGenerationBase, auditGenerationWrites };
