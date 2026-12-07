'use strict';

window.RelayStorageSettings = (() => {
  const integer = new Intl.NumberFormat('zh-CN');
  const fileCount = value => Number.isFinite(value) ? integer.format(value) + ' 个文件' : '—';
  const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
  const PAGE_SIZE = 25;
  const commonEntryLabels = { process: '会话过程文件', history: '会话历史', output: '会话成果目录' };
  const issueLabels = {
    ENOENT: '位置缺失或离线', EACCES: '无读取权限', EPERM: '无读取权限',
    INVALID_REGISTRY: '会话目录登记无效', UNSAFE_ROOT: '目录位置已改变',
    WORKSPACE_NOT_OWNED: '工作区归属无法核实', SCRATCH_NOT_OWNED: '过程目录归属无法核实',
    OVERLAPPING_OWNERSHIP: '目录登记重叠', DIRECTORY_CHANGED: '扫描时目录发生变化',
    PROJECT_DIRECTORY_CHANGED: '项目位置已改变', PROJECT_HISTORY_CHANGED: '读取时历史记录发生变化',
    PROJECT_FILE_CHANGED: '扫描时项目文件发生变化', INVALID_PROJECT_HISTORY: '项目会话历史无效',
    PROJECT_HISTORY_TOO_LARGE: '历史文件超过本次交付记录读取上限（128 MiB）',
    INVALID_DELIVERY_SNAPSHOT: '交付记录无效', DELIVERY_SNAPSHOT_PARTIAL: '交付记录尚不完整',
  };

  function bytes(value) {
    if (!Number.isFinite(value) || value < 0) return '—';
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    return value.toLocaleString('zh-CN', { maximumFractionDigits: unit >= 3 ? 2 : 1 }) + ' ' + units[unit];
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function button(label, action) {
    const node = element('button', 'rstore-button', label);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  }

  // Storage categories use the same symbol and colour in every view.
  const paths = {
    process: 'M12 3 2.5 8 12 13l9.5-5L12 3Zm-9.5 9L12 17l9.5-5m-19 4L12 21l9.5-5',
    output: 'M4 13v6a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-6M12 15V3m-4.5 4.5L12 3l4.5 4.5',
    history: 'M3 10a9 9 0 1 1 1 7M3 4v6h6m3-3v5l3 2',
    ledger: 'M5 3h14v18H5zM9 8h6m-6 4h6m-6 4h3',
    inputs: 'm8 13 6.5-6.5a2.3 2.3 0 0 1 3.2 3.2l-8 8a4.3 4.3 0 1 1-6.1-6.1l8.6-8.6',
    browser: 'M3 5h18v14H3zM3 9h18M6 7h.01M9 7h.01',
    sdk: 'M6 6h12v12H6zM9 3v3m6-3v3M9 18v3m6-3v3M3 9h3m-3 6h3m12-6h3m-3 6h3M10 10h4v4h-4z',
    other: 'M3.5 3.5h6v6h-6zM14.5 3.5h6v6h-6zM3.5 14.5h6v6h-6zM14.5 14.5h6v6h-6z',
    conversation: 'M20.5 14.5a3 3 0 0 1-3 3H9l-5.5 4v-15a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3zM8 8.5h8M8 12h5',
    location: 'M3 17V6a2 2 0 0 1 2-2h4l2.5 3H18a2 2 0 0 1 2 2v1M3 18l2.5-7H22l-3 8a1 1 0 0 1-1 .7H5a2 2 0 0 1-2-1.7Z',
    refresh: 'M20 5v5h-5M4 19v-5h5M5 9a7.5 7.5 0 0 1 12.5-4L20 8m-1 7a7.5 7.5 0 0 1-12.5 4L4 16',
    files: 'M8 3h7l4 4v12H8zM15 3v5h4M5 7v14h10',
    clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 6v6l4 2',
    chevron: 'm8 10 4 4 4-4',
    warning: 'M12 3 2.5 20h19L12 3Zm0 6v5m0 3v.1',
  };

  function icon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', paths[name] || paths.other);
    svg.append(path);
    return svg;
  }

  function iconButton(name, label, action, context) {
    const control = button('', action);
    control.classList.add('rstore-icon-button');
    control.dataset.action = name;
    control.title = label;
    control.setAttribute('aria-label', context ? label + ' · ' + context : label);
    control.append(icon(name));
    return control;
  }

  function pathCaption(value) {
    const node = element('span', 'rstore-path');
    node.title = value;
    const split = Math.max(0, value.lastIndexOf('/'), value.lastIndexOf('\\'));
    const parent = value.slice(0, split);
    const leaf = value.slice(split);
    if (parent) node.append(element('span', 'rstore-path-parent', parent));
    const tail = element('span', 'rstore-path-leaf');
    // Keep the full path selectable while shortening long directory IDs visually.
    if (/^[/\\]?[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(leaf)) {
      tail.append(element('span', 'rstore-path-id', leaf.slice(0, -4)), leaf.slice(-4));
    } else {
      tail.textContent = leaf;
    }
    node.append(tail);
    return node;
  }

  // Only materialize one page of file paths / conversation actions at a time.
  function list(mount, items, row, emptyText) {
    if (!items.length) { mount.append(element('p', 'rstore-note', emptyText)); return; }
    let count = 0;
    const more = button('', () => append(true));
    more.classList.add('rstore-more');
    function append(focusNext = false) {
      const end = Math.min(count + PAGE_SIZE, items.length);
      const firstNew = count;
      const batch = document.createDocumentFragment();
      let next;
      for (; count < end; count++) {
        const item = row(items[count]);
        if (count === firstNew) next = item;
        batch.append(item);
      }
      more.before(batch);
      more.textContent = '显示更多（剩余 ' + integer.format(items.length - count) + '）';
      more.hidden = count === items.length;
      if (focusNext && next) { next.tabIndex = -1; next.focus({ preventScroll: true }); }
    }
    mount.append(more);
    append();
  }

  function create({ mount, api, openConversation }) {
    const root = element('div', 'relay-storage-settings');
    const heading = element('header', 'rstore-heading');
    const refresh = iconButton('refresh', '重新统计', () => request(true));
    heading.append(element('h2', '', '设备存储'), refresh);
    const metric = element('div', 'rstore-metric');
    const total = element('strong', 'rstore-total', '—');
    const meta = element('div', 'rstore-meta');
    const files = element('span', 'rstore-file-count');
    const countText = element('span');
    files.append(icon('files'), countText);
    const updated = element('span', 'rstore-updated');
    const timestamp = element('time');
    updated.append(icon('clock'), timestamp);
    meta.append(files, updated);
    const bar = element('div', 'rstore-meter');
    bar.setAttribute('aria-hidden', 'true');
    metric.append(total, bar, meta);
    const status = element('p', 'rstore-status');
    status.setAttribute('role', 'status');
    const measured = element('div', 'rstore-panel rstore-measured');
    const body = element('div', 'rstore-body');
    root.append(heading, metric, status, measured, body);
    mount.replaceChildren(root);
    let active = false, destroyed = false, epoch = 0, revision = -1;
    let state = {}, snapshot = null, unsubscribe = null, pending = false;
    let selected = 'category';
    const openGroups = new Set();
    const largest = (a, b) => b.bytes - a.bytes;

    async function runAction(row, action, fallback) {
      const current = epoch;
      row.querySelector('[role=alert]')?.remove();
      try {
        const result = await action();
        if (result === false || result?.ok === false) throw new Error(result?.error || fallback);
      } catch (error) {
        if (current !== epoch || !active || !row.isConnected) return;
        const notice = element('p', 'rstore-status rstore-error', error.message || fallback);
        notice.setAttribute('role', 'alert');
        row.append(notice);
      }
    }

    function entryRow(entry, { projectFile, category, ownerGrouped, showOwnerAction = true } = {}) {
      const row = element('div', 'rstore-entry');
      const info = element('div', 'rstore-entry-info');
      const ids = entry.conversationIds?.length ? entry.conversationIds : entry.conversationId ? [entry.conversationId] : [];
      const titleFor = id => typeof snapshot.conversationTitles?.[id] === 'string' ? snapshot.conversationTitles[id] : id;
      const singleTitle = ids.length === 1 ? titleFor(ids[0]) : '';
      const namedOwner = !projectFile && !ownerGrouped && singleTitle && singleTitle !== ids[0];
      const label = namedOwner ? singleTitle : entry.label || entry.path;
      const name = element('strong', '', label);
      name.title = label;
      info.append(name);
      const captions = element('div', 'rstore-subline');
      if (namedOwner && entry.label && entry.label !== label && entry.label !== category?.label && entry.label !== commonEntryLabels[category?.id]) {
        captions.append(element('span', 'rstore-owner', entry.label));
      }
      if (projectFile && entry.sources?.length === 1 && entry.sources[0] === 'final-reference') {
        captions.append(element('span', 'rstore-owner', '交付引用'));
      }
      if (entry.path && entry.path !== label) captions.append(pathCaption(entry.path));
      if (captions.childElementCount) info.append(captions);
      const actions = element('div', 'rstore-actions');
      const conversationAction = id => runAction(row,
        () => openConversation(id, snapshot.conversationKinds?.[id]), '这条会话已移除或暂时无法打开。');
      if (ids.length === 1 && showOwnerAction) {
        const open = iconButton('conversation', '查看会话', () => conversationAction(ids[0]), singleTitle);
        if (!namedOwner && !ownerGrouped) open.title = open.getAttribute('aria-label');
        actions.append(open);
      } else if (ids.length > 1) {
        const picker = element('span', 'rstore-picker');
        const select = element('select', 'rstore-owner-select');
        select.title = '查看关联会话（' + ids.length + '）';
        select.setAttribute('aria-label', select.title);
        const placeholder = element('option', '', '查看会话（' + integer.format(ids.length) + '）');
        placeholder.value = '';
        select.append(placeholder);
        for (const id of ids) {
          const option = element('option', '', titleFor(id));
          option.value = id;
          select.append(option);
        }
        select.addEventListener('change', () => {
          const id = select.value;
          select.selectedIndex = 0;
          if (id) void conversationAction(id);
        });
        picker.append(icon('conversation'), icon('chevron'), select);
        actions.append(picker);
      }
      if (entry.path) actions.append(iconButton('location', '打开位置', () =>
        runAction(row, () => api.openLocation({ path: entry.path }), '暂时无法打开这个位置。'), entry.path));
      const amount = element('div', 'rstore-amount');
      amount.append(element('strong', '', bytes(entry.bytes)), element('small', '', fileCount(entry.files)));
      row.append(info, amount);
      if (actions.childElementCount) row.append(actions);
      return row;
    }

    function disclosure(key, className, summary, children, render) {
      const details = element('details', className);
      let populated = false;
      const populate = () => {
        if (!populated) { render(children); populated = true; }
      };
      details.append(summary, children);
      if (openGroups.has(key)) { details.open = true; populate(); }
      details.addEventListener('toggle', () => {
        if (!details.isConnected) return;
        if (details.open) { openGroups.add(key); populate(); }
        else openGroups.delete(key);
      });
      return details;
    }

    function group(key, label, amount, count, render, symbol = 'other', note = '') {
      const summary = element('summary', 'rstore-summary');
      const badge = element('span', 'rstore-symbol');
      badge.dataset.symbol = symbol;
      badge.append(icon(symbol));
      const name = element('span', 'rstore-label', label);
      name.title = label;
      summary.append(badge, name);
      if (note) summary.append(element('span', 'rstore-group-note', note));
      if (count != null) summary.append(element('span', 'rstore-count', fileCount(count)));
      if (amount != null) summary.append(element('strong', 'rstore-size', bytes(amount)));
      return disclosure(key, 'rstore-group', summary, element('div', 'rstore-details'), render);
    }

    function byConversation(categories) {
      const buckets = new Map();
      for (const cat of categories) for (const entry of cat.entries) {
        const ids = entry.conversationIds?.length ? entry.conversationIds : entry.conversationId ? [entry.conversationId] : [];
        const id = ids.length === 1 ? ids[0] : null;
        const key = id ? 'owner-' + id : ids.length ? 'shared' : 'other';
        let bucket = buckets.get(key);
        if (!bucket) {
          const title = id ? snapshot.conversationTitles?.[id] : null;
          const label = id ? (typeof title === 'string' && title || id) : ids.length ? '共享文件' : '其他文件';
          bucket = { key, id, label, bytes: 0, files: 0, rows: [] };
          buckets.set(key, bucket);
        }
        bucket.bytes += entry.bytes;
        bucket.files += entry.files;
        bucket.rows.push(entry);
      }
      return [...buckets.values()].sort((a, b) => Number(a.key === 'other') - Number(b.key === 'other') || largest(a, b));
    }

    function coverage(which, record) {
      if (!record?.partial && !record?.issues?.length) return null;
      const issues = record.issues || [];
      const summary = element('summary', 'rstore-coverage-toggle');
      summary.append(icon('warning'), which === 'managed' ? '部分位置未统计' : '项目成果统计不完整', icon('chevron'));
      return disclosure('issues-' + which, 'rstore-coverage', summary, element('div', 'rstore-coverage-issues'), mount => {
        list(mount, issues, issue => {
          const row = element('div', 'rstore-issue');
          const reason = issueLabels[issue.code] || '未能核实';
          row.append(element('strong', '', reason), element('span', 'rstore-path', [issue.path, issue.code].filter(Boolean).join(' · ')));
          return row;
        }, '当前仅显示已核实的文件。');
        if (record.issueCount > issues.length) mount.append(element('p', 'rstore-note',
          '共 ' + integer.format(record.issueCount) + ' 处异常，已列出前 ' + integer.format(issues.length) + ' 处。'));
      });
    }

    function renderSnapshot() {
      body.replaceChildren();
      bar.replaceChildren();
      const heading = element('div', 'rstore-section-heading');
      const toggle = element('div', 'rstore-switch');
      toggle.setAttribute('role', 'group');
      toggle.setAttribute('aria-label', '占用明细视图');
      const results = element('div', 'rstore-panel');
      const cats = [...snapshot.categories].sort(largest);
      for (const cat of cats) {
        if (cat.bytes > 0) {
          const mark = element('span');
          mark.dataset.symbol = cat.id;
          mark.title = cat.label + ' · ' + bytes(cat.bytes);
          mark.style.flexGrow = String(cat.bytes / snapshot.bytes);
          bar.append(mark);
        }
      }
      bar.hidden = !bar.childElementCount;
      const views = [['category', '用途'], ['location', '位置'], ['conversation', '会话']];
      let conversations;
      function display(which) {
        selected = which;
        for (const control of toggle.children) control.setAttribute('aria-pressed', String(control.dataset.view === which));
        results.replaceChildren();
        if (which === 'location') {
          list(results, [...snapshot.locations].sort(largest), entryRow, '尚无已核实的位置。');
        } else if (which === 'conversation') {
          conversations ||= byConversation(cats);
          list(results, conversations, bucket => group('conversation-' + bucket.key, bucket.label, bucket.bytes, bucket.files, mount => {
            const rows = bucket.rows.sort(largest);
            list(mount, rows, entry => entryRow(entry, {
              ownerGrouped: !!bucket.id, showOwnerAction: !bucket.id || entry === rows[0],
            }), '此会话暂无文件。');
          }, bucket.id ? 'conversation' : 'other'), '暂无文件');
        } else {
          for (const cat of cats) results.append(group('cat-' + cat.id, cat.label, cat.bytes, cat.files, mount =>
            list(mount, [...cat.entries].sort(largest), entry => entryRow(entry, { category: cat }), '此分类暂无文件。'), cat.id));
          if (!cats.length) results.append(element('p', 'rstore-note', '尚无已统计的文件。'));
        }
      }
      for (const [key, label] of views) {
        const control = button(label, () => display(key));
        control.setAttribute('aria-label', '按' + label);
        control.dataset.view = key;
        toggle.append(control);
      }
      heading.append(toggle);
      body.append(heading, results);
      display(selected);
      metric.querySelector('.rstore-coverage')?.remove();
      const warning = coverage('managed', snapshot);
      if (warning) metric.append(warning);
      const outputs = snapshot.projectOutputs;
      if (outputs) {
        const project = element('section', 'rstore-project');
        const panel = element('div', 'rstore-panel');
        if (outputs.pending) {
          panel.append(element('p', 'rstore-pending', state.status === 'error' ? '项目成果统计尚未完成。' : '正在核对项目交付记录…'));
        } else {
          panel.append(group('projects', '项目成果', outputs.bytes, outputs.files, mount =>
            list(mount, [...outputs.entries].sort(largest), entry => entryRow(entry, { projectFile: true }), '暂无已登记的项目成果。'),
          'location', '单独统计'));
        }
        const projectWarning = coverage('projects', outputs);
        if (projectWarning) panel.append(projectWarning);
        project.append(panel);
        const coverageNotes = [];
        if (outputs.missingFiles) coverageNotes.push(integer.format(outputs.missingFiles) + ' 个已登记文件已移走或删除');
        if (outputs.legacyTurns) coverageNotes.push(integer.format(outputs.legacyTurns) + ' 轮历史对话缺少交付记录');
        if (coverageNotes.length) project.append(element('p', 'rstore-note', coverageNotes.join(' · ')));
        body.append(project);
      }
    }

    function renderState() {
      const scanning = state.status === 'scanning';
      const progress = state.progress;
      const hasSnapshot = !!snapshot;
      const validDate = snapshot && new Date(snapshot.generatedAt);
      refresh.disabled = pending || scanning;
      refresh.title = scanning ? '正在统计…' : '重新统计';
      refresh.setAttribute('aria-label', refresh.title);
      refresh.classList.toggle('rstore-scanning', scanning);
      body.hidden = !hasSnapshot;
      if (!hasSnapshot) bar.hidden = true;
      const [number, unit] = bytes(hasSnapshot ? snapshot.bytes : progress?.bytes).split(' ');
      total.replaceChildren(number);
      if (unit) total.append(' ', element('span', 'rstore-unit', unit));
      const count = hasSnapshot ? snapshot.files : progress?.files;
      files.hidden = !Number.isFinite(count);
      countText.textContent = fileCount(count);
      updated.hidden = !validDate || !Number.isFinite(validDate.getTime());
      if (!updated.hidden) {
        timestamp.dateTime = validDate.toISOString();
        timestamp.textContent = dateFormat.format(validDate);
        updated.title = '上次统计 · ' + timestamp.textContent;
        timestamp.setAttribute('aria-label', updated.title);
      }
      meta.hidden = files.hidden && updated.hidden;
      let message = '';
      if (state.status === 'error') message = state.error || '暂时无法统计，请重试。';
      else if (scanning) {
        message = progress?.phase === 'projects' ? '正在核对项目成果…' : '正在统计…';
        if (hasSnapshot && !snapshot.provisional) {
          if (progress) message += ' 已扫描 ' + bytes(progress.bytes) + '，' + fileCount(progress.files) + '。';
          message += ' 当前显示上次结果。';
        }
      } else if (!hasSnapshot) message = '正在读取存储信息…';
      status.textContent = message;
      status.hidden = !message;
      status.classList.toggle('rstore-error', state.status === 'error');
      const liveCategories = !hasSnapshot && scanning && progress?.categories?.filter(cat => cat.files > 0);
      measured.hidden = !liveCategories?.length;
      if (!measured.hidden) {
        measured.replaceChildren(element('h3', '', '已扫描的分类'));
        for (const cat of liveCategories) {
          const row = element('div', 'rstore-summary');
          row.append(element('span', 'rstore-label', cat.label), element('strong', 'rstore-size', bytes(cat.bytes)));
          measured.append(row);
        }
      }
      const pendingProject = snapshot?.projectOutputs?.pending && body.querySelector('.rstore-pending');
      if (pendingProject && state.status === 'error') pendingProject.textContent = '项目成果统计尚未完成。';
    }

    function accept(update) {
      if (!active || !update || (update.revision ?? 0) < revision) return;
      revision = update.revision ?? 0;
      state = update;
      if (update.snapshot && (!snapshot || snapshot.generatedAt !== update.snapshot.generatedAt
          || snapshot.provisional !== update.snapshot.provisional || !snapshot.generatedAt)) {
        snapshot = update.snapshot;
        renderSnapshot();
      }
      renderState();
    }

    async function request(force) {
      if (!active || pending) return;
      const current = epoch, before = revision;
      pending = true;
      renderState();
      try {
        const result = force ? await api.refresh() : await api.get();
        if (current !== epoch) return;
        if (!result || result.ok === false) throw new Error(result?.error || '暂时无法读取存储信息。');
        accept(result);
      } catch (error) {
        if (current === epoch && before === revision) state = { status: 'error', error: error.message || '暂时无法读取存储信息。' };
      } finally {
        if (current === epoch) { pending = false; renderState(); }
      }
    }

    function show() {
      if (destroyed || active) return;
      active = true;
      unsubscribe = api?.onChanged?.(accept);
      void request(false);
    }
    function suspend() {
      active = false;
      epoch++;
      pending = false;
      unsubscribe?.();
      unsubscribe = null;
    }
    function destroy() {
      suspend();
      destroyed = true;
      root.remove();
    }
    renderState();
    return { show, suspend, destroy };
  }

  return { create };
})();
