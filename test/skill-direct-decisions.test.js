'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { SkillDraftClient } = require('../src/main/skills/skill-draft-client');
const { SkillDraftService, scanPackage } = require('../src/main/skills/skill-draft-service');
const { registerSkillDraftIpc } = require('../src/main/skills/skill-draft-ipc');
const { explicitSkillInstructionForTurn } = require('../src/main/skills/skill-explicit-instruction');
const { createSkillPresentationReceipts } = require('../src/main/skills/skill-use-reminder');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-skill-decision-'));
  const options = { skillsDir: path.join(root, 'skills'), draftsDir: path.join(root, 'drafts') };
  const service = new SkillDraftService(options), client = new SkillDraftClient(options);
  t.after(async () => { await client.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const live = path.join(service.skillsDir, 'minutes'), stage = path.join(root, 'proposal');
  const header = '\uFEFF---\r\nname: minutes\r\ndescription: 整理会议记录\r\n---\r\n';
  function write(dir, line) {
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, 'SKILL.md'), header + '# 记录\r\n\r\n' + line + '\r\n');
  }
  write(live, '按时间排列。');
  const read = () => fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8');
  const source = { skillName: 'minutes', rule: '按议题列出负责人。', conversationId: 'conv-1', runId: 'run-1' };
  const handlers = new Map(), events = [], reloads = [];
  registerSkillDraftIpc({
    ipcMain: { handle: (name, cb) => handlers.set(name, cb) }, getSkillDraftService: () => client,
    getExplicitSkillInstruction: ({ conversationId, runId }) => conversationId === source.conversationId && runId === source.runId ? source : null,
    broadcastSkillDraftEvent: (...args) => events.push(args), readSkillUsage: () => ({}), writeSkillUsage() {},
    getSkillMaintenanceHost: () => ({recordPublished() {}, forget() {}}), notifySkillUsageUpdated() {}, recordSkillActivity() {},
    reloadSkillsInLiveSessions: reason => reloads.push(reason),
  });
  const call = (method, ...args) => handlers.get(method)({}, ...args);
  function conflict() {
    write(stage, '按负责人排列。');
    const draft = service.createDraft({ skillName: 'minutes', stagingDir: stage });
    write(live, '按议题排列。');
    const options = { expectedCurrentTreeHash: scanPackage(live).treeHash, resolutions: { 'SKILL.md': { choice: 'proposed' } } };
    return { id: draft.id, options };
  }
  return { service, client, live, stage, write, read, source, events, reloads, call, conflict };
}

test('resolve once publishes the validated merge, preserves independent files and rolls back to the reviewed state', async t => {
  const h = fixture(t), { id, options } = h.conflict();
  fs.writeFileSync(path.join(h.live, 'notes.txt'), 'Independent edit');
  options.expectedCurrentTreeHash = scanPackage(h.live).treeHash;
  const before = h.read();
  const result = await h.call('skillDrafts:resolveAndPublish', { id, options });
  assert.equal(result.ok, true);
  assert.equal(result.result.draft.status, 'published');
  assert.equal(h.service.listSummaries().length, 1);
  assert.equal(h.service.listSummaries({ status: 'draft' }).length, 0);
  assert.deepEqual(h.events.map(event => event[0]), ['skillDraft.published']);
  assert.match(h.read(), /按负责人排列/);
  assert.equal(fs.readFileSync(path.join(h.live, 'notes.txt'), 'utf8'), 'Independent edit');
  await h.client.rollback('minutes', result.result.history.id, {});
  assert.equal(h.read(), before);
});

test('stale, invalid and missing choices keep the current skill; keeping the current version creates no release', async t => {
  const h = fixture(t), { id, options } = h.conflict();
  const before = h.read(), method = 'skillDrafts:resolveAndPublish';
  const expectedCurrentTreeHash = options.expectedCurrentTreeHash;
  for (const [opts, code] of [
    [{ expectedCurrentTreeHash }, 'REBASE_EXPECTATION_REQUIRED'],
    [{ ...options, expectedCurrentTreeHash: 'stale' }, 'REBASE_STALE'],
    [{ expectedCurrentTreeHash, resolutions: {} }, 'REBASE_CONFLICT'],
    [{ expectedCurrentTreeHash, resolutions: { 'SKILL.md': {text:'No frontmatter'} } }, 'MERGED_PACKAGE_INVALID'],
  ]) assert.equal((await h.call(method, { id, options: opts })).code, code);
  assert.equal(h.service.get(id).status, 'draft');
  const result = await h.call(method, { id, options: { expectedCurrentTreeHash, resolutions: { 'SKILL.md': { choice: 'current' } } } });
  assert.equal(result.result.alreadyApplied, true);
  assert.equal(h.read(), before);
  assert.equal(h.reloads.length, 0);
  assert.equal(h.service.listHistory('minutes').length, 0);
});

test('an explicit instruction writes only the authoritative sentence and its saved receipt can be undone once', async t => {
  const h = fixture(t), before = h.read();
  const other = path.join(h.live, 'template.txt');
  fs.writeFileSync(other, 'unchanged');
  const method = 'skills:rememberInstruction';
  assert.equal((await h.call(method, {runId:'else', conversationId:'conv-1', rule:'untrusted'})).saved, false);
  const receipt = await h.call(method, {...h.source, skillName:'else', rule:'untrusted'});
  assert.equal(receipt.saved, true);
  assert.equal(h.read().replace('\r\n- ' + h.source.rule + '\r\n\r\n',''), before);
  assert.equal(fs.readFileSync(other,'utf8'), 'unchanged');
  const [, saved] = h.events.find(event => event[0] === 'skillDraft.instructionSaved');
  assert.equal(saved.behaviorSummary, h.source.rule);
  assert.equal(saved.runId, h.source.runId);
  assert.equal((await h.call(method,h.source)).alreadySaved, true);
  assert.equal((await h.call('skillDrafts:rollback', {skillName:'minutes',versionId:saved.versionId})).ok, true);
  assert.equal(h.read(), before);
  assert.equal((await h.call(method,h.source)).alreadySaved, true);
  assert.equal(h.read(), before);
  assert.equal(h.events.filter(event => event[0] === 'skillDraft.instructionSaved').length, 1);
});

test('a failure writing the publish receipt restores the independently edited live version', t => {
  const h = fixture(t), { id, options } = h.conflict(), before = h.read();
  const writeRecord = h.service._writeRecord.bind(h.service);
  t.mock.method(h.service, '_writeRecord', record => {
    if (record.status === 'published') throw new Error('receipt unavailable');
    return writeRecord(record);
  });
  assert.throws(() => h.service.resolveAndPublish(id, options), /receipt unavailable/);
  assert.equal(h.read(), before);
  assert.equal(h.service.get(id).status, 'draft');
  assert.equal(h.service.listHistory('minutes').length, 0);
});

test('an example quoting the user rule still allows saving the instruction once', t => {
  const h = fixture(t);
  h.write(h.live, ['~~~text', h.source.rule, '~~~', '<!--', h.source.rule, '-->'].join('\r\n'));
  assert.equal(h.service.rememberInstruction(h.source).draft.status, 'published');
  assert.equal(h.service.rememberInstruction({...h.source, runId:'later'}).alreadySaved, true);
  assert.equal(h.service.listHistory('minutes').length, 1);
});

test('a conversational acceptance applies only to a displayed suggestion in the immediately preceding turn', () => {
  const receipts = createSkillPresentationReceipts();
  const turn = { runId: 'now', user: '以后都这样做。', status: 'complete' };
  const conversation = { id: 'c', turns: [{runId:'before',status:'complete'}, turn] };
  const catalog = () => [{name:'minutes'}, {name:'summary'}];
  const source = { id:'candidate', skillName:'minutes', conversationId:'c', runId:'before', rule:'按议题列出负责人。' };
  const current = { conversationId:'c', runId:'now' };
  const read = (context=current, senderId=1) => explicitSkillInstructionForTurn(context, () => conversation, catalog, receipts, senderId);
  const token = receipts.issue(1, source);
  assert.equal(read(), null);
  receipts.present(1, token);
  assert.equal(read().presented, source);
  assert.equal(read(current, 2), null);
  turn.user = '下次也这么做。';
  assert.equal(read(), null);
  turn.user = '以后都这样做。';
  assert.equal(read({conversationId:'other',runId:'now'}), null);
  assert.equal(read({conversationId:'c',runId:'before'}), null);
  turn.skill = { name:'summary' };
  assert.equal(read(), null);
  delete turn.skill;
  conversation.turns.splice(1, 0, {runId:'unrelated', status:'complete'});
  assert.equal(read(), null);
  conversation.turns.splice(1, 1);
  receipts.dismiss(1, token);
  assert.equal(read(), null);
  turn.skill = { name:'minutes' };
  turn.user = '以后按议题列出负责人。';
  assert.deepEqual(read(), { ...current, skillName:'minutes', rule:source.rule });
  turn.status = 'running';
  assert.equal(read(), null);
});

test('an exploratory question, refusal to make changes, or naming another skill never authorizes writing', () => {
  const catalog = () => [{name:'weekly', displayName:'周报'}, {name:'minutes', displayName:'会议纪要'}];
  const turn = {runId:'r', status:'complete', skill:{name:'weekly'}};
  const read = user => explicitSkillInstructionForTurn({conversationId:'c',runId:'r'},
    () => ({id:'c',turns:[{...turn,user}]}), catalog);
  for (const text of ['以后我想试试按截止日期排序，暂时别改技能。','以后按项目排序好还是按时间排序好',
    '以后把日期放前面，先别更新这个技能。','以后会议纪要按截止日期排序。']) assert.equal(read(text),null,text);
  assert.equal(read('以后周报按截止日期排序。').skillName, 'weekly');
});
