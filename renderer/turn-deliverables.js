(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.RelayTurnDeliverables = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';
  const text = (value, limit = 4096) => typeof value === 'string' && value.length <= limit
    && !/[\u0000-\u001f\u007f]/.test(value) ? value : '';
  const keyOf = (conversationId, runId, turnTs = null) => JSON.stringify([conversationId, runId, turnTs]);
  function normalizeSnapshot(value) {
    if (!value || value.version !== 1 || !text(value.conversationId, 256)
        || !text(value.runId, 256) || !text(value.turnTs, 128) || !Array.isArray(value.items)) return null;
    const ids = new Set(), paths = new Set(), items = [];
    for (const item of value.items) {
      const id = text(item?.id, 256), path = text(item?.path, 16384);
      if (!id || ids.has(id) || !path || !/^(?:[a-z]:[\\/]|\/(?!\/)|\\\\)/i.test(path)) continue;
      if (paths.has(path)) continue;
      ids.add(id); paths.add(path);
      items.push({ id, path, name: text(item.name, 512) || path.replace(/\\/g, '/').split('/').pop() || '文件',
        ...(Number.isFinite(item.size) && item.size >= 0 ? { size: item.size } : {}),
        ...(Number.isFinite(item.mtimeMs) && item.mtimeMs >= 0 ? { mtimeMs: item.mtimeMs } : {}),
        source: text(item.source, 128), ...(text(item.toolUseId, 256) ? { toolUseId: item.toolUseId } : {}) });
    }
    return { version: 1, conversationId: value.conversationId, runId: value.runId, turnTs: value.turnTs,
      status: text(value.status, 64), items, complete: value.complete === true,
      warnings: Array.isArray(value.warnings) ? value.warnings.slice(0, 32).map(item => typeof item === 'string' ? item : item?.message).filter(item => text(item, 2048)) : [] };
  }
  function stampOwner(element, conversationId, turn, turnIndex) {
    if (!element?.dataset) return;
    if (Number.isSafeInteger(turnIndex) && turnIndex >= 0) element.dataset.turn = String(turnIndex);
    for (const [key, value] of Object.entries({ conversationId, runId: turn?.runId, turnTs: turn?.ts })) {
      if (text(value, 16384)) element.dataset[key] = value; else delete element.dataset[key];
    }
  }
  function matchesTurn(turn, snapshot) {
    return !!turn && turn.runId === snapshot.runId && turn.ts === snapshot.turnTs;
  }
  // Host snapshots are authoritative. A turn index is a presentation hint only;
  // never attach an unknown run to the last turn or to a similarly timed input.
  function applySnapshot(value, { conversation = null, run = null } = {}) {
    const snapshot = normalizeSnapshot(value);
    if (!snapshot) return null;
    const matching = conversation?.id === snapshot.conversationId && Array.isArray(conversation.turns)
      ? conversation.turns.map((turn, index) => ({ turn, index })).filter(item => matchesTurn(item.turn, snapshot)) : [];
    const stored = matching.length === 1 ? matching[0] : null;
    const live = run?.convId === snapshot.conversationId && run.jobId === snapshot.runId
      && matchesTurn(run.turn, snapshot) ? run : null;
    if (!stored && !live) return null;
    if (stored) stored.turn.deliverables = snapshot;
    if (live) live.turn.deliverables = snapshot;
    return { snapshot, stored, run: live };
  }
  const terminalSnapshots = new Set(['complete', 'failed', 'canceled', 'interrupted']);
  const terminalTurns = new Set(['complete', 'error', 'failed', 'canceled', 'interrupted', 'paused']);
  function canRenderSnapshot(turn, snapshot, run = null) {
    if (!snapshot || !matchesTurn(turn, snapshot) || !terminalSnapshots.has(snapshot.status)) return false;
    if (!run || run.convId !== snapshot.conversationId || run.jobId !== snapshot.runId || !matchesTurn(run.turn, snapshot)) return true;
    // A host completion can arrive before the renderer has finalized the answer.
    // Keep the data, but wait for the owning live output to reach its terminal state.
    const status = run.outputState?.status || run.turn?.output?.status || run.turn?.status;
    return terminalTurns.has(status);
  }
  function distinguishLocations(items) {
    const groups = new Map(), labels = new Map();
    for (const item of items) {
      const parts = item.path.split(/[\\/]/);
      const name = parts.pop().toLowerCase();
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push({ id: item.id, parts });
    }
    for (const files of groups.values()) {
      if (files.length < 2) continue;
      let shared = 0;
      while (files.every(({ parts }) => shared < parts.length - 1 && parts[shared] === files[0].parts[shared])) shared++;
      for (const { id, parts } of files) labels.set(id, parts.slice(shared).join('/') || '/');
    }
    return labels;
  }
  function createController({ container, getConversation = () => null, getRun = () => null,
    isVisible = () => true, bridge = null, onAnswerFiles = () => {}, onUserExpand = () => {} } = {}) {
    const views = new Map(), pending = new Map();
    const document = container?.ownerDocument;
    let destroyed = false;
    let listSequence = 0;
    function removeView(key, view) {
      if (view.body) onAnswerFiles(view.body, null);
      view.element.remove();
      views.delete(key);
    }
    function nextTurnAnchor(turnIndex) {
      return Array.from(container?.children || []).find(node => node.classList.contains('conversation-turn-anchor')
        && Number(node.dataset.turnAnchor) > turnIndex) || null;
    }
    function answerBody(snapshot) {
      const quote = value => '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
      const selector = '.message.assistant:not(.turn-deliverables):not([data-timeline-partial="true"])'
        + '[data-conversation-id=' + quote(snapshot.conversationId) + ']'
        + '[data-run-id=' + quote(snapshot.runId) + ']'
        + '[data-turn-ts=' + quote(snapshot.turnTs) + ']';
      const answers = Array.from(container.querySelectorAll(selector)).filter(node => node.parentNode === container);
      return answers.at(-1)?.querySelector(':scope > .bubble > .body') || null;
    }
    function updateFiles(view) {
      const items = view.snapshot.items;
      // With four files the last row costs the same space as a disclosure.
      const grouped = items.length > 4;
      const firstCount = grouped ? 3 : items.length;
      const count = grouped && !view.expanded ? firstCount : items.length;
      const focusedId = document.activeElement?.closest('[data-deliverable-id]')?.dataset.deliverableId;
      const hadFileFocus = !!focusedId && view.element.contains(document.activeElement);
      const restoreToggleFocus = !grouped && document.activeElement === view.toggle;
      view.header.hidden = items.length === 1;
      const total = String(items.length);
      if (view.total.textContent !== total) view.total.textContent = total;
      view.toggle.hidden = !grouped;
      if (grouped) {
        const label = view.expanded ? '收起' : '展开其余 ' + (items.length - firstCount) + ' 个';
        if (view.toggle.textContent !== label) view.toggle.textContent = label;
        view.toggle.setAttribute('aria-label', label + '，共 ' + total + ' 个交付文件');
        view.toggle.setAttribute('aria-expanded', String(view.expanded));
      }
      view.extra.hidden = !grouped || !view.expanded;
      const wanted = new Set(items.slice(0, count).map(item => item.id));
      const locations = distinguishLocations(items);
      for (const [id, entry] of view.entries) {
        if (!wanted.has(id)) { entry.node.remove(); view.entries.delete(id); }
      }
      let next = null;
      for (let i = count - 1; i >= 0; i--) {
        const item = items[i];
        let entry = view.entries.get(item.id);
        if (!entry) {
          const node = document.createElement('p');
          node.dataset.deliverableId = item.id;
          node.setAttribute('role', 'listitem');
          entry = { node }; view.entries.set(item.id, entry);
        }
        const location = locations.get(item.id);
        if (entry.path !== item.path || entry.name !== item.name || entry.location !== location) {
          const link = document.createElement('a');
          // Preserve literal filename #/? instead of interpreting them as URL suffixes.
          link.setAttribute('href', encodeURI(item.path).replace(/#/g, '%23').replace(/\?/g, '%3F'));
          link.textContent = item.name;
          if (location) link.dataset.deliverableLocation = location;
          entry.node.replaceChildren(link);
          entry.path = item.path; entry.name = item.name; entry.location = location;
        }
        const list = i < firstCount ? view.list : view.extra;
        if (i === firstCount - 1) next = null;
        if (entry.node.parentNode !== list || entry.node.nextSibling !== next) list.insertBefore(entry.node, next);
        next = entry.node;
      }
      if (restoreToggleFocus) view.list.lastElementChild?.firstElementChild?.focus({ preventScroll: true });
      else if (hadFileFocus && !view.element.contains(document.activeElement)) {
        const target = view.entries.get(focusedId)?.node.firstElementChild || (grouped ? view.toggle : view.list.querySelector('a'));
        target?.focus({ preventScroll: true });
      }
    }

    function createView() {
      const element = document.createElement('section');
      const header = document.createElement('div'); header.className = 'turn-deliverables-header';
      const title = document.createElement('span'); title.textContent = '交付文件';
      const total = document.createElement('span'); total.className = 'turn-deliverables-count';
      total.setAttribute('aria-hidden', 'true');
      const toggle = document.createElement('button');
      toggle.type = 'button'; toggle.className = 'turn-deliverables-toggle';
      header.append(title, total, toggle);
      const files = document.createElement('div'); files.setAttribute('role', 'list');
      const list = document.createElement('div'); list.className = 'turn-deliverables-list';
      const extra = document.createElement('div'); extra.className = 'turn-deliverables-list';
      extra.id = 'turn-deliverables-extra-' + ++listSequence;
      toggle.setAttribute('aria-controls', extra.id);
      files.append(list, extra);
      const note = document.createElement('div'); note.className = 'turn-deliverables-note';
      note.textContent = '部分文件未能登记，已保留可确认的成果。'; note.hidden = true;
      element.append(header, files, note);
      const view = { element, header, total, toggle, list, extra, note, entries: new Map(), before: null, expanded: false };
      view.focusFile = id => {
        const target = view.entries.get(id)?.node.firstElementChild || (!toggle.hidden && toggle);
        if (target && container.contains(target)) target.focus({ preventScroll: true });
      };
      toggle.addEventListener('click', event => {
        if (!view.expanded) onUserExpand();
        view.expanded = !view.expanded;
        updateFiles(view);
        if (view.expanded && event.detail === 0) {
          const firstNewFile = extra.querySelector('a');
          firstNewFile?.focus({ preventScroll: true });
          // File decoration runs in a mutation observer and sets the final row height.
          queueMicrotask(() => {
            if (firstNewFile && document.activeElement === firstNewFile) firstNewFile.scrollIntoView({ block: 'nearest' });
          });
        }
      });
      return view;
    }

    function render(turn, { conversationId, turnIndex, before = null } = {}) {
      const conversation = getConversation();
      if (destroyed || !document || !container || !isVisible() || conversation?.id !== conversationId) return null;
      const key = keyOf(conversationId, turn?.runId, turn?.ts), snapshot = normalizeSnapshot(turn?.deliverables);
      let view = views.get(key);
      if (!snapshot || snapshot.conversationId !== conversationId || !canRenderSnapshot(turn, snapshot, getRun(turn?.runId)) || !snapshot.items.length) {
        if (view) removeView(key, view);
        return null;
      }
      if (!Number.isSafeInteger(turnIndex) || turnIndex < 0) return null;
      if (conversation.turns?.some((other, index) => index !== turnIndex && matchesTurn(other, snapshot))) {
        if (view) removeView(key, view);
        return null;
      }
      if (!view) { view = createView(); views.set(key, view); }
      stampOwner(view.element, conversationId, turn, turnIndex);
      if (!view.expanded && snapshot.items.length > 4 && view.element.contains(document.activeElement)) {
        const id = document.activeElement.closest('[data-deliverable-id]')?.dataset.deliverableId;
        if (id && snapshot.items.findIndex(item => item.id === id) >= 3) view.expanded = true;
      }
      view.snapshot = snapshot;
      view.element.setAttribute('aria-label', '本轮成果，共 ' + snapshot.items.length + ' 个文件');
      view.note.hidden = !snapshot.warnings.length;
      updateFiles(view);
      const body = answerBody(snapshot);
      if (body) {
        view.element.className = 'turn-deliverables';
        // The result belongs to this answer. Keep the existing answer actions
        // and time below the entire bubble; never relocate them into another row.
        if (view.element.parentNode !== body.parentNode || body.nextSibling !== view.element) {
          body.parentNode.insertBefore(view.element, body.nextSibling);
        }
      } else {
        view.element.className = 'message assistant turn-deliverables';
        if (before?.parentNode === container) view.before = before;
        const nextTurn = nextTurnAnchor(turnIndex);
        let boundary = view.before?.parentNode === container ? view.before : nextTurn;
        // A retained timeline marker may outlive a history repaint. Never let its
        // stale position move an earlier result underneath a later turn.
        if (nextTurn && boundary && nextTurn !== boundary && (nextTurn.compareDocumentPosition(boundary) & 4)) boundary = nextTurn;
        if (view.element.parentNode !== container || view.element.nextSibling !== boundary) { container.insertBefore(view.element, boundary); }
      }
      if (view.body && view.body !== body) onAnswerFiles(view.body, null);
      view.body = body;
      if (body) onAnswerFiles(body, snapshot, view.focusFile, turn);
      return view.element;
    }
    function receive(event) {
      if (destroyed || !event?.snapshot || event.conversationId !== event.snapshot.conversationId
          || event.runId !== event.snapshot.runId) return false;
      const key = keyOf(event.conversationId, event.runId);
      const request = pending.get(key); if (request) request.stale = true;
      const conversation = getConversation(), result = applySnapshot(event.snapshot, { conversation, run: getRun(event.runId) });
      if (!result) return false;
      if (conversation?.id === result.snapshot.conversationId) {
        const stored = result.stored;
        const turn = result.run?.turn || stored?.turn;
        const turnIndex = stored?.index ?? result.run?.turnIndex;
        if (turn) render(turn, { conversationId: conversation.id, turnIndex,
          before: result.run?.supplementTimeline?.end || null });
      }
      return true;
    }
    async function refresh(conversationId, runId) {
      if (destroyed || typeof bridge?.get !== 'function') return false;
      const key = keyOf(conversationId, runId), request = { stale: false };
      pending.set(key, request);
      try {
        const result = await bridge.get({ conversationId, runId });
        if (destroyed || request.stale || pending.get(key) !== request || !result?.ok || !result.snapshot) return false;
        return receive({ conversationId, runId, snapshot: result.snapshot });
      } catch (_) { return false; } // Delivery presentation cannot break terminal cleanup.
      finally { if (pending.get(key) === request) pending.delete(key); }
    }
    function clear() { for (const [key, view] of views) removeView(key, view); }
    const unsubscribe = typeof bridge?.onChanged === 'function' ? bridge.onChanged(receive) : null;
    return { render, receive, refresh, clear, destroy() {
      destroyed = true; clear(); pending.clear(); if (typeof unsubscribe === 'function') unsubscribe();
    } };
  }
  return Object.freeze({ normalizeSnapshot, stampOwner, matchesTurn, applySnapshot, canRenderSnapshot, createController });
});
