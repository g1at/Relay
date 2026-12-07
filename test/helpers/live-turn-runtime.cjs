'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { LiveTurnRouter } = require('../../src/main/live/live-turn-router');
const { LiveTurnControls } = require('../../src/main/live/live-turn-control');
const {
  LiveAsyncAgentTracker, LiveBackgroundTaskTracker, liveResultDisposition,
} = require('../../src/main/live/live-async-agent-tracker');

const source = fs.readFileSync(path.join(__dirname, '../../src/main/bootstrap.js'), 'utf8');
const start = source.indexOf('  const onMessage = (evt) => {', source.indexOf('function spawnLiveSession'));
const stop = source.indexOf('  const onExit = ', start);
const exitStop = source.indexOf('  const canUseTool = ', stop);
const finishStart = source.indexOf('function finishTurn(sess, resultEvt) {');
const finishStop = source.indexOf('// 预启动:', finishStart);
const repairStart = source.indexOf('function orchestrateResultClaimsBackgroundWait(');
const repairStop = source.indexOf('// 起一个常驻会话。', repairStart);
const killSource = source.slice(source.indexOf('function killLiveSession('), source.indexOf('function evictIfNeeded('));

// Exercise the production dispatch, stop and completion paths without Electron
// or persistent user history. Runtime smoke tests can attach a real SDK child.
function liveRun(jobId = 'new-user', { keepAlive = true, orchestrate = false, nativeClose, backgroundTurnHistory, scheduler } = {}) {
  const events = [], pushes = [];
  const sess = {
    convId: 'test-conversation', jobId, busy: true,
    launchSpec: { cwd: '/fixture' }, turnStartedAt: Date.now(),
    onEvent: (event) => events.push(event), keepAliveForAsyncAgents: keepAlive,
    orchestrateMode: orchestrate, orchRepairAttempts: 0,
    child: { push(text, metadata) { pushes.push({ text, metadata }); return true; } },
    asyncAgentTracker: new LiveAsyncAgentTracker(),
    backgroundTaskTracker: new LiveBackgroundTaskTracker(),
    turnRouter: new LiveTurnRouter(), writeLossOwners: new Map(), checkpointRunIds: new Set(),
  };
  sess.turnRouter.begin(jobId);
  const context = { TaskClock: require('../../src/main/tasks/task-clock').TaskClock,
    sess, convId: sess.convId, liveResultDisposition, backgroundTurnHistory,
    ...require('../../src/main/sdk/sdk-session-observer'),
    ...require('../../src/main/sdk/sdk-session-diagnostic-event'),
    observer: new (require('../../src/main/sdk/sdk-session-observer').SdkSessionObserver)(),
    routeTimingHistory: new (require('../../src/main/sdk/sdk-session-observer').RouteTimingHistory)(),
    ...require('../../src/main/sdk/sdk-task-resources'),
    loadConversation: () => null,
    observeSupplement: require('../../src/main/live/live-supplement-input').observeSupplement,
    publishLiveSupplement() {}, settleLiveSupplements() { return []; },
    console: { log() {}, warn() {}, error() {} },
    interactionBroker: { rejectTask() {} }, checkpointManager: null,
    liveTombstones: new Map(), liveSessions: new Map(),
    touchIdleTimer() {}, refreshTrayMenu() {}, crypto: require('node:crypto'),
    setTimeout: scheduler?.setTimeout || (() => ({ unref() {} })),
    clearTimeout: scheduler?.clearTimeout || clearTimeout, snapshotMcpChildren() {},
    killLiveSession() {},
  };
  sess.observer = context.observer;
  context.cancelPendingLiveInput = require('../../src/main/live/live-mcp-dispatch').cancelPendingLiveInput;
  require('./sdk-provenance-fixture')(context);
  if (nativeClose) {
    context.liveSessions.set(sess.convId, sess);
    sess.child.kill = nativeClose;
    sess.child.whenClosed = nativeClose;
  }
  const section = (first, next) => source.slice(source.indexOf(first), source.indexOf(next, source.indexOf(first)));
  const controls = [
    section('function withLiveControlTimeout(', 'async function refreshLivePluginCatalog('),
    section('async function waitForLiveTurnIdle(', 'function settleUnsentLiveTurn('),
  ].join('\n');
  const { withLiveControlTimeout, waitForLiveTurnIdle } = vm.runInNewContext(
    controls + '\n({ withLiveControlTimeout, waitForLiveTurnIdle })', { setTimeout, clearTimeout });
  context.liveTurnControls = new LiveTurnControls({
    cancelPendingInput: context.cancelPendingLiveInput,
    settleUnsent: (...args) => context.settleUnsentLiveTurn(...args),
    withTimeout: withLiveControlTimeout, waitForIdle: waitForLiveTurnIdle,
    killSession: (...args) => context.killLiveSession(...args),
  });
  const dispatch = [
    nativeClose ? killSource : '',
    section('function compactContextUsage(', 'async function readLiveContextUsage('),
    section('function settleUnsentLiveTurn(', '// IPC: 中止任务'),
    source.slice(repairStart, repairStop),
    source.slice(finishStart, finishStop),
    source.slice(start, exitStop),
    'globalThis.ingest = onMessage; globalThis.exit = onExit;',
  ];
  vm.runInNewContext(dispatch.join('\n'), context);
  return { sess, events, pushes, observer: context.observer, ingest: context.ingest, exit: context.exit,
    stopTask: (taskId, timeoutMs) => context.stopOwnedTask({ session: sess, convId: sess.convId, jobId: sess.jobId, taskId, timeoutMs,
      isCurrent: current => current === sess, onConfirmed: context.finishAfterHostCommandStop }),
    interrupt: () => context.interruptLiveTurn(sess) };
}

module.exports = { liveRun };
