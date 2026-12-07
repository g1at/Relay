'use strict';
const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs'), path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..'), output = path.join(root, '.codex-tmp/subagent-history-smoke'); fs.mkdirSync(output, { recursive: true });
app.setPath('userData', path.join(output, 'profile')); app.commandLine.appendSwitch('disable-gpu');
const report = { checks: [], errors: [] }; let win;
const save = () => fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(report, null, 2));
const deadline = setTimeout(() => { report.ok = false; report.errors.push('UI fixture exceeded 40 seconds'); save(); app.exit(1); }, 40000);
const evaluate = source => win.webContents.executeJavaScript(source);
const settle = () => evaluate('new Promise(resolve => setTimeout(resolve,20))');
async function check(label, expression) { if (!await evaluate(expression)) throw Error(label); report.checks.push(label); save(); }
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest((details, done) => done({ cancel: /^https?:/i.test(details.url) }));
  const page = path.join(output, 'fixture.html');
  fs.writeFileSync(page, `<!doctype html><html><head><base href="${pathToFileURL(path.join(root, 'renderer') + path.sep).href}"><link rel="stylesheet" href="subagent-history.css"><style>:root{--bg-panel:#fff;--text:#242424;--text-muted:#777;--text-dim:#555;--border:#e5e5e5}body{font-family:system-ui}</style></head><body><button id="launcher">Open</button><aside id="workspaceSubagent"></aside><script>
    window.fixture={calls:[],mode:'normal'};window.api={sessionHistory:{
      listSubagents:async input=>{fixture.calls.push(['list',input]);if(fixture.mode==='delayed')return new Promise(resolve=>{fixture.release=resolve});return{ok:true,items:[{agentId:'first'},{agentId:'second'}]};},
      getSubagentMessages:async input=>{fixture.calls.push(['messages',input]);if(fixture.mode==='tools')return fixture.toolPage(input);if(fixture.mode==='missing')return{ok:false,code:'SUBAGENT_HISTORY_UNAVAILABLE',message:'子 Agent 的原生记录已清理。'};if(fixture.mode==='delayed-page')return new Promise(resolve=>{fixture.release=resolve});return{ok:true,items:[{uuid:input.agentId+'-'+input.offset,type:'assistant',message:{content:[{type:'text',text:'<img src=https://fixture.invalid onerror=alert(1)> '+input.agentId},{type:'tool_use',name:'Read',input:{path:'fixture.txt'}}]}}],nextOffset:input.offset+1,hasMore:input.offset===0};}
    }};
    </script><script src="read-only-markdown.js"></script><script src="assistant-output.js"></script><script src="subagent-identity.js"></script><script src="subagent-history.js"></script></body></html>`);
  win = new BrowserWindow({ width: 840, height: 700, show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  await win.loadFile(page);
  await check('history is lazy until explicitly opened', 'fixture.calls.length===0&&document.querySelector(".subagent-history-overlay").hidden');
  await evaluate('launcher.focus();relaySubagentHistory.open({convId:"conversation-a",runId:"run-a",agentId:"first",title:"Fixture agent"})'); await settle();
  await check('detail is bounded and renders history safely', '!document.querySelector(".subagent-history-overlay").hidden&&document.querySelector(".subagent-history-dialog").getBoundingClientRect().height<=644&&!document.querySelector("img")&&document.querySelector(".subagent-history-text").textContent.includes("<img")');
  await check('tool details start collapsed', '!document.querySelector(".subagent-history-tool").open');
  await check('legacy modal keeps the full JSON input', `JSON.parse(document.querySelector('.subagent-history-dialog .subagent-history-tool pre').textContent).path==='fixture.txt'`);
  await evaluate('document.querySelector(".subagent-history-footer button").click()'); await settle();
  await check('pagination appends without duplicating or replacing earlier messages', 'document.querySelectorAll(".subagent-history-message").length===2&&fixture.calls.at(-1)[1].offset===1');
  await evaluate('document.querySelectorAll(".subagent-history-tabs button")[1].click()'); await settle();
  await check('switching agents resets only detail pagination', 'document.querySelectorAll(".subagent-history-message").length===1&&document.querySelector(".subagent-history-text").textContent.includes("second")&&fixture.calls.at(-1)[1].offset===0');
  await evaluate('window.dispatchEvent(new CustomEvent("relay:conversation-changed",{detail:{conversationId:"conversation-b"}}))');
  await check('switching conversations immediately clears details and restores focus', 'document.querySelector(".subagent-history-overlay").hidden&&!document.querySelector(".subagent-history-message")&&document.activeElement===launcher');
  await evaluate('fixture.mode="delayed";void relaySubagentHistory.open({convId:"conversation-a",runId:"run-a"})'); await settle();
  await evaluate('relaySubagentHistory.close();fixture.release({ok:true,items:[{agentId:"first"}]})'); await settle();
  await check('late list response after closing never reopens or fetches messages', 'document.querySelector(".subagent-history-overlay").hidden&&fixture.calls.at(-1)[0]==="list"');
  await evaluate('fixture.mode="missing";relaySubagentHistory.open({convId:"conversation-a",runId:"run-a",agentId:"first"})'); await settle();
  await check('deleted records have an explicit retryable error', 'document.querySelector(".subagent-history-status").textContent.includes("已清理")&&!document.querySelectorAll(".subagent-history-footer button")[1].hidden');
  await evaluate('document.querySelector(".subagent-history-dialog").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');
  await check('Escape closes the read-only detail dialog', 'document.querySelector(".subagent-history-overlay").hidden');
  await evaluate(`
    fixture.mode = 'normal'; fixture.calls.length = 0;
    window.detail = RelaySubagentHistory.create({mount: workspaceSubagent});
    window.targetRecord = {convId:'conversation-a',runId:'run-a',itemId:'item-2',toolUseId:'tool-2',title:'文档预览',seed:'tool-2',
      item:{status:'running',input:{prompt:'查看文档清单'},childResults:[{uuid:'second-0',text:'预览工作已开始'}]}};
    detail.open({...targetRecord, agentId:'second'});
  `);
  await check('named sidebar fetches only the selected native agent and leaves chat interactive', `
    fixture.calls.length === 1 && fixture.calls[0][1].agentId === 'second' &&
    workspaceSubagent.querySelector('.subagent-history-text').textContent.includes('second') &&
    workspaceSubagent.querySelector('.subagent-history-mark .subagent-glyph') &&
    !workspaceSubagent.querySelector('[aria-modal]') && !launcher.inert`);
  await evaluate("fixture.calls.length=0;detail.open({...targetRecord, taskId:'not-native'})");
  await check('unrecognized task ID keeps only its own captured work and never selects a sibling', `
    fixture.calls.length === 1 && fixture.calls[0][0] === 'list' &&
    workspaceSubagent.querySelector('.subagent-history-fallback').textContent.includes('预览工作已开始') &&
    workspaceSubagent.querySelector('.subagent-history-heading h2').textContent === '文档预览'`);
  await evaluate("detail.update({...targetRecord, taskId:'not-native', item:{...targetRecord.item, childOutput:'正在生成下一页'}})");
  await check('a new streaming response remains visible beside earlier confirmed child frames', `
    [...workspaceSubagent.querySelectorAll('.subagent-history-fallback .subagent-history-text')].map(node => node.textContent.trim()).join('|') ===
      '查看文档清单|预览工作已开始|正在生成下一页'`);
  await evaluate("detail.update({...targetRecord,runId:'other-run',agentId:'first'});detail.update({...targetRecord,itemId:'item-1',toolUseId:'tool-1',agentId:'first'})");
  await check('updates from other runs and other tool calls leave the open record alone', "fixture.calls.length===1&&workspaceSubagent.querySelector('.subagent-history-fallback').textContent.includes('预览工作已开始')");
  await evaluate("detail.update({...targetRecord,agentId:'second'})");
  await check('newly learned SDK identity upgrades the running record without duplicate messages', `
    fixture.calls.at(-1)[1].agentId === 'second' && workspaceSubagent.querySelectorAll('.subagent-history-message').length === 1 &&
    workspaceSubagent.querySelector('.subagent-history-fallback').hidden`);
  await evaluate("fixture.calls.length=0;detail.open({...targetRecord,taskId:'second'})");
  await check('legacy task ID resolves only by exact scoped list membership', "fixture.calls.length===2&&fixture.calls[0][0]==='list'&&fixture.calls[1][1].agentId==='second'");
  await evaluate("fixture.mode='delayed-page';void detail.open({...targetRecord,agentId:'first'})");
  await evaluate("fixture.mode='normal';detail.open({...targetRecord,agentId:'second'})");
  await evaluate("fixture.release({ok:true,items:[{uuid:'stale',type:'assistant',message:{content:'不应显示的旧任务'}}]})");
  await settle();
  await check('late native response from the previous selection never overwrites the visible agent', `
    workspaceSubagent.textContent.includes('second') && !workspaceSubagent.textContent.includes('不应显示的旧任务')`);
  await evaluate("fixture.mode='missing';detail.open({...targetRecord,agentId:'second'})");
  await check('cleaned native history falls back to the captured task without opening a sibling', `
    workspaceSubagent.querySelector('.subagent-history-fallback').textContent.includes('查看文档清单') &&
    workspaceSubagent.querySelector('.subagent-history-fallback').textContent.includes('预览工作已开始') &&
    !workspaceSubagent.querySelector('.subagent-history-footer button:last-child').hidden`);
  await evaluate(`
    const capturedProtocol='<tool_call><function=Read><parameter=file_path>附录.md</parameter></function></tool_call>';
    const streamingItem={...targetRecord.item,childOutput:'正在核对引用。 '+capturedProtocol};
    detail.update({...targetRecord,agentId:'second',item:streamingItem});
    const sourceSelector='.subagent-history-fallback .subagent-record-source[data-kind="protocol"]';
    const originalSource=workspaceSubagent.querySelector(sourceSelector);
    originalSource.querySelector('summary').click();
    originalSource.querySelector('summary').focus();
    detail.update({...targetRecord,agentId:'second',item:{...streamingItem,childOutput:streamingItem.childOutput+'\\n附录已核对。'}});
  `);
  await check('streaming prose preserves the open source and keyboard focus while appending the continuation', `
    (() => {
      const source=workspaceSubagent.querySelector(sourceSelector);
      return source.open && source.querySelector('summary')===document.activeElement &&
        source.querySelector('pre').textContent===capturedProtocol && source.nextElementSibling?.textContent.includes('附录已核对');
    })()`);
  await evaluate("detail.update({...targetRecord,agentId:'second',item:{...streamingItem,childOutput:'保留一句。'}})");
  await check('a shorter replacement removes the previous raw source and prose tail', `
    !workspaceSubagent.querySelector(sourceSelector) &&
    workspaceSubagent.querySelector('.subagent-history-fallback > :last-child').querySelector('.subagent-history-text').textContent==='保留一句。' &&
    !workspaceSubagent.querySelector('.subagent-history-fallback').textContent.includes('附录已核对')`);
  await evaluate(`
    fixture.mode='tools';
    fixture.splitOffsets=[];
    fixture.visibleReply='已核对附录中的页码。';
    const frame=(uuid,block)=>({uuid,type:'assistant',message:{id:'msg-shared',role:'assistant',content:[block]}});
    const pages={
      0:[frame('frame-1',{type:'thinking',thinking:'internal fixture'}),
         frame('frame-2',{type:'redacted_thinking',data:'redacted fixture'})],
      2:[frame('frame-3',{type:'text',text:fixture.visibleReply})],
      3:[frame('frame-4',{type:'thinking',thinking:'trailing fixture'})]
    };
    fixture.toolPage=({offset})=>{
      fixture.splitOffsets.push(offset);
      const items=pages[offset];
      return {ok:true,items,nextOffset:offset+items.length,hasMore:offset<3};
    };
    detail.open({...targetRecord,agentId:'first',item:{status:'running',childOutput:fixture.visibleReply}});
  `);
  await check('a thinking-only first page leaves room for the captured reply and keeps pagination available', `
    !workspaceSubagent.querySelector('.subagent-history-messages').childElementCount &&
    workspaceSubagent.querySelector('.subagent-history-fallback').innerText.includes(fixture.visibleReply) &&
    !workspaceSubagent.querySelector('.subagent-history-footer button').hidden`);
  await evaluate("workspaceSubagent.querySelector('.subagent-history-footer button').click()"); await settle();
  await check('the later native text of the same model message replaces its captured copy', `
    workspaceSubagent.querySelector('.subagent-history-messages .subagent-history-text')?.textContent===fixture.visibleReply &&
    workspaceSubagent.querySelector('.subagent-history-fallback').hidden`);
  await evaluate("workspaceSubagent.querySelector('.subagent-history-footer button').click()"); await settle();
  await check('trailing thinking advances the cursor, with one visible native reply and no placeholder row', `
    fixture.splitOffsets.join(',')==='0,2,3' && workspaceSubagent.querySelector('.subagent-history-footer button').hidden &&
    workspaceSubagent.querySelectorAll('.subagent-history-message').length===1 &&
    workspaceSubagent.querySelector('.subagent-history-messages .subagent-history-text').textContent===fixture.visibleReply &&
    workspaceSubagent.querySelector('.subagent-history-fallback').hidden &&
    !workspaceSubagent.textContent.includes('没有可展示的文本') && !workspaceSubagent.textContent.includes('fixture')`);
  await evaluate(`
    fixture.mode = 'tools';
    fixture.toolPage = ({ agentId, offset }) => {
      const msg = (uuid, type, content) => ({uuid, type, message:{content}});
      const call = (id, file) => ({type:'tool_use', id, name:'Read', input:{file_path:'/project/' + file}});
      const result = (id, content, is_error=false) => ({type:'tool_result', tool_use_id:id, content, is_error});
      const a = msg('ab-calls', 'assistant', [call('call-a','附录.md'), call('call-b','正文.md')]);
      if (agentId === 'second') return {ok:true, hasMore:false, nextOffset:1,
        items:[msg('other-agent', 'user', [result('call-a','另一位的回执')])]};
      if (!offset) return {ok:true, hasMore:true, nextOffset:2,
        items:[msg('prompt','user','核对两份文件。\\n' + '确认引用的页码与文档一致。\\n'.repeat(36) + '最后核对附录来源。'), a]};
      return {ok:true, hasMore:false, nextOffset:6, items:[a,
        msg('both-results','user',[result('call-b','正文缺失',true), {type:'text',text:'请继续核对附录。'}, result('call-a','附录已找到')]),
        msg('orphan','user',[result('unknown','来源尚未归档')]),
        msg('answer','assistant','已完成附录核对。')]};
    };
    window.cards = () => [...workspaceSubagent.querySelectorAll('details.subagent-history-tool')];
    window.cardFor = id => cards().find(node => node.dataset.toolUseId === id);
    detail.open({...targetRecord,agentId:'first'});
  `);
  await check('two same-named calls remain distinct and pending before their result page', `
    cards().length === 2 && cards().every(n=>n.dataset.state === 'pending' && !n.open) &&
    cardFor('call-a').querySelector('summary').textContent.includes('附录.md') &&
    cardFor('call-b').querySelector('summary').textContent.includes('正文.md')`);
  await check('a long task starts folded', "workspaceSubagent.querySelector('details.subagent-history-prompt')?.open === false");
  await evaluate("workspaceSubagent.querySelector('.subagent-history-prompt summary').click()");
  await check('opening a long task reveals the final line', "workspaceSubagent.querySelector('.subagent-history-prompt[open]').innerText.includes('最后核对附录来源。')");
  await evaluate("workspaceSubagent.querySelector('.subagent-history-prompt summary').click()");
  await check('a long task can be folded again', "!workspaceSubagent.querySelector('.subagent-history-prompt').open");
  await evaluate("window.openCall=cardFor('call-a');openCall.querySelector('summary').click();workspaceSubagent.querySelector('.subagent-history-footer button').click()");
  await settle();
  await check('receipts match their tool IDs across pages while the selected disclosure stays open', `
    cards().length === 3 && cardFor('call-a')===openCall && openCall.open && openCall.dataset.state==='success' &&
    openCall.querySelector('[data-section="result"] pre').textContent==='附录已找到' &&
    cardFor('call-b').dataset.state==='error' &&
    cardFor('call-b').querySelector('[data-section="result"] pre').textContent==='正文缺失'`);
  await check('orphan results and user text mixed with tool replies retain their position', `
    cardFor('unknown').textContent.includes('来源尚未归档') &&
    workspaceSubagent.querySelectorAll('.subagent-history-messages .is-task-input').length===2 &&
    workspaceSubagent.querySelector('.subagent-history-messages').textContent.indexOf('请继续核对附录。') <
      workspaceSubagent.querySelector('.subagent-history-messages').textContent.indexOf('来源尚未归档')`);
  await evaluate("detail.open({...targetRecord,agentId:'second'})");
  await check('a reused tool ID in another agent never inherits the first agent’s inputs or results', `
    cards().length===1 && cardFor('call-a').textContent.includes('另一位的回执') &&
    !cardFor('call-a').querySelector('[data-section="input"]') && !workspaceSubagent.textContent.includes('附录已找到') &&
    !workspaceSubagent.querySelector('details.subagent-history-prompt')`);
  await evaluate(`
    fixture.argumentFixtures = {
      scalar: {'<file>':'<img src=x>资料.md', limit:0, enabled:false, optional:null, flag:'false', empty:''},
      nested: {options:{mode:'fast'}}, empty: {}, array: [0, false],
      long: {query:'x'.repeat(200)}, multiline: {command:'first\\nsecond'},
      wide: {a:1, b:2, c:3, d:4, e:5, f:6, g:7}
    };
    fixture.toolPage = () => ({ok:true, hasMore:false, nextOffset:1, items:[{uuid:'args', type:'assistant', message:{
      content: Object.entries(fixture.argumentFixtures).map(([id, input]) => ({type:'tool_use', id, name:'Inspect', input}))
    }}]});
    detail.open({...targetRecord,agentId:'first'});
  `);
  await check('small scalar arguments keep their exact names, distinct types and safe text', `
    (() => {
      const list = cardFor('scalar').querySelector('dl.subagent-tool-arguments');
      if (!list || list.querySelector('img')) return false;
      const keys = [...list.querySelectorAll('dt')].map(el => el.textContent);
      const values = [...list.querySelectorAll('dd')].map(el => [el.dataset.type, el.textContent]);
      return JSON.stringify(keys) === JSON.stringify(Object.keys(fixture.argumentFixtures.scalar)) &&
        JSON.stringify(values) === JSON.stringify([['string','<img src=x>资料.md'],['number','0'],['boolean','false'],
          ['null','null'],['string','"false"'],['string','""']]);
    })()`);
  await check('complex, empty and long inputs retain their complete formatted JSON', `
    Object.entries(fixture.argumentFixtures).filter(([id]) => id !== 'scalar').every(([id, input]) => {
      const section = cardFor(id).querySelector('[data-section="input"]');
      return !section.querySelector('dl') && section.querySelector('pre').textContent === JSON.stringify(input, null, 2);
    })`);
  await evaluate(`
    fixture.mode='missing';
    window.monitorOwner = {...targetRecord, agentId:'first', taskId:'agent-task', commands:[
      {id:'status-node',toolUseId:'shell-call',taskId:'shell-task',parentTaskId:'agent-task',title:'检查文件清单',status:'running',detail:'正在核对'},
      {id:'other',toolUseId:'unrelated',parentTaskId:'other-agent',title:'其他 Agent 的命令',status:'success'},
      {id:'stale',toolUseId:'old-epoch',parentTaskId:'agent-task',contextEpoch:1,title:'上一阶段的命令',status:'success'}]};
    detail.open(monitorOwner);
  `);
  await check('captured background commands survive unavailable native history and stay scoped to the selected agent and epoch',
    `cards().length===1 && cardFor('shell-call').dataset.state==='running' && cardFor('shell-call').textContent.includes('检查文件清单') && cardFor('shell-call').textContent.includes('正在核对')`);
  await evaluate(`
    window.runningCommand=cardFor('shell-call');runningCommand.open=true;
    Object.assign(monitorOwner.commands[0],{status:'error',error:'缺少项目清单'});
    detail.update(monitorOwner);
  `);
  await check('a command-only progress update changes its existing expanded row to its final state',
    `cardFor('shell-call')===runningCommand && runningCommand.open && runningCommand.dataset.state==='error' && runningCommand.querySelector('[data-section="background"]').textContent.includes('缺少项目清单')`);
  await evaluate(`
    fixture.mode='tools';fixture.toolPage=()=>new Promise(resolve=>{fixture.releaseCommand=resolve});
    void detail.open(monitorOwner);
  `);
  await evaluate(`
    window.beforeNative=cardFor('shell-call'); beforeNative.open=true;
    fixture.releaseCommand({ok:true,hasMore:false,nextOffset:2,items:[
      {uuid:'own-call',type:'assistant',message:{content:[{type:'tool_use',id:'shell-call',name:'Bash',input:{command:'check-list'}}]}},
      {uuid:'own-result',type:'user',message:{content:[{type:'tool_result',tool_use_id:'shell-call',content:'后台已启动'}]}}]});
  `);
  await settle();
  await check('the native transcript adopts the mounted command row with the SDK input and launch receipt plus the later task outcome',
    `cards().length===1 && cardFor('shell-call')===beforeNative && beforeNative.open && beforeNative.dataset.state==='error' &&
      beforeNative.closest('.subagent-history-messages') && beforeNative.querySelector('[data-section="input"]').textContent.includes('check-list') &&
      beforeNative.querySelector('[data-section="result"]').textContent.includes('后台已启动') && beforeNative.textContent.includes('缺少项目清单')`);
  await evaluate(`
    fixture.mode='normal';detail.open({...monitorOwner,agentId:'second',taskId:'second-task',itemId:'second-item',commands:[]});
  `);
  await settle();
  await check('opening another agent’s record releases the previous agent’s captured commands',
    `detail.selection().agentId==='second' && !cardFor('shell-call') && !workspaceSubagent.textContent.includes('缺少项目清单')`);
  // A supplement may put the agent row and its command in different process
  // segments. Exercise the same click handler and delta dispatcher as app.js.
  const appSource = fs.readFileSync(path.join(root, 'renderer/app.js'), 'utf8');
  await evaluate(fs.readFileSync(path.join(root, 'renderer/activity-stream.js'), 'utf8'));
  await evaluate(`
    const currentConv={id:'conversation-a'}, messagesEl=document.createElement('div');
    function runForJob(jobId){return jobId==='run-a'?fixture.liveRun:null} function scrollToBottom(){} function showToast(){}
    document.body.append(messagesEl);
    window.relayWorkspacePanel={
      openSubagent: record => detail.open(record), subagentSelection: () => detail.selection(),
      updateSubagent: record => {fixture.patches++;detail.update(record)}
    };
    ${appSource.slice(appSource.indexOf('function appendActivityState('), appSource.indexOf('// Only persisted, validated task metadata'))}
    ${appSource.slice(appSource.indexOf('// Activity actions retain'), appSource.indexOf('// Native branches preserve'))}
    fixture.mode='missing';fixture.patches=0;detail.close();
    const worker={id:'worker',type:'task',toolName:'Agent',agentId:'first',taskId:'agent-task',title:'文档核对',status:'running'};
    const other={id:'sibling',type:'task',toolName:'Agent',taskId:'other-agent',status:'running'};
    const cmd={id:'already-finished',type:'task',parentTaskId:'agent-task',taskId:'shell-task',toolUseId:'shell-call',
      toolName:'Bash',title:'清点附件',status:'running',resourceTaskId:'shell-resource',
      resources:[{name:'查看任务输出',uri:'obsolete'},{name:'核对清单',uri:'D:/fixture/summary.txt',kind:'file'}]};
    const thread=RelayActivity.createState({items:[worker,other,cmd]});
    const earlier=RelayActivity.createState({items:[worker]});
    const host=appendActivityState(earlier,true);
    host.dataset.jobId='run-a';host._turnActivityState=thread;
    host.dispatchEvent(new CustomEvent('relay:open-subagent',{detail:RelayActivity.subagentDetail(worker)}));
  `);
  await settle();
  await check('the production click on an earlier supplement segment resolves a command recorded in the complete turn',
    `cardFor('shell-call')?.textContent.includes('清点附件') && cardFor('shell-call').dataset.state==='running'`);
  await evaluate(`
    fixture.liveRun={convId:'conversation-a',jobId:'run-a',activityState:thread};fixture.actions=[];
    for (const key of ['stopClaudeTask','backgroundClaudeTask','openClaudeTaskResource']) {
      window.api[key]=async request=>{fixture.actions.push({key,...request});return {ok:true,kind:'file'}};
    }
    const buttons=()=>cardFor('shell-call').querySelector('.subagent-command-actions');
    cardFor('shell-call').open=true;
    buttons().querySelector('.process-task-stop').click();
    buttons().querySelector('.process-task-background').click();
    buttons().querySelector('.process-task-resource').click();
  `);
  await check('original stop, background and resource handlers receive their distinct native IDs, origin and registered URI',
    `buttons().querySelectorAll('.process-task-resource').length===1 && fixture.actions.length===3 &&
      fixture.actions.every(a=>a.convId==='conversation-a' && a.jobId==='run-a') &&
      fixture.actions[0].taskId==='shell-task' && fixture.actions[1].toolUseId==='shell-call' &&
      fixture.actions[2].taskId==='shell-resource' && fixture.actions[2].uri==='D:/fixture/summary.txt'`);
  await evaluate(`
    thread.contextEpoch=1;buttons().querySelector('.process-task-stop').click();buttons().querySelector('.process-task-background').click();
    thread.contextEpoch=0;
    const actual=thread.items.find(i=>i.id===cmd.id);
    const replacement={...actual,parentTaskId:'other-agent'};thread._tasks.set(actual.taskId,replacement);
    buttons().querySelector('.process-task-stop').click();thread._tasks.set(actual.taskId,actual);
    actual.isBackgrounded=true;syncSubagentHistoryEntry(host,thread,[actual]);
  `);
  await check('stale epochs and reassigned native task IDs cannot mutate another task, and an already backgrounded command loses its button',
    `fixture.actions.length===3 && !buttons().querySelector('.process-task-background') && !!buttons().querySelector('.process-task-stop')`);
  await evaluate(`
    fixture.patches=0;
    const unrelated={get items(){throw Error('unrelated update scanned the full turn')}};
    syncSubagentHistoryEntry(host, unrelated, [other]);
    const changedCommand=thread.items.find(i=>i.id===cmd.id);
    changedCommand.status='success';
    syncSubagentHistoryEntry(host,unrelated,[changedCommand]);
  `);
  await check('the production dispatcher skips unrelated deltas and updates a known command without rescanning its turn',
    `fixture.patches===1 && cardFor('shell-call').dataset.state==='success'`);
  await evaluate("fixture.liveRun=null;buttons().querySelector('.process-task-resource').click()");
  await check('a completed command keeps historical resource access and releases live controls',
    `fixture.actions.length===4 && fixture.actions.at(-1).key==='openClaudeTaskResource' && !buttons().querySelector('.process-task-stop,.process-task-background')`);
  await evaluate("detail.close();syncSubagentHistoryEntry(host,unrelated,[cmd])");
  await check('closing the work record prevents even an owned update from scanning its source', 'fixture.patches===1');
  report.ok = true;
}).catch(error => { report.ok = false; report.errors.push(error.stack || String(error)); }).finally(() => { clearTimeout(deadline); save(); win?.destroy(); app.exit(report.ok ? 0 : 1); });
