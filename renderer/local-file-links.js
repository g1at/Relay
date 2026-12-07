(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.RelayLocalFileLinks = api;
})(typeof window !== 'undefined' ? window : null, function (root) {
  'use strict';
  const installed = new WeakMap();

  function parse(href) {
    if (typeof href !== 'string' || href.length > 16384) return null;
    let value = href.trim();
    if (!value || /[\u0000-\u001f\u007f]/.test(value) || /^[#?]/.test(value)) return null;
    if (/^file:/i.test(value)) {
      try {
        const url = new URL(value);
        if (url.protocol !== 'file:' || url.username || url.password || url.port) return null;
        value = (url.hostname && url.hostname !== 'localhost' ? `\\\\${url.hostname}` : '') + url.pathname + url.hash;
        if (/^\/[a-z]:[\\/]/i.test(value)) value = value.slice(1);
      } catch (_) { return null; }
    // marked percent-encodes Windows backslashes in generated hrefs. Admit only
    // an encoded drive separator here; decode once below, then recheck schemes.
    // Decoding the whole URL earlier would reinterpret encoded filename #/?.
    } else if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^[a-z]:(?:[\\/]|%5c|%2f)/i.test(value)
      && !/^[^:]+\.[^:]+:\d+(?::\d+)?$/.test(value)) return null;
    else if (value.startsWith('//') && !/^\/\/wsl(?:\.localhost|\$)\//i.test(value)) return null;
    let line = null;
    const suffix = /(?:#L(\d+)(?:C\d+)?|:(\d+)(?::\d+)?)$/.exec(value);
    if (suffix) { line = Number(suffix[1] || suffix[2]); value = value.slice(0, suffix.index); }
    else value = value.replace(/#[^#]*$/, '');
    if (value.includes('?')) return null;
    try { value = decodeURIComponent(value); } catch (_) { return null; }
    if (!value || /[\u0000-\u001f\u007f]/.test(value)
      || /^[a-z][a-z\d+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value)
      || line !== null && (!Number.isSafeInteger(line) || line < 1 || line > 10000000)) return null;
    return { path: value, line };
  }

  function install(container, initialOptions = {}) {
    if (!container?.ownerDocument) return null;
    if (installed.has(container)) { const current = installed.get(container); current.setOptions(initialOptions); current.decorate(); return current; }
    const document = container.ownerDocument, links = new WeakMap();
    let options = initialOptions, menu = null, menuAnchor = null;
    const resultRows = root?.RelayDeliveryLinkRows?.create({ parse, hrefFor(link) {
      const href = link.getAttribute('href');
      return href === '#' ? links.get(link)?.href || href : href;
    } });
    const value = item => typeof item === 'function' ? item() : item;
    function request(href) {
      const context = value(options.context) || root?.relayConversationWorkspace?.() || null;
      return { href, context: context ? { ...context } : null, ...(value(options.basePath) ? { basePath: value(options.basePath) } : {}) };
    }
    function report(error) { const message = error?.message || String(error || '无法打开此文件'); if (options.onError) options.onError(message); }
    function decorateLink(link) {
      if (link.closest('pre,code')) return;
      const attribute = link.getAttribute('href'), previous = links.get(link);
      const href = previous && attribute === '#' ? previous.href : attribute;
      const parsed = parse(href);
      // Only host-rendered results use a card. Markdown keeps its own label
      // and layout throughout streaming, finalization and history replay.
      const card = !!parsed && !!link.closest('.turn-deliverables-list');
      const location = card && link.dataset.deliverableLocation;
      if (previous && parsed && previous.href === href && previous.card === card
          && previous.location === location && (!previous.icon || link.contains(previous.icon))) return;
      if (previous) {
        previous.icon?.remove();
        if (previous.card) {
          link.replaceChildren(...previous.children);
          link.classList.remove('relay-file-card');
          link.removeAttribute('aria-label');
        }
        if (previous.title === null) link.removeAttribute('title'); else link.title = previous.title;
        links.delete(link);
      }
      if (!parsed) {
        if (previous) {
          link.classList.remove('relay-local-file-link');
          link.removeAttribute('data-relay-file-link');
        }
        return;
      }
      const record = { href, card, location, title: link.getAttribute('title') };
      links.set(link, record);
      if (attribute !== '#') link.setAttribute('href', '#');
      link.setAttribute('data-relay-file-link', ''); link.classList.add('relay-local-file-link');
      link.title = parsed.path + (parsed.line ? ':' + parsed.line : '');
      const types = root?.relayWorkspaceFileTypes || root?.relayFileTypes;
      const directory = /[\\/]$/.test(parsed.path);
      const icon = types?.createIcon?.(parsed.path, { directory, className: 'relay-local-file-icon' });
      record.icon = icon;
      if (!card) { if (icon) link.prepend(icon); return; }
      record.children = [...link.childNodes];
      const label = link.textContent.trim();
      const parts = parsed.path.replace(/\\/g, '/').replace(/\/+$/, '').split('/');
      const name = parts.pop() || label || parsed.path;
      const parent = location || parts.filter(Boolean).slice(-2).join(' / ');
      const alias = label && label !== name && !/[\\/]/.test(label) ? label : '';
      const span = (className, text) => { const node = document.createElement('span'); node.className = className; if (text) node.textContent = text; return node; };
      const badge = span('relay-file-card-icon'); if (icon) badge.append(icon);
      const content = span('relay-file-card-content');
      content.append(span('relay-file-card-name', name), span('relay-file-card-meta', [alias, parent].filter(Boolean).join(' · ')));
      const action = span('relay-file-card-action'); action.setAttribute('aria-hidden', 'true');
      const arrow = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      arrow.setAttribute('viewBox', '0 0 16 16'); arrow.setAttribute('fill', 'none'); arrow.setAttribute('stroke', 'currentColor'); arrow.setAttribute('stroke-width', '1.5');
      arrow.innerHTML = '<path d="M3 8h10M9 4l4 4-4 4" stroke-linecap="round" stroke-linejoin="round"/>';
      action.append(arrow); link.replaceChildren(badge, content, action); link.classList.add('relay-file-card');
      link.setAttribute('aria-label', [`${directory ? '打开文件夹' : '预览文件'}：${name}`, alias, parent].filter(Boolean).join('，'));
    }
    function decorateScope(node) {
      if (node.nodeType !== 1 || node.closest?.('.relay-file-card,.relay-local-file-icon') && !node.matches?.('a[href]')) return;
      if (node.matches?.('a[href]')) decorateLink(node);
      for (const link of node.querySelectorAll('a[href]')) decorateLink(link);
    }
    function decorate(scope = container) {
      if (!scope || scope !== container && !container.contains(scope)) return;
      if (scope === container) for (const link of container.querySelectorAll('a[href]')) decorateLink(link);
      else decorateScope(scope);
    }
    function selected(event) {
      const link = event.target?.closest?.('a');
      if (!link || !container.contains(link)) return null;
      decorateLink(link);
      const record = links.get(link);
      return record ? { link, href: record.href } : null;
    }
    function closeMenu(restore = false) {
      menu?.remove(); menu = null;
      root?.relayWorkspacePanel?.setObscured('file-link-menu', false);
      if (restore) menuAnchor?.focus();
      menuAnchor = null;
    }
    async function activate(event) {
      if (event.type === 'auxclick' && event.button !== 1) return;
      const item = selected(event); if (!item) return;
      event.preventDefault(); event.stopImmediatePropagation();
      closeMenu();
      try {
        const input = request(item.href);
        const preview = options.preview || root?.relayWorkspacePanel?.openFileLink;
        if (typeof preview !== 'function') throw new Error('此窗口暂不支持文件预览，请在主窗口中打开。');
        const result = await preview(input);
        if (result?.ok === false) throw new Error(result.error || '无法打开此文件');
      } catch (error) { report(error); }
    }
    function showMenu(event) {
      const item = selected(event); if (!item) return;
      event.preventDefault(); event.stopImmediatePropagation(); closeMenu();
      const input = request(item.href);
      menuAnchor = item.link;
      menu = document.createElement('div'); menu.className = 'relay-local-file-menu'; menu.setAttribute('role', 'menu');
      const actions = [['在本地打开', 'system'], ['在资源管理器中显示', 'reveal'], ['复制路径', 'copy']];
      for (const [label, target] of actions) {
        const button = document.createElement('button'); button.type = 'button'; button.setAttribute('role', 'menuitem'); button.textContent = label;
        button.addEventListener('click', async () => {
          closeMenu(true);
          try {
            const bridge = options.bridge || root?.api?.workspace;
            const result = target === 'copy' ? await bridge.resolveLink(input) : await bridge.openLink({ ...input, target });
            if (!result?.ok) throw new Error(result?.error || '无法打开此文件');
            if (target === 'copy') await (options.clipboard || root.navigator.clipboard).writeText(result.absolutePath);
          } catch (error) { report(error); }
        });
        menu.append(button);
      }
      document.body.append(menu);
      const rect = item.link.getBoundingClientRect(), x = event.clientX || rect.left, y = event.clientY || rect.bottom;
      menu.style.left = `${Math.max(8, Math.min(x, (root.innerWidth || 1000) - menu.offsetWidth - 8))}px`;
      menu.style.top = `${Math.max(8, Math.min(y, (root.innerHeight || 800) - menu.offsetHeight - 8))}px`;
      root?.relayWorkspacePanel?.setObscured('file-link-menu', true);
      menu.firstElementChild?.focus();
    }
    function key(event) {
      if (!menu) {
        if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') showMenu(event);
        return;
      }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMenu(true); return; }
      if (event.key === 'Tab') { closeMenu(); return; }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const buttons = [...menu.children], index = buttons.indexOf(document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      event.preventDefault(); event.stopPropagation(); buttons[next].focus();
    }
    function outside(event) { if (menu && !menu.contains(event.target) && !menuAnchor?.contains(event.target)) closeMenu(); }
    const contextChanged = () => closeMenu();
    container.addEventListener('click', activate, true); container.addEventListener('auxclick', activate, true);
    container.addEventListener('contextmenu', showMenu, true);
    document.addEventListener('keydown', key, true); document.addEventListener('pointerdown', outside, true);
    root?.addEventListener('relay:conversation-changed', contextChanged);
    const observer = typeof root?.MutationObserver === 'function' ? new root.MutationObserver(records => {
      for (const record of records) {
        if (record.type === 'attributes') { if (record.target.matches?.('a')) decorateLink(record.target); }
        else for (const node of record.addedNodes) decorateScope(node);
        if (record.type === 'childList' && record.target.matches?.('a[data-relay-file-link]')) decorateLink(record.target);
      }
    }) : null;
    observer?.observe(container, { childList: true, subtree: true, attributes: true, attributeFilter: ['href', 'data-deliverable-location'] });
    const api = {
      decorate,
      setOptions(next) { options = next || {}; },
      setResultFiles(body, snapshot, cwd, focusFile) {
        if (body && container.contains(body)) resultRows?.set(body, snapshot, cwd, focusFile);
        else resultRows?.clear(body);
      },
      clearResultFiles(body) { resultRows?.clear(body); },
      destroy() {
        closeMenu(); observer?.disconnect(); resultRows?.destroy(); installed.delete(container);
        container.removeEventListener('click', activate, true); container.removeEventListener('auxclick', activate, true); container.removeEventListener('contextmenu', showMenu, true);
        document.removeEventListener('keydown', key, true); document.removeEventListener('pointerdown', outside, true);
        root?.removeEventListener('relay:conversation-changed', contextChanged);
      },
    };
    installed.set(container, api); decorate(); return api;
  }
  return Object.freeze({ parse, install });
});
