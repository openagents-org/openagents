/**
 * The workspace command file for CLIs that have neither a workspace MCP server
 * nor a skill lookup of their own (agy, gemini): written into the agent's
 * working folder and named by its path in the prompt.
 *
 * Without it those agents were told about workspace tools they did not have:
 * asked for a to-do list or the list of agents they searched the disk for
 * instructions and gave up (benchmark, 2026-12-20: 0 of 9 to-do lists, about
 * 90 s per attempt).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { buildCodexSkillMd, workspaceSkillName } = require('./workspace-prompt');
const { excludeDirFromGit } = require('./git-exclude');

/** Where the file lives, relative to the working folder (forward slashes: this is shown to the agent). */
function workspaceSkillRelPath(agentName) {
  return `.agents/skills/${workspaceSkillName(agentName)}/SKILL.md`;
}

/**
 * Write the file when its content changed. Returns its path relative to the
 * working folder, or '' when it is not in place (no working folder, or the
 * write failed) and the commands must travel in the prompt instead.
 */
function syncWorkspaceSkillFile(adapter, { powershell = process.platform === 'win32' } = {}) {
  if (!adapter.workingDir) return '';
  const rel = workspaceSkillRelPath(adapter.agentName);
  const file = path.join(adapter.workingDir, ...rel.split('/'));
  try {
    const content = buildCodexSkillMd({
      endpoint: adapter.endpoint,
      workspaceId: adapter.workspaceId,
      token: adapter.token,
      agentName: adapter.agentName,
      disabledModules: adapter.disabledModules,
      mode: adapter._mode,
      powershell,
    });
    let current = null;
    try { current = fs.readFileSync(file, 'utf-8'); } catch {}
    if (current !== content) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      // The file holds the workspace token: owner-only, like Claude's and Codex's.
      fs.writeFileSync(file, content, { encoding: 'utf-8', mode: 0o600 });
      try { fs.chmodSync(file, 0o600); } catch {}
      adapter._log(`Wrote workspace skill to ${file}`);
    }
    // The token must not be staged by a `git add -A` in the user's project.
    excludeDirFromGit(path.dirname(file), { log: (m) => adapter._log(m) });
    return rel;
  } catch (e) {
    adapter._log(`Could not write the workspace skill (${e.message}); sending the commands in the prompt`);
    return '';
  }
}

module.exports = { syncWorkspaceSkillFile, workspaceSkillRelPath };
