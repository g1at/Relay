(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.RelayDeliveryLinkRows = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  // Comparison only. File preview and filesystem permissions belong to the host.
  function fileKey(value, cwd) {
    if (typeof value !== 'string' || !value || /[\u0000-\u001f\u007f]/.test(value)) return null;
    let path = value.replace(/\\/g, '/');
    if (/^[a-z][a-z\d+.-]*:/i.test(path) && !/^[a-z]:\//i.test(path)) return null;
    if (!/^(?:[a-z]:\/|\/)/i.test(path)) {
      const base = fileKey(cwd);
      if (!base) return null;
      path = base.replace(/\/$/, '') + '/' + path;
    }
    const wsl = /^\/\/wsl(?:\.localhost|\$)\/([^/]+)(?=\/|$)/i;
    const distro = wsl.exec(path);
    if (distro) path = '//wsl.localhost/' + distro[1].toLowerCase() + path.slice(distro[0].length);
    const mount = /^(?:\/\/wsl\.localhost\/[^/]+)?\/mnt\/([a-z])(?=\/|$)/.exec(path);
    if (mount) path = mount[1] + ':/' + path.slice(mount[0].length).replace(/^\//, '');
    else if (path.startsWith('/') && !path.startsWith('//') && typeof cwd === 'string') {
      const origin = wsl.exec(cwd.replace(/\\/g, '/'));
      if (origin) path = '//wsl.localhost/' + origin[1].toLowerCase() + path;
    }
    const drive = /^[a-z]:\//i.test(path), unc = path.startsWith('//');
    const prefix = drive ? path.slice(0, 3) : unc ? '//' : '/';
    const parts = [];
    for (const part of path.slice(prefix.length).split('/')) {
      if (!part) continue;
      if (part === '.' || part === '..') {
        if (unc && parts.length < 2) return null;
        if (part === '.') continue;
        if (parts.length <= (unc ? 2 : 0)) return null;
        parts.pop();
      } else parts.push(part);
    }
    if (unc && parts.length < 2) return null;
    const result = prefix + parts.join('/');
    return drive || (unc && !wsl.test(result)) ? result.toLowerCase() : result;
  }

  const concealed = 'relay-duplicate-delivery-link';
  const markup = new Set(['P', 'LI', 'STRONG', 'EM', 'DEL', 'S', 'BR']);
  // Treat document and attachment glyphs as file decorations. Symbols such
  // as warnings, locks or checkmarks can qualify a file and must stay visible.
  const fileIcons = /[📄📃📑📎🖇📁📂🗂🗃📝][\uFE0E\uFE0F]?/gu;
  const fileRowDecorations = new RegExp('^(?:[\\s、，,。.!！;；|｜·•]|' + fileIcons.source + ')*$', 'u');
  const deliveryLabel = /^(?:交付物(?:清单|列表)?|交付文件|交付清单|交付成果|成果文件|本轮成果|附件(?:清单)?|deliverables?|delivered files|output files|attachments?)$/i;
  function pureFileRow(row, matchLink) {
    if (row.closest('table,pre,code,blockquote,h1,h2,h3,h4,h5,h6') || row.tagName === 'P' && row.closest('li')) return false;
    let count = 0;
    function visit(node) {
      if (node.nodeType === 3) return fileRowDecorations.test(node.textContent);
      if (node.nodeType !== 1) return false;
      if (node.tagName === 'A') {
        if (!matchLink(node) || node.querySelector('img,code,.relay-local-image,[data-relay-local-image]')) return false;
        count++;
        return true;
      }
      return markup.has(node.tagName) && [...node.childNodes].every(visit);
    }
    return visit(row) && count > 0;
  }

  function isEmptyDeliverySection(heading, hiddenFiles) {
    const isHeading = /^H[1-6]$/.test(heading.tagName);
    if (!isHeading) {
      // A standalone bold label is another common Markdown section heading.
      const label = heading.firstElementChild;
      if (heading.tagName !== 'P' || heading.childElementCount !== 1 || label.tagName !== 'STRONG'
          || heading.textContent.trim() !== label.textContent.trim()) return false;
    }
    if (!deliveryLabel.test(heading.textContent.replace(fileIcons, '').trim().replace(/\s*[：:]$/, ''))
        || heading.querySelector(':not(strong,em,b,i)')) return false;
    const level = isHeading ? Number(heading.tagName[1]) : 7;
    let hasFiles = false;
    for (let node = heading.nextSibling; node; node = node.nextSibling) {
      if (node.nodeName === 'HR' || node.nodeType === 3 && !node.textContent.trim()) continue;
      if (hiddenFiles.has(node)) { hasFiles = true; continue; }
      // A subheading or any surviving content still belongs to this section.
      return hasFiles && /^H[1-6]$/.test(node.nodeName) && Number(node.nodeName[1]) <= level;
    }
    return hasFiles;
  }

  function create({ hrefFor, parse }) {
    const states = new Map();
    function restoreNumbers(state) {
      for (const [item, value] of state.numbered) {
        if (item.getAttribute('value') === value) item.removeAttribute('value');
      }
      state.numbered.clear();
    }
    // Preserve the author's numbering when earlier links leave a mixed
    // ordered list. Only implicit ordinals need temporary DOM attributes.
    function preserveNumbers(list, items, hidden, state) {
      const step = list.reversed ? -1 : 1;
      let ordinal = list.hasAttribute('start') ? list.start : list.reversed ? items.length : 1;
      for (const item of items) {
        if (item.hasAttribute('value')) ordinal = item.value;
        else if (!hidden.has(item)) {
          item.value = ordinal;
          state.numbered.set(item, String(ordinal));
        }
        ordinal += step;
      }
    }
    function clear(body) {
      const state = states.get(body);
      if (!state) return;
      state.observer.disconnect();
      for (const row of state.hidden) row.classList.remove(concealed);
      restoreNumbers(state);
      states.delete(body);
    }
    function reconcile(body, state) {
      const owner = body.closest('.message.assistant');
      if (!owner || owner.dataset.timelinePartial === 'true'
          || owner.dataset.conversationId !== state.conversationId || owner.dataset.runId !== state.runId || owner.dataset.turnTs !== state.turnTs) {
        clear(body);
        return;
      }
      const matchLink = link => {
        const href = hrefFor(link);
        // Links to a line, named section, or directory keep that destination.
        if (!href || /[#?]/.test(href)) return null;
        const target = parse(href);
        return target && !target.line && !/[\\/]$/.test(target.path) && state.files.get(fileKey(target.path, state.cwd));
      };
      const next = new Set();
      for (const row of body.querySelectorAll('li,p')) if (pureFileRow(row, matchLink)) next.add(row);
      restoreNumbers(state);
      for (const list of body.querySelectorAll('ul,ol')) {
        const items = [...list.children];
        if (items.length && items.every(li => next.has(li))) next.add(list);
        else if (list.tagName === 'OL' && items.every(li => li.tagName === 'LI') && items.some(li => next.has(li))) {
          preserveNumbers(list, items, next, state);
        }
      }
      if (next.size) {
        for (const block of body.children) if (isEmptyDeliverySection(block, next)) next.add(block);
      }
      const active = body.ownerDocument.activeElement?.closest?.('a');
      const focus = active && next.has(active.closest('li') || active.closest('p')) && matchLink(active);
      for (const row of state.hidden) if (!next.has(row)) row.classList.remove(concealed);
      for (const row of next) if (!state.hidden.has(row)) row.classList.add(concealed);
      state.hidden = next;
      if (focus) state.focusFile?.(focus);
    }
    function set(body, snapshot, cwd, focusFile) {
      const owner = body?.closest('.message.assistant');
      if (!owner || owner.dataset.timelinePartial === 'true' || snapshot?.version !== 1
          || !['complete', 'failed', 'canceled', 'interrupted'].includes(snapshot.status)
          || !['conversationId', 'runId', 'turnTs'].every(k => snapshot[k] && owner.dataset[k] === snapshot[k])
          || !Array.isArray(snapshot.items)) { clear(body); return; }
      const files = new Map();
      for (const item of snapshot.items) {
        if (!item?.id || !/^(?:[a-z]:[\\/]|[\\/]{2}|\/)/i.test(item.path)) continue;
        const key = fileKey(item.path, cwd);
        if (key) files.set(key, files.has(key) ? null : item.id);
      }
      if (!files.size) { clear(body); return; }
      const signature = JSON.stringify([snapshot.conversationId, snapshot.runId, snapshot.turnTs, cwd, [...files]]);
      let state = states.get(body);
      if (state) state.focusFile = focusFile;
      if (state?.signature === signature) return;
      if (!state) {
        state = { hidden: new Set(), numbered: new Map() };
        // Only terminal bodies with registered files need this observer. Chat
        // progress and the results disclosure live outside the observed subtree.
        state.observer = new body.ownerDocument.defaultView.MutationObserver(records => {
          const changed = records.some(record => {
            if (record.type === 'characterData') return true;
            if (record.type === 'attributes') return record.target.getAttribute('href') !== '#' || record.oldValue !== hrefFor(record.target);
            return [...record.addedNodes, ...record.removedNodes].some(node => !node.matches?.('.relay-local-file-icon'));
          });
          if (changed) reconcile(body, state);
        });
        states.set(body, state);
        state.observer.observe(body, { childList: true, subtree: true, characterData: true,
          attributes: true, attributeOldValue: true, attributeFilter: ['href'] });
      }
      Object.assign(state, { conversationId: snapshot.conversationId, runId: snapshot.runId, turnTs: snapshot.turnTs,
        files, signature, cwd, focusFile });
      reconcile(body, state);
    }
    return { set, clear, destroy() { for (const body of states.keys()) clear(body); } };
  }
  return Object.freeze({ fileKey, create });
});
