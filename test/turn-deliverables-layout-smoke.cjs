'use strict';
// Native Chromium integration with Relay's actual grid, scrolling conversation,
// answer columns, file links, and turn controllers. Uses synthetic content only.
const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const output = path.join(root, '.codex-tmp/delivery-ui-fix-2026-10-15');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', path.join(output, 'layout-profile'));
app.commandLine.appendSwitch('disable-gpu');
const report = { checks: [], errors: [], externalRequests: 0, geometry: {} }; let win;
const sources = ['app.js', 'styles.css', 'session-actions.css', 'workspace-panel.css', 'workspace-file-types.js', 'delivery-link-rows.js', 'local-file-links.js', 'local-file-links.css', 'turn-deliverables.js', 'turn-deliverables.css'];
const hashes = () => Object.fromEntries(sources.map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'renderer', file))).digest('hex')]));
const save = () => fs.writeFileSync(path.join(output, 'layout-result.json'), JSON.stringify(report, null, 2));
const timeout = setTimeout(() => { report.errors.push('native layout test timed out'); save(); app.exit(1); }, 60000);
const evaluate = code => win.webContents.executeJavaScript(code);
const act = code => evaluate('(()=>{' + code + '\n})()');
const settle = () => new Promise(resolve => setTimeout(resolve, 220));
async function check(name, expression) { const ok = !!await evaluate(expression); report.checks.push({ name, ok }); console.log(name + ': ' + ok); save(); }
async function measure(name) { report.geometry[name] = await evaluate('review.measure()'); save(); }
async function capture(name) { fs.writeFileSync(path.join(output, name + '.png'), (await win.webContents.capturePage()).toPNG()); }
async function key(keyCode) {
  win.focus(); win.webContents.focus();
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode });
  if (keyCode === 'Enter' || keyCode === 'Space') {
    win.webContents.sendInputEvent({ type: 'char', keyCode: keyCode === 'Space' ? ' ' : keyCode });
  }
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode });
  await settle();
}
function declaration(source, name) {
  const match = new RegExp('(?:async )?function ' + name + '\\(').exec(source);
  if (!match) throw Error('missing production function ' + name);
  const tail = source.slice(match.index), next = /\n(?:async )?function \w+\(/.exec(tail);
  return next ? tail.slice(0, next.index) : tail;
}
function fixture() {
  window.review = { previews: [], notices: [], errors: [], missing: false };
  window.addEventListener('error', e => review.errors.push(e.message));
  window.messagesEl = document.getElementById('messages');
  window.appEl = document.querySelector('.app');
  window.makeSnapshot = (runId, status = 'complete', file = 'D:/fixture/reports/' + runId + '.pdf') => ({
    version: 1, conversationId: 'conversation-a', runId, turnTs: '2026-10-15T07:33:44.441Z', status,
    complete: status === 'complete', items: [{ id: runId + '-file', path: file, name: '核对报告', size: 2048, mtimeMs: 1, source: 'output' }], warnings: [],
  });
  window.convA = { id: 'conversation-a', workingDir: 'D:/fixture', turns: [
    { runId: 'first', ts: '2026-10-15T07:33:44.441Z', assistant: '真实层级的长回答', deliverables: makeSnapshot('first') },
    { runId: 'second', ts: '2026-10-15T07:33:44.441Z', assistant: '' },
    { runId: 'empty', ts: '2026-10-15T07:33:44.441Z', assistant: '', deliverables: makeSnapshot('empty') },
  ] };
  window.currentConv = convA;
  window.runMap = new Map();
  window.runA = { convId: convA.id, jobId: 'first', turnIndex: 0, turn: convA.turns[0], outputState: { status: 'complete', final: '长回答' } };
  window.runB = { convId: convA.id, jobId: 'second', turnIndex: 1, turn: convA.turns[1], outputState: { status: 'running', final: '' } };
  window.runEmpty = { convId: convA.id, jobId: 'empty', turnIndex: 2, turn: convA.turns[2], outputState: { status: 'complete', final: '' } };
  for (const run of [runA, runB, runEmpty]) runMap.set(run.jobId, run);
  window.activeView = 'chat';
  window.currentAssistantBubble = null;
  window.outputStateForRun = run => run.outputState;
  window.streamMarkdownRenderer = { release() {}, render(body, text) { body.textContent = text; } };
  window.detachStreamRenderTarget = () => { currentAssistantBubble = null; };
  window.flushStreamRender = () => {};
  window.scrollToBottom = () => {};
  window.renderStreamBubble = el => { el.querySelector('.body').innerHTML = el.dataset.raw; };
  window.appendMessage = (role, text) => {
    const el = document.createElement('div'); el.className = 'message ' + role;
    const bubble = document.createElement('div'); bubble.className = 'bubble';
    const body = document.createElement('div'); body.className = 'body'; body.innerHTML = text;
    bubble.append(body); el.append(bubble); messagesEl.append(el); return el;
  };
  review.addFooter = bubble => {
    appendAssistantCopy(bubble);
    const meta = document.createElement('div'); meta.className = 'message-meta';
    const time = document.createElement('span'); time.className = 'message-time'; time.textContent = '15:33'; meta.append(time);
    bubble.querySelector('.assistant-actions').append(meta);
  };
  review.footerLast = bubble => bubble.lastElementChild?.classList.contains('assistant-actions')
    && !!bubble.lastElementChild.querySelector('.message-time')
    && bubble.querySelector('.body').nextElementSibling?.classList.contains('turn-deliverables');
  window.anchor = index => {
    const el = document.createElement('span'); el.className = 'conversation-turn-anchor'; el.dataset.turnAnchor = index;
    messagesEl.append(el); return el;
  };
  window.section = id => Array.from(messagesEl.querySelectorAll('.turn-deliverables')).find(el => el.dataset.runId === id);
  review.authoredLabel = link => [...link.childNodes].filter(node => !node.matches?.('[aria-hidden="true"]')).map(node => node.textContent).join('');
  window.card = (runId, itemId) => section(runId)?.querySelector('[data-deliverable-id="' + itemId + '"] a');
  window.toggle = runId => section(runId)?.querySelector('.turn-deliverables-toggle');
  window.filelinks = RelayLocalFileLinks.install(messagesEl, {
    context: () => ({ conversationId: currentConv.id, workingDir: currentConv.workingDir }),
    preview: async input => { review.previews.push(input); return review.missing ? { ok: false, error: '文件已不存在' } : { ok: true }; },
    onError: text => review.notices.push(text),
  });
  window.relayTurnDeliverables = RelayTurnDeliverables.createController({
    container: messagesEl, getConversation: () => currentConv, getRun: id => runMap.get(id), isVisible: () => activeView === 'chat',
    bridge: { get: async () => ({ ok: false }), onChanged: cb => { review.changed = cb; return () => { review.unsubscribed = true; }; } },
    onUserExpand() { review.userExpansions = (review.userExpansions || 0) + 1; },
    onAnswerFiles(body, snapshot, focusFile) {
      if (snapshot) filelinks.setResultFiles(body, snapshot, 'D:/fixture', focusFile);
      else filelinks.clearResultFiles(body);
    },
  });
  const names = ['研究摘要.md', '秋季客户访谈提纲与记录模板.docx', '用户反馈汇总与负责人跟进清单.xlsx', '里程碑计划.pdf', '会议纪要.md', '交接清单.md'];
  const teams = ['产品组', '设计组', '研究组'];
  window.batch = (status = 'complete') => ({
    ...makeSnapshot('second', status),
    items: teams.flatMap((team, group) => names.map((name, i) => ({
      id: 'report-' + (group * names.length + i + 1), name, path: 'D:/fixture/秋季项目/' + team + '/' + name,
      size: 1536 + i, mtimeMs: 1, source: 'final-reference',
    }))),
  });
  window.sendBatch = data => review.changed({ conversationId: convA.id, runId: 'second', snapshot: data });
  review.finalText = '<h2>秋季项目交接</h2><p>已按产品、设计和研究三个小组整理交接文档。每组 6 份，共 18 份。</p>'
    + '<p>访谈结论见《<a id="second-reference" href="D:/fixture/秋季项目/产品组/研究摘要.md#L12">产品组研究摘要</a>》第 12 行。各组的负责人和交付日期已列入里程碑计划。</p>'
    + '<p id="redundant-delivery"><a href="D:/fixture/秋季项目/研究组/交接清单.md">交接清单</a></p>';
  anchor(0); appendMessage('user', '生成核对报告，并解释验证过程。');
  let longAnswer = '<p>有关核对范围，请先<a id="first-reference" href="D:/fixture/reports/first.pdf">阅读核对报告</a>。</p><h2>核对报告与执行记录</h2>';
  for (let i = 0; i < 22; i++) longAnswer += '<p>第 ' + (i + 1) + ' 项：这是脱敏后的长回答布局样本，记录输入、核对范围、验证结果和局限。每个结果都属于明确的会话与轮次，不能靠相同文件名归并。</p>';
  longAnswer += '<table><thead><tr><th>范围</th><th>结果</th></tr></thead><tbody><tr><td>当前会话</td><td>已核对</td></tr><tr><td>下一轮</td><td>独立登记</td></tr></tbody></table>';
  longAnswer += '<ul><li>首个文件只保留一张成果卡。</li><li>切换侧栏后与正文列保持一致。</li></ul><p class="answer-end">本轮长回答结束，下面才是本轮成果。</p>';
  runA.outputState.final = longAnswer; renderRunOutput(runA); review.addFooter(runA.outputBubble);
  anchor(1); appendMessage('user', '请把三个小组的项目文档整理成一份交接清单。');
  runB.outputBubble = appendMessage('assistant', '<p><a id="second-reference" href="D:/fixture/reports/second.pdf">第二份核对报告</a></p><p>正在整理第二轮结果。</p>');
  RelayTurnDeliverables.stampOwner(runB.outputBubble, convA.id, runB.turn, 1);
  filelinks.decorate();
  review.measure = () => {
    const rect = el => { const b = el.getBoundingClientRect(); return { x: b.x, width: b.width, top: b.top, bottom: b.bottom }; };
    return { viewport: innerWidth, stage: rect(document.querySelector('.conversation-stage')), messages: rect(messagesEl), answer: rect(runA.outputBubble), result: rect(section('first')), composer: rect(document.querySelector('.input-card')) };
  };
  review.aligned = () => { const g = review.measure(); return Math.abs(g.answer.x - g.result.x) < 1 && Math.abs(g.answer.width - g.result.width) < 1 && g.result.width <= parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--max-chat-w')) + 1; };
}
app.whenReady().then(async () => {
  report.sourceHashes = hashes();
  session.defaultSession.webRequest.onBeforeRequest((details, done) => {
    const cancel = /^https?:/i.test(details.url); if (cancel) report.externalRequests++; done({ cancel });
  });
  win = new BrowserWindow({ width: 1920, height: 1000, show: false, webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  win.webContents.on('console-message', (...args) => { const message = args[1]?.message || args[2]; if (typeof message === 'string') console.log('renderer:', message); });
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<!doctype html><html lang="zh-CN" style="--max-chat-w:1080px"><meta charset="utf-8"><body><div class="app has-workspace-panel" style="--sidebar-visible-width:384px"><aside class="sidebar"><div class="sidebar-header">Relay · 独立布局验收</div></aside><main class="chat"><div class="chat-header">长回答与按轮成果</div><div class="conversation-stage"><div class="messages" id="messages"></div></div><div class="input-area"><div class="input-card"><div class="textarea-wrap"><textarea placeholder="继续对话"></textarea></div></div></div></main><aside class="workspace-panel"><div class="workspace-panel-header">报告预览</div><div class="workspace-preview-body">独立文件预览区域</div></aside></div></body></html>'));
  win.webContents.setZoomFactor(0.7);
  for (const file of ['styles.css', 'session-actions.css', 'workspace-panel.css', 'workspace-file-types.css', 'local-file-links.css', 'turn-deliverables.css']) await win.webContents.insertCSS(fs.readFileSync(path.join(root, 'renderer', file), 'utf8'));
  for (const file of ['workspace-file-types.js', 'delivery-link-rows.js', 'local-file-links.js']) await evaluate(fs.readFileSync(path.join(root, 'renderer', file), 'utf8') + '\nvoid 0;');
  await evaluate(fs.readFileSync(path.join(root, 'renderer/turn-deliverables.js'), 'utf8') + '\nvoid 0;');
  const appSource = fs.readFileSync(path.join(root, 'renderer/app.js'), 'utf8');
  await evaluate(declaration(appSource, 'turnHasNotices') + '\nvoid 0;');
  await evaluate(declaration(appSource, 'appendAssistantCopy') + '\nvoid 0;');
  await evaluate(declaration(appSource, 'renderRunOutput') + '\nvoid 0;');
  await evaluate(declaration(appSource, 'renderSupplementTimeline') + '\nvoid 0;');
  await evaluate('(' + fixture.toString() + ')()'); win.showInactive(); await settle(); await act('section("first").scrollIntoView({block:"center"});'); await settle();
  await check('single result has one compact row and the body retains its authored label',
    `section('first').querySelectorAll('.relay-file-card').length === 1 && toggle('first').hidden
      && card('first','first-file').getBoundingClientRect().height < 50
      && !runA.outputBubble.querySelector('.body .relay-file-card')
      && review.authoredLabel(document.getElementById('first-reference')) === '阅读核对报告'`);
  await check('wide answer and result inherit the same real column', 'review.aligned()&&review.measure().answer.width===1080&&review.measure().stage.width>1080'); await measure('wide');
  await check('result follows full answer and stays before the next turn', 'runA.outputBubble.querySelector(".body").nextElementSibling===section("first")&&runA.outputBubble.nextElementSibling?.dataset.turnAnchor==="1"');
  await check('long answer keeps copy branch retry and time below its embedded result', 'review.footerLast(runA.outputBubble)&&runA.outputBubble.querySelectorAll(".assistant-actions > button").length===3&&runA.outputBubble.getBoundingClientRect().height>800');
  await check('an unregistered standalone file stays a directly actionable inline link',
    "!section('second') && document.getElementById('second-reference').matches('.relay-local-file-link:not(.relay-file-card)') && review.authoredLabel(document.getElementById('second-reference')) === '第二份核对报告'");
  await act("review.runningLink=document.getElementById('second-reference');review.runningLink.focus();sendBatch(batch('running'));sendBatch(batch('running'));");
  await check('running updates retain the inline node and keyboard focus without mounting files',
    "!section('second') && runB.turn.deliverables.items.length === 18 && document.activeElement === review.runningLink && document.getElementById('second-reference') === review.runningLink");
  await act('sendBatch(batch());');
  await check('a terminal host snapshot waits for the foreground answer', "!section('second') && runB.turn.deliverables.status === 'complete'");
  await act("runB.outputState={status:'complete', final:review.finalText};renderRunOutput(runB);review.addFooter(runB.outputBubble);"); await settle();
  await check('18 files initially show the first three in order with one disclosure in the group header',
    `review.footerLast(runB.outputBubble) && toggle('second').getAttribute('aria-expanded') === 'false'
      && toggle('second').textContent.includes('15') && section('second').getAttribute('aria-label')?.includes('18')
      && toggle('second').closest('.turn-deliverables-header').querySelector('.turn-deliverables-count').textContent === '18'
      && toggle('second').getBoundingClientRect().bottom <= card('second','report-1').getBoundingClientRect().top
      && toggle('second').getAttribute('aria-label')?.includes('18') && section('second').querySelectorAll('.relay-file-card').length === 3
      && [...section('second').querySelectorAll('[data-deliverable-id]')].every((el,i)=>el.dataset.deliverableId === batch().items[i].id)
      && section('second').getBoundingClientRect().height < 180`);
  await check('only the bare link to a registered extra file is suppressed after completion',
    `!document.getElementById('redundant-delivery')?.getBoundingClientRect().height
      && document.getElementById('second-reference').getBoundingClientRect().height > 0 && !card('second','report-18')`);
  await act("review.count=review.previews.length;document.getElementById('second-reference').click();"); await settle();
  await check('the authored link opens its exact line directly without expanding the group',
    `review.previews.length === review.count+1 && RelayLocalFileLinks.parse(review.previews.at(-1).href).line === 12
      && RelayLocalFileLinks.parse(review.previews.at(-1).href).path === batch().items[0].path
      && review.previews.at(-1).context.conversationId === convA.id && section('second').querySelectorAll('a').length === 3`);
  await act("document.getElementById('first-reference').click();card('first','first-file').click();");
  await check('the single result and its body link independently preview the same local file',
    "review.previews.slice(-2).every(entry => RelayLocalFileLinks.parse(entry.href).path === 'D:/fixture/reports/first.pdf')");
  await act("card('second','report-3').click();");
  await check('a visible file previews in one click while extras stay collapsed',
    "RelayLocalFileLinks.parse(review.previews.at(-1).href).path === batch().items[2].path && !card('second','report-4')");
  await act("toggle('second').focus();"); await key('Enter');
  await check('native Enter expands an uninterrupted accessible list and focuses the first additional file',
    `review.userExpansions === 1 && toggle('second').getAttribute('aria-expanded') === 'true' && document.activeElement === card('second','report-4')
      && document.getElementById(toggle('second').getAttribute('aria-controls')).querySelectorAll('.relay-file-card').length === 15
      && section('second').querySelectorAll('[role="list"] [role="listitem"]').length === 18
      && Math.abs(card('second','report-3').getBoundingClientRect().bottom - card('second','report-4').getBoundingClientRect().top) < 1
      && toggle('second').getBoundingClientRect().bottom <= card('second','report-1').getBoundingClientRect().top
      && [...section('second').querySelectorAll('[data-deliverable-id]')].every((el,i)=>el.dataset.deliverableId === batch().items[i].id)`);
  await key('Tab');
  await check('Tab continues through newly revealed files in their natural order', "document.activeElement === card('second','report-5')");
  await act("card('second','report-7').focus();card('second','report-7').click();");
  await check('same-named files from different directories retain distinct destinations and visible context',
    `RelayLocalFileLinks.parse(review.previews.at(-1).href).path === batch().items[6].path
      && card('second','report-1').textContent.includes('产品组') && card('second','report-7').textContent.includes('设计组')`);
  await act(`review.focusedFile=card('second','report-7');sendBatch(batch());const changed=batch();
    changed.items=changed.items.slice(0,-1);sendBatch(changed);`); await settle();
  await check('repeat and changed host snapshots preserve expansion, exact focused file and updated count',
    `document.activeElement === review.focusedFile && review.focusedFile === card('second','report-7')
      && section('second').querySelectorAll('a').length === 17 && toggle('second').getAttribute('aria-expanded') === 'true'`);
  await act(`const changed=batch();changed.items.push(changed.items.splice(6,1)[0]);sendBatch(changed);`);
  await check('reordering preserves keyboard focus on the same logical file',
    "document.activeElement === card('second','report-7') && [...section('second').querySelectorAll('[data-deliverable-id]')].at(-1).dataset.deliverableId === 'report-7'");
  await act(`card('second','report-7').focus();const changed=batch();
    changed.items=changed.items.filter(item=>item.id !== 'report-7');sendBatch(changed);`);
  await check('removing the focused file returns keyboard focus to its disclosure',
    "document.activeElement === toggle('second') && !card('second','report-7')");
  await act("sendBatch(batch());toggle('second').focus();"); await key('Space');
  await check('native Space unmounts the 15 extra rows while retaining the first three and keyboard focus',
    "review.userExpansions === 1 && toggle('second').getAttribute('aria-expanded') === 'false' && section('second').querySelectorAll('a').length === 3 && !card('second','report-4') && document.activeElement === toggle('second')");
  await act("const four=batch();four.items=four.items.slice(0,4);sendBatch(four);"); await settle();
  await check('four files are all visible with no disclosure', "section('second').querySelectorAll('.relay-file-card').length === 4 && !section('second').querySelector('button:not([hidden])')");
  await act("document.activeElement.blur();const five=batch();five.items=five.items.slice(0,5);sendBatch(five);"); await settle();
  await check('adding a fifth file switches to three visible rows and a disclosure for two',
    "section('second').querySelectorAll('.relay-file-card').length === 3 && toggle('second').textContent.includes('2') && toggle('second').getAttribute('aria-expanded') === 'false'");
  await act("sendBatch(batch());"); await settle();
  await act("review.stableTarget=card('first','first-file');review.stableTarget.focus();review.changed({conversationId:convA.id,runId:'first',snapshot:makeSnapshot('first')});");
  await check('a repeated terminal snapshot also preserves focus on a single result', "card('first','first-file') === review.stableTarget && document.activeElement === review.stableTarget");
  await act('review.staleEnd=document.createComment("stale old timeline marker after next turn");messagesEl.append(review.staleEnd);relayTurnDeliverables.render(runA.turn,{conversationId:convA.id,turnIndex:0,before:review.staleEnd});');
  await check('a stale timeline marker cannot move an earlier result under the next turn', 'section("first").closest(".message").nextElementSibling?.dataset.turnAnchor==="1"');
  await act("review.missing=true;review.stableTarget.click();"); await settle();
  await check('a missing file reports its preview failure and preserves the manifest entry',
    "review.notices.at(-1) === '文件已不存在' && review.stableTarget === card('first','first-file')");
  await act('review.missing=false');
  await act('section("first").scrollIntoView({block:"center"});'); win.showInactive(); await settle(); await capture('long-answer-wide');
  await act('appEl.classList.add("workspace-open");appEl.style.setProperty("--workspace-visible-width","380px");appEl.style.setProperty("--workspace-panel-width","380px");'); await settle();
  await check('opening the real workspace grid keeps the result aligned with its answer', 'review.aligned()&&review.measure().stage.width<1300'); await measure('workspace-open'); await capture('long-answer-sidebar');
  await act('document.documentElement.style.setProperty("--max-chat-w","760px");'); await settle();
  await check('changing the answer width preference resizes result and body together', 'review.aligned()&&review.measure().answer.width===760'); await measure('preferred-760');
  await act("appEl.classList.remove('workspace-open');appEl.classList.add('sidebar-collapsed');");
  win.webContents.setZoomFactor(1); win.setContentSize(1180, 760); await settle();
  await act("runB.outputBubble.scrollIntoView({block:'center'});document.activeElement.blur();"); await settle();
  const crop = await evaluate(`(() => {
    const answer = runB.outputBubble.getBoundingClientRect();
    const prompt = runB.outputBubble.previousElementSibling.getBoundingClientRect();
    return { x: Math.floor(answer.left-16), y: Math.floor(prompt.top-8),
      width: Math.ceil(answer.width+32), height: Math.ceil(answer.bottom-prompt.top+30) };
  })()`);
  fs.writeFileSync(path.join(output, 'project-deliverables.png'), (await win.webContents.capturePage(crop)).toPNG());
  await act("toggle('second').click();document.activeElement.blur();"); await settle();
  const expandedZoom = await evaluate("Math.min(1,(messagesEl.clientHeight-40)/(section('second').offsetHeight+14))");
  win.webContents.setZoomFactor(expandedZoom); await settle();
  await act("section('second').scrollIntoView({block:'center'});"); await settle();
  await check('the expanded screenshot includes the first and eighteenth file and the single disclosure',
    "section('second').getBoundingClientRect().top >= messagesEl.getBoundingClientRect().top - 1 && card('second','report-18').getBoundingClientRect().bottom <= messagesEl.getBoundingClientRect().bottom");
  const expandedCrop = await evaluate(`(() => {
    const group = section('second').getBoundingClientRect(), scale = ${expandedZoom};
    return { x: Math.floor((group.left-12)*scale), y: Math.floor((group.top-5)*scale),
      width: Math.ceil((group.width+24)*scale), height: Math.ceil((group.height+12)*scale) };
  })()`);
  fs.writeFileSync(path.join(output, 'project-deliverables-expanded.png'), (await win.webContents.capturePage(expandedCrop)).toPNG());
  await act("toggle('second').click();");
  await act('appEl.classList.remove("workspace-open");appEl.classList.add("sidebar-collapsed");appEl.style.setProperty("--workspace-visible-width","0px");appEl.style.setProperty("--workspace-panel-width","0px");document.documentElement.dataset.theme="dark";'); win.webContents.setZoomFactor(1); win.setSize(420, 800); await settle();
  await act('section("first").scrollIntoView({block:"center"});'); await settle();
  await check('narrow dark viewport uses the same answer width with no result overflow', 'review.aligned()&&document.documentElement.scrollWidth<=innerWidth&&section("first").scrollWidth<=section("first").clientWidth+1&&section("first").getBoundingClientRect().right<=innerWidth'); await measure('narrow-dark'); await capture('long-answer-narrow-dark');
  await act('anchor(2);appendMessage("user","只生成文件，无需正文。");renderRunOutput(runEmpty);anchor(3);appendMessage("user","下一轮独立输入。");'); await settle();
  await check('empty final output still places its card in its own turn before the next input', 'section("empty")&&section("empty").nextElementSibling?.dataset.turnAnchor==="3"&&!runEmpty.outputBubble&&section("empty").dataset.turn==="2"');
  await act('review.segmentTurn={runId:"supplement",ts:convA.turns[0].ts,deliverables:makeSnapshot("supplement")};convA.turns.push(review.segmentTurn);review.partial=appendMessage("assistant","<p>较早的补充回答段。</p>");RelayTurnDeliverables.stampOwner(review.partial,convA.id,review.segmentTurn,3);review.partial.dataset.timelinePartial="true";review.finalSegment=appendMessage("assistant","<p>最后完成的补充回答段。</p>");RelayTurnDeliverables.stampOwner(review.finalSegment,convA.id,review.segmentTurn,3);relayTurnDeliverables.render(review.segmentTurn,{conversationId:convA.id,turnIndex:3});'); await settle();
  await check('supplement results attach only to the last complete answer segment', 'section("supplement")?.parentNode===review.finalSegment.querySelector(".bubble")&&!review.partial.querySelector(".turn-deliverables")');
  await act('review.segmentTarget=card("supplement","supplement-file");review.finalSegment.remove();review.rebuiltSegment=appendMessage("assistant","<p>重建后的最后补充回答段。</p>");RelayTurnDeliverables.stampOwner(review.rebuiltSegment,convA.id,review.segmentTurn,3);relayTurnDeliverables.render(review.segmentTurn,{conversationId:convA.id,turnIndex:3});'); await settle();
  await check('rebuilding the final answer segment reuses the existing result in its own turn',
    `section('supplement')?.parentNode===review.rebuiltSegment.querySelector('.bubble')
      && card('supplement','supplement-file')===review.segmentTarget&&messagesEl.querySelectorAll('.turn-deliverables[data-run-id=supplement]').length===1`);
  await act("window.otherConv={id:'conversation-b',turns:[]};currentConv=otherConv;relayTurnDeliverables.clear();messagesEl.replaceChildren();sendBatch(batch());");
  await check('background completion cannot display cards or modify the selected conversation', "!messagesEl.querySelector('.turn-deliverables') && otherConv.turns.length === 0");
  await act(`currentConv=JSON.parse(JSON.stringify(convA));runMap.clear();anchor(0);appendMessage('user','生成核对报告。');
    runA.outputBubble=appendMessage('assistant','<p>已生成核对报告。</p>');RelayTurnDeliverables.stampOwner(runA.outputBubble,currentConv.id,currentConv.turns[0],0);
    anchor(1);appendMessage('user','汇总项目交接清单。');runB.outputBubble=appendMessage('assistant',review.finalText);
    RelayTurnDeliverables.stampOwner(runB.outputBubble,currentConv.id,currentConv.turns[1],1);anchor(2);appendMessage('user','下一轮独立输入。');
    currentConv.turns.slice(0,2).forEach((turn,turnIndex)=>relayTurnDeliverables.render(turn,{conversationId:currentConv.id,turnIndex}));filelinks.decorate();`);
  await check('history reopen renders the single result and only the first three items in the adjacent answer',
    `messagesEl.querySelectorAll('.relay-file-card').length===4
      && section('first').closest('.message').nextElementSibling?.dataset.turnAnchor==='1'
      && section('second').closest('.message').nextElementSibling?.dataset.turnAnchor==='2'
      && toggle('second').textContent.includes('15') && toggle('second').getAttribute('aria-expanded')==='false'`);
  await act("toggle('second').click();"); await settle();
  await check('narrow expanded history puts the directory below the name and keeps every item inside the group',
    `section('second').querySelectorAll('.relay-file-card').length === 18 && section('second').scrollWidth <= section('second').clientWidth + 1
      && card('second','report-1').querySelector('.relay-file-card-meta').getBoundingClientRect().top >= card('second','report-1').querySelector('.relay-file-card-name').getBoundingClientRect().bottom - 1`);
  await act(`const updated=batch(), filename='秋季项目客户反馈逐项核对与资料归档'.repeat(5)+'.md';
    for(const index of [0,6]) { updated.items[index].name=filename;updated.items[index].path=updated.items[index].path.replace('研究摘要.md',filename); }
    sendBatch(updated);`); await settle();
  await check('long and identical filenames keep distinguishable folders and a full accessible name in a narrow group',
    `['report-1','report-7'].every(id=>{const link=card('second',id),label=link.querySelector('.relay-file-card-name');
      return label.scrollWidth > label.clientWidth && link.getAttribute('aria-label').includes(label.textContent)
        && link.title.endsWith(label.textContent) && link.getBoundingClientRect().right <= innerWidth;})
      && card('second','report-1').querySelector('.relay-file-card-meta').textContent !== card('second','report-7').querySelector('.relay-file-card-meta').textContent`);
  await act("relayTurnDeliverables.clear();review.count=review.previews.length;document.getElementById('second-reference').click();");
  await check('removing results leaves the authored link intact and directly actionable',
    "!messagesEl.querySelector('.turn-deliverables') && review.previews.length === review.count+1 && RelayLocalFileLinks.parse(review.previews.at(-1).href).line===12");
  await check('native renderer remains isolated without runtime errors or injected Node globals', 'review.errors.length===0&&typeof require==="undefined"&&typeof process==="undefined"');
  await act('relayTurnDeliverables.destroy();filelinks.destroy();');
  await check('controller teardown unsubscribes its host event', 'review.unsubscribed');
  report.finalSourceHashes = hashes(); report.sourceUnchanged = JSON.stringify(report.sourceHashes) === JSON.stringify(report.finalSourceHashes);
  report.ok = report.checks.every(c => c.ok) && report.externalRequests === 0 && report.sourceUnchanged;
}).catch(error => { report.ok = false; report.errors.push(error.stack || String(error)); }).finally(() => {
  clearTimeout(timeout); save(); win?.destroy(); app.exit(report.ok ? 0 : 1);
});
