'use strict';
const {app,BrowserWindow,session}=require('electron');
const fs=require('node:fs'),path=require('node:path'),{pathToFileURL}=require('node:url');
const root=path.resolve(__dirname,'..'),out=path.join(root,'.codex-tmp/idle-stall-2026-10-13');
fs.mkdirSync(out,{recursive:true});app.setPath('userData',path.join(out,'history-lazy-profile'));app.commandLine.appendSwitch('disable-gpu');
let win;const result={checks:{},errors:[]};const save=()=>fs.writeFileSync(path.join(out,'activity-history-lazy-smoke.json'),JSON.stringify(result,null,2));
const deadline=setTimeout(()=>{result.errors.push('90-second fixture timeout');save();app.exit(1)},90000);
async function runChecks(){
 const checks=window.historyLazyChecks={};const check=(name,value)=>{checks[name]=!!value;if(!value)throw Error(name)};
 const A=RelayActivity,host=document.createElement('div');document.body.append(host);
 const state=(phase='complete',suffix='')=>A.createState({phase,items:[
  {id:'read'+suffix,type:'tool',toolName:'Read',toolUseId:'read'+suffix,title:'Read synthetic data',status:phase==='running'?'running':'success',input:{file_path:'synthetic.txt'},result:('Exact original result '+suffix+'\n').repeat(200)},
  {id:'note'+suffix,type:'narration',status:'success',result:'Visible synthetic narration '+suffix},
 ]});
 const old=state(),el=A.createElement(old,{collapsed:true,deferCollapsed:true});host.append(el);
 check('completed collapsed history creates summary without rows',el.querySelectorAll('.process-item').length===0&&el._processItemsDeferred);
 check('complete original state retained',el._processState.items[0].result===old.items[0].result&&el._processState.items.length===2);
 const newer=state();newer.items[0].result='Updated result before first expansion';A.updateElement(el,newer);
 check('updates before first expansion remain deferred',el.querySelectorAll('.process-item').length===0);
 el.querySelector('.process-summary').click();
 check('first expansion mounts all items',el.querySelectorAll('.process-item').length===2&&!el._processItemsDeferred);
 const row=el.querySelector('[data-process-id="read"]');row.click();await new Promise(r=>setTimeout(r,320));
 check('inspector keeps exact newest content for selection and copy',row.querySelector('.is-result .process-inspect-code').textContent==='Updated result before first expansion');
 check('inspector is interactive',row.classList.contains('is-expanded')&&row.getAttribute('aria-expanded')==='true'&&!row.querySelector('.process-inspector').inert);
 const selection=window.getSelection(),range=document.createRange();range.selectNodeContents(row.querySelector('.is-result .process-inspect-code'));selection.removeAllRanges();selection.addRange(range);
 check('copy selection retains full detail text',String(selection)==='Updated result before first expansion');selection.removeAllRanges();
 el.querySelector('.process-summary').click();el.querySelector('.process-summary').click();
 check('fold reopen preserves row identity and inspector expansion',row===el.querySelector('[data-process-id="read"]')&&row.classList.contains('is-expanded'));
 const resumed=A.createElement(state(),{collapsed:true,deferCollapsed:true});host.append(resumed);
 const resumedState=state('running');resumedState.items.push({id:'new-live',type:'narration',status:'running',result:'Latest event after resume'});A.updateElement(resumed,resumedState);
 check('resumed live process mounts without waiting for click',resumed.querySelectorAll('.process-item').length===3&&!resumed._processItemsDeferred);
 check('resumed process includes newest event',resumed.textContent.includes('Latest event after resume'));
 const live=A.createElement(state('running'),{collapsed:true,deferCollapsed:true});host.append(live);
 check('active streams never defer their rows',live.querySelectorAll('.process-item').length===2&&!live._processItemsDeferred);
 const noOpt=A.createElement(state(),{collapsed:true});host.append(noOpt);
 check('existing callers keep eager rendering unless explicitly opted in',noOpt.querySelectorAll('.process-item').length===2);
 const groupHost=document.createElement('div');document.body.append(groupHost);
 const p=A.createElement(state('complete','p'),{collapsed:true,deferCollapsed:true,taskKey:'same-task',segment:'previous'}),q=A.createElement(state('complete','q'),{collapsed:true,deferCollapsed:true,taskKey:'same-task'});
 groupHost.append(p);A.syncTaskSummary(p);groupHost.append(q);A.syncTaskSummary(q);
 check('all restored paused segments initially defer',p.querySelectorAll('.process-item').length===0&&q.querySelectorAll('.process-item').length===0);
 p.querySelector('.process-summary').click();
 check('one task header mounts every linked segment on expansion',p.querySelectorAll('.process-item').length===2&&q.querySelectorAll('.process-item').length===2&&!p.classList.contains('is-collapsed')&&!q.classList.contains('is-collapsed'));
 const autoHost=document.createElement('div');document.body.append(autoHost);
 const first=A.createElement(state('complete','first'),{collapsed:true,deferCollapsed:true,taskKey:'auto-task',segment:'previous'}),last=A.createElement(state('complete','last'),{collapsed:true,deferCollapsed:true,taskKey:'auto-task'});
 autoHost.append(first);A.syncTaskSummary(first);autoHost.append(last);A.syncTaskSummary(last);A.updateElement(last,state('running','last'));
 check('automatic resumed group expansion mounts previously deferred segments',first.querySelectorAll('.process-item').length===2&&last.querySelectorAll('.process-item').length===2&&!first.classList.contains('is-collapsed')&&!last.classList.contains('is-collapsed'));
 const saved={id:'lazy-history-search',title:'Synthetic search',model:'opus',turns:[{runId:'saved-run',ts:'2026-10-13T01:00:00Z',user:'Saved user text',assistant:'Saved searchable answer',status:'complete',activity:A.serialize(state())}]};
 await window.api.history.save(saved);await loadConversation(saved.id,{turnIndex:0,side:'assistant'});await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
 check('history search still locates final answer',!!messagesEl.querySelector('.message.assistant[data-turn="0"].search-hit'));
 check('history search leaves unrelated process deferred',messagesEl.querySelectorAll('.process-item').length===0);
 check('historical final answer stays visible',messagesEl.textContent.includes('Saved searchable answer'));

 const warn = { type: 'system', subtype: 'session_writes_lost', uuid: 'warning', session_id: 'sdk',
   error_code: 'ENOSPC', lost: ['transcript'], transcript_session_ids: ['sdk'] };
 const other = { runId: 'later', ts: '2026-10-13T01:02:00Z', user: 'Later turn', assistant: 'Later answer', status: 'complete' };
 saved.turns.push(other);
 await window.api.history.save(saved);
 await loadConversation(saved.id, null, {forceReload:true});
 const snapshot = { conversationId:saved.id, runId:saved.turns[0].runId, turnTs:saved.turns[0].ts, sdkSessionWritesLost:warn };
 uiFixture.emit('history.onBackgroundTurnChanged', {...snapshot,turnTs:other.ts});
 check('late native warning ignores a mismatched turn timestamp', !messagesEl.querySelector('.turn-storage-warning'));
 uiFixture.emit('history.onBackgroundTurnChanged', snapshot);
 uiFixture.emit('history.onBackgroundTurnChanged', snapshot);
 const warningForFirst = () => messagesEl.querySelector('.turn-background[data-turn="0"] .turn-storage-warning');
 check('duplicate late native warning displays once on the original turn', messagesEl.querySelectorAll('.turn-storage-warning').length===1
   && warningForFirst()?.textContent.includes('原生会话历史可能不完整') && !messagesEl.querySelector('.turn-background[data-turn="1"]'));
 check('native warning is visible with process details collapsed', warningForFirst().getBoundingClientRect().height>0
   && !messagesEl.querySelector('.process-item') && messagesEl.textContent.includes('Saved searchable answer'));
 saved.turns[0].sdkSessionWritesLost=warn;
 await window.api.history.save(saved); await loadConversation(saved.id,null,{forceReload:true});
 check('reopening history restores the native warning and both completed answers', warningForFirst()?.textContent.includes('磁盘空间不足')
   && messagesEl.textContent.includes('Saved searchable answer') && messagesEl.textContent.includes('Later answer'));
 const monitorUpdate = { conversationId: saved.id, runId: other.runId, turnTs: other.ts };
 const secondPanel = () => messagesEl.querySelector('.turn-background[data-turn="1"]');
 uiFixture.emit('history.onBackgroundTurnChanged', { ...monitorUpdate, backgroundActivity: { status: 'running' } });
 check('running Monitor adds no footer or layout space', !secondPanel());
 uiFixture.emit('history.onBackgroundTurnChanged', { ...monitorUpdate, backgroundActivity: { status: 'completed' } });
 check('completed Monitor adds no footer or layout space', !secondPanel());
 const recycled = { status: 'recycled', reason: '本轮回复结束时仍有 1 个后台任务' };
 uiFixture.emit('history.onBackgroundTurnChanged', { ...monitorUpdate, backgroundActivity: recycled });
 check('recycling leaves the conversation and the other turn’s warning intact', !secondPanel() && !!warningForFirst());
 for (const status of ['running', 'completed', 'recycled']) {
   other.backgroundActivity = status === 'recycled' ? recycled : { status };
   await window.api.history.save(saved); await loadConversation(saved.id, null, {forceReload:true});
   check('historical ' + status + ' Monitor leaves the answer with no footer', !secondPanel() && messagesEl.textContent.includes(other.assistant));
 }
 uiFixture.emit('history.onBackgroundTurnChanged', { ...monitorUpdate, backgroundOutput: [{ id: 'late', text: '**预览已生成**' }] });
 check('late output remains visible with only its heading and Markdown', secondPanel()?.querySelector('strong')?.textContent === '预览已生成'
   && secondPanel().children.length === 2 && !secondPanel().textContent.includes(recycled.reason));
 startNewConv(); inputEl.value = 'Synthetic split stream'; await send();
 const run = runs.get(currentConv.id), emit = event => handleClaudeEvent({ jobId: run.jobId, type: 'stream_event', event });
 const token = text => emit({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
 emit({ type: 'message_start', message: { id: 'opening' } });
 token('Opening paragraph.'); syncRunOutputActivity(run, true);
 const opening = run.activityEl.querySelector('.is-narration'), initialItems = run.activityState.items;
 emit({ type: 'content_block_stop', index: 0 }); emit({ type: 'message_stop' });
 emit({ type: 'message_start', message: { id: 'split-stream' } });
 emit({ type: 'content_block_start', index: 0, content_block: { type: 'text' } });
 token('Selected earlier text.'); syncRunOutputActivity(run, true, true);
 check('new chronological narration appends after the first row without reprojecting history',
   initialItems === run.activityState.items && opening === run.activityEl.querySelector('.is-narration')
   && opening.nextElementSibling.textContent.includes('Selected earlier text.'));
 applyRunSupplement(run, { id: 'split', text: 'Add detail', status: 'queued',
   presentation: RelaySupplementTimeline.capture(run.outputState) });
 token(' Later paragraph'); syncRunOutputActivity(run, true, true);
 const views = run.supplementTimeline.segments, before = views.get('start').activity, after = views.get('after:split').activity;
 const previousText = [...before.querySelectorAll('.conversation-narration')].at(-1), laterText = after.querySelector('.conversation-narration');
 const selected = document.createRange(); selected.selectNodeContents(previousText);
 selection.removeAllRanges(); selection.addRange(selected);
 const observer = new MutationObserver(() => {}); observer.observe(before, { attributes:true, characterData:true, subtree:true, childList:true });
 const originalItems = run.activityState.items;
 token(' grows.'); syncRunOutputActivity(run, true, true);
 check('continued narration updates only the later segment and preserves selection across the input',
   run.activityState.items === originalItems && !observer.takeRecords().length
   && String(selection) === 'Selected earlier text.' && laterText.textContent.includes('Later paragraph grows.'));
 observer.disconnect(); selection.removeAllRanges();
 before.querySelector('.process-summary').click();
 token(' Folded update.'); syncRunOutputActivity(run, true, true);
 check('manually folded live segments stay folded for subsequent tokens',
   before.classList.contains('is-collapsed') && after.classList.contains('is-collapsed'));
 before.querySelector('.process-summary').click();
 check('reopening a live segment restores the newest text without duplicating old narration',
   after.textContent.includes('Later paragraph grows. Folded update.') && before.querySelectorAll('.conversation-narration').length === 2);
 host.remove();groupHost.remove();autoHost.remove();
 startNewConv(); inputEl.value = '后台处理 900 条示例记录，每完成 300 条汇报进度，完成后生成汇总。'; await send();
 const batch = runs.get(currentConv.id);
 const observe = event => handleClaudeEvent({ ...event, jobId: batch.jobId });
 observe({ type: 'assistant', message: { id: 'monitor-use', content: [{ type: 'tool_use', id: 'watch-progress',
   name: 'Monitor', input: { description: '监控批处理进度' } }] } });
 observe({ type: 'user', tool_use_result: { taskId: 'preview-monitor', timeoutMs: 60000 },
   message: { content: [{ type: 'tool_result', tool_use_id: 'watch-progress', content: '已开始监控' }] } });
 observe({ type: 'system', subtype: 'task_started', task_type: 'local_monitor', task_id: 'preview-monitor',
   tool_use_id: 'watch-progress', description: '监控批处理进度（每 300 条汇报一次）', is_backgrounded: true });
 observe({ type: 'assistant', message: { id: 'batch-progress', content: [{ type: 'text', text: '已处理 300 / 900 条记录。下一次将在第 600 条时汇报进度。' }] } });
 observe({ type: 'result', subtype: 'success', relay_pending_background_tasks: 1, num_turns: 2,
   result: '已处理 300 / 900 条记录。下一次将在第 600 条时汇报进度。' });
 uiFixture.emit('history.onBackgroundTurnChanged', { conversationId: batch.convId, runId: batch.jobId,
   turnTs: batch.turn.ts, backgroundActivity: { status: 'running' } });
 syncRunOutputActivity(batch, true, true);
 check('a live Monitor keeps its progress row and stop action without adding a status footer', batch.turn.backgroundActivity?.status === 'running'
   && [...messagesEl.querySelectorAll('.process-item')].some(row => row.textContent.includes('监控批处理进度') && row.querySelector('.process-task-stop'))
   && !messagesEl.querySelector('.turn-background'));
 await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
 return checks;
}
app.whenReady().then(async()=>{
 session.defaultSession.webRequest.onBeforeRequest((d,done)=>done({cancel:/^https?:/i.test(d.url)}));
 const fixture=fs.readFileSync(path.join(root,'test/ui-api-fixture.js'),'utf8');
 const html=fs.readFileSync(path.join(root,'renderer/index.html'),'utf8').replace('<head>','<head><base href="'+pathToFileURL(path.join(root,'renderer')+path.sep).href+'"><script>'+fixture+'</script>');
 const page=path.join(out,'history-lazy-fixture.html');fs.writeFileSync(page,html);
 win=new BrowserWindow({width:1200,height:850,show:false,webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true,backgroundThrottling:false}});await win.loadFile(page);win.showInactive();
 await win.webContents.executeJavaScript("new Promise((resolve,reject)=>{let n=0;const tick=()=>{if(typeof providerRoutingLoaded!=='undefined'&&providerRoutingLoaded&&!restoringActiveRuns)return resolve();if(++n>500)return reject(Error('boot'));setTimeout(tick,20)};tick()})");
 result.checks=await win.webContents.executeJavaScript('('+runChecks.toString()+')()');result.errors=await win.webContents.executeJavaScript('uiFixture.errors');result.ok=!result.errors.length&&Object.values(result.checks).every(Boolean);
 if (result.ok) fs.writeFileSync(path.join(out, 'monitor-progress.png'), (await win.webContents.capturePage()).toPNG());
 save();clearTimeout(deadline);win.destroy();app.exit(result.ok?0:1);
}).catch(async e=>{result.errors.push(e.stack);try{result.checks=await win?.webContents.executeJavaScript('window.historyLazyChecks||{}')}catch(_){}save();clearTimeout(deadline);win?.destroy();app.exit(1)});
