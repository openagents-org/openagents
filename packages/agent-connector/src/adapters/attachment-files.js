/**
 * A message's attachments, downloaded for CLIs that have no workspace MCP
 * server (agy, gemini). They were told to open them with
 * `workspace_read_file`, a tool they do not have (#1237).
 *
 * The connector downloads the files and names them by path, rather than giving
 * the agent a curl command: no workspace token in the prompt or in the tool
 * calls shown in the channel, and nothing that depends on the CLI's shell.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { localFileName } = require('./utils');
const { isWslBinary, toWslPath, windowsBinaryKind, toWindowsPath } = require('../wsl');

/** Files older than this are removed the next time the agent gets an attachment. */
const KEEP_MS = 14 * 24 * 60 * 60 * 1000;

/** Names the channel folder this one continues; see linkAttachments. */
const CONTINUES = 'continues';

const shortHash = (value, length) => crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, length);

/** An agent's folder name. The hash keeps apart names that only differ in what is replaced. */
function agentFolderName(agentName) {
  return `${localFileName(agentName)}-${shortHash(agentName, 8)}`;
}

/** Everything one agent was sent. Deleted with the agent (agent-local-state.js). */
function agentDir(adapter) {
  return path.join(
    os.homedir(), '.openagents', 'attachments',
    localFileName(adapter.workspaceId), agentFolderName(adapter.agentName),
  );
}

/**
 * The private folder of one channel: a CLI allowed to read it must not find
 * files from the agent's other conversations, direct messages among them.
 * Stable, so a conversation resumed after a restart still finds its files.
 */
function attachmentDir(adapter, channel) {
  return path.join(agentDir(adapter), shortHash(channel, 16));
}

/** `channel` continues `source`'s conversation, whose history names files in that channel's folder. */
function linkAttachments(adapter, channel, source) {
  if (!readableDirs(adapter, source).length) return;
  try {
    const dir = attachmentDir(adapter, channel);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, CONTINUES), shortHash(source, 16), { mode: 0o600 });
  } catch (e) {
    adapter._log(`Could not link the earlier thread's attachments: ${e.message}`);
  }
}

/** The existing folders a run in this channel may read: its own, then those of the threads it continues. */
function readableDirs(adapter, channel) {
  const dirs = [];
  let dir = attachmentDir(adapter, channel);
  while (fs.existsSync(dir) && !dirs.includes(dir)) {
    dirs.push(dir);
    let source = '';
    try { source = fs.readFileSync(path.join(dir, CONTINUES), 'utf-8').trim(); } catch { /* continues nothing */ }
    if (!/^[0-9a-f]{16}$/.test(source)) break;
    dir = path.join(agentDir(adapter), source);
  }
  return dirs;
}

/** A local path as the CLI sees it, when the CLI is on the other side of the Windows/WSL boundary. */
function cliPath(bin, file) {
  if (isWslBinary(bin)) return toWslPath(file);
  return windowsBinaryKind(bin) === 'exe' ? toWindowsPath(file) : file;
}

function removeOldFiles(adapter) {
  const root = agentDir(adapter);
  for (const channel of fs.readdirSync(root)) {
    let names = [];
    try { names = fs.readdirSync(path.join(root, channel)); } catch { /* not a folder */ }
    for (const name of names) {
      const file = path.join(root, channel, name);
      try {
        if (Date.now() - fs.statSync(file).mtimeMs > KEEP_MS) fs.unlinkSync(file);
      } catch { /* in use or already gone */ }
    }
  }
}

/**
 * Download the attachments and return the prompt text naming them, '' for none.
 * A file that cannot be fetched is reported to the agent and never fails the message.
 *
 * @param {() => string} [findBinary] the CLI, whose view of the path is given
 */
async function saveAttachments(adapter, channel, attachments, findBinary = () => '') {
  if (!attachments || !attachments.length) return '';
  const dir = attachmentDir(adapter, channel);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    removeOldFiles(adapter);
  } catch (e) {
    adapter._log(`Attachment folder is not usable: ${e.message}`);
  }
  const lines = await Promise.all(attachments.map(async (att) => {
    // The web sends camelCase; tasks and server-posted files send snake_case.
    const fileId = att.fileId || att.file_id || '';
    const type = att.contentType || att.content_type || 'unknown type';
    const name = att.filename || fileId || 'unknown';
    try {
      if (!fileId) throw new Error('no file id');
      const data = await adapter.client.readFile(adapter.workspaceId, adapter.token, fileId);
      // The id keeps two files of the same name apart. Shortened: a whole UUID
      // makes the name long enough to be masked as a credential in the channel.
      const file = path.join(dir, `${shortHash(fileId, 8)}-${localFileName(name)}`);
      await fs.promises.writeFile(file, data, { mode: 0o600 });
      return `- ${name} (${type}): saved at ${cliPath(findBinary(), file)}`;
    } catch (e) {
      adapter._log(`Could not download attachment ${fileId}: ${adapter._redact(e.message)}`);
      return `- ${name} (${type}): could not be downloaded. Tell the user you cannot see this file.`;
    }
  }));
  return `\n\n[Attached files]\n${lines.join('\n')}`;
}

module.exports = {
  saveAttachments, linkAttachments, readableDirs, attachmentDir, agentFolderName, cliPath,
};
