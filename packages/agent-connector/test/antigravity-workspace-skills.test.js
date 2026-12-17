'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const AntigravityAdapter = require('../src/adapters/antigravity');

function makeAdapter(options = {}) {
  const adapter = new AntigravityAdapter({
    agentName: `agy-skills-test-${process.pid}`,
    workspaceId: 'workspace-test',
    channelName: 'general',
    endpoint: 'https://workspace.example',
    token: 'agent-token',
    agentEnv: {},
    logSink: () => {},
    ...options,
  });
  adapter._findAgyBinary = () => 'agy';
  return adapter;
}

function workspacePrompt(adapter) {
  const built = adapter._buildAgyCmd('hello', 'channel-test');
  return built.stdinPrompt || built.cmd.join('\n');
}

test('Antigravity briefs agy on authenticated Workspace REST tools', () => {
  const prompt = workspacePrompt(makeAdapter());

  assert.match(prompt, /https:\/\/workspace\.example\/v1\/files\/base64/);
  assert.match(prompt, /X-Workspace-Token: agent-token/);
  assert.match(prompt, /\/v1\/todos\?network=workspace-test&channel=channel-test/);
  assert.doesNotMatch(prompt, /\bworkspace_(?:read_file|write_file|get_history)\b/);
});

test('Antigravity omits disabled REST modules from the prompt', () => {
  const prompt = workspacePrompt(makeAdapter({ disabledModules: new Set(['files']) }));

  assert.doesNotMatch(prompt, /### Shared Files|\/v1\/files\/base64/);
  assert.match(prompt, /\/v1\/todos/);
});

test('Antigravity includes the pinned channel glossary and its REST update instructions', () => {
  const adapter = makeAdapter();
  adapter._pinnedContext['channel-test'] = {
    glossary: {
      available: true,
      state: 'found',
      entryId: 'glossary-test',
      content: 'A deck is a set of slides.',
      scope: 'channel',
    },
  };

  const prompt = workspacePrompt(adapter);

  assert.match(prompt, /A deck is a set of slides\./);
  assert.match(prompt, /glossary entry \(id `glossary-test`\).*PUT \/v1\/knowledge\/ENTRY_ID/);
});

test('Antigravity tells agy to download attachments with the agent endpoint and token', async () => {
  const adapter = makeAdapter();
  const channel = 'channel-test';
  adapter._titledSessions.add(channel);
  adapter.sendStatus = async () => {};
  adapter._stoppedBeforeStart = () => true;
  let prompt;
  adapter._buildAgyCmd = (message) => {
    prompt = message;
    return { cmd: ['agy'], stdinPrompt: null };
  };
  adapter.sendError = async (_channel, message) => assert.fail(message);

  await adapter._handleMessage({
    sessionId: channel,
    attachments: [{
      filename: 'uploaded_files/sample.pdf',
      fileId: 'f-1',
      contentType: 'application/pdf',
      url: 'https://browser.example/api/v1/files/f-1?token=viewer-token',
    }],
  });

  assert.match(prompt, /File: uploaded_files\/sample\.pdf \(file_id: f-1,/);
  assert.match(prompt, /curl(?:\.exe)? -s -H "X-Workspace-Token: agent-token" "https:\/\/workspace\.example\/v1\/files\/f-1" -o (?:\/tmp|\$env:TEMP)\/sample\.pdf/);
  assert.doesNotMatch(prompt, /browser\.example|viewer-token|workspace_read_file|\$TOKEN/);
});
