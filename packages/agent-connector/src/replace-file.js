'use strict';

const fs = require('fs');

// Windows refuses to replace or open a file another process holds open (a
// reader of daemon.yaml, a virus scanner or disk-encryption driver looking at
// a file just written). Such a refusal passes in milliseconds, so wait a
// little and try again.
const BUSY_CODES = ['EPERM', 'EACCES', 'EBUSY'];
const BUSY_WAITS_MS = [10, 25, 50, 100, 200];

function pause(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {}
}

/**
 * Write `text` to `file` in one step, through `tmp` beside it. When the
 * rename stays refused, write in place: not atomic, but the content is kept.
 */
function replaceFile(file, tmp, text, options = 'utf-8') {
  fs.writeFileSync(tmp, text, options);
  for (let attempt = 0; attempt <= BUSY_WAITS_MS.length; attempt++) {
    if (attempt > 0) pause(BUSY_WAITS_MS[attempt - 1]);
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      if (!BUSY_CODES.includes(err.code)) {
        try { fs.unlinkSync(tmp); } catch {}
        throw err;
      }
    }
  }
  try { fs.unlinkSync(tmp); } catch {}
  fs.writeFileSync(file, text, options);
}

module.exports = { BUSY_CODES, BUSY_WAITS_MS, pause, replaceFile };
