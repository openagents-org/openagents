'use strict';

/**
 * Windows NTSTATUS codes a process that Windows itself stopped exits with,
 * printed as unsigned decimals ("exited with code 3221225794") that nobody can
 * read (daily errors dashboard, 2026-12-14: 0xC0000142 for every agent on one
 * PC, 0xC0000005 on another).
 */
const RESTART_FIX = 'Restart the computer (or allow OpenAgents in its security software, which can block it), then test again; '
  + 'if it keeps failing, reinstall OpenAgents.';
const WINDOWS_CRASHES = {
  0xC0000005: { what: 'it crashed (access violation)', fix: RESTART_FIX },
  0xC0000142: {
    what: 'a DLL failed to initialize as it started',
    fix: 'Windows could not start the OpenAgents test process, usually because security software blocked it or the '
      + 'computer is low on memory. ' + RESTART_FIX,
  },
  0xC0000135: {
    what: 'a DLL it needs is missing',
    fix: 'Part of what the OpenAgents test process needs is missing on this computer. Reinstall OpenAgents, and install '
      + "Microsoft's Visual C++ Redistributable if it is not there, then test again.",
  },
  0xC000001D: {
    what: 'the processor does not support an instruction it uses',
    fix: "This computer's processor cannot run the Node.js build OpenAgents uses. Run the agent on a newer computer.",
  },
  0xC0000409: {
    what: 'it ended on a fatal error',
    fix: 'The OpenAgents test process stopped on a fatal error before it could report one. Restart OpenAgents and test '
      + 'again; if it keeps failing, reinstall OpenAgents.',
  },
};

/** `{ hex, what, fix }` for an exit code that is a Windows crash status, else null. */
function windowsCrash(code) {
  const n = Number(code);
  if (!Number.isInteger(n)) return null;
  const u = n < 0 ? n >>> 0 : n;
  const known = WINDOWS_CRASHES[u];
  return known ? { hex: `0x${u.toString(16).toUpperCase().padStart(8, '0')}`, ...known } : null;
}

module.exports = { windowsCrash };
