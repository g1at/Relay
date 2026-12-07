/* Governed memory overview. Uses existing IPC revisions, document host and Relay controls. */
(() => {
  'use strict';
  const TYPES = { user: '用户', feedback: '反馈', project: '项目', reference: '参考' };
  const UNDO_TTL_MS = 5 * 60 * 1000;
  // Receipts survive leaving and reopening the management page in this window.
  let recentUndo = null;
  const ownerOf = item => item.scope === 'project' ? item.projectId || null : !item.scope || item.scope === 'global' ? 'global' : null;
  const sameOwner = (a, b) => !!a && !!b && (a.scope || 'global') === (b.scope || 'global') && (a.projectId || null) === (b.projectId || null);
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
  const glyphs = {
    chevron:'<path d="m9 5 7 7-7 7"/>', search:'<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>',
    settings:'<path d="M4 7h7m4 0h5M4 17h3m4 0h9"/><circle cx="13" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
    sparkles:'<path d="m10 4 1.8 5.2L17 11l-5.2 1.8L10 18l-1.8-5.2L3 11l5.2-1.8Z"/><path d="M18 2v4m-2-2h4m-1 11v5m-2.5-2.5h5"/>',
    clock:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', check:'<path d="m5 12 4 4L19 6"/>',
    edit:'<path d="m15 5 4 4M4 20l4-1L20 7a2.8 2.8 0 0 0-4-4L4 15Z"/>',
    chat:'<path d="M21 11a8 8 0 0 1-8 8H7l-4 3V6a3 3 0 0 1 3-3h7a8 8 0 0 1 8 8Z"/><path d="M7 8h10M7 12h6"/>',
  };
  const icon = name => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${glyphs[name] || ''}</svg>`;
  const stateOf = item => item.health?.state || (['expired', 'superseded'].includes(item.status) || item.scope === 'retired' ? 'inactive' : item.status === 'draft' || item.confidence === 'inferred' && item.status === 'active' ? 'draft' : 'active');
  const fileKey = file => /^Win/i.test(navigator.platform || '') ? file.toLowerCase() : file;
  const titleOf = item => item.displayTitle ?? (item.name || item.file);
  const summaryOf = item => item.displaySummary ?? (item.description || '');
  function historyLabel(item) {
    if (item.reviewDisposition === 'ignored') return '已忽略';
    if (item.status === 'superseded') return '已替代';
    if (item.scope === 'retired') return '已停用';
    if (item.health?.label === '其他项目') return '其他项目';
    if (item.status === 'expired' || item.health?.label === '已过期') return '已过期';
    return item.health?.label || '未在使用';
  }

  function create(options) {
    const { mount, api, notify, confirm, openDetail, renderBody } = options;
    let items = [], archives = [], projectNames = new Map(), tab = 'active', query = '', type = 'all', scope = options.initialProjectId || 'all';
    let trash = [];
    let expanded = false, filtersOpen = false, selected = null, generation = 0, archiveError = '', listError = '', projectWarning = '';
    let notice = null, undoTimer = 0, reviewSequence = 0, scopeMenuMarkup = '';
    const reviews = new Map(), busy = new Set();
    mount.className = 'mem-overview';
    mount.innerHTML = `<header class="mem-overview-header"><h2 data-memory-heading>Relay 记忆</h2><div data-memory-scope-control></div></header>
      <div class="memory-check-summary" data-mem-check-summary role="status" aria-live="polite" hidden></div>
      <div class="mem-inline-error" data-memory-load-error role="status" hidden></div>
      <div class="mem-operation-status" data-memory-operation-status role="status" hidden></div>
      <div class="mem-library-tools"><nav class="mem-tabs" role="tablist" aria-label="记忆状态"></nav><button class="mem-icon-button" type="button" data-memory-search-toggle aria-label="搜索与筛选记忆" aria-expanded="false">${icon('search')}</button></div>
      <div class="mem-filters" hidden></div>
      <section data-memory-pending id="mem-pending-panel" role="tabpanel" aria-label="待确认" hidden></section>
      <div class="mem-items" id="mem-library-panel" data-list role="tabpanel" aria-label="已记住"></div>
      <footer class="mem-overview-footer">
        <div class="mem-footer-actions">
          <button class="mem-btn" type="button" data-memory-run>${icon('sparkles')}<span data-memory-run-label>立即整理</span></button>
          <button class="mem-btn" type="button" data-memory-maintenance>${icon('settings')}整理与维护</button>
        </div>
        <span data-memory-schedule role="status">${icon('clock')}<span data-memory-schedule-text>自动整理已关闭</span></span>
      </footer>`;
    const q = selector => mount.querySelector(selector);
    const owned = () => options.owned ? options.owned() : mount.isConnected;
    const projectName = id => projectNames.get(id) || options.projectName?.(id) || '';
    const inScope = item => scope === 'all' || ownerOf(item) === scope;
    const scopeLabel = item => item.scope === 'project' ? `项目：${projectName(item.projectId) || (!item.projectId ? '未指定项目' : projectWarning ? '归属待核对' : '项目不存在')}` : item.scope === 'retired' ? '已停用' : '所有对话';
    const typeLabel = item => TYPES[item.type] || '未分类';
    const find = file => items.find(item => item.file === file) || archives.find(item => item.file === file);
    const empty = text => `<div class="mem-empty dp-empty">${escape(text)}</div>`;
    const isBusy = file => busy.has(fileKey(file));
    const healthyDraft = item => stateOf(item) === 'draft';
    function collectTrash() {
      // The two IPC reads can straddle a restore or removal. Prefer the live
      // list when fresh, and avoid offering two operations for the same file.
      const liveFiles = new Set(items.map(item => fileKey(item.file)));
      const removed = archives.filter(item => listError || !liveFiles.has(fileKey(item.file)));
      const removedFiles = new Set(removed.map(item => fileKey(item.file)));
      const inactive = items.filter(item => stateOf(item) === 'inactive'
        && item.health?.label !== '其他项目' && !item.health?.issues?.some(issue => issue.code === 'project_scope')
        && !removedFiles.has(fileKey(item.file)));
      return [...removed, ...inactive].sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
    }
    function invalidate(file) { reviews.delete(file); options.forget?.(file); }
    function scrollTo(node) {
      const content = mount.closest('.set-content');
      if (content && node) content.scrollTop += node.getBoundingClientRect().top - content.getBoundingClientRect().top;
    }
    function restoreFocus(previous) {
      if (!previous?.file) return;
      const row = [...mount.querySelectorAll('[data-memory-file]')].find(node => node.dataset.memoryFile === previous.file);
      row?.querySelector(`[${previous.action}]`)?.focus({ preventScroll: true });
    }
    function clearUndo(entry) {
      if (recentUndo === entry) recentUndo = null;
      if (notice === entry) notice = null;
    }
    function setNotice(item, next) {
      notice = { ...next, owner: ownerOf(item), file: item.file, title: titleOf(item), scopeLabel: scopeLabel(item) };
      if (!notice.undoId) return;
      const expiresAt = typeof notice.undoExpiresAt === 'number' ? notice.undoExpiresAt : Date.parse(notice.undoExpiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) { delete notice.undoId; return; }
      notice.undoExpiresAt = Math.min(expiresAt, Date.now() + UNDO_TTL_MS);
      recentUndo = notice;
    }
    function visibleNotice() {
      if (recentUndo && recentUndo.undoExpiresAt <= Date.now()) clearUndo(recentUndo);
      if (notice && !notice.undoId && (scope === 'all' || scope === notice.owner)) return notice;
      return recentUndo && (scope === 'all' || recentUndo.owner === scope) ? recentUndo : null;
    }
    function renderStatus() {
      const visible = visibleNotice();
      clearTimeout(undoTimer);
      if (visible?.undoId) undoTimer = setTimeout(() => { if (owned()) renderStatus(); }, Math.max(0, visible.undoExpiresAt - Date.now()));
      const summary = q('[data-mem-check-summary]');
      const invalidCount = items.filter(item => inScope(item) && stateOf(item) === 'invalid').length;
      const checkMessage = invalidCount ? `${invalidCount} 条需修复` : '';
      summary.textContent = [checkMessage, projectWarning].filter(Boolean).join(' · '); summary.hidden = tab === 'trash' || !summary.textContent;
      summary.dataset.warning = String(!!summary.textContent);
      const error = q('[data-memory-load-error]');
      const message = tab === 'trash' ? [listError, archiveError].filter(Boolean).join(' · ') : listError;
      error.innerHTML = message ? `<span>${escape(message)}</span><button class="row-btn" data-memory-reload type="button">重试</button>` : '';
      error.hidden = !message;
      const status = q('[data-memory-operation-status]'); status.replaceChildren(); status.hidden = !visible;
      if (visible) {
        const text = document.createElement('span');
        text.textContent = visible.undoId ? `${visible.message}「${visible.title}」${scope === 'all' ? ' · ' + visible.scopeLabel : ''}` : visible.message;
        status.append(text);
        if (visible.undoId) { const button = document.createElement('button'); button.className = 'row-btn'; button.type = 'button'; button.dataset.memoryUndo = visible.undoId; button.textContent = '撤销'; button.title = '5 分钟内可撤销'; button.disabled = isBusy(visible.file); status.append(button); }
      }
    }
    function pendingGroups(drafts) {
      const groups = new Map();
      for (const item of drafts) {
        const target = item.replaces?.length === 1 && item.replaces[0];
        const key = target ? JSON.stringify([item.scope, item.projectId, target.file, target.revision]) : item.file;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
      }
      return [...groups.values()];
    }
    function renderTabs() {
      const focusedTab = q('.mem-tabs').contains(document.activeElement) ? document.activeElement.dataset.memoryTab : null;
      const scoped = items.filter(inScope);
      const pending = pendingGroups(scoped.filter(healthyDraft)).length;
      const groups = [
        ['active', '已记住', scoped.filter(i => stateOf(i) === 'active').length],
        ['pending', '待确认', pending],
        ['invalid', '需修复', scoped.filter(i => stateOf(i) === 'invalid').length],
        ['trash', '回收站', listError || archiveError ? 0 : trash.filter(inScope).length],
      ];
      q('.mem-tabs').innerHTML = groups.filter(([key,,count]) => count || tab === key || key === 'pending' && scope !== 'all' || !['invalid','pending'].includes(key))
        .map(([key, label, count]) => `<button type="button" role="tab" id="mem-tab-${key}" class="mem-tab${tab === key ? ' is-active' : ''}" data-memory-tab="${key}" aria-controls="${key === 'pending' ? 'mem-pending-panel' : 'mem-library-panel'}" aria-selected="${tab === key}" tabindex="${tab === key ? 0 : -1}">${label}${count || key === 'pending' && scope !== 'all' ? `<span class="mem-count">${count}</span>` : ''}</button>`).join('');
      q(tab === 'pending' ? '[data-memory-pending]' : '[data-list]').setAttribute('aria-labelledby', 'mem-tab-' + tab);
      options.onPendingCount?.(scope === 'all' ? pending : pendingGroups(items.filter(healthyDraft)).length);
      if (focusedTab) q(`[data-memory-tab="${tab}"]`)?.focus({preventScroll:true});
    }
    function sourcesMarkup(sources, total) {
      if (!sources?.length) return '<p class="mem-field-label">这条旧记忆未保存来源。</p>';
      const count = Number.isSafeInteger(total) && total > sources.length ? `共 ${total} 个，展示 ${sources.length} 个` : `${sources.length} 个记录`;
      return `<h4 class="mem-source-heading">来源 <span>${count}</span></h4>` + sources.map((source, index) => {
        const date = new Date(source.at);
        const at = Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('zh-CN');
        const title = source.kind === 'conversation' ? source.title || '历史对话' : source.file || '关联记忆';
        return `<details class="mem-source"><summary>${icon('chat')}<span>${escape(title)}</span><time class="mem-source-date">${escape(at)}</time>${icon('chevron')}</summary>${source.quote ? `<blockquote class="mem-source-quote">${escape(source.quote)}</blockquote>` : ''}<button class="mem-btn mem-quiet-button" type="button" data-memory-source="${index}">${source.kind === 'conversation' ? '查看原对话' : '查看关联记忆'}</button></details>`;
      }).join('');
    }
    function reviewMarkup(item) {
      const record = reviews.get(item.file);
      if (!record || record.loading) return '<div class="mem-review"><div class="mem-review-scroll" role="status">正在读取候选及来源…</div></div>';
      if (record.error) return `<div class="mem-review"><div class="mem-review-scroll mem-inline-error" role="status">${escape(record.error)} <button class="row-btn" type="button" data-memory-review-retry>重试</button></div></div>`;
      const entry = record.entry, targets = record.targets || [], blocked = stateOf({ ...entry.meta, health:entry.health }) === 'invalid' || record.staleTargets;
      const reasons = record.staleTargets ? '原记忆已变化或不存在，请重新整理候选后再确认。' : entry.health?.reason;
      const updating = targets.length === 1;
      return `<section class="mem-review" aria-label="审核：${escape(titleOf(item))}"><div class="mem-review-scroll">${blocked ? `<p class="mem-inline-error">${escape(reasons || '请先修复记忆数据。')}</p>` : ''}
        ${targets.length ? `<div class="mem-field-label">${updating ? '当前记忆' : `将替代以下 ${targets.length} 条记忆`}</div><div class="mem-merge-before">${targets.map(target => `<section class="mem-merge-old"><h4>${escape(target.displayTitle ?? (target.meta?.name || target.file))}</h4>${target.ok ? renderBody(target.content) : `<p>${escape(target.message || '原记忆无法读取')}</p>`}</section>`).join('')}</div><div class="mem-field-label">${updating ? '建议更新为' : '归并后保留'}</div>` : '<div class="mem-field-label">建议记住</div>'}
        <div class="mem-review-body">${renderBody(entry.content)}</div>${targets.length ? '<p class="mem-review-hint">原记忆可在回收站查看。</p>' : ''}
        ${sourcesMarkup(entry.meta?.sources || item.sources, entry.evidenceCount ?? item.evidenceCount)}</div><footer class="mem-review-footer"><button class="mem-btn mem-quiet-button" type="button" data-memory-dismiss${isBusy(item.file) ? ' disabled' : ''}>忽略</button><span class="mem-review-hint">${escape(scopeLabel(item))}</span><button class="row-btn" type="button" data-memory-edit${isBusy(item.file) ? ' disabled' : ''}>${icon('edit')}修改</button><button class="row-btn mem-confirm-button" type="button" data-memory-approve${isBusy(item.file) || blocked ? ' disabled' : ''}>${icon('check')}${isBusy(item.file) ? '处理中…' : updating ? '采用更新' : targets.length ? `确认归并 ${targets.length} 条` : '确认记住'}</button></footer></section>`;
    }
    function renderPending() {
      const region = q('[data-memory-pending]');
      region.hidden = tab !== 'pending';
      if (region.hidden) { if (region.childElementCount) region.replaceChildren(); return; }
      const drafts = items.filter(item => inScope(item) && healthyDraft(item));
      const oldReview = region.querySelector('.mem-candidate.is-open'), sameReview = oldReview?.dataset.memoryFile === selected;
      const oldScroll = sameReview ? oldReview.querySelector('.mem-review-scroll')?.scrollTop : 0;
      const oldSources = sameReview ? [...oldReview.querySelectorAll('.mem-source')].map(node => node.open) : [];
      const sourceFocus = sameReview ? [...oldReview.querySelectorAll('.mem-source summary, .mem-source button')].indexOf(document.activeElement) : -1;
      const focused = region.contains(document.activeElement) ? { file:document.activeElement.closest('[data-memory-file]')?.dataset.memoryFile, action:[...document.activeElement.attributes].find(attribute=>attribute.name.startsWith('data-memory-'))?.name } : null;
      if (!drafts.some(item => item.file === selected)) selected = null;
      const byFile = new Map(items.map(item => [item.file, item]));
      const groups = pendingGroups(drafts).filter(group => group.some(item => matchesFilters(item, byFile)));
      const cards = groups.map(group => {
        const item = group.find(entry => entry.file === selected) || group.find(entry => matchesFilters(entry, byFile));
        const open = item.file === selected, alternatives = group.length > 1;
        const target = item.replaces?.length === 1 && byFile.get(item.replaces[0].file);
        const current = sameOwner(target,item) && stateOf(target) === 'active' && target.revision === item.replaces[0].revision ? target : null;
        const title = titleOf(current || item);
        const summary = entry => summaryOf(entry) || titleOf(entry);
        const badge = current ? '更新' : item.replaces?.length ? `归并 ${item.replaces.length} 条` : '新增';
        const change = current && !alternatives && summary(current) !== summary(item)
          ? `${summary(current)} → ${summary(item)}` : !alternatives && summaryOf(item) !== title ? summaryOf(item) : '';
        const choose = open && alternatives ? `<div class="mem-change-options" role="group" aria-label="候选值">${group.map(option =>
          `<button type="button" class="mem-btn" data-memory-option="${escape(option.file)}" aria-pressed="${option.file === selected}">${escape(summary(option))}</button>`).join('')}</div>` : '';
        const sourceCount = item.evidenceCount ?? item.sources?.length ?? 0;
        const reviewLabel = open ? '收起' : alternatives ? `查看 ${group.length} 个选项` : item.replaces?.length ? '对比并确认' : '查看并确认';
        return `<article class="mem-candidate${open ? ' is-open' : ''}" data-memory-file="${escape(item.file)}" data-memory-health="draft">
          <div class="mem-candidate-summary"><div class="mem-candidate-main"><div class="mem-candidate-title"><h3>${escape(title)}</h3><span class="mem-badge ${item.replaces?.length ? 'mem-badge-merge' : 'mem-badge-new'}">${badge}</span></div>
          ${change ? `<div class="mem-change-summary">${escape(change)}</div>` : ''}<div class="mem-candidate-meta">${item.type && !(item.type === 'project' && item.scope === 'project') ? `<span>${escape(typeLabel(item))}</span><span>·</span>` : ''}<span>${escape(scopeLabel(item))}</span>${sourceCount && (!alternatives || open) ? `<span>·</span><span>${escape(sourceCount)} 个来源</span>` : ''}</div></div>
          <div class="mem-candidate-actions">${!open && !alternatives ? `<button class="mem-btn mem-quiet-button" type="button" data-memory-dismiss${isBusy(item.file) ? ' disabled' : ''}>${current ? '保留当前值' : '忽略'}</button>` : ''}
          <button class="mem-btn mem-review-button" type="button" data-memory-review aria-expanded="${open}">${reviewLabel}${icon('chevron')}</button></div></div>${choose}${open ? reviewMarkup(item) : ''}</article>`;
      });
      region.innerHTML = groups.length ? `<div class="mem-pending">${cards.join('')}</div>` : empty(filtersApplied() ? '没有匹配的待确认记忆。' : '没有待确认的记忆。');
      const newReview = region.querySelector('.mem-candidate.is-open');
      if (sameReview && newReview) {
        const scroll = newReview.querySelector('.mem-review-scroll'); if (scroll) scroll.scrollTop=oldScroll || 0;
        newReview.querySelectorAll('.mem-source').forEach((node,index)=>{if(index<oldSources.length)node.open=oldSources[index];});
      }
      if (sourceFocus >= 0) newReview?.querySelectorAll('.mem-source summary, .mem-source button')[sourceFocus]?.focus({preventScroll:true});
      else if (focused?.action) restoreFocus(focused);
    }
    function filtersApplied() {
      return !!query || type !== 'all';
    }
    function matchesFilters(item, targets) {
      if (type !== 'all' && (item.type || 'unclassified') !== type) return false;
      if (!inScope(item)) return false;
      if (!query) return true;
      const fields = [titleOf(item), summaryOf(item), item.name, item.file, scopeLabel(item), typeLabel(item)];
      if (targets) {
        for (const ref of item.replaces || []) {
          const target = targets.get(ref.file);
          if (sameOwner(target,item) && target.revision === ref.revision)
            fields.push(titleOf(target), summaryOf(target));
        }
      }
      if (item.archived) fields.push('已移除');
      else if (stateOf(item) === 'inactive') fields.push(historyLabel(item));
      return fields.some(value => value?.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
    }
    function renderLibrary() {
      const list = q('[data-list]');
      list.hidden = tab === 'pending';
      if (list.hidden) { if (list.childElementCount) list.replaceChildren(); return; }
      const source = tab === 'trash' ? trash : items.filter(item => stateOf(item) === tab);
      const filtered = source.filter(item => matchesFilters(item));
      const limited = scope === 'all' && !expanded && !filtersApplied();
      const shown = limited ? filtered.slice(0, 4) : filtered;
      list.innerHTML = shown.length ? shown.map(item => {
        const invalid = stateOf(item) === 'invalid', archived = item.archived === true;
        const health = invalid ? `<div class="memory-item-health"><span class="memory-health-badge">需修复</span><span class="memory-health-reason">${escape(item.health?.reason || '请检查记忆内容与项目归属。')}</span></div>` : '';
        const title = escape(titleOf(item));
        const badges = (item.pinned ? '<span class="mem-badge">核心</span>' : '')
          + (tab === 'trash' ? `<span class="mem-badge">${archived ? '已移除' : escape(historyLabel(item))}</span>` : '');
        const summary = summaryOf(item);
        const count = item.evidenceCount ?? item.sources?.length ?? 0;
        const scopeText = escape(scopeLabel(item));
        const origin = count > 1 ? `<span class="mem-item-origins">${escape(count)} 个来源</span>` : '';
        const disabled = isBusy(item.file) ? ' disabled' : '';
        let actions;
        if (tab === 'trash') {
          const restore = archived ? `<button class="row-btn" data-memory-restore type="button"${disabled}>恢复</button>`
            : item.status === 'expired' ? `<button class="row-btn" data-action="reactivate" type="button"${disabled}>重新确认</button>` : '';
          actions = `<div class="memory-archive-actions">${restore}<button class="row-btn memory-purge" data-memory-purge type="button"${disabled}>永久删除</button></div>`;
        } else {
          actions = `<div class="mem-item-actions dp-menu-wrap">${invalid ? '<button class="row-btn memory-repair" type="button" data-action="repair">修复</button>' : ''}<button class="dp-more" type="button" aria-label="更多操作">···</button><div class="dp-menu"><button type="button" data-action="detail">详情</button><button type="button" data-action="pin"${item.pinnedInFile ? ' disabled title="该标记来自 Markdown frontmatter，请在编辑页修改"' : ''}>${item.pinnedInFile ? '核心来自 Markdown' : item.pinned ? '取消核心' : '设为核心'}</button><button type="button" class="danger" data-action="delete">移到回收站</button></div></div>`;
        }
        return `<div class="mem-item dp-item" data-memory-file="${escape(item.file)}" data-memory-health="${archived ? 'archived' : stateOf(item)}">
          <${archived ? 'div' : 'button type="button" data-action="detail"'} class="mem-item-main"><span class="mem-item-title dp-item-name">${title}${badges}</span>
          ${summary && summary !== titleOf(item) ? `<span class="mem-item-desc dp-item-desc">${escape(summary)}</span>` : ''}
          <span class="mem-narrow-scope">${scopeText}${origin}</span>${health}</${archived ? 'div' : 'button'}>
          <span class="mem-badge">${escape(typeLabel(item))}</span><span class="mem-item-scope" title="${scopeText}">${scopeText}${origin}</span>${actions}</div>`;
      }).join('') + (scope === 'all' && filtered.length > 4 && !filtersApplied() ? `<button class="mem-more" type="button" data-memory-show-all>${expanded ? '收起列表' : `查看全部 ${filtered.length} 条记忆`}</button>` : '') : tab === 'trash' && (listError || archiveError) ? '' : empty(filtersApplied() ? '没有匹配的记忆' : ({ active:'还没有已记住的内容。',invalid:'没有需要修复的记忆。',trash:'回收站为空。' }[tab]));
      list.querySelectorAll('.dp-menu-wrap').forEach(node => options.bindMenu?.(node));
    }
    function renderEntries() { renderPending(); renderLibrary(); }
    function render() { renderScope(); renderTabs(); renderStatus(); renderEntries(); }
    function selectTab(key) {
      tab = key; expanded = false; render();
      q(`[data-memory-tab="${key}"]`)?.focus({preventScroll:true});
    }
    function bindFilter(root, onChange) {
      const trigger = root.querySelector('.cs-trigger'), popup = root.querySelector('.cs-popup'), opts = [...root.querySelectorAll('.cs-option')];
      trigger.setAttribute('role','button'); trigger.setAttribute('aria-haspopup','listbox'); trigger.setAttribute('aria-expanded','false'); popup.setAttribute('role','listbox');
      opts.forEach(option => { option.tabIndex = -1; option.setAttribute('role','option'); option.setAttribute('aria-selected', String(option.classList.contains('selected'))); option.addEventListener('click', () => { opts.forEach(node => node.setAttribute('aria-selected',String(node === option))); onChange(); }); });
      root.addEventListener('keydown', event => {
        if (!['ArrowDown','ArrowUp','Home','End','Enter',' '].includes(event.key)) return;
        event.preventDefault(); event.stopPropagation();
        const index = opts.indexOf(document.activeElement);
        if (['Enter',' '].includes(event.key) && index >= 0) { opts[index].click(); trigger.focus(); return; }
        if (popup.hidden) trigger.click();
        let next = index < 0 ? Math.max(0, opts.findIndex(option => option.classList.contains('selected'))) : index;
        if (event.key === 'Home') next = 0; else if (event.key === 'End') next = opts.length - 1;
        else if (index >= 0 && event.key === 'ArrowDown') next = (index + 1) % opts.length;
        else if (index >= 0 && event.key === 'ArrowUp') next = (index - 1 + opts.length) % opts.length;
        opts[next].focus({preventScroll:true}); options.revealSelectOption?.(popup, opts[next]);
      });
    }
    function clearFilters() {
      query = ''; type = 'all';
      if (filtersOpen) renderFilters();
    }
    function setScope(value, fromEntry = false) {
      scope = value || 'all'; selected = null; expanded = false; query = ''; type = 'all'; filtersOpen = false;
      if (fromEntry) tab = 'active';
      renderFilters(); render();
      options.onScopeChange?.(scope);
    }
    function renderScope() {
      const projectIds = new Set(projectNames.keys());
      for (const item of [...items, ...archives]) if (item.scope === 'project' && item.projectId) projectIds.add(item.projectId);
      if (scope !== 'global' && scope !== 'all') projectIds.add(scope);
      const projectLabel = id => projectName(id) || id;
      const scopes = [{value:'all',label:'全部范围'},{value:'global',label:'所有对话'},
        ...[...projectIds].map(id => ({value:id,label:projectLabel(id)}))];
      q('[data-memory-heading]').textContent = scope === 'all' ? 'Relay 记忆' : scope === 'global' ? '所有对话的记忆' : projectLabel(scope) + ' 项目记忆';
      const projectPage = !!mount.closest('[data-project-memory]');
      q('.mem-overview-footer').hidden = projectPage || scope !== 'all';
      const key = JSON.stringify(scopes);
      const control = q('[data-memory-scope-control]'), current = control.firstElementChild;
      if (key === scopeMenuMarkup && current?.dataset.value === scope) return;
      scopeMenuMarkup = key;
      const focused = control.contains(document.activeElement);
      if (current?.querySelector('.cs-trigger')?.getAttribute('aria-expanded') === 'true') options.closeSelect?.();
      control.innerHTML = options.buildSelect('memory-scope-filter', scopes, scope);
      options.bindSelects(control);
      const selector = control.firstElementChild;
      bindFilter(selector, () => setScope(selector.dataset.value));
      const trigger = selector.querySelector('.cs-trigger');
      trigger.setAttribute('aria-label', '切换范围');
      if (focused) trigger.focus({preventScroll:true});
    }
    function renderFilters() {
      const filters = q('.mem-filters'); filters.hidden = !filtersOpen;
      q('[data-memory-search-toggle]').setAttribute('aria-expanded', String(filtersOpen));
      options.closeSelect?.();
      if (!filtersOpen) { filters.replaceChildren(); return; }
      filters.innerHTML = `<label class="mem-search">${icon('search')}<input type="search" data-memory-search aria-label="搜索记忆" placeholder="搜索记忆内容" value="${escape(query)}"></label>${options.buildSelect('memory-type-filter',[{value:'all',label:'全部类型'},...Object.entries(TYPES).map(([value,label]) => ({value,label})),{value:'unclassified',label:'未分类'}],type)}`;
      options.bindSelects(filters);
      bindFilter(q('#memory-type-filter'), () => { type=q('#memory-type-filter').dataset.value; renderEntries(); });
      q('#memory-type-filter .cs-trigger').setAttribute('aria-label','记忆类型');
      q('[data-memory-search]').addEventListener('input', event => { query=event.target.value.trim(); renderEntries(); });
    }
    async function readReview(item, force = false) {
      const cached = reviews.get(item.file);
      if (!force && cached && cached.listRevision === item.revision && cached.evidenceCount === item.evidenceCount && !cached.error) return;
      const record = { loading:true, listRevision:item.revision, evidenceCount:item.evidenceCount, token:++reviewSequence }; reviews.set(item.file,record); renderPending();
      try {
        const entry = await api.read(item.file);
        if (!entry?.ok) throw new Error(entry?.message || '候选读取失败');
        if (reviews.get(item.file) !== record) return;
        const current = items.find(candidate => candidate.file === item.file);
        if (!current) return;
        if (entry.revision !== current.revision) {
          Object.assign(current, entry.meta, { revision:entry.revision, health:entry.health, displayTitle:entry.displayTitle,
            displaySummary:entry.displaySummary, evidenceCount:entry.evidenceCount, reviewDisposition:entry.reviewDisposition });
          record.listRevision = entry.revision; record.evidenceCount = entry.evidenceCount;
          trash = collectTrash();
          renderTabs(); renderLibrary();
        }
        const replacements = entry.meta?.replaces || item.replaces || [];
        const targets = await Promise.all(replacements.map(async target => {
          const unavailable = {ok:false,displayTitle:'原记忆不可用',message:'原记忆已变化或不属于同一范围。'};
          if (!sameOwner(items.find(candidate => candidate.file === target.file), entry.meta)) return unavailable;
          try {
            const result = await api.read(target.file);
            if (result?.ok && !sameOwner(result.meta, entry.meta)) return unavailable;
            return { ...result, file:target.file, expectedRevision:target.revision };
          }
          catch (error) { return {ok:false,file:target.file,message:error.message}; }
        }));
        if (reviews.get(item.file) !== record) return;
        record.entry=entry;record.targets=targets;record.staleTargets=targets.some(target => !target.ok || target.revision !== target.expectedRevision);
      } catch (error) { record.error=error.message || '候选读取失败'; }
      finally { if (reviews.get(item.file) === record) {record.loading=false;if (owned() && selected === item.file) renderPending();} }
    }
    async function load({ check = false } = {}) {
      const request = ++generation;
      const responses = await Promise.allSettled([check ? api.check() : api.list(), api.archived(), options.projects?.()]);
      if (request !== generation || !owned()) return null;
      const [list, archived, projects] = responses.map(response => response.status === 'fulfilled' ? response.value : {ok:false,message:response.reason?.message});
      const previous = document.activeElement?.closest('[data-memory-file]');
      const focus = previous ? {file:previous.dataset.memoryFile,action:document.activeElement?.hasAttribute('data-memory-review')?'data-memory-review':'data-action="detail"'} : null;
      if (list?.ok) {
        items=list.items || [];listError='';projectWarning=list.projectCheck?.available === false ? '项目归属检查未完成，请重试' : '';
        if(check&&!items.some(item=>stateOf(item)==='invalid')&&!projectWarning)notify('检查完成，未发现异常');
        for(const [file,record] of reviews){const item=items.find(entry=>entry.file===file);if(!item||item.revision!==record.listRevision||item.evidenceCount!==record.evidenceCount)reviews.delete(file);}
      } else {listError=list?.message || '记忆读取失败，请重试';}
      if(archived?.ok){archives=(archived.items || []).map(item=>({...item.meta,...item,archived:true,scope:item.scope || item.meta?.scope || 'global',mtime:item.mtime || Date.parse(item.archivedAt || item.createdAt) || 0}));archiveError='';}
      else archiveError=archived?.message || '已移除的记忆读取失败，请重试';
      trash=collectTrash();
      if(projects?.ok!==false&&Array.isArray(projects?.projects))projectNames=new Map(projects.projects.map(project=>[project.id,project.name]));
      render();restoreFocus(focus);
      if(tab === 'pending' && selected){const item=find(selected);if(item)void readReview(item);}
      return list;
    }
    async function mutate(item, action) {
      if (!item || isBusy(item.file)) return;
      if ((['approve','dismiss','delete','reactivate'].includes(action) || action === 'purge' && !item.archived) && options.hasDraft?.(item.file)) {notify('这条记忆还有未保存的修改，请先保存或取消编辑');openDetail(item.file,titleOf(item),{edit:true});return;}
      const record = reviews.get(item.file);
      if(action==='approve'&&(!healthyDraft(item)||!record?.entry||record.loading||record.error||record.staleTargets||record.entry.health?.state==='invalid'))return;
      busy.add(fileKey(item.file));renderPending();renderLibrary();renderStatus();
      try {
        let result, message;
        if(action==='purge'){
          if(!await confirm({title:'永久删除记忆',message:`永久删除「${titleOf(item)}」及其恢复数据？此操作无法恢复，原始聊天记录会保留。`,confirmText:'永久删除',cancelText:'取消',danger:true}))return;
          result=item.archived ? await api.purge(item.file,item.archiveId) : await api.purgeInactive(item.file,item.revision);
          if(result?.code==='MEMORY_PURGE_PENDING')invalidate(item.file);
          message=result?.warning || '已永久删除记忆及其恢复数据';
        } else if(action==='restore'){result=await api.restoreArchived(item.file,item.archiveId);message='记忆已恢复';}
        else if(action==='delete'){
          if(!await confirm({title:'移到回收站',message:`将「${titleOf(item)}」移到回收站？移入后会停止使用，可在回收站恢复。`,confirmText:'移到回收站',cancelText:'取消',danger:true}))return;
          result=await api.remove(item.file,item.revision);message='已移到回收站';
        } else if(action==='pin'){if(item.pinnedInFile)return;result=await api.setPinned(item.file,!item.pinned);message=item.pinned?'已取消核心记忆':'已设为核心记忆';}
        else {
          result=await api.setStatus(item.file,action==='approve'?'active':action==='reactivate'?'draft':'expired',action==='approve'?record.entry.revision:item.revision);
          message=action==='approve'?'已确认记住':action==='reactivate'?'已放回待确认':'已忽略这条候选记忆';
        }
        if(!result?.ok){
          if(['purge','restore','reactivate'].includes(action) && ['MEMORY_CONFLICT','MEMORY_PURGE_PENDING'].includes(result?.code))await load();
          throw new Error(result?.message || '操作失败，请重试');
        }
        if(action!=='pin')invalidate(item.file);
        if(action==='purge' && recentUndo && fileKey(recentUndo.file)===fileKey(item.file))clearUndo(recentUndo);
        if(['approve','dismiss','delete'].includes(action)&&selected===item.file)selected=null;
        setNotice(item,{message,undoId:['approve','dismiss'].includes(action)?result.undoId:null,undoExpiresAt:result.undoExpiresAt,revision:result.revision});
        if (inScope(item) && owned()) notify(message);
        await load();
        if(action==='reactivate'){
          const restored = find(item.file);
          if (restored && inScope(restored) && healthyDraft(restored)) { selected=item.file; clearFilters(); selectTab('pending'); void readReview(restored); }
        }
      }catch(error){notify(error.message || '操作失败，请重试');}
      finally{busy.delete(fileKey(item.file));if(owned()){renderPending();renderLibrary();renderStatus();}}
    }
    mount.addEventListener('click', async event => {
      const button=event.target.closest('button');if(!button||button.disabled)return;
      const row=button.closest('[data-memory-file]'),item=row?((row.dataset.memoryHealth==='archived'?archives:items).find(entry=>entry.file===row.dataset.memoryFile)):null;
      if (item && (!inScope(item) || isBusy(item.file) && !button.hasAttribute('data-memory-review'))) return;
      if(button.hasAttribute('data-memory-tab')){selectTab(button.dataset.memoryTab);void load();}
      else if(button.hasAttribute('data-memory-show-all')){expanded=!expanded;renderLibrary();}
      else if(button.hasAttribute('data-memory-search-toggle')){filtersOpen=!filtersOpen;if(!filtersOpen){query='';type='all';renderEntries();}renderFilters();if(filtersOpen)q('[data-memory-search]')?.focus({preventScroll:true});}
      else if(button.hasAttribute('data-memory-review')&&item){selected=selected===item.file?null:item.file;renderPending();if(selected){void readReview(item);scrollTo([...mount.querySelectorAll('.mem-candidate')].find(node=>node.dataset.memoryFile===item.file));}restoreFocus({file:item.file,action:'data-memory-review'});}
      else if (button.hasAttribute('data-memory-option')) {
        const next = find(button.dataset.memoryOption);
        if (next && inScope(next) && healthyDraft(next)) {
          selected = next.file; renderPending(); void readReview(next);
          [...mount.querySelectorAll('[data-memory-option]')].find(node => node.dataset.memoryOption === selected)?.focus({preventScroll:true});
        }
      }
      else if(button.hasAttribute('data-memory-review-retry')&&item)void readReview(item,true);
      else if(button.hasAttribute('data-memory-approve'))void mutate(item,'approve');
      else if(button.hasAttribute('data-memory-dismiss'))void mutate(item,'dismiss');
      else if(button.hasAttribute('data-memory-edit')&&item)openDetail(item.file,titleOf(item),{edit:true});
      else if(button.hasAttribute('data-memory-source')&&item){const source=(reviews.get(item.file)?.entry?.meta?.sources || item.sources || [])[Number(button.dataset.memorySource)];if(source?.kind==='conversation')await options.openConversation?.(source);else if(source?.kind==='memory')openDetail(source.file,source.file);}
      else if(button.hasAttribute('data-memory-restore'))void mutate(item,'restore');
      else if(button.hasAttribute('data-memory-purge'))void mutate(item,'purge');
      else if(button.dataset.action&&item){const action=button.dataset.action;if(action==='detail'||action==='repair')openDetail(item.file,titleOf(item),{edit:action==='repair'});else if(['pin','delete','reactivate'].includes(action))void mutate(item,action);}
      else if(button.hasAttribute('data-memory-reload'))void load();
      else if(button.hasAttribute('data-memory-maintenance'))options.openMaintenance?.();
      else if(button.hasAttribute('data-memory-run'))options.run?.();
      else if(button.hasAttribute('data-memory-undo')){
        const undo=visibleNotice();
        if(!undo?.undoId || undo.undoId !== button.dataset.memoryUndo || isBusy(undo.file)){renderStatus();return;}
        if(undo.undoExpiresAt<=Date.now()){clearUndo(undo);renderStatus();return;}
        if(options.hasDraft?.(undo.file)){notify('这条记忆还有未保存的修改，请先保存或取消编辑');openDetail(undo.file,find(undo.file) && titleOf(find(undo.file)),{edit:true});return;}
        busy.add(fileKey(undo.file));renderStatus();
        try{
          const result=await api.undo(undo.file,undo.undoId,undo.revision);
          if(!result?.ok){if(result?.code==='MEMORY_CONFLICT'||String(result?.code||'').startsWith('MEMORY_UNDO_'))clearUndo(undo);throw new Error(result?.message||'撤销失败');}
          invalidate(undo.file);clearUndo(undo);notify('已撤销');await load();
        }
        catch(error){notify(error.message||'撤销失败');}finally{busy.delete(fileKey(undo.file));renderStatus();}
      }
    }, true);
    q('.mem-tabs').addEventListener('keydown', event=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;const tabs=[...q('.mem-tabs').querySelectorAll('button')],index=tabs.indexOf(document.activeElement);if(index<0)return;event.preventDefault();tabs[event.key==='Home'?0:event.key==='End'?tabs.length-1:(index+(event.key==='ArrowRight'?1:tabs.length-1))%tabs.length].click();});
    render();
    options.onScopeChange?.(scope);
    return {load,isBusy,scopeLabel,historyLabel,setScope,setProjectScope:id=>setScope(id,true),get scope(){return scope;},
      includesFile(file){const item=find(file);return scope==='all' || !!item && inScope(item);},
      showEditUndo(item,result){if(result?.undoId){setNotice(item,{message:'已更正记忆',undoId:result.undoId,undoExpiresAt:result.undoExpiresAt,revision:result.revision});renderStatus();}},
      showRepairs(){clearFilters();selectTab('invalid');},
      setSchedule(text, running) {
        const status = q('[data-memory-schedule-text]');
        if (status.textContent !== text) status.textContent = text;
        q('[data-memory-run]').disabled = !!running;
        q('[data-memory-run-label]').textContent = running ? '整理中…' : '立即整理';
      },
      get selected(){return selected;}};
  }
  window.RelayMemoryOverview = { create };
})();
