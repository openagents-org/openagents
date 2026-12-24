'use strict';

/**
 * agy and gemini have no workspace MCP server, yet a message with an attachment
 * told them to open it with `workspace_read_file` (#1237). The connector now
 * downloads the files and names them by path.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  agentFolderName, attachmentDir, cliPath, copyAttachments, saveAttachments,
} = require('../src/adapters/attachment-files');
const { formatAttachmentsForPrompt, localFileName } = require('../src/adapters/utils');

const TOKEN = 'agent-token-1234567890';
// The same name twice, once as the web sends it and once as the API does.
const ATTACHMENTS = [
  { fileId: 'f-1', filename: 'uploaded_files/shot.png', contentType: 'image/png',
    url: 'https://browser.example/v1/files/f-1?token=viewer-token' },
  { file_id: 'f-2', filename: 'shot.png', content_type: 'image/png' },
];

const savedPaths = (prompt) => [...prompt.matchAll(/saved at (.+)$/gm)].map((m) => m[1]);

let home;
let saved;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'no-mcp-att-'));
  saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

function makeAdapter(Adapter) {
  const adapter = new Adapter({
    workspaceId: 'ws1', channelName: 'general', endpoint: 'https://ws.example',
    token: TOKEN, agentName: 'bot', agentEnv: {}, disabledModules: new Set(),
  });
  adapter._log = () => {};
  adapter._titledSessions.add('general');
  adapter.sendStatus = async () => {};
  adapter.sendError = async () => {};
  adapter.client = { readFile: async (_ws, _token, id) => Buffer.from(`content of ${id}`) };
  return adapter;
}

for (const [name, Adapter, build, find] of [
  ['antigravity', require('../src/adapters/antigravity'), '_buildAgyCmd', '_findAgyBinary'],
  ['gemini', require('../src/adapters/gemini'), '_buildGeminiCmd', '_findGeminiBinary'],
]) {
  describe(`${name}: attachments`, () => {
    // Runs the real message handler up to the point where the CLI's prompt is built.
    async function promptFor(adapter, msg) {
      let prompt = null;
      adapter[find] = () => '/nonexistent/cli';
      adapter[build] = (content) => { prompt = content; throw new Error('stop here'); };
      await adapter._handleMessage({ sessionId: 'general', ...msg });
      return prompt;
    }

    it('are downloaded and named by path, without a token or a missing tool', async () => {
      const prompt = await promptFor(makeAdapter(Adapter), { content: 'summarise', attachments: ATTACHMENTS });
      assert.ok(prompt.startsWith('summarise'));
      assert.doesNotMatch(prompt, /workspace_read_file|curl|viewer-token/);
      assert.ok(!prompt.includes(TOKEN));
      assert.deepEqual(savedPaths(prompt).map((p) => fs.readFileSync(p, 'utf-8')), ['content of f-1', 'content of f-2']);
    });

    it('leave a message without any alone', async () => {
      assert.equal(await promptFor(makeAdapter(Adapter), { content: 'hello' }), 'hello');
    });
  });
}

describe('saveAttachments', () => {
  const Gemini = require('../src/adapters/gemini');

  it('says so when a file cannot be downloaded, and still delivers the others', async () => {
    const adapter = makeAdapter(Gemini);
    adapter.client.readFile = async (_ws, _token, id) => {
      if (id === 'f-1') throw new Error('HTTP 404');
      return Buffer.from('ok');
    };
    const text = await saveAttachments(adapter, 'general', ATTACHMENTS);
    assert.match(text, /uploaded_files\/shot\.png \(image\/png, file_id: f-1\): could not be downloaded/);
    assert.equal(savedPaths(text).length, 1);
  });

  it('keeps the files private to the user', { skip: process.platform === 'win32' }, async () => {
    const adapter = makeAdapter(Gemini);
    const [file] = savedPaths(await saveAttachments(adapter, 'general', ATTACHMENTS));
    assert.equal(fs.statSync(attachmentDir(adapter, 'general')).mode & 0o077, 0);
    assert.equal(fs.statSync(file).mode & 0o077, 0);
  });

  it('removes files from weeks ago and keeps recent ones', async () => {
    const adapter = makeAdapter(Gemini);
    const [first, second] = savedPaths(await saveAttachments(adapter, 'general', ATTACHMENTS));
    const longAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    fs.utimesSync(first, longAgo, longAgo);
    await saveAttachments(adapter, 'general', [{ fileId: 'f-3', filename: 'c.txt' }]);
    assert.ok(!fs.existsSync(first));
    assert.ok(fs.existsSync(second));
  });

  it('names the path as the CLI sees it', async () => {
    // Only the marker of a CLI inside WSL matters; a posix path passes through unchanged.
    const [file] = savedPaths(await saveAttachments(makeAdapter(Gemini), 'general', ATTACHMENTS.slice(0, 1), () => '/usr/bin/gemini'));
    assert.ok(fs.existsSync(file));
    assert.equal(cliPath('/usr/bin/gemini', '/home/u/a.png'), '/home/u/a.png');
  });

  it('gemini may read the folder, also after a restart', async () => {
    const command = (channel = 'general') => {
      const adapter = makeAdapter(Gemini);
      adapter._findGeminiBinary = () => '/nonexistent/gemini';
      adapter._ensureGeminiAuth = () => {};
      return adapter._buildGeminiCmd('hi', channel).cmd;
    };
    assert.ok(!command().includes('--include-directories'));
    const adapter = makeAdapter(Gemini);
    await saveAttachments(adapter, 'general', ATTACHMENTS);
    const cmd = command();
    assert.equal(cmd[cmd.indexOf('--include-directories') + 1], attachmentDir(adapter, 'general'));
    // Not in another conversation, which may have other members.
    assert.ok(!command('dm-alice').includes('--include-directories'));
  });
});

describe('attachment folders', () => {
  const Gemini = require('../src/adapters/gemini');

  it('of a continued thread are copied as they were then', async () => {
    const adapter = makeAdapter(Gemini);
    assert.equal(copyAttachments(adapter, 'b', 'a', () => ''), '');
    await saveAttachments(adapter, 'a', ATTACHMENTS);
    const note = copyAttachments(adapter, 'b', 'a', () => '');
    const dir = attachmentDir(adapter, 'b');
    assert.ok(note.includes(dir), note);
    await saveAttachments(adapter, 'a', [{ fileId: 'f-later', filename: 'salary.csv' }]);
    assert.equal(fs.readdirSync(dir).length, 2);
  });

  it('gemini is told where the continued thread\'s files are', async () => {
    const adapter = makeAdapter(Gemini);
    await saveAttachments(adapter, 'a', ATTACHMENTS);
    adapter._titledSessions.clear();
    adapter._saveSessions = () => {};
    adapter._channelSessions = { a: 'S-a' };
    adapter.client.getSession = async () => ({ resumeFrom: 'a', titleManuallySet: true });
    let prompt = null;
    adapter._findGeminiBinary = () => '/nonexistent/gemini';
    adapter._buildGeminiCmd = (content) => { prompt = content; throw new Error('stop here'); };
    await adapter._handleMessage({ sessionId: 'b', content: 'page 3?' });
    assert.ok(prompt.startsWith('page 3?') && prompt.includes(attachmentDir(adapter, 'b')), prompt);
  });

  it('differ for agents whose names look the same once cleaned', () => {
    assert.notEqual(agentFolderName('my bot'), agentFolderName('my_bot'));
  });
});

it('a file id from a message cannot reach another endpoint', async () => {
  const { WorkspaceClient } = require('../src/workspace-client');
  const client = Object.create(WorkspaceClient.prototype);
  client._wsHeaders = () => ({});
  let url;
  client._getRaw = async (u) => { url = u; };
  await client.readFile('ws1', TOKEN, '../workspaces/x?y=');
  await assert.rejects(client.readFile('ws1', TOKEN, '..'), /invalid file id/);
  assert.equal(url, '/v1/files/..%2Fworkspaces%2Fx%3Fy%3D?network=ws1');
});

describe('attachment names in shell commands', () => {
  it('lose shell characters, keep other scripts and the extension', () => {
    assert.equal(localFileName('dir/a b;$(id).png'), 'a_b___id_.png');
    assert.equal(localFileName('交付_v2.0.md'), '交付_v2.0.md');
    assert.equal(localFileName('..'), '_');
    assert.ok(localFileName(`${'x'.repeat(300)}.pdf`).endsWith('x.pdf'));
  });

  it('reach the curl form too, with snake_case ids', () => {
    const text = formatAttachmentsForPrompt(
      [{ file_id: 'f-9', filename: 'my shot.png', content_type: 'image/png' }], 'skills', false, { endpoint: 'https://ws.example' });
    assert.ok(text.includes('"https://ws.example/v1/files/f-9" -o /tmp/f-9-my_shot.png\n'), text);
  });
});
