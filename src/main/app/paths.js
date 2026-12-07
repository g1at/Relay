'use strict';

const path = require('node:path');

// This module is also loaded by ordinary Node workers and WSL helpers. Keep it
// independent of Electron, process.cwd(), and the currently selected project.
const appRoot = path.resolve(__dirname, '../../..');
const resourcePath = (...segments) => path.join(appRoot, ...segments);
const unpackPath = file => file.replace(/([\\/])app\.asar(?=[\\/]|$)/, '$1app.asar.unpacked');
const unpackedPath = (...segments) => unpackPath(resourcePath(...segments));

// Only the drive mount has a portable mapping. Do not guess a Linux distro for
// /home paths when running on Windows, or a Windows share when running on Linux.
function nativePath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0')) return null;
  const mounted = /^\/mnt\/([a-z])(?:\/|$)/i.exec(value);
  const drive = /^([a-z]):[\\/]/i.exec(value);
  if (process.platform === 'win32') {
    if (mounted) return path.win32.resolve(mounted[1] + ':\\' + value.slice(mounted[0].length).replace(/\//g, '\\'));
    return path.win32.isAbsolute(value) && (drive || /^(?:\\\\|\/\/)/.test(value)) ? path.win32.resolve(value) : null;
  }
  if (drive) return path.posix.resolve('/mnt/' + drive[1].toLowerCase(), value.slice(3).replace(/\\/g, '/'));
  return path.posix.isAbsolute(value) && !value.startsWith('//') ? path.posix.resolve(value) : null;
}

module.exports = { appRoot, resourcePath, unpackPath, unpackedPath, nativePath };
