'use strict';

// Run with Electron. The production renderer is given an isolated, in-memory API.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, session } = require('electron');
const root = path.resolve(__dirname, '..');
const output = path.join(root, '.codex-tmp', 'storage-settings-smoke');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', path.join(output, 'profile'));
app.commandLine.appendSwitch('disable-gpu');

function installStorageFixture() {
  const listeners = new Set();
  const base = window.api;
  const rows = Array.from({ length: 27 }, (_, i) => ({
    label: '会话过程文件', path: '/fixture/' + i, bytes: 1024, files: 1, conversationId: 'storage-chat',
  }));
  rows[0].path = 'D:\\RelayProjects\\' + 'a'.repeat(160) + '\\9bb9acb5-5bb1-434c-82dd-4afdf3126c62';
  rows[23].conversationIds = ['storage-chat', 'storage-fork'];
  delete rows[26].conversationId;
  const snapshot = { generatedAt: '2026-09-10T00:00:00Z', bytes: 30 * 1024, files: 28,
    conversationTitles: { 'storage-chat': '示例对话', 'storage-fork': '交付物校对' }, conversationKinds: { 'storage-chat': 'chat' },
    categories: [{ id: 'process', label: '过程文件', bytes: 27 * 1024, files: 27, entries: rows },
      { id: 'history', label: '对话历史', bytes: 3072, files: 1, entries: [{ label: '聊天历史', path: '/fixture/history',
        bytes: 3072, files: 1, conversationId: 'storage-chat' }] }],
    locations: [{ label: '会话数据', path: '/fixture', bytes: 30 * 1024, files: 28 }],
    partial: true, issues: [{ path: '/fixture/offline', code: 'ENOENT' }],
    projectOutputs: { bytes: 3072, files: 1, entries: [{ label: '汇报.pdf', path: '/project/report.pdf',
      bytes: 3072, files: 1, conversationIds: ['storage-chat', 'storage-fork'] }], partial: true,
      issues: [{ path: '/project/unavailable', code: 'EACCES' }] } };
  const ready = { status: 'ready', snapshot, revision: 4 };
  const fixture = window.storageFixture = {
    ready, listeners, paths: [], reads: 0, refreshes: 0, hold: true,
    send(update) { listeners.forEach(fn => fn(update)); },
  };
  const storage = {
    get() { fixture.reads++; return fixture.hold ? new Promise(resolve => { fixture.resolve = resolve; }) : ready; },
    refresh() { fixture.refreshes++; return { status: 'scanning', progress: { phase: 'projects', files: 28, bytes: 30 * 1024 }, revision: 5 }; },
    openLocation({ path }) { fixture.paths.push(path); return { ok: true }; },
    onChanged(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
  window.api = new Proxy(base, { get(target, key) { return key === 'storage' ? storage : target[key]; } });
}

// A shareable rendering of the same production view, with synthetic titles and paths.
function previewSnapshot() {
  const GiB = 1024 ** 3;
  const titles = ['品牌手册排版与交付', '季度调研数据整理', '产品截图与演示视频'];
  const ids = ['9bb9acb5-5bb1-434c-82dd-4afdf3126c62', 'f5d9525f-4b53-4966-be89-e535f78cccf7', 'dec6ab09-3f2a-4380-8e14-9972d8114d8b'];
  const conversationTitles = Object.fromEntries(ids.map((id, i) => [id, titles[i]]));
  const entries = ids.map((id, i) => ({
    label: '会话过程文件', conversationId: id, bytes: Math.round([19.76, 9.38, 4.10][i] * GiB),
    files: [24082, 8053, 2009][i], path: 'D:\\RelayProjects\\conversation-scratch\\' + id,
  }));
  const categories = [
    { id: 'process', label: '过程文件', entries },
    ...[['browser', '内置浏览器', 'browser', 3.62, 5692], ['sdk', 'SDK 运行文件', 'sdk-runtime', 2.14, 3107],
      ['output', '产出结果', 'generated_images', 1.75, 614], ['history', '对话历史', 'history', .48, 859],
      ['inputs', '附件与参考素材', 'attachments', .27, 132]].map(([id, label, dir, gib, files]) => ({
      id, label, entries: [{ label, path: 'D:\\RelayData\\' + dir, bytes: Math.round(gib * GiB), files }],
    })),
  ];
  for (const group of categories) {
    group.bytes = group.entries.reduce((sum, row) => sum + row.bytes, 0);
    group.files = group.entries.reduce((sum, row) => sum + row.files, 0);
  }
  return {
    generatedAt: '2026-12-01T06:42:00.000Z', categories, conversationTitles, locations: [], partial: true,
    issues: [{ path: 'D:\\RelayData\\offline', code: 'ENOENT' }],
    bytes: categories.reduce((sum, g) => sum + g.bytes, 0), files: categories.reduce((sum, g) => sum + g.files, 0),
    projectOutputs: { bytes: 0, files: 0, entries: [], partial: true,
      issues: [{ path: 'D:\\DemoProjects\\unavailable', code: 'EACCES' }] },
  };
}

function entryFitsInStorage() {
  const page = document.querySelector('.relay-storage-settings');
  const entry = page.querySelector('.rstore-entry');
  const bounds = page.getBoundingClientRect();
  const elements = [...entry.querySelectorAll('.rstore-path, [data-action]')];
  return page.scrollWidth <= page.clientWidth && elements.every(element => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1;
  });
}

const deadline = setTimeout(() => { console.error('storage settings smoke timeout'); app.exit(1); }, 60000);
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest((req, done) => done({ cancel: /^https?:/i.test(req.url) }));
  const renderer = path.join(root, 'renderer');
  const fixtures = ['ui-api-fixture.js', 'workspace-api-fixture.js'].map(file => fs.readFileSync(path.join(__dirname, file), 'utf8')).join('\n');
  const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8').replace('<head>',
    '<head><base href="' + pathToFileURL(renderer + path.sep).href + '"><script>' + fixtures + '\n(' + installStorageFixture.toString() + ')();</script>');
  const page = path.join(output, 'fixture.html');
  fs.writeFileSync(page, html);
  const win = new BrowserWindow({ show: false, width: 1100, height: 800,
    webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  await win.loadFile(page);
  const run = code => win.webContents.executeJavaScript(code);
  const wait = expr => run('new Promise((resolve,reject)=>{const end=Date.now()+6000;function tick(){if(' + expr + ')resolve();else if(Date.now()>end)reject(Error('
    + JSON.stringify(expr) + '));else setTimeout(tick,20)}tick()})');
  await wait('providerRoutingLoaded && !restoringActiveRuns');
  await run("api.history.save({id:'storage-chat',title:'示例对话',kind:'chat',turns:[]})");
  await run("api.history.save({id:'storage-fork',title:'交付物校对',kind:'chat',turns:[]})");
  await run("openSettings('general')");
  assert.equal(await run('storageFixture.reads'), 0);
  await run("document.querySelector('.set-nav-item[data-cat=storage]').click()");
  assert.equal(await run("getComputedStyle(document.querySelector('#btnSettingsSave').closest('.modal-footer')).display"), 'none');
  assert.equal(await run("document.querySelector('.set-nav-item[data-cat=workspace]').nextElementSibling.dataset.cat"), 'storage');
  await run("storageFixture.send({status:'scanning',revision:1,progress:{phase:'managed',bytes:2048,files:2,categories:[{label:'过程文件',bytes:2048,files:2}]}})");
  assert.equal(await run("document.querySelector('.rstore-measured').textContent.includes('2 KiB')"), true);
  await run("storageFixture.send({status:'scanning',revision:2,snapshot:{...storageFixture.ready.snapshot,provisional:true,projectOutputs:{pending:true}},progress:{phase:'projects',bytes:30720,files:28}})");
  assert.equal(await run("!!document.querySelector('.rstore-project .rstore-pending')"), true);
  await run("storageFixture.send(storageFixture.ready); storageFixture.hold=false; storageFixture.resolve({status:'error',error:'stale',revision:2})");
  await wait("document.querySelector('.rstore-total')?.textContent.replace(/\\s/g,'')==='30KiB'");
  assert.equal(await run("document.querySelector('.relay-storage-settings').innerText.includes('Relay 管理的文件')"), false);
  assert.equal(await run("document.querySelector('[data-action=refresh]').getAttribute('aria-label')"), '重新统计');
  assert.equal(await run("!!document.querySelector('[data-action=refresh] svg')"), true);
  const managedCoverage = '.rstore-metric > details.rstore-coverage';
  const projectCoverage = '.rstore-project .rstore-panel > details.rstore-coverage';
  const managed = 'document.querySelector(' + JSON.stringify(managedCoverage) + ')';
  const project = 'document.querySelector(' + JSON.stringify(projectCoverage) + ')';
  assert.equal(await run("document.querySelectorAll('.rstore-coverage').length"), 2);
  assert.deepEqual(await run(`[${managed}, ${project}].map(el => el.querySelector('summary').textContent.trim())`),
    ['部分位置未统计', '项目成果统计不完整']);
  assert.deepEqual(await run(`[${managed}.open, ${project}.open]`), [false, false]);
  await run(`${managed}.querySelector('summary').click()`);
  await wait(`${managed}.innerText.includes('/fixture/offline')`);
  assert.equal(await run(`${project}.open`), false);
  await run(`${project}.querySelector('summary').click()`);
  await wait(`${project}.innerText.includes('/project/unavailable')`);
  assert.deepEqual(await run(`[${managed}, ${project}].map(el => el.querySelector('.rstore-issue strong').textContent)`),
    ['位置缺失或离线', '无读取权限']);
  assert.equal(await run(`${managed}.innerText.includes('/project/unavailable') || ${project}.innerText.includes('/fixture/offline')`), false);
  await run(`${managed}.querySelector('summary').click()`);
  assert.equal(await run(`${project}.open`), true);
  await run(`${project}.querySelector('summary').click()`);
  await run("document.querySelector('.rstore-body > .rstore-panel summary').click()");
  await wait("document.querySelectorAll('.rstore-entry').length===25");
  await run("document.querySelector('.rstore-body > .rstore-panel .rstore-more').click()");
  assert.equal(await run("document.querySelectorAll('.rstore-entry').length"), 27);
  assert.equal(await run("document.querySelector('.rstore-entry').innerText.includes('示例对话')"), true);
  assert.equal(await run("document.querySelector('.rstore-entry').innerText.includes('会话过程文件')"), false);
  const fullPath = await run("storageFixture.ready.snapshot.categories[0].entries[0].path");
  assert.deepEqual(await run("(()=>{const path=document.querySelector('.rstore-entry .rstore-path');return [path.title,path.textContent]})()"), [fullPath, fullPath]);
  assert.equal(await run("(()=>{const id=document.querySelector('.rstore-entry .rstore-path-id');return id.scrollWidth>id.clientWidth})()"), true);
  await run("document.querySelector('.rstore-entry [data-action=location]').click()");
  assert.deepEqual(await run('storageFixture.paths'), [fullPath]);
  assert.equal(await run('(' + entryFitsInStorage + ')()'), true, '长路径和操作超出了浅色存储页');
  for (const action of ['conversation', 'location']) {
    const control = ".rstore-entry .rstore-actions [data-action=" + action + "]";
    assert.equal(await run("(()=>{const el=document.querySelector(" + JSON.stringify(control) + ");return !!el?.getAttribute('aria-label') && !el.disabled && !!el.querySelector('svg')})()"), true);
  }
  await run("document.querySelector('[data-view=conversation]').click()");
  assert.deepEqual(await run(`[!!${managed}, !!${project}]`), [true, true]);
  assert.deepEqual(await run("[...document.querySelector('.rstore-body .rstore-panel').querySelectorAll(':scope > details')].map(n=>[n.querySelector('.rstore-label').textContent,n.querySelector('.rstore-size').textContent.trim()])"),
    [['示例对话', '28 KiB'], ['共享文件', '1 KiB'], ['其他文件', '1 KiB']]);
  await run("document.querySelector('[data-view=location]').click();document.querySelector('[data-action=location]').focus()");
  assert.equal(await run("document.activeElement.dataset.action"), 'location');
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
  win.webContents.sendInputEvent({ type: 'char', keyCode: 'Enter' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
  await wait('storageFixture.paths.length===2');
  assert.equal(await run("storageFixture.paths[1]"), '/fixture');
  await run("document.querySelector('.rstore-project summary').click()");
  await wait("document.querySelector('.rstore-owner-select')?.options.length===3");
  win.setSize(780, 650);
  await run("applyThemeToDOM('dark')");
  await wait("document.documentElement.dataset.theme==='dark' && innerWidth < 900");
  await run("document.querySelector('[data-view=category]').click()");
  await wait("!!document.querySelector('.rstore-entry .rstore-actions')");
  assert.equal(await run('(' + entryFitsInStorage + ')()'), true, '长路径和操作超出了窄窗口存储页');
  for (const disclosure of [managed, project]) {
    await run(`${disclosure}.querySelector('summary').click()`);
    await wait(`${disclosure}.innerText.includes('/')`);
    assert.equal(await run(`(() => {
      const notice = ${disclosure};
      const card = notice.parentElement.getBoundingClientRect();
      const control = notice.querySelector('summary').getBoundingClientRect();
      return control.width > 0 && control.left >= card.left - 1 && control.right <= card.right + 1 &&
        notice.scrollWidth <= notice.clientWidth + 1;
    })()`), true, '窄窗口中的未统计提示或详情超出所属卡片');
  }
  await run("document.querySelector('[data-action=refresh]').click()");
  await wait("document.querySelector('[data-action=refresh]').disabled && document.querySelector('.rstore-status').textContent.includes('项目')");
  assert.equal(await run("document.querySelector('.rstore-total').textContent.replace(/\\s/g,'')"), '30KiB');
  await run("storageFixture.send({status:'error',revision:6,error:'模拟中断'})");
  assert.equal(await run("document.querySelector('.rstore-status').textContent.includes('模拟中断')"), true);
  await run(`{
    const original = storageFixture.ready.snapshot;
    storageFixture.send({ status:'ready', revision:7, snapshot:{ ...original, generatedAt:'2026-09-11T00:00:00Z',
      partial:false, issues:[], projectOutputs:{ ...original.projectOutputs, partial:false, issues:[] } } });
  }`);
  assert.equal(await run("document.querySelectorAll('.rstore-coverage').length"), 0);
  await run("document.querySelector('.set-nav-item[data-cat=general]').click()");
  assert.equal(await run("storageFixture.listeners.size"), 0);
  await run("storageFixture.ready.revision=8;openSettings('storage')");
  assert.equal(await run("storageFixture.listeners.size"), 1);
  if (process.argv.includes('--capture')) {
    const preview = previewSnapshot();
    await run('storageFixture.send(' + JSON.stringify({ revision: 9, status: 'ready', snapshot: preview }) + ')');
    for (const [id, title] of Object.entries(preview.conversationTitles)) {
      await run('api.history.save(' + JSON.stringify({ id, title, kind: 'chat', turns: [] }) + ')');
    }
    await run("refreshHistoryList()");
    await run("document.querySelector('[data-view=category]').click()");
    await wait("document.querySelector('.rstore-entry')?.innerText.includes('品牌手册排版与交付')");
    for (const [theme, width, height] of [['light', 1380, 900], ['dark', 880, 760]]) {
      win.setSize(width, height);
      await run("applyThemeToDOM(" + JSON.stringify(theme) + ");document.activeElement?.blur()");
      await wait("document.documentElement.dataset.theme===" + JSON.stringify(theme));
      await run("document.fonts.ready.then(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))");
      await run("Promise.all(document.getAnimations().filter(animation=>animation instanceof CSSTransition).map(animation=>animation.finished.catch(()=>{})))");
      fs.writeFileSync(path.join(output, 'storage-' + theme + '.png'), (await win.webContents.capturePage()).toPNG());
      if (theme === 'light') {
        await run("document.querySelectorAll('.relay-storage-settings details[open]').forEach(node => { node.open = false; }); document.querySelector('.set-content').scrollTop = 0");
        await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        fs.writeFileSync(path.join(output, 'storage-coverage-light.png'), (await win.webContents.capturePage()).toPNG());
        await run("document.querySelector('.rstore-body > .rstore-panel summary').click()");
      }
    }
    await run("storageFixture.ready.revision=10;storageFixture.send(storageFixture.ready)");
  }
  await run("document.querySelector('[data-view=category]').click()");
  await wait("!!document.querySelector('.rstore-actions [data-action=conversation]')");
  await run("document.querySelector('.rstore-actions [data-action=conversation]').click()");
  await wait("activeView==='chat' && currentConv?.id==='storage-chat'");
  assert.equal(await run("storageFixture.listeners.size"), 0);
  await run("openSettings('storage')");
  await run("document.querySelector('[data-view=location]').click()");
  await run("const projects=document.querySelector('.rstore-project summary');if(!projects.parentElement.open)projects.click()");
  await wait("!!document.querySelector('.rstore-project .rstore-owner-select')");
  await run("const owners=document.querySelector('.rstore-project .rstore-owner-select');owners.scrollIntoView({block:'center'});owners.focus()");
  win.webContents.debugger.attach('1.3');
  await win.webContents.debugger.sendCommand('Accessibility.enable');
  await win.webContents.executeJavaScript("owners.showPicker()", true);
  const { nodes } = await win.webContents.debugger.sendCommand('Accessibility.getFullAXTree');
  const combo = nodes.find(node => node.role?.value === 'combobox' && node.name?.value === '查看关联会话（2）');
  const options = nodes.filter(node => node.role?.value === 'option' && !node.ignored);
  assert.equal(combo?.properties.find(property => property.name === 'expanded')?.value.value, true);
  assert.deepEqual(options.map(node => node.name.value), ['查看会话（2）', '示例对话', '交付物校对']);
  const menuColors = await run("(()=>{const s=getComputedStyle(owners.options[1]);return [s.color,s.backgroundColor]})()");
  const luminance = color => {
    const linear = color.match(/\d+/g).map(value => {
      const channel = Number(value) / 255;
      return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
    });
    return .2126 * linear[0] + .7152 * linear[1] + .0722 * linear[2];
  };
  const [low, high] = menuColors.map(luminance).sort((a, b) => a - b);
  assert.ok((high + .05) / (low + .05) >= 4.5, '菜单选项的文字对比度');
  win.webContents.sendInputEvent({ type:'keyDown',keyCode:'End' });
  win.webContents.sendInputEvent({ type:'keyUp',keyCode:'End' });
  win.webContents.sendInputEvent({ type:'keyDown',keyCode:'Enter' });
  win.webContents.sendInputEvent({ type:'keyUp',keyCode:'Enter' });
  win.webContents.debugger.detach();
  await wait("activeView==='chat' && currentConv?.id==='storage-fork'");
  assert.equal(await run("storageFixture.listeners.size"), 0);
  assert.equal(await run("workspaceFixture.settingsWrites.length"), 0);
  win.destroy();
  clearTimeout(deadline);
  console.log('Storage settings smoke passed');
  app.exit(0);
}).catch(error => { clearTimeout(deadline); console.error(error); app.exit(1); });
