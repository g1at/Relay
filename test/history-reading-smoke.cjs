'use strict';
// Exercise the real renderer and history store over Electron IPC. Other desktop
// services use the offline UI fixture. Supply an isolated, single-chat history
// directory to repeat the same measurements on a previously captured transcript.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
const option = name => process.argv.find(arg => arg.startsWith('--' + name + '='))?.split('=').slice(1).join('=');
const baseline = option('baseline');
const source = baseline ? path.resolve(baseline) : root;
const fixture = option('history-fixture');
const renderer = path.join(source, 'renderer');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-reading-test-'));
app.setPath('userData', path.join(dir, 'profile'));
app.commandLine.appendSwitch('disable-gpu');
const { createHistoryStore } = require(path.join(source, 'src/main/app/history-store'));
const { registerHistoryIpc } = require(path.join(source, 'src/main/app/history-ipc'));
const store = createHistoryStore({ getUserDataDir: () => dir });
const historyDir = store.getHistoryDir();
const smallId = 'short-reading-test';
let id = 'long-reading-test';
if (fixture) {
  const entries = fs.readdirSync(fixture).filter(name => name.endsWith('.json') && name !== 'index.json');
  assert.equal(entries.length, 1, 'pass a single isolated conversation');
  const name = entries[0]; id = path.basename(name, '.json');
  fs.copyFileSync(path.join(fixture, name), path.join(historyDir, name));
  if (fs.existsSync(path.join(fixture, name + '.parts'))) {
    fs.cpSync(path.join(fixture, name + '.parts'), path.join(historyDir, name + '.parts'), { recursive: true });
  }
} else {
  const turns = Array.from({ length: 72 }, (_, i) => ({
    runId: 'reading-' + i, ts: new Date(1730000000000 + i * 1000).toISOString(),
    user: 'Question ' + i, assistant: ('## Section ' + i + '\n\nA paragraph of evidence.\n\n').repeat(8), status: 'complete',
  }));
  store.persistConversationRecord({ id, title: 'Reading', model: 'opus', turns });
}
store.persistConversationRecord({ id: smallId, title: 'Other conversation', model: 'opus', turns: [
  { runId: 'other', user: 'Other question', assistant: 'Other answer', ts: '2024-10-01T00:00:00Z' },
] });
registerHistoryIpc({ ipcMain, history: store, projects: { projectConversation: record => record },
  isMiniChatActive: () => false, preparePresentation: record => record });

async function measure(chatId) {
  const paint = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  const started = performance.now();
  if (!await loadConversation(chatId)) throw Error('open failed');
  const loaded = performance.now() - started;
  await paint();
  return { openMs: Math.round(performance.now() - started), loadMs: Math.round(loaded),
    turns: currentConv.turns.length, mounted: messagesEl.querySelectorAll('[data-turn-anchor]').length,
    nodes: messagesEl.querySelectorAll('*').length };
}

async function checkNavigation(chatId, otherId) {
  const paint = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  const message = index => messagesEl.querySelector('.message.user[data-turn="' + index + '"]');
  const offset = node => node.getBoundingClientRect().top - messagesEl.getBoundingClientRect().top;
  const check = (value, name) => { if (!value) throw Error(name); };
  await loadConversation(chatId, { turnIndex: 19, side: 'user' }); await paint();
  const target = message(19);
  check(target?.classList.contains('search-hit'), 'search jump to turn 20');
  stopFollowingMessages();
  const top = messagesEl.scrollTop + offset(target) - 12;
  messagesEl.scrollTo({ top, behavior: 'instant' }); await paint();
  const before = offset(target);
  await loadConversation(otherId); await paint();
  check(currentConv.id === otherId && !message(19), 'previous transcript hidden in B');
  const bookmark = window.relayHistoryReading?.getBookmark(chatId);
  await loadConversation(chatId); await paint();
  const restored = message(19);
  check(restored && Math.abs(offset(restored) - before) <= 4, 'reading position restored in A ' +
    JSON.stringify({ before, after: restored && offset(restored), mark: bookmark?.turnIndex, markOffset: bookmark?.offset,
      followed: stickToBottom, start: currentConv.historyPage?.start }));
  await loadConversation(otherId); await loadConversation(chatId, { turnIndex: 0, side: 'user' }); await paint();
  check(message(0)?.classList.contains('search-hit'), 'explicit search overrides bookmark');
  const first = message(0);
  const gap = messagesEl.querySelector('.history-page-gap');
  const oldCount = messagesEl.querySelectorAll('[data-turn-anchor]').length;
  gap.click();
  const until = async condition => {
    for (let n = 0; n < 240; n++) { if (condition()) return; await paint(); }
    throw Error('waiting for history page');
  };
  await until(() => messagesEl.querySelectorAll('[data-turn-anchor]').length > oldCount);
  const anchors = [...messagesEl.querySelectorAll('[data-turn-anchor]')].map(el => Number(el.dataset.turnAnchor));
  check(anchors.every((value, index) => !index || value > anchors[index - 1]), 'paged rows in chronological order');
  check(first === message(0), 'paging retains message nodes and selection');
  uiFixture.holdHistoryPage = true;
  messagesEl.querySelector('.history-page-gap').click();
  await until(() => !!uiFixture.releaseHistoryPage);
  await loadConversation(otherId);
  uiFixture.releaseHistoryPage(); await paint();
  check(currentConv.id === otherId && messagesEl.querySelectorAll('[data-turn-anchor]').length === 1, 'late page cannot replace B');
}

async function checkBackgroundStream(chatId, otherId) {
  const paint = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  await loadConversation(chatId);
  const result = await send({ explicit: true, prompt: 'Synthetic live reading test' });
  if (!result.ok) throw Error('Unable to append to paged chat: ' + result.error);
  const jobId = uiFixture.runId;
  await loadConversation(chatId, { turnIndex: 19, side: 'user' }); await paint();
  const target = () => messagesEl.querySelector('.message.user[data-turn="19"]');
  const position = () => target().getBoundingClientRect().top - messagesEl.getBoundingClientRect().top;
  const before = position();
  await loadConversation(otherId); await paint();
  const emit = event => uiFixture.emit('onEvent', { jobId, type: 'stream_event', event });
  emit({ type: 'message_start', message: { id: 'reading-stream' } });
  emit({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  emit({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Reading test live progress' } });
  if (messagesEl.textContent.includes('Reading test live progress')) throw Error('live output crossed conversations');
  await loadConversation(chatId); await paint();
  if (stickToBottom || Math.abs(position() - before) > 4) throw Error('background stream stole the reading position');
  if (!messagesEl.textContent.includes('Reading test live progress')) throw Error('live progress missing after return');
}

async function main() {
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest((details, next) => next({ cancel: /^(https?|wss?):/i.test(details.url) }));
  const bridge = ['ui-api-fixture.js', 'workspace-api-fixture.js'].map(file => fs.readFileSync(path.join(root, 'test', file), 'utf8')).join('\n');
  fs.writeFileSync(path.join(dir, 'preload.js'), `const { contextBridge, ipcRenderer } = require('electron');
    contextBridge.exposeInMainWorld('testReading', {
      load: (id, options) => options ? ipcRenderer.invoke('history:loadPage', id, options) : ipcRenderer.invoke('history:load', id),
      append: delta => ipcRenderer.invoke('history:saveDelta', delta) });`);
  const overrides = `{const api = window.api, history = api.history;
    const reading = new Proxy(history, { get(target, key) {
      if (key === 'supportsPaging') return ${!baseline};
      if (key === 'supportsDelta') return true;
      if (key === 'saveDelta') return changes => testReading.append(changes);
      if (key === 'load') return id => testReading.load(id);
      if (key === 'loadPage') return async (id, options) => {
        const response = await testReading.load(id, options);
        if (options.start !== undefined && uiFixture.holdHistoryPage) {
          uiFixture.holdHistoryPage = false;
          await new Promise(resolve => { uiFixture.releaseHistoryPage = resolve; });
        }
        return response;
      };
      return target[key];
    } });
    window.api = new Proxy(api, {get: (target,key) => key === 'history' ? reading : target[key]});}`;
  const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8').replace('<head>',
    '<head><base href="' + pathToFileURL(renderer + path.sep).href + '"><script>' + bridge + '\n' + overrides + '</script>');
  const page = path.join(dir, 'index.html'); fs.writeFileSync(page, html);
  const win = new BrowserWindow({ show: false, width: 1200, height: 880,
    webPreferences: { preload: path.join(dir, 'preload.js'), backgroundThrottling: false } });
  const evaluate = (fn, ...args) => win.webContents.executeJavaScript('(' + fn.toString() + ')(' + args.map(i => JSON.stringify(i)).join(',') + ')');
  await win.loadFile(page);
  win.showInactive();
  await evaluate(async () => {
    await document.fonts.ready;
    while (!providerRoutingLoaded || restoringTaskLifecycle) await new Promise(r => setTimeout(r, 16));
  });
  const result = await evaluate(measure, id);
  assert.equal(result.turns, 72);
  await evaluate(measure, smallId);
  const warm = await evaluate(measure, id);
  if (!baseline) {
    assert.ok(result.mounted < result.turns, 'bounded first paint');
    await evaluate(checkNavigation, id, smallId);
    if (!fixture) await evaluate(checkBackgroundStream, id, smallId);
  }
  console.log(JSON.stringify({ ...result, reopenMs: warm.openMs, reopenLoadMs: warm.loadMs, navigationChecked: !baseline }));
  win.destroy();
}
const timer = setTimeout(() => { console.error('reading test timed out'); app.exit(1); }, 110000);
main().then(() => { clearTimeout(timer); app.exit(0); }, error => { console.error(error); app.exit(1); });
app.on('quit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
