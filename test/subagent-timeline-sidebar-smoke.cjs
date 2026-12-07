'use strict';

// Run with Electron. The full Relay renderer and native history service use a
// temporary profile and synthetic document transcripts. No model is started.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createSessionHistoryService, invokeSessionOperation } = require('../src/main/sdk/sdk-session-history');
const { taskFileInstructions } = require('../src/main/tasks/task-file-policy');

const root = path.resolve(__dirname, '..');
const renderer = path.join(root, 'renderer');
const base = path.join(root, '.codex-tmp', 'subagent-timeline-sidebar');
fs.mkdirSync(base, { recursive: true });
const out = fs.mkdtempSync(path.join(base, 'run-'));
app.setPath('userData', path.join(out, 'profile'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('force-device-scale-factor', process.argv.includes('--hidpi') ? '2' : '1');
const agents = [
  { name: 'History', task: '核对目录与版本', result: '目录中的章节与当前版本一致。' },
  { name: 'Layout', task: '核对页面版式', result: '文档标题与页边距均已核对。' },
  { name: 'Evidence', task: '核对文档引用', result: '引用核对完成：两处引文均能定位到来源文档。' },
  { name: 'Media', task: '核对文档插图', result: '图片核对完成：封面与正文中的两张插图均已显示。' },
].map(agent => ({ ...agent, id: 'preview-' + agent.name.toLowerCase() }));
const runScope = { sessionId: '7a410b10-23b9-453c-847e-12243cc3cd0e', cwd: out, configDir: out,
  agentEnvironment: 'native', agentIds: agents.map(agent => agent.id) };
const reviewCommand = 'node scripts/check-citations.mjs --source "资料来源.md" --format markdown --files '
  + Array.from({ length: 24 }, (_, i) => `"章节/第${i + 1}节.md"`).join(' ');
const reviewLog = Array.from({ length: 48 }, (_, i) => `章节 ${i + 1}  已核对引用与页码`).join('\n');
const rawProtocol = '<tool_call><function=Read><parameter=file_path>资料来源.md</parameter></function></tool_call>';
const report = { electron: process.versions.electron, platform: process.platform, checks: [], requests: [], errors: [] };
let win;
const write = () => fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(report, null, 2));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const evaluate = (fn, ...args) => win.webContents.executeJavaScript('(' + fn.toString() + ')(' + args.map(arg => JSON.stringify(arg)).join(',') + ')');
async function until(fn, ...args) {
  const end = Date.now() + 8000;
  do { if (await evaluate(fn, ...args)) return; await pause(40); } while (Date.now() < end);
  throw Error('UI timeout: ' + fn.toString().slice(0, 290));
}
function checked(name, value) { assert.ok(value, name); report.checks.push(name); }
async function capture(name, selector) {
  await pause(250);
  await evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const rect = selector && await evaluate(selector => {
    const { left, top, right, bottom } = document.querySelector(selector).getBoundingClientRect();
    return { x: Math.ceil(left), y: Math.ceil(top), width: Math.floor(right) - Math.ceil(left), height: Math.floor(bottom) - Math.ceil(top) };
  }, selector);
  const image = rect ? await win.webContents.capturePage(rect) : await win.webContents.capturePage();
  fs.writeFileSync(path.join(out, name + '.png'), image.toPNG());
}

function fixtureTranscript(agent) {
  const message = (type, content, i) => ({ type, uuid: agent.id + '-' + i, session_id: runScope.sessionId, message: { role: type, content } });
  const file = agent.name === 'Media' ? '插图清单.md' : '资料来源.md';
  if (agent.name === 'Evidence') {
    const policy = taskFileInstructions('D:/示例项目', 'D:/示例项目/scratch', 'D:/示例项目/outputs');
    return [
      message('user', policy + '\n\n' + agent.task + '，逐项核对正文与附录的页码。', 1),
      message('assistant', [{ type: 'text', text: '先打开资料清单，确认正文两处引文各自对应的来源。 ' + rawProtocol },
        { type: 'tool_use', id: agent.id + '-read', name: 'Read', input: { file_path: file } }], 2),
      message('user', [{ type: 'tool_result', tool_use_id: agent.id + '-read',
        content: '第 2 页 · 排版指南，第 4 节\n第 5 页 · 发布说明，附录 A' }], 3),
      message('assistant', [{ type: 'tool_use', id: agent.id + '-check', name: 'Bash',
        input: { description: '复核各章节的引用页码', command: reviewCommand } }], 4),
      message('user', [{ type: 'tool_result', tool_use_id: agent.id + '-check', content: reviewLog }], 5),
      message('assistant', [{ type: 'text', text: agent.result + '\n\n正文第 2 页对应排版指南第 4 节，第 5 页对应发布说明附录 A。' }], 6),
    ];
  }
  return [
    message('user', agent.task + '，对照预览稿整理核对结果。', 1),
    message('assistant', [{ type: 'text', text: '我会先读取' + file + '，再逐项对照预览稿。' },
      { type: 'tool_use', id: agent.id + '-read', name: 'Read', input: { file_path: file } }], 2),
    message('user', [{ type: 'tool_result', tool_use_id: agent.id + '-read',
      content: file + '，共 2 项。' }], 3),
    message('assistant', [{ type: 'text', text: agent.result }], 4),
  ];
}
function registerHistory() {
  const sdk = {
    listSubagents: async () => runScope.agentIds,
    getSubagentMessages: async (_sessionId, id, { offset, limit }) => {
      const agent = agents.find(row => row.id === id);
      return agent ? fixtureTranscript(agent).slice(offset, offset + limit) : [];
    },
  };
  const service = createSessionHistoryService({ resolveScope: () => runScope,
    execute: (scope, operation, args) => invokeSessionOperation(sdk, scope, operation, args) });
  for (const [name, method] of [['history:subagents', 'listSubagents'], ['history:subagentMessages', 'getSubagentMessages']]) {
    ipcMain.handle(name, async (_event, request) => {
      const response = await service[method](request);
      report.requests.push({ method, runId: request.runId, convId: request.convId, agentId: request.agentId, ok: response.ok });
      return response;
    });
  }
}

function simulateTurn(agents, stage) {
  let sequence = 0;
  const emit = event => handleClaudeEvent({ jobId: uiFixture.runId, ...event });
  const assistant = content => {
    const id = 'document-' + stage + '-' + ++sequence;
    emit({ type: 'assistant', uuid: id, message: { id, role: 'assistant', content } });
  };
  const text = value => assistant([{ type: 'text', text: value }]);
  const complete = agent => emit({ type: 'system', subtype: 'task_notification', task_type: 'local_agent', task_id: agent.id,
    tool_use_id: agent.id + '-call', status: 'completed', summary: agent.result,
    resource_links: agent.name === 'Media' ? [{ uri: '/document-preview/illustrations.md', title: '插图清单' }] : [] });
  if (stage === 'start') {
    assistant(agents.map(a => ({ type: 'tool_use', id: a.id + '-call', name: 'Agent',
      input: { name: a.name, description: a.task, subagent_type: 'general-purpose', prompt: a.task, run_in_background: a.name !== 'Layout' } })));
    for (const a of agents) {
      emit({ type: 'system', subtype: 'task_started', tool_use_id: a.id + '-call', task_id: a.id,
        description: a.task, task_type: 'local_agent', is_backgrounded: a.name !== 'Layout' });
      if (a.name !== 'Layout') {
        emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: a.id + '-call', content: '子任务已启动' }] },
          tool_use_result: { agentId: a.id, isAsync: true, status: 'async_launched' } });
      }
    }
    return;
  }
  if (stage === 'progress') {
    for (let round = 0; round < 8; round++) {
      for (const a of agents) emit({ type: 'system', subtype: 'task_progress', task_id: a.id, tool_use_id: a.id + '-call',
        summary: '已检查第 ' + (round + 1) + ' 页' });
      if (round === 2) text('我在汇总各组核对结果。');
      if (round === 5) {
        assistant([{ type: 'tool_use', name: 'Read', id: 'read-index', input: { file_path: '项目目录.md' } }]);
        emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read-index', content: '共 8 页' }] } });
      }
    }
    return;
  }
  text('目录、版式、引用和插图正在分别核对。');
  complete(agents[0]);
  assistant([{ type: 'tool_use', name: 'Read', id: 'read-preview', input: { file_path: '文档预览.md' } }]);
  emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read-preview', content: '# 文档预览' }] } });
  complete(agents[1]);
  text('目录与版式已核对，继续检查引用和插图。');
  complete(agents[2]); complete(agents[3]);
}

function timeline() {
  const rows = [...document.querySelectorAll('#messages .process-subagent-group')].filter(row => row.getBoundingClientRect().height > 0);
  return rows.map(row => ({ text: row.textContent.trim(),
    names: [...row.querySelectorAll('button.process-subagent-name')].map(node => node.textContent.trim()),
    icons: [...row.querySelectorAll('.process-subagent-icons .subagent-glyph')].map(node => node.outerHTML),
  }));
}
function checkGroups(rows, phase) {
  assert.deepEqual(rows.map(row => row.names), [agents.map(agent => agent.name)], phase + ': one stable group at launch');
  assert.match(rows[0].text, /已完成/);
  assert.equal(rows[0].icons.length, agents.length, phase + ': one icon per Agent in the glyph stack');
  report.checks.push(phase + ': four completed Agents appear once in launch order');
  return rows;
}
async function clickControl(selector, name) {
  const hit = selector => {
    const button = document.querySelector(selector);
    if (!button) return null;
    const rect = button.getBoundingClientRect();
    const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
    if (!button.contains(document.elementFromPoint(x, y)) || button.closest('[inert]')) return null;
    return { x, y };
  };
  let point, previous;
  for (let attempt = 0; attempt < 40 && !point; attempt++) {
    const next = await evaluate(hit, selector);
    if (next && previous && next.x === previous.x && next.y === previous.y) point = next;
    previous = next;
    if (!point) await pause(50);
  }
  if (!point) {
    const diag = await evaluate(sel => {
      const el = document.querySelector(sel);
      if (!el) return 'Missing: ' + sel;
      const rect = el.getBoundingClientRect(), target = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      const clips = [];
      for (let parent = el.parentElement; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent), box = parent.getBoundingClientRect();
        if (style.contentVisibility !== 'visible' || style.overflowY !== 'visible')
          clips.push([parent.className, style.overflowY, style.contentVisibility, Math.round(box.bottom)]);
      }
      return { rect: rect.toJSON(), hit: target?.className, open: el.closest('details')?.open, clips };
    }, selector);
    assert.fail(name + ' must be directly clickable: ' + JSON.stringify(diag));
  }
  win.webContents.sendInputEvent({ type: 'mouseMove', ...point });
  win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point });
  win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
}
async function openAgent(agent) {
  const selector = '#messages .process-subagent-name[aria-label="查看 ' + agent.name + ' 的工作记录"]';
  if (await evaluate(s => document.querySelector(s)?.closest('.process-subagent-more')?.open === false, selector)) {
    await clickControl('#messages .process-subagent-more > summary', '另外 2 个');
  }
  await clickControl(selector, agent.name);
  await until((name, content) => {
    const pane = document.getElementById('workspaceSubagent');
    return pane?.getBoundingClientRect().width > 0 && pane.textContent.includes(name) && pane.textContent.includes(content);
  }, agent.name, agent.result);
  checked('right sidebar opened ' + agent.name + ' by the original turn identity',
    report.requests.some(request => request.method === 'getSubagentMessages' && request.ok && request.agentId === agent.id
      && request.convId === runScope.conversationId && request.runId === runScope.runId));
  checked('right sidebar and timeline use the same icon for ' + agent.name, await evaluate(name => {
    const button = [...messagesEl.querySelectorAll('.process-subagent-name')].findLast(node => node.textContent.trim() === name);
    const row = button.closest('.process-subagent-group');
    const icon = row.querySelectorAll('.subagent-glyph')[Number(button.dataset.agentIndex)];
    return !!icon && icon.outerHTML === $('workspaceSubagent').querySelector('.subagent-history-heading .subagent-glyph')?.outerHTML;
  }, agent.name));
}

async function run() {
  await app.whenReady();
  registerHistory();
  session.defaultSession.webRequest.onBeforeRequest((request, next) => next({ cancel: /^(?:https?|wss?):/i.test(request.url) }));
  const preload = path.join(out, 'preload.cjs');
  fs.writeFileSync(preload, `const {contextBridge,ipcRenderer}=require('electron');
    contextBridge.exposeInMainWorld('fixtureHistory', {
      listSubagents: request=>ipcRenderer.invoke('history:subagents',request),
      getSubagentMessages: request=>ipcRenderer.invoke('history:subagentMessages',request)
    });`);
  const fixture = ['ui-api-fixture.js', 'workspace-api-fixture.js'].map(name => fs.readFileSync(path.join(__dirname, name), 'utf8')).join('\n');
  const routeFixture = () => {
    uiFixture.taskActions = [];
    window.api = new Proxy(window.api, { get(api, key) {
      if (key === 'sessionHistory') return window.fixtureHistory;
      if (['stopClaudeTask', 'backgroundClaudeTask', 'openClaudeTaskResource'].includes(key)) return async args => {
        uiFixture.taskActions.push({ key, ...args }); return { ok: true };
      };
      return api[key];
    } });
  };
  const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8')
    .replace('<head>', '<head><base href="' + pathToFileURL(renderer + path.sep).href + '"><script>' + fixture
      + '\n(' + routeFixture.toString() + ')();</script>');
  const page = path.join(out, 'fixture.html');
  fs.writeFileSync(page, html);
  win = new BrowserWindow({ width: 1216, height: 790, show: false, titleBarStyle: 'hidden',
    titleBarOverlay: { height: 35, color: '#fafafa', symbolColor: '#424249' },
    webPreferences: { preload, nodeIntegration: false, sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  await win.loadFile(page);
  win.showInactive();
  await until(() => providerRoutingLoaded && !restoringTaskLifecycle);
  await evaluate(async () => {
    inputEl.value = '请核对文档预览的目录、版式、引用和插图。'; await send();
  });
  await until(() => runs.size === 1);
  Object.assign(runScope, await evaluate(() => ({ conversationId: currentConv.id, runId: uiFixture.runId })));
  await evaluate(simulateTurn, agents, 'start');
  const controls = '#messages .process-subagent-actions';
  await until(() => !!messagesEl.querySelector('.process-subagent-actions'));
  await evaluate(() => { uiFixture.agentRow = messagesEl.querySelector('.process-subagent-group'); });
  await evaluate(simulateTurn, agents, 'progress');
  await until(() => messagesEl.querySelector('.process-subagent-name')?.title.includes('第 8 页'));
  checked('32 interleaved progress reports update the original group and show the current per-Agent detail', await evaluate(() =>
    messagesEl.querySelectorAll('.process-subagent-group').length === 1 && uiFixture.agentRow === messagesEl.querySelector('.process-subagent-group') &&
    [...uiFixture.agentRow.querySelectorAll('.process-subagent-name')].every(link => link.getAttribute('aria-description').includes('第 8 页'))));
  await capture('running-timeline', '#messages .process-stream.has-subagents');
  await clickControl(controls + ' > summary', 'running Agent menu');
  await clickControl(controls + ' [data-agent-controls="1"] .process-task-background', 'background Layout');
  await until(() => uiFixture.taskActions.length === 1);
  if (!await evaluate(sel => document.querySelector(sel).open, controls)) await clickControl(controls + ' > summary', 'running Agent menu');
  await clickControl(controls + ' [data-agent-controls="3"] .process-task-stop', 'stop Media');
  await until(() => uiFixture.taskActions.length === 2);
  const actions = await evaluate(() => uiFixture.taskActions);
  checked('group menu preserves background and stop routing to their respective agents', actions[0].key === 'backgroundClaudeTask'
    && actions[0].toolUseId === agents[1].id + '-call' && actions[1].key === 'stopClaudeTask' && actions[1].taskId === agents[3].id
    && actions.every(action => action.jobId === runScope.runId && action.convId === runScope.conversationId));
  await evaluate(simulateTurn, agents, 'complete');
  await until(() => [...messagesEl.querySelectorAll('.process-subagent-status')].some(el => el.textContent === '已完成'));
  const live = checkGroups(await evaluate(timeline), 'live');
  await until(() => messagesEl.innerText.includes('文档预览.md') && messagesEl.innerText.includes('继续检查引用和插图'));
  report.checks.push('parent document read and commentary visible alongside live rows');
  await evaluate(() => {
    const emit = event => handleClaudeEvent({ jobId: uiFixture.runId, ...event });
    const answer = '文档预览已核对完成。目录与版式正确，两处引用和两张插图均可正常打开。';
    emit({ type: 'assistant', message: { id: 'preview-final', role: 'assistant', content: [{ type: 'text', text: answer }] } });
    const result = { type: 'result', subtype: 'success', result: answer, is_error: false };
    emit(result); emit({ type: 'job-done', exitCode: 0, finalResult: result });
  });
  await until(() => runs.size === 0);
  await evaluate(async id => { startNewConv(); await loadConversation(id, null, { forceReload: true }); }, runScope.conversationId);
  checked('reopened Agent history keeps the answer visible and mounts details on request', await evaluate(() => {
    const process = messagesEl.querySelector('.process-stream.has-subagents');
    return process?.classList.contains('is-collapsed') && !process.querySelector('.process-item')
      && messagesEl.innerText.includes('文档预览已核对完成');
  }));
  await evaluate(() => messagesEl.querySelector('.process-stream.has-subagents .process-summary').click());
  await until(() => !!messagesEl.querySelector('.process-subagent-group'));
  const saved = checkGroups(await evaluate(timeline), 'reload');
  assert.deepEqual(saved.map(group => group.icons), live.map(group => group.icons), 'same icons after reopening chat');
  report.checks.push('identical Agent icons after reopening chat');
  await capture('timeline');
  await openAgent(agents[2]);
  report.header = await evaluate(() => {
    const pane = $('workspaceSubagent');
    const heading = pane.querySelector('.subagent-history-heading');
    const glyph = heading.querySelector('.subagent-history-mark .subagent-glyph');
    const icon = glyph.getBoundingClientRect(), name = heading.querySelector('h2').getBoundingClientRect();
    const status = heading.querySelector('[role=status]').getBoundingClientRect();
    return { height: heading.getBoundingClientRect().height, iconWidth: icon.width, svgWidth: glyph.querySelector('svg').getBoundingClientRect().width,
      titleBesideIcon: name.top < icon.bottom && name.bottom > icon.top, statusBesideTitle: status.top < name.bottom && status.bottom > name.top };
  });
  const header = report.header;
  checked('the agent name, small identifying glyph and status share a compact header', header.height > 0 && header.height <= 64
    && header.iconWidth >= 12 && header.iconWidth <= 24 && header.svgWidth >= header.iconWidth - 1 && header.titleBesideIcon && header.statusBesideTitle);
  await until(() => {
    const pane = $('workspaceSubagent').getBoundingClientRect(), chat = messagesEl.getBoundingClientRect();
    return pane.x >= chat.right - 2 && pane.width > 200 && chat.width > 300;
  });
  report.checks.push('sidebar and original conversation are simultaneously visible');
  const workspaceSource = '#workspaceSubagent .subagent-record-source[data-kind="workspace"]';
  const protocolSource = '#workspaceSubagent .subagent-record-source[data-kind="protocol"]';
  checked('the task, agent response and genuine calls stay visible while the workspace preamble and protocol text start folded', await evaluate((workspace, protocol) => {
    const pane = $('workspaceSubagent'), policy = document.querySelector(workspace), raw = document.querySelector(protocol);
    return policy && raw && !policy.open && !raw.open && !pane.innerText.includes('[Relay 文件位置]')
      && !pane.innerText.includes('<tool_call>') && pane.innerText.includes('逐项核对正文与附录的页码')
      && pane.innerText.includes('先打开资料清单') && pane.innerText.includes('附录 A')
      && pane.querySelectorAll('.subagent-history-tool').length === 2;
  }, workspaceSource, protocolSource));
  await evaluate(selector => document.querySelector(selector + ' > summary').focus(), protocolSource);
  const enter = () => {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
    win.webContents.sendInputEvent({ type: 'char', keyCode: 'Enter' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
  };
  enter();
  await until(selector => document.querySelector(selector).open, protocolSource);
  checked('keyboard disclosure exposes the exact inert source alongside the two actual tools', await evaluate((selector, raw) => {
    const disclosure = document.querySelector(selector);
    return disclosure.querySelector('pre').textContent === raw && !disclosure.querySelector('tool_call, [data-tool-use-id], a')
      && document.activeElement === disclosure.querySelector('summary');
  }, protocolSource, rawProtocol));
  enter();
  await until(selector => !document.querySelector(selector).open, protocolSource);
  const readDisclosure = '#workspaceSubagent .subagent-history-tool[data-tool-use-id="preview-evidence-read"]';
  await clickControl(readDisclosure + ' > summary', '展开 Read');
  await until(selector => !!document.querySelector(selector)?.open, readDisclosure);
  checked('one expanded Read shows its input and matching result together', await evaluate(selector => {
    const pane = $('workspaceSubagent'), tool = pane.querySelector(selector);
    const argument = tool.querySelector('[data-section=input] dl > div');
    return pane.querySelectorAll('.subagent-history-tool').length === 2 && tool.open &&
      argument?.querySelector('dt')?.innerText === 'file_path' &&
      argument.querySelector('dd')?.innerText === '资料来源.md' &&
      tool.querySelector('[data-section=result] pre').innerText.includes('发布说明，附录 A');
  }, readDisclosure));
  win.webContents.sendInputEvent({type:'mouseMove',x:3,y:36});
  await capture('evidence-sidebar');
  await capture('evidence-sidebar-light', '#workspacePanel');
  await clickControl('#workspaceMaximize', '放大工作记录');
  await until(() => $('workspaceMaximize').getAttribute('aria-pressed') === 'true'
    && $('workspaceSubagent').querySelector('.subagent-history-messages').getBoundingClientRect().width > 500);
  checked('maximized reading keeps a single centered text column and the same expanded call', await evaluate(selector => {
    const pane = $('workspaceSubagent'), body = pane.querySelector('.subagent-history-body').getBoundingClientRect();
    const text = pane.querySelector('.subagent-history-messages').getBoundingClientRect();
    return pane.querySelector(selector).open && text.width > 500 && text.width <= 760
      && Math.abs(text.left + text.right - body.left - body.right) < 30;
  }, readDisclosure));
  win.webContents.sendInputEvent({type:'mouseMove',x:3,y:36});
  await capture('evidence-reading-light', '#workspacePanel');
  await clickControl('#workspaceMaximize', '恢复侧栏');
  await until(() => $('workspaceMaximize').getAttribute('aria-pressed') === 'false');
  await openAgent(agents[3]);
  checked('switching names replaces exactly the selected transcript', await evaluate((previous, selected) => {
    const text = $('workspaceSubagent').innerText;
    return text.includes(selected) && !text.includes(previous);
  }, agents[2].result, agents[3].result));
  await capture('media-sidebar');
  await openAgent(agents[2]);
  await clickControl('#messages .process-subagent-more > summary', '另外 2 个');
  await openAgent(agents[3]);
  report.checks.push('fourth Agent from the overflow menu opens its own native transcript');
  checked('selecting an Agent closes the overflow menu', await evaluate(() => !messagesEl.querySelector('.process-subagent-more[open]')));
  await clickControl(controls + ' > summary', 'completed Agent menu');
  await clickControl(controls + ' .process-task-resource', 'open Media deliverable');
  await until(() => uiFixture.taskActions.length === 3);
  const resource = await evaluate(() => uiFixture.taskActions.at(-1));
  checked('completed group retains the resource action with its owner and URI', resource.key === 'openClaudeTaskResource'
    && resource.taskId === agents[3].id && resource.uri === '/document-preview/illustrations.md'
    && resource.jobId === runScope.runId && resource.convId === runScope.conversationId);
  await openAgent(agents[2]);
  await clickControl(readDisclosure + ' > summary', '展开右栏工具记录');
  await until(selector => !!document.querySelector(selector)?.open, readDisclosure);
  await evaluate(() => {
    applyThemeToDOM('dark');
    const handle = $('workspaceResizeHandle');
    handle.focus();
    handle.dispatchEvent(new KeyboardEvent('keydown', {key:'Home', bubbles:true}));
  });
  await until(() => relayWorkspacePanel.getState().width === relayWorkspacePanel.getState().min);
  win.webContents.sendInputEvent({type:'mouseMove',x:3,y:36});
  checked('minimum-width dark sidebar keeps the tool, prompt and result readable', await evaluate((selector, answer) => {
    const pane = $('workspaceSubagent'), tool = pane.querySelector(selector), body = pane.querySelector('.subagent-history-body');
    return document.documentElement.dataset.theme === 'dark' && tool.open && body.scrollWidth <= body.clientWidth + 1 &&
      pane.getBoundingClientRect().width >= 298 && pane.innerText.includes(answer) &&
      tool.querySelector('[data-section=result] pre').getBoundingClientRect().width > 100;
  }, readDisclosure, agents[2].result));
  await capture('evidence-sidebar-dark', '#workspacePanel');
  const checkDisclosure = '#workspaceSubagent .subagent-history-tool[data-tool-use-id="preview-evidence-check"]';
  await clickControl(checkDisclosure + ' > summary', '展开长命令');
  await until(selector => document.querySelector(selector).open, checkDisclosure);
  checked('long commands and output stay inside the narrow panel and preserve their original text', await evaluate((selector, command, output) => {
    const pane = $('workspaceSubagent'), body = pane.querySelector('.subagent-history-body');
    const tool = pane.querySelector(selector);
    const args = tool.querySelector('[data-section=input] pre'), result = tool.querySelector('[data-section=result] pre');
    return JSON.parse(args.textContent).command === command && result.textContent === output
      && body.scrollWidth <= body.clientWidth + 1 && tool.getBoundingClientRect().right <= body.getBoundingClientRect().right + 1
      && result.getBoundingClientRect().height <= body.clientHeight;
  }, checkDisclosure, reviewCommand, reviewLog));
  report.errors = await evaluate(() => uiFixture.errors);
  assert.deepEqual(report.errors, []);
}
const deadline = setTimeout(() => { report.errors.push('Timed out'); write(); app.exit(1); }, 60000);
run().then(() => { report.ok = true; }).catch(async error => {
  console.error(error.message);
  report.errors.push(error.stack || String(error));
  if (win && !win.isDestroyed()) {
    try { report.rows = await evaluate(timeline); report.visible = await evaluate(() => document.body.innerText.slice(-3500)); } catch {}
  }
}).finally(() => { clearTimeout(deadline); write(); console.log('Subagent timeline smoke ' + (report.ok ? 'passed' : 'failed') + ': ' + out); win?.destroy(); app.exit(report.ok ? 0 : 1); });
