'use strict';
// Real renderer + real draft service; only synthetic packages in a private temp directory.
const { app, BrowserWindow, session, ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { SkillDraftService } = require('../src/main/skills/skill-draft-service');
const { SkillDraftClient } = require('../src/main/skills/skill-draft-client');
const root = path.resolve(__dirname, '..'), output = path.join(root, '.codex-tmp/skill-draft-ui-smoke');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', path.join(output, 'profile')); app.commandLine.appendSwitch('disable-gpu');
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-draft-ui-'));
const service = new SkillDraftService({ skillsDir: path.join(fixtureRoot, 'skills'), draftsDir: path.join(fixtureRoot, 'records') });
const client = new SkillDraftClient({ skillsDir: service.skillsDir, draftsDir: service.draftsDir });
const checks = {}, failures = [], calls = [], ids = {};
let win, step = 'starting';
let holdMutation = null, releaseMutation = null;
let holdList = false, releaseList = null, releaseCheck = null;
let initialBatches = 2, failPublishOnce, onlySkill;
const save = () => fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify({ checks, failures, step, calls }, null, 2));
const deadline = setTimeout(() => { failures.push(`Timeout: ${step}`); save(); app.exit(1); }, 180000);
const content = (name, text) => `---\nname: ${name}\ndescription: Synthetic local UI fixture.\n---\n${text}\n`;
const liveDir = name => path.join(service.skillsDir, name);
function writePackage(directory, name, text, files = {}) {
  fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(path.join(directory, 'SKILL.md'), content(name, text));
  for (const [file, value] of Object.entries(files)) { const dest = path.join(directory, file); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, value); }
  return directory;
}
function candidate(name, text, files = {}, source = {}) {
  const staging = path.join(fixtureRoot, `staging-${name}-${Object.keys(ids).length}-${Date.now()}`);
  writePackage(staging, name, text, files);
  return service.createDraft({ skillName: name, stagingDir: staging, sourceRef: { type: 'manual', ...source } });
}
function prepare() {
  writePackage(liveDir('grouped-skill'), 'grouped-skill', '# Original');
  const first = candidate('grouped-skill', '# Candidate A'); ids.grouped = first.id;
  service.createDraft({ skillName: 'grouped-skill', stagingDir: path.join(service.draftRecordsDir, first.id, 'proposed'), sourceRef: { type: 'conversation-review', triggerReason: 'Synthetic correction' } });
  ids.alternative = candidate('grouped-skill', '# Candidate B').id;
  // A persisted legacy duplicate predates service-level candidate deduplication.
  const duplicate = 'draft-legacy-copy'; fs.cpSync(path.join(service.draftRecordsDir, first.id), path.join(service.draftRecordsDir, duplicate), { recursive: true });
  const recordFile = path.join(service.draftRecordsDir, duplicate, 'record.json');
  const record = JSON.parse(fs.readFileSync(recordFile, 'utf8')); record.id = duplicate; record.createdAt = record.updatedAt = '2026-01-01T00:00:00Z'; record.sourceCount = 2;
  fs.writeFileSync(recordFile, JSON.stringify(record)); ids.duplicate = duplicate;
  writePackage(liveDir('clean-skill'), 'clean-skill', '# Original', { 'references/note.md': 'original note' });
  ids.clean = candidate('clean-skill', '# New instructions', { 'references/note.md': 'original note' }).id;
  fs.writeFileSync(path.join(liveDir('clean-skill'), 'references/note.md'), 'new independent note');
  const originals = { 'references/keep.md': 'base keep', 'references/take.md': 'base take', 'references/switch': 'base file', 'references/removed.md': 'base removed', 'assets/icon.bin': Buffer.from([0, 1, 2]) };
  writePackage(liveDir('conflict-skill'), 'conflict-skill', '# Base', originals);
  ids.conflict = candidate('conflict-skill', '# Proposed\n<script>window.__draftUiXss=1</script>', { 'references/keep.md': 'proposed keep', 'references/take.md': 'proposed take', 'references/switch/note.md': 'proposed directory', 'assets/icon.bin': Buffer.from([0, 3, 4]) }).id;
  writePackage(liveDir('conflict-skill'), 'conflict-skill', '# Current', { 'references/keep.md': 'current keep', 'references/take.md': 'current take', 'references/switch': 'current file', 'references/removed.md': 'current removed', 'assets/icon.bin': Buffer.from([0, 5, 6]) });
  writePackage(liveDir('invalid-skill'), 'invalid-skill', '# Valid');
  const invalid = path.join(fixtureRoot, 'invalid'); fs.mkdirSync(invalid); fs.writeFileSync(path.join(invalid, 'SKILL.md'), '# Missing frontmatter');
  ids.invalid = service.createDraft({ skillName: 'invalid-skill', stagingDir: invalid }).id;
  writePackage(liveDir('published-skill'), 'published-skill', '# Original');
  ids.published = candidate('published-skill', '# Published').id;
  service.createDraft({ skillName: 'published-skill', stagingDir: path.join(service.draftRecordsDir, ids.published, 'proposed'), sourceRef: { type: 'conversation-review', triggerReason: 'Synthetic archive source' } });
  service.publish(ids.published);
  writePackage(liveDir('applied-skill'), 'applied-skill', '# Original');
  ids.applied = candidate('applied-skill', '# Already included').id;
  writePackage(liveDir('applied-skill'), 'applied-skill', '# Already included');
  // Give the visibly stale candidate a deterministic first position for the
  // staged-reader checks, independent of the Windows filesystem clock.
  const cleanRecordPath = path.join(service.draftRecordsDir, ids.clean, 'record.json');
  const cleanRecord = JSON.parse(fs.readFileSync(cleanRecordPath));
  fs.writeFileSync(cleanRecordPath, JSON.stringify({ ...cleanRecord, createdAt: '2099-01-01T00:00:00Z' }));
}
prepare();
const emitDraft = (type, fields = {}) => win.webContents.send('skill-draft-ui-event', { channel: 'draft', event: { type, ...fields } });
const emitUsage = () => win.webContents.send('skill-draft-ui-event', { channel: 'usage', event: { reason: 'draft-published' } });
ipcMain.handle('skill-draft-ui-fixture', async (_event, method, args) => {
  calls.push({ method, args });
  try {
    if (method === 'listSummaries') {
      const records = await client.listSummaries();
      const items = onlySkill ? records.filter(item => item.skillName === onlySkill) : records;
      if (holdList) await new Promise(resolve => { releaseList = () => { releaseList = null; holdList = false; resolve(); }; });
      return { ok: true, items };
    }
    if (method === 'reconcileCandidates') return { ok: true, items: await client.reconcileCandidates(args[0]) };
    if (method === 'reviewCandidates') {
      const items = await client.reviewCandidates(args[0]);
      if (initialBatches > 0) {
        initialBatches--;
        await new Promise(resolve => { releaseCheck = () => { releaseCheck = null; resolve(); }; });
      }
      return { ok: true, items };
    }
    if (method === 'diff') return { ok: true, diff: await client.diff(args[0]) };
    if (method === 'validate') return { ok: true, validation: await client.validate(args[0]) };
    if (method === 'restore') {
      const draft = await client.restore(args[0]); emitDraft('skillDraft.restored'); return { ok: true, draft };
    }
    if (method === 'publish' && failPublishOnce === args[0]) {
      failPublishOnce = null; return { ok: false, error: '模拟文件暂时占用' };
    }
    if (method === 'publish' || method === 'reject') {
      const value = method === 'publish' ? await client.publish(args[0]) : await client.reject(...args);
      // Match main: usage and draft events precede the mutation IPC response.
      if (method === 'publish') emitUsage();
      emitDraft(method === 'publish' ? 'skillDraft.published' : 'skillDraft.rejected', { draftId: args[0] });
      if (holdMutation === method) await new Promise(resolve => { releaseMutation = () => { releaseMutation = null; holdMutation = null; resolve(); }; });
      return { ok: true, [method === 'publish' ? 'result' : 'draft']: value };
    }
    if (method === 'resolveAndPublish') {
      const result = await client.resolveAndPublish(...args);
      emitUsage(); emitDraft('skillDraft.published', { draftId: args[0], result });
      return { ok: true, result };
    }
    if (method === 'history') return { ok: true, items: await client.listHistory(args[0]) };
    if (method === 'rollback' || method === 'rebase') {
      const result = await client[method === 'rebase' ? 'rebaseDraft' : method](...args);
      if (method === 'rollback') emitUsage();
      emitDraft(method === 'rollback' ? 'skillDraft.rolledBack' : 'skillDraft.rebased');
      return { ok: true, result };
    }
    throw Error('Unexpected fixture operation');
  } catch (error) { return { ok: false, code: error.code, error: error.message, details: error.details }; }
});
const evaluate = code => win.webContents.executeJavaScript(code);
const act = code => evaluate(`(()=>{${code}\n})()`);
async function waitFor(code) { await evaluate(`new Promise((resolve,reject)=>{const end=Date.now()+7000;function next(){if(${code})return resolve();if(Date.now()>end)return reject(Error(${JSON.stringify('Timeout: ' + code)}));setTimeout(next,25);}next();})`); }
async function settle() { await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))'); }
async function waitForMutation(isReady = () => !!releaseMutation) {
  const deadline = Date.now() + 7000;
  while (!isReady()) { if (Date.now() > deadline) throw Error('Fixture response was not held'); await new Promise(resolve => setTimeout(resolve, 20)); }
}
async function eventTurn() { await evaluate('new Promise(resolve=>setTimeout(resolve,120))'); await settle(); }
async function check(name, code) { step = name; checks[name] = !!await evaluate(code); save(); if (!checks[name]) throw Error(name); }
function localCheck(name, value) { step = name; checks[name] = !!value; save(); if (!value) throw Error(name); }
async function click(selector) {
  await evaluate(`new Promise((resolve,reject)=>{const end=Date.now()+7000;function next(){
    const e=document.querySelector(${JSON.stringify(selector)});
    if(e&&!e.disabled&&!e.closest('[inert]')&&e.getClientRects().length){
      e.scrollIntoView({block:'nearest'});
      requestAnimationFrame(()=>requestAnimationFrame(()=>{
        if(e.isConnected&&!e.disabled&&!e.closest('[inert]')&&e.getClientRects().length){e.click();resolve();}else next();
      })); return;
    }
    if(Date.now()>end)reject(Error('Control not available '+${JSON.stringify(selector)}));
    else setTimeout(next,20);
  }next();})`);
  await settle();
}
async function screenshot(name) { await settle(); fs.writeFileSync(path.join(output, `${name}.png`), (await win.webContents.capturePage()).toPNG()); }
const row = id => `[data-draft-id="${id}"]`;
const conflict = (file, choice) => `[data-conflict-path="${file}"] [data-resolution="${choice}"]`;
const mergedText = content('conflict-skill', '# Manually combined instructions');
async function chooseConflicts() {
  await click(conflict('SKILL.md', 'edit'));
  await act(`const e=document.querySelector('[data-conflict-path="SKILL.md"] textarea');e.value=${JSON.stringify(mergedText)};e.dispatchEvent(new Event('input',{bubbles:true}));`);
  await click(conflict('references/keep.md', 'current'));
  await click(conflict('references/take.md', 'proposed'));
  await click(conflict('assets/icon.bin', 'current'));
  await click(conflict('references/switch', 'current'));
  await click(conflict('references/removed.md', 'current'));
}
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest((details, done) => done({ cancel: /^https?:/i.test(details.url) }));
  const preload = path.join(output, 'fixture-preload.cjs');
  fs.writeFileSync(preload, "const{contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('draftFixtureBridge',{call:(method,args)=>ipcRenderer.invoke('skill-draft-ui-fixture',method,args),onEvent:(channel,callback)=>{const handler=(_event,payload)=>{if(payload.channel===channel)callback(payload.event);};ipcRenderer.on('skill-draft-ui-event',handler);return()=>ipcRenderer.removeListener('skill-draft-ui-event',handler);}});");
  const bridgeFixture = `(()=>{const base=window.api;window.draftUiFixture={ids:${JSON.stringify(ids)},heartbeats:0};setInterval(()=>draftUiFixture.heartbeats++,16);const drafts={onEvent:callback=>draftFixtureBridge.onEvent('draft',callback)};for(const method of ['listSummaries','reviewCandidates','diff','validate','publish','rebase','resolveAndPublish','reject','history','rollback','restore'])drafts[method]=(...args)=>draftFixtureBridge.call(method,args);draftUiFixture.useCurrentApi=()=>{drafts.reconcileCandidates=(ids)=>draftFixtureBridge.call('reconcileCandidates',[ids]);};const skills=new Proxy(base.skills,{get(target,key){return key==='onUsageUpdated'?callback=>draftFixtureBridge.onEvent('usage',callback):target[key];}});window.api=new Proxy(base,{get(target,key){return key==='skillDrafts'?drafts:key==='skills'?skills:target[key];}});})();`;
  const fixture = ['ui-api-fixture.js', 'workspace-api-fixture.js', 'plugins-api-fixture.js'].map(name => fs.readFileSync(path.join(__dirname, name), 'utf8')).join('\n') + bridgeFixture;
  const html = fs.readFileSync(path.join(root, 'renderer/index.html'), 'utf8').replace('<head>', `<head><base href="${pathToFileURL(path.join(root, 'renderer') + path.sep).href}"><script>${fixture}\nlocalStorage.clear();</script>`);
  const page = path.join(output, 'fixture.html'); fs.writeFileSync(page, html);
  win = new BrowserWindow({ width: 1320, height: 920, show: false, webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
  await win.loadFile(page); win.showInactive();
  await waitFor('!!window.relayPluginsPage&&providerRoutingLoaded&&!restoringActiveRuns');
  await act("inputEl.value='技能更新期间保留的对话草稿';relayPluginsPage.open('skill');");
  await waitFor('!!document.querySelector("[data-skill-view=maintenance]")');
  await click('[data-skill-view=maintenance]');
  localCheck('libraryAndMaintenanceDoNotHashOrReadCandidateFiles', !calls.some(call => ['listSummaries', 'reviewCandidates'].includes(call.method)));
  await click('[data-open-skill-records]');
  await waitForMutation(() => !!releaseCheck);
  await check('summariesPaintBeforeValidationAndCannotPublish', "document.querySelector('[data-draft-list]').dataset.reviewState==='checking'&&document.querySelectorAll('[data-skill-group]').length>0&&[...document.querySelectorAll('[data-draft-list] [data-action=publish]')].every(button=>button.disabled)");
  const filterUpdates = value => act(`const field=document.querySelector('[data-plugin-search=skill]');field.value=${JSON.stringify(value)};field.dispatchEvent(new Event('input',{bubbles:true}));`);
  await filterUpdates('invalid-skill'); await settle();
  releaseCheck();
  await waitForMutation(() => !!releaseCheck);
  const visibleBatch = calls.filter(call => call.method === 'reviewCandidates')[1].args[0];
  localCheck('filteredVisibleGroupIsVerifiedBeforeOffscreenGroups', visibleBatch.length === 1 && visibleBatch[0] === ids.invalid);
  await filterUpdates(''); await settle();
  await click('[data-inbox-category=conflict] > summary');
  await act(`draftUiFixture.firstVerifiedRow=document.querySelector(${JSON.stringify(row(ids.clean))});`);
  await check('verifiedGroupBecomesActionableWhileOtherGroupsWait', "draftUiFixture.firstVerifiedRow.dataset.readiness==='stale'&&!draftUiFixture.firstVerifiedRow.querySelector('[data-action=diff]').disabled&&!!document.querySelector('[data-readiness=checking] [data-action=publish]:disabled')");
  await click(row(ids.clean) + ' [data-action=diff]');
  await waitFor('!!document.querySelector(`[aria-label="Skill 草稿差异"]`)');
  await click('.preview-overlay .preview-close');
  releaseCheck();
  await waitFor("document.querySelector('[data-draft-list]').dataset.reviewState==='complete'&&!pluginsRefresh.disabled");
  localCheck('viewingOneDiffKeepsTheCurrentGroupVerificationPass', calls.filter(call => call.method === 'listSummaries').length === 1);
  await check('laterVerificationDoesNotReplaceEarlierGroups', 'draftUiFixture.firstVerifiedRow.isConnected');
  await check('foldedSourcesAlternativesAndHistoryHaveNoMountedRows', "!document.querySelector('.skill-update-sources [data-draft-id],.skill-update-alternatives [data-draft-id],[data-draft-processed-list] [data-draft-id]')");
  await check('recordsAccessibleWithoutADailyBadge', "document.querySelector('[data-draft-list]').dataset.actionableCount==='1'&&!document.querySelector('[data-skill-update-badge]')&&!document.querySelector('[data-skill-group=applied-skill]')&&!document.querySelector('[data-draft-processed]').open");
  await check('repairLaneOnlyMountsWhenOpened', "!document.querySelector('[data-inbox-category=repair]').open&&!document.querySelector('[data-skill-group=invalid-skill]')");
  await click('[data-inbox-category=repair] > summary');
  await act("document.querySelector('[data-skill-group="+'"grouped-skill"'+"] .skill-update-alternatives').open=true;");
  await waitFor(`!!document.querySelector(${JSON.stringify(row(ids.grouped))})`);
  await check('readyStaleAndInvalidCandidatesHaveDistinctStates', `document.querySelector(${JSON.stringify(row(ids.clean))}).dataset.readiness==='stale'&&document.querySelector(${JSON.stringify(row(ids.invalid))}).dataset.readiness==='invalid'&&document.querySelector(${JSON.stringify(row(ids.grouped))}).dataset.readiness==='ready'`);
  await check('staleAndInvalidCannotPublishAndStaleOffersRebase', `document.querySelector(${JSON.stringify(row(ids.clean) + ' [data-action=publish]')}).disabled&&document.querySelector(${JSON.stringify(row(ids.invalid) + ' [data-action=publish]')}).disabled&&!document.querySelector(${JSON.stringify(row(ids.clean) + ' [data-action=rebase]')}).hidden`);
  await click(row(ids.grouped) + ' .skill-update-sources > summary');
  await check('duplicateContentsKeepOriginalRecordsAndMultipleSourcesAccessible', `document.querySelector('[data-skill-group="grouped-skill"]').querySelector('.skill-update-group-head > span').textContent==='2 个方案 · 选一份'&&!!document.querySelector(${JSON.stringify(row(ids.duplicate))})?.getClientRects().length&&document.querySelector(${JSON.stringify(row(ids.grouped) + ' .skill-update-sources')}).textContent.includes('Synthetic correction')`);
  await click(row(ids.duplicate) + ' .skill-update-sources > summary');
  await check('legacyDuplicateRetainsItsOwnExpandableSources', `document.querySelector(${JSON.stringify(row(ids.duplicate) + ' .skill-update-sources')}).open&&document.querySelector(${JSON.stringify(row(ids.duplicate) + ' .skill-update-sources')}).textContent.includes('Synthetic correction')`);
  await check('staleActionsStayCompactWithFullRebaseDescription', `(()=>{const row=document.querySelector(${JSON.stringify(row(ids.clean))}),actions=row.querySelector('.dp-item-actions'),button=row.querySelector('[data-action=rebase]');return button.textContent==='重新整理'&&button.title==='基于当前版本重新整理'&&actions.getBoundingClientRect().height<=66&&button.getBoundingClientRect().width<110;})()`);
  await check('noCandidateHasImplicitConsent', "document.querySelector('[data-batch-adopt]').disabled&&!document.querySelector('[data-draft-select]:checked')");
  await click(`[data-draft-select="${ids.grouped}"]`);
  await click(`[data-draft-select="${ids.alternative}"]`);
  await check('onlyOneExplicitAlternativePerSkill', `document.querySelectorAll('[data-draft-select]:checked').length===1&&document.querySelector('[data-draft-select="${ids.alternative}"]').checked`);
  await click(`[data-draft-select="${ids.alternative}"]`);
  await screenshot('updates-grouped-light');
  await click(row(ids.clean) + ' [data-action=rebase]');
  await waitFor(`!document.querySelector('[data-inbox-category=conflict] ${row(ids.clean)}')`);
  const cleanNext = service.list({ skillName: 'clean-skill', status: 'draft' })[0];
  localCheck('cleanRebaseCreatesReviewableCandidateWithoutPublishing', cleanNext?.readiness === 'ready' && service.get(ids.clean).status === 'superseded' && fs.readFileSync(path.join(liveDir('clean-skill'), 'SKILL.md'), 'utf8').includes('# Original') && !calls.some(call => call.method === 'publish'));
  await click(row(ids.conflict) + ' [data-action=rebase]');
  await waitFor("!!document.querySelector('[data-rebase-technical]')");
  await check('complexConflictKeepsCurrentVersionWithTechnicalComparisonCollapsed', "!document.querySelector('[data-rebase-technical]').open&&document.querySelector('[data-business-options]').hidden&&!document.querySelector('[data-conflict-path]')&&document.querySelector('[data-rebase-cancel]').textContent.includes('当前版本')");
  await click('[data-rebase-technical] > summary');
  await waitFor("document.querySelectorAll('[data-conflict-path]').length===6");
  await check('conflictDialogShowsThreeVersionsAsTextAndRequiresChoices', "document.querySelectorAll('.skill-rebase-versions').length===6&&document.querySelector('[data-rebase-save]').disabled&&!document.querySelector('.skill-rebase-body script')&&window.__draftUiXss===undefined&&document.querySelector('.skill-rebase-body').textContent.includes('<script>window.__draftUiXss=1</script>')");
  await check('binaryConflictsOnlyOfferSideChoices', "!document.querySelector('[data-conflict-path="+'"assets/icon.bin"'+"] [data-resolution=edit]')&&document.querySelectorAll('[data-conflict-path="+'"assets/icon.bin"'+"] [data-resolution]').length===2");
  await check('binaryDirectoryMissingAndTextVersionsHaveDistinctPreviews', `(()=>{const preview=(file,version)=>document.querySelector('[data-conflict-path="'+file+'"] [data-version="'+version+'"]').textContent;return ['base','current','proposed'].every(version=>preview('assets/icon.bin',version).includes('二进制文件')&&!preview('assets/icon.bin',version).includes('不存在'))&&preview('references/switch','proposed').includes('文件夹')&&preview('references/switch','current')==='current file'&&preview('references/removed.md','proposed')==='此版本中不存在'&&preview('references/removed.md','current')==='current removed';})()`);
  await check('shortVersionPreviewsFitTheirContentsAtEqualHeight', `(()=>{const heights=[...document.querySelectorAll('[data-conflict-path="references/keep.md"] pre')].map(node=>node.getBoundingClientRect().height);return heights.length===3&&Math.max(...heights)<=80&&Math.max(...heights)-Math.min(...heights)<1;})()`);
  await act(`const preview=document.querySelector('[data-conflict-path="references/keep.md"] [data-version="proposed"]');window.draftUiFixture.originalPreview=preview.textContent;preview.textContent=Array.from({length:40},(_,i)=>'Preview line '+i).join('\\n');`);
  await settle();
  await check('longVersionPreviewScrollsWithinAnEqualHeightComparison', `(()=>{const nodes=[...document.querySelectorAll('[data-conflict-path="references/keep.md"] pre')],heights=nodes.map(node=>node.getBoundingClientRect().height),long=nodes[2];return Math.max(...heights)<=240&&Math.max(...heights)-Math.min(...heights)<1&&long.scrollHeight>long.clientHeight;})()`);
  await act(`document.querySelector('[data-conflict-path="references/keep.md"] [data-version="proposed"]').textContent=window.draftUiFixture.originalPreview;`);
  await chooseConflicts();
  await check('allConflictChoicesEnableOneExplicitCandidateSubmission', "!document.querySelector('[data-rebase-save]').disabled&&document.querySelectorAll('[data-resolution][aria-pressed=true]').length===6");
  fs.appendFileSync(path.join(liveDir('conflict-skill'), 'SKILL.md'), '\nLater concurrent edit\n');
  await click('[data-rebase-save]'); await waitFor("!document.querySelector('[data-rebase-reload]').hidden&&document.querySelector('[data-rebase-save]').disabled");
  await check('concurrentEditBlocksStaleResolutionsAndPreservesManualText', `!!document.querySelector('.skill-rebase-overlay')&&document.querySelector('[data-conflict-path="SKILL.md"] textarea').value===${JSON.stringify(mergedText)}&&document.querySelector('[data-rebase-status]').textContent.includes('当前技能又有变化')`);
  const oldHash = calls.filter(call => call.method === 'resolveAndPublish' && call.args[1]?.resolutions).at(-1).args[1].expectedCurrentTreeHash;
  await click('[data-rebase-reload]'); await waitFor("document.querySelectorAll('[data-resolution][aria-pressed=true]').length===0&&!document.querySelector('.skill-rebase-overlay[aria-busy=true]')");
  await check('freshComparisonRequiresReconfirmationAndRetainsEditedText', `document.querySelector('[data-rebase-save]').disabled&&document.querySelector('[data-conflict-path="SKILL.md"] textarea').value===${JSON.stringify(mergedText)}&&document.querySelector('.skill-rebase-body').textContent.includes('Later concurrent edit')`);
  await chooseConflicts(); await screenshot('updates-conflict-comparison'); await click('[data-rebase-save]');
  await waitFor("!document.querySelector('.skill-rebase-overlay')");
  const adopted = service.list({ skillName: 'conflict-skill', status: 'published' })[0];
  const applied = liveDir('conflict-skill');
  localCheck('oneDecisionPublishesResolvedChoicesWithoutAnotherPendingDraft', !!adopted && !service.list({skillName:'conflict-skill',status:'draft'}).length && fs.readFileSync(path.join(applied, 'SKILL.md'), 'utf8') === mergedText && fs.readFileSync(path.join(applied, 'references/keep.md'), 'utf8') === 'current keep' && fs.readFileSync(path.join(applied, 'references/take.md'), 'utf8') === 'proposed take');
  const next = cleanNext;
  localCheck('resolutionSubmissionUsesTheLatestReviewedTreeHash', calls.filter(call => call.method === 'resolveAndPublish' && call.args[1]?.resolutions).at(-1).args[1].expectedCurrentTreeHash !== oldHash);
  await waitFor(`document.querySelector('[data-draft-list] ${row(next.id)}')?.dataset.readiness==='ready'`);
  await click(row(next.id) + ' [data-action=publish]'); await waitFor("!!document.querySelector('.confirm-overlay')");
  localCheck('ordinaryUnresolvedSuggestionWaitsForExplicitPublication', !calls.some(call => call.method === 'publish'));
  await act(`draftUiFixture.busyRow=document.querySelector(${JSON.stringify(row(next.id))});draftUiFixture.heartbeatBefore=draftUiFixture.heartbeats;`);
  const publishLists = calls.filter(call => call.method === 'listSummaries').length;
  const publishOverviews = await evaluate('pluginsFixture.overviewCount');
  holdMutation = 'publish';
  await click('.confirm-btn.primary'); await waitForMutation(); await eventTurn();
  await check('publishEventsKeepTheOriginalBusyRowWhileItsResponseIsPending', `draftUiFixture.busyRow===document.querySelector(${JSON.stringify(row(next.id))})&&draftUiFixture.busyRow.dataset.busy==='1'&&draftUiFixture.busyRow.querySelector('[data-action=publish]').disabled`);
  localCheck('publishEventsDoNotStartRedundantDraftReadsMidOperation', calls.filter(call => call.method === 'listSummaries').length === publishLists);
  await click('[data-skill-view=library]'); await click('[data-skill-view=maintenance]'); await click('[data-open-skill-records]');
  await check('pendingPublishKeepsPluginNavigationAndRendererTimersResponsive', "document.querySelector('[data-skill-view=maintenance]').getAttribute('aria-selected')==='true'&&draftUiFixture.heartbeats>draftUiFixture.heartbeatBefore+2");
  holdList = true; releaseMutation(); await waitForMutation(() => !!releaseList); await eventTurn();
  await check('completedPublishRemainsDisabledUntilItsReplacementListArrives', `draftUiFixture.busyRow===document.querySelector(${JSON.stringify(row(next.id))})&&draftUiFixture.busyRow.dataset.busy==='1'&&draftUiFixture.busyRow.querySelector('[data-action=publish]').disabled`);
  releaseList(); await waitFor(`!document.querySelector('[data-draft-list] ${row(next.id)}')`); await eventTurn();
  localCheck('publishEventAndActionPerformExactlyOneDraftReload', calls.filter(call => call.method === 'listSummaries').length - publishLists === 1);
  localCheck('publishUsageEventDraftEventAndActionPerformExactlyOneOverviewReload', await evaluate('pluginsFixture.overviewCount') - publishOverviews === 1);
  localCheck('confirmedPublishWritesMergedContentAndKeepsRollbackVersion', fs.readFileSync(path.join(liveDir('conflict-skill'), 'SKILL.md'), 'utf8') === mergedText && service.listHistory('conflict-skill').length === 1);
  await click('[data-draft-processed] > summary');
  await click(row(ids.published) + ' .skill-update-sources > summary');
  await check('processedRecordsRetainExpandableSourceHistory', `document.querySelector(${JSON.stringify(row(ids.published) + ' .skill-update-sources')}).open&&document.querySelector(${JSON.stringify(row(ids.published) + ' .skill-update-sources')}).textContent.includes('Synthetic archive source')`);
  await click(row(adopted.id) + ' [data-action=history]');
  await waitFor("!!document.querySelector('[data-rollback]')"); await click('[data-rollback]'); await waitFor("!!document.querySelector('.confirm-overlay')"); await click('.confirm-btn.primary'); await waitFor("!document.querySelector('.preview-overlay')");
  localCheck('archivedCandidateStillProvidesWorkingRollback', fs.readFileSync(path.join(liveDir('conflict-skill'), 'SKILL.md'), 'utf8').includes('Later concurrent edit'));
  await click(row(ids.invalid) + ' .dp-more'); await click(row(ids.invalid) + ' [data-action=reject]'); await waitFor("!!document.querySelector('.confirm-overlay')");
  const rejectsBeforeCancel = calls.filter(call => call.method === 'reject').length;
  emitDraft('skillDraft.updated'); await eventTurn();
  await click('.confirm-btn.cancel'); await waitFor(`!document.querySelector('.confirm-overlay')&&document.querySelector(${JSON.stringify(row(ids.invalid))}).dataset.busy!=='1'`); await eventTurn();
  localCheck('cancelRejectMakesNoMutationAndReleasesDeferredRefresh', calls.filter(call => call.method === 'reject').length === rejectsBeforeCancel && service.get(ids.invalid).status === 'draft');
  await check('canceledRejectLeavesTheCandidateActionsUsable', `!document.querySelector(${JSON.stringify(row(ids.invalid) + ' [data-action=reject]')}).disabled`);
  await click(row(ids.invalid) + ' .dp-more'); await click(row(ids.invalid) + ' [data-action=reject]'); await waitFor("!!document.querySelector('.confirm-overlay')");
  await act(`draftUiFixture.busyRow=document.querySelector(${JSON.stringify(row(ids.invalid))});`);
  const rejectLists = calls.filter(call => call.method === 'listSummaries').length;
  emitDraft('skillDraft.updated'); await eventTurn();
  await check('rejectLocksTheRowBeforeConfirmationAndIgnoresRefreshUntilTheDecision', `draftUiFixture.busyRow===document.querySelector(${JSON.stringify(row(ids.invalid))})&&draftUiFixture.busyRow.dataset.busy==='1'&&draftUiFixture.busyRow.querySelector('[data-action=reject]').disabled&&document.querySelectorAll('.confirm-overlay').length===1`);
  localCheck('notificationDuringRejectConfirmationDoesNotReadDrafts', calls.filter(call => call.method === 'listSummaries').length === rejectLists);
  holdMutation = 'reject'; await click('.confirm-btn.danger'); await waitForMutation(); await eventTurn();
  localCheck('rejectEventDoesNotReadDraftsBeforeTheMutationResponse', calls.filter(call => call.method === 'listSummaries').length === rejectLists);
  releaseMutation(); await waitFor(`!document.querySelector('[data-inbox-category=repair] ${row(ids.invalid)}')`); await eventTurn();
  localCheck('rejectEventAndActionPerformExactlyOneDraftReload', calls.filter(call => call.method === 'listSummaries').length - rejectLists === 1);
  localCheck('ignoreArchivesRecordWithoutDeletingItsPackage', service.get(ids.invalid).status === 'rejected' && fs.existsSync(path.join(service.draftRecordsDir, ids.invalid, 'proposed/SKILL.md')));
  fs.appendFileSync(path.join(liveDir('grouped-skill'), 'SKILL.md'), '\nConcurrent change before publish\n');
  const beforePublish = calls.filter(call => call.method === 'publish').length;
  await click(row(ids.grouped) + ' [data-action=publish]');
  await waitFor(`document.querySelector('[data-inbox-category=conflict] ${row(ids.grouped)}')?.dataset.readiness==='stale'||document.querySelector('[data-inbox-category=conflict] [data-skill-group=grouped-skill] .skill-update-alternatives')`);
  await act(`const details=document.querySelector('[data-inbox-category=conflict] [data-skill-group=grouped-skill] .skill-update-alternatives');if(details)details.open=true;`);
  await waitFor(`document.querySelector('[data-inbox-category=conflict] ${row(ids.grouped)}')?.dataset.readiness==='stale'`);
  await check('prePublishValidationRefreshesStaleStateWithoutMisleadingConfirmation', `document.querySelector(${JSON.stringify(row(ids.grouped) + ' [data-action=publish]')}).disabled&&!document.querySelector('.confirm-overlay')`);
  localCheck('stalePreflightNeverCallsPublish', calls.filter(call => call.method === 'publish').length === beforePublish);
  await click(row(ids.grouped) + ' [data-action=rebase]'); await waitFor("!!document.querySelector('.skill-rebase-overlay')");
  await click('[data-rebase-technical] > summary');
  await act("document.documentElement.dataset.theme='dark';"); win.setSize(680, 660); await waitFor('innerWidth<=680'); await settle();
  await check('narrowDarkComparisonAndActionsFitWithoutPageOverflow', "(()=>{const d=document.querySelector('.skill-rebase-box').getBoundingClientRect(),s=document.querySelector('[data-rebase-save]').getBoundingClientRect();return d.top>=36&&d.left>=0&&d.right<=innerWidth&&d.bottom<=innerHeight&&s.bottom<=d.bottom&&document.documentElement.scrollWidth<=innerWidth&&getComputedStyle(document.querySelector('.skill-rebase-versions')).gridTemplateColumns.split(' ').length===1;})()");
  await screenshot('updates-conflict-dark-narrow');
  await act("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));");
  await check('cancelComparisonPreservesCandidatesAndChatDraft', "!document.querySelector('.skill-rebase-overlay')&&inputEl.value==='技能更新期间保留的对话草稿'");
  win.setSize(1320, 920); await settle();
  writePackage(liveDir('batch-one'), 'batch-one', '# First version');
  writePackage(liveDir('batch-two'), 'batch-two', '# First version');
  const one = candidate('batch-one', '# Adopt this improvement').id, two = candidate('batch-two', '# Retry this improvement').id;
  emitDraft('skillDraft.created');
  await waitFor(`!!document.querySelector('[data-draft-select="${one}"]')&&!!document.querySelector('[data-draft-select="${two}"]')`);
  await click(`[data-draft-select="${one}"]`); await click(`[data-draft-select="${two}"]`);
  const publications = calls.filter(call => call.method === 'publish').length;
  await click('[data-batch-adopt]');
  await check('batchConfirmationShowsExactSkillsAndSummaries', "document.querySelectorAll('.skill-inbox-confirm li').length===2&&document.querySelector('.skill-inbox-confirm ul').textContent.includes('batch-two')");
  await click('.skill-inbox-confirm .cancel');
  localCheck('cancelBatchMakesNoWrites', publications === calls.filter(call => call.method === 'publish').length);
  await click('[data-batch-adopt]'); failPublishOnce = two; await click('.skill-inbox-confirm .primary');
  await waitFor(`document.querySelector('[data-batch-result]').textContent.includes('1 项未采用')&&!document.querySelector('[data-batch-adopt]').disabled`);
  await check('partialFailureKeepsFailedChoiceAndReason', `document.querySelector('[data-batch-result]').textContent.includes('文件暂时占用')&&document.querySelector('[data-draft-select="${two}"]').checked&&!document.querySelector('[data-draft-select="${one}"]')`);
  localCheck('successfulBatchItemCreatesRollbackVersion', service.listHistory('batch-one').length === 1 && service.get(two).status === 'draft');
  await click('[data-batch-adopt]'); await click('.skill-inbox-confirm .primary');
  await waitFor("document.querySelector('[data-batch-result]').textContent.includes('已采用 1 项')&&!document.querySelector('[data-batch-result] details')&&document.querySelector('[data-batch-adopt]').disabled");
  localCheck('batchRetryDoesNotReapplySuccessfulSkills', calls.filter(call => call.method === 'publish' && call.args[0] === one).length === 1 && service.listHistory('batch-two').length === 1);
  await act('draftUiFixture.useCurrentApi()');
  writePackage(liveDir('doc-reader'), 'doc-reader', '# Original', { 'references/note.md': 'before' });
  const old = candidate('doc-reader', '# Summarize the document by chapter.', { 'references/note.md': 'before' }).id;
  fs.writeFileSync(path.join(liveDir('doc-reader'), 'references/note.md'), 'separate update');
  writePackage(liveDir('writing-helper'), 'writing-helper', '# Original');
  const changing = candidate('writing-helper', '# Use direct verbs.').id;
  emitDraft('skillDraft.created');
  await waitFor("!!document.querySelector('[data-skill-group=doc-reader] [data-draft-select]')&&document.querySelector('[data-draft-list]').dataset.reviewState==='complete'");
  const reconciled = await evaluate("document.querySelector('[data-skill-group=doc-reader] [data-draft-select]').dataset.draftSelect");
  localCheck('cleanReconciliationReplacesTheBaseWithoutAdopting', reconciled !== old && service.get(old).status === 'superseded' && service.get(reconciled).canPublish && service.listHistory('doc-reader').length === 0);
  await check('localizedSkillTitleRetainsItsStableId', "document.querySelector('[data-skill-group=doc-reader] h3').textContent==='文档阅读'&&document.querySelector('[data-skill-group=doc-reader] [data-draft-skill-name]').title==='doc-reader'");
  await click(`[data-draft-select="${reconciled}"]`); await click(`[data-draft-select="${changing}"]`);
  await click('[data-batch-adopt]');
  await check('batchConfirmationUsesDisplayNames', "document.querySelector('.skill-inbox-confirm li strong[title=doc-reader]').textContent==='文档阅读'");
  fs.writeFileSync(path.join(liveDir('writing-helper'), 'SKILL.md'), content('writing-helper', '# Concurrent change'));
  await click('.skill-inbox-confirm .primary');
  await waitFor(`document.querySelector('[data-batch-result]').textContent.includes('1 项未采用')&&document.querySelector('[data-inbox-category=conflict] ${row(changing)}')?.dataset.readiness==='conflict'`);
  localCheck('changedBatchItemIsNeverPublishedAndOtherSkillSucceeds', service.get(reconciled).status === 'published' && service.get(changing).status === 'draft' && !calls.some(call => call.method === 'publish' && call.args[0] === changing));
  await click(`[data-draft-processed-list] ${row(ids.invalid)} [data-action=restore]`);
  await waitFor(`!!document.querySelector('[data-inbox-category=repair] ${row(ids.invalid)}')`);
  localCheck('reconsiderIgnoredReturnsToVerifiedRepairLane', service.get(ids.invalid).status === 'draft' && service.listHistory('invalid-skill').length === 0);
  await evaluate("relayPluginsPage.openSkillUpdates('writing-helper')");
  await check('contextLinkNavigatesToTheMatchingConflict', "document.querySelector('[data-skill-view=maintenance]').getAttribute('aria-selected')==='true'&&document.querySelector('[data-plugin-search=skill]').value==='writing-helper'&&document.querySelector('[data-inbox-category=conflict]').open&&!!document.querySelector('[data-inbox-category=conflict] [data-skill-group=writing-helper]').getClientRects().length");
  writePackage(liveDir('weekly-notes'), 'weekly-notes', '汇总本周行动项时，按负责人姓名排序。');
  const decision = candidate('weekly-notes', '汇总本周行动项时，按截止日期排序。').id;
  writePackage(liveDir('weekly-notes'), 'weekly-notes', '汇总本周行动项时，按项目排序。');
  emitDraft('skillDraft.created');
  await filterUpdates('');
  await waitFor(`document.querySelector('[data-inbox-category=conflict] ${row(decision)}')?.dataset.readiness==='conflict'`);
  await click(row(decision) + ' [data-action=rebase]');
  await waitFor("!!document.querySelector('[data-business-choice=current]')");
  await check('businessDecisionShowsBothActualInstructionsAndNoRawFileByDefault', "document.querySelector('[data-business-options]').textContent.includes('按项目排序')&&document.querySelector('[data-business-options]').textContent.includes('按截止日期排序')&&!document.querySelector('[data-conflict-path]')");
  await screenshot('maintenance-rule-choice');
  const dialog = await evaluate("(()=>{const b=document.querySelector('.skill-rebase-box').getBoundingClientRect();return {x:Math.floor(b.x)-20,y:Math.floor(b.y)-20,width:Math.ceil(b.width)+40,height:Math.ceil(b.height)+40};})()");
  fs.writeFileSync(path.join(output, 'maintenance-rule-choice-detail.png'), (await win.webContents.capturePage(dialog)).toPNG());
  await click('[data-business-choice=current]');
  localCheck('keepCurrentBusinessDecisionDoesNotWrite', service.get(decision).status==='draft'&&service.listHistory('weekly-notes').length===0);
  await click(row(decision) + ' [data-action=rebase]');
  await click('[data-business-choice=proposed]');
  await waitFor("!document.querySelector('.skill-rebase-overlay')");
  localCheck('oneBusinessChoicePublishesWithRollback', service.listHistory('weekly-notes').length===1&&fs.readFileSync(path.join(liveDir('weekly-notes'),'SKILL.md'),'utf8').includes('按截止日期排序'));
  await filterUpdates('');
  await click('[data-inbox-category=conflict] > summary');
  onlySkill = 'writing-helper'; emitDraft('skillDraft.updated');
  await waitFor("document.querySelector('[data-draft-list]').dataset.actionableCount==='0'&&document.querySelector('[data-draft-list]').dataset.reviewState==='complete'&&document.querySelector('[data-inbox-category=conflict] [data-lane-count]').textContent==='1 个技能'");
  await act("document.querySelector('.plugins-body').scrollTop=0;");
  await check('conflictOnlyInboxOffersAVisibleEntryWithoutScrolling', "(()=>{const entry=document.querySelector('[data-inbox-category=conflict] > summary'),bounds=entry.getBoundingClientRect();return !entry.parentElement.hidden&&!entry.parentElement.open&&bounds.width>0&&bounds.top>=0&&bounds.bottom<=innerHeight&&!document.querySelector('[data-skill-update-badge]');})()");
  await check('rendererHasNoErrorsOrNodeAccess', "uiFixture.errors.length===0&&typeof require==='undefined'&&typeof process==='undefined'");
  await client.close();
  step = 'completed'; save(); clearTimeout(deadline); win.destroy(); fs.rmSync(fixtureRoot, { recursive: true, force: true }); app.exit(0);
}).catch(async error => {
  failures.push(String(error.stack || error)); save(); console.error(error.stack);
  try { if (win && !win.isDestroyed()) { console.error(await evaluate('JSON.stringify(uiFixture.errors)')); await screenshot('failure'); } } catch (_) {}
  if (releaseMutation) releaseMutation();
  if (releaseList) releaseList();
  await client.close(); clearTimeout(deadline); app.exit(1);
});
