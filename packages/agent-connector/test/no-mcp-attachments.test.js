'use strict';

/**
 * agy and gemini have no workspace MCP server, yet a message with an attachment
 * told them to open it with `workspace_read_file` (#1237).
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { workspaceSkillRelPath } = require('../src/adapters/workspace-skill-file');

const TOKEN = 'agent-token-1234567890';
const ATTACHMENTS = [
  { fileId: 'f-doc', filename: 'uploaded_files/20261224_plan.pdf', contentType: 'application/pdf',
    url: 'https://browser.example/v1/files/f-doc?token=viewer-token' },
  { file_id: 'f-img', filename: 'shot.png', content_type: 'image/png' },
];

for (const [name, Adapter, build] of [
  ['antigravity', require('../src/adapters/antigravity'), '_buildAgyCmd'],
  ['gemini', require('../src/adapters/gemini'), '_buildGeminiCmd'],
]) {
  describe(`${name}: attachments without a workspace MCP server`, () => {
    let dir;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'no-mcp-att-')); });
    let attachmentDir;
    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      if (attachmentDir) fs.rmSync(attachmentDir, { recursive: true, force: true });
      attachmentDir = null;
    });

    // Runs the real message handler up to the point where the CLI's prompt is built.
    async function promptFor(msg, workingDir) {
      const adapter = new Adapter({
        workspaceId: 'ws1', channelName: 'general', endpoint: 'https://ws.example/',
        token: TOKEN, agentName: 'bot', agentEnv: {}, disabledModules: new Set(), workingDir,
      });
      adapter.workingDir = workingDir;
      adapter._log = () => {};
      adapter._titledSessions.add('general');
      adapter.sendStatus = async () => {};
      adapter.sendError = async () => {};
      let prompt = null;
      adapter[build] = (content) => { prompt = content; throw new Error('stop here'); };
      await adapter._handleMessage({ sessionId: 'general', ...msg });
      attachmentDir = adapter._attachmentDir;
      return prompt;
    }

    it('gives a download command per file and keeps the token in the command file', async () => {
      const prompt = await promptFor({ content: 'summarise', attachments: ATTACHMENTS }, dir);
      assert.ok(prompt.startsWith('summarise'));
      assert.doesNotMatch(prompt, /workspace_read_file/);
      assert.ok(prompt.includes('"https://ws.example/v1/files/f-doc" -o '), prompt);
      assert.ok(prompt.includes('"https://ws.example/v1/files/f-img" -o '), prompt);
      assert.ok(!prompt.includes(TOKEN) && !prompt.includes('viewer-token'), prompt);
      const rel = workspaceSkillRelPath('bot');
      assert.ok(prompt.includes(rel), prompt);
      assert.ok(fs.readFileSync(path.join(dir, rel), 'utf-8').includes(`X-Workspace-Token: ${TOKEN}`));
    });

    it('spells the token out when there is no command file to take it from', async () => {
      const prompt = await promptFor({ content: '', attachments: ATTACHMENTS }, '');
      assert.ok(prompt.includes(`X-Workspace-Token: ${TOKEN}`), prompt);
      assert.doesNotMatch(prompt, /workspace_read_file|WORKSPACE_TOKEN|viewer-token/);
    });

    it('recognises snake_case attachments and keeps shell characters out of the path', async () => {
      const prompt = await promptFor({ content: '', attachments: [
        { file_id: 'f-1', filename: 'a b;$(id).png', content_type: 'image/png' },
      ] }, dir);
      assert.match(prompt, /- Image: .*\(file_id: f-1\)/);
      assert.match(prompt, /a_b___id_\.png"?\n/);
    });

    it('leaves a message without attachments alone', async () => {
      assert.equal(await promptFor({ content: 'hello' }, dir), 'hello');
    });
  });
}

describe('gemini: download folder', () => {
  it('is private and added to the folders the CLI may read', async () => {
    const Adapter = require('../src/adapters/gemini');
    const adapter = new Adapter({
      workspaceId: 'ws1', channelName: 'general', endpoint: 'https://ws.example',
      token: TOKEN, agentName: 'bot', agentEnv: {}, disabledModules: new Set(),
    });
    adapter._log = () => {};
    adapter._findGeminiBinary = () => '/bin/gemini';
    adapter._ensureGeminiAuth = () => {};
    assert.ok(!adapter._buildGeminiCmd('hi', 'general').cmd.includes('--include-directories'));
    const text = adapter._attachmentText(ATTACHMENTS);
    const dir = adapter._attachmentDir;
    try {
      assert.ok(text.includes(`-o "${dir}/shot.png"`), text);
      const { cmd } = adapter._buildGeminiCmd('hi', 'general');
      assert.equal(cmd[cmd.indexOf('--include-directories') + 1], dir);
      if (process.platform !== 'win32') assert.equal(fs.statSync(dir).mode & 0o077, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
