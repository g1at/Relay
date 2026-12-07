'use strict';

// Real renderer with synthetic history/launch IPC and mutable reference sources.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, session } = require('electron');

const root = path.resolve(__dirname, '..');
const renderer = path.join(root, 'renderer');
const output = path.join(root, '.codex-tmp', 'conversation-references-smoke');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', path.join(output, 'profile'));
app.commandLine.appendSwitch('disable-gpu');

function installReferenceFixture() {
  const fixture = window.referenceFixture = { launches: [], followups: [], recordReads: [], pages: [] };
  const sample = (id, title, count) => ({
    id, title, project: '设计讨论', updatedAt: '2026-10-08T07:00:00Z', revision: 'revision-1',
    turns: Array.from({ length: count }, (_, index) => ({
      index, key: (index + 1).toString(16).padStart(64, '0'), user: title + '问题 ' + (index + 1), assistant: title + '原文 ' + (index + 1),
    })),
  });
  const alpha = sample('2298f77d-b750-47ea-bfc3-e5319d0727ff', '本地对话引用的交互设计', 23);
  const beta = sample('4214eff8-7969-4d5a-8546-bd7a8f7ec31f', '访谈纪要', 2);
  Object.assign(alpha.turns[0], { user: '第一版先解决什么问题？', assistant: '先让用户找回上次讨论过的方案。' });
  Object.assign(alpha.turns[1], { user: '评审前需要准备哪些材料？', assistant: '整理访谈摘录和原型，给每个待决定的问题配一个例子。' });
  Object.assign(alpha.turns[2], { user: '移动端的入口放在哪里？', assistant: '放在输入框的加号菜单里，沿用桌面端的操作路径。' });
  alpha.turns[3].user = 'https://docs.example.test/review?section=' + '%E8%AE%BE%E8%AE%A1'.repeat(20) + ' 这份文档里是怎么描述搜索范围的？';
  for (const [i, question] of ['多个来源的轮次怎么区分？', '来源更新后，引用应显示哪个版本？', '草稿切换时如何保留选择？',
    '需要展示哪些文件信息？', '能否通过关键词找到相关讨论？', '整理一下这轮评审的结论。',
    '桌面端是否支持键盘操作？', '哪些操作可以撤销？', '旧版引用怎么回看？', '这次需要支持哪些场景？',
    '过程和文件分开放在哪里？', '助手没有回复时怎么显示？', '先看一下窄屏下的布局。',
    '没有搜索结果时怎么返回？', '打开其他对话还能找回草稿吗？', '先从哪个场景开始验证？'].entries()) alpha.turns[i + 4].user = question;
  Object.assign(alpha.turns[20], { user: '如何判断这版可以验收？', assistant: '搜索、选择、发送和回看四步都能独立完成。' });
  beta.turns[0].assistant = '原文保留 <b>标签</b>。';
  beta.turns[1].assistant = '调研记录里写着「蓝色水杯」。';
  const sources = fixture.sources = [alpha, { ...beta, project: '用户研究', updatedAt: '2026-10-08T02:00:00Z' },
    ...['设置页视觉评审', '工作区文件预览', '设备存储统计策略', '桌面端键盘操作与焦点恢复', '下次迭代的待办事项',
      '面向多项目团队的历史对话检索与共享背景资料设计评审，包含本地索引、可读范围与历史版本兼容问题']
      .map((title, index) => ({ ...sample('design-' + index, title, 1),
        project: ['界面设计', '工作区', '桌面端'][index % 3], updatedAt: '2026-10-0' + (7 - index) + 'T03:30:00Z' }))];
  const base = window.api;
  const history = new Proxy(base.history, { get(target, name) {
    if (name === 'referenceList') return async ({ query = '', excludeId, offset = 0, limit = 30 }) => {
      const hits = sources.filter(chat => chat.id !== excludeId && [chat.title, chat.project,
        ...chat.turns.map(turn => turn.user + turn.assistant)].some(value => value.includes(query)));
      return { items: hits.slice(offset, offset + limit).map(({ id, title, project, updatedAt }) => ({ id, title, project, updatedAt })),
        hasMore: offset + limit < hits.length };
    };
    if (name === 'referencePage') return async ({ conversationId, offset = 0, limit = 20 }) => {
      fixture.pages.push({ conversationId, offset });
      const chat = sources.find(item => item.id === conversationId);
      if (!chat) throw Error('来源已删除或无法读取');
      return { title: chat.title, turns: structuredClone(chat.turns.slice(offset, offset + limit)), total: chat.turns.length,
        hasMore: offset + limit < chat.turns.length, revision: chat.revision };
    };
    if (name === 'referenceSnapshot') return async ({ conversationId, revision, indexes, scope }) => {
      const chat = sources.find(item => item.id === conversationId);
      if (!chat || revision !== chat.revision) throw Error('对话已更改，请重新选择');
      const turns = scope === 'all' ? chat.turns : chat.turns.filter(turn => indexes.includes(turn.index));
      return { version: 2, conversationId, title: chat.title, scope, turns: turns.map(({ index, key }) => ({ index, key })) };
    };
    if (name === 'referenceRead') return async ({ reference, index, section, offset, limit, revision }) => {
      fixture.recordReads.push({ id: reference.conversationId, index, section, offset, revision });
      const chat = sources.find(item => item.id === reference.conversationId);
      if (!chat) throw Error('来源已删除或无法读取');
      if (offset && revision !== chat.revision) throw Error('原对话已更新');
      const selected = reference.turns.find(turn => turn.index === index);
      const turn = chat.turns.find(turn => turn.key === selected?.key);
      if (!turn) throw Error('轮次已移除');
      const value = { dialogue: turn.user + '\n' + turn.assistant, process: '已运行验证\n' + 'x'.repeat(6050) + '验证结束', files: '设计记录.md' }[section];
      const text = value.slice(offset, offset + limit);
      const end = offset + text.length;
      return { index, section, text, offset, total: value.length, nextOffset: end < value.length ? end : null, revision: chat.revision };
    };
    return target[name];
  } });
  window.api = new Proxy(base, { get(target, name) {
    if (name === 'history') return history;
    if (name === 'runClaude') return (...args) => { fixture.launches.push(structuredClone(args[13])); return target.runClaude(...args); };
    if (name === 'steerClaude') return async draft => {
      fixture.followups.push(structuredClone(draft));
      return { ok: true, input: { id: draft.messageId, text: draft.prompt, files: draft.files, ts: new Date().toISOString(),
        status: 'applied', followUpMode: draft.followUpMode, conversationReferences: structuredClone(draft.conversationReferences) } };
    };
    return target[name];
  } });
}

const deadline = setTimeout(() => { console.error('Conversation reference smoke timeout'); app.exit(1); }, 90000);
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest((request, done) => done({ cancel: /^https?:/i.test(request.url) }));
  const fixtures = ['ui-api-fixture.js', 'workspace-api-fixture.js'].map(file => fs.readFileSync(path.join(__dirname, file), 'utf8')).join('\n');
  const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8').replace('<head>', '<head><base href="' +
    pathToFileURL(renderer + path.sep).href + '"><script>' + fixtures + '\n(' + installReferenceFixture.toString() + ')();</script>');
  const page = path.join(output, 'fixture.html');
  fs.writeFileSync(page, html);
  const win = new BrowserWindow({ show: false, width: 1360, height: 900,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  await win.loadFile(page);
  const run = code => win.webContents.executeJavaScript(code);
  const wait = expression => run('new Promise((resolve,reject)=>{const end=Date.now()+7000; function tick(){if(' + expression +
    ')resolve();else if(Date.now()>end)reject(Error(' + JSON.stringify(expression) + '));else setTimeout(tick,25)}tick()})');
  const click = selector => run('document.querySelector(' + JSON.stringify(selector) + ').click()');
  const input = (selector, value) => run('(()=>{const field=document.querySelector(' + JSON.stringify(selector) + ');field.value=' +
    JSON.stringify(value) + ";field.dispatchEvent(new Event('input',{bubbles:true}))})()");
  const visiblePicker = "document.querySelector('#conversationReferencePicker[open]')";
  const open = async () => {
    await click('#btnAttach');
    await run("[...document.querySelectorAll('.composer-menu-item')].find(button=>button.textContent.includes('引用对话')).click()");
    await wait(visiblePicker);
  };
  const draft = '#composerConversationRefs';
  const alpha = '2298f77d-b750-47ea-bfc3-e5319d0727ff';
  const beta = '4214eff8-7969-4d5a-8546-bd7a8f7ec31f';
  const target = 'b336cec0-8f46-49d7-819d-861192d8aed8';
  const other = 'c141d0ed-f5d7-483c-9261-c97f1d4ed295';
  const sourceButton = id => '.ref-chat[data-id="' + id + '"]';
  const choose = async id => {
    await wait("!!document.querySelector(" + JSON.stringify(sourceButton(id)) + ")");
    await click(sourceButton(id));
    await wait("!!document.querySelector('#ref-turns details')");
  };
  const confirm = async () => { await click('#ref-confirm'); await wait('!' + visiblePicker); };
  const collapsed = async (container, count) => {
    const counts = await run('(()=>{const parent=document.querySelector(' + JSON.stringify(container) +
      '); return [parent.querySelectorAll("details").length,parent.querySelectorAll("details[open]").length]})()');
    assert.deepEqual(counts, [count, 0], container + ' should show compact, initially closed turn rows');
  };
  const checkPickerLayout = async () => {
    const layout = await run(`(() => {
      const dialog = document.querySelector('#conversationReferencePicker');
      const rect = dialog.getBoundingClientRect();
      const rows = document.querySelectorAll('#ref-turns details');
      const controls = [dialog.querySelector('[aria-label="关闭"]'), dialog.querySelector('#ref-confirm')];
      return {
        dialogFits: rect.left >= 0 && rect.right <= innerWidth + 1 && rect.top >= 0 && rect.bottom <= innerHeight + 1,
        noHorizontalScroll: dialog.scrollWidth <= dialog.clientWidth + 1 &&
          document.querySelector('#ref-turns').scrollWidth <= document.querySelector('#ref-turns').clientWidth + 1,
        controlsFit: controls.every(el => { const r = el.getBoundingClientRect(); return r.height > 0 && r.width > 0 &&
          r.left >= rect.left && r.right <= rect.right && r.top >= rect.top && r.bottom <= rect.bottom; }),
        longSummaryHeight: rows[3].querySelector('summary').getBoundingClientRect().height,
        shortSummaryHeight: rows[0].querySelector('summary').getBoundingClientRect().height,
      };
    })()`);
    assert(layout.dialogFits && layout.noHorizontalScroll && layout.controlsFit, JSON.stringify(layout));
    assert(layout.longSummaryHeight <= layout.shortSummaryHeight + 22, 'A long URL should use at most one extra line: ' + JSON.stringify(layout));
  };
  const capture = async (name, selector) => {
    if (!process.argv.includes('--capture')) return;
    await run("document.fonts.ready.then(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))");
    const clip = await run('(()=>{const r=document.querySelector(' + JSON.stringify(selector) +
      ').getBoundingClientRect(), x=Math.max(0,Math.floor(r.left-18)), y=Math.max(0,Math.floor(r.top-18));return {x,y,width:Math.min(innerWidth,Math.ceil(r.right+18))-x,height:Math.min(innerHeight,Math.ceil(r.bottom+18))-y}})()');
    // A hidden native window can return the previous compositor frame on its first capture.
    await win.webContents.capturePage();
    await new Promise(resolve => setTimeout(resolve, 240));
    fs.writeFileSync(path.join(output, name + '.png'), (await win.webContents.capturePage(clip)).toPNG());
  };
  await wait('providerRoutingLoaded && !restoringActiveRuns');
  win.setContentSize(420, 760);
  await wait('matchMedia("(max-width: 689px)").matches');
  await open();
  await choose(alpha);
  await collapsed('#ref-turns', 20);
  await checkPickerLayout();
  const fourthSummary = '#ref-turns .ref-turn-line:nth-child(4) summary';
  const heading = await run('document.querySelector(' + JSON.stringify(fourthSummary + ' .ref-question') + ').textContent');
  assert(heading.includes('搜索范围') && !heading.includes('%E8%AE'), 'Collapsed rows should surface the question after a long URL');
  await click(fourthSummary);
  await wait("document.querySelector('#ref-turns details[open]')?.innerText.includes(referenceFixture.sources[0].turns[3].user)");
  await click(fourthSummary);
  await click('[data-scope="selected"]');
  await click('#ref-turns [data-index="0"]');
  await collapsed('#ref-turns', 20);
  await capture('narrow-preview', '#conversationReferencePicker');
  await click('#ref-back');
  assert(await run("document.querySelector('#conversationReferencePicker input[type=search]').getBoundingClientRect().width>0"));
  await click(sourceButton(alpha));
  await click('#ref-cancel');
  win.setContentSize(1280, 820);
  await wait('innerWidth >= 1000');
  for (const [id, title] of [[target, '引用示例'], [other, '第二份草稿']]) {
    await run('api.history.save(' + JSON.stringify({ id, title, kind: 'chat', mode: 'plain', turns: [] }) + ')');
  }
  await run('loadConversation(' + JSON.stringify(target) + ')');
  await open();
  await choose(alpha);
  await checkPickerLayout();
  await capture('picker-desktop', 'html');
  await choose('design-5');
  await wait("document.querySelector('.ref-preview-head h3').textContent === referenceFixture.sources.at(-1).title");
  assert(await run(`(() => {
    const title = document.querySelector('.ref-preview-head h3').getBoundingClientRect();
    const preview = document.querySelector('.ref-preview').getBoundingClientRect();
    return title.left >= preview.left && title.right <= preview.right;
  })()`), 'Long conversation title should stay inside the preview pane');
  await choose(alpha);
  await click('[data-scope="selected"]');
  // A source changing between preview and confirm must require fresh consent.
  await click('#ref-turns [data-index="0"]');
  await run("referenceFixture.sources[0].revision='revision-2'");
  await click('#ref-confirm');
  await wait("!!document.querySelector('.ref-error button')");
  await click('.ref-error button');
  await wait("document.querySelector('#ref-confirm')?.disabled && document.querySelector('#ref-turns [data-index=\"0\"]')?.checked===false");
  assert(await run(visiblePicker + ' !== null'));
  assert.equal(await run("document.querySelectorAll('#composerConversationRefs [data-edit-id]').length"), 0);
  await click('#ref-turns [data-index="1"]');
  await click('[data-more="turns"]');
  await wait("!!document.querySelector('#ref-turns [data-index=\"20\"]')");
  await collapsed('#ref-turns', 23);
  assert(await run('referenceFixture.pages.some(page=>page.conversationId===' + JSON.stringify(alpha) + '&&page.offset===20)'));
  await click('#ref-turns [data-index="20"]');
  await confirm();
  await open();
  await input('#conversationReferencePicker input[type=search]', '蓝色水杯');
  await wait("document.querySelectorAll('.ref-chat').length===1 && document.querySelector('.ref-chat').textContent.includes('访谈')");
  await choose(beta);
  await confirm();
  assert.equal(await run("document.querySelectorAll('#composerConversationRefs [data-edit-id]').length"), 2);
  await click(draft + ' [data-remove-id="' + beta + '"]');
  assert.equal(await run("document.querySelectorAll('#composerConversationRefs [data-edit-id]').length"), 1);
  await open();
  await choose(beta);
  await confirm();

  // Switching to another existing conversation and back must not mix drafts.
  await run('loadConversation(' + JSON.stringify(other) + ')');
  assert.equal(await run("document.querySelectorAll('#composerConversationRefs [data-edit-id]').length"), 0);
  await run('loadConversation(' + JSON.stringify(target) + ')');
  await click(draft + ' [data-edit-id="' + alpha + '"]');
  await wait(visiblePicker);
  await wait("document.querySelector('#ref-turns [data-index=\"1\"]')?.checked");
  await capture('select-turns', '#conversationReferencePicker');
  const theme = await run('document.documentElement.dataset.theme');
  await run("document.documentElement.dataset.theme='dark'");
  await checkPickerLayout();
  await capture('select-turns-dark', '#conversationReferencePicker');
  await run(theme ? 'document.documentElement.dataset.theme=' + JSON.stringify(theme) : 'delete document.documentElement.dataset.theme');
  await click('[data-scope="all"]');
  await click('#ref-cancel');
  await wait('!' + visiblePicker);
  await run('referenceFixture.removed=referenceFixture.sources.shift()');
  await click(draft + ' [data-edit-id="' + alpha + '"]');
  await wait("document.querySelector('.ref-preview-head .ref-meta')?.textContent.includes('草稿已保存的引用')");
  assert(await run("document.querySelector('#ref-confirm').disabled && document.querySelectorAll('#ref-turns details').length === 0 && document.querySelector('#ref-turns').textContent.includes('来源已删除')"));
  await click('#ref-cancel');
  await run('referenceFixture.sources.unshift(referenceFixture.removed)');
  await input('#input', '结合这两段引用，整理设计待办。');
  await capture('composer', '#inputCard');
  assert(await run("document.querySelector('#composerConversationRefs .ref-chip-title').getBoundingClientRect().width > 24"), 'Draft source title must be visible');
  await click('#btnSend');
  await wait('referenceFixture.launches.length===1 && runs.size===1');
  const indexes = refs => refs.map(source => source.turns.map(turn => turn.index));
  assert.deepEqual(indexes(await run('referenceFixture.launches[0].conversationReferences')), [[1, 20], [0, 1]]);
  assert.deepEqual(indexes(await run('currentConv.turns[0].conversationReferences')), [[1, 20], [0, 1]]);
  assert.equal(await run("Object.keys(currentConv.turns[0].conversationReferences[0].turns[0]).sort().join(',')"), 'index,key');
  assert.equal(await run("currentConv.turns[0].user"), '结合这两段引用，整理设计待办。');
  assert.equal(await run("document.querySelectorAll('#composerConversationRefs [data-edit-id]').length"), 0);

  await open();
  await choose(beta);
  await confirm();
  await input('#input', '补充这一份访谈。');
  await click('#btnSend');
  await wait('referenceFixture.followups.length===1 && !conversationControls.size');
  assert.deepEqual(indexes(await run('referenceFixture.followups[0].conversationReferences')), [[0, 1]]);
  await wait("document.querySelector('.message.user[data-supplement-id] .ref-sent-chip')?.textContent.includes('访谈纪要')");
  await run("handleClaudeEvent({jobId:uiFixture.runId,type:'job-done',exitCode:0,finalResult:{type:'result',subtype:'success',result:'合成示例已处理'}})");
  await wait('runs.size===0');
  await run("referenceFixture.sources[0].turns[1].assistant='原对话更新后的评审材料'");
  await run('loadConversation(' + JSON.stringify(target) + ',null,{forceReload:true})');
  await wait("!!document.querySelector('.ref-sent-chip')");
  await wait("document.querySelector('.message.user[data-supplement-id] .ref-sent-chip')?.textContent.includes('访谈纪要')");
  await click('.ref-sent-chip');
  await wait("!!document.querySelector('#conversationReferenceReader[open]')");
  const reader = '#conversationReferenceReader';
  await collapsed(reader, 2);
  assert.deepEqual(await run('referenceFixture.recordReads'), [], 'Opening the reader should not read source records');
  await click(reader + ' details summary');
  await wait("document.querySelector('.ref-reader-body').innerText.includes('原对话更新后的评审材料')");
  assert.deepEqual(await run("referenceFixture.recordReads.map(r => r.index)"), [1]);
  await click(reader + ' [data-section="process"]');
  await wait("document.querySelector('.ref-record-text')?.textContent.startsWith('已运行验证')");
  await run("referenceFixture.sources[0].revision='revision-3'");
  await click(reader + ' .ref-record > .ref-more');
  await wait("document.querySelector('.ref-read-error')?.textContent.includes('原对话已更新')");
  await click(reader + ' .ref-read-error button');
  await wait("!document.querySelector('.ref-record > .ref-more')?.hidden");
  await click(reader + ' .ref-record > .ref-more');
  await wait("document.querySelector('.ref-record-text')?.textContent.endsWith('验证结束')");
  await click(reader + ' [data-section="files"]');
  await wait("document.querySelector('.ref-record-text')?.textContent === '设计记录.md'");
  await click(reader + ' details:nth-of-type(2) summary');
  await wait("document.querySelector('.ref-reader-body').innerText.includes('搜索、选择、发送和回看')");
  assert(!await run("document.querySelector('.ref-reader-body').innerText.includes('放在输入框的加号菜单里')"));
  assert(await run("referenceFixture.recordReads.every(r => [1,20].includes(r.index))"));
  await click('#conversationReferenceReader button[aria-label="关闭"]');
  await click('.ref-sent-chip:nth-child(2)');
  await wait("!!document.querySelector('#conversationReferenceReader[open]')");
  await collapsed(reader, 2);
  await click(reader + ' details summary');
  await wait("document.querySelector('.ref-reader-body').innerText.includes('<b>标签</b>')");
  assert.equal(await run("document.querySelectorAll('.ref-reader-body .ref-record-text b').length"), 0);
  await click(reader + ' button[aria-label="关闭"]');
  await run('referenceFixture.sources.length=0');
  await click('.ref-sent-chip');
  await collapsed(reader, 2);
  await click(reader + ' details summary');
  await wait("document.querySelector('.ref-reader-body')?.innerText.includes('来源已删除')");
  await click(reader + ' button[aria-label="关闭"]');
  await run("RelayConversationReferences.renderSent(document.body,[{conversationId:'old', title:'旧引用', scope:'selected', turns:[{index:8,user:'旧问题',assistant:'旧版保存的回复'}]}])");
  const readsBeforeLegacy = await run('referenceFixture.recordReads.length');
  await click('[aria-label^="查看引用 · 旧引用"]');
  await collapsed(reader, 1);
  await click(reader + ' details summary');
  await wait("document.querySelector('.ref-reader-body').innerText.includes('旧版保存的回复')");
  assert.equal(await run('referenceFixture.recordReads.length'), readsBeforeLegacy);
  assert.deepEqual(await run('uiFixture.errors'), []);
  win.destroy();
  console.log('Conversation reference renderer smoke passed');
}).then(() => { clearTimeout(deadline); app.exit(0); }, error => { clearTimeout(deadline); console.error(error); app.exit(1); });
