'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');

async function startConsoleWindowWatch(dir) {
  const stopFile = path.resolve(dir, 'window-watch.stop');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -Path $env:RELAY_WINDOW_WATCH_SOURCE -ReferencedAssemblies System.Windows.Forms',
    '[RelayConsoleWindowWatch]::Run($env:RELAY_WINDOW_WATCH_STOP, [int]$env:RELAY_WINDOW_WATCH_PARENT)',
  ].join('\n');
  const watcher = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, RELAY_WINDOW_WATCH_SOURCE: path.join(__dirname, 'windows-console-watch.cs'),
      RELAY_WINDOW_WATCH_STOP: stopFile, RELAY_WINDOW_WATCH_PARENT: String(process.pid) },
  });
  const events = [];
  let ready, done = false, diagnostic = '';
  const calibrated = new Promise(resolve => { ready = resolve; });
  createInterface({ input: watcher.stdout }).on('line', line => {
    if (line === 'ready') ready();
    else if (line === 'done') done = true;
    else if (line.startsWith('event\t')) {
      const [, action, pid, exe, windowClass] = line.split('\t');
      events.push({ action, pid: Number(pid), exe, windowClass });
    }
  });
  watcher.stderr.on('data', data => { diagnostic = (diagnostic + data).slice(-4096); });
  const closed = new Promise((resolve, reject) => {
    watcher.on('error', reject);
    watcher.on('close', code => code === 0 && done ? resolve() : reject(Error('Windows window watch failed: ' + diagnostic)));
  });
  let timer;
  try {
    await Promise.race([calibrated, closed, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Window watch startup timed out')), 15000);
    })]);
  } catch (error) {
    watcher.kill();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  return { async finish() {
    fs.writeFileSync(stopFile, '');
    await closed;
    return { inputDesktopVerified: true, showHookCalibrated: true, events };
  } };
}

module.exports = { startConsoleWindowWatch };
