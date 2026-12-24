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

const fs = require('fs');
const os = require('os');
const path = require('path');
const { localFileName } = require('./utils');

/** Files older than this are removed the next time the agent gets an attachment. */
const KEEP_MS = 14 * 24 * 60 * 60 * 1000;

/** One private folder per agent. Stable, so a conversation resumed after a restart still finds its files. */
function attachmentDir(adapter) {
  return path.join(
    os.homedir(), '.openagents', 'attachments',
    localFileName(adapter.workspaceId), localFileName(adapter.agentName),
  );
}

function removeOldFiles(dir) {
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    try {
      if (Date.now() - fs.statSync(file).mtimeMs > KEEP_MS) fs.unlinkSync(file);
    } catch { /* in use or already gone */ }
  }
}

/**
 * Download the attachments and return the prompt text naming them, '' for none.
 * A file that cannot be fetched is reported to the agent and never fails the message.
 *
 * @param {(p: string) => string} [toCliPath] how the CLI sees a local path (one inside WSL)
 */
async function saveAttachments(adapter, attachments, toCliPath = (p) => p) {
  if (!attachments || !attachments.length) return '';
  const dir = attachmentDir(adapter);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    removeOldFiles(dir);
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
      // The id keeps two files of the same name apart.
      const file = path.join(dir, `${localFileName(fileId)}-${localFileName(name)}`);
      await fs.promises.writeFile(file, data, { mode: 0o600 });
      return `- ${name} (${type}): saved at ${toCliPath(file)}`;
    } catch (e) {
      adapter._log(`Could not download attachment ${fileId}: ${adapter._redact(e.message)}`);
      return `- ${name} (${type}): could not be downloaded. Tell the user you cannot see this file.`;
    }
  }));
  return `\n\n[Attached files]\n${lines.join('\n')}`;
}

module.exports = { saveAttachments, attachmentDir };
