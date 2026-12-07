'use strict';
// Run with Electron. The real composer, IME events and Markdown/file renderer
// use a temporary profile, an in-memory history and no provider connection.
const { app, BrowserWindow, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '..'), renderer = path.join(root, 'renderer');
const base = path.join(root, '.codex-tmp', 'input-flash-validation');
fs.mkdirSync(base, { recursive: true });
const out = fs.mkdtempSync(path.join(base, 'run-'));
app.setPath('userData', path.join(out, 'profile'));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const report = { phases: [] };
let win;
const evaluate = (fn, ...args) => win.webContents.executeJavaScript(
  '(' + fn.toString() + ')(' + args.map(arg => JSON.stringify(arg)).join(',') + ')');
const save = () => fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(report, null, 2));
const timeout = setTimeout(() => { save(); app.exit(1); }, 60000);

async function loadConversationFixture() {
  await document.fonts.ready;
  const id = 'typing-fixture', ts = '2026-10-15T00:00:00Z';
  const turns = Array.from({ length: 72 }, (_, index) => ({
    ts, runId: 'turn-' + index, user: '核对第 ' + index + ' 组文档', status: 'complete',
    assistant: '## 核对结果\n\n- 已确认目录和索引\n- 已核对各章节与附录\n- 已复核引用与页码\n\n**交付入口**\n\n文档清单已更新。',
  }));
  const final = turns.at(-1);
  final.deliverables = { version: 1, conversationId: id, runId: final.runId, turnTs: ts, status: 'complete', complete: true,
    items: Array.from({ length: 18 }, (_, i) => ({ id: 'file-' + i, path: 'D:/fixture/核对文档-' + i + '.md', name: '核对文档-' + i + '.md' })) };
  await window.api.history.save({ id, title: '文档核对', mode: 'plain', model: 'opus', turns });
  await loadConversation(id);
  document.getElementById('input').focus();
}

function beginProbe() {
  const input = document.getElementById('input'), messages = document.getElementById('messages');
  const answer = [...messages.querySelectorAll('.message.assistant .body')].at(-1);
  const card = messages.querySelector('.turn-deliverables');
  if (!card || !answer) throw Error('missing final response and file group');
  const measure = () => ({ viewport: messages.clientHeight, top: messages.scrollTop, fileY: card.getBoundingClientRect().y });
  const baseline = measure(), reads = [], inputTypes = [];
  let changes = 0;
  const observer = new MutationObserver(records => { changes += records.length; });
  observer.observe(messages, { subtree: true, childList: true, characterData: true });
  const observeInput = e => inputTypes.push(e.inputType);
  input.addEventListener('input', observeInput);
  // Sample the scrollport precisely when Chromium has laid out the textarea
  // to measure its content. A second resize within the same frame otherwise
  // hides the intermediate height from ResizeObserver and screenshots.
  const nativeScrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight').get;
  Object.defineProperty(input, 'scrollHeight', { configurable: true, get() {
    const height = nativeScrollHeight.call(this);
    reads.push(measure());
    return height;
  } });
  window.finishTypingProbe = () => {
    const last = measure();
    observer.disconnect(); delete input.scrollHeight;
    input.removeEventListener('input', observeInput);
    const span = prop => {
      const values = [baseline[prop], last[prop], ...reads.map(x => x[prop])];
      return Math.max(...values) - Math.min(...values);
    };
    return { originalNodes: card.isConnected && answer.isConnected, changes, reads: reads.length, inputTypes,
      viewportRange: span('viewport'), scrollRange: span('top'), fileRange: span('fileY'),
      start: baseline, end: last, draftHeight: input.clientHeight };
  };
  // Capture the answer column, excluding the animated scroll/index controls
  // in the gutters and any composer overlay at the bottom edge.
  const viewport = messages.getBoundingClientRect(), column = card.getBoundingClientRect();
  const x = Math.ceil(Math.max(viewport.left, column.left) + 8), y = Math.ceil(viewport.top + 16);
  return { x, y, width: Math.floor(Math.min(viewport.right, column.right) - x - 12),
    height: Math.floor(viewport.height - 64) };
}

async function phase(name, produce) {
  await wait(250);
  const crop = await evaluate(beginProbe);
  const capture = () => win.webContents.capturePage(crop);
  const original = await capture();
  await produce();
  await wait(180);
  const final = await capture();
  const pixelsStable = original.toBitmap().equals(final.toBitmap());
  if (!pixelsStable) {
    for (const [label, img] of [['before', original], ['after', final]]) {
      fs.writeFileSync(path.join(out, name + '-' + label + '.png'), img.toPNG());
    }
  }
  const result = { name, ...await evaluate(() => finishTypingProbe()), pixelsStable };
  report.phases.push(result); save();
}

app.whenReady().then(async () => {
  const ses = session.defaultSession;
  ses.webRequest.onBeforeRequest((details, done) => done({ cancel: /^https?:/i.test(details.url) }));
  const bridge = ['ui-api-fixture.js', 'workspace-api-fixture.js'].map(name => fs.readFileSync(path.join(root, 'test', name), 'utf8')).join('\n');
  const page = path.join(out, 'fixture.html');
  const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8').replace('<head>',
    '<head><base href="' + pathToFileURL(renderer + path.sep).href + '"><script>' + bridge + '</script>');
  fs.writeFileSync(page, html);
  win = new BrowserWindow({ width: 1200, height: 880, show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  await win.loadFile(page); win.showInactive();
  await evaluate(() => new Promise(resolve => { const tick = () => providerRoutingLoaded && !restoringTaskLifecycle ? resolve() : setTimeout(tick, 20); tick(); }));
  await evaluate(loadConversationFixture);
  win.webContents.debugger.attach('1.3');
  await win.webContents.insertText('请帮我核对文档。\n这是第二行草稿。\n这是第三行草稿。\n请再核对一遍：');
  await evaluate(() => scrollToBottom(true));
  await wait(450);
  await phase('multiline ordinary typing', async () => {
    for (const letter of 'abcdef') { await win.webContents.insertText(letter); await wait(30); }
  });
  await phase('multiline Chinese composition', async () => {
    for (const text of ['z', 'zh', 'zho', 'zhon', 'zhong']) {
      await win.webContents.debugger.sendCommand('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
      await wait(30);
    }
    await win.webContents.debugger.sendCommand('Input.insertText', { text: '中' });
  });
  const point = await evaluate(() => {
    const r = document.getElementById('messages').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  });
  win.webContents.sendInputEvent({ type: 'mouseMove', ...point });
  win.webContents.sendInputEvent({ type: 'mouseWheel', ...point, deltaX: 0, deltaY: 550, canScroll: true });
  await wait(450);
  assert.ok(await evaluate(() => !stickToBottom && messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight > 300),
    'the user has scrolled up before continuing their draft');
  await phase('reading earlier messages', async () => { await win.webContents.insertText('，请继续。'); });
  await evaluate(() => scrollToBottom(true));
  await evaluate(() => document.getElementById('input').select());
  await win.webContents.insertText('第一行。');
  const height = () => evaluate(() => {
    const input = document.getElementById('input');
    return { box: input.clientHeight, full: input.scrollHeight, scroll: getComputedStyle(input).overflowY };
  });
  const one = await height();
  await win.webContents.insertText('\n第二行。');
  const two = await height();
  const atBottom = async () => {
    await wait(220);
    return evaluate(() => stickToBottom && messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 2);
  };
  await win.webContents.insertText('\n行内换行的长段落。'.repeat(9));
  const underCap = await height();
  assert.ok(underCap.box < 280 && underCap.full === underCap.box && await atBottom(),
    'the conversation follows the bottom below the height limit');
  await win.webContents.insertText('\n行内换行的长段落。'.repeat(3));
  const capped = await height();
  assert.ok(one.box < two.box && two.box < capped.box, 'additional draft lines grow the textarea');
  assert.ok(capped.box === 280 && capped.full > capped.box && capped.scroll === 'auto' && await atBottom(),
    'above the limit only the draft scrolls and the conversation stays at the bottom');
  await evaluate(() => document.getElementById('input').select());
  await win.webContents.insertText('短草稿。');
  assert.equal((await height()).box, one.box, 'replacing a long draft restores the original input height');
  await win.webContents.insertText('检查窗口自动换行。'.repeat(18));
  const wide = await height();
  win.setSize(830, 880);
  await wait(300);
  const narrow = await height();
  assert.ok(wide.box < narrow.box, 'draft wraps to new lines when the viewport narrows');
  win.setSize(1200, 880);
  await wait(300);
  assert.equal((await height()).box, wide.box, 'widening restores the original wrapped height');
  await evaluate(() => document.getElementById('input').select());
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' });
  await wait(180);
  assert.equal(await evaluate(() => document.getElementById('input').value), '', 'deletion clears the draft');
  const cleared = await height();
  assert.equal(cleared.box, one.box, 'clearing a draft restores one line');
  report.sizes = { one, two, underCap, capped, wide, narrow, cleared };
  report.errors = await evaluate(() => uiFixture.errors);
  assert.equal(report.errors.length, 0);
  for (const p of report.phases) {
    assert.ok(p.inputTypes.length > 0, p.name + ': input event');
    assert.equal(p.originalNodes, true, p.name + ': the conversation stays mounted');
    assert.equal(p.changes, 0, p.name + ': no response DOM rewrite');
    assert.ok(p.viewportRange <= 1 && p.scrollRange <= 1 && p.fileRange <= 1, p.name + ': stable geometry ' + JSON.stringify(p));
    assert.equal(p.pixelsStable, true, p.name + ': stable rendered conversation');
  }
  assert.ok(report.phases[1].inputTypes.includes('insertCompositionText'));
  report.ok = true;
}).catch(e => { report.error = e.message; console.error(e.message); }).finally(() => {
  clearTimeout(timeout); save(); console.log(out); app.exit(report.ok ? 0 : 1);
});
