'use strict';

// A character whose bytes arrive in two chunks has to come out whole. Over
// HTTPS a chunk holds at most 16 KB, so any longer answer in Arabic, Chinese,
// Russian or with emoji can be cut inside a character.

const { describe, it, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { WorkspaceClient } = require('../src/workspace-client');
const { GitHubClient } = require('../src/github-client');
const { Registry } = require('../src/registry');
const { testLLMConnection } = require('../src/utils');
const LlmDirectAdapter = require('../src/adapters/llm-direct');

const TEXT = 'مرحبا بالعالم, 你好世界, Привет, café, 🚀';

describe('responses that split a character between two chunks', () => {
  let server;
  let base;
  let respond; // (request body) => { status, body } for the test that is running

  before(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const answer = respond(body);
        res.writeHead(answer.status || 200, { 'Content-Type': 'application/json' });
        // Each write is an HTTP chunk of its own and the client gets one 'data'
        // event for each, so every multi-byte character is split.
        for (const byte of Buffer.from(answer.body)) res.write(Buffer.from([byte]));
        res.end();
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise((r) => server.close(r)));

  const json = (value, status) => () => ({ status, body: JSON.stringify(value) });

  const calls = {
    _get: (c) => c._get('/v1/x'),
    _post: (c) => c._post('/v1/x', {}),
    _put: (c) => c._put('/v1/x', {}),
    _patch: (c) => c._patch('/v1/x', {}),
    _delete: (c) => c._delete('/v1/x'),
  };
  for (const [name, call] of Object.entries(calls)) {
    it(`WorkspaceClient ${name} keeps the text and the error message whole`, async () => {
      const client = new WorkspaceClient(base);
      respond = json({ data: TEXT });
      assert.equal((await call(client)).data, TEXT);
      respond = json({ message: TEXT }, 400);
      await assert.rejects(call(client), { message: TEXT });
    });
  }

  it('a knowledge page that is read and saved again is unchanged', async () => {
    const client = new WorkspaceClient(base);
    let saved;
    respond = json({ data: { id: 'k1', content: TEXT } });
    const page = await client.getKnowledge('ws', 'tok', 'k1');
    respond = (body) => { saved = JSON.parse(body); return { body: '{}' }; };
    await client.updateKnowledge('ws', 'tok', 'k1', { content: `${page.content}\n` });
    assert.equal(saved.content, `${TEXT}\n`);
  });

  it('GitHubClient keeps issue text whole', async () => {
    // The client only speaks https; send its request to the plain test server.
    const request = mock.method(https, 'request', (url, opts, cb) => http.request(url, opts, cb));
    try {
      respond = json([{ number: 1, title: TEXT }]);
      const issues = await new GitHubClient({ baseUrl: base })._get('/repos/o/r/issues', 'tok');
      assert.equal(issues[0].title, TEXT);
    } finally {
      request.mock.restore();
    }
  });

  it('Registry keeps catalog text whole', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-split-'));
    try {
      respond = json({ data: [{ name: 'x', label: TEXT }] });
      const catalog = await new Registry(dir, `${base}/v1/registry`)._fetchRemote();
      assert.equal(catalog[0].label, TEXT);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('testLLMConnection keeps the model\'s reply whole', async () => {
    respond = json({ model: 'm', choices: [{ message: { content: TEXT } }] });
    const res = await testLLMConnection({ OPENAI_API_KEY: 'sk-test-123456', OPENAI_BASE_URL: `${base}/v1` }, { model: 'm' });
    assert.equal(res.success, true, JSON.stringify(res));
    assert.equal(res.response, TEXT);
  });

  describe('LlmDirectAdapter', () => {
    const adapter = () => {
      const a = new LlmDirectAdapter({
        workspaceId: 'ws-test', channelName: 'general', token: 'tok',
        agentName: 'direct-bot', endpoint: 'https://example.invalid',
        agentType: 'nanoclaw', workingDir: os.tmpdir(), adapterLabel: 'NanoClaw',
        suppressConfigLog: true,
        agentEnv: { OPENAI_API_KEY: 'sk-test-123456', OPENAI_BASE_URL: `${base}/v1` },
      });
      a._log = () => {};
      return a;
    };

    it('keeps a streamed reply whole', async () => {
      const event = (content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
      respond = () => ({ body: `${event(TEXT)}${event(TEXT)}data: [DONE]\n\n` });
      assert.equal(await adapter()._callCompletionApi('hi', 'general'), TEXT + TEXT);
    });

    it('keeps the provider\'s error whole', async () => {
      respond = json({ error: { message: TEXT } }, 400);
      await assert.rejects(adapter()._callCompletionApi('hi', 'general'), (err) => {
        assert.ok(err.message.includes(TEXT), err.message);
        return true;
      });
    });
  });
});
