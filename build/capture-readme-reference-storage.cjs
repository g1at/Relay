'use strict';

// Capture production UI with synthetic in-memory IPC and an isolated profile.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, session } = require('electron');
const root = path.resolve(__dirname, '..');
const output = path.join(root, '.codex-tmp', 'readme-reference-storage');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', fs.mkdtempSync(path.join(output, 'profile-')));
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('force-device-scale-factor', '1');

function installDemo() {
  localStorage.setItem('relay.sidebar.layout.v2', JSON.stringify({ version: 2, width: 208, collapsed: false }));
  const project = '阅读活动';
  const chats = ['冬季阅读活动 · 读者访谈', '征集海报的文案与版式', '周末活动的报名流程', '书单与选书依据', '现场志愿者分工', '活动摄影与素材清单']
    .map((title, i) => ({ id: 'reading-' + i, title, project, updatedAt: '2026-12-0' + (7 - i) + 'T02:30:00Z' }));
  const turns = [
    ['这次访谈里，读者最希望改善什么？', '几位读者都提到了选书困难，希望每本书附上一句推荐理由。'],
    ['第一次来的读者，报名时需要知道哪些信息？', '写清楚集合地点、预计时长，以及是否要提前读完书。'],
    ['活动时间放在什么时候更合适？', '多数受访者倾向周六下午，预留一个半小时。'],
    ['现场讨论适合怎么分组？', '每组四到六人，先分享一段喜欢的文字，再一起讨论。'],
    ['哪些建议值得写进活动邀请？', '突出可以带朋友参加，第一次来可以旁听。'],
    ['还有哪些问题需要下次确认？', '向场地方核实座位上限，并在邀请中说明候补方式。'],
  ].map(([user, assistant], index) => ({ index, key: (index + 1).toString(16).padStart(64, '0'), user, assistant }));
  const base = window.api;
  const history = new Proxy(base.history, { get(target, key) {
    if (key === 'referenceList') return async () => ({ items: chats, hasMore: false });
    if (key === 'referencePage') return async ({ conversationId }) => {
      const chat = chats.find(item => item.id === conversationId);
      const records = chat === chats[0] ? turns : [];
      return { title: chat.title, revision: '1', total: records.length, turns: records, hasMore: false };
    };
    return target[key];
  } });
  const MiB = 1024 ** 2;
  const categories = [
    ['process', '过程文件', 8640, 17328], ['output', '产出结果', 3210, 475],
    ['browser', '内置浏览器', 1344, 4308], ['inputs', '附件与参考素材', 765, 228],
    ['sdk', 'SDK 运行文件', 490, 2596], ['history', '对话历史', 134, 186],
  ].map(([id, label, mib, files]) => {
    const bytes = mib * MiB;
    return { id, label, files, bytes, entries: [{ label, path: 'C:/Relay-Demo/' + id, files, bytes }] };
  });
  const snapshot = {
    generatedAt: '2026-12-07T02:42:00Z', categories, partial: false,
    files: categories.reduce((sum, item) => sum + item.files, 0), bytes: categories.reduce((sum, item) => sum + item.bytes, 0),
    locations: [], projectOutputs: { files: 14, bytes: 53 * MiB, entries: [], partial: false },
  };
  const storage = { get: async () => ({ status: 'ready', revision: 1, snapshot }), onChanged: () => () => {} };
  const projects = { list: async () => ({ ok: true, workspace: 'C:/Relay-Demo', projects: [{ id: 'reading-event', name: project, path: 'C:/Relay-Demo/reading' }] }) };
  window.api = new Proxy(base, { get: (target, key) => ({ history, storage, projects })[key] || target[key] });
  window.seedReadmeHistory = () => Promise.all(chats.map(chat => history.save({ ...chat, kind: 'chat', turns: [] })));
}

app.whenReady().then(async () => {
  const requests = [];
  session.defaultSession.webRequest.onBeforeRequest((request, done) => {
    const remote = /^(https?|wss?):/i.test(request.url);
    if (remote) requests.push(request.url);
    done({ cancel: remote });
  });
  const renderer = path.join(root, 'renderer');
  const fixtures = ['ui-api-fixture.js', 'workspace-api-fixture.js'].map(file => fs.readFileSync(path.join(root, 'test', file), 'utf8')).join('\n');
  const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8').replace('<head>',
    '<head><base href="' + pathToFileURL(renderer + path.sep).href + '"><script>' + fixtures + '\n(' + installDemo.toString() + ')();</script>');
  const file = path.join(output, 'demo.html');
  fs.writeFileSync(file, html);
  const win = new BrowserWindow({ width: 1680, height: 1050, frame: false, show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  await win.loadFile(file);
  win.webContents.setZoomFactor(1.25);
  const run = code => win.webContents.executeJavaScript(code);
  const waitFor = expression => run(`new Promise((resolve, reject) => { const end = Date.now() + 12000;
    function test() { if (${expression}) resolve(); else if (Date.now() > end) reject(Error(${JSON.stringify(expression)})); else setTimeout(test, 30); } test();
  })`);
  const screenshots = [];
  async function capture(filename) {
    await run("document.activeElement?.blur(); document.fonts.ready.then(() => Promise.all(document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity).map(a => a.finished.catch(() => {}))))");
    await win.webContents.capturePage();
    await new Promise(resolve => setTimeout(resolve, 200));
    const image = await win.webContents.capturePage();
    assert.deepEqual(image.getSize(), { width: 1680, height: 1050 });
    assert.equal(await run('document.documentElement.scrollWidth > innerWidth'), false);
    const bytes = image.toPNG();
    fs.writeFileSync(path.join(output, filename), bytes);
    screenshots.push({ file: filename, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  await waitFor('providerRoutingLoaded && !restoringActiveRuns');
  await run("applyThemeToDOM('light'); seedReadmeHistory().then(() => refreshHistoryList())");
  await run("document.querySelector('#btnAttach').click(); [...document.querySelectorAll('.composer-menu-item')].find(b => b.textContent.includes('引用对话')).click()");
  await waitFor("document.querySelector('.ref-chat[data-id=\"reading-0\"]')");
  await run("document.querySelector('.ref-chat[data-id=\"reading-0\"]').click()");
  await waitFor("document.querySelectorAll('#ref-turns details').length === 6");
  await run("document.querySelector('[data-scope=selected]').click(); for (const i of [0, 2]) document.querySelector('#ref-turns [data-index=\"' + i + '\"]').click()");
  assert.equal(await run("document.querySelectorAll('#ref-turns input:checked').length"), 2);
  await capture('conversation-reference.png');
  await run("document.querySelector('#ref-cancel').click(); openSettings('storage')");
  await waitFor("document.querySelectorAll('.rstore-body > .rstore-panel .rstore-group').length === 6");
  await capture('storage.png');
  const errors = await run('uiFixture.errors');
  assert.deepEqual(errors, []);
  assert.deepEqual(requests, []);
  fs.writeFileSync(path.join(output, 'capture-evidence.json'), JSON.stringify({
    appVersion: require('../package.json').version, capturedAt: new Date().toISOString(), rendererErrors: errors,
    networkRequests: requests.length, viewport: [1680, 1050], pageZoom: 1.25, screenshots,
  }, null, 2) + '\n');
  console.log(output);
  win.destroy();
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
