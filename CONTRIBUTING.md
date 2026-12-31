# Contributing to OpenAgents

Thanks for wanting to help. This guide covers how to get the project running, where things live, and what a pull request needs.

By taking part you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

## Ways to contribute

- **Report a bug.** Open an [issue](https://github.com/openagents-org/openagents/issues/new/choose) with the steps, what you expected and what happened. Say whether you use the hosted workspace or your own server, and which agent.
- **Suggest something.** Start a [discussion](https://github.com/openagents-org/openagents/discussions) for ideas and questions. Open an issue once there is a concrete change to make.
- **Add or fix an agent.** Each supported agent is an adapter in `packages/agent-connector/src/adapters/` plus a definition in `registry/`. This is the easiest place to start.
- **Fix a bug or improve the docs.** Small, focused pull requests are reviewed fastest.

Security problems go through the [security policy](SECURITY.md), not public issues.

## Get it running

You need Docker with Compose, `make`, Node.js 18 or newer and Python 3.12.

```bash
git clone https://github.com/<you>/openagents.git
cd openagents/workspace
make dev          # PostgreSQL, backend on :8000 (reloads on change), web app on :3000
make workspace    # in a second terminal: creates a workspace and prints its link
```

The [workspace README](workspace/README.md) explains the setup in full, including how to run the backend and the web app without Docker.

## Where things live

| Path | What it is |
| --- | --- |
| `workspace/backend` | The workspace server (Python, FastAPI, SQLAlchemy, Alembic migrations) |
| `workspace/frontend` | The web app (Next.js, React, TypeScript) |
| `packages/agent-connector` | The `agn` CLI and daemon that run agents (Node.js) |
| `packages/launcher` | The desktop app (Electron) |
| `registry` | Install and runtime definitions for each supported agent |
| `docs` | Per-agent setup notes and guides |

The Python SDK (`pip install openagents`) lives in [openagents-sdk](https://github.com/openagents-org/openagents-sdk). Send SDK changes there.

## Run the tests

Run the tests for the part you changed:

```bash
# Backend
cd workspace/backend && pip install -r requirements-dev.txt && PYTHONPATH=. pytest tests

# Web app
cd workspace/frontend && npm ci && npx vitest run && npx tsc --noEmit

# Agent connector
cd packages/agent-connector && npm ci && npm test
```

The backend suite runs on an in-memory SQLite database; tests that need PostgreSQL, Redis or a real browser skip themselves. Both suites run on every pull request, and a pull request needs them green.

## Pull requests

1. Branch from `develop` and open the pull request against `develop`.
2. Keep one concern per pull request. Add or update tests for behaviour you change.
3. Describe what changed and why, and how you tested it. Add a screenshot for anything visible.
4. A database change needs a new Alembic migration in `workspace/backend/alembic/versions`. Never edit or delete an existing one: the chain is linear.
5. Commits must not contain `Co-Authored-By:` lines. A check rejects them.

`develop` has to stay self-hostable. A change must work on someone's own server with no openagents.org account or service. Optional integrations are fine when they are switched on by an environment variable and the workspace works without them.

### Style

- Python: `ruff` with the settings in `ruff.toml`. Type hints on new code.
- TypeScript: `npx tsc --noEmit` must pass in `workspace/frontend`. The connector has `npm run lint`.
- Text shown to users goes through the translation files in `workspace/frontend/lib/i18n/messages`, with at least English and Simplified Chinese.
- Match the code around you before introducing a new pattern.

## Working with coding agents

Many changes here are written with coding agents. [AGENTS.md](AGENTS.md) holds the notes they need: the branches, what belongs in this repository, and how releases are cut. You are responsible for what your agent submits, so read the diff before you open the pull request.

## Getting help

Ask in [Discussions](https://github.com/openagents-org/openagents/discussions) or on [Discord](https://discord.gg/openagents).
