// Text provenance shared by live UI, replay and history. Never interprets tool text as code.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.RelayAssistantOutput = api;
})(typeof window === 'object' ? window : null, function () {
  'use strict';
  const copy = (value) => JSON.parse(JSON.stringify(value));
  // Reducer-only acceleration. Never persist a Map (or duplicate message text)
  // in output snapshots, and never keep discarded states alive through a cache.
  const messageIndexes = new WeakMap();

  function protocolEnd(source, offset) {
    const tail = source.slice(offset);
    const match = tail.match(/^ {0,3}<(tool_call|function_calls|tool_calls)>\s*<(?:function\s*=|invoke\s+(?:name|tool)=|tool_call>)/i);
    if (!match) return 0;
    const close = new RegExp('</' + match[1] + '\\s*>', 'i').exec(tail.slice(match[0].length));
    return close ? offset + match[0].length + close.index + close[0].length : source.length;
  }

  // Only standalone protocol-shaped blocks outside quoted/code examples qualify.
  // Preserve every isolated byte in diagnostics; ordinary XML and inline explanations stay intact.
  function splitProtocol(value) {
    const source = String(value || '');
    const lines = source.split(/(?<=\n)/);
    let offset = 0, fence = null, precedingCharacter = '', isolatedUntil = 0;
    const ranges = [];
    for (const line of lines) {
      const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (marker) {
        if (!fence) fence = marker[1];
        else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      }
      if (offset >= isolatedUntil && !fence && !marker && !/^\s*>|^ {4}|^\t/.test(line)) {
        // The old per-line prefix.trimEnd() scan made ordinary long answers
        // quadratic. Track its last non-whitespace character once per line.
        const introducedExample = precedingCharacter === ':' || precedingCharacter === '：';
        const end = !introducedExample && protocolEnd(source, offset);
        if (end) {
          isolatedUntil = end;
          ranges.push({ start: offset, end: isolatedUntil });
        }
      }
      const content = line.trimEnd();
      if (content) precedingCharacter = content[content.length - 1];
      offset += line.length;
    }
    let text = '', cursor = 0;
    const diagnostics = [];
    for (const range of ranges) {
      text += source.slice(cursor, range.start);
      diagnostics.push(source.slice(range.start, range.end));
      cursor = range.end;
    }
    text += source.slice(cursor);
    return { text: ranges.length ? text.trim() : source, diagnostics };
  }

  // Child records can contain consecutive literal calls glued to the preceding
  // sentence. Keep their exact place in the record without promoting them to SDK events.
  function recordProtocolParts(source) {
    if (!/<(?:tool_call|function_calls|tool_calls)>/i.test(source)) return [{ kind: 'text', text: source }];
    let offset = 0, fence = '', ticks = 0, end = 0;
    const ranges = [];
    for (const line of source.split(/(?<=\n)/)) {
      const start = offset;
      offset += line.length;
      if (offset <= end) continue;
      const outside = start >= end;
      const marker = outside && line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (marker) {
        if (!fence) fence = marker[1];
        else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = '';
        ticks = 0;
      }
      if (!line.trim()) ticks = 0;
      if (!fence && !marker && !(outside && /^\s*>|^ {4}|^\t/.test(line))) {
        const token = /`+|<(?:tool_call|function_calls|tool_calls)>/ig;
        token.lastIndex = Math.max(0, end - start);
        let match;
        while ((match = token.exec(line))) {
          if (match[0][0] === '`') {
            if (!ticks || ticks === match[0].length) ticks = ticks ? 0 : match[0].length;
            continue;
          }
          if (ticks) continue;
          const at = start + match.index;
          let before = at - 1;
          while (before >= 0 && /\s/.test(source[before])) before--;
          const adjacent = ranges.length > 0 && before === end - 1;
          const boundary = before < start ? !/[:：]/.test(source[before] || '') : /[.。!?！？]/.test(source[before]);
          if (!adjacent && !boundary) continue;
          const next = protocolEnd(source, at);
          if (!next) continue;
          if (adjacent) ranges[ranges.length - 1].end = next;
          else ranges.push({ start: at, end: next });
          end = next;
          token.lastIndex = end - start;
        }
      }
    }
    const parts = [];
    let cursor = 0;
    for (const range of ranges) {
      if (cursor < range.start) parts.push({ kind: 'text', text: source.slice(cursor, range.start) });
      parts.push({ kind: 'protocol', text: source.slice(range.start, range.end) });
      cursor = range.end;
    }
    if (cursor < source.length) parts.push({ kind: 'text', text: source.slice(cursor) });
    return parts;
  }

  function createState(saved) {
    return {
      version: saved ? Math.max(5, Number(saved.version) || 5) : 7, messages: copy(saved && saved.messages || []),
      current: copy(saved && saved.current || {}), seen: new Set(saved && saved.seen || []),
      sequence: Number(saved && saved.sequence || 0), revision: Number(saved && saved.revision || 0),
      eventOrder: Number(saved && saved.eventOrder || 0),
      lastResult: copy(saved && saved.lastResult || null), resultRevision: Number(saved && saved.resultRevision || 0),
      resultMessageId: saved && saved.resultMessageId || null,
      final: String(saved && saved.final || ''), finalMessageId: saved && saved.finalMessageId || null,
      resultCandidates: copy(saved && saved.resultCandidates || []), answers: copy(saved && saved.answers || []),
      status: saved && saved.status || 'running', notice: saved && saved.notice || '',
      retractedMessageUuids: [...new Set(saved && saved.retractedMessageUuids || [])],
      contextEpoch: Number(saved && saved.contextEpoch || 0),
      conversationId: saved && saved.conversationId || null,
      resets: copy(saved && saved.resets || []),
    };
  }
  function owner(event) { return String(event.parent_tool_use_id || event.parentToolUseId
    || (event.agent_id ? 'agent:' + event.agent_id : event.subagent_type ? 'subagent:' + event.subagent_type : '')); }
  function messageFor(state, id, parent) {
    const keyFor = (item) => JSON.stringify([Number(item.contextEpoch || 0), item.parent, item.id]);
    const key = JSON.stringify([state.contextEpoch, parent, id]);
    let index = messageIndexes.get(state);
    const rebuild = () => {
      index = { messages: state.messages, length: state.messages.length, entries: new Map() };
      state.messages.forEach((message, position) => {
        const itemKey = keyFor(message);
        if (!index.entries.has(itemKey)) index.entries.set(itemKey, { message, position });
      });
      messageIndexes.set(state, index);
    };
    if (!index || index.messages !== state.messages || index.length !== state.messages.length) rebuild();
    let entry = index.entries.get(key);
    if (entry && (state.messages[entry.position] !== entry.message || keyFor(entry.message) !== key)) {
      rebuild();
      entry = index.entries.get(key);
    }
    // A caller may replace/rename an item without changing the array length.
    // Check misses once; ordinary deltas stay on the constant-time hit path.
    if (!entry) {
      const position = state.messages.findIndex(item => item.id === id && item.parent === parent
        && Number(item.contextEpoch || 0) === state.contextEpoch);
      if (position >= 0) {
        entry = { message: state.messages[position], position };
        index.entries.set(key, entry);
      }
    }
    let message = entry && entry.message;
    if (!message) {
      message = { id, parent, blocks: [], stopReason: null, aborted: false, order: state.eventOrder, contextEpoch: state.contextEpoch };
      state.messages.push(message);
      index.entries.set(key, { message, position: state.messages.length - 1 });
      index.length = state.messages.length;
    }
    return message;
  }
  function blockFor(message, index, type = 'text') {
    let block = message.blocks.find((item) => item.index === index);
    if (!block) { block = { index, type, text: '', streamed: false, full: false }; message.blocks.push(block); }
    return block;
  }
  function setCurrentMessage(state, parent, id, changedMessages) {
    const previous = state.current[parent];
    if (changedMessages && previous && previous !== id) changedMessages.add(messageFor(state, previous, parent));
    state.current[parent] = id;
  }
  const toolInputChunks = new WeakMap();
  function parseArgumentObject(text) {
    if (!/^(?:[ \t]*\r?\n)* {0,3}\{/.test(text)) return null;
    try { return JSON.parse(text); } catch { return null; }
  }
  function sameJson(left, right) {
    const pairs = [[left, right]];
    while (pairs.length) {
      const [a, b] = pairs.pop();
      if (a === b) continue;
      if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
      const keys = Object.keys(a);
      if (keys.length !== Object.keys(b).length) return false;
      for (const key of keys) {
        if (!Object.hasOwn(b, key)) return false;
        pairs.push([a[key], b[key]]);
      }
    }
    return true;
  }
  // Receipts can expand the provider's original arguments. Only accept the
  // specific additions observed for those tools; compare every supplied value.
  const sendReceiptFields = new Set(['type', 'recipient', 'recipient_kind', 'content']);
  const shellReceiptFields = new Set(['description', 'timeout']);
  function matchToolInputEcho(message, toolBlock, input) {
    const previous = message.blocks[message.blocks.indexOf(toolBlock) - 1];
    delete toolBlock.echoOf;
    if (!toolBlock.name || previous?.type !== 'text' || previous.index == null || !input || typeof input !== 'object'
        || Array.isArray(input)) return false;
    toolBlock.inputChecked = true;
    const args = parseArgumentObject(previous.text);
    if (!args) return false;
    const keys = Object.keys(args);
    let addedFields;
    if (toolBlock.name === 'SendMessage' && typeof args.message === 'string' && typeof args.to === 'string'
        && keys.every(key => ['message', 'summary', 'to'].includes(key) && typeof args[key] === 'string')) {
      addedFields = sendReceiptFields;
    } else if (toolBlock.name === 'Bash' && typeof args.command === 'string') {
      addedFields = shellReceiptFields;
    }
    if (!keys.every(key => Object.hasOwn(input, key) && sameJson(args[key], input[key]))
        || Object.keys(input).some(key => !Object.hasOwn(args, key) && !addedFields?.has(key))) return false;
    toolBlock.echoOf = previous.index;
    return true;
  }
  // Until the next block arrives, an unadorned JSON object could be arbitrary
  // MCP input. Track only its outer boundary across deltas. Fenced examples,
  // prose and root arrays stream immediately. JSON.parse confirms the block.
  const argumentTextProgress = new WeakMap();
  function advanceArgumentText(scan, delta) {
    if (scan.ordinary) return;
    for (let i = 0; i < delta.length; i++) {
      const char = delta[i];
      if (scan.quoted) {
        if (scan.escaped) scan.escaped = false;
        else if (char === '\\') scan.escaped = true;
        else if (char === '"') scan.quoted = false;
      } else if (!scan.depth || scan.firstKey) {
        if (/[ \t\r\n]/.test(char)) {
          if (!scan.started) scan.indent = char === '\n' || char === '\r' ? 0 : scan.indent + (char === '\t' ? 4 : 1);
          continue;
        }
        if (!scan.started && char === '{' && scan.indent < 4) {
          scan.started = true; scan.firstKey = true; scan.depth = 1;
        } else if (scan.firstKey && (char === '"' || char === '}')) {
          scan.firstKey = false;
          if (char === '"') scan.quoted = true;
          else scan.depth = 0;
        } else {
          scan.ordinary = true;
          return;
        }
      } else if (char === '"') scan.quoted = true;
      else if (char === '{') scan.depth++;
      else if (char === '}') scan.depth--;
    }
  }
  function pendingArgumentText(block) {
    let scan = argumentTextProgress.get(block);
    if (!scan) {
      scan = { depth: 0, indent: 0 };
      argumentTextProgress.set(block, scan);
      if (!block.full && !block.stopped) advanceArgumentText(scan, block.text);
    }
    if (!block.full && !block.stopped) return !scan.ordinary;
    if (scan.completeText !== block.text) {
      scan.completeText = block.text;
      scan.matches = !!parseArgumentObject(block.text);
    }
    return scan.matches;
  }
  function showTextBlock(message, index, waiting) {
    const block = message.blocks[index];
    if (block.type !== 'text' || !block.text) return false;
    const next = message.blocks[index + 1];
    if (next?.type === 'tool_use' && next.echoOf != null && next.echoOf === block.index) return false;
    const awaitingCall = next ? next.type === 'tool_use' && !next.full && !next.inputChecked
      : !block.echoRetracted && (!message.stopReason || message.stopReason === 'tool_use');
    return !(waiting && awaitingCall && pendingArgumentText(block));
  }
  function textFor(message, recordedFrames) {
    // A single SDK message can receive its thinking, text and follow-up text
    // in separate frames. Only completed text already present in a receipt is redundant.
    return message.blocks.filter(block => block.type === 'text' &&
      !(recordedFrames?.size && block.full && block.wireUuids?.some(id => recordedFrames.has(id))))
      .map(block => block.text).join('');
  }
  function retractionIds(event) {
    const value = event.type === 'assistant' ? event.supersedes
      : event.type === 'system' && event.subtype === 'model_refusal_fallback' ? event.retracted_message_uuids : null;
    return Array.isArray(value) ? [...new Set(value.filter(id => typeof id === 'string' && id))] : [];
  }
  function retract(state, ids) {
    if (!ids.length) return;
    const removed = new Set(ids);
    state.retractedMessageUuids = [...new Set([...state.retractedMessageUuids, ...ids])];
    let changed = false;
    state.messages = state.messages.filter(message => {
      const frames = message.fullFrameIds || [];
      if (!frames.some(id => removed.has(id))) return true;
      const retainedFrames = frames.filter(id => !removed.has(id));
      // Old snapshots only recorded frame IDs at message level. Evict an old
      // message only if all its frames were retired; never guess which sibling
      // block a UUID referred to. New snapshots keep per-block provenance.
      const oldBlocks = message.blocks;
      message.hasRetractedFrames = true;
      message.blocks = message.blocks.filter(block => {
        if (!Array.isArray(block.wireUuids)) return retainedFrames.length > 0;
        block.wireUuids = block.wireUuids.filter(id => !removed.has(id));
        return block.wireUuids.length > 0;
      });
      message.fullFrameIds = retainedFrames;
      if (oldBlocks.length !== message.blocks.length) {
        changed = true;
        const survivors = new Set(message.blocks);
        for (let i = 1; i < oldBlocks.length; i++) {
          const tool = oldBlocks[i], previous = oldBlocks[i - 1];
          if (tool.echoOf != null && tool.echoOf === previous.index && !survivors.has(tool) && survivors.has(previous)) {
            previous.echoRetracted = true;
          }
        }
      }
      if (message.blocks.length) return true;
      for (const key of Object.keys(state.current)) if (state.current[key] === message.id) delete state.current[key];
      return false;
    });
    if (changed) {
      state.revision += 1;
      state.final = ''; state.finalMessageId = null; state.answers = [];
      state.resultCandidates = state.resultCandidates.filter(candidate => !(candidate.sourceFrameIds || []).some(id => removed.has(id))
        && (!candidate.messageId || state.messages.some(message => message.id === candidate.messageId && textFor(message) === candidate.text)));
      state.lastResult = null; state.resultRevision = -1; state.resultMessageId = null;
    }
  }
  function resetContext(state, event) {
    if (owner(event) || !event.new_conversation_id) return;
    if (event.uuid && state.resets.some(reset => reset.uuid === event.uuid)) return;
    state.contextEpoch += 1;
    state.conversationId = String(event.new_conversation_id);
    state.resets.push({ uuid: event.uuid || null, conversationId: state.conversationId, order: state.eventOrder, contextEpoch: state.contextEpoch });
    state.current = {}; state.lastResult = null; state.resultRevision = -1; state.resultMessageId = null;
    state.final = ''; state.finalMessageId = null; state.answers = []; state.notice = ''; state.status = 'running';
    state.revision += 1;
  }
  function ingest(state, event, changedMessages) {
    if (!state || !event) return state;
    // SDK error frames are transport status, not model-authored progress/answers.
    if (event.type === 'assistant' && event.error) return state;
    if (event.uuid && state.retractedMessageUuids.includes(event.uuid)) return state;
    if (event.uuid) {
      if (state.seen.has(event.uuid)) return state;
      state.seen.add(event.uuid);
      // Stream wrapper IDs can number in the hundreds of thousands. Replay also
      // reconciles full blocks, so only the recent delivery overlap needs IDs.
      if (state.seen.size > 1024) state.seen.delete(state.seen.values().next().value);
    }
    const parent = owner(event);
    state.eventOrder += 1;
    retract(state, retractionIds(event));
    if (event.type === 'conversation_reset') { resetContext(state, event); return state; }
    if (!parent && (event.type === 'assistant' || event.type === 'stream_event')) state.revision += 1;
    if (event.type === 'stream_event' && event.event) {
      const raw = event.event;
      if (raw.type === 'message_start') {
        setCurrentMessage(state, parent, raw.message && raw.message.id || 'stream-' + (++state.sequence), changedMessages);
        messageFor(state, state.current[parent], parent);
      }
      const id = state.current[parent] || (state.current[parent] = 'stream-' + (++state.sequence));
      const message = messageFor(state, id, parent);
      if (message.settled || raw.type !== 'content_block_delta' || raw.delta?.type === 'text_delta') changedMessages?.add(message);
      message.settled = false;
      if (raw.type === 'content_block_start') {
        const input = raw.content_block || {};
        const block = blockFor(message, raw.index, input.type);
        if (block.order == null) block.order = state.eventOrder;
        if (block.full && block.streamed) { block.replaying = true; return state; }
        argumentTextProgress.delete(block);
        block.type = input.type; block.text = input.text || ''; block.streamed = true;
        if (input.type === 'tool_use') {
          block.toolUseId = input.id;
          block.name = input.name;
          const previous = message.blocks[message.blocks.indexOf(block) - 1];
          if (block.name && previous?.type === 'text' && parseArgumentObject(previous.text)) {
            if (input.input && Object.keys(input.input).length) matchToolInputEcho(message, block, input.input);
            else {
              if (!toolInputChunks.has(message)) toolInputChunks.set(message, new Map());
              toolInputChunks.get(message).set(raw.index, []);
            }
          }
        }
      } else if (raw.type === 'content_block_delta' && raw.delta && raw.delta.type === 'text_delta') {
        const block = blockFor(message, raw.index);
        if (block.order == null) block.order = state.eventOrder;
        if (block.replaying) return state;
        const delta = raw.delta.text || '';
        const scan = argumentTextProgress.get(block);
        if (scan) advanceArgumentText(scan, delta);
        block.streamed = true; block.text += delta;
        if (!parent) state.revision += 1;
      } else if (raw.type === 'content_block_delta' && raw.delta?.type === 'input_json_delta') {
        toolInputChunks.get(message)?.get(raw.index)?.push(raw.delta.partial_json);
      } else if (raw.type === 'content_block_stop') {
        const block = blockFor(message, raw.index);
        block.stopped = true;
        const chunks = toolInputChunks.get(message)?.get(raw.index);
        if (chunks) {
          toolInputChunks.get(message).delete(raw.index);
          if (!block.full && chunks.length) {
            try { matchToolInputEcho(message, block, JSON.parse(chunks.join(''))); }
            catch { /* The complete SDK frame can still supply the input. */ }
          }
        }
      } else if (raw.type === 'message_delta') {
        message.stopReason = raw.delta && raw.delta.stop_reason || message.stopReason;
      }
    } else if (event.type === 'assistant' && event.message) {
      const raw = event.message;
      const id = raw.id || state.current[parent] || 'full-' + (++state.sequence);
      setCurrentMessage(state, parent, id, changedMessages);
      const message = messageFor(state, id, parent);
      message.settled = false;
      if (!message.fullFrameIds) message.fullFrameIds = [];
      if (event.uuid && message.fullFrameIds.includes(event.uuid)) return state;
      changedMessages?.add(message);
      if (event.uuid) message.fullFrameIds.push(event.uuid);
      message.stopReason = raw.stop_reason || message.stopReason;
      message.aborted = !!(message.aborted || event.aborted);
      if (event.resumed_from_incomplete_thinking === true) message.resumed_from_incomplete_thinking = true;
      const used = new Set();
      for (const [index, input] of (raw.content || []).entries()) {
        // A complete SDK frame can contain just one block sharing the same message.id.
        const candidates = message.blocks.filter((b) => !used.has(b) && b.type === input.type && (!b.full || raw.content.length > 1)
          && !(input.type === 'tool_use' && input.id && b.toolUseId && b.toolUseId !== input.id));
        let block = candidates.find((b) => input.type !== 'text' || b.text === (input.text || '')) || candidates[0];
        if (!block) {
          // UUID-less replay fallback; do not deduplicate independent streamed blocks.
          if (!event.uuid && message.blocks.some((b) => !used.has(b) && b.full && !b.streamed && b.type === input.type
              && b.text === (input.text || '') && (input.type !== 'tool_use' || input.id && b.toolUseId === input.id))) continue;
          block = blockFor(message, 'full-' + (++state.sequence), input.type);
        }
        if (block.order == null) block.order = state.eventOrder + index / 1000;
        if (input.type === 'text') {
          const value = input.text || '';
          if (block.text !== value) {
            if (!parent) state.revision += 1;
            const next = message.blocks[message.blocks.indexOf(block) + 1];
            if (next?.type === 'tool_use') delete next.echoOf;
          }
          block.text = value;
        } else if (input.type === 'tool_use') {
          block.toolUseId = input.id;
          block.name = input.name;
          matchToolInputEcho(message, block, input.input);
          toolInputChunks.get(message)?.delete(block.index);
        }
        block.full = true;
        if (event.uuid) block.wireUuids = [...new Set([...(block.wireUuids || []), event.uuid])];
        if (event.resumed_from_incomplete_thinking === true) block.resumed_from_incomplete_thinking = true;
        used.add(block);
      }
    } else if (event.type === 'result' && !parent) {
      const message = state.messages.findLast(item => !item.parent && !item.resultOnly
        && Number(item.contextEpoch || 0) === state.contextEpoch);
      state.resultMessageId = message && message.id || null;
      if (message) message.settled = true;
      // A result sometimes contains prose absent from the stream. Retain it at
      // the result's event position until job-done promotes the actual answer.
      // It must not become the current streaming message for subsequent deltas.
      const text = typeof event.result === 'string' && !event.is_error && event.subtype === 'success' ? event.result : '';
      if (text && (!message || textFor(message) !== text)
          && !state.messages.some(item => item.resultOnly && item.resultRevision === state.revision
            && Number(item.contextEpoch || 0) === state.contextEpoch && textFor(item) === text)) {
        const resultMessage = messageFor(state, 'result-' + (++state.sequence), '');
        resultMessage.resultOnly = true; resultMessage.resultRevision = state.revision; resultMessage.settled = true;
        resultMessage.blocks.push({ index: 0, type: 'text', text, full: true, order: state.eventOrder });
      }
      recordResultEvidence(state, event);
      state.lastResult = copy(event); state.resultRevision = state.revision;
    }
    return state;
  }
  function resultSucceeded(result) {
    return !!result && !owner(result) && result.type === 'result' && result.subtype === 'success'
      && !result.is_error && !Number(result.queued_turn_count || 0)
      && !Number(result.relay_pending_inputs || 0) && !Number(result.relay_pending_background_tasks || 0)
      && !/^aborted_/.test(String(result.terminal_reason || ''));
  }
  function permissionNotice(result) {
    const denials = Array.isArray(result && result.permission_denials) ? result.permission_denials : [];
    if (!denials.length) return '';
    const names = [...new Set(denials.map(item => String(item && (item.tool_name || item.toolName) || '')
      .replace(/\s+/g, ' ').trim().slice(0, 120)).filter(Boolean))].slice(0, 12);
    return `本轮有 ${denials.length} 次工具请求被拒绝${names.length ? `（${names.join('、')}）` : ''}，具体原因见执行过程。`;
  }
  function consumedInputIds(result) {
    const values = Array.isArray(result && result.user_message_uuids) ? result.user_message_uuids
      : result && result.user_message_uuid ? [result.user_message_uuid] : [];
    return [...new Set(values.filter(id => typeof id === 'string' && id && id.length <= 200))];
  }
  // A result may finish one user input while another input remains queued.
  // Store its evidence now; only job-done may expose it as a confirmed answer.
  // This isolated helper also restores evidence from a retained event journal
  // without replaying deltas into an already persisted transcript.
  function recordResultEvidence(state, event, options = {}) {
    if (!state || !event || owner(event) || event.type !== 'result' || event.subtype !== 'success'
        || event.is_error
        || /^aborted_/.test(String(event.terminal_reason || ''))
        || event.num_turns != null && !(Number(event.num_turns) > 0)) return null;
    const text = typeof event.result === 'string' ? event.result : '';
    if (!text.trim() || splitProtocol(text).diagnostics.length) return null;
    const roots = state.messages.filter(message => !message.parent && !message.aborted
      && Number(message.contextEpoch || 0) === state.contextEpoch);
    const message = roots.findLast(item => textFor(item) === text);
    const source = message && !message.resultOnly ? message : roots.findLast(item => !item.resultOnly);
    const userMessageIds = consumedInputIds(event);
    const existing = state.resultCandidates.find(candidate => candidate.contextEpoch === state.contextEpoch
      && candidate.text === text && candidate.messageId === (message && message.id || null)
      && candidate.userMessageIds.length === userMessageIds.length
      && candidate.userMessageIds.every(id => userMessageIds.includes(id)));
    if (existing) return existing;
    const candidate = { text, messageId: message && message.id || null, userMessageIds,
      order: Number.isFinite(options.order) ? options.order
        : state.status !== 'running' && message ? message.order : state.eventOrder,
      contextEpoch: state.contextEpoch, resultUuid: event.uuid || null,
      sourceFrameIds: [...(source && source.fullFrameIds || [])] };
    // Goal continuations and repeated Agent stages answer the same input set.
    // Their prose remains in messages; only the most recent result is eligible
    // for delivery, avoiding a second growing copy of a long task's transcript.
    state.resultCandidates = state.resultCandidates.filter(previous => previous.contextEpoch !== state.contextEpoch
      || previous.userMessageIds.length !== userMessageIds.length
      || !previous.userMessageIds.every(id => userMessageIds.includes(id)));
    state.resultCandidates.push(candidate);
    return candidate;
  }
  function confirmedAnswers(state, terminal, supplements, origin) {
    const inputIds = new Set((Array.isArray(supplements) ? supplements : [])
      .filter(input => input && !['canceled', 'rejected'].includes(input.status))
      .map(input => input.id).filter(id => typeof id === 'string' && id));
    if (!inputIds.size) return [terminal];
    if (!terminal.userMessageIds.length) {
      // A background task may deliver the final report after earlier SDK turns
      // already answered explicitly identified supplements in this Relay turn.
      if (origin?.kind !== 'task-notification' || origin.subkind
          || (origin.producer && origin.producer !== 'session-task')) return [terminal];
      const covered = new Set();
      const selected = [terminal];
      for (const answer of completedRootAnswers(state).reverse()) {
        if (answer.order > terminal.order) continue;
        const ids = answer.userMessageIds.filter(id => inputIds.has(id));
        if (answer.messageId !== terminal.messageId && ids.some(id => !covered.has(id))) selected.unshift(answer);
        ids.forEach(id => covered.add(id));
      }
      return selected;
    }
    const retracted = new Set(state.retractedMessageUuids);
    const candidates = state.resultCandidates.filter(candidate => candidate.contextEpoch === state.contextEpoch
      && candidate.order <= terminal.order && candidate.userMessageIds.length
      && !(candidate.sourceFrameIds || []).some(id => retracted.has(id))
      && (!candidate.messageId || state.messages.some(message => !message.parent && !message.aborted
        && message.id === candidate.messageId && Number(message.contextEpoch || 0) === state.contextEpoch && textFor(message) === candidate.text)));
    // An input's later result replaces its earlier Agent/Goal stages. A merged
    // result covers every UUID it names. Retain a partly covered reply when it
    // still answers another input; prose cannot be safely split by semantics.
    const selected = [terminal], covered = new Set(terminal.userMessageIds);
    for (const candidate of candidates.slice().sort((a, b) => b.order - a.order)) {
      if (candidate === terminal) continue;
      const fullyCovered = candidate.userMessageIds.every(id => covered.has(id));
      if (!fullyCovered) selected.push(candidate);
      candidate.userMessageIds.forEach(id => covered.add(id));
    }
    if (!selected.some(answer => answer.userMessageIds.some(id => inputIds.has(id)))) return [terminal];
    return selected.sort((a, b) => a.order - b.order);
  }
  // Recover answers only from intact, finished root messages that match the
  // SDK result. Partial streams and tool output stay in the process record.
  function completedRootAnswers(state) {
    const removed = new Set(state.retractedMessageUuids);
    return (state.resultCandidates || []).filter(answer => {
      const message = state.messages.find(item => item.id === answer.messageId && !item.parent);
      return message && answer.contextEpoch === state.contextEpoch && message.contextEpoch === state.contextEpoch
        && !message.aborted && !message.resultOnly && !message.hasRetractedFrames && message.stopReason === 'end_turn'
        && message.blocks.every(block => ['text', 'thinking', 'redacted_thinking'].includes(block.type))
        && !(answer.sourceFrameIds || []).some(id => removed.has(id))
        && answer.text && textFor(message) === answer.text && !splitProtocol(answer.text).diagnostics.length;
    }).sort((left, right) => left.order - right.order);
  }
  function displayText(state) {
    if (state?.status === 'interrupted') return (state.answers || []).map(answer => answer.text).join('\n\n');
    return state?.status === 'complete' && typeof state.final === 'string' ? state.final : '';
  }
  function finish(state, done, options = {}) {
    const ok = !options.aborted && !options.error && !(done && done.error)
      && !(done && typeof done.exitCode === 'number' && done.exitCode !== 0);
    state.final = ''; state.finalMessageId = null; state.answers = [];
    state.status = options.aborted ? 'canceled' : ok ? 'complete' : 'error';
    state.notice = '';
    const result = done && done.finalResult || (state.resultRevision === state.revision ? state.lastResult : null);
    if (!ok) {
      if (options.interrupted) {
        state.answers = completedRootAnswers(state).map(answer => copy(answer));
        if (state.answers.length) state.status = 'interrupted';
      }
      return displayText(state);
    }
    const deniedNotice = permissionNotice(result);
    if (!resultSucceeded(result)) {
      state.notice = ['任务已结束，但未取得最终回复。已保留可恢复的执行过程。', deniedNotice].filter(Boolean).join('\n');
      return '';
    }
    const roots = state.messages.filter((m) => !m.parent && Number(m.contextEpoch || 0) === state.contextEpoch);
    const last = roots.findLast((message) => !message.resultOnly);
    const resultText = typeof result.result === 'string' ? result.result : '';
    // A completed Agent/Goal continuation can carry an empty result string even
    // after delivering its full answer. Use only the current root end_turn;
    // a zero-turn notification, retraction or later tool message cannot borrow
    // prose from an earlier stage. Thinking blocks contribute no answer text.
    const fallback = (result.num_turns == null || Number(result.num_turns) > 0)
      && last && state.current[''] === last.id && !last.aborted && !last.hasRetractedFrames
      && last.stopReason === 'end_turn' && last.blocks.every((block) => ['text', 'thinking', 'redacted_thinking'].includes(block.type))
      ? textFor(last) : '';
    const candidate = resultText.trim() ? resultText : fallback;
    if (!candidate.trim() || splitProtocol(candidate).diagnostics.length) {
      state.notice = candidate.trim()
        ? '回复中出现工具协议文本，已保留在执行过程详情中；未将其作为最终回复。'
        : '任务已结束，但未取得最终回复。已保留可恢复的执行过程。';
      state.notice = [state.notice, deniedNotice].filter(Boolean).join('\n');
      if (candidate && !roots.some((m) => textFor(m) === candidate)) {
        const message = messageFor(state, 'result-diagnostic-' + (++state.sequence), '');
        message.blocks.push({ index: 0, type: 'text', text: candidate, full: true });
      }
      return '';
    }
    const matched = roots.findLast((m) => textFor(m) === candidate);
    state.finalMessageId = matched && matched.id || null;
    const terminal = recordResultEvidence(state, { ...result, result: candidate }) || {
      text: candidate, messageId: state.finalMessageId, userMessageIds: consumedInputIds(result),
      order: state.eventOrder, contextEpoch: state.contextEpoch,
    };
    state.answers = confirmedAnswers(state, terminal, options.supplements, result.origin).map(answer => copy(answer));
    state.final = state.answers.map(answer => answer.text).join('\n\n');
    state.notice = deniedNotice;
    return state.final;
  }
  const processCache = new WeakMap();
  function processMessage(state, message) {
    const live = state.status === 'running' && !message.settled && Number(message.contextEpoch || 0) === state.contextEpoch;
    const waiting = live && state.current?.[message.parent] === message.id && !message.aborted;
    const blocks = message.blocks.filter((_, i) => showTextBlock(message, i, waiting));
    const signature = [live, message.id, message.parent, message.order, message.stopReason, ...blocks,
      ...message.blocks.flatMap(block => [block.index, block.type, block.text, block.order, block.full, block.stopped,
        block.name, block.echoOf, block.inputChecked])];
    const cached = processCache.get(message);
    if (cached && signature.length === cached.signature.length && signature.every((value, index) => value === cached.signature[index])) return cached.items;
    const text = blocks.map(block => block.text).join('');
    const diagnostic = splitProtocol(text).diagnostics.length > 0;
    const items = diagnostic ? [{
        id: 'output:' + message.parent + ':' + message.id, type: diagnostic ? 'diagnostic' : 'narration',
        status: live && !message.stopReason ? 'running' : 'success',
        title: '工具协议文本（已隔离）',
        detail: '原始文本供排查；实际工具状态请查看对应工具活动。',
        result: text, outputOwned: true, order: message.order,
      }] : blocks.map((block) => ({
        id: 'output:' + message.parent + ':' + message.id + ':' + block.index,
        type: 'narration', title: '执行过程', detail: '', result: block.text,
        displayText: visibleText(block.text, block.full || block.stopped || !live),
        status: live && !block.full && !block.stopped ? 'running' : 'success',
        outputOwned: true, order: block.order == null ? message.order : block.order,
      }));
    processCache.set(message, { signature, items });
    return items;
  }
  function processItems(state, options = {}) {
    const answerIds = new Set((state.answers || []).map(answer => answer.messageId).filter(Boolean));
    return state.messages.filter((message) => (options.includeChildren || !message.parent)
      && (message.parent || (!answerIds.has(message.id) && message.id !== state.finalMessageId && message.id !== options.previewMessageId)))
      .flatMap(message => {
        const items = processMessage(state, message);
        options.byMessage?.set(message, items);
        return items;
      });
  }
  function partialProtocolText(text, settled) {
    if (settled) return text;
    const start = text.lastIndexOf('\n') + 1;
    const tail = text.slice(start).trimStart();
    // A partial protocol opener must not flash in the prose before its next token.
    return tail && ['<tool_call>', '<tool_calls>', '<function_calls>'].some((tag) => tag.startsWith(tail) || tail.startsWith(tag))
      ? text.slice(0, start) : text;
  }
  function visibleText(value, settled = true) {
    return partialProtocolText(splitProtocol(value).text, settled);
  }
  // Display the latest main message while it streams, without committing it as
  // an answer. A tool call or a later message moves it back into the process.
  // Only finish(), after job-done, can persist a confirmed final answer.
  function preview(state) {
    if (!state || state.status !== 'running') return null;
    const message = state.messages.findLast((item) => !item.parent && !item.resultOnly && Number(item.contextEpoch || 0) === state.contextEpoch);
    if (!message || message.aborted || message.stopReason === 'tool_use'
        || message.blocks.some((block) => block.type === 'tool_use')) return null;
    if (state.lastResult && state.resultMessageId === message.id && state.resultRevision === state.revision) return null;
    const raw = message.blocks.filter((_, i) => showTextBlock(message, i, !message.settled && state.current?.[''] === message.id))
      .map(block => block.text).join('');
    const isolated = splitProtocol(raw);
    if (isolated.diagnostics.length) return null;
    const text = partialProtocolText(isolated.text, !!message.stopReason);
    return text.trim() ? { messageId: message.id, text } : null;
  }
  function mergeActivityItems(items, outputItems) {
    const merged = items.filter((item) => !item.outputOwned).concat(outputItems);
    // Old records did not preserve event order. Keep their existing layout instead
    // of guessing chronology; every new run has a shared stable event ordinal.
    if (merged.every((item) => Number.isFinite(item.order))) merged.sort((a, b) => a.order - b.order);
    return merged;
  }
  function serialize(state) { return { ...copy({ ...state, seen: [] }), seen: [...state.seen] }; }

  // Older output blocks stored the frame identity but kept the tool name and
  // arguments only in activity. Correlate the two when hydrating a saved turn.
  function restoreToolInputEchoes(state, activityItems) {
    if (!state || state.version >= 7 || !Array.isArray(state.messages) || !Array.isArray(activityItems)) return;
    const toolsByMessage = new Map();
    for (const item of activityItems) {
      if (!item?.toolName || !item.sourceMessageId || !item.input || typeof item.input !== 'object') continue;
      if (item.inputParseError || (item.input.truncated === true && typeof item.input.preview === 'string')) continue;
      const key = JSON.stringify([item.contextEpoch || 0, item.sourceMessageId]);
      if (!toolsByMessage.has(key)) toolsByMessage.set(key, []);
      toolsByMessage.get(key).push(item);
    }
    if (!toolsByMessage.size) return;
    state.version = 7;
    for (const message of state.messages) {
      if (message.parent) continue;
      const tools = toolsByMessage.get(JSON.stringify([message.contextEpoch || 0, message.id]));
      if (!tools) continue;
      const blocks = message.blocks.filter(block => block.type === 'tool_use');
      for (const tool of tools) {
        const frames = tool.sourceMessageUuids;
        const byId = tool.toolUseId ? blocks.filter(block => block.toolUseId === tool.toolUseId) : [];
        const candidates = byId.length ? byId : blocks.filter(block => !tool.toolUseId || !block.toolUseId);
        const byFrame = candidates.filter(block => block.wireUuids?.some(id => frames?.includes(id)));
        // Older snapshots lack call IDs. One full frame can contain multiple
        // calls, so only a unique frame or matching event order identifies one.
        const pool = byFrame.length ? byFrame : candidates.filter(block => !frames?.length || !block.wireUuids?.length);
        const identified = pool.length === 1 && (byId.length || byFrame.length)
          ? pool : pool.filter(block => Number.isFinite(tool.order) && block.order === tool.order);
        if (identified.length !== 1) continue;
        const block = identified[0];
        // v6 already recorded some matches using the original, unabridged input.
        if (block.echoOf == null && (!block.name || block.name === tool.toolName)) {
          block.name = tool.toolName;
          matchToolInputEcho(message, block, tool.input);
        }
      }
    }
  }
  return { createState, ingest, finish, interruptedAnswers: completedRootAnswers, displayText, recordResultEvidence, permissionNotice, processMessage, processItems, preview, serialize, splitProtocol, recordProtocolParts, visibleText, mergeActivityItems, textFor, owner, retractionIds, restoreToolInputEchoes, restoreSendMessageEchoes: restoreToolInputEchoes };
});
