'use strict';

// Real SDK and commands, deterministic loopback model, one user send per case.
// Use the same event dispatch and Stop paths as the interactive window.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createLiveSession } = require('../src/main/sdk/claude-sdk');
const { liveRun } = require('./helpers/live-turn-runtime.cjs');
const { startConsoleWindowWatch } = require('./helpers/windows-console-watch.cjs');

const windows = process.platform === 'win32';
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-owned-commands-'));
const reportDir = path.join(__dirname, '../.codex-tmp/owned-command-validation');
const report = { sdk: require('../node_modules/@anthropic-ai/claude-agent-sdk/package.json').version,
  platform: process.platform, cases: [] };
let active;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(state, predicate, label) {
  const end = Date.now() + 40000;
  while (!predicate()) {
    if (state.error) throw state.error;
    if (state.exit) throw Error(label + ': SDK already exited');
    if (Date.now() >= end) throw Error('Timed out: ' + label);
    await sleep(25);
  }
  if (state.error) throw state.error;
}

function shell(id, command, runInBackground = false) {
  return { type: 'tool_use', name: 'Bash', id,
    input: { command, run_in_background: runInBackground, description: id } };
}

function monitor(id, timeoutMs = 25000) {
  return { type: 'tool_use', name: 'Monitor', id,
    input: { command: 'sh watch.sh', timeout_ms: timeoutMs, description: id } };
}

function reply(state, messages) {
  const previousAnswer = messages.findLastIndex(message => message.role === 'assistant');
  const input = JSON.stringify(messages.slice(previousAnswer + 1).map(message => message.content));
  if (!state.started) {
    state.started = true;
    if (state.name === 'expiry') return monitor('short-monitor', 2000);
    if (state.name === 'taskstop' || state.name === 'hoststop') return shell('haltable-worker', 'sh hold.sh', true);
    return state.name === 'miracle' ? shell('batch-authorization', 'node batch.cjs', true) : monitor('build-monitor');
  }
  if (state.name === 'miracle' && !state.monitorStarted) {
    state.monitorStarted = true;
    return monitor('batch-monitor');
  }
  if (state.name === 'taskstop') {
    if (!state.monitorStarted) {
      state.monitorStarted = true;
      return monitor('sibling-monitor');
    }
    if (!state.stopIssued) {
      assert.ok(state.proof.mainTaskId, 'the SDK must identify the command before TaskStop');
      state.stopIssued = true;
      return { type: 'tool_use', name: 'TaskStop', id: 'stop-one', input: { task_id: state.proof.mainTaskId } };
    }
  }
  if (state.verifying && fs.existsSync(path.join(state.cwd, 'report.txt'))) {
    return { type: 'text', text: 'FINAL_REPORT_WRITTEN' };
  }
  if (state.name === 'expiry' && input.includes('[Monitor expired')) return { type: 'text', text: 'EXPIRY_ACKNOWLEDGED' };
  if (state.name === 'hoststop') return { type: 'text', text: 'WORKER_DISPATCHED' };
  const finishedNotice = /FINISHED_TAG|<status>completed|completed \(exit code 0\)/.test(input);
  if (!state.verifying && state.released && finishedNotice && fs.existsSync(path.join(state.cwd, 'worker.done'))) {
    state.verifying = true;
    return shell('verify-and-report', 'sh verify.sh');
  }
  return { type: 'text', text: 'WAITING_FOR_OWNED_JOB' };
}

function respond(res, body, block) {
  const tool = block.type === 'tool_use';
  const stop = tool ? 'tool_use' : 'end_turn';
  const message = { id: 'msg_' + crypto.randomUUID(), type: 'message', role: 'assistant', model: body.model,
    content: [block], stop_reason: stop, stop_sequence: null, usage: { input_tokens: 32, output_tokens: 10 } };
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(message));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const emit = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
  emit('message_start', { message: { ...message, content: [], stop_reason: null } });
  emit('content_block_start', { index: 0, content_block: tool ? { ...block, input: {} } : { type: 'text', text: '' } });
  emit('content_block_delta', { index: 0, delta: tool
    ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } });
  emit('content_block_stop', { index: 0 });
  emit('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 10 } });
  emit('message_stop', {});
  res.end();
}

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', data => { raw += data; });
  req.on('end', () => {
    try {
      if (req.url.includes('/count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end('{"input_tokens":32}');
      }
      if (!req.url.includes('/messages')) { res.writeHead(404); return res.end('{}'); }
      const body = JSON.parse(raw);
      const fixtureRequest = JSON.stringify(body.messages).includes('TEST_OWNED_COMMAND_');
      if (windows && active.name === 'miracle' && fixtureRequest && !active.started) {
        const contents = [body.system, ...body.messages.map(message => message.content)].flat();
        const hasGuidance = contents.some(block => {
          const text = typeof block === 'string' ? block : block?.text;
          return text && text.includes('[Relay Windows 长任务]') && text.includes('run_in_background')
            && text.includes('Monitor') && text.includes('WMI');
        });
        active.proof.windowsInstructionsReceived = hasGuidance;
        if (active.sessionId) active.proof.legacyHistoryReceived = contents.some(block =>
          (typeof block === 'string' ? block : block?.text || '').includes('LEGACY_MIRACLE_REPLY'));
      }
      respond(res, body, fixtureRequest ? reply(active, body.messages) : { type: 'text', text: 'Fixture metadata' });
    } catch (error) { active.error = error; res.destroy(); }
  });
});

function setupWorkspace(state) {
  fs.mkdirSync(state.config, { recursive: true });
  fs.mkdirSync(state.cwd);
  fs.writeFileSync(path.join(state.config, 'settings.json'), '{}');
  const write = (name, data) => fs.writeFileSync(path.join(state.cwd, name), data);
  write('fixture-open', '');
  // A file gate makes the first successful SDK result happen while the job is still running.
  const waitFor = file => [
    'i=0', 'while [ -f fixture-open ] && [ ! -f ' + file + ' ] && [ "$i" -lt 350 ]; do sleep 0.1; i=$((i+1)); done',
    '[ -f fixture-open ] && [ -f ' + file + ' ] || exit 2', '',
  ].join('\n');
  if (state.name === 'expiry') {
    write('watch.sh', waitFor('release'));
    return;
  }
  if (state.name === 'taskstop' || state.name === 'hoststop') {
    write('hold.sh', waitFor('unreleased'));
    write('watch.sh', waitFor('release') + 'echo verified-binary > worker.done\necho SIBLING_FINISHED_TAG\n');
    write('verify.sh', 'cat worker.done > report.txt\n');
    return;
  }
  if (state.name === 'miracle') {
    write('batch.cjs', `const fs = require('node:fs');
const { spawn } = require('node:child_process');
const worker = spawn(process.execPath, ['fixture-fetch.cjs'], { shell: false, windowsHide: true, stdio: 'pipe' });
fs.writeFileSync('worker-pids.json', JSON.stringify({ main: process.pid, fetch: worker.pid }));
worker.once('exit', code => {
  if (code === 0) fs.writeFileSync('worker.done', 'authorized A\\nauthorized B\\n');
  else process.exitCode = 1;
});
`);
    write('fixture-fetch.cjs', `const fs = require('node:fs');
let ticks = 0;
function tick() {
  if (!fs.existsSync('fixture-open') || ticks >= 350) { process.exitCode = 2; return; }
  fs.appendFileSync('batch.progress', String(++ticks) + '\\n');
  if (!fs.existsSync('release')) setTimeout(tick, 100);
}
tick();
`);
    write('watch.sh', waitFor('batch.progress') + "printf 'MIRACLE_PROGRESS '; head -n 1 batch.progress\n"
      + waitFor('worker.done') + 'echo MIRACLE_FINISHED_TAG\n');
    write('verify.sh', "grep -q 'authorized B' worker.done && echo NEXT_PHASE_READY > report.txt\n");
    return;
  }
  if (windows) {
    const compiler = path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe').replaceAll('\\', '/');
    write('build.cs', 'class Fixture { static void Main() { System.Console.WriteLine("verified-binary"); } }\n');
    write('watch.sh', 'echo BUILD_STARTED\n' + waitFor('release') + 'MSYS2_ARG_CONV_EXCL="*" "' + compiler
      + '" /nologo /out:built.exe build.cs && echo BUILD_EXIT_0 > worker.done && echo REIFY_FINISHED_TAG\n');
    write('verify.sh', './built.exe > report.txt\n');
  } else {
    write('build.c', '#include <stdio.h>\nint main(void) { puts("verified-binary"); return 0; }\n');
    write('watch.sh', 'echo BUILD_STARTED\n' + waitFor('release')
      + 'cc build.c -o built && echo BUILD_EXIT_0 > worker.done && echo REIFY_FINISHED_TAG\n');
    write('verify.sh', './built > report.txt\n');
  }
}

function processIsRunning(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

function seedLegacySession(state) {
  // The old transcript has a completed turn and no host guidance. The real SDK
  // must load it and send the new instructions on its first post-upgrade turn.
  const sessionId = crypto.randomUUID();
  const projectDir = path.join(state.config, 'projects', fs.realpathSync(state.cwd).replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(projectDir, { recursive: true });
  const baseEntry = { sessionId, cwd: state.cwd, version: '2.1.326', isSidechain: false, timestamp: new Date().toISOString() };
  const user = { ...baseEntry, uuid: crypto.randomUUID(), parentUuid: null, type: 'user', userType: 'external',
    message: { role: 'user', content: 'LEGACY_MIRACLE_REQUEST' } };
  const answer = { ...baseEntry, uuid: crypto.randomUUID(), parentUuid: user.uuid, type: 'assistant', message: {
    id: 'msg_' + crypto.randomUUID(), type: 'message', role: 'assistant', model: 'fixture-owned',
    content: [{ type: 'text', text: 'LEGACY_MIRACLE_REPLY' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 5 },
  } };
  fs.writeFileSync(path.join(projectDir, sessionId + '.jsonl'), [user, answer].map(entry => JSON.stringify(entry)).join('\n') + '\n');
  return sessionId;
}

async function run(name, stop) {
  const label = name + (stop ? '-stop' : '-finish');
  const dir = path.join(base, label);
  const state = active = { name, cwd: path.join(dir, 'workspace'), config: path.join(dir, 'config') };
  const proof = { label, userSends: 0, results: [], notifications: [], sdkInterrupts: 0, stoppedIds: [], passed: false };
  state.proof = proof;
  report.cases.push(proof);
  setupWorkspace(state);
  if (windows && name === 'miracle' && stop) state.sessionId = seedLegacySession(state);
  const jobId = crypto.randomUUID();
  let child;
  const host = liveRun(jobId, { nativeClose: () => child.kill() });
  host.sess.launchSpec.cwd = host.sess.launchSpec.runtimeCwd = state.cwd;
  const env = { CLAUDE_CONFIG_DIR: state.config, ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + server.address().port,
    ANTHROPIC_API_KEY: 'synthetic-owned-key', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_MODEL: 'fixture-owned',
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'fixture-owned', ANTHROPIC_DEFAULT_SONNET_MODEL: 'fixture-owned',
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'fixture-owned', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '512', HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '',
    http_proxy: '', https_proxy: '', all_proxy: '', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
  if (windows) env.CLAUDE_CODE_GIT_BASH_PATH = path.join(process.env.ProgramFiles, 'Git/bin/bash.exe');
  const allowed = ['node batch.cjs', 'sh watch.sh', 'sh verify.sh'];
  if (name === 'taskstop' || name === 'hoststop') allowed.push('sh hold.sh');
  const watch = windows && name === 'miracle' ? await startConsoleWindowWatch(dir) : null;
  try {
    child = createLiveSession({ cwd: state.cwd, sessionId: state.sessionId, model: 'fixture-owned',
      tools: name === 'taskstop' ? ['Bash', 'Monitor', 'TaskStop'] : ['Bash', 'Monitor'],
      onPromptSubmit: input => host.sess.turnRouter.ownedCommands.observeSubmittedPrompt(input),
      runtimeEnv: env, perTaskStopAffordance: true, mcpServers: {},
      runtimePolicy: { settingSources: ['user'], options: { strictMcpConfig: true, mcpServers: {}, maxTurns: 20 } },
      canUseTool: async (tool, input) => (['Bash', 'Monitor'].includes(tool) && allowed.includes(input.command)
        || tool === 'TaskStop' && name === 'taskstop' && proof.mainTaskId && input.task_id === proof.mainTaskId)
        ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'Fixture commands only' },
      onMessage(event) {
        if (event.type === 'result') proof.results.push({ text: event.result, turns: event.num_turns, origin: event.origin });
        if (event.subtype === 'task_notification') proof.notifications.push({ task: event.task_id, status: event.status });
        if (event.type === 'user' && Array.isArray(event.message?.content)) {
          const block = event.message.content.find(block => block.type === 'tool_result');
          const tool = block?.tool_use_id;
          if (['batch-authorization', 'haltable-worker'].includes(tool)) proof.mainTaskId = event.tool_use_result?.backgroundTaskId || proof.mainTaskId;
          if (['batch-monitor', 'sibling-monitor'].includes(tool)) proof.monitorTaskId = event.tool_use_result?.taskId || proof.monitorTaskId;
          if (tool === 'stop-one' && !block.is_error) proof.inlineStopId = event.tool_use_result?.task_id;
        }
        try { host.ingest(event); } catch (error) { state.error = error; }
      },
      onExit(code, error) {
        state.exit = true;
        try { host.exit(code, error); } catch (err) { state.error = err; }
      },
    });
    host.sess.child = child;
    const push = child.push.bind(child);
    child.push = (...args) => { proof.userSends++; return push(...args); };
    const nativeInterrupt = child.interrupt.bind(child);
    child.interrupt = (...args) => { proof.sdkInterrupts++; return nativeInterrupt(...args); };
    const nativeStopTask = child.stopTask.bind(child);
    child.stopTask = async id => {
      const receipt = await nativeStopTask(id);
      proof.stoppedIds.push(id);
      return receipt;
    };
    assert.ok(child.push('TEST_OWNED_COMMAND_' + label, { uuid: jobId }));
    const staged = name === 'hoststop' ? 'WORKER_DISPATCHED' : 'WAITING_FOR_OWNED_JOB';
    await until(state, () => proof.results.some(e => e.text === staged), label + ': staged result');
    assert.equal(host.sess.busy, true, 'staged result must keep the original turn');
    assert.ok(!host.events.some(e => e.type === 'job-done'), 'premature job-done');
    if (name === 'taskstop') {
      assert.ok(proof.mainTaskId && proof.monitorTaskId);
      assert.equal(proof.inlineStopId, proof.mainTaskId);
      assert.equal(host.sess.turnRouter.ownedCommands.size, 1, 'only the sibling monitor remains pending');
      assert.deepEqual(host.sess.turnRouter.ownedCommands.activeTaskIds(), [proof.monitorTaskId]);
    }
    if (name === 'miracle') {
      const pidPath = path.join(state.cwd, 'worker-pids.json');
      const progress = path.join(state.cwd, 'batch.progress');
      await until(state, () => fs.existsSync(pidPath) && fs.existsSync(progress) && fs.statSync(progress).size >= 4,
        label + ': real worker and helper both running');
      proof.workerPids = JSON.parse(fs.readFileSync(pidPath, 'utf8'));
      assert.ok(proof.mainTaskId && proof.monitorTaskId && proof.mainTaskId !== proof.monitorTaskId,
        'both the main worker and its separate progress monitor must be registered with the SDK');
      for (const pid of Object.values(proof.workerPids)) {
        assert.ok(Number.isInteger(pid) && pid > 0 && processIsRunning(pid));
      }
      if (windows) assert.ok(proof.windowsInstructionsReceived, 'first model request must contain the Windows SDK/Monitor guidance');
      if (state.sessionId) assert.ok(proof.legacyHistoryReceived, 'the resumed request must contain the pre-upgrade assistant turn');
    }
    const gate = path.join(state.cwd, 'release');
    if (stop) {
      proof.stop = await host.interrupt();
      assert.ok(proof.stop.settled && proof.stop.aborted, JSON.stringify(proof.stop));
      assert.equal(proof.sdkInterrupts, 1, 'must interrupt the running SDK');
      assert.equal(new Set(proof.stoppedIds).size, name === 'miracle' ? 2 : 1, 'must stop every owned SDK task');
      if (name === 'miracle') {
        assert.deepEqual([...proof.stoppedIds].sort(), [proof.mainTaskId, proof.monitorTaskId].sort());
        const deadline = Date.now() + 2000;
        const alive = () => Object.values(proof.workerPids).some(processIsRunning);
        while (alive() && Date.now() < deadline) await sleep(25);
        assert.equal(alive(), false, 'main and helper PIDs must exit while their release gate is still closed');
        proof.mainAndFetchProcessesExited = true;
      }
      fs.writeFileSync(gate, 'release only after Stop returns');
      // A leaked worker polling every 100ms would now create its completion marker.
      await sleep(1100);
      assert.equal(fs.existsSync(path.join(state.cwd, 'worker.done')), false, 'stopped command survived');
      assert.equal(state.verifying, undefined, 'canceled turn started the next phase');
      assert.equal(fs.existsSync(path.join(state.cwd, 'report.txt')), false);
    } else if (name === 'hoststop') {
      assert.ok(proof.mainTaskId);
      const receipt = await host.stopTask(proof.mainTaskId);
      assert.equal(receipt.ok, true);
      await until(state, () => host.events.some(e => e.type === 'job-done'), 'individual shell stop');
      assert.ok(proof.notifications.some(e => e.task === proof.mainTaskId && e.status === 'stopped'));
      assert.equal(proof.sdkInterrupts, 0);
    } else if (name === 'expiry') {
      await until(state, () => host.events.some(e => e.type === 'job-done'), 'expired Monitor follow-up');
      assert.ok(proof.notifications.some(e => e.status === 'stopped'));
      assert.equal(proof.results.at(-1).origin.kind, 'task-notification');
    } else {
      state.released = true;
      fs.writeFileSync(gate, 'release after staged result');
      await until(state, () => host.events.some(e => e.type === 'job-done'), label + ': final result');
      const follow = host.events.find(e => e.type === 'assistant' && e.message.content.some(b => b.id === 'verify-and-report'));
      assert.equal(follow?.jobId, jobId, 'follow-up tool belongs to original turn');
      proof.artifact = fs.readFileSync(path.join(state.cwd, 'report.txt'), 'utf8').trim();
      assert.equal(proof.artifact, name === 'miracle' ? 'NEXT_PHASE_READY' : 'verified-binary');
    }
    if (state.error) throw state.error;
    const done = host.events.filter(e => e.type === 'job-done');
    assert.equal(done.length, 1);
    assert.equal(done[0].jobId, jobId);
    if (stop) assert.equal(done[0].aborted, true, 'user Stop must complete as canceled');
    else {
      const finalText = { expiry: 'EXPIRY_ACKNOWLEDGED', hoststop: staged }[name] || 'FINAL_REPORT_WRITTEN';
      assert.equal(done[0].finalResult.result, finalText);
    }
    if (name === 'miracle') {
      const terminalStatus = stop ? 'stopped' : 'completed';
      for (const id of [proof.mainTaskId, proof.monitorTaskId]) {
        assert.ok(proof.notifications.some(event => event.task === id && event.status === terminalStatus),
          'SDK must confirm ' + terminalStatus + ' for each owned task');
      }
    }
    proof.finalState = stop ? 'canceled' : 'completed';
    assert.equal(host.sess.busy, false);
    assert.equal(proof.userSends, 1, 'no manual or synthetic continue');
  } finally {
    // A failed assertion can happen before the host has had a chance to stop the
    // tasks. Removing this gate makes both fixture shell loops exit by themselves.
    try {
      fs.rmSync(path.join(state.cwd, 'fixture-open'), { force: true });
      if (child) await child.kill();
    } finally {
      if (watch) {
        proof.windows = await watch.finish();
        assert.deepEqual(proof.windows.events, [], 'no Windows console or Terminal window may appear during the job');
      }
    }
  }
  proof.passed = true;
  console.log('passed', label);
}

(async () => {
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    for (const name of ['miracle', 'reify']) {
      await run(name, false);
      await run(name, true);
    }
    await run('expiry', false);
    await run('taskstop', false);
    await run('hoststop', false);
  } catch (error) {
    report.error = String(error.stack || error);
    console.error(report.error);
    process.exitCode = 1;
  } finally {
    server.closeAllConnections();
    server.close();
    fs.mkdirSync(reportDir, { recursive: true });
    fs.writeFileSync(path.join(reportDir, 'acceptance-' + process.platform + '.json'), JSON.stringify(report, null, 2));
    fs.rmSync(base, { recursive: true, force: true });
  }
})();
