(function (root) {
  'use strict';

  const pageSize = 20, listSize = 30;
  const paths = {
    link: 'M10 13a4 4 0 0 0 6 .4l3-3a4 4 0 0 0-5.7-5.7l-1.7 1.7M14 11a4 4 0 0 0-6-.4l-3 3a4 4 0 0 0 5.7 5.7l1.7-1.7',
    close: 'm6 6 12 12M18 6 6 18',
    chat: 'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5.5 3V6A2 2 0 0 1 5 4Z',
    check: 'm5 12 4.5 4.5L19 7', down: 'm6 9 6 6 6-6', back: 'm14 6-6 6 6 6', right: 'M4 12h15m-6-6 6 6-6 6',
    page: 'M6 3h8l4 4v14H6zM14 3v5h4M9 12h6m-6 4h5',
    search: 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0Zm-1 5.5 4.5 4.5',
  };
  let openModal = null;
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }
  function icon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'ref-icon');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', paths[name]);
    svg.append(path);
    return svg;
  }
  function button(className, label, action) {
    const node = el('button', className, label);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  }
  function rangeLabel(ref) {
    if (ref.scope === 'all') return '整段 · ' + ref.turns.length + ' 轮';
    if (ref.turns.length > 4) return '已选 ' + ref.turns.length + ' 轮';
    return '第 ' + ref.turns.map(t => t.index + 1).join('、') + ' 轮';
  }
  function questionHeading(turn) {
    const text = (turn.user || turn.assistant || '').trim();
    // A pasted link often precedes the actual question, sometimes with no
    // space between the encoded query and Chinese prose.
    const leadingLink = /^https?:\/\/[\x21-\x7e]+/i.exec(text);
    if (leadingLink) {
      try {
        const url = new URL(leadingLink[0]);
        const after = text.slice(leadingLink[0].length).replace(/^[\s，。；：、]+/, '');
        if (!after) return url.host + (url.pathname === '/' ? '' : url.pathname.slice(0, 100));
        return after.slice(0, 180).replace(/\s+/g, ' ');
      } catch (_) { /* Keep unparseable text as written. */ }
    }
    return text.slice(0, 180).replace(/\s+/g, ' ') || '本轮没有问答文字';
  }
  function card(turn) {
    const details = el('details', 'ref-turn');
    const summary = el('summary');
    const round = turn.index + 1;
    const marker = el('span', 'ref-index', String(round).padStart(2, '0'));
    marker.setAttribute('aria-hidden', 'true');
    const heading = questionHeading(turn);
    summary.setAttribute('aria-label', '第 ' + round + ' 轮，' + heading);
    summary.title = heading;
    const caret = icon('down');
    caret.classList.add('ref-caret');
    summary.append(marker, el('span', 'ref-question', heading), caret);
    details.append(summary);
    details.addEventListener('toggle', () => {
      if (!details.open || details.childElementCount > 1) return;
      const body = el('dl', 'ref-exchange');
      for (const [label, value, className] of [['提问', turn.user, 'ref-prompt'], ['回复', turn.assistant, 'ref-answer']]) {
        if (value) body.append(el('dt', '', label), el('dd', className, value));
      }
      details.append(body.childElementCount ? body : el('p', 'ref-notice', '本轮没有问答文字'));
    });
    return details;
  }
  function close() {
    if (openModal) openModal.dismiss(false);
  }
  function dialog(id, title, opener) {
    close();
    const node = el('dialog', 'ref-dialog');
    node.id = id;
    node.setAttribute('aria-labelledby', id + 'Title');
    const header = el('header', 'ref-dialog-head');
    const mark = el('span', 'ref-mark');
    mark.append(icon('link'));
    const heading = el('h2', '', title);
    heading.id = id + 'Title';
    const closeButton = button('ref-icon-button', '', () => dismiss(true));
    closeButton.title = '关闭 (Esc)';
    closeButton.setAttribute('aria-label', '关闭');
    closeButton.append(icon('close'));
    header.append(mark, heading, closeButton);
    node.append(header);
    document.body.append(node);
    const modal = { node, dismiss };
    openModal = modal;
    function dismiss(restoreFocus) {
      if (openModal !== modal) return;
      openModal = null;
      modal.onDismiss?.();
      node.close();
      node.remove();
      if (restoreFocus && opener?.isConnected) opener.focus({ preventScroll: true });
    }
    node.addEventListener('cancel', event => { event.preventDefault(); dismiss(true); });
    node.addEventListener('click', event => {
      if (event.target !== node) return;
      const rect = node.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dismiss(true);
    });
    return modal;
  }

  function appendCards(body, ref, makeCard) {
    let count = 0;
    const more = button('ref-more', '显示更多轮次', () => appendPage(true));
    function appendPage(focusNext) {
      const next = ref.turns.slice(count, count + pageSize);
      const nodes = next.map(makeCard);
      more.before(...nodes);
      count += nodes.length;
      more.hidden = count >= ref.turns.length;
      if (focusNext) nodes[0]?.firstElementChild?.focus();
    }
    body.append(more);
    appendPage(false);
  }
  function recordCard(ref, turn, modal) {
    const details = el('details', 'ref-turn ref-record');
    const summary = el('summary');
    const caret = icon('down');
    caret.classList.add('ref-caret');
    summary.append(icon('page'), el('span', 'ref-question', '第 ' + (turn.index + 1) + ' 轮'), caret);
    const sections = el('div', 'ref-record-sections');
    sections.setAttribute('role', 'group');
    sections.setAttribute('aria-label', '记录类型');
    const content = el('div', 'ref-record-content');
    const more = button('ref-more', '显示更多', () => load(offset));
    more.hidden = true;
    details.append(summary, sections, content, more);
    const empty = { dialogue: '本轮没有问答文字', process: '本轮没有已保存的过程记录', files: '本轮没有登记的交付文件' };
    let section = 'dialogue', generation = 0, offset = 0, revision, started = false;
    function select(name) {
      section = name;
      for (const tab of sections.children) tab.setAttribute('aria-pressed', String(tab.dataset.section === name));
      load(0);
    }
    async function load(start) {
      const request = ++generation;
      started = true;
      content.setAttribute('aria-busy', 'true');
      more.hidden = true;
      if (!start) content.replaceChildren(el('p', 'ref-notice', '正在读取…'));
      content.querySelector('.ref-read-error')?.remove();
      try {
        const result = await root.api.history.referenceRead({ reference: ref, index: turn.index, section, offset: start, limit: 6000,
          ...(start ? { revision } : {}) });
        if (request !== generation || openModal !== modal) return;
        if (!start) content.replaceChildren(el('p', 'ref-record-text'));
        content.firstElementChild.append(document.createTextNode(result.text || (!start ? empty[section] : '')));
        offset = result.nextOffset;
        revision = result.revision;
        more.hidden = offset == null;
      } catch (error) {
        if (request !== generation || openModal !== modal) return;
        if (!start) content.replaceChildren();
        const line = el('div', 'ref-notice ref-read-error');
        line.append(el('span', '', errorText(error)), button('ref-more', start ? '重新读取' : '重试', () => load(0)));
        content.append(line);
      } finally {
        if (request === generation) content.removeAttribute('aria-busy');
      }
    }
    for (const [name, label] of [['dialogue', '问答'], ['process', '过程'], ['files', '文件']]) {
      const tab = button('', label, () => { if (section !== name) select(name); });
      tab.dataset.section = name;
      tab.setAttribute('aria-pressed', String(name === section));
      sections.append(tab);
    }
    details.addEventListener('toggle', () => { if (details.open && !started) load(0); });
    return details;
  }
  function errorText(error) {
    return (error?.message || '读取失败，请重试。').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
  }
  function read(ref, opener) {
    const modal = dialog('conversationReferenceReader', ref.title, opener);
    const body = el('section', 'ref-reader-body');
    body.append(el('p', 'ref-meta', '本条消息引用 · ' + rangeLabel(ref)));
    appendCards(body, ref, turn => ref.version === 2 ? recordCard(ref, turn, modal) : card(turn));
    modal.node.append(body);
    modal.node.showModal();
  }

  function renderDraft(mount, references = [], { edit, remove }) {
    if (!mount) return;
    mount.replaceChildren();
    mount.hidden = !references.length;
    for (const ref of references) {
      const chip = el('span', 'ref-draft-chip');
      const range = rangeLabel(ref);
      const open = button('ref-chip-button', '', () => edit(ref.conversationId));
      open.dataset.editId = ref.conversationId;
      open.setAttribute('aria-label', '修改引用 ' + ref.title + ' · ' + range);
      open.title = '修改引用范围 · ' + ref.title;
      open.append(icon('link'), el('span', 'ref-chip-title', ref.title), el('small', '', range));
      const del = button('ref-remove', '', () => {
        remove(ref.conversationId);
        document.getElementById('input')?.focus();
      });
      del.dataset.removeId = ref.conversationId;
      del.setAttribute('aria-label', '移除引用 ' + ref.title);
      del.title = '移除引用';
      del.append(icon('close'));
      chip.append(open, del);
      mount.append(chip);
    }
  }
  function renderSent(mount, references) {
    if (!mount || !references?.length) return;
    const row = el('div', 'ref-chips ref-sent');
    for (const ref of references) {
      const item = button('ref-sent-chip', '', () => read(ref, item));
      const label = ref.title + ' · ' + rangeLabel(ref);
      item.title = '查看引用 · ' + label;
      item.setAttribute('aria-label', item.title);
      item.append(icon('link'), el('span', 'ref-chip-title', label));
      row.append(item);
    }
    mount.append(row);
  }

  const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  function meta(chat) {
    const time = new Date(chat.updatedAt);
    return [chat.project, chat.updatedAt && Number.isFinite(time.getTime()) && dateFormat.format(time)].filter(Boolean).join(' · ');
  }

  function pick({ references = [], editingId, excludeId, onConfirm }) {
    const api = root.api.history;
    const original = new Map(references.map(ref => [ref.conversationId, ref]));
    const opener = document.activeElement?.closest?.('[data-edit-id]') || document.getElementById('btnAttach');
    const modal = dialog('conversationReferencePicker', '引用对话', opener);
    const { node } = modal;
    node.classList.add('ref-picker');
    const narrow = () => root.matchMedia('(max-width: 689px)').matches;
    node.dataset.pane = editingId ? 'preview' : 'list';

    // Static structure only. All history fields, search queries and errors are rendered as text.
    node.insertAdjacentHTML('beforeend', `
      <div class="ref-panes">
        <section class="ref-sources" aria-label="选择会话">
          <label class="ref-search"><input type="search" aria-label="搜索本地对话" placeholder="搜索标题、项目或内容" autocomplete="off"></label>
          <span class="ref-list-label">最近对话</span><div id="ref-chats"></div>
        </section>
        <section class="ref-preview" aria-label="引用预览">
          <button type="button" id="ref-back">对话列表</button>
          <div class="ref-preview-head" hidden><h3></h3><p class="ref-meta"></p>
            <div class="ref-scope"><span>引用范围</span><div role="group" aria-label="引用范围"><button type="button" data-scope="all">整段对话</button><button type="button" data-scope="selected">指定轮次</button></div></div>
          </div>
          <div id="ref-turns"></div>
        </section>
      </div>
      <p class="ref-error" role="alert" hidden></p>
      <footer class="ref-foot"><span class="ref-selected" role="status"></span><button id="ref-cancel" type="button">取消</button><button id="ref-confirm" type="button" disabled>引用</button></footer>`);
    const find = selector => node.querySelector(selector);
    const search = find('input[type=search]'), chats = find('#ref-chats'), turns = find('#ref-turns');
    const previewHead = find('.ref-preview-head'), errorLine = find('.ref-error');
    const previewTitle = previewHead.querySelector('h3'), previewMeta = previewHead.querySelector('.ref-meta');
    const confirm = find('#ref-confirm');
    find('.ref-search').prepend(icon('search'));
    find('#ref-back').prepend(icon('back'));

    const choices = new Map();
    let items = [], hasMoreChats = false, loadingChats = false;
    let current = null, page = null, savedPreview = null, hasMoreTurns = false, loadingTurns = false, saving = false;
    let listRequest = 0, pageRequest = 0, searchTimer;
    let retainEditing = !!editingId;
    const active = () => openModal === modal;
    modal.onDismiss = () => {
      clearTimeout(searchTimer);
      if (loadingChats) api.referenceCancel?.()?.catch(() => {});
    };
    function showError(message) {
      errorLine.textContent = message || '';
      errorLine.hidden = !message;
    }
    function choice() {
      if (!choices.has(current.id)) {
        const saved = original.get(current.id);
        const priorTurns = new Map(saved?.turns.map(turn => [turn.index, turn]) || []);
        choices.set(current.id, { scope: saved?.scope || 'all', indexes: new Set(priorTurns.keys()), priorTurns });
      }
      return choices.get(current.id);
    }
    function checkPriorTurns(selection, rows, total) {
      let changed = false;
      for (const index of selection.indexes) {
        if (index >= total) {
          selection.indexes.delete(index);
          changed = true;
        }
      }
      for (const turn of rows) {
        const prior = selection.priorTurns.get(turn.index);
        selection.priorTurns.delete(turn.index);
        if (prior && (prior.key ? prior.key !== turn.key : prior.user !== turn.user || prior.assistant !== turn.assistant)) {
          changed = selection.indexes.delete(turn.index) || changed;
        }
      }
      return changed;
    }
    function count() {
      if (!page || !current) return 0;
      return choice().scope === 'all' ? page.total : choice().indexes.size;
    }
    function footer() {
      const n = count();
      const status = savedPreview ? '已保存 ' + savedPreview.turns.length : '已选 ' + n;
      find('.ref-selected').replaceChildren(icon('page'), status + ' 轮');
      confirm.disabled = !n || saving;
      confirm.replaceChildren(saving ? '正在添加…' : (editingId || original.has(current?.id) ? '更新引用' : '引用 ' + n + ' 轮'), icon('right'));
      for (const control of node.querySelectorAll('[data-scope]')) {
        control.setAttribute('aria-pressed', String(!!current && choice().scope === control.dataset.scope));
      }
    }
    function retry(mount, message, fn) {
      const line = el('div', 'ref-notice');
      line.append(el('span', '', message), button('ref-more', '重试', () => { line.remove(); fn(); }));
      mount.append(line);
    }
    function moreButton(kind, action) {
      const control = button('ref-more', '显示更多' + (kind === 'list' ? '对话' : '轮次'), action);
      control.dataset.more = kind;
      return control;
    }
    function updateListSelection() {
      for (const item of chats.querySelectorAll('[data-id]')) item.setAttribute('aria-pressed', String(item.dataset.id === current?.id));
    }
    function showPreviewMeta() {
      previewMeta.textContent = [meta(current), page && page.total + ' 轮'].filter(Boolean).join(' · ');
    }
    function makeRow(chat) {
      const item = button('ref-chat', '', () => {
        retainEditing = false;
        node.dataset.pane = 'preview';
        if (current?.id !== chat.id || !page) selectChat(chat);
        if (narrow()) find('#ref-back').focus();
      });
      item.dataset.id = chat.id;
      item.setAttribute('aria-pressed', String(current?.id === chat.id));
      item.title = chat.title;
      const info = el('span', 'ref-chat-info');
      info.append(el('strong', '', chat.title), el('small', '', meta(chat)));
      item.append(icon('chat'), info);
      if (original.has(chat.id)) item.append(icon('check'));
      return item;
    }
    async function loadList(append = false) {
      if (!active() || append && loadingChats) return;
      const request = ++listRequest;
      const query = search.value.trim();
      const offset = append ? items.length : 0;
      if (!append) {
        chats.replaceChildren(el('p', 'ref-notice', '正在读取对话…'));
        items = [];
        hasMoreChats = false;
      } else chats.querySelector('[data-more=list]')?.remove();
      find('.ref-list-label').textContent = query ? '搜索结果' : '最近对话';
      loadingChats = true;
      try {
        const data = await api.referenceList({ query, excludeId, offset, limit: listSize });
        if (!active() || request !== listRequest) return;
        const rows = data.items;
        items.push(...rows);
        const listed = rows.find(chat => chat.id === current?.id);
        if (listed) {
          current = listed;
          if (!savedPreview) showPreviewMeta();
        }
        hasMoreChats = data.hasMore && rows.length > 0;
        if (!append) chats.replaceChildren();
        const nodes = rows.map(makeRow);
        chats.append(...nodes);
        if (hasMoreChats) chats.append(moreButton('list', () => loadList(true)));
        if (!items.length) chats.append(el('p', 'ref-notice', query ? '没有匹配的对话' : '暂无可引用的对话'));
        if (append) nodes[0]?.focus({ preventScroll: true });
        if (!append && !retainEditing && (!current || !items.some(chat => chat.id === current.id))) {
          const previewFirst = !narrow() || node.dataset.pane === 'preview';
          selectChat(previewFirst ? items.find(chat => !original.has(chat.id)) || items[0] || null : null);
        } else updateListSelection();
      } catch (error) {
        if (active() && request === listRequest) {
          if (!append) chats.replaceChildren();
          retry(chats, error.message || '对话列表读取失败', () => loadList(append));
        }
      } finally {
        if (request === listRequest) loadingChats = false;
      }
    }

    function appendTurn(turn) {
      const line = el('div', 'ref-turn-line');
      const selected = choice().scope === 'selected';
      if (selected) {
        const checkbox = el('input');
        checkbox.type = 'checkbox';
        checkbox.dataset.index = turn.index;
        checkbox.checked = choice().indexes.has(turn.index);
        checkbox.setAttribute('aria-label', '引用第 ' + (turn.index + 1) + ' 轮');
        checkbox.onchange = () => {
          const indexes = choice().indexes;
          if (checkbox.checked) indexes.add(turn.index);
          else indexes.delete(turn.index);
          footer();
        };
        line.append(checkbox);
      }
      line.append(card(turn));
      turns.append(line);
    }
    function renderTurns() {
      turns.replaceChildren();
      if (page) {
        for (const turn of page.turns) appendTurn(turn);
        if (!page.total) turns.append(el('p', 'ref-notice', '这条对话还没有问答'));
        if (hasMoreTurns) turns.append(moreButton('turns', () => loadTurns(true)));
      }
      footer();
    }
    function selectChat(chat) {
      current = chat;
      page = null;
      savedPreview = null;
      hasMoreTurns = false;
      pageRequest++;
      showError('');
      updateListSelection();
      previewHead.hidden = !chat;
      turns.replaceChildren();
      footer();
      if (chat) {
        previewTitle.textContent = previewTitle.title = chat.title;
        showPreviewMeta();
        loadTurns();
      } else {
        turns.append(el('p', 'ref-notice ref-empty-preview', '选择一条本地对话'));
      }
    }
    async function loadTurns(append = false) {
      if (!active() || !current || append && loadingTurns) return;
      const request = ++pageRequest;
      const offset = append ? page.turns.length : 0;
      if (!append) {
        page = null;
        savedPreview = null;
        find('.ref-scope').hidden = true;
        footer();
        turns.replaceChildren(el('p', 'ref-notice', '正在读取问答…'));
      }
      else turns.querySelector('[data-more=turns]')?.remove();
      loadingTurns = true;
      try {
        const data = await api.referencePage({ conversationId: current.id, offset, limit: pageSize });
        if (!active() || request !== pageRequest) return;
        const selection = choice();
        if (selection.revision != null && selection.revision !== data.revision) {
          selection.indexes.clear();
          if (append) selectChat(current);
          showError('原对话已更新，请重新确认引用范围。');
          if (append) return;
        }
        selection.revision = data.revision;
        if (checkPriorTurns(selection, data.turns, data.total) && selection.scope === 'selected') {
          showError('原对话已更新，请重新勾选有变动的轮次。');
        }
        hasMoreTurns = data.hasMore && data.turns.length > 0;
        if (!append) {
          page = { revision: data.revision, turns: [], total: data.total };
          previewTitle.textContent = previewTitle.title = data.title;
          showPreviewMeta();
          find('.ref-scope').hidden = false;
          turns.replaceChildren();
        }
        page.turns.push(...data.turns);
        for (const turn of data.turns) appendTurn(turn);
        if (!page.total) turns.append(el('p', 'ref-notice', '这条对话还没有问答'));
        if (hasMoreTurns) turns.append(moreButton('turns', () => loadTurns(true)));
        if (append) turns.querySelectorAll('.ref-turn summary')[offset]?.focus({ preventScroll: true });
        footer();
      } catch (error) {
        if (active() && request === pageRequest) {
          if (!append) turns.replaceChildren();
          retry(turns, errorText(error), () => loadTurns(append));
          if (!append && original.has(current.id)) {
            savedPreview = original.get(current.id);
            previewMeta.textContent = '草稿已保存的引用 · ' + rangeLabel(savedPreview);
            if (savedPreview.version !== 2) appendCards(turns, savedPreview, card);
            footer();
          }
        }
      } finally {
        if (request === pageRequest) loadingTurns = false;
      }
    }

    async function confirmSelection() {
      if (!active() || !page || !current || !count() || saving) return;
      saving = true;
      find('.ref-panes').inert = true;
      showError('');
      footer();
      try {
        const selection = choice();
        const result = await api.referenceSnapshot({ conversationId: current.id, scope: selection.scope,
          indexes: selection.scope === 'selected' ? [...selection.indexes].sort((a, b) => a - b) : [], revision: page.revision });
        if (!active()) return;
        if (selection.scope === 'selected' && checkPriorTurns(selection, result.turns, page.total)) {
          renderTurns();
          showError('原对话已更新，请重新勾选有变动的轮次。');
          return;
        }
        const next = new Map(original);
        if (editingId && editingId !== result.conversationId) next.delete(editingId);
        next.set(result.conversationId, result);
        await onConfirm(root.RelayReferenceContent.normalize([...next.values()]));
        if (active()) {
          modal.dismiss(false);
          document.getElementById('input')?.focus();
        }
      } catch (error) {
        if (active()) {
          showError(error.message || '暂时无法引用，请重试。');
          errorLine.append(button('ref-more', '重新读取', () => { showError(''); loadTurns(); }));
        }
      } finally {
        if (active()) { saving = false; find('.ref-panes').inert = false; footer(); }
      }
    }
    find('#ref-cancel').onclick = () => modal.dismiss(true);
    confirm.onclick = confirmSelection;
    for (const control of node.querySelectorAll('[data-scope]')) control.onclick = () => {
      if (!current || choice().scope === control.dataset.scope) return;
      choice().scope = control.dataset.scope;
      renderTurns();
    };
    find('#ref-back').onclick = () => {
      node.dataset.pane = 'list';
      (chats.querySelector('[aria-pressed=true]') || search).focus();
    };
    search.oninput = () => {
      listRequest++;
      retainEditing = false;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => loadList(), 160);
    };
    node.showModal();
    if (editingId && original.has(editingId)) selectChat({ id: editingId, title: original.get(editingId).title });
    if (narrow() && editingId) find('#ref-back').focus();
    else if (!narrow()) search.focus();
    loadList();
  }

  root.RelayConversationReferences = { pick, close, renderDraft, renderSent };
})(window);
