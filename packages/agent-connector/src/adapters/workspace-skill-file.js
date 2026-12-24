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
const { formatAttachmentsForPrompt } = require('./utils');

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

/**
 * How to fetch a message's attachments, for the same CLIs: the default wording
 * names `workspace_read_file`, a tool they do not have (#1237).
 *
 * The prompt is a command-line argument, which other users of the machine can
 * read, so the token is not written into it: the agent takes it from the
 * owner-only command file. Only when that file could not be written is the
 * token spelled out, as the commands sent in the prompt then already do. The
 * browser's own url is dropped because it carries the viewer's token.
 *
 * @param {boolean} [opts.isWindows]   whether the CLI's shell is Windows (not so for one inside WSL)
 * @param {string}  [opts.downloadDir] where to save, when the CLI cannot read the temp folder
 */
function attachmentInstructions(adapter, attachments, { isWindows, downloadDir } = {}) {
  if (!attachments || !attachments.length) return '';
  const skillPath = syncWorkspaceSkillFile(adapter);
  const text = formatAttachmentsForPrompt(
    attachments.map((att) => ({ ...att, url: undefined })), 'skills', isWindows,
    { tokenExpr: skillPath ? 'WORKSPACE_TOKEN' : adapter.token, endpoint: adapter.endpoint, downloadDir },
  );
  return skillPath
    ? `${text}\nIn these commands, replace WORKSPACE_TOKEN with the X-Workspace-Token value given in \`${skillPath}\`.`
    : text;
}

module.exports = { syncWorkspaceSkillFile, workspaceSkillRelPath, attachmentInstructions };
