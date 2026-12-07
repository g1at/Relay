(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.RelaySkillUseReminder = api;
})(globalThis, () => {
  'use strict';

  function sameTask(a, b) {
    return !!a?.runId && a.runId === b?.runId && !!a.conversationId && a.conversationId === b?.conversationId;
  }

  function create({ api, mount, storage, currentTask, visible, foreground, running, place, watchVisible, showDiff, showTask, toast }) {
    const title = mount.querySelector('[data-reminder-title]'), text = mount.querySelector('[data-reminder-text]');
    const evidence = mount.querySelector('[data-reminder-evidence]'), sources = mount.querySelector('[data-reminder-sources]');
    const buttons = Object.fromEntries([...mount.querySelectorAll('[data-reminder-action]')].map(el => [el.dataset.reminderAction, el]));
    const prefix = 'relay.skill-learning.v2.';
    const sessionReceipts = new Set();
    function has(key) {
      if (sessionReceipts.has(key)) return true;
      try { return storage.getItem(prefix + key) === '1'; } catch (_) { return false; }
    }
    function mark(key) {
      try { storage.setItem(prefix + key, '1'); } catch (_) { sessionReceipts.add(key); }
    }
    const taskKey = turn => 'turn.' + JSON.stringify([turn.conversationId, turn.runId]);
    let turn = null, loading = false;

    function reset() {
      turn?.stopWatching?.();
      turn = null;
      mount.hidden = true;
      evidence.hidden = true;
      buttons.evidence.setAttribute('aria-expanded', 'false');
    }
    function task(context) {
      if (loading || !visible() || !sameTask(context, currentTask())) return null;
      if (!sameTask(turn, context)) {
        reset();
        turn = { conversationId: context.conversationId, runId: context.runId, completed: false,
          ids: new Set(), card: null, checking: null, busy: false };
      }
      return turn;
    }
    function renderCard(state) {
      const card = state.card;
      state.renderedCard = card;
      const saved = card.kind === 'saved';
      const skill = currentTask()?.skill;
      const label = skill?.name === card.skillName && skill.displayName || card.skillName;
      title.textContent = saved ? '已记入「' + label + '」' : card.operation === 'create'
        ? '把这个做法保存为新技能「' + label + '」？' : '以后用「' + label + '」时，也这样做吗？';
      text.textContent = card.rule;
      for (const [name, button] of Object.entries(buttons)) {
        button.hidden = saved ? !['undo', 'dismiss'].includes(name) : ['undo', 'dismiss'].includes(name);
        button.disabled = state.busy;
      }
      evidence.hidden = true;
      buttons.evidence.setAttribute('aria-expanded', 'false');
      mount.hidden = false;
      place(mount);
    }
    function canShow(state) {
      return turn === state && state.completed && !loading && visible() && foreground()
        && !running() && sameTask(state, currentTask());
    }
    function seen(state) {
      if (!state.card || !canShow(state) || state.seen) return;
      state.seen = true;
      mark(taskKey(state));
      if (state.card.kind === 'saved') mark('saved.' + state.card.versionId);
      if (state.card.token) {
        mark('rule.' + state.card.receipt);
        state.ack = api.presented(state.card.token).catch(() => ({ ok: false }));
      }
      state.stopWatching?.(); state.stopWatching = null;
    }
    function watch(state) {
      if (state.seen || state.stopWatching || !state.card) return;
      state.stopWatching = watchVisible(() => seen(state));
    }
    async function deliver(state) {
      if (!canShow(state) || state.card || state.checking) return;
      if (state.saved && !has('saved.' + state.saved.versionId)) {
        state.card = { kind: 'saved', ...state.saved };
        state.seen = false;
        renderCard(state); watch(state);
        return;
      }
      if (has(taskKey(state))) return;
      for (const id of state.ids) {
        state.ids.delete(id);
        const check = { id, names: new Set(), invalid: false };
        state.checking = check;
        let result;
        try { result = await api.afterTurn({ conversationId: state.conversationId, runId: state.runId, id }); }
        catch (_) { /* Optional learning never interrupts the result. */ }
        state.checking = null;
        if (turn !== state) return;
        if (state.saved && !has('saved.' + state.saved.versionId)) return deliver(state);
        const card = result?.ok && result.suggestion;
        if (!card || !sameTask(state, card) || check.invalid || check.names.has(card.skillName) || has('rule.' + card.receipt)) continue;
        if (!canShow(state)) { state.ids.add(id); return; }
        state.card = { kind: 'suggestion', ...card };
        renderCard(state); watch(state);
        return;
      }
    }
    function sync() {
      if (!turn) return;
      if (loading || !visible() || !sameTask(turn, currentTask())) { reset(); return; }
      if (!canShow(turn)) {
        if (!turn.completed || running()) mount.hidden = true;
        turn.stopWatching?.(); turn.stopWatching = null;
        return;
      }
      if (turn.card) {
        if (turn.renderedCard !== turn.card) renderCard(turn);
        else if (mount.hidden || !mount.isConnected) { mount.hidden = false; place(mount); }
        watch(turn);
      } else return deliver(turn);
    }
    function complete(context) {
      const state = task(context);
      if (!state) return;
      state.completed = true;
      return sync();
    }
    function event(update) {
      if (update?.type === 'skillDraft.instructionSaved' || ['skillDraft.created','skillDraft.updated'].includes(update?.type)) {
        const state = task(update);
        if (!state) return;
        if (update.type === 'skillDraft.instructionSaved' && update.versionId) {
          if (has('saved.' + update.versionId)) return;
          state.saved = { rule: update.behaviorSummary, skillName: update.skillName, versionId: update.versionId };
          // A confirmed change can arrive while its originating turn's model
          // proposal is visible. Replace that one card with the undo receipt.
          if (state.card?.kind === 'suggestion' && !state.busy) {
            void api.skipPresented(state.card.token).catch(() => {});
            state.stopWatching?.(); state.stopWatching = null;
            state.card = null; mount.hidden = true;
          }
        } else if (update.draft?.learning?.eligible && update.draft.id) {
          state.ids.add(update.draft.id);
        }
        return sync();
      }
      if (!turn) return;
      const changed = update?.draft || update?.result?.draft;
      const names = [...(update?.skillNames || []), update?.skillName, changed?.skillName].filter(Boolean);
      const id = update?.draftId || changed?.id;
      const card = turn.card;
      if (id) turn.ids.delete(id);
      if (turn.checking) {
        if (turn.checking.id === id) turn.checking.invalid = true;
        for (const name of names) turn.checking.names.add(name);
      }
      // A publish also emits its own notification before the IPC response. The
      // receipt below is what converts that visible card into the undo action.
      if (card?.kind === 'suggestion' && !turn.busy && (names.includes(card.skillName) || id === card.id)) {
        void api.skipPresented(card.token).catch(() => {});
        turn.card = null; mount.hidden = true;
      }
    }
    function toggleEvidence(state) {
      evidence.hidden = !evidence.hidden;
      buttons.evidence.setAttribute('aria-expanded', String(!evidence.hidden));
      if (evidence.hidden) return;
      const card = state.card, doc = mount.ownerDocument;
      const intro = doc.createElement('span');
      intro.textContent = '这项做法来自 ' + card.taskCount + ' 个独立任务。';
      sources.replaceChildren(intro);
      const others = card.contexts.filter(context => !sameTask(context, state)).slice(-2);
      for (const [i, context] of [state, ...others].entries()) {
        const link = doc.createElement('button'); link.type = 'button';
        link.textContent = i ? (others.length === 1 ? '上次任务' : '相关任务 ' + i) : '本次任务';
        link.onclick = () => showTask({ conversationId: context.conversationId, runId: context.runId });
        sources.append(link);
      }
    }
    async function act(action) {
      const state = turn, card = state?.card;
      if (!card || state.busy || !canShow(state)) return;
      seen(state);
      if (action === 'evidence') return toggleEvidence(state);
      if (action === 'diff') return showDiff(card);
      if (action === 'skip' || action === 'dismiss') {
        state.card = null; mount.hidden = true;
        if (action === 'dismiss') state.saved = null;
        if (card.token) await api.skipPresented(card.token).catch(() => {});
        return;
      }
      state.busy = true;
      for (const button of Object.values(buttons)) button.disabled = true;
      try {
        const result = action === 'undo'
          ? await api.rollback(card.skillName, card.versionId)
          : (await state.ack)?.ok && await api.publishPresented(card.token);
        if (!result?.ok) {
          if (state === turn) {
            if (card.token && ['SKILL_SUGGESTION_CHANGED', 'BASE_CONFLICT', 'INVALID_DRAFT_STATE'].includes(result?.code)) {
              void api.skipPresented(card.token).catch(() => {});
              state.card = null; mount.hidden = true;
            }
            toast(result?.error || '操作未完成，请在维护中核对最新记录。');
          }
          return;
        }
        if (state !== turn) return;
        if (action === 'undo') {
          state.saved = null; state.card = null; mount.hidden = true; toast('已撤销这次技能更新');
        } else {
          state.card = { kind: 'saved', rule: card.rule, skillName: card.skillName, versionId: result.result.history.id };
          state.seen = false;
          if (canShow(state)) { renderCard(state); watch(state); }
        }
      } catch (error) {
        if (state === turn) toast(error.message || '操作未完成');
      } finally {
        state.busy = false;
        if (state === turn) for (const button of Object.values(buttons)) button.disabled = false;
      }
    }
    for (const [action, el] of Object.entries(buttons)) el.onclick = () => act(action);
    return { complete, event, sync, navigation(isLoading) { loading = !!isLoading; sync(); } };
  }

  return { create };
});
