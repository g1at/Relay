'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { findCompletedSkillSuggestion, createSkillPresentationReceipts, refreshAfterSkillPublication } = require('../src/main/skills/skill-use-reminder');
const { registerSkillDraftIpc } = require('../src/main/skills/skill-draft-ipc');
const { create } = require('../renderer/skill-use-reminder');

const task = { conversationId: 'meeting', runId: 'run-1' }, other = { conversationId: 'other', runId: 'run-2' };
const rule = '每条决议注明负责人。';
const learning = { eligible: true, rule, taskCount: 2, contexts: [other, task] };
const draft = { id: 'draft-1', skillName: 'notes', fingerprint: 'hash', status: 'draft', canPublish: true, readiness: 'ready', learning };
const event = (item = draft, context = task) => ({ ...context, type: 'skillDraft.created', draft: item });
const host = (items = [draft]) => ({ reconcileCandidates: async ids => items.filter(item => ids.includes(item.id)) });

test('completion checks its own candidate and independent evidence, including a new skill without a live hash', async () => {
  const lookup = async (item, context = task) => findCompletedSkillSuggestion(host([item]), { ...context, id: item.id });
  const eligible = await lookup({ ...draft, operation: 'create', currentTreeHash: null });
  assert.equal(eligible.rule, rule);
  assert.deepEqual(eligible.contexts, learning.contexts);
  assert.equal(eligible.receipt.length, 64);
  for (const changes of [{ learning: undefined }, { learning: { ...learning, eligible: false } },
    { status: 'published' }, { readiness: 'conflict' }, { canPublish: false }]) assert.equal(await lookup({ ...draft, ...changes }), null);
  assert.equal(await lookup(draft, { ...task, runId: 'another-run' }), null);
});

test('only an actual display from the issuing window establishes a referent for “以后都这样做”', () => {
  const receipts = createSkillPresentationReceipts();
  const receipt = { id: draft.id, fingerprint: draft.fingerprint, skillName: draft.skillName, ...task, rule };
  const token = receipts.issue(3, receipt);
  assert.equal(receipts.last(task.conversationId, task.runId, 3), null);
  assert.equal(receipts.present(2, token), false);
  assert.equal(receipts.present(3, token), true);
  assert.equal(receipts.last(task.conversationId, task.runId, 3), receipt);
  assert.equal(receipts.shown(2, token), null);
  assert.equal(receipts.present(3, receipts.issue(3, { ...receipt, id: 'another' })), false);
  receipts.dismiss(2, token);
  assert.equal(receipts.shown(3, token), receipt);
  receipts.dismiss(3, token);
  assert.equal(receipts.last(task.conversationId, task.runId, 3), null);
});

function renderer(store = new Map()) {
  const node = () => ({ hidden: true, setAttribute(key, value) { this[key] = value; }, append(...els) { this.children.push(...els); },
    replaceChildren(...els) { this.children = els; }, children: [], isConnected: true });
  const controls = Object.fromEntries(['adopt','skip','evidence','diff','undo','dismiss'].map(name => [name, { ...node(), dataset: { reminderAction: name } }]));
  const elements = Object.fromEntries(['title','text','evidence','sources'].map(name => [name,node()]));
  const mount = { ...node(), ownerDocument: { createElement: node }, querySelector: sel => elements[sel.match(/reminder-(\w+)/)[1]],
    querySelectorAll: () => Object.values(controls) };
  const calls = [], state = { context: task, visible: true, foreground: true, running: false, observer: null }, items = [draft];
  const receipts = createSkillPresentationReceipts();
  const api = {
    afterTurn: async ref => {
      calls.push(['lookup',ref.id]);
      const suggestion = await findCompletedSkillSuggestion(host(items), ref);
      return { ok: true, suggestion: suggestion && { ...suggestion, token: receipts.issue(1, suggestion) } };
    },
    presented: async token => { calls.push(['shown']); return { ok: receipts.present(1, token) }; },
    skipPresented: async token => { calls.push(['skip']); receipts.dismiss(1, token); return { ok: true }; },
    publishPresented: async token => {
      const selected = receipts.shown(1, token); calls.push(['publish', selected?.id]);
      return { ok: !!selected, result: { history: { id: 'version-1' } } };
    },
    rollback: async (...args) => { calls.push(['undo', ...args]); return { ok: true }; },
  };
  const ui = create({ api, mount, storage: { getItem: k => store.get(k), setItem: (k, v) => store.set(k, v) },
    visible: () => state.visible, foreground: () => state.foreground, currentTask: () => state.context, running: () => state.running,
    place: () => {}, watchVisible: fn => { state.observer = fn; return () => { state.observer = null; }; },
    showTask: entry => calls.push(['source',entry.runId]), showDiff: item => calls.push(['diff',item.id]), toast: text => calls.push(['toast',text]) });
  return { ui, api, items, state, calls, controls, elements, mount, store, receipts, see: () => state.observer?.() };
}

test('at most one suggestion after delivery, not during work or off screen; evidence links open the original turns', async () => {
  const h = renderer();
  h.state.running = true;
  await h.ui.event(event());
  assert.deepEqual(h.calls, []);
  await h.ui.complete(task);
  assert.deepEqual(h.calls, []);
  h.state.running = false; await h.ui.sync();
  assert.equal(h.mount.hidden, false); assert.equal(h.store.size, 0);
  assert.equal(h.receipts.last(task.conversationId, task.runId, 1), null);
  h.see();
  assert.equal(h.elements.text.textContent, rule);
  assert.equal(h.store.size, 2);
  await h.controls.evidence.onclick();
  assert.match(h.elements.sources.children[0].textContent,/2 个独立任务/);
  await h.elements.sources.children.at(-1).onclick();
  await h.controls.diff.onclick();
  assert.ok(h.calls.some(([action, id]) => action === 'source' && id === other.runId));
  assert.ok(h.calls.some(([action, id]) => action === 'diff' && id === draft.id));
  await h.controls.skip.onclick();
  assert.equal(h.receipts.last(task.conversationId, task.runId, 1), null);
  assert.equal(h.mount.hidden, true);
  await h.ui.event(event({ ...draft, id: 'next' }));
  assert.equal(h.calls.filter(([action]) => action === 'lookup').length, 1);
  const reopened = renderer(h.store);
  await reopened.ui.complete(task); await reopened.ui.event(event());
  assert.equal(reopened.mount.hidden, true); assert.deepEqual(reopened.calls, []);
});

test('navigation, non-chat views, hidden windows, single observations and untargeted SDK events cannot deliver stale proposals', async () => {
  const h = renderer();
  await h.ui.complete(task);
  await h.ui.event({ type: 'skillDraft.created', draft });
  await h.ui.event(event({ ...draft, learning: { ...learning, eligible: false } }));
  await h.ui.event(event(draft, other)); assert.deepEqual(h.calls, []);
  h.state.foreground = false;
  await h.ui.event(event()); assert.deepEqual(h.calls, []);
  h.state.context = other;
  await h.ui.navigation(false);
  h.state.foreground = true; await h.ui.sync();
  assert.equal(h.mount.hidden,true); assert.deepEqual(h.calls,[]);
  const late = renderer(); let settle;
  const original = late.api.afterTurn;
  late.api.afterTurn = async ref => { await new Promise(resolve => { settle = resolve; }); return original(ref); };
  await late.ui.complete(task); const pending = late.ui.event(event());
  late.state.visible = false; late.ui.sync(); settle(); await pending;
  assert.equal(late.mount.hidden, true); assert.equal(late.store.size,0);
});

test('stale candidates invalidated during verification or before adoption never expose a clickable old action', async () => {
  const h = renderer(); let resolve; const lookup = h.api.afterTurn;
  h.api.afterTurn = async ref => { await new Promise(r => { resolve = r; }); return lookup(ref); };
  await h.ui.complete(task); const pending = h.ui.event(event());
  const edit = { type: 'skillDraft.libraryChanged', skillNames: [draft.skillName] };
  h.ui.event(edit); resolve(); await pending; assert.equal(h.mount.hidden,true);
  h.api.afterTurn = lookup; await h.ui.event(event()); h.see(); assert.equal(h.mount.hidden,false);
  h.ui.event(edit); assert.equal(h.mount.hidden,true); await h.controls.adopt.onclick();
  assert.ok(!h.calls.some(([action]) => action === 'publish'));
});

test('one adoption switches to an undo action; explicit instructions offer undo directly', async () => {
  for (const explicit of [false, true]) {
    const h = renderer(); await h.ui.complete(task);
    if (explicit) await h.ui.event({ type: 'skillDraft.instructionSaved', ...task, behaviorSummary: rule, versionId: 'version-1', skillName: draft.skillName });
    else {
      await h.ui.event(event()); h.see(); await h.controls.adopt.onclick();
      assert.ok(h.calls.some(([action,id]) => action === 'publish' && id === draft.id));
    }
    assert.equal(h.controls.adopt.hidden,true); assert.equal(h.controls.undo.hidden,false);
    await h.controls.undo.onclick();
    assert.ok(h.calls.some(([action,name,id]) => action === 'undo' && name === draft.skillName && id === 'version-1'));
    assert.equal(h.mount.hidden,true);
  }
});

test('a commit arriving after library invalidation still exposes undo once in the same card slot', async () => {
  const h = renderer();
  await h.ui.complete(task); await h.ui.event(event()); h.see();
  h.state.foreground = false; h.ui.sync();
  assert.equal(h.mount.hidden, false);
  h.state.foreground = true; h.ui.sync();
  h.ui.event({ type: 'skillDraft.published', draft });
  assert.equal(h.mount.hidden, true);
  const saved = { type: 'skillDraft.instructionSaved', ...task, behaviorSummary: rule, versionId: 'committed', skillName: draft.skillName };
  await h.ui.event(saved); h.see();
  assert.equal(h.controls.undo.hidden, false); assert.equal(h.mount.hidden, false);
  await h.controls.dismiss.onclick(); await h.ui.event(saved);
  assert.equal(h.mount.hidden, true);
  const reload = renderer(h.store);
  await reload.ui.complete(task); await reload.ui.event(saved);
  assert.equal(reload.mount.hidden, true);
});

test('IPC adopts only an issued, displayed, per-window receipt using worker-side revalidation', async () => {
  const handlers = new Map(), receipts = createSkillPresentationReceipts(), services = host(); let changed = false;
  services.publishPresentedInstruction = (item, commit) => {
    if (changed) throw Object.assign(Error('过期'), {code:'SKILL_SUGGESTION_CHANGED'});
    const published = { draft, history: { id: 'v' } }; commit(published); return published;
  };
  registerSkillDraftIpc({ ipcMain: { handle: (name, fn) => handlers.set(name,fn) }, getSkillDraftService: () => services,
    skillPresentationReceipts: receipts, broadcastSkillDraftEvent() {}, readSkillUsage: () => ({}), writeSkillUsage() {},
    getSkillMaintenanceHost: () => ({recordPublished(){}}), notifySkillUsageUpdated() {}, reloadSkillsInLiveSessions() {} });
  const invoke = (name, arg, id = 7) => handlers.get('skillDrafts:' + name)({ sender: {id} }, arg);
  const {suggestion} = await invoke('afterTurn',{...task,id:draft.id}), {token} = suggestion;
  assert.equal((await invoke('publishPresented',token)).ok,false);
  assert.equal((await invoke('presented',token)).ok,true); changed = true;
  assert.equal((await invoke('publishPresented',token)).code,'SKILL_SUGGESTION_CHANGED');
  changed = false; assert.equal((await invoke('publishPresented',token,6)).ok,false);
  assert.equal((await invoke('publishPresented',token)).result.history.id,'v');
  assert.equal((await invoke('publishPresented',token)).ok,false);
});

test('background tasks retain their catalog until the next turn when a skill is published', () => {
  const session = { backgroundTaskTracker: { size: 1 } };
  assert.deepEqual(refreshAfterSkillPublication(session,'skill-use-published',() => assert.fail()), {deferred:true});
  assert.equal(session.reloadSkillCatalogOnNextTurn,true);
  assert.equal(refreshAfterSkillPublication({busy:true},'plugins-refresh',() => 'refreshed'),'refreshed');
});
