'use strict';

const fs = require('fs');
const path = require('path');

/** A `.cmd`/`.bat` launcher, which Node will not start without a shell. */
const isWindowsShim = (file) => /\.(cmd|bat)$/i.test(String(file || ''));

/**
 * The native executable a Windows `.cmd`/`.bat` launcher stands for, else
 * `file`.
 *
 * For a CLI that takes the prompt as an argument. Node refuses to start a
 * `.cmd` without a shell (EINVAL since the CVE-2024-27980 fix), and a shell is
 * no answer: cmd.exe re-reads the prompt text, so `&`, `|` or `%` in a message
 * would run as commands. Looked for, in order: `exeName` beside the launcher,
 * the `exeName` the launcher names (absolute, or relative to its own folder as
 * `%~dp0`), and the `fallbacks`.
 */
function nativeExeFor(file, { exeName, fallbacks = [], exists = fs.existsSync, read = fs.readFileSync } = {}) {
  if (!file || !isWindowsShim(file)) return file;
  const dir = path.win32.dirname(file);
  const candidates = [path.win32.join(dir, exeName)];
  let text = '';
  try { text = String(read(file, 'utf8')).slice(0, 64 * 1024); } catch {}
  for (const m of text.matchAll(/"?((?:%~?dp0%?\\?|[A-Za-z]:\\)[^"\r\n]*?\.exe)"?/gi)) {
    const named = m[1].replace(/^%~?dp0%?\\?/i, `${dir}\\`);
    // Only the CLI itself: an npm launcher also names the node.exe beside it.
    if (path.win32.basename(named).toLowerCase() === exeName) candidates.push(path.win32.normalize(named));
  }
  for (const c of [...candidates, ...fallbacks]) {
    try { if (exists(c)) return c; } catch {}
  }
  return file;
}

module.exports = { isWindowsShim, nativeExeFor };
