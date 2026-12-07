'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { createRequire } = require('node:module');
const { spawn } = require('node:child_process');
const { prepareSkillGenerationWorkspace, releaseSkillGenerationWorkspace, recoverSkillGenerationWorkspaces,
  captureGenerationLibrary, freezeGenerationBase, auditGenerationWrites } = require('../src/main/skills/skill-generation-workspace');
const { SkillDraftService } = require('../src/main/skills/skill-draft-service');
const feedback = require('../src/main/skills/skill-draft-feedback');
const { SkillDraftClient } = require('../src/main/skills/skill-draft-client');
const { registerSkillDraftIpc } = require('../src/main/skills/skill-draft-ipc');
const { supportsSkillWriteCapture } = require('../src/main/sdk/agent-environment');
const mainSource = fs.readFileSync(path.join(__dirname, '../src/main/bootstrap.js'), 'utf8');

function segment(start, end) {
  const first = mainSource.indexOf(start), last = mainSource.indexOf(end, first);
  assert.ok(first >= 0 && last > first, start);
  return mainSource.slice(first, last);
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-skill-generation-'));
  const skillsDir = path.join(root, 'live');
  const service = new SkillDraftService({ skillsDir, draftsDir: path.join(root, 'draft-state') });
  Object.assign(service, { captureGenerationLibrary, freezeGenerationBase, auditGenerationWrites });
  const write = (folder, text) => {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'SKILL.md'), `---\nname: guide\ndescription: Synthetic test instructions.\n---\n${text}\n`);
  };
  write(path.join(skillsDir, 'guide'), 'Original instructions.');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, skillsDir, service, write, prepare: () => prepareSkillGenerationWorkspace({ skillsDir, workspaceRoot: path.join(root, 'run') }) };
}

test('generation snapshots stay outside editable staging and the tool guard cannot reach them', async t => {
  const h = fixture(t), workspace = h.prepare();
  const read = folder => fs.readFileSync(path.join(folder, 'guide/SKILL.md'), 'utf8');
  assert.equal(read(workspace.baseDir), read(workspace.stagingRoot));
  h.write(path.join(workspace.stagingRoot, 'guide'), 'Candidate instructions.');
  assert.match(read(workspace.baseDir), /Original/);
  assert.match(read(h.skillsDir), /Original/);
  const context = vm.createContext({ fs, path });
  vm.runInContext(segment('function stagingPathAllowed(', '// 后台跑一次技能 review'), context);
  const guard = context.createStagingToolGuard(workspace.stagingRoot);
  assert.equal((await guard('Write', { file_path: path.join(workspace.stagingRoot, 'guide/SKILL.md') })).behavior, 'allow');
  assert.equal((await guard('Write', { file_path: path.join(workspace.baseDir, 'guide/SKILL.md') })).behavior, 'deny');
  assert.equal((await guard('Read', { file_path: '../base/guide/SKILL.md' })).behavior, 'deny');
});

test('copy-time live edits abort capture and remove only the newly created workspace', t => {
  const h = fixture(t), copy = fs.cpSync;
  t.mock.method(fs, 'cpSync', (source, destination, options) => {
    copy(source, destination, options);
    if (source === path.join(h.skillsDir, 'guide')) h.write(source, 'Concurrent live edit.');
  });
  assert.throws(() => h.prepare(), { code: 'BASE_CAPTURE_CONFLICT' });
  assert.equal(fs.existsSync(path.join(h.root, 'run')), false);
  assert.match(fs.readFileSync(path.join(h.skillsDir, 'guide/SKILL.md'), 'utf8'), /Concurrent/);
});

test('a pre-existing workspace is never reused or deleted', t => {
  const h = fixture(t), root = path.join(h.root, 'run');
  fs.mkdirSync(root); fs.writeFileSync(path.join(root, 'keep.txt'), 'existing workspace');
  assert.throws(() => h.prepare(), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(path.join(root, 'keep.txt'), 'utf8'), 'existing workspace');
});

test('draft creation keeps the generation baseline and detects later live edits', t => {
  const h = fixture(t), workspace = h.prepare();
  h.write(path.join(h.skillsDir, 'guide'), 'Concurrent live instructions.');
  h.write(path.join(workspace.stagingRoot, 'guide'), 'Generated candidate.');
  const draft = h.service.createDraft({ skillName: 'guide', stagingDir: workspace.stagingRoot, baseDir: workspace.baseDir });
  assert.equal(draft.readiness, 'stale');
  assert.equal(draft.canPublish, false);
  assert.match(h.service.diff(draft.id).text, /Original instructions/);
  assert.throws(() => h.service.publish(draft.id), { code: 'BASE_CONFLICT' });
});

test('an unchanged generation snapshot cannot become a rollback draft after live metadata changes', t => {
  const h = fixture(t), workspace = h.prepare();
  const metadata = path.join(h.skillsDir, 'guide/agents');
  fs.mkdirSync(metadata); fs.writeFileSync(path.join(metadata, 'relay.yaml'), 'display_name: Guide\n');
  assert.throws(() => h.service.createDraft({ skillName: 'guide', stagingDir: workspace.stagingRoot, baseDir: workspace.baseDir }), { code: 'NO_CHANGES' });
  assert.equal(h.service.list().length, 0);
});

test('lazy workspace keeps one searchable library, freezing only the original packages first written', async t => {
  const h = fixture(t);
  for (const name of ['second', 'untouched']) {
    const dir = path.join(h.skillsDir, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: fixture\n---\nOriginal ${name}`);
  }
  const client = new SkillDraftClient({ skillsDir: h.skillsDir, draftsDir: path.join(h.root, 'draft-state') });
  t.after(() => client.close());
  const ws = await prepareSkillGenerationWorkspace({ skillsDir: h.skillsDir, workspaceRoot: path.join(h.root, 'lazy'), lazyBase: true, io: client });
  try {
    assert.deepEqual(fs.readdirSync(ws.stagingRoot).sort(), ['guide','second','untouched']);
    assert.deepEqual(fs.readdirSync(ws.baseDir), []);
    assert.deepEqual(ws.draftCandidates(), []);
    await ws.auditWrites();
    const original = fs.readFileSync(path.join(ws.stagingRoot, 'guide/SKILL.md'), 'utf8');
    h.write(path.join(h.skillsDir, 'guide'), 'User edited live after generation began.');
    const file = path.join(ws.stagingRoot, 'guide/SKILL.md');
    await Promise.all([ws.beforeSkillWrite(file), ws.beforeSkillWrite(file), ws.beforeSkillWrite(path.join(ws.stagingRoot, 'second/SKILL.md'))]);
    fs.writeFileSync(file, original + '\nFirst edit.');
    await ws.beforeSkillWrite(file);
    fs.appendFileSync(file, '\nSecond edit.');
    assert.equal(fs.readFileSync(path.join(ws.baseDir, 'guide/SKILL.md'), 'utf8'), original);
    const dir = path.join(ws.stagingRoot, 'new-skill');
    await ws.beforeSkillWrite(path.join(dir, 'SKILL.md'));
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: new-skill\ndescription: fixture\n---\nNew skill');
    assert.deepEqual(fs.readdirSync(ws.baseDir).sort(), ['guide','second']);
    assert.equal(fs.existsSync(path.join(ws.baseDir, 'new-skill')), false);
    await ws.auditWrites();
    const inputs = ws.draftCandidates();
    const stale = await client.createDraft(inputs.find(item => item.skillName === 'guide'));
    assert.equal(stale.readiness, 'stale');
    assert.match((await client.diff(stale.id)).text, /Original instructions/);
    await assert.rejects(client.publish(stale.id), { code: 'BASE_CONFLICT' });
    const made = await client.createDraft(inputs.find(item => item.skillName === 'new-skill'));
    assert.equal(made.operation, 'create');
    await assert.rejects(client.createDraft(inputs.find(item => item.skillName === 'second')), { code: 'NO_CHANGES' });
    assert.deepEqual(inputs.map(item => item.skillName).sort(), ['guide','new-skill','second']);
    await assert.rejects(ws.beforeSkillWrite(path.join(ws.baseDir, 'guide/SKILL.md')));
  } finally { await releaseSkillGenerationWorkspace(ws.workspaceRoot); }
  await assert.rejects(ws.beforeSkillWrite(path.join(ws.stagingRoot, 'guide/SKILL.md')));
});

test('a new Windows package written with different casing has one actual draft and audit identity',
  { skip: process.platform !== 'win32' }, async t => {
    const h = fixture(t);
    const ws = prepareSkillGenerationWorkspace({ skillsDir: h.skillsDir, workspaceRoot: path.join(h.root, 'lazy'), lazyBase: true });
    const first = path.join(ws.stagingRoot, 'New-Guide/SKILL.md');
    const second = path.join(ws.stagingRoot, 'new-guide/references/info.md');
    await Promise.all([ws.beforeSkillWrite(first), ws.beforeSkillWrite(second)]);
    fs.mkdirSync(path.dirname(first));
    fs.writeFileSync(first, '---\nname: New-Guide\ndescription: fixture\n---\nNew');
    fs.mkdirSync(path.dirname(second), { recursive: true });
    fs.writeFileSync(second, 'Reference');
    assert.deepEqual(ws.draftCandidates().map(item => item.skillName), ['New-Guide']);
    await ws.auditWrites();
    await releaseSkillGenerationWorkspace(ws.workspaceRoot);
  });

test('an unobserved edit or new package never acquires a fabricated original', async t => {
  const h = fixture(t);
  const ws = prepareSkillGenerationWorkspace({ skillsDir: h.skillsDir, workspaceRoot: path.join(h.root, 'lazy'), lazyBase: true });
  const file = path.join(ws.stagingRoot, 'guide/SKILL.md');
  const original = fs.readFileSync(file);
  fs.appendFileSync(file, 'unobserved change');
  await assert.rejects(ws.beforeSkillWrite(file), { code: 'BASE_CAPTURE_CONFLICT' });
  assert.deepEqual(ws.draftCandidates(), []);
  await assert.rejects(ws.auditWrites(), { code: 'UNCAPTURED_SKILL_WRITE' });
  fs.writeFileSync(file, original);
  const other = path.join(ws.stagingRoot, 'other');
  h.write(other, 'Unobserved creation.');
  await assert.rejects(ws.auditWrites(), { code: 'UNCAPTURED_SKILL_WRITE' });
  assert.deepEqual(ws.draftCandidates(), []);
  await releaseSkillGenerationWorkspace(ws.workspaceRoot);
});

test('release waits for a freeze still queued when the SDK stops', async t => {
  const h = fixture(t);
  let settle;
  const io = { captureGenerationLibrary, auditGenerationWrites, freezeGenerationBase: opts => new Promise(resolve => {
    settle = () => { freezeGenerationBase(opts); resolve(); };
  }) };
  const ws = await prepareSkillGenerationWorkspace({ skillsDir: h.skillsDir, workspaceRoot: path.join(h.root, 'lazy'), lazyBase: true, io });
  const pointed = path.join(ws.stagingRoot,'guide/SKILL.md');
  const freezing = ws.beforeSkillWrite(pointed);
  await Promise.resolve();
  const cleanup = releaseSkillGenerationWorkspace(ws.workspaceRoot);
  await assert.rejects(ws.beforeSkillWrite(pointed));
  assert.ok(fs.existsSync(ws.stagingRoot));
  settle();
  await Promise.all([freezing,cleanup]);
  assert.equal(fs.existsSync(ws.workspaceRoot), false);
});

test('native Windows and round-trippable drive-mounted WSL workspaces support first-write capture', () => {
  assert.equal(supportsSkillWriteCapture('native', 'C:\\Relay', 'win32'), true);
  assert.equal(supportsSkillWriteCapture('wsl', 'd:\\技能 库\\stage', 'win32'), true);
  for (const unsupported of ['\\\\server\\share\\stage', '\\\\wsl.localhost\\Ubuntu\\tmp', '/home/user', 'C:relative', 'D:\\CON\\stage']) {
    assert.equal(supportsSkillWriteCapture('wsl', unsupported, 'win32'), false, unsupported);
  }
  assert.equal(supportsSkillWriteCapture('native', '/tmp/stage', 'linux'), false);
  assert.equal(supportsSkillWriteCapture('unknown', 'C:\\stage', 'win32'), false);
});

function mainFixture(h, environment = 'wsl') {
  const events = [], context = vm.createContext({ ...feedback, fs, path, crypto, console, process,
    readAppSettings: () => ({ agentEnvironment: environment }), supportsSkillWriteCapture: () => false,
    app: { getPath: () => h.root }, SKILLS_DIR: h.skillsDir, skillDraftService: h.service,
    prepareSkillGenerationWorkspace, releaseSkillGenerationWorkspace, refreshSkillUsageInBackground: async () => {},
    buildSkillCuratorPrompt: () => 'Synthetic curator', createStagingToolGuard: () => async () => {},
    Notification: { isSupported: () => false }, APP_ICON: null,
    broadcastSkillDraftEvent: (...args) => events.push(args),
  });
  vm.runInContext(segment('async function prepareSkillCurator()', "ipcMain.handle('data:pickImportZip'"), context);
  return { context, events };
}

test('scheduled curator freezes its base before generation and cleans both copies after finishing', async t => {
  const h = fixture(t), { context, events } = mainFixture(h);
  const workspace = await context.prepareSkillCurator();
  h.write(path.join(workspace.stagingRoot, 'guide'), 'Curated candidate.');
  h.write(path.join(h.skillsDir, 'guide'), 'Independent edit during curator run.');
  const result = await context.finalizeSkillCuratorDrafts({ ok: true }, workspace);
  assert.equal(result.drafts.length, 1);
  assert.equal(result.drafts[0].readiness, 'stale');
  assert.equal(fs.existsSync(workspace.workspaceRoot), false);
  assert.equal(events[0][0], 'skillDraft.created');
  assert.match(h.service.diff(result.drafts[0].id).text, /Original instructions/);
});

test('a missing write receipt preserves verified candidates and reports the partial failure without an approval notification', async t => {
  const h = fixture(t), { context, events } = mainFixture(h, 'native');
  context.supportsSkillWriteCapture = () => true;
  let notifications = 0;
  context.Notification = class { static isSupported() { return true; } show() { notifications++; } };
  context.currentAppIcon = () => undefined;
  const ws = await context.prepareSkillCurator();
  const original = path.join(ws.stagingRoot, 'guide/SKILL.md');
  await ws.beforeSkillWrite(original);
  fs.appendFileSync(original, '\nVerified candidate.');
  h.write(path.join(ws.stagingRoot, 'unobserved'), 'Unobserved creation.');
  const result = { ok: true };
  const { drafts } = await context.finalizeSkillCuratorDrafts(result, ws);
  assert.equal(result.ok, false);
  assert.match(result.error, /outside the generation write hook/);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].skillName, 'guide');
  assert.equal(events.length, 1);
  assert.equal(notifications, 0);
  assert.equal(fs.existsSync(ws.workspaceRoot), false);
});

test('cancelled curator only cleans its workspace and emits no draft or live write', async t => {
  const h = fixture(t), { context, events } = mainFixture(h);
  const workspace = await context.prepareSkillCurator();
  h.write(path.join(workspace.stagingRoot, 'guide'), 'Incomplete candidate.');
  await context.finalizeSkillCuratorDrafts({ ok: false }, workspace);
  assert.equal(fs.existsSync(workspace.workspaceRoot), false);
  assert.equal(h.service.list().length, 0);
  assert.equal(events.length, 0);
  assert.match(fs.readFileSync(path.join(h.skillsDir, 'guide/SKILL.md'), 'utf8'), /Original/);
});

test('shutdown drains every finalized curator candidate before deleting its workspace', async t => {
  const h = fixture(t), { context, events } = mainFixture(h);
  const workspace = await context.prepareSkillCurator();
  h.write(path.join(workspace.stagingRoot, 'guide'), 'First finalized candidate.');
  const second = path.join(workspace.stagingRoot, 'second');
  fs.mkdirSync(second);
  fs.writeFileSync(path.join(second, 'SKILL.md'), '---\nname: second\ndescription: Synthetic second candidate.\n---\nSecond finalized candidate.\n');

  class FakeWorker extends EventEmitter {
    constructor() { super(); this.sent = []; }
    postMessage(message) { this.sent.push(message); }
    ref() {}
    unref() {}
    reply() {
      const request = this.sent.at(-1);
      assert.equal(request.method, 'createDraft');
      // Persist through the real service when the simulated worker completes.
      const value = h.service.createDraft(...request.args);
      this.emit('message', { requestId: request.requestId, ok: true, value });
    }
  }
  const client = new SkillDraftClient({
    skillsDir: h.skillsDir, draftsDir: path.join(h.root, 'draft-state'), WorkerClass: FakeWorker,
  });
  context.skillDraftService = client;
  const finished = context.finalizeSkillCuratorDrafts({ ok: true }, workspace);
  const worker = client.worker;
  try {
    assert.equal(worker.sent.length, 1);
    const closing = client.close();
    await assert.rejects(client.list(), { code: 'SKILL_DRAFT_CLOSED' });

    worker.reply();
    await Promise.resolve();
    assert.equal(worker.sent.length, 2, 'The second candidate was admitted before shutdown');
    assert.equal(worker.sent[1].method, 'createDraft');
    assert.equal(fs.existsSync(workspace.workspaceRoot), true, 'Queued candidates still need their staging files');

    worker.reply();
    const result = await finished;
    assert.equal(result.drafts.length, 2);
    assert.deepEqual(h.service.list().map(draft => draft.skillName).sort(), ['guide', 'second']);
    assert.equal(events.length, 2);
    assert.equal(fs.existsSync(workspace.workspaceRoot), false);
    assert.match(fs.readFileSync(path.join(h.skillsDir, 'guide/SKILL.md'), 'utf8'), /Original/);
    assert.equal(fs.existsSync(path.join(h.skillsDir, 'second')), false);
    assert.deepEqual(worker.sent.at(-1), { type: 'close' });
    worker.emit('exit', 0);
    await closing;
  } finally {
    if (client.worker) worker.emit('exit', 1);
    await client.close();
    await finished;
  }
});

function reviewFixture(h, generate, environment = 'wsl') {
  const events = [], notices = [], runs = [];
  class Notification {
    static isSupported() { return true; }
    constructor(options) { this.options = options; }
    show() { notices.push(this.options); }
  }
  const context = vm.createContext({ ...feedback, fs, path, crypto, setImmediate, process, supportsSkillWriteCapture: () => false, readAppSettings: () => ({ agentEnvironment: environment }),
    console: { log() {}, warn() {}, error() {} },
    activeSkillReview: null, pendingSkillReviews: [], MAX_PENDING_SKILL_REVIEWS: 4,
    app: { getPath: () => h.root }, SKILLS_DIR: h.skillsDir,
    skillDraftService: h.service, prepareSkillGenerationWorkspace, releaseSkillGenerationWorkspace,
    buildSkillReviewPrompt: () => 'Synthetic review', createStagingToolGuard: () => async () => {},
    runRelayText: async options => { runs.push(options); await generate(options); },
    Notification, currentAppIcon: () => undefined,
    broadcastSkillDraftEvent: (...args) => events.push(args),
  });
  vm.runInContext(segment('async function runSkillReviewJob(', '// 读/写 二期配置'), context);
  return { context, events, notices, runs, async finish() {
    const deadline = Date.now() + 10000;
    while (context.activeSkillReview && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(context.activeSkillReview, null, 'Review should finish and release its queue');
  } };
}

test('conversation review compares against its initial copy even when live changes during generation', async t => {
  const h = fixture(t), review = reviewFixture(h, options => {
    h.write(path.join(options.cwd, 'guide'), 'Conversation candidate.');
    h.write(path.join(h.skillsDir, 'guide'), 'Live edited during conversation review.');
  });
  assert.equal((await review.context.runSkillReviewJob({ conversationText: 'Synthetic correction' })).started, true);
  await review.finish();
  const [draft] = h.service.list();
  assert.equal(draft.readiness, 'stale');
  assert.match(h.service.diff(draft.id).text, /Original instructions/);
  assert.equal(review.events[0][0], 'skillDraft.created');
  assert.equal(fs.existsSync(path.dirname(review.runs[0].cwd)), false);
  assert.throws(() => h.service.publish(draft.id), { code: 'BASE_CONFLICT' });
});

test('repeated conversation review reuses the candidate and suppresses duplicate notifications', async t => {
  const h = fixture(t), review = reviewFixture(h, options => {
    h.write(path.join(options.cwd, 'guide'), 'Same generated candidate.');
  });
  for (let index = 0; index < 2; index++) {
    review.context.runSkillReviewJob({ conversationText: `Synthetic review ${index}` });
    await review.finish();
  }
  const [draft] = h.service.list();
  assert.equal(h.service.list().length, 1);
  assert.equal(draft.sourceCount, 2);
  assert.equal(review.notices.length, 0);
  assert.equal(review.events[1][0], 'skillDraft.updated');
  assert.ok(review.runs.every(run => !fs.existsSync(path.dirname(run.cwd))));
});

test('replayed admissions for active and queued turns start one model review per conversation and run', async t => {
  const h = fixture(t), gate = Promise.withResolvers();
  const review = reviewFixture(h, () => gate.promise);
  const submit = (conversationId, runId) => review.context.runSkillReviewJob({
    conversationText: 'The same correction.', learningContext: { conversationId, runId, skillNames: [] },
  });
  const first = submit('chat-a', 'one');
  assert.equal((await submit('chat-a', 'one')).skipped, 'duplicate');
  assert.equal((await submit('chat-a', 'two')).queued, true);
  assert.equal((await submit('chat-a', 'two')).skipped, 'duplicate');
  assert.equal((await submit('chat-b', 'one')).queued, true);
  assert.equal(review.context.pendingSkillReviews.length, 2);
  assert.equal((await first).started, true);
  gate.resolve();
  await review.finish();
  assert.equal(review.runs.length, 3);
});

test('failed workspace setup releases the original turn for a later admission', async t => {
  const h = fixture(t), review = reviewFixture(h, () => {});
  const job = { conversationText: 'A correction.', learningContext: { conversationId: 'chat', runId: 'one', skillNames: [] } };
  review.context.prepareSkillGenerationWorkspace = () => { throw Error('synthetic setup failure'); };
  assert.equal((await review.context.runSkillReviewJob(job)).skipped, 'staging_failed');
  review.context.prepareSkillGenerationWorkspace = prepareSkillGenerationWorkspace;
  assert.equal((await review.context.runSkillReviewJob(job)).started, true);
  await review.finish();
  assert.equal(review.runs.length, 1);
});

test('failed conversation review cleans both snapshots without creating a candidate', async t => {
  const h = fixture(t), review = reviewFixture(h, options => {
    h.write(path.join(options.cwd, 'guide'), 'Partial candidate.');
    throw new Error('Synthetic generation failure');
  });
  review.context.runSkillReviewJob({ conversationText: 'Synthetic failed review' });
  await review.finish();
  assert.equal(h.service.list().length, 0);
  assert.equal(review.events.length, 0);
  assert.equal(review.notices.length, 0);
  assert.equal(fs.existsSync(path.dirname(review.runs[0].cwd)), false);
});

test('a synchronous setup failure in a queued review still drains the next review', async t => {
  const h = fixture(t), review = reviewFixture(h, () => {});
  let prepared = 0;
  review.context.prepareSkillGenerationWorkspace = options => {
    if (++prepared === 2) throw Error('fixture capture conflict');
    return prepareSkillGenerationWorkspace(options);
  };
  for (let i = 0; i < 3; i++) review.context.runSkillReviewJob({ conversationText: 'queued ' + i });
  await review.finish();
  assert.equal(prepared, 3);
  assert.equal(review.runs.length, 2);
  assert.deepEqual(fs.readdirSync(path.join(h.root, 'skill-review-staging')), []);
});

for (const end of ['result', 'timeout']) {
  test('conversation review awaits its real child before collecting drafts after ' + end, { timeout: 12000 }, async t => {
    const h = fixture(t), review = reviewFixture(h, () => {});
    let child, sdkPid, fireTimeout, workspace;
    const fixtureSdk = { query({ options }) {
      workspace = path.dirname(options.cwd);
      child = options.spawnClaudeCodeProcess({ command: process.execPath,
        args: ['-e', 'process.stdout.write(String(process.pid)); setInterval(() => {}, 10000)'],
        env: process.env, cwd: options.cwd, signal: options.abortController.signal });
      t.after(() => { if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL'); });
      const childExited = new Promise(resolve => child.once('exit', resolve));
      const ready = once(child.stdout, 'data', { signal: t.signal });
      return {
        close() {}, // Simulate a query that finishes before its OS process.
        async *[Symbol.asyncIterator]() {
          sdkPid = Number((await ready)[0].toString());
          h.write(path.join(options.cwd, 'guide'), 'Complete candidate before ' + end);
          if (end === 'timeout') { fireTimeout(); await childExited; }
          else yield { type: 'result', subtype: 'success', result: 'done' };
        },
      };
    } };
    const sdkPath = require.resolve('../src/main/sdk/claude-sdk');
    const source = fs.readFileSync(sdkPath, 'utf8').replace('let sdkPromise = null;', 'let sdkPromise = Promise.resolve(globalThis.fixtureSdk);');
    const context = vm.createContext({ fixtureSdk, process, AbortController, console: { warn() {}, error() {} },
      setTimeout: (callback, ms) => { if (ms === 90000) fireTimeout = callback; return setTimeout(callback, ms); },
      clearTimeout });
    const loaded = { exports: {} };
    new vm.Script('(function(require,module,exports,__dirname){\n' + source + '\n})', { filename: sdkPath })
      .runInContext(context)(createRequire(sdkPath), loaded, loaded.exports, path.dirname(sdkPath));
    review.context.runRelayText = options => loaded.exports.runText(options);
    let exitObserved = false;
    review.context.skillDraftService = { captureGenerationLibrary, freezeGenerationBase, auditGenerationWrites, createDraft(input) {
      try { process.kill(sdkPid, 0); }
      catch (error) { exitObserved = error.code === 'ESRCH'; }
      return h.service.createDraft(input);
    } };
    review.context.runSkillReviewJob({ conversationText: 'Isolated review' });
    await review.finish();
    assert.equal(exitObserved, true, 'The SDK process must be gone when drafts are collected');
    assert.equal(h.service.list().length, 1);
    assert.equal(fs.existsSync(workspace), false);
  });
}

test('startup recovers a killed owner and legacy staging, preserving active runs and other files', { timeout: 10000 }, async t => {
  const h = fixture(t);
  const parent = path.join(h.root, 'skill-review-staging');
  const orphan = path.join(parent, 'review-1710000000000-00000001');
  const ownerScript = [
    'const { prepareSkillGenerationWorkspace } = require(process.argv[1]);',
    'const workspace = prepareSkillGenerationWorkspace({ skillsDir: process.argv[2], workspaceRoot: process.argv[3] });',
    'if (process.platform === "win32") {',
    '  const { spawnManagedSdkProcess } = require(process.argv[4]);',
    '  const child = spawnManagedSdkProcess(process.execPath, ["-e", "console.log(process.pid);setTimeout(()=>{},8000)"],',
    '    { cwd: workspace.stagingRoot, stdio: ["ignore","pipe","inherit"] });',
    '  child.stdout.once("data", pid => process.stdout.write(pid));',
    '} else process.stdout.write("ready");',
    'setInterval(() => {}, 10000);',
  ].join('\n');
  const owner = spawn(process.execPath, ['-e', ownerScript, require.resolve('../src/main/skills/skill-generation-workspace'),
    h.skillsDir, orphan, require.resolve('../src/main/sdk/sdk-process-tree')],
    { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  t.after(() => { if (owner.exitCode == null && owner.signalCode == null) owner.kill('SIGKILL'); });
  const ownerExit = once(owner, 'exit');
  const ready = (await once(owner.stdout, 'data', { signal: t.signal }))[0].toString().trim();
  if (process.platform === 'win32') assert.ok(Number(ready) > 0);
  else assert.equal(ready, 'ready');
  owner.kill('SIGKILL'); await ownerExit;
  const active = prepareSkillGenerationWorkspace({ skillsDir: h.skillsDir, workspaceRoot: path.join(parent, 'review-1710000000000-00000002') });
  const legacy = path.join(h.root, 'skill-curator-staging', 'curator-1710000000000-00000003');
  fs.mkdirSync(path.join(legacy, 'proposed'), { recursive: true });
  fs.mkdirSync(path.join(parent, 'keep-this-directory'));
  const link = path.join(parent, 'review-1710000000000-00000004');
  fs.symlinkSync(h.skillsDir, link, 'junction');
  await recoverSkillGenerationWorkspaces(h.root);
  if (process.platform === 'win32') assert.throws(() => process.kill(Number(ready), 0), { code: 'ESRCH' });
  assert.equal(fs.existsSync(orphan), false);
  assert.equal(fs.existsSync(legacy), false);
  assert.ok(fs.existsSync(active.baseDir));
  assert.ok(fs.existsSync(path.join(parent, 'keep-this-directory')));
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  await releaseSkillGenerationWorkspace(h.skillsDir);
  assert.match(fs.readFileSync(path.join(h.skillsDir, 'guide/SKILL.md'), 'utf8'), /Original/);
  await releaseSkillGenerationWorkspace(active.workspaceRoot);
});

test('Windows staging removal retries an actual working-directory lock', { skip: process.platform !== 'win32', timeout: 10000 }, async t => {
  const h = fixture(t), workspace = h.prepare();
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 10000)'],
    { cwd: workspace.stagingRoot, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  t.after(() => { if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL'); });
  const exited = once(child, 'exit');
  await once(child.stdout, 'data', { signal: t.signal });
  await assert.rejects(fs.promises.rm(workspace.stagingRoot, { force: true, recursive: true }),
    error => ['EBUSY', 'EPERM'].includes(error.code));
  const removing = releaseSkillGenerationWorkspace(workspace.workspaceRoot);
  const unlock = setTimeout(() => child.kill('SIGKILL'), 100);
  try { await Promise.all([removing, exited]); }
  finally { clearTimeout(unlock); }
  assert.equal(fs.existsSync(workspace.workspaceRoot), false);
});

test('draft rebase IPC preserves conflict details and never reloads or publishes live skills', async () => {
  const handlers = new Map(), seen = [], events = [];
  const context = vm.createContext({
    ipcMain: { handle: (name, callback) => handlers.set(name, callback) },
    skillDraftService: { rebaseDraft(id, options) {
      seen.push({ id, options });
      if (!options.expectedCurrentTreeHash) throw Object.assign(new Error('Conflict'), { code: 'REBASE_CONFLICT', details: { currentTreeHash: 'current', conflicts: [{ path: 'SKILL.md' }] } });
      return { draft: { id: 'replacement', status: 'draft' }, previous: { id }, alreadyApplied: false };
    } }, broadcastSkillDraftEvent: (...args) => events.push(args),
  });
  registerSkillDraftIpc({ ...context, getSkillDraftService: () => context.skillDraftService });
  const handler = handlers.get('skillDrafts:rebase');
  const conflict = await handler({}, { id: 'original' });
  assert.equal(conflict.ok, false); assert.equal(conflict.code, 'REBASE_CONFLICT');
  assert.equal(conflict.details.currentTreeHash, 'current');
  const options = { expectedCurrentTreeHash: 'current', resolutions: { 'SKILL.md': { text: 'Resolved content' } } };
  const success = await handler({}, { id: 'original', options });
  assert.equal(success.result.draft.status, 'draft');
  assert.equal(seen[1].options, options);
  assert.equal(events[0][0], 'skillDraft.rebased');
});
