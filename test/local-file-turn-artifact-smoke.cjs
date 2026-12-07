'use strict';
// Native DOM + production link decorator; no model, main app or user workspace.
const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs'), path = require('node:path');
const root = path.resolve(__dirname, '..');
const output = path.join(root, '.codex-tmp/local-file-turn-artifact-smoke');
fs.mkdirSync(output, { recursive: true }); app.setPath('userData', path.join(output, 'profile'));
app.commandLine.appendSwitch('disable-gpu');
const report = { checks: [], errors: [], externalRequests: 0 }; let win;
const save = () => fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(report, null, 2));
const deadline = setTimeout(() => { report.errors.push('timeout'); save(); app.exit(1); }, 45000);
const evaluate = code => win.webContents.executeJavaScript(code);
const act = code => evaluate('(() => {' + code + '\n})()');
const settle = () => evaluate('new Promise(resolve => setTimeout(resolve, 40))');
async function check(name, code) { const ok = !!await evaluate(code); report.checks.push({ name, ok }); console.log(name + ': ' + ok); if (!ok) throw Error(name); }
async function exerciseResultRows() {
  const code = fn => evaluate('(' + fn.toString() + ')()');
  const appJs = fs.readFileSync(path.join(root, 'renderer/app.js'), 'utf8');
  // Use the production Markdown settings and copy handler in an isolated window.
  await evaluate(appJs.slice(0, appJs.indexOf('const streamMarkdownRenderer')) + 'void 0;');
  await evaluate(appJs.slice(appJs.indexOf('function appendAssistantCopy('),
    appJs.indexOf('\n}', appJs.indexOf('function appendAssistantCopy(')) + 2));
  await code(() => {
    window.watch = { copied: null, queries: 0 };
    window.snap = { version: 1, status: 'complete', conversationId: 'source', runId: 'r', turnTs: 't',
      items: ['A.md', 'B.pdf', 'C.md', 'D.md', 'package #1.md'].map((name, i) => ({ id: 'file' + i, path: 'D:/Folder/' + name, name })) };
    window.turn = { runId: 'r', ts: 't', status: 'complete', deliverables: snap };
    window.conv = { id: 'source', turns: [turn] };
    window.answer = document.createElement('div');
    answer.className = 'message assistant';
    RelayTurnDeliverables.stampOwner(answer, conv.id, turn, 0);
    answer.innerHTML = '<div class="bubble"><div class="body"></div></div>';
    window.content = answer.querySelector('.body');
    window.markdown = [
      '## [标题](A.md)',
      '[主件](./A.md)。', '[并列一](A.md)、[并列二](B.pdf)',
      '请看 [解释](A.md)，其中列出了数据。',
      '- [清单](B.pdf)\n- [折叠项](package%20%231.md)',
      '4. [步骤文件](A.md)\n5. 保留步骤与原编号',
      '- [列表附件](A.md)\n- [同名](D:/Other/A.md)',
      '[本轮](A.md)、[外链](https://example.invalid/A.md)',
      '[代码行](A.md:42)', '[章节](A.md#part)', '[目录](A.md/)', '[查询](file:///D:/Folder/A.md?open=1)',
      '[`代码`](A.md)', '`[文字](A.md)`', '[![原图](plot.png)](A.md)',
      '| 项目 |\n| --- |\n| [表格](A.md) |', '> [引述](A.md)',
      '<a href="A.md">手写 HTML</a>', '；。',
      '## 交付物', '📄 **[报告原稿](D:\\Folder\\A.md)**', '## 核心结论', '以下为评审结论。',
      '## 交付文件', '- 📄 **[附件甲](A.md)**\n- 📄 **[附件乙](B.pdf)**',
      '## 附件清点', '**交付物**', '📄 **[加粗标题下的附件](A.md)**',
      '## 交付物', '📄 **[附说明的清单](A.md)**', '交接时请保留所有签名。',
      '## 交付物', '📄 **[附子节的清单](A.md)**', '### 校验方法', '请复核页码。',
      '## 交付物', '📄 [分隔线前的清单](B.pdf)', '---', '分隔线后的验收要求。',
      '## 交付物', '📄 [分隔线前的独立附件](A.md)', '---',
      '## 交付物', '⚠️ [带警告](A.md)', '✅ [带状态](B.pdf)', '📄 [带含义](A.md)（草稿）',
      '## 交付物', '- 📄 [已登记](A.md)\n- 📄 [未登记](D:/Other/B.pdf)',
      '## 交付物约定', '📄 [名称相似的栏目](B.pdf)'
    ].join('\n\n');
    answer.dataset.raw = markdown;
    content.innerHTML = relayRenderMarkdown(markdown);
    messages.append(answer);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { watch.copied = text; } } });
    appendAssistantCopy(answer);
    window.link = label => Array.from(content.querySelectorAll('a')).find(node => node.textContent === label);
    window.shown = node => node?.getClientRects().length > 0;
    window.hidden = node => !!node && !shown(node);
    window.headingBefore = label => {
      let block = link(label);
      while (block && block.parentElement !== content) block = block.parentElement;
      return block?.previousElementSibling;
    };
    window.present = () => controller.render(turn, { conversationId: 'source', turnIndex: 0 });
    window.controller = RelayTurnDeliverables.createController({ container: messages, getConversation: () => conv,
      onAnswerFiles(body, snapshot, focus) {
        if (snapshot) api.setResultFiles(body, snapshot, 'D:/Folder', focus);
        else api.clearResultFiles(body);
      } });
    const query = content.querySelectorAll.bind(content);
    content.querySelectorAll = selector => { watch.queries++; return query(selector); };
    link('折叠项').focus();
    present();
  });
  await settle();
  await check('standalone Markdown paragraphs, punctuation-separated links and registered list items are deduplicated',
    "['主件','并列一','并列二','清单','折叠项','步骤文件','列表附件'].every(label=>!shown(link(label))) && !shown(link('清单').closest('ul')) && shown(link('同名').closest('ul'))");
  await check('the focused hidden delivery moves to its disclosure without expanding other files',
    "document.activeElement===answer.querySelector('.turn-deliverables-toggle') && document.activeElement.getAttribute('aria-expanded')==='false'");
  await check('a decorated bold Windows file link and its otherwise empty delivery heading are replaced by one registered file entry',
    "headingBefore('报告原稿')?.textContent==='交付物' && hidden(headingBefore('报告原稿')) && hidden(link('报告原稿')) && answer.querySelectorAll('[data-deliverable-id=\"file0\"] a').length===1 && content.innerText.includes('核心结论')");
  await check('a fully registered multi-file list and a standalone bold delivery label fold along with their decorated links',
    "hidden(link('附件甲').closest('ul')) && hidden(headingBefore('附件甲')) && hidden(headingBefore('加粗标题下的附件')) && hidden(link('加粗标题下的附件'))");
  await check('delivery headings with explanation or a subsection and headings with a similar name retain their text and hierarchy',
    "['附说明的清单','附子节的清单','分隔线前的清单','名称相似的栏目'].every(label=>shown(headingBefore(label)) && hidden(link(label))) && content.innerText.includes('交接时请保留所有签名。') && content.innerText.includes('校验方法') && content.innerText.includes('分隔线后的验收要求。')");
  await check('a thematic break followed by a peer heading leaves only the registered file at the end of the turn',
    "hidden(headingBefore('分隔线前的独立附件')) && hidden(link('分隔线前的独立附件')) && shown(headingBefore('带警告'))");
  await check('warning, status and annotated references survive, and one unregistered file keeps a mixed delivery list and its heading visible',
    "['带警告','带状态','带含义','未登记'].every(label=>shown(link(label))) && shown(headingBefore('带警告')) && shown(headingBefore('已登记')) && hidden(link('已登记'))");
  await check('prose, unregistered paths, mixed links, line and section references, heading, folder, table, quote, markup and source code survive',
    "['标题','解释','本轮','外链','同名','代码行','章节','目录','查询','表格','引述','代码'].every(label=>shown(link(label))) && shown(content.querySelector('[data-relay-local-image]')) && content.innerText.includes('手写 HTML') && content.innerText.includes('[文字](A.md)') && content.innerText.includes('；。')");
  await check('removing earlier ordered references keeps visible step numbers', "content.querySelector('ol li:last-child').value===5");
  await act("answer.querySelector('.assistant-copy').click()");
  await settle();
  await check('the production Copy answer action keeps the full original Markdown including deduplicated results', "watch.copied===markdown && answer.dataset.raw===markdown");
  await code(() => {
    watch.before = watch.queries;
    for (let i = 0; i < 4; i++) { turn.deliverables = structuredClone(snap); present(); }
  });
  await settle();
  await check('replaying equivalent snapshots never scans the answer DOM again', 'watch.before===watch.queries');
  await code(() => { link('主件').parentNode.append('附带说明'); });
  await settle();
  await check('an explanation added by a later render immediately restores its inline link', "shown(link('主件'))");
  await code(() => { link('主件').parentNode.lastChild.remove(); link('同名').setAttribute('href', '/mnt/d/Folder/A.md'); });
  await settle();
  await check('removing extra prose or retargeting a decorated anchor reconciles the affected answer', "!shown(link('主件')) && !shown(link('同名'))");
  await code(() => { link('同名').setAttribute('href', 'D:/Other/A.md'); });
  await settle();
  await check('an existing decorated anchor can become a different absolute file again', "shown(link('同名'))");
  await code(() => { content.innerHTML = relayRenderMarkdown(markdown); });
  await settle();
  await check('replacing the Markdown subtree reapplies the current result set and preserves inline explanations',
    "!shown(link('主件')) && shown(link('解释')) && shown(link('目录'))");
  await code(() => {
    turn.deliverables = { ...snap, items: snap.items.filter(item => item.id !== 'file0') };
    present();
  });
  await check('a removed artifact restores its standalone paragraph and implicit ordered list numbering',
    "shown(link('主件'))&&!shown(link('清单'))&&!content.querySelector('ol li:last-child').hasAttribute('value')");
  await check('withdrawing one registered file restores its decorated reference, heading and mixed list without exposing still-registered links',
    "shown(link('报告原稿')) && shown(headingBefore('报告原稿')) && shown(link('附件甲')) && shown(headingBefore('附件甲')) && hidden(link('附件乙'))");
  await code(() => { link('主件').focus(); turn.deliverables = snap; present(); });
  await check('a focused visible result moves directly to its preview link',
    "document.activeElement.closest('[data-deliverable-id]')?.dataset.deliverableId==='file0'");
  await code(() => {
    window.mismatch = [];
    for (const key of ['conversationId','runId','turnTs','status']) {
      api.setResultFiles(content, {...snap, [key]:'other'}, 'D:/Folder');
      mismatch.push(shown(link('主件')) && shown(link('报告原稿')) && shown(headingBefore('报告原稿')));
      present();
    }
    answer.dataset.timelinePartial = 'true'; present();
  });
  await check('conversation, run, timestamp, active snapshots and partial messages cannot hide these anchors',
    "mismatch.every(Boolean) && shown(link('主件')) && shown(link('报告原稿')) && shown(headingBefore('报告原稿'))");
  await code(() => {
    delete answer.dataset.timelinePartial; present(); controller.destroy();
  });
  await check('leaving the turn removes presentation-only changes and leaves all Markdown links usable',
    "shown(link('主件')) && shown(link('折叠项')) && shown(link('步骤文件')) && shown(headingBefore('报告原稿')) && shown(link('报告原稿')) && !content.querySelector('li[value]') && !content.querySelector('.relay-duplicate-delivery-link')");
}
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest((details, done) => {
    const external = /^https?:/i.test(details.url); if (external) report.externalRequests++;
    done({ cancel: external });
  });
  win = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } });
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<!doctype html><div id="messages"></div><div id="outside"><a href="D:/Fixture/report.md">Outside</a></div>'));
  for (const name of ['vendor/marked.umd.js','delivery-link-rows.js','local-file-links.js','local-markdown-images.js','turn-deliverables.js']) {
    await evaluate(fs.readFileSync(path.join(root, 'renderer', name), 'utf8'));
  }
  await win.webContents.insertCSS(fs.readFileSync(path.join(root, 'renderer/local-file-links.css'), 'utf8'));
  await act(`
    window.audit = { errors: [], previews: [], resolved: [], opens: [], copied: null };
    window.addEventListener('error', e => audit.errors.push(e.message));
    window.addEventListener('unhandledrejection', e => audit.errors.push(String(e.reason)));
    window.messages = document.getElementById('messages');
    messages.innerHTML = '<div id="body" class="message assistant" data-conversation-id="conv-a" data-run-id="run-a" data-turn-ts="time-a"><p><a id="main" href="D:/Fixture/report.md"><strong>原始报告</strong></a></p><p>请看 <a id="inline" href="D:/Fixture/report.md">报告引用</a>。</p><p><a id="line" href="D:/Fixture/report.md:7">第七行</a></p><p><a id="source" href="D:/Fixture/app.js:12">源码</a></p><p><a id="different" href="D:/Other/report.md">同名其他文件</a></p></div>'
      + '<div id="other" class="message assistant" data-conversation-id="conv-b" data-run-id="run-a" data-turn-ts="time-a"><p><a href="D:/Fixture/report.md">其他对话</a></p></div>'
      + '<div id="older" class="message assistant" data-conversation-id="conv-a" data-run-id="run-old" data-turn-ts="time-a"><p><a href="D:/Fixture/report.md">其他轮次</a></p></div>'
      + '<div id="timestamp" class="message assistant" data-conversation-id="conv-a" data-run-id="run-a" data-turn-ts="time-old"><p><a href="D:/Fixture/report.md">其他发送时间</a></p></div>'
      + '<section class="message assistant turn-deliverables" data-conversation-id="conv-a" data-run-id="run-a" data-turn-ts="time-a"><div class="turn-deliverables-list"><p><a id="destination" href="D:/Fixture/report.md">报告成果</a></p></div></section>';
    window.byId = id => document.getElementById(id);
    window.relayWorkspaceFileTypes = { describe: () => ({ label: '文件' }), createIcon: () => { const n = document.createElement('span'); n.className = 'relay-local-file-icon'; return n; } };
    window.api = RelayLocalFileLinks.install(messages, {
      context: () => ({ conversationId: 'conv-a', workingDir: 'D:/Fixture' }),
      preview: async input => { audit.previews.push(input); return { ok: true }; },
      bridge: { resolveLink: async input => { audit.resolved.push(input); return { ok: true, absolutePath: 'D:/Fixture/report.md' }; }, openLink: async input => { audit.opens.push(input); return { ok: true }; } },
      clipboard: { writeText: async text => { audit.copied = text; } }, onError: message => audit.errors.push(message)
    });
  `);
  await settle();
  await check('answer links keep their labels, including inline markup and line references',
    "byId('main').textContent==='原始报告'&&byId('main').querySelector('strong')&&byId('inline').textContent==='报告引用'&&byId('line').textContent==='第七行'&&byId('source').textContent==='源码'");
  await check('only the dedicated result is a file card, regardless of the answer owner',
    "messages.querySelectorAll('.relay-file-card').length===1&&byId('destination').matches('.turn-deliverables-list .relay-file-card')&&byId('destination').querySelector('.relay-file-card-name').textContent==='report.md'");
  await check('result shows its alias and parent folder and exposes the preview action to assistive technology',
    "byId('destination').querySelector('.relay-file-card-meta').textContent.includes('报告成果')&&byId('destination').querySelector('.relay-file-card-meta').textContent.includes('Fixture')&&byId('destination').getAttribute('aria-label').includes('预览文件')");
  await act("byId('destination').dataset.deliverableLocation='phase-a / outputs';");
  await settle();
  await check('a more specific result directory is reflected when disambiguation changes',
    "byId('destination').querySelector('.relay-file-card-meta').textContent.includes('phase-a / outputs')&&byId('destination').getAttribute('aria-label').includes('phase-a / outputs')&&byId('destination').title==='D:/Fixture/report.md'");
  await act("byId('main').click();byId('inline').dispatchEvent(new MouseEvent('auxclick',{bubbles:true,button:1}));byId('destination').click();byId('line').click();byId('different').click()");
  await settle();
  await check('all references open their own preview immediately with the original target and line',
    "audit.previews.map(r=>r.href).join('|')==='D:/Fixture/report.md|D:/Fixture/report.md|D:/Fixture/report.md|D:/Fixture/report.md:7|D:/Other/report.md'&&audit.previews.every(r=>r.context.conversationId==='conv-a')&&document.activeElement!==byId('destination')");
  await act("byId('main').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:20,clientY:20}));document.querySelectorAll('.relay-local-file-menu button')[2].click();"); await settle();
  await check('copy path retains the original href after inline decoration', "audit.copied==='D:/Fixture/report.md'&&audit.resolved[0].href==='D:/Fixture/report.md'");
  await act("byId('main').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true}));document.querySelector('.relay-local-file-menu button').click();"); await settle();
  await check('open locally retains the original file action', "audit.opens.length===1&&audit.opens[0].href==='D:/Fixture/report.md'&&audit.opens[0].target==='system'");
  await act("window.firstLabel=byId('main').querySelector('strong');firstLabel.textContent='更新后的名称';api.decorate();api.decorate(byId('outside'));"); await settle();
  await check('refresh preserves author markup, live text, and other containers',
    "byId('main').querySelector('strong')===firstLabel&&byId('main').textContent==='更新后的名称'&&byId('main').querySelectorAll('.relay-local-file-icon').length===1&&!byId('outside').querySelector('.relay-local-file-link')");
  await act("byId('destination').closest('section').remove();byId('main').click();"); await settle();
  await check('an unmounted result does not change the answer or its preview action', "byId('main').textContent==='更新后的名称'&&audit.previews.length===6&&audit.previews.at(-1).href==='D:/Fixture/report.md'&&audit.errors.length===0");
  await exerciseResultRows();
  await act("api.destroy();");
  await check('fixture runs in the native isolated renderer', "typeof require==='undefined'&&typeof process==='undefined'");
  report.ok = report.checks.every(item => item.ok) && report.externalRequests === 0;
}).catch(error => { report.ok = false; report.errors.push(error.stack || String(error)); }).finally(() => {
  clearTimeout(deadline); save(); win?.destroy(); app.exit(report.ok ? 0 : 1);
});
