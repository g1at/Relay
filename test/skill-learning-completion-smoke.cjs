'use strict';

// Production renderer, skills preload, IPC and worker. Only the model stream,
// conversation history, and unrelated desktop integrations are local fixtures.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { SkillDraftClient } = require('../src/main/skills/skill-draft-client');
const { registerSkillDraftIpc } = require('../src/main/skills/skill-draft-ipc');
const { readSkillLearningContext } = require('../src/main/skills/skill-learning-context');
const { reportGeneratedDrafts } = require('../src/main/skills/skill-draft-feedback');

const root = path.resolve(__dirname, '..');
const output = path.join(root, '.codex-tmp', 'skill-learning-simple');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-learning-completion-'));
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', path.join(output, 'completion-profile'));
app.commandLine.appendSwitch('disable-gpu');

const skill = { name: 'weekly-notes', displayName: '周报整理' };
const step = '把未确定日期的行动项单列为「待确认」。';
const original = '---\nname: weekly-notes\ndescription: 汇总一周进展与行动项。\n---\n# 周报整理\n按主题汇总本周进展。\n';
const improved = original + '- ' + step + '\n';
const skillsDir = path.join(temp, 'skills'), stage = path.join(temp, 'proposal'), live = path.join(skillsDir, skill.name);
fs.mkdirSync(live, { recursive: true }); fs.mkdirSync(stage);
fs.writeFileSync(path.join(live, 'SKILL.md'), original);
fs.writeFileSync(path.join(stage, 'SKILL.md'), improved);
const client = new SkillDraftClient({ skillsDir, draftsDir: path.join(temp, 'records') });
const checks = [], events = [];
let win;
function verify(name, value) { assert.ok(value, name); checks.push(name); }
const broadcast = (type, data) => { events.push(type); win.webContents.send('skillDrafts:event', { type, ...data }); };
let usage = {};
registerSkillDraftIpc({
  ipcMain, getSkillDraftService: () => client, broadcastSkillDraftEvent: broadcast,
  readSkillUsage: () => usage, writeSkillUsage: updated => { usage = updated; },
  getSkillMaintenanceHost: () => ({ recordPublished() {}, forget() {} }), recordSkillActivity() {},
  notifySkillUsageUpdated() {}, reloadSkillsInLiveSessions() {}, getExplicitSkillInstruction: () => null,
});
const ev = script => win.webContents.executeJavaScript(script);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(condition) {
  const deadline = Date.now() + 10000;
  do { if (await ev(condition)) return; await wait(45); } while (Date.now() < deadline);
  throw Error('Timed out waiting for ' + condition);
}
const button = key => '#skillUseReminder [data-reminder-action="' + key + '"]';
const click = selector => ev('document.querySelector(' + JSON.stringify(selector) + ').click()');
async function capture(name, element) {
  await ev('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
  const rect = element && await ev('(() => {const box = document.querySelector(' + JSON.stringify(element) + ').getBoundingClientRect(); return {x:Math.max(0,Math.floor(box.left)-12),y:Math.max(0,Math.floor(box.top)-10),width:Math.ceil(box.width)+24,height:Math.ceil(box.height)+20};})()');
  const image = rect ? await win.webContents.capturePage(rect) : await win.webContents.capturePage();
  fs.writeFileSync(path.join(output, name + '.png'), image.toPNG());
}

async function finishWeeklyTask(prompt, answer) {
  await ev('selectComposerSkill(' + JSON.stringify(skill) + '); inputEl.value=' + JSON.stringify(prompt) + '; inputEl.dispatchEvent(new Event("input",{bubbles:true})); $("btnSend").click();');
  await waitFor('isRunning && !!uiFixture.runId && currentConv?.turns?.at(-1)?.runId === uiFixture.runId');
  await ev('uiFixture.emit("onEvent",{jobId:uiFixture.runId,type:"assistant",message:{id:uiFixture.runId+"-final",content:[{type:"text",text:' + JSON.stringify(answer) + '}]}}); uiFixture.emit("onEvent",{jobId:uiFixture.runId,type:"job-done",exitCode:0,finalResult:{type:"result",subtype:"success",result:' + JSON.stringify(answer) + '}});');
  await waitFor('!isRunning && currentConv?.turns?.at(-1)?.status === "complete" && runs.size === 0');
  const conv = await ev('window.api.history.load(currentConv.id)');
  const context = readSkillLearningContext(conv, conv.turns.at(-1).runId, () => [skill]);
  assert.ok(context?.skillNames.includes(skill.name));
  return context;
}

async function run() {
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest((details, done) => done({ cancel: /^https?:/i.test(details.url) }));
  // The isolated page uses the actual preload's skills API under a fixture alias.
  const preload = path.join(temp, 'preload.cjs');
  const originalPreload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
  fs.writeFileSync(preload, originalPreload.replace("exposeInMainWorld('api'", "exposeInMainWorld('productionApi'"));
  const fixture = fs.readFileSync(path.join(__dirname, 'ui-api-fixture.js'), 'utf8') +
    "\nlocalStorage.clear(); window.api=new Proxy(window.api,{get(target,key){return key==='skillDrafts'?window.productionApi.skillDrafts:target[key];}});";
  const html = fs.readFileSync(path.join(root,'renderer','index.html'),'utf8').replace('<head>',
    '<head><base href="' + pathToFileURL(path.join(root, 'renderer') + path.sep).href + '"><script>' + fixture + '</script>');
  const page = path.join(temp, 'fixture.html'); fs.writeFileSync(page, html);
  win = new BrowserWindow({ width: 1180, height: 910, show: false, webPreferences: { preload, sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false } });
  await win.loadFile(page); win.show(); win.focus();
  await waitFor('document.hasFocus() && providerRoutingLoaded && !restoringActiveRuns && !!window.relaySkillUseReminder');

  const first = await finishWeeklyTask('整理上周项目周报。' + step + '\n资料整理已完成；访谈时间尚待确定。', '资料整理已完成。\n\n**待确认**\n\n- 确定访谈日期。');
  const draft = await client.createDraft({ skillName: skill.name, stagingDir: stage, learningContext: first });
  verify('一次任务只留下记录', draft.learning?.taskCount === 1 && !draft.learning.eligible);
  reportGeneratedDrafts([draft], broadcast, first);
  verify('第一轮没有出现建议', await ev('$("skillUseReminder").hidden'));
  await ev('startNewConv("plain")');
  const second = await finishWeeklyTask('整理本周项目周报。' + step + '\n本周已完成访谈，周五交付调研摘要，复盘日期还没定。', '**本周进展**\n\n已完成访谈。\n\n**行动项**\n\n- 周五交付调研摘要。\n\n**待确认**\n\n- 确定项目复盘日期。');
  verify('两轮来自独立的实际对话及任务', first.conversationId !== second.conversationId && first.runId !== second.runId);
  const promoted = await client.observeTaskCompletion(second);
  verify('草稿服务核验同一条做法与两项证据', promoted.length === 1 && promoted[0].learning?.eligible && promoted[0].learning?.taskCount === 2 && promoted[0].learning.rule === step);
  reportGeneratedDrafts(promoted, broadcast, second);
  await waitFor('!$("skillUseReminder").hidden && $("skillUseReminder").parentElement === $("messages")');
  verify('建议出现在已完成周报之后', await ev('!isRunning && $("messages").lastElementChild.id === "skillUseReminder" && $("messages").innerText.includes("周五交付调研摘要")'));
  verify('卡片显示技能与实际新增规则', await ev('$("skillUseReminder").innerText.includes("周报整理") && document.querySelector("[data-reminder-text]").textContent===' + JSON.stringify(step)));
  await capture('conversation-suggestion');
  await click(button('evidence'));
  verify('依据链接到本次与上次独立任务', await ev('$("skillReminderEvidence").innerText.includes("2 个独立任务") && [...document.querySelectorAll("[data-reminder-sources] button")].map(b=>b.textContent).join(",") === "本次任务,上次任务"'));
  await capture('conversation-evidence');
  await capture('suggestion-evidence-detail', '#skillUseReminder');
  await click(button('adopt'));
  await waitFor('!document.querySelector("[data-reminder-action=undo]").hidden');
  const history = await client.listHistory(skill.name);
  verify('采用一次安装预期文件并留下一个可撤销版本', fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8') === improved && history.length === 1 && events.filter(type => type === 'skillDraft.published').length === 1);
  await capture('adopted-undo', '#skillUseReminder');
  await click(button('undo'));
  await waitFor('$("skillUseReminder").hidden');
  verify('点击撤销逐字节还原之前的正式技能', fs.readFileSync(path.join(live, 'SKILL.md'), 'utf8') === original && events.filter(type => type === 'skillDraft.rolledBack').length === 1);
  reportGeneratedDrafts(promoted, broadcast, second);
  await wait(250);
  verify('同一条建议不再弹出', await ev('$("skillUseReminder").hidden'));
  verify('没有渲染异常', await ev('uiFixture.errors.length === 0'));
}
const watchdog = setTimeout(() => { console.error('Overall timeout'); app.exit(1); }, 90000);
run().then(() => finish(0), async error => {
  console.error(error.stack || error);
  if (win && !win.isDestroyed()) {
    console.error(await ev('JSON.stringify({errors:uiFixture.errors,focus:document.hasFocus(),running:isRunning,turn:currentConv?.turns?.at(-1)?.status,card:$("skillUseReminder").innerText,toast:document.querySelector(".toast")?.innerText})').catch(() => ''));
    await capture('failure').catch(() => {});
  }
  return finish(1,error);
});
async function finish(code,error) {
  clearTimeout(watchdog);
  fs.writeFileSync(path.join(output,'completion-result.json'),JSON.stringify({ checks, events, error: error?.message || null },null,2));
  console.log(checks);
  await client.close(); if (win && !win.isDestroyed()) win.destroy();
  fs.rmSync(temp,{recursive:true,force:true});
  app.exit(code);
}
