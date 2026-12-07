'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { durableRule, readSkillLearningContext } = require('../src/main/skills/skill-learning-context');
const { SkillDraftService } = require('../src/main/skills/skill-draft-service');
const { reportGeneratedDrafts } = require('../src/main/skills/skill-draft-feedback');

const step = '把缺少日期的事项列入「待确认」。';
const catalog = () => [{name:'weekly', callName:'week',displayName:'周报整理'}];
const turn = (runId, more={}) => ({runId,user:step,skill:{name:'weekly'},status:'complete',...more});
const context = (conversationId,runId,more) => readSkillLearningContext({id:conversationId,turns:[turn(runId,more)]},runId,catalog);
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'relay-evidence-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const skillsDir = path.join(root,'skills'), draftsDir = path.join(root,'drafts'), stage = path.join(root,'stage');
  const pack = (dir,name,body) => {
    fs.mkdirSync(dir,{recursive:true}); fs.writeFileSync(path.join(dir,'SKILL.md'),'---\nname: '+name+'\ndescription: 整理资料\n---\n# 流程\n'+body+'\n');
  };
  pack(path.join(skillsDir,'weekly'),'weekly','收集项目动态。');
  pack(stage,'weekly','收集项目动态。\n- '+step);
  const service = new SkillDraftService({skillsDir,draftsDir});
  return {service,stage,pack,create:(learningContext,extra={})=>service.createDraft({skillName:'weekly',stagingDir:stage,learningContext,...extra})};
}

test('explicit instruction requires a direct self-contained request and keeps the business label', () => {
  assert.equal(durableRule('以后'+step), step);
  for (const text of ['以后都这样做','他说以后'+step,'如果我说「以后都这样做」会怎样','以后不要记住我的偏好','以后请解释这是什么？','以后按主题整理。另外把邮件发给我。']) assert.equal(durableRule(text),null,text);
  const earlier = turn('a');
  const read = text => readSkillLearningContext({id:'c',turns:[earlier,turn('b',{skill:null,user:text})]},'b',catalog);
  assert.deepEqual(read('以后周报整理按负责人分组。').skillNames,['weekly']);
  assert.deepEqual(read('以后以金额排序。').skillNames,[]);
  assert.equal(context('c','r',{status:'error'}),null);
  assert.equal(context('c','r',{forkedFromRunId:'a'}),null);
});

test('independent observed tasks promote only the actual single change and carry the current delivery identity', t => {
  const h=fixture(t);
  assert.equal(h.create(null).learning,undefined);
  let result=h.create(context('one','a')); assert.equal(result.learning.taskCount,1);
  result=h.create(context('one','b')); assert.equal(result.learning.eligible,false);
  assert.equal(h.service.observeTaskCompletion(context('other','wrong',{skill:{name:'other'}})).length,0);
  assert.equal(h.service.observeTaskCompletion(context('other','neg',{user:'不要'+step})).length,0);
  assert.equal(h.service.observeTaskCompletion(context('other','run',{user:'帮我整理周报',assistant:step})).length,0);
  const late=context('two','c'); const [advanced]=h.service.observeTaskCompletion(late);
  assert.equal(advanced.learning.eligible,true); assert.equal(advanced.learning.rule,step); assert.equal(advanced.learning.taskCount,2);
  const emitted=[];reportGeneratedDrafts([advanced],(kind,payload)=>emitted.push({kind,conversationId:payload.conversationId,runId:payload.runId}),late);
  assert.deepEqual(emitted,[{kind:'skillDraft.updated',conversationId:'two',runId:'c'}]);
  assert.equal(h.service.observeTaskCompletion(late).length,0);
  assert.equal(h.service.listSummaries()[0].learning.eligible,true);
});

test('selecting and invoking the same installed skill does not enumerate the catalog', () => {
  const selected = { name: 'weekly', callName: 'week' };
  const activity = {items:[{type:'tool',toolName:'Skill',status:'success',input:{skill:'week'}}]};
  const saved = {id:'c',turns:[turn('r',{skill:selected,activity})]};
  const evidence = readSkillLearningContext(saved,'r',() => assert.fail('unrelated skill metadata read'),name => name === 'weekly');
  assert.deepEqual(evidence.skillNames,['weekly']);
});

test('ambiguous or multi-file packages stay in maintenance, and SDK proposals wait for the actual completed task', t => {
  const h=fixture(t), first=context('one','a');
  fs.writeFileSync(path.join(h.stage,'more.txt'),'private control change');
  assert.equal(h.create(first).learning,undefined);
  fs.unlinkSync(path.join(h.stage,'more.txt'));
  const sdk=h.create(null,{sourceRef:{type:'sdk-proposal',conversationId:'one',runId:'a'}});
  assert.equal(sdk.learning,undefined);
  assert.equal(h.service.observeTaskCompletion(context('other','other')).length,0);
  assert.equal(h.service.observeTaskCompletion(first)[0].id,sdk.id);
  h.pack(h.stage,'weekly','收集项目动态。\n- '+step+'\n- 同时同步团队日历。');
  assert.equal(h.create(first).learning,undefined);
});

test('a new skill can earn independent evidence including a rule confirmed by matching successful output', t => {
  const h=fixture(t), name='summary';
  h.pack(h.stage,name,step);
  const first=context('c1','r1',{skill:null});
  assert.equal(h.service.createDraft({skillName:name,stagingDir:h.stage,learningContext:first}).learning.eligible,false);
  const second=context('c2','r2',{skill:null,user:'请生成周报',assistant:step,activity:{items:[{type:'tool',toolName:'FormatReport',status:'success',result:step}]}});
  const [confirmed]=h.service.observeTaskCompletion(second);
  assert.equal(confirmed.learning.eligible,true);assert.equal(confirmed.operation,'create');
});

test('task completion opens zero legacy manifests and hashes zero package files for unrelated work after restart', t => {
  const h = fixture(t);
  for (let i = 0; i < 143; i++) {
    const dir = path.join(h.service.draftRecordsDir, 'old_' + i);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'record.json'), JSON.stringify({ id: 'old_' + i, skillName: 'weekly', status: 'draft' }));
  }
  h.create(context('first', 'one'));
  const restarted = new SkillDraftService({ skillsDir: h.service.skillsDir, draftsDir: h.service.draftsDir });
  const read = fs.readFileSync, paths = [];
  fs.readFileSync = function(file, ...args) { paths.push(String(file)); return read.call(this, file, ...args); };
  try {
    assert.equal(restarted.observeTaskCompletion(context('second','two',{user:'生成另一个周报'})).length, 0);
    assert.equal(paths.filter(file => file.includes('old_')).length, 0);
    assert.deepEqual(paths.map(file => path.basename(file)), ['record.json']);
    paths.length = 0;
    assert.equal(restarted.observeTaskCompletion(context('third','three',{skill:null})).length, 0);
    assert.deepEqual(paths, []);
  } finally { fs.readFileSync = read; }
});

test('ordinary first turn waits for the incremental history commit before it can corroborate a new skill', {timeout: 10000}, async t => {
  const { createHistoryStore } = require('../src/main/app/history-store');
  const { completeConversationTurn } = require('../src/main/app/conversation-mutations');
  const { SkillDraftClient } = require('../src/main/skills/skill-draft-client');
  const { harness, result } = require('./renderer-activity-harness.cjs');
  const vm = require('node:vm');
  const bootstrap = require.resolve('../src/main/bootstrap');
  const source = fs.readFileSync(bootstrap, 'utf8');
  const handlers = new Map(), events = [], skills = fixture(t), h = harness();
  const client = new SkillDraftClient({ skillsDir: skills.service.skillsDir, draftsDir: skills.service.draftsDir });
  t.after(() => client.close());
  assert.equal(client.hasLearningIndex(), false);
  skills.pack(skills.stage, 'summary', step);
  skills.service.createDraft({ skillName:'summary', stagingDir:skills.stage, learningContext:context('first','one',{skill:null}) });
  h.conv.kind = 'chat';
  h.conv.turns[0].user = h.run.turn.user = step;
  h.conv.turns[0].status = 'running';
  const store = createHistoryStore({getUserDataDir: () => skills.service.draftsDir, recoverLegacyOutput: value => value});
  store.writeHistoryIndex([]);
  store.persistConversationRecord(h.conv);
  Object.assign(h.conv, store.loadForRenderer('conv'));
  const host = vm.createContext({
    ipcMain: {handle: (key, fn) => handlers.set(key, fn)}, require: require('node:module').createRequire(bootstrap),
    permissionCaller: () => true, taskLedger: {get: () => ({source:{conversationId:'conv'},metadata:{turnTs:h.run.turn.ts}})},
    historyStore:store, completeConversationTurn, projectConversation: value => value,
    backgroundTurnHistory:{persist: (record, commit) => commit(record)}, skillDraftService:client,
    getReviewConfig: () => ({enabled:true}), listSkillNames:catalog, hasInstalledSkillName: name => name === 'weekly', reportGeneratedDrafts,
    broadcastSkillDraftEvent: (_type,data) => events.push(data),
  });
  const edit = source.indexOf('function editHistoryTurns(');
  vm.runInContext(source.slice(edit,source.indexOf('\nfunction ',edit+1)),host);
  for (const route of ['history:completeTurn','skills:autoReview']) {
    const start = source.indexOf("ipcMain.handle('" + route + "'");
    vm.runInContext(source.slice(start,source.indexOf('\n});',start)+4),host);
  }
  for (const name of ['finishRun','normalizeReviewText','reviewTextSimilarity','skillReviewSignalReasons','maybeAutoReviewSkills']) h.loadFunction(name);
  let release, started, completed;
  const pending = new Promise(resolve => { release = resolve; });
  const saving = new Promise(resolve => { started = resolve; });
  const observed = new Promise(resolve => { completed = resolve; });
  h.context.window.api.history.supportsDelta = true;
  h.context.window.api.history.load = id => Promise.resolve(store.loadForRenderer(id));
  h.context.window.api.history.completeTurn = async (id,runId,turnTs,payload) => {
    assert.equal(payload.compact,true);
    started();
    await pending;
    return handlers.get('history:completeTurn')({}, {id,runId,turnTs,payload});
  };
  let calls = 0;
  h.context.window.api.skills = {
    getReviewConfig: async () => ({ok:true,enabled:true,everyTurns:6}),
    autoReview: async (conversationText,workingDir,triggerReason,task) => {
      calls++;
      assert.equal(conversationText,null);
      const value = await handlers.get('skills:autoReview')({}, {conversationText,workingDir,triggerReason,task});
      completed(value);
      return value;
    },
  };
  const finish = h.context.finishRun('job',{exitCode:0,finalResult:result('周报已完成。')});
  await saving;
  assert.equal(calls,0);
  assert.equal(store.loadConversation('conv').turns[0].status,'running');
  release();
  await finish;
  const outcome = await observed;
  assert.equal(outcome.observed,1,JSON.stringify(outcome));
  assert.equal(store.loadConversation('conv').turns[0].status,'complete');
  assert.equal(events.length,1);
  assert.equal(events[0].draft.learning.taskCount,2);
  assert.equal(events[0].conversationId,'conv');
  const saved = store.loadConversation('conv');
  saved.skillReviewThroughTurn = 1;
  store.persistConversationRecord(saved);
  const task = { conversationId: 'conv', runId: 'job', turnIndex: 27 };
  const replay = await handlers.get('skills:autoReview')({}, { conversationText: 'late request from an old window', task });
  assert.equal(replay.skipped, 'reviewed');
  const observation = await handlers.get('skills:autoReview')({}, { task });
  assert.equal(observation.ok, true);
  assert.equal(typeof observation.observed, 'number');
});

test('late review admission cannot move a newer accepted cursor backwards', async () => {
  const { harness } = require('./renderer-activity-harness.cjs');
  const h = harness(), firstRequest = Promise.withResolvers(), firstResponse = Promise.withResolvers();
  h.loadFunction('maybeAutoReviewSkills');
  h.context.skillReviewSignalReasons = () => [];
  h.context.compactReviewToolTrace = () => '';
  const writes = [];
  h.context.window.RelayHistoryWrites = { save: async (_conv, delta) => { writes.push(delta); } };
  h.context.window.api.skills = {
    getReviewConfig: async () => ({ ok: true, enabled: true, everyTurns: 1 }),
    autoReview: async (text, _dir, _reason, task) => {
      if (task.runId === 'two') return { ok: true, queued: true };
      firstRequest.resolve();
      return firstResponse.promise;
    },
  };
  const conv = { id: 'chat', turns: [{ runId: 'one', user: '整理周报' }] };
  const pending = h.context.maybeAutoReviewSkills(conv, 'one');
  await firstRequest.promise;
  conv.turns.push({ runId: 'two', user: '整理月报' });
  await h.context.maybeAutoReviewSkills(conv, 'two');
  firstResponse.resolve({ ok: true, started: true });
  await pending;
  assert.equal(conv.skillReviewThroughTurn, 2);
  assert.deepEqual(writes.map(delta => delta.fields.skillReviewThroughTurn), [2]);
});

test('memory-only turns skip direct skill learning and stay out of a later periodic review', async () => {
  const { harness } = require('./renderer-activity-harness.cjs');
  const h = harness();
  h.loadFunction('maybeAutoReviewSkills');
  const reviews = [], remembered = [];
  h.context.skillReviewSignalReasons = () => [];
  h.context.compactReviewToolTrace = () => '';
  h.context.window.api.skills = {
    getReviewConfig: async () => ({ ok: true, enabled: true, everyTurns: 3 }),
    rememberInstruction: async task => { remembered.push(task); return { saved: true }; },
    autoReview: async text => { reviews.push(text); return { ok: true }; },
  };
  const turns = [
    { runId: 'remember', user: '记住：项目客户姓郭', assistant: '已记住郭', memoryInstruction: { owner: 'memory' } },
    { runId: 'clarify', user: '也记住那个地址', assistant: '请明确指定地址', memoryInstruction: { owner: 'clarify' } },
    { runId: 'ordinary', user: '别记住那条地址', memoryInstruction: { owner: 'ordinary' } },
  ];
  for (const turn of turns) await h.context.maybeAutoReviewSkills({ id: 'chat', turns }, turn.runId);
  assert.equal(reviews.length, 0);
  assert.equal(remembered.length, 0);
  turns[2] = { runId: 'work', user: '整理周报', assistant: '已整理周报' };
  await h.context.maybeAutoReviewSkills({ id: 'chat', turns }, 'work');
  assert.deepEqual(reviews, ['我：整理周报\n你：已整理周报']);
  turns.push({ runId: 'skill', user: '把这条写进周报技能', memoryInstruction: { owner: 'skill' } });
  await h.context.maybeAutoReviewSkills({ id: 'chat', turns }, 'skill');
  assert.equal(remembered[0].runId, 'skill');
});
