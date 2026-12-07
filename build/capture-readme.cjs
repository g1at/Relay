'use strict';
// README images: real production renderer with wholly synthetic in-memory data.
// No Relay main process, preload, user profile, provider or external network.
const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
const output = path.join(root, '.codex-tmp', 'readme-capture');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', path.join(output, 'isolated-profile'));
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('force-device-scale-factor', '1');
let win;
const requests = [];
const screenshots = [];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const sourceFiles = ['renderer/index.html', 'renderer/app.js', 'renderer/styles.css', 'renderer/window-chrome.css', 'renderer/plugins-page.css', 'renderer/memory-page.css', 'renderer/workspace-panel.css', 'renderer/mini.html', 'renderer/mini-chat.js', 'renderer/mini-chat.css', 'test/ui-api-fixture.js', 'test/workspace-api-fixture.js', 'test/plugins-api-fixture.js'];
const sourceHashes = Object.fromEntries(sourceFiles.map(file=>[file,hash(fs.readFileSync(path.join(root,file)))]));
const evaluate = code => win.webContents.executeJavaScript(code).catch(error => {
  console.error('Renderer evaluation failed:', code.slice(0, 250));
  throw error;
});
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function settle() {
  await wait(500);
  await evaluate("document.getAnimations().forEach(a=>{if(a.effect?.getComputedTiming().iterations!==Infinity)try{a.finish()}catch(_){}});new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))");
}
async function waitFor(code) {
  await evaluate(`new Promise((resolve,reject)=>{const end=Date.now()+10000;function tick(){if(${code})return resolve();if(Date.now()>end)return reject(Error(${JSON.stringify(code)}));setTimeout(tick,30)}tick()})`);
}
async function capture(name) {
  await settle();
  await win.webContents.capturePage(); // Prewarm Chromium capture after page/view transitions.
  await wait(180);
  await settle();
  const png=(await win.webContents.capturePage()).toPNG();
  fs.writeFileSync(path.join(output,name+'.png'),png);
  const state=await evaluate(`({theme:document.documentElement.dataset.theme,chromeTheme:document.documentElement.dataset.windowChromeTheme,chromeBackground:getComputedStyle(document.getElementById('windowChrome') || document.documentElement).backgroundColor,canvas:getComputedStyle(document.documentElement).getPropertyValue('--surface-canvas').trim(),horizontalOverflow:document.documentElement.scrollWidth>innerWidth,finiteAnimationsRunning:document.getAnimations().filter(a=>a.playState==='running'&&a.effect?.getComputedTiming().iterations!==Infinity).length})`);
  screenshots.push({file:name+'.png',sha256:hash(png),bytes:png.length,...state});
}
function installWebsiteData() {
  localStorage.clear();
  localStorage.setItem('relay.workspace-panel.width.v1','630');
  localStorage.setItem('relay.sidebar.layout.v2',JSON.stringify({version:2,width:208,collapsed:false}));
  localStorage.setItem('relay.workspace-file-layout.v1',JSON.stringify({version:1,width:180,collapsed:true}));
  const base=window.api;
  const project = { id: 'demo-reading', name: '阅读活动', path: 'C:/Relay-Demo/阅读活动' };
  const report = `# 周末阅读活动筹备清单

周六下午在社区阅览室举办。读者可自带一本书参加交换，每场限 24 人。

## 当天安排

| 时间 | 环节 | 准备事项 |
| --- | --- | --- |
| 13:45 | 签到换书 | 打印名单，准备书签 |
| 14:00 | 分组共读 | 摆好四组桌椅 |
| 14:40 | 读者分享 | 每组推荐一本书 |

## 周五前确认

- **报名**：周五 18:00 截止，请志愿者导出最终名单。
- **分组**：每组 6 人，现场保留一个安静阅读区。
- **书单**：在入口张贴推荐书目，方便第一次参加的读者选择。

## 待确认

阅览室投影仪是否可用？如果不方便投影，就把分享问题印在每组桌卡上。
`;
  const files = {
    '筹备清单.md': report,
    '读者访谈.md': '# 读者访谈\n\n第一次参加的读者希望提前收到活动书单。',
    '推荐书单.md': '# 推荐书单\n\n每组在分享环节推荐一本书。',
  };
  const items = [
    { file: 'weekly-review.md', name: '周报格式', description: '先写本周决定，再列负责人和下周行动。', type: 'user', scope: 'global' },
    { file: 'event-notice.md', name: '活动通知要包含什么', description: '写明时间、地点、报名截止时间，以及是否需要自带书籍。', type: 'reference', scope: 'project', projectId: project.id },
    { file: 'group-size.md', name: '现场分组人数', description: '每组最多 6 人，给第一次参加的读者留一个安静阅读区。', type: 'project', scope: 'project', projectId: project.id },
    { file: 'meeting-notes.md', name: '会议记录习惯', description: '待确认的问题单独列出，保留讨论过的备选方案。', type: 'user', scope: 'global' },
  ];
  const overrides = {
    projects: { list: async () => ({ ok: true, projects: [project], workspace: 'C:/Relay-Demo' }) },
    workspace: {
      resolve: async () => ({ ok: true, root: project.path }),
      list: async () => ({ ok: true, entries: Object.entries(files).map(([name, content]) => ({
        name, path: name, type: 'file', size: new TextEncoder().encode(content).length,
      })) }),
      read: async ({ path }) => ({ ok: true, path, content: files[path] }),
      readLink: async () => ({ ok: true, kind: 'file', absolutePath: project.path + '/筹备清单.md', content: report }),
      onTerminalEvent: () => () => {},
    },
    settings: {
      ...base.settings,
      read: async () => {
        const settings = await base.settings.read();
        return { ...settings, app: { ...settings.app, relayInstructions: '请用中文。汇总活动资料时，保留来源和需要我确认的问题。' } };
      },
    },
    memory: {
      list: async () => ({ ok: true, items: items.map(item => ({ ...item, revision: '1', status: 'active' })) }),
      archived: async () => ({ ok: true, items: [
        { file: 'past-venue.md', archiveId: 'archived-venue', meta: { name: '上期活动场地', scope: 'project', projectId: project.id } },
      ] }),
    },
  };
  window.api=new Proxy(base,{get(target,key){return overrides[key]||target[key]}});
  window.websiteSynthetic={project,files,memory:items,allDataSynthetic:true};
}
app.whenReady().then(async()=>{
  session.defaultSession.webRequest.onBeforeRequest((details,done)=>{if(/^https?:/i.test(details.url))requests.push(details.url);done({cancel:/^https?:/i.test(details.url)});});
  const fixture=['ui-api-fixture.js','workspace-api-fixture.js','plugins-api-fixture.js'].map(x=>fs.readFileSync(path.join(root,'test',x),'utf8')).join('\n')+'\n('+installWebsiteData.toString()+')();';
  const html=fs.readFileSync(path.join(root,'renderer/index.html'),'utf8').replace('<head>','<head><base href="'+pathToFileURL(path.join(root,'renderer')+path.sep).href+'"><script>'+fixture+'</script>');
  const file=path.join(output,'isolated-fixture.html');fs.writeFileSync(file,html);
  win=new BrowserWindow({width:1680,height:1050,frame:false,show:false,webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true,backgroundThrottling:false}});
  win.webContents.on('console-message', (_event, level, message) => { if (level >= 2) console.error(message); });
  await win.loadFile(file);
  win.webContents.setZoomFactor(1.25);
  await waitFor('providerRoutingLoaded&&!restoringActiveRuns&&!!relayWorkspacePanel');
  await evaluate(`(async()=>{
    const {project} = websiteSynthetic;
    const conv = { id: 'reading-plan', projectId: project.id, title: '周末阅读活动筹备', mode: 'plain', model: 'opus',
      memoryMode: 'read', workingDir: {path: project.path, name: project.name}, turns: [{
        user: '把读者访谈和推荐书单整理成周六的活动清单，待确认的事情也标出来。',
        assistant: '已整理好《筹备清单》，右侧可以查看当天的安排。\\n\\n- **报名**：按 24 人准备，周五 18:00 收齐名单。\\n- **分组**：安排四组，每组六人。\\n- **分享**：每组推荐一本书，提前准备桌卡。\\n\\n还要确认阅览室能否使用投影仪。我把纸质桌卡作为备选方案写进了清单。',
        status: 'complete',
      }] };
    await api.history.save(conv);await loadConversation(conv.id);
    inputEl.value='把报名截止时间和自带书籍的要求写进通知。';inputEl.dispatchEvent(new Event('input',{bubbles:true}));
    await relayWorkspacePanel.openFileLink({href:project.path+'/筹备清单.md'});
  })()`);
  await waitFor("document.querySelector('#workspacePreviewBody h1')?.textContent === '周末阅读活动筹备清单'");
  if ((await evaluate('relayWorkspacePanel.getState().tabs.length')) !== 1) throw new Error('Expected one document tab');
  await capture('workspace-light');
  await evaluate("applyThemeToDOM('dark')");
  await waitFor("document.documentElement.dataset.theme==='dark'&&document.documentElement.dataset.windowChromeTheme==='dark'");
  await capture('workspace-dark');
  await evaluate("applyThemeToDOM('light')");
  await evaluate("relayWorkspacePanel.close();openSettings('memory')");
  await waitFor("document.querySelectorAll('#memorySection .dp-item').length===4");
  await waitFor("document.querySelector('[data-memory-tab=trash] .mem-count')?.textContent === '1' && !!document.querySelector('.mem-footer-actions [data-memory-maintenance]')");
  await capture('memory');
  await evaluate("document.getElementById('btnPlugins').click()");
  await waitFor("document.querySelectorAll('#skillSection > [data-list] > .dp-item:not(.skill-list-skeleton)').length===6");
  await capture('skills');
  const evidence=await evaluate('({errors:uiFixture.errors,synthetic:websiteSynthetic.allDataSynthetic,fixtureCalls:uiFixture.calls,hasNode:typeof require!=="undefined",hasProcess:typeof process!=="undefined",settingsWrites:workspaceFixture.settingsWrites,pluginWrites:pluginsFixture.writes})');
  const miniSeed=`(()=>{
    localStorage.clear();const base=api;
    const snapshot={running:false,pinned:true,brand:{name:'Relay',theme:'light'},conversation:{id:'reading-notice',model:'sonnet',
      turns:[{user:'帮我写一段周末阅读活动的报名提醒，发在读者群里。',assistant:'**周六共读，报名到周五 18:00 截止。**\\n\\n周六 13:45 起在社区阅览室签到，14:00 开始分组共读。欢迎带一本喜欢的书来交换。\\n\\n本场共 24 个名额。想参加的读者请在群里接龙，方便我们提前分组。',status:'complete'}]}};
    window.api=new Proxy(base,{get(target,key){
      if(key==='mini')return{state:async()=>snapshot,brand:async()=>snapshot.brand,onState:()=>()=>{},onFocus:()=>()=>{},resize:async()=>({ok:true})};
      if(key==='providers')return new Proxy(target.providers,{get(original,method){return method==='list'?async()=>({ok:true,routes:uiFixture.routes}):original[method];}});
      return target[key];
    }});
  })();`;
  const miniHtml=fs.readFileSync(path.join(root,'renderer/mini.html'),'utf8').replace('<head>','<head><base href="'+pathToFileURL(path.join(root,'renderer')+path.sep).href+'"><script>'+fs.readFileSync(path.join(root,'test/ui-api-fixture.js'),'utf8')+miniSeed+'</script>');
  const miniFile=path.join(output,'mini-fixture.html');fs.writeFileSync(miniFile,miniHtml);
  const oldWin=win;win=new BrowserWindow({width:800,height:780,frame:false,show:false,transparent:true,webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true,backgroundThrottling:false}});oldWin.destroy();
  await win.loadFile(miniFile);win.webContents.setZoomFactor(1.5);
  await waitFor("!!document.querySelector('.mini-answer:not([hidden])')");
  await evaluate("document.getElementById('miniInput').value='压缩成一条不超过 80 字的群公告';document.getElementById('miniInput').dispatchEvent(new Event('input',{bubbles:true}))");
  await capture('quick-chat');
  const miniErrors = await evaluate('uiFixture.errors');
  if (miniErrors.length) throw new Error(JSON.stringify(miniErrors));

  const sourceUnchanged=sourceFiles.every(file=>hash(fs.readFileSync(path.join(root,file)))===sourceHashes[file]);
  fs.writeFileSync(path.join(output,'capture-evidence.json'),JSON.stringify({capturedAt:new Date().toISOString(),renderer:'renderer/index.html and production scripts, unchanged',appVersion:JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8')).version,dataSource:'In-memory ui-api-fixture.js + workspace-api-fixture.js + plugins-api-fixture.js + installWebsiteData()',networkPolicy:'All HTTP(S) blocked',blockedRequests:requests,imageSize:[1680,1050],pageZoom:1.25,captureWarmup:true,finiteAnimationsFinished:true,sourceHashes,sourceUnchanged,screenshots,...evidence},null,2));
  if (evidence.errors.length || requests.length || !sourceUnchanged || screenshots.some(s=>s.horizontalOverflow)) throw new Error('Screenshot validation failed; inspect capture-evidence.json');
  console.log(JSON.stringify({ output, screenshots: screenshots.map(s=>s.file), errors: evidence.errors, blockedRequests: requests, sourceUnchanged }));
  win.destroy();app.exit(0);
}).catch(async error=>{console.error(error.stack);if(win){try{await capture('failure');}catch(_){} }app.exit(1)});
