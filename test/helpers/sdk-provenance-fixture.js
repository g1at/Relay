'use strict';
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const main = fs.readFileSync(path.join(__dirname, '../../src/main/bootstrap.js'), 'utf8');
const liveHistory = main.slice(main.indexOf('function withLiveHistory('), main.indexOf('function persistGoalRecovery('));
// Narrow main-process VM tests use the real native metadata implementation.
module.exports = function installProvenance(context) {
  Object.assign(context, require('../../src/main/sdk/sdk-session-provenance'));
  context.MonitorTurnPresentation ||= require('../../src/main/live/monitor-turn-presentation').MonitorTurnPresentation;
  context.process ||= { env: {} };
  context.path ||= require('node:path');
  context.os ||= { homedir: () => '/synthetic-home' };
  // Run the real selector. The fixture exposes only identities for untouched
  // turns, exactly as the disk transaction does, and restores them on commit.
  context.historySelections ||= [];
  context.withLiveHistory = vm.runInNewContext('(' + liveHistory.trim() + ')', {
    backgroundTurnHistory: { persist: (record, commit) => commit(record) },
    editHistoryTurns(id, select, operation) {
      const old = id && context.loadConversation?.(id);
      if (!old) return null;
      const oldTurns = old.turns || [];
      const selected = oldTurns.map(select);
      context.historySelections.push(selected.flatMap((yes, i) => yes ? [i] : []));
      const turns = oldTurns.map((turn, i) => selected[i] ? structuredClone(turn) : { runId: turn?.runId, ts: turn?.ts });
      return operation({ ...old, turns }, record => context.persistConversationRecord({
        ...record, turns: record.turns.map((turn, i) => selected[i] ? turn : oldTurns[i]),
      }));
    },
  });
  return context;
};
