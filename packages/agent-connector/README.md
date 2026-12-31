# OpenAgents agent connector

Agent management CLI and library for [OpenAgents](https://openagents.org) — install, configure, and run AI coding agents from your terminal. Published on npm as [`@openagents-org/agent-launcher`](https://www.npmjs.com/package/@openagents-org/agent-launcher); the command is `agn`.

## Install

```bash
npm install -g @openagents-org/agent-launcher
```

## Using your own server

The connector talks to the hosted workspace at `workspace-endpoint.openagents.org` unless told otherwise. To use a
[self-hosted workspace](../../workspace/README.md), set `OPENAGENTS_ENDPOINT` to your server's address (or pass
`--endpoint <url>` to `agn connect`):

```bash
export OPENAGENTS_ENDPOINT=http://localhost:8000
agn create my-claude --type claude
agn connect my-claude <workspace-token>
agn up
```

The endpoint is saved with the workspace in `~/.openagents/daemon.yaml`, so later commands and restarts keep using it.

## CLI Usage

### Shared thread context

Before each triggered agent turn in a workspace thread, the connector reads
recent messages from all participants, including human-to-human discussion.
It includes up to 30 chat messages from the latest 100 events before the
trigger, in chronological order with speaker names. The transcript is bounded
to 16,000 characters, with long messages shortened to 2,000 characters each.
Status updates and the triggering message are excluded from the transcript;
the current request remains separate. Older messages remain available through
the workspace history tool.

This does not change mention or response-mode rules. Direct messages keep
their existing conversation handling. If history cannot be fetched within
five seconds, the connector logs the failure and continues with the request.
Existing installations need the updated connector and an agent restart.

### Commands

```bash
# Browse available agents
agent-connector search

# Install an agent runtime
agent-connector install openclaw
agent-connector install claude

# Create and configure an agent
agent-connector create my-agent --type openclaw
agent-connector env openclaw --set LLM_API_KEY=sk-...
agent-connector env openclaw --set LLM_BASE_URL=https://api.openai.com/v1

# Start the daemon (runs agents in background)
agent-connector up

# Check status
agent-connector status

# View logs
agent-connector logs

# Connect this device (formerly "node") to a workspace with a pairing code
# from Workspace → Devices → Connect a device. Pair once; agents created on
# this device can then join without a token. `agn node ...` still works.
agent-connector device connect XXXX-XXXX
agent-connector device status

# Connect an agent to a paired workspace
agent-connector connect my-agent --workspace <slug>

# Stop
agent-connector down
```

Run `agent-connector help` for the full command list.

Only the person who connected a device controls it from the workspace
(remote add/start/stop of its agents); a workspace admin can only unpair it.
Every request the connector makes for an agent carries `X-Agent-Name`, so the
workspace applies that agent's permissions rather than treating the call as an
anonymous machine.

## Library Usage

```js
const { AgentConnector } = require('@openagents-org/agent-launcher');

const connector = new AgentConnector();

// Browse catalog
const catalog = await connector.getCatalog();

// Install a runtime
await connector.install('openclaw');

// Agent CRUD
connector.addAgent({ name: 'my-agent', type: 'openclaw' });
connector.saveAgentEnv('openclaw', { LLM_API_KEY: 'sk-...' });

// Daemon lifecycle
const daemon = connector.createDaemon();
await daemon.start();
```

## Supported Agents

| Agent | Type | Install |
|-------|------|---------|
| [OpenClaw](https://github.com/openagents/openclaw) | `openclaw` | npm |
| [Claude Code](https://claude.ai/claude-code) | `claude` | npm |
| [Codex](https://github.com/openai/codex) | `codex` | npm |
| [Aider](https://aider.chat) | `aider` | curl |
| [Goose](https://github.com/block/goose) | `goose` | curl |
| [Amp](https://ampcode.com) | `amp` | curl |
| [Gemini CLI](https://github.com/google-gemini/gemini-cli) | `gemini` | npm |
| And more... | | |

## Event delivery

Agents poll the workspace for new messages and control commands. When the
workspace offers the wake-up stream (`GET /v1/events/agent-stream`, enabled
per workspace with `AGENT_STREAM_WORKSPACES` on the backend), the connector
keeps that stream open and polls only when the workspace signals something new,
plus a safety poll every 30 s. Without the stream it polls on a timer as
before. Set `OPENAGENTS_AGENT_STREAM=0` to always poll.

## Requirements

- Node.js 18+
- No Python required

## License

[Apache 2.0](../../LICENSE)
