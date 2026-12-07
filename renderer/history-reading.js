'use strict';

window.RelayHistoryReading = (() => {
  const pageSize = 12;
  const visibleRows = ':scope > [data-turn]';

  function create({ host, conversation, visible, following, stopFollowing, scrollIntent, read, render, refreshIndex, toast }) {
    const bookmarks = new Map();
    let view = null, restoring = null, scrollFrame = 0, inputVersion = 0, direction = 0, lastTop = 0;

    function capture() {
      const conv = conversation();
      if (!visible() || !conv || !host.clientHeight) return null;
      const viewport = host.getBoundingClientRect();
      for (const node of host.querySelectorAll(visibleRows)) {
        const rect = node.getBoundingClientRect();
        if (rect.height <= 0 || rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue;
        const turnIndex = Number(node.dataset.turn), turn = conv.turns[turnIndex];
        if (!turn) continue;
        // Supplemental timelines may contain multiple process blocks for a turn.
        const messageKey = node.dataset.messageKey, kind = node.classList[0];
        const related = [...host.querySelectorAll(`:scope > [data-turn="${turnIndex}"]`)]
          .filter(row => row.dataset.messageKey === messageKey && row.classList[0] === kind);
        return { turnIndex, turnId: turn.id || turn.userMessageId || turn.runId || turn.ts,
          messageKey, kind, occurrence: related.indexOf(node), offset: rect.top - viewport.top };
      }
      return null;
    }

    function remember() {
      const id = conversation()?.id;
      if (!id || !visible() || !host.clientHeight) return;
      if (restoring?.id === id && restoring.version === inputVersion) return;
      if (following()) { bookmarks.delete(id); return; }
      const mark = capture();
      if (mark) bookmarks.set(id, mark);
    }

    function findNode(mark) {
      const turns = conversation()?.turns;
      if (!turns) return null;
      let index = mark.turnIndex;
      const matches = turn => turn && [turn.id, turn.userMessageId, turn.runId, turn.ts].includes(mark.turnId);
      if (mark.turnId && !matches(turns[index])) index = turns.findIndex(matches);
      if (index < 0) return null;
      const nodes = [...host.querySelectorAll(`:scope > [data-turn="${index}"]`)];
      return nodes.filter(node => node.dataset.messageKey === mark.messageKey && node.classList[0] === mark.kind)[mark.occurrence ?? 0]
        || nodes[0] || host.querySelector(`[data-turn-anchor="${index}"]`);
    }

    function align(node, offset) {
      const delta = node.getBoundingClientRect().top - host.getBoundingClientRect().top - offset;
      if (Math.abs(delta) > 1) host.scrollTop += delta;
      lastTop = host.scrollTop;
    }

    async function settle(node, offset, isCurrent) {
      const version = inputVersion;
      // Chromium resolves nested content-visibility and intrinsic Markdown heights
      // over successive layouts. A single scroll correction can miss by entire turns.
      let steady = 0;
      for (let frame = 0; frame < 10 && steady < 2; frame++) {
        if (!isCurrent() || !visible() || !node.isConnected || version !== inputVersion) break;
        const delta = node.getBoundingClientRect().top - host.getBoundingClientRect().top - offset;
        steady = Math.abs(delta) <= 1 ? steady + 1 : 0;
        if (!steady) align(node, offset);
        await new Promise(resolve => requestAnimationFrame(resolve));
      }
    }

    async function restore(mark, isCurrent) {
      const node = findNode(mark);
      if (!node) return false;
      const attempt = { id: conversation()?.id, version: inputVersion };
      restoring = attempt;
      stopFollowing();
      try {
        node.scrollIntoView({ block: 'start', behavior: 'instant' });
        await settle(node, mark.offset, isCurrent);
        return true;
      } finally { if (restoring === attempt) restoring = null; }
    }

    function mount(conv) {
      view = conv?.historyPage && { id: conv.id, pending: false, gaps: [] };
      direction = 0;
      if (view) redrawGaps();
    }

    function redrawGaps() {
      for (const button of view.gaps) button.remove();
      view.gaps = [];
      let previous = -1;
      for (const anchor of host.querySelectorAll('.conversation-turn-anchor')) {
        const index = Number(anchor.dataset.turnAnchor);
        if (index > previous + 1) {
          const button = host.ownerDocument.createElement('button');
          button.type = 'button';
          button.className = 'history-page-gap';
          button.dataset.start = String(previous + 1);
          button.dataset.end = String(index);
          button.textContent = previous < 0 ? '加载更早的对话' : '加载中间的对话';
          button.addEventListener('click', () => void reveal(button, previousDirection(button)));
          host.insertBefore(button, anchor);
          view.gaps.push(button);
        }
        previous = index;
      }
    }

    function previousDirection(button) {
      return Number(button.dataset.start) === 0 || direction < 0 ? -1 : 1;
    }

    async function reveal(button, step) {
      const owner = view;
      if (!owner || owner.pending || !visible() || !owner.gaps.includes(button)) return;
      const start = Number(button.dataset.start), end = Number(button.dataset.end);
      const limit = Math.min(pageSize, end - start), first = step < 0 ? end - limit : start;
      const conv = conversation();
      if (conv?.id !== owner.id) return;
      const isCurrent = () => owner === view && conversation() === conv && visible();
      owner.pending = true;
      button.setAttribute('aria-busy', 'true');
      try {
        const missing = conv.turns.slice(first, first + limit).some(turn => turn.$historyStub);
        const page = missing ? await read(conv.id, { start: first, limit }) : conv;
        if (!isCurrent() || !page) return;
        for (let i = first; i < first + limit; i++) {
          const current = conv.turns[i], incoming = page.turns[i];
          if (!incoming || incoming.$historyStub || !current || incoming.runId !== current.runId || incoming.ts !== current.ts)
            throw new Error('对话已更新，请重新打开以读取最新历史');
        }
        // Read the viewport after IO. A reader can scroll while the disk is busy.
        const mark = capture(), anchor = mark && findNode(mark);
        const keyboardFocus = host.ownerDocument.activeElement === button;
        const followingBeforeInsert = following();
        const before = button.nextElementSibling;
        for (let i = first; i < first + limit; i++) {
          if (conv.turns[i].$historyStub) {
            const old = conv.turns[i];
            conv.turns[i] = page.turns[i];
            for (const key of ['backgroundActivity', 'backgroundOutput', 'sdkSessionWritesLost', 'deliverables']) {
              if (old[key] !== undefined) conv.turns[i][key] = old[key];
            }
          }
        }
        render(conv, first, first + limit, before);
        redrawGaps();
        if (!followingBeforeInsert && anchor?.isConnected) {
          // User gestures win while the new historical Markdown resolves its real height.
          void settle(anchor, mark.offset, () => isCurrent() && !following());
        }
        if (keyboardFocus) {
          const next = host.querySelector(`:scope > [data-turn="${first}"]`);
          if (next) { next.tabIndex = -1; next.focus({ preventScroll: true }); }
        }
        refreshIndex(first, first + limit);
      } catch (error) { if (isCurrent()) toast(error.message || '读取历史失败，请重试'); }
      finally { owner.pending = false; button.removeAttribute('aria-busy'); }
    }

    // Page only on reader input. Layout, programmatic search and stream following
    // can emit scroll too and must not silently fetch the rest of a long session.
    function nearGap() {
      scrollFrame = 0;
      if (!view?.gaps.length || view.pending || !visible() || !direction || following() || !scrollIntent()) return;
      const viewport = host.getBoundingClientRect();
      const gap = view.gaps.find(button => {
        const rect = button.getBoundingClientRect();
        return rect.bottom >= viewport.top - 24 && rect.top <= viewport.bottom + 24;
      });
      if (gap && (Number(gap.dataset.start) !== 0 || direction < 0)) void reveal(gap, previousDirection(gap));
    }
    function schedule() { if (!scrollFrame) scrollFrame = requestAnimationFrame(nearGap); }
    function input(intent) {
      inputVersion++;
      if (intent === -1 || intent === 1) direction = intent;
      if (view?.gaps.length) schedule();
    }
    host.addEventListener('pointerdown', () => { inputVersion++; }, { passive: true });
    host.addEventListener('scroll', () => {
      const delta = host.scrollTop - lastTop;
      lastTop = host.scrollTop;
      if (view?.gaps.length && !following() && delta && scrollIntent()) {
        direction = Math.sign(delta); schedule();
      }
    }, { passive: true });
    function showLatest() {
      const tail = conversation()?.turns.length - 1;
      const gap = view?.gaps.find(button => Number(button.dataset.end) === tail && tail > 1);
      if (gap) void reveal(gap, -1);
    }
    return { remember, getBookmark: id => bookmarks.get(id), forget: id => bookmarks.delete(id), restore, mount, input, showLatest };
  }
  return { pageSize, create };
})();
