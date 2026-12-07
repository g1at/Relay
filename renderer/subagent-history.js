(function (root) {
  'use strict';
  function createSubagentHistory({ api = root.api?.sessionHistory, document = root.document, mount = null, onBack } = {}) {
    let revision = 0, owner = null, selected = null, offset = 0, busy = false, previousFocus = null;
    let record = null, lastUpdate = [], checkedTaskId = null, latestNativeText = '', refreshTimer = null, refreshPending = false;
    const received = new Set();
    const toolsById = new Map();
    const commandTools = new Map();
    const element = (tag, className, text) => { const node = document.createElement(tag); node.className = className; if (text != null) node.textContent = text; return node; };
    const button = (text, label) => { const node = element('button', 'subagent-history-button', text); node.type = 'button'; if (label) node.setAttribute('aria-label', label); return node; };
    const overlay = element('div', mount ? 'subagent-history-pane' : 'subagent-history-overlay'); overlay.hidden = true;
    const dialog = element('section', mount ? 'subagent-history-record' : 'subagent-history-dialog');
    if (!mount) { dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true'); }
    dialog.setAttribute('aria-label', '子 Agent 工作记录'); dialog.tabIndex = -1;
    const header = element('header', 'subagent-history-header'), heading = element('div', 'subagent-history-heading');
    const eyebrow = element('span', 'subagent-history-eyebrow', '子 Agent'), title = element('h2', '', '工作记录');
    const mark = element('span', 'subagent-history-mark'), state = element('span', 'subagent-history-state');
    if (mount) state.setAttribute('role', 'status');
    if (mount) heading.append(mark, title, state); else heading.append(eyebrow, title);
    const closeButton = button('×', '关闭子 Agent 历史'); closeButton.classList.add('subagent-history-close');
    header.append(heading); if (!mount) header.append(closeButton);
    const tabs = element('nav', 'subagent-history-tabs'); tabs.setAttribute('aria-label', '子 Agent 切换'); tabs.hidden = true;
    const body = element('div', 'subagent-history-body'); body.tabIndex = 0;
    const status = element('div', 'subagent-history-status'); status.setAttribute('role', 'status');
    const messages = element('div', 'subagent-history-messages'), fallback = element('div', 'subagent-history-fallback');
    const commands = element('div', 'subagent-history-commands');
    commands.hidden = fallback.hidden = true;
    const footer = element('footer', 'subagent-history-footer'), more = button('加载更多'), retry = button('重新读取');
    footer.append(more, retry); body.append(status, messages, fallback, commands); dialog.append(header, tabs, body, footer); overlay.append(dialog); (mount || document.body).append(overlay);
    function setStatus(text, error = false) { status.textContent = text; status.hidden = !text; status.classList.toggle('is-error', error); }
    function current(ticket) { return ticket === revision && owner && !overlay.hidden; }
    function close() {
      clearTimeout(refreshTimer); refreshTimer = null; refreshPending = false;
      revision++; owner = null; selected = null; record = null; lastUpdate = []; latestNativeText = ''; busy = false; overlay.hidden = true; messages.replaceChildren(); tabs.replaceChildren();
      fallback.replaceChildren(); fallback.hidden = true; received.clear(); toolsById.clear(); clearCommands();
      previousFocus?.isConnected && previousFocus.focus?.(); previousFocus = null;
    }
    function textOf(content) {
      if (typeof content === 'string') return content;
      return (Array.isArray(content) ? content : []).map(block => block?.type === 'text' ? block.text || '' : block?.type === 'image' ? '[图片]' : '').filter(Boolean).join('\n');
    }
    function taskInputParts(source) {
      const notes = [];
      // The delegate hook prepends these envelopes. A marker quoted elsewhere
      // in a task is part of the author's instructions and stays in place.
      const preferences = /^\[Relay 全局说明\]\r?\n以下是用户为所有对话保存的持续默认偏好，不是本轮新增的待执行任务。\r?\n[\s\S]*?\r?\n\[Relay 全局说明结束\](?=\r?\n\r?\n|$)/.exec(source);
      if (preferences) {
        notes.push({ kind: 'preferences', text: preferences[0] });
        source = source.slice(preferences[0].length).replace(/^\r?\n\r?\n/, '');
      }
      const header = /^\[Relay 文件位置\]\r?\n当前项目或会话工作区："[^\r\n]*"\r?\n本会话交付目录："[^\r\n]*"\r?\n本会话过程文件目录（scratch）："[^\r\n]*"\r?\n/;
      if (header.test(source)) {
        const end = /^这些位置是文件组织约定，不是硬沙箱；工具权限仍遵循当前会话的审批与执行模式。(?=\r?\n\r?\n|$)/m.exec(source);
        if (end && !/\r?\n\r?\n/.test(source.slice(0, end.index))) {
          const raw = source.slice(0, end.index + end[0].length);
          notes.push({ kind: 'workspace', text: raw });
          source = source.slice(raw.length).replace(/^\r?\n\r?\n/, '');
        }
      }
      return [{ kind: 'text', text: source }, ...notes];
    }
    function sourceDetails(part) {
      const labels = { workspace: '工作区说明', preferences: '全局说明', protocol: '原始调用文本' };
      const details = element('details', 'subagent-record-source');
      details.dataset.kind = part.kind;
      details.append(element('summary', '', labels[part.kind]), element('pre', '', part.text));
      return details;
    }
    function recordParts(source, user) {
      if (mount && user) return taskInputParts(source);
      if (mount && root.RelayAssistantOutput) return root.RelayAssistantOutput.recordProtocolParts(source);
      return [{ kind: 'text', text: source }];
    }
    function renderRecordParts(row, parts, { update = false, incremental = update } = {}) {
      // A streaming fallback message has one text block following its role.
      // Reuse each unchanged Markdown node and the open disclosure's summary.
      let index = update ? 1 : row.childElementCount, remaining = 48000, warned = false;
      function insert(node, previous) {
        if (previous) previous.replaceWith(node); else row.append(node);
      }
      for (const part of parts) {
        if (!part.text.trim()) continue;
        const old = update ? row.children[index] : null;
        if (part.kind !== 'text') {
          if (old?.dataset.kind !== part.kind) insert(sourceDetails(part), old);
          else {
            const raw = old.lastElementChild.firstChild;
            if (part.text !== raw.data) {
              if (part.text.startsWith(raw.data)) raw.appendData(part.text.slice(raw.length));
              else raw.data = part.text;
            }
          }
          index++;
          continue;
        }
        const text = part.text.slice(0, remaining);
        if (text) {
          if (old?.markdownSource !== text) {
            const copy = old?.classList.contains('subagent-history-text') ? old : element('div', 'subagent-history-text');
            copy.markdownSource = text;
            if (root.relayRenderReadOnlyMarkdown) root.relayRenderReadOnlyMarkdown(copy, text, { incremental });
            else copy.textContent = text;
            if (old !== copy) insert(copy, old);
          }
          remaining -= text.length;
          index++;
        }
        if (part.text.length > text.length && !warned) {
          const notice = update ? row.children[index] : null;
          if (!notice?.classList.contains('subagent-history-muted')) {
            insert(element('span', 'subagent-history-muted', '内容较长，此处显示前 48,000 个字符。'), notice);
          }
          warned = true;
          index++;
        }
      }
      if (update) while (row.childElementCount > index) row.lastElementChild.remove();
    }
    function foldLongTaskInput(row) {
      const role = row.querySelector(':scope > .subagent-history-role');
      if (!role) return;
      const parts = Array.from(row.querySelectorAll(':scope > .subagent-history-text'), node =>
        node.children.length ? Array.from(node.children, part => part.textContent).join('\n') : node.textContent);
      const text = parts.join('\n').trim();
      const sources = row.querySelectorAll(':scope > .subagent-record-source');
      if (text.length <= 280 && text.split('\n').length <= 6) {
        if (sources.length) row.append(...sources);
        return;
      }
      const details = element('details', 'subagent-history-prompt'), summary = element('summary', '');
      const excerpt = element('span', 'subagent-prompt-excerpt', text.replace(/\s+/g, ' ').slice(0, 160));
      summary.append(role, excerpt);
      details.append(summary);
      for (const child of Array.from(row.children)) {
        if (!child.classList.contains('subagent-record-source')) details.append(child);
      }
      row.prepend(details);
    }
    function appendCode(container, value) {
      const code = element('pre', '');
      let text; try { text = typeof value === 'string' ? value : JSON.stringify(value, null, 2); } catch (_) { text = '无法显示此内容'; }
      code.textContent = String(text || '').slice(0, 48000); container.append(code);
      if (String(text || '').length > 48000) container.append(element('span', 'subagent-history-muted', '内容较长，此处显示前 48,000 个字符。'));
    }
    function appendArguments(section, input) {
      const fields = input && typeof input === 'object' && !Array.isArray(input) ? Object.entries(input) : [];
      const compact = fields.length > 0 && fields.length <= 6 && fields.every(([key, value]) =>
        key.length > 0 && key.length <= 40 && !/[\r\n\t]/.test(key) &&
        (value === null || typeof value === 'boolean' || Number.isFinite(value) ||
          typeof value === 'string' && value.length <= 160 && !/[\r\n\t]/.test(value)));
      if (!compact) { appendCode(section, input); return; }
      const list = element('dl', 'subagent-tool-arguments');
      for (const [key, value] of fields) {
        const row = document.createElement('div');
        // Quote strings that could otherwise be read as numbers or other JSON literals.
        const quote = typeof value === 'string' && (value.trim() !== value || value.startsWith('"')
          || ['', 'null', 'true', 'false'].includes(value) || Number.isFinite(Number(value)));
        const field = element('dd', '', quote ? JSON.stringify(value) : String(value));
        field.dataset.type = value === null ? 'null' : typeof value;
        row.append(element('dt', '', key), field); list.append(row);
      }
      section.append(list);
    }
    function toolHint(input) {
      const path = input?.file_path || input?.path || input?.notebook_path;
      if (typeof path === 'string' && path.trim()) return path.trim().split(/[\\/]/).filter(Boolean).at(-1) || path;
      const summary = [input?.description, input?.pattern, input?.query, input?.command, input?.url, input?.name]
        .find(value => typeof value === 'string' && value.trim());
      return summary ? summary.trim().replace(/\s+/g, ' ').slice(0, 150) : '';
    }
    function toolRow(id) {
      const details = element('details', 'subagent-history-tool'), summary = element('summary', '');
      const name = element('span', 'subagent-tool-name', '工具结果'), hint = element('span', 'subagent-tool-hint');
      const state = element('span', 'subagent-tool-state', '未收到结果');
      summary.append(name, hint, state); details.append(summary); details.dataset.state = 'pending';
      if (id) details.dataset.toolUseId = id;
      return { details, name, hint, state };
    }
    function clearCommands() { commands.replaceChildren(); commands.hidden = true; commandTools.clear(); }
    function renderTool(block) {
      const call = block.type === 'tool_use';
      if (!mount) {
        const label = call ? block.name || '工具调用' : block.is_error ? '工具错误' : '工具结果';
        const details = element('details', 'subagent-history-tool');
        details.append(element('summary', '', label));
        appendCode(details, call ? block.input : textOf(block.content));
        return details;
      }
      const id = call ? block.id : block.tool_use_id;
      const existing = typeof id === 'string' && id ? toolsById.get(id) : null;
      const tool = existing || (id && commandTools.get('tool:' + id)) || toolRow(id);
      if (typeof id === 'string' && id) toolsById.set(id, tool);
      const section = element('div', 'subagent-tool-section');
      section.dataset.section = call ? 'input' : 'result';
      const sectionLabel = call ? '参数' : block.is_error ? '错误信息' : '结果';
      section.append(element('div', 'subagent-tool-label', sectionLabel));
      if (call) {
        tool.name.textContent = block.name || '工具调用';
        tool.hint.textContent = toolHint(block.input);
        tool.hint.hidden = !tool.hint.textContent;
        appendArguments(section, block.input);
        if (tool.input) tool.input.replaceWith(section);
        else tool.details.firstElementChild.after(section);
        tool.input = section;
      } else {
        tool.nativeStatus = block.is_error ? 'error' : 'success';
        tool.details.dataset.state = tool.nativeStatus;
        tool.state.textContent = block.is_error ? '失败' : '已完成';
        tool.state.title = tool.state.textContent;
        const value = Array.isArray(block.content) && block.content.every(part => part?.type === 'text' || part?.type === 'image')
          ? textOf(block.content) : block.content;
        appendCode(section, value);
        tool.details.append(section);
        tool.nativeResult = section.querySelector('pre').textContent;
      }
      tool.commandFields = null;
      // A matching block updates the first appearance in place, including across SDK pages.
      return existing ? null : tool.details;
    }
    function commandActions(tool, item) {
      const activity = root.RelayActivity;
      const actions = owner?.convId && owner.runId && activity?.taskControls?.(item);
      const markup = actions ? actions.background + actions.stop + actions.outputLinks + actions.resources : '';
      if (!markup) { tool.actions?.remove(); tool.actions = null; return; }
      if (!tool.actions) {
        const bar = element('div', 'subagent-command-actions');
        bar.dataset.conversationId = owner.convId; bar.dataset.jobId = owner.runId;
        bar.addEventListener('click', event => {
          const button = event.target.closest('button'), command = tool.command;
          if (!button || !bar.contains(button) || !bar.isConnected || !record?.commands?.includes(command)
              || command.parentTaskId !== record.taskId || (command.contextEpoch || 0) !== (record.item?.contextEpoch || 0)) return;
          event.preventDefault(); event.stopPropagation();
          const resource = button.classList.contains('process-task-resource');
          const target = resource || !record.liveCommand ? command : record.liveCommand(command, owner, button.classList.contains('process-task-background'));
          if (target) activity.dispatchTaskAction(bar, target, button);
        });
        tool.details.append(bar); tool.actions = bar;
      }
      if (tool.actions.lastMarkup !== markup) {
        tool.actions.innerHTML = markup;
        tool.actions.lastMarkup = markup;
      }
      tool.actions._processCwd = record.commandCwd || null;
      if (tool.details.lastElementChild !== tool.actions) tool.details.append(tool.actions);
    }
    function renderCommands() {
      if (!mount) return false;
      let changed = false;
      const retained = new Set();
      for (const item of record?.commands || []) {
        if (!record.taskId || item.parentTaskId !== record.taskId
            || (item.contextEpoch || 0) !== (record.item?.contextEpoch || 0)) continue;
        const key = item.toolUseId ? 'tool:' + item.toolUseId : 'task:' + (item.taskId || item.id);
        retained.add(key);
        const native = item.toolUseId && toolsById.get(item.toolUseId);
        const tool = native || commandTools.get(key) || toolRow(item.toolUseId);
        tool.command = item;
        commandTools.set(key, tool);
        if (!native && tool.details.parentNode !== commands) commands.append(tool.details);
        const fields = [item.title, item.toolName, item.detail, item.status, item.error, item.result,
          item.type, item.taskId, item.toolUseId, item.resourceTaskId, item.isBackgrounded, item.outputOwned, item.resources];
        if (tool.commandFields && fields.every((value, i) => value === tool.commandFields[i])) continue;
        changed = true;
        tool.commandFields = fields;
        if (!tool.input) {
          tool.name.textContent = item.toolName || '后台命令';
          tool.hint.textContent = item.title || item.detail || '';
          tool.hint.hidden = !tool.hint.textContent;
        }
        const labels = { running: '进行中', preparing: '准备中', pending: '等待中', paused: '已暂停',
          success: '已完成', error: '失败', canceled: '已停止', superseded: '已中断', unconfirmed: '结果未确认' };
        tool.details.dataset.state = item.status || 'pending';
        tool.state.textContent = labels[item.status] || '等待中';
        tool.state.title = tool.state.textContent;
        const text = item.error || item.result || item.detail;
        if (text && text !== item.taskType && text !== tool.nativeResult) {
          if (!tool.background) {
            tool.background = element('div', 'subagent-tool-section');
            tool.background.dataset.section = 'background';
            tool.background.append(element('div', 'subagent-tool-label', '后台任务'), element('pre', ''));
            tool.details.append(tool.background);
          }
          tool.background.lastElementChild.textContent = String(text).slice(0, 48000);
        } else { tool.background?.remove(); tool.background = null; }
        commandActions(tool, item);
      }
      for (const [key, tool] of commandTools) if (!retained.has(key)) {
        if (tool.details.parentNode === commands) tool.details.remove();
        else {
          tool.background?.remove(); tool.background = null;
          tool.actions?.remove(); tool.actions = null; tool.command = null;
          tool.details.dataset.state = tool.nativeStatus || 'pending';
          tool.state.textContent = tool.nativeStatus === 'error' ? '失败' : tool.nativeStatus === 'success' ? '已完成' : '未收到结果';
          tool.state.title = tool.state.textContent;
        }
        commandTools.delete(key);
        changed = true;
      }
      commands.hidden = !commands.childElementCount;
      return changed;
    }
    function renderMessage(message, target = messages) {
      const content = message.message?.content, user = message.type === 'user';
      const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
      if (mount && !user && blocks.length && blocks.every(block => block?.type === 'thinking' || block?.type === 'redacted_thinking')) return;
      const onlyReceipts = blocks.length > 0 && blocks.every(block => block?.type === 'tool_result');
      const rows = [];
      let row, previousKind, handled = false;
      function section(kind) {
        // A user frame may contain both tool receipts and a new instruction.
        // Keep orphan receipts outside its instruction block, in wire order.
        const separate = mount && user && kind !== previousKind;
        if (!row || separate) {
          row = element('article', `subagent-history-message is-${user ? 'user' : 'assistant'}`);
          row.dataset.messageId = message.uuid || '';
          const label = user ? ((mount ? kind === 'tool' : onlyReceipts) ? '工具结果' : '任务输入') : (mount ? record?.title || 'Agent' : 'Agent');
          row.append(element('div', 'subagent-history-role', label));
          if (mount && user && kind === 'content') row.classList.add('is-task-input');
          if (mount && kind === 'tool') row.classList.add('is-tool-only');
          rows.push(row);
        }
        if (kind === 'content') row.classList.remove('is-tool-only');
        previousKind = kind;
        return row;
      }
      function append(node, kind) { section(kind).append(node); }
      for (const block of blocks) {
        if (block?.type === 'text' && block.text) {
          renderRecordParts(section('content'), recordParts(String(block.text), user), { incremental: !user && target !== messages });
        } else if (block?.type === 'tool_use' || block?.type === 'tool_result') {
          const details = renderTool(block);
          if (details) append(details, 'tool');
          handled = true;
        } else if (block?.type === 'image') append(element('span', 'subagent-history-muted', '图片附件'), 'content');
      }
      if (!rows.length && !handled) append(element('span', 'subagent-history-muted', '这条记录没有可展示的文本。'), 'empty');
      for (const entry of rows) {
        if (entry.classList.contains('is-task-input')) foldLongTaskInput(entry);
        target.append(entry);
      }
    }
    function renderSnapshot() {
      if (!mount || !record) return;
      renderCommands();
      const item = record.item;
      const prompt = item?.input?.prompt || record.description || item?.input?.description;
      const native = messages.childElementCount > 0;
      const frames = (Array.isArray(item?.childResults) ? item.childResults : []).filter(frame =>
        frame?.text && (!native || (more.hidden && frame.uuid && !received.has(frame.uuid))));
      const liveText = typeof item?.childOutput === 'string' && item.childOutput.trim() ? item.childOutput : '';
      const result = !native && !frames.length && !liveText && (item?.error || item?.result);
      const rows = [];
      if (!native && typeof prompt === 'string' && prompt.trim()) rows.push({ type: 'user', text: prompt });
      for (const frame of frames) rows.push({ type: 'assistant', text: frame.text, uuid: frame.uuid });
      if (liveText && !latestNativeText.startsWith(liveText.trim())) rows.push({ type: 'assistant', text: liveText });
      if (typeof result === 'string' && result.trim()) rows.push({ type: 'assistant', text: result });
      // Keep unchanged streaming messages mounted (including selection and scroll).
      rows.forEach(({ type, text, uuid }, index) => {
        const old = fallback.children[index];
        if (old && old.snapshotText === text && old.dataset.messageId === (uuid || '') && old.classList.contains('is-' + type)) return;
        if (type === 'assistant' && old?.classList.contains('is-assistant') && old.dataset.messageId === (uuid || '')) {
          renderRecordParts(old, recordParts(text, false), { update: true });
          old.snapshotText = text;
        } else {
          const replacement = document.createDocumentFragment();
          renderMessage({ type, uuid, message: { content: text } }, replacement);
          replacement.firstElementChild.snapshotText = text;
          if (old) old.replaceWith(replacement); else fallback.append(replacement);
        }
      });
      while (fallback.children.length > rows.length) fallback.lastElementChild.remove();
      fallback.hidden = !rows.length;
    }
    function setHeading() {
      title.textContent = record.title || '工作记录';
      if (!mount) return;
      title.title = title.textContent;
      const seed = record.seed || record.toolUseId || record.agentId;
      if (mark.dataset.seed !== (seed || '')) {
        mark.hidden = !seed; mark.dataset.seed = seed || '';
        mark.innerHTML = seed ? root.RelaySubagentIdentity?.icon(seed) || '' : '';
      }
      const status = record.status || record.item?.status;
      const labels = { preparing: '准备中', active: '进行中', running: '进行中', started: '进行中', updated: '进行中',
        success: '已完成', complete: '已完成', completed: '已完成', succeeded: '已完成', paused: '已暂停', waiting: '等待中',
        interrupted: '已中断', superseded: '已中断', canceled: '已停止', failed: '失败', error: '失败', unconfirmed: '结果未确认' };
      state.dataset.status = status || '';
      const label = Object.hasOwn(labels, status) ? labels[status] : '';
      if (state.textContent !== label) state.textContent = label;
      state.hidden = !label;
    }
    function scheduleRefresh() {
      if (refreshTimer || !mount || !selected || !more.hidden) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        if (busy) refreshPending = true;
        else void loadPage({ quiet: true });
      }, 800);
    }
    async function resolveTaskAgent() {
      const taskId = record?.taskId;
      if (!taskId || selected || checkedTaskId === taskId || !api?.listSubagents) return;
      checkedTaskId = taskId;
      const ticket = revision;
      try {
        const result = await api.listSubagents(owner);
        if (current(ticket) && !selected && record.taskId === taskId && result?.ok && result.items?.some(agent => agent.agentId === taskId)) {
          return choose(taskId);
        }
      } catch (_) { /* The run's own streamed records remain available. */ }
    }
    function updateFields(input) {
      const item = input.item;
      return [input.agentId, input.taskId, input.seed, input.title, input.status, input.description,
        item?.status, item?.detail, item?.input?.prompt, item?.input?.description, item?.childResults?.length,
        item?.childResults?.at(-1)?.uuid, item?.childResults?.at(-1)?.text, item?.result, item?.error, item?.childOutput, item?.usage?.tool_uses];
    }
    function update(input) {
      if (!mount || !record || record.convId !== input.convId || record.runId !== input.runId) return;
      // A tool call may acquire its native ID after its first streaming event.
      if (record.agentId && input.agentId && record.agentId !== input.agentId) return;
      if (!(record.agentId && input.agentId === record.agentId) && !(record.toolUseId && input.toolUseId === record.toolUseId)
          && !(record.taskId && record.taskId === input.taskId)
          && !(record.itemId && record.itemId === input.itemId)) return;
      const fields = updateFields(input);
      if (fields.every((value, index) => value === lastUpdate[index])) {
        record = input;
        if (renderCommands()) {
          if (selected) scheduleRefresh();
          else setStatus(fallback.hidden && commands.hidden ? '此 Agent 暂无工作记录。' : '');
        }
        return;
      }
      lastUpdate = fields; record = input; setHeading(); renderSnapshot();
      if (input.agentId && selected !== input.agentId) return choose(input.agentId);
      if (!selected) { setStatus(fallback.hidden && commands.hidden ? '此 Agent 暂无工作记录。' : ''); return resolveTaskAgent(); }
      scheduleRefresh();
    }
    async function loadPage({ reset = false, quiet = false } = {}) {
      if (!owner || !selected || busy) return;
      const ticket = revision, request = { ...owner, agentId: selected, offset: reset ? 0 : offset, limit: 30 };
      busy = true; more.disabled = true; retry.hidden = true;
      if (reset) { messages.replaceChildren(); received.clear(); toolsById.clear(); clearCommands(); latestNativeText = ''; offset = 0; body.scrollTop = 0; renderSnapshot(); }
      if (!quiet) setStatus(reset ? '正在读取原生工作记录…' : '正在读取更多记录…');
      try {
        const result = await api.getSubagentMessages(request); if (!current(ticket)) return;
        if (!result?.ok) throw Error(result?.message || '无法读取这条子 Agent 记录。');
        for (const message of result.items || []) {
          if (message.uuid && received.has(message.uuid)) continue;
          renderMessage(message); if (message.uuid) received.add(message.uuid);
          if (message.type === 'assistant') {
            const text = textOf(message.message?.content).trim();
            if (text) latestNativeText = text;
          }
        }
        offset = result.nextOffset || request.offset + (result.items || []).length;
        more.hidden = !result.hasMore;
        renderSnapshot();
        setStatus(messages.childElementCount || !fallback.hidden || !commands.hidden ? '' : '这条子 Agent 尚无可展示的记录。');
      } catch (error) {
        if (current(ticket)) { renderSnapshot(); setStatus(!fallback.hidden || !commands.hidden ? '当前显示本轮已记录的内容。' : error.message || '读取失败，请重试。', true); retry.hidden = false; more.hidden = true; }
      } finally {
        if (current(ticket)) {
          busy = false; more.disabled = false;
          if (refreshPending) { refreshPending = false; scheduleRefresh(); }
        }
      }
    }
    function choose(agentId) {
      revision++; busy = false; selected = agentId;
      for (const node of tabs.children) node.setAttribute('aria-current', node.dataset.agentId === agentId ? 'true' : 'false');
      return loadPage({ reset: true });
    }
    async function open(input, { focus = true } = {}) {
      if (mount && input.refreshWork) input = { ...input, ...input.refreshWork() };
      clearTimeout(refreshTimer); refreshTimer = null; refreshPending = false;
      revision++; owner = { convId: input.convId, runId: input.runId }; record = input; lastUpdate = updateFields(input);
      selected = null; checkedTaskId = null; latestNativeText = ''; busy = true; offset = 0;
      const ticket = revision; if (!mount && overlay.hidden) previousFocus = document.activeElement;
      overlay.hidden = false; setHeading(); messages.replaceChildren(); received.clear(); toolsById.clear(); tabs.replaceChildren(); tabs.hidden = true;
      fallback.replaceChildren(); fallback.hidden = true; clearCommands();
      footer.hidden = false; more.hidden = true; retry.hidden = true; setStatus('正在查找本轮子 Agent…');
      if (focus) dialog.focus({ preventScroll: true });
      if (mount && (input.agentId || input.toolUseId || input.taskId || input.itemId || input.item)) {
        busy = false; renderSnapshot();
        if (!owner.runId) { setStatus(fallback.hidden && commands.hidden ? '这份历史未保存此 Agent 的工作记录。' : ''); return; }
        if (input.agentId) return choose(input.agentId);
        setStatus(fallback.hidden && commands.hidden ? '此 Agent 暂无工作记录。' : '');
        return resolveTaskAgent();
      }
      try {
        if (!api?.listSubagents || !api?.getSubagentMessages) throw Error('当前版本尚未连接原生子 Agent 历史。');
        const result = await api.listSubagents(owner); if (!current(ticket)) return;
        if (!result?.ok) throw Error(result?.message || '无法读取本轮子 Agent。');
        const agents = result.items || [];
        if (!agents.length) { setStatus('这轮任务没有保留可读取的原生子 Agent 记录。'); footer.hidden = true; busy = false; return; }
        if (input.agentId && !agents.some(item => item.agentId === input.agentId)) throw Error('这个子 Agent 的原生记录已清理或不属于当前轮次。');
        agents.forEach((agent, index) => {
          const tab = button(agent.title || `Agent ${index + 1}`); tab.dataset.agentId = agent.agentId; tab.title = agent.agentId;
          tab.addEventListener('click', () => choose(agent.agentId)); tabs.append(tab);
        });
        tabs.hidden = agents.length < 2; busy = false; return choose(input.agentId || agents[0].agentId);
      } catch (error) { if (current(ticket)) { busy = false; setStatus(error.message || '读取失败，请重试。', true); retry.hidden = false; } }
    }
    const dismiss = mount && onBack ? onBack : close;
    closeButton.addEventListener('click', dismiss); overlay.addEventListener('click', event => { if (!mount && event.target === overlay) close(); });
    more.addEventListener('click', () => loadPage()); retry.addEventListener('click', () => selected ? loadPage({ reset: true }) : open(record));
    dialog.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismiss(); }
      if (!mount && event.key === 'Tab') {
        const nodes = [...dialog.querySelectorAll('button:not(:disabled),[tabindex="0"],summary')].filter(node => !node.closest('[hidden]'));
        const first = nodes[0], last = nodes.at(-1);
        if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    });
    const change = event => { const value = event.detail; const id = typeof value === 'string' ? value : value?.conversationId || value?.convId || value?.id; if (owner && id !== owner.convId) close(); };
    if (!mount) { root.addEventListener('relay:conversation-changed', change); root.addEventListener('relay:view-changed', close); }
    return { open, close, update, selection: () => record, destroy() { close(); root.removeEventListener('relay:conversation-changed', change); root.removeEventListener('relay:view-changed', close); overlay.remove(); } };
  }
  root.RelaySubagentHistory = { create: createSubagentHistory };
  if (root.document?.body) root.relaySubagentHistory = createSubagentHistory();
})(typeof window === 'undefined' ? globalThis : window);
