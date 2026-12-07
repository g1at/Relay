'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  _buildOptions,
  consumeOneShotMessages,
  oneShotTerminalError,
  sanitizeResultPermissionDenials,
} = require('../src/main/sdk/claude-sdk');

test('a staging write waits for its original package and a failed capture denies the SDK tool', async () => {
  const calls = [];
  let finishCapture;
  const options = _buildOptions({ tools: ['Read', 'Edit', 'Write'], beforeSkillWrite: async file => {
    calls.push(file);
    if (file === 'changed') throw Error('generation baseline changed');
    await new Promise(resolve => { finishCapture = resolve; });
  } }, {});
  const rule = options.hooks.PreToolUse.find(rule => rule.matcher === 'Write|Edit');
  assert.equal(rule.onFailure, 'block');
  const capture = rule.hooks[0];
  let completed = false;
  const pending = capture({ tool_name: 'Edit', tool_input: { file_path: 'existing' } })
    .then(result => { completed = true; return result; });
  await Promise.resolve();
  assert.deepEqual(calls, ['existing']);
  assert.equal(completed, false);
  finishCapture();
  assert.deepEqual(await pending, {}); // Normal policy and permission checks still apply.
  const failed = await capture({ tool_name: 'Write', tool_input: { file_path: 'changed' } });
  assert.equal(failed.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(failed.hookSpecificOutput.permissionDecisionReason, /baseline changed/);
  assert.ok(!_buildOptions({}, {}).hooks.PreToolUse.some(rule => rule.matcher === 'Write|Edit'));
});

test('WSL staging permissions and snapshot hooks inspect the same host path and preserve the SDK input', async () => {
  const seen = [];
  const cwd = 'C:\\relay\\staging';
  const policy = _buildOptions({ cwd, skillGenerationEnvironment: 'wsl',
    beforeSkillWrite: file => { seen.push(file); },
    canUseTool: (_name, input) => { seen.push(input.file_path ?? input.path); return { behavior: 'allow' }; },
  }, {});
  const hook = policy.hooks.PreToolUse.find(rule => rule.matcher === 'Write|Edit').hooks[0];
  const edit = Object.freeze({ file_path: '/mnt/c/relay/staging/notes/SKILL.md' });
  const hostFile = cwd + '\\notes\\SKILL.md';
  await hook({ tool_name: 'Edit', tool_input: edit });
  await policy.canUseTool('Edit', edit, {});
  await policy.canUseTool('Glob', { path: 'notes', pattern: '**/*.md' }, {});
  assert.deepEqual(seen, [hostFile, hostFile, cwd + '\\notes']);
  for (const file of ['/etc/notes.md', '../outside', '/mnt/c/relay/staging/notes/../escape', 'C:/relay/staging/notes', 'notes\\note.md', 'file:///mnt/c/outside', '~/notes']) {
    const input = { file_path: file };
    assert.equal((await hook({ tool_name: 'Write', tool_input: input })).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal((await policy.canUseTool('Write', input, {})).behavior, 'deny');
  }
  assert.equal(seen.length, 3);
});

test('一次性执行在后台 Bash 后的最终 result 立即停止消费', async () => {
  const emitted = [];
  let iteratorClosed = false;
  async function* messages() {
    try {
      yield { type: 'system', subtype: 'task_started', task_id: 'shell', tool_use_id: 'call_shell', task_type: 'shell' };
      yield { type: 'result', subtype: 'success', is_error: false, result: 'done' };
      yield { type: 'assistant', message: { content: [{ type: 'text', text: '不应再消费' }] } };
    } finally {
      iteratorClosed = true;
    }
  }

  await consumeOneShotMessages(messages(), (event) => emitted.push(event));
  assert.deepEqual(emitted.map((event) => event.type), ['system', 'result']);
  assert.equal(iteratorClosed, true);
});

test('一次性执行等待真实 Agent，归零后的最终 result 才停止', async () => {
  const emitted = [];
  async function* messages() {
    yield {
      type: 'system', subtype: 'task_started', task_id: 'agent',
      tool_use_id: 'call_agent', task_type: 'local_agent', subagent_type: 'analyst',
    };
    yield { type: 'result', subtype: 'success', is_error: false, result: 'waiting' };
    yield { type: 'system', subtype: 'task_notification', task_id: 'agent', tool_use_id: 'call_agent', status: 'completed' };
    yield { type: 'result', subtype: 'success', is_error: false, result: 'final' };
    yield { type: 'assistant', message: { content: [{ type: 'text', text: '不应再消费' }] } };
  }

  const terminal = await consumeOneShotMessages(messages(), (event) => emitted.push(event));
  assert.deepEqual(emitted.map((event) => event.type), ['system', 'result', 'system', 'result']);
  assert.equal(terminal.result, 'final');
});

test('一次性执行遇到错误 result 时不再等待残留 Agent', async () => {
  const emitted = [];
  let iteratorClosed = false;
  async function* messages() {
    try {
      yield {
        type: 'system', subtype: 'task_started', task_id: 'agent-error',
        tool_use_id: 'call_agent_error', task_type: 'local_agent', subagent_type: 'analyst',
      };
      yield { type: 'result', subtype: 'error_during_execution', is_error: true };
      yield { type: 'system', subtype: 'task_notification', task_id: 'agent-error', status: 'completed' };
    } finally {
      iteratorClosed = true;
    }
  }

  await consumeOneShotMessages(messages(), (event) => emitted.push(event));
  assert.deepEqual(emitted.map((event) => event.type), ['system', 'result']);
  assert.equal(iteratorClosed, true);
});

test('一次性执行等待 SDK 明确报告的排队轮次', async () => {
  const emitted = [];
  async function* messages() {
    yield { type: 'result', subtype: 'success', is_error: false, result: 'first', queued_turn_count: 1 };
    yield { type: 'assistant', user_message_uuid: 'queued-turn', message: { content: [{ type: 'text', text: 'next' }] } };
    yield { type: 'result', subtype: 'success', is_error: false, result: 'second', queued_turn_count: 0 };
  }

  const terminal = await consumeOneShotMessages(messages(), (event) => emitted.push(event));
  assert.deepEqual(emitted.map((event) => event.type), ['result', 'assistant', 'result']);
  assert.equal(terminal.result, 'second');
});

test('一次性执行按最终 result 语义判错，不能被正常退出掩盖', () => {
  assert.equal(oneShotTerminalError({ type: 'result', subtype: 'success', is_error: false }), null);
  assert.equal(
    oneShotTerminalError({
      type: 'result', subtype: 'error_during_execution', is_error: true, result: 'tool failed',
    }),
    'tool failed',
  );
  assert.equal(oneShotTerminalError(null), 'Claude 未返回最终结果');
});

test('一次性成功执行保留工具拒绝记录且转发前移除工具输入', async () => {
  const secretInput = { document_id: 'sensitive-document', token: 'must-not-persist' };
  const raw = {
    type: 'result', subtype: 'success', is_error: false, result: '已完成可执行的检查并说明限制',
    permission_denials: [
      { tool_name: 'mcp__feishu__doc_read', tool_use_id: 'tool-1', tool_input: secretInput },
      { tool_name: 'Bash', tool_use_id: 'tool-2', tool_input: { command: 'private command' } },
    ],
  };
  const emitted = [];
  async function* messages() { yield raw; }

  const terminal = await consumeOneShotMessages(messages(), (event) => emitted.push(event));

  assert.strictEqual(terminal, raw, '终态判定应继续使用 SDK 原始权威结果');
  assert.equal(oneShotTerminalError(terminal), null);
  assert.deepEqual(emitted[0].permission_denials, [
    { tool_name: 'mcp__feishu__doc_read' },
    { tool_name: 'Bash' },
  ]);
  const persisted = JSON.stringify(emitted[0]);
  assert.doesNotMatch(persisted, /sensitive-document|must-not-persist|private command|tool_input|tool_use_id/);
});

test('成功阶段结果含工具拒绝时等待已运行 Agent，不重发被拒操作', async () => {
  const emitted = [];
  let iteratorClosed = false;
  async function* messages() {
    try {
      yield {
        type: 'system', subtype: 'task_started', task_id: 'agent-denied',
        tool_use_id: 'call_denied', task_type: 'local_agent', subagent_type: 'analyst',
      };
      yield {
        type: 'result', subtype: 'success', is_error: false,
        permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'private command' } }],
      };
      yield { type: 'system', subtype: 'task_notification', task_id: 'agent-denied', tool_use_id: 'call_denied', status: 'completed' };
      yield { type: 'result', subtype: 'success', is_error: false, result: '最终结论', permission_denials: [{ tool_name: 'Bash' }] };
    } finally {
      iteratorClosed = true;
    }
  }

  const terminal = await consumeOneShotMessages(messages(), (event) => emitted.push(event));

  assert.equal(oneShotTerminalError(terminal), null);
  assert.equal(terminal.result, '最终结论');
  assert.deepEqual(emitted.map((event) => event.type), ['system', 'result', 'system', 'result']);
  assert.equal(iteratorClosed, true);
  assert.doesNotMatch(JSON.stringify(emitted), /private command|tool_input/);
});

test('工具拒绝不改变空正文成功结果，真实异常仍保留原始故障而非拒绝摘要', () => {
  const base = { type: 'result', subtype: 'success', is_error: false, result: '', permission_denials: [{ tool_name: 'PowerShell' }] };
  assert.equal(oneShotTerminalError(base), null);
  assert.equal(oneShotTerminalError({ ...base, is_error: true, errors: ['provider disconnected'] }), 'provider disconnected');
  assert.equal(oneShotTerminalError({ ...base, subtype: 'error_during_execution', result: 'native failure' }), 'native failure');
  assert.equal(oneShotTerminalError({ ...base, terminal_reason: 'aborted_tools' }), 'Claude 执行已中止');
});

test('成功含拒绝的排队阶段不能提前结束一次性消费', async () => {
  const emitted = [];
  const denial = { permission_denials: [{ tool_name: 'PowerShell', tool_input: { command: 'private command' } }] };
  async function* messages() {
    yield { type: 'result', subtype: 'success', is_error: false, queued_turn_count: 1, result: 'first', ...denial };
    yield { type: 'result', subtype: 'success', is_error: false, queued_turn_count: 0, result: 'final', ...denial };
  }
  const terminal = await consumeOneShotMessages(messages(), event => emitted.push(event));
  assert.equal(emitted.length, 2); assert.equal(terminal.result, 'final');
  assert.equal(oneShotTerminalError(terminal), null);
  assert.doesNotMatch(JSON.stringify(emitted), /private command|tool_input/);
});

test('常驻会话共用权限拒绝脱敏边界', () => {
  const sanitized = sanitizeResultPermissionDenials({
    type: 'result', subtype: 'success',
    permission_denials: [{
      tool_name: 'PowerShell', tool_use_id: 'private-id',
      tool_input: { command: 'private command' },
    }],
  });

  assert.deepEqual(sanitized.permission_denials, [{ tool_name: 'PowerShell' }]);
  assert.doesNotMatch(JSON.stringify(sanitized), /private-id|private command|tool_input|tool_use_id/);
});

test('一次性恢复忽略无 UUID 的零轮后台通知结果，等待真正用户结果', async () => {
  const emitted = [];
  async function* messages() {
    yield { type: 'system', subtype: 'task_notification', task_id: 'old-shell', status: 'stopped' };
    yield {
      type: 'result', subtype: 'success', is_error: false, result: '',
      num_turns: 0, duration_api_ms: 0, queued_turn_count: 0,
      origin: { kind: 'task-notification' },
    };
    yield {
      type: 'stream_event', user_message_uuid: 'new-user',
      event: { type: 'message_start', message: { id: 'actual-message' } },
    };
    yield { type: 'assistant', message: { content: [{ type: 'text', text: 'actual final' }] } };
    yield { type: 'result', subtype: 'success', is_error: false, user_message_uuid: 'new-user', result: 'actual final' };
  }
  const terminal = await consumeOneShotMessages(messages(), (event) => emitted.push(event), { userMessageId: 'new-user' });
  assert.equal(terminal.result, 'actual final');
  assert.equal(emitted.some((event) => event.subtype === 'task_notification'), false);
  assert.equal(emitted.filter((event) => event.type === 'result').length, 1);
});

test('无router的一次性任务不在批量后台完成的空回执处截断后续总结', async () => {
  const emitted = [];
  let closed = false;
  const receipt = { type: 'result', subtype: 'success', is_error: false,
    origin: { kind: 'task-notification' }, num_turns: 0, result: '',
    duration_api_ms: 1700, queued_turn_count: 0, result_index: 2 };
  const final = { ...receipt, num_turns: 1, result: 'shared model call final answer', result_index: 3 };
  async function* messages() {
    try {
      for (const index of [1, 2]) yield { type: 'system', subtype: 'task_started',
        task_id: `batch-${index}`, tool_use_id: `call-${index}`, task_type: 'local_agent' };
      yield { type: 'result', subtype: 'success', result: 'agents running', queued_turn_count: 0 };
      for (const index of [1, 2]) yield { type: 'system', subtype: 'task_notification', task_id: `batch-${index}`, status: 'completed' };
      yield receipt;
      yield { type: 'assistant', message: { content: [{ type: 'text', text: final.result }] } };
      yield final;
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'must not consume after final' }] } };
    } finally { closed = true; }
  }
  assert.strictEqual(await consumeOneShotMessages(messages(), event => emitted.push(event)), final);
  assert.equal(closed, true);
  assert.equal(emitted.some(event => event.result_index === 2), true, 'one-shot observers still see the intermediate receipt');
  assert.equal(emitted.at(-1).result, final.result);
  assert.equal(emitted.length, 8);
});

test('零轮空正文成功和本地命令正常结束，后台来源的错误和取消也不会被吞掉', async () => {
  const base = { type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 0, duration_api_ms: 1900 };
  for (const extra of [{}, { local_command: 'clear' },
    { origin: { kind: 'task-notification' }, local_command: 'clear' },
    { origin: { kind: 'task-notification' }, subtype: 'error_during_execution', is_error: true },
    { origin: { kind: 'task-notification' }, terminal_reason: 'aborted_streaming' }]) {
    const terminal = { ...base, ...extra }; const emitted = [];
    async function* messages() { yield terminal; yield { type: 'assistant', message: { content: [] } }; }
    assert.strictEqual(await consumeOneShotMessages(messages(), event => emitted.push(event)), terminal);
    assert.equal(emitted.length, 1, JSON.stringify(extra));
  }
});

test('one-shot publication drops old run completions and waits for the current agent generation', async () => {
  const emitted = [];
  async function* messages() {
    yield { type: 'assistant', user_message_uuid: 'main', message: { content: [{ type: 'text', text: 'Starting work' }] } };
    for (const run_id of ['001', '002']) yield { type: 'system', subtype: 'task_started', task_id: 'agent', run_id, task_type: 'local_agent' };
    yield { type: 'system', subtype: 'task_notification', task_id: 'agent', run_id: '001', status: 'failed', summary: 'Old run failed' };
    yield { type: 'result', subtype: 'success', is_error: false, result: 'Waiting for current run' };
    yield { type: 'system', subtype: 'task_notification', task_id: 'agent', run_id: '002', status: 'completed' };
    yield { type: 'result', subtype: 'success', is_error: false, result: 'Current run delivered' };
  }
  const result = await consumeOneShotMessages(messages(), event => emitted.push(event), { userMessageId: 'main' });
  assert.equal(result.result, 'Current run delivered');
  assert.equal(emitted.some(event => event.subtype === 'task_notification' && event.run_id === '001'), false);
  assert.equal(emitted.filter(event => event.type === 'result').length, 2);
});

test('one-shot waits for a fast owned background Agent summary and then drains its write warning', async () => {
  const emitted = [];
  const start = { type: 'system', subtype: 'task_started', task_id: 'review', run_id: '01',
    tool_use_id: 'review-call', task_type: 'local_agent', is_backgrounded: true };
  const result = { type: 'result', subtype: 'success', num_turns: 1, result: 'Review submitted.', session_id: 'main' };
  const summary = { ...result, result: 'Review complete.', origin: { kind: 'task-notification', producer: 'session-task', runId: '01' } };
  const warning = { type: 'system', subtype: 'session_writes_lost', session_id: 'main', error_code: 'ENOSPC', lost: ['transcript'] };
  const terminal = await consumeOneShotMessages([
    { type: 'assistant', user_message_uuid: 'user', message: { content: [{ type: 'tool_use', name: 'Agent', id: 'review-call' }] } },
    start, { ...start, subtype: 'task_notification', status: 'completed' },
    { ...result, user_message_uuid: 'user' }, summary, warning,
  ], event => emitted.push(event), { userMessageId: 'user' });
  assert.equal(terminal, summary);
  assert.equal(emitted.at(-1), warning);
});

test('one-shot preserves its result while draining only its own root session write warning', async () => {
  const result = { type: 'result', subtype: 'success', result: 'delivered', session_id: 'real' };
  const warning = { type: 'system', subtype: 'session_writes_lost', session_id: 'real', error_code: 'ENOSPC', lost: ['transcript'] };
  const events = [];
  const terminal = await consumeOneShotMessages([result, { type: 'assistant' }, { ...warning, session_id: 'foreign' },
    { ...warning, agent_id: 'child' }, warning, warning], event => events.push(event));
  assert.equal(terminal, result);
  assert.deepEqual(events, [result, warning]);
});

test('one-shot finishes on deadline when a background child holds the SDK stream open', { timeout: 2000 }, async () => {
  let release, cleaned = false;
  const gate = new Promise(resolve => { release = resolve; });
  const result = { type: 'result', subtype: 'success', result: 'done', session_id: 'real' };
  async function* blocked() {
    try { yield result; await gate; yield { type: 'assistant' }; }
    finally { cleaned = true; }
  }
  const emitted = [];
  try {
    assert.equal(await consumeOneShotMessages(blocked(), event => emitted.push(event), { exitGraceMs: 15 }), result);
    assert.deepEqual(emitted, [result]);
  } finally { release(); }
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(cleaned);
});

test('a remaining background shell closes the one-shot query before it can request another turn', async () => {
  const result = { type: 'result', subtype: 'success', result: 'done', session_id: 'sdk-session' };
  let readAfterResult = false;
  async function* backgroundShell() {
    yield { type: 'system', subtype: 'task_started', task_id: 'sleep', task_type: 'local_bash', is_backgrounded: true };
    yield result;
    readAfterResult = true;
    yield { type: 'system', subtype: 'task_notification', task_id: 'sleep', status: 'completed' };
  }
  const emitted = [];
  assert.equal(await consumeOneShotMessages(backgroundShell(), event => emitted.push(event)), result);
  assert.equal(readAfterResult, false);
  assert.equal(emitted.length, 2);
});

test('stops only live local commands proven by this input before draining the CLI exit warning', async () => {
  const id = 'our-session', input = 'our-input';
  const result = { type: 'result', subtype: 'success', session_id: id, result: 'finished' };
  const warning = { type: 'system', subtype: 'session_writes_lost', session_id: id, error_code: 'ENOSPC', lost: ['transcript'] };
  const calls = ['a', 'b'].map(key => ({ type: 'tool_use', name: 'Bash', id: 'call-' + key, input: {} }));
  const assistant = { type: 'assistant', user_message_uuid: input, session_id: id, message: { content: calls } };
  const tasks = calls.map((call, index) => ({ task_type: 'local_bash', task_id: 'task-' + index, tool_use_id: call.id }));
  const snapshot = entries => ({ type: 'system', subtype: 'background_tasks_changed', tasks: entries, session_id: id });
  const pending = [], emitted = [];
  const stopTask = taskId => new Promise(resolve => {
    pending.push({ resolve, taskId });
    if (pending.length === 2) pending.forEach(item => item.resolve());
  });
  assert.equal(await consumeOneShotMessages([assistant, snapshot(tasks), result, warning], event => emitted.push(event),
    { userMessageId: input, stopTask, exitGraceMs: 200 }), result);
  assert.deepEqual(pending.map(item => item.taskId), ['task-0', 'task-1']);
  assert.deepEqual(emitted.slice(-2), [result, warning]);

  for (const unowned of [
    { task_id: 'other-client', tool_use_id: 'different-tool', task_type: 'local_bash' },
    { task_id: 'unknown', tool_use_id: calls[0].id, task_type: 'remote_agent_process' },
    { task_id: 'unlinked', task_type: 'local_monitor' },
  ]) {
    const seen = [], stopped = [];
    await consumeOneShotMessages([assistant, snapshot([...tasks, unowned]), result, warning], event => seen.push(event),
      { userMessageId: input, stopTask: taskId => stopped.push(taskId) });
    assert.deepEqual(stopped, [], 'a mixed or unowned snapshot must never be stopped through SDK control');
    assert.equal(seen.at(-1), result);
  }

  for (const failure of ['throw', 'timeout', 'cancel']) {
    const abort = new AbortController(), stopped = [], seen = [];
    await consumeOneShotMessages([assistant, snapshot(tasks), result, warning], event => seen.push(event), {
      userMessageId: input, signal: abort.signal, exitGraceMs: 20,
      stopTask(taskId) {
        stopped.push(taskId);
        if (failure === 'throw') throw Error('no longer running');
        if (failure === 'cancel') queueMicrotask(() => abort.abort());
        return new Promise(() => {});
      },
    });
    assert.equal(seen.at(-1), result);
    assert.deepEqual(stopped, ['task-0', 'task-1']);
  }
});
