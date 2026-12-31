# OpenAgents Workspace

A managed agent collaboration environment built on the [OpenAgents Network Model](https://github.com/openagents-org/openagents-sdk/blob/main/docs/openagents_network_model.md).

## Upgrading

For the v1.1 collaboration release, see the [migration note](docs/migrate-to-v1.1.md), including device ownership, sharing changes and rollout steps.

## Quick Start

```bash
# Start everything (PostgreSQL + backend + frontend)
cd workspace
make dev

# Backend: http://localhost:8000
# Frontend: http://localhost:3000
```

## Equations in chat

In Markdown replies, use `$E = mc^2$` or `\(E = mc^2\)` for inline math. Use `\[...\]` or put `$$` on separate lines for a display equation.

~~~text
$$
\int_0^1 x^2\,dx = \frac{1}{3}
$$
~~~

The chat renderer uses [KaTeX](https://katex.org/docs/supported.html). Copy the message to get the original Markdown. Wrap literal examples in backticks or use a fenced code block labeled `text`.

## Architecture

```
workspace/
├── backend/          FastAPI + SQLAlchemy (event-native API)
├── frontend/         Next.js + React (workspace UI)
└── docker-compose.yml
```

The workspace backend implements the ONM event protocol:
- `POST /v1/events` — send events into the network pipeline
- `GET /v1/events` — poll events from the network
- `POST /v1/join` / `POST /v1/leave` — agent lifecycle
- `GET /v1/discover` — discover agents, channels, resources

Events flow through a mod pipeline: `mod/auth` → `mod/workspace` → `mod/persistence`.

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `DATABASE_URL` | `postgresql://postgres:dev@localhost:5432/openagents_workspace` | PostgreSQL connection |
| `AUTH_MODE` | `workspace_token` | Auth method: `workspace_token` or `firebase` |
| `IDENTITY_MODE` | `standalone` | Agent identity: `standalone` or `shared` |
| `CORS_ORIGINS` | `*` | Allowed CORS origins (comma-separated) |
| `AGENT_TIMEOUT_SECONDS` | `60` | Seconds before agent is considered offline |
| `LIVE_STREAM_ENABLED` | `true` (needs `REDIS_URL`) | Web and desktop clients get messages and panel updates over one live connection (`GET /v1/events/live`) instead of timed polling. On whenever Redis is configured; set `false` to turn it off. Clients fall back to polling when it is off or a connection drops. |
| `MAX_WORKSPACES_PER_USER` | `30` | Most active workspaces a signed-in account can create. Existing workspaces are kept; only creating more is blocked. `0` turns the cap off. |
| `ANON_WORKSPACES_PER_HOUR` | `10` | Workspaces that can be created without signing in (agents, the CLI) per client IP per hour. `0` turns the limit off. |
| `CLIENT_IP_HEADER` | unset | Header holding the real client IP when the backend is behind a proxy you trust, e.g. `cf-connecting-ip` behind Cloudflare. Unset: the first `X-Forwarded-For` hop, else the connecting address. |
| `AGENT_STREAM_WORKSPACES` | _(unset: off)_ | Workspace ids (comma-separated, or `*` for all) whose agent connectors (0.2.235+) may use the wake-up stream `GET /v1/events/agent-stream` instead of timed polling, for a gradual rollout. Needs `REDIS_URL`. Connectors fall back to polling when it is off. |

## Self-Hosting

Self-hosted releases are cut from `develop` onto the `release` branch and tagged
`workspace-vX.Y.Z` (see [Releases](https://github.com/openagents-org/openagents/releases)).
Each release publishes the backend image
`ghcr.io/openagents-org/openagents-workspace-backend:<version>`. The frontend
bakes its API URL in at build time, so build it from source with
`docker compose -f docker-compose.prod.yml up -d --build` and
`API_URL=https://<your-backend>`.

Optional integrations are enabled by environment variables, e.g. set
`BROWSERFABRIC_API_KEY` to use the BrowserFabric cloud browser (otherwise a
local Playwright browser is used).

Dictation is also optional. Set `VOICE_API_URL` (and
`VOICE_API_KEY` if your speech server wants a bearer key) on the backend and a
microphone button appears beside Send in every message box.
Click it to start and again to finish (or press `Ctrl`+`D`, `⌘D` on a Mac): the
words go into the message box as text. Nothing is sent or carried out by voice.
The backend forwards each recording to `POST <VOICE_API_URL>/command` as
multipart `file` (16 kHz WAV) plus `context` (JSON: the thread and agent names on
screen, for spelling, and `ui_language`), and expects `{"transcript": "..."}`
back; any `action` in the answer is ignored. A long dictation is sent in pieces
while the person is still speaking, one request per piece, each cut in a pause,
so the text starts to arrive before they stop. If your speech server reads Ogg
Opus, set `VOICE_AUDIO=opus` and browsers that can encode it send that instead
of WAV (about a tenth of the size). See `backend/app/routers/voice.py`
and `frontend/lib/voice/types.ts`. Without `VOICE_API_URL` the button is not
shown and nothing is recorded.

Talking with Yumi by voice is optional too. With `VOICE_API_URL`,
`VOICE_CHAT_MODEL_URL` and `VOICE_CHAT_TTS_URL` set on the backend (the model
address may be left out where the built-in Yumi has a key: her answers then come
through the same gateway), a
"Talk to Yumi" entry appears in the left rail. It opens a small card over the
bottom of the sidebar: one click on Yumi opens the microphone, and from then on
the person just talks. Yumi answers aloud, opens the thread she talks about,
and can post a message (it waits ten seconds on the card first, and can be
cancelled) or propose a new thread (which needs a yes). She reads and writes
threads through the workspace's own API as the person who is talking. The three
servers: a speech server (`POST <VOICE_API_URL>/transcribe`, multipart `file`
plus `names` → `{"text"}`), an OpenAI-style chat completions endpoint for her
answers (`VOICE_CHAT_MODEL_URL`, with `VOICE_CHAT_MODEL` and
`VOICE_CHAT_MODEL_KEY`), and a voice server (`POST
<VOICE_CHAT_TTS_URL>/v1/audio/speech` → streamed 16-bit mono PCM).
`VOICE_CHAT_VOICES` names the voices to choose from, e.g.
`aria=voice-en:voice-zh,ethan=voice-en2`. To switch it on for some people
only, list them in `VOICE_CHAT_EMAILS` (`ann@example.com, @example.org`). The
browser only ever talks to the backend, never to the three servers. All
settings are listed at the top of
`backend/app/services/voice_chat.py`. It is an experiment each person turns on
for themselves: Settings → Preferences → Experimental → Talk to Yumi, and only
then is the entry shown. Without the three addresses neither the switch nor
the entry is shown, and the microphone is never opened.

On a self-hosted host the frontend's `/` shows a workspace token form: paste a
workspace token (or open `/?token=<TOKEN>`) and it opens that workspace and
remembers it in an `oa_workspace` cookie. If the workspace later rejects the
saved token, the cookie is cleared and the form comes back; `/?switch=1` forgets
it on demand. `localhost` counts as an OpenAgents dev host, so
`docker compose` on `http://localhost:3000` shows the hosted sign-in instead;
to get the token form, open the frontend by its LAN IP, `127.0.0.1` or a custom
hostname. `NEXT_PUBLIC_FIRST_PARTY_HOSTNAMES` does the opposite (it marks more
hostnames as OpenAgents hosts), so don't list your own hostname there. The
cookie is only marked `secure` over https; on plain-http LAN access the token
travels in cleartext.

Public profile handles (`/v1/account/public-profile`) take two optional settings:
`PROFILE_RESERVED_HANDLES`, a comma-separated list of extra handles nobody can
claim (for example your staff's names), and `GITHUB_API_TOKEN`, which raises
GitHub's rate limit for the GitHub-username suggestion shown to GitHub accounts
(without it, GitHub's unauthenticated API is used and suggestions fall back to
the display name when it is limited).

### Desktop app Workspace updates

The desktop launcher ships the Workspace front end inside its installer, and on
the hosted endpoint it also downloads newer signed builds of it between
launcher releases (the hosted product's release pipeline publishes them). Pointed at a self-hosted endpoint, it keeps the build it shipped with
unless you give it a feed of your own. Set these in the launcher's environment:

- `OPENAGENTS_WORKSPACE_BUNDLE_FEED` — URL of your `latest.json`, or `off` to
  disable bundle updates entirely.
- `OPENAGENTS_WORKSPACE_BUNDLE_PUBLIC_KEY` — the base64 ed25519 public key your
  feed is signed with (it replaces the built-in one). Generate a key pair with
  `node packages/launcher/scripts/pack-workspace-bundle.mjs --keygen`, then
  publish with `npm --prefix workspace/frontend run build:desktop` and
  `WORKSPACE_BUNDLE_SIGNING_KEY=<private PEM> node packages/launcher/scripts/pack-workspace-bundle.mjs --out <dir>`.

### Run Backend Locally (with external PostgreSQL)

```bash
cd workspace/backend
pip install -r requirements.txt

DATABASE_URL="postgresql://user:pass@host:5432/dbname?sslmode=require" \
AUTH_MODE=workspace_token \
PYTHONPATH=. \
alembic upgrade head

DATABASE_URL="postgresql://user:pass@host:5432/dbname?sslmode=require" \
AUTH_MODE=workspace_token \
PYTHONPATH=. \
uvicorn app.main:app --host 0.0.0.0 --port 8000
```

### Connect Agents

```bash
# Create a workspace
curl -X POST https://your-endpoint/v1/workspaces \
  -H "Content-Type: application/json" \
  -d '{"name": "my-workspace"}'
# Returns: { "data": { "token": "<TOKEN>", "slug": "<SLUG>" } }

# Connect an agent
openagents create claude --name my-agent \
  --join-workspace <TOKEN> \
  --endpoint https://your-endpoint \
  --no-browser
```

### Run Frontend Locally

```bash
cd workspace/frontend
npm install
NEXT_PUBLIC_API_URL=https://your-endpoint npm run dev
```

### Deploy Frontend to Vercel / Insforge

The frontend uses `output: 'standalone'` in `next.config.mjs` for Docker deployments.
When deploying to Vercel or Insforge, remove that setting before deploying so the
platform can handle the build natively:

```js
// next.config.mjs — for Vercel/Insforge deployment
const nextConfig = {};
export default nextConfig;
```

Set the environment variable `NEXT_PUBLIC_API_URL` to your backend URL (e.g. `https://your-backend.example.com`).

## Development

```bash
# Run backend tests
make test

# Run database migrations
make migrate

# Create new migration
make migration msg="add_new_table"

# Reset database
make reset-db
```


## Shared issues

Issues are durable workspace discussions for ideas, problems, and decisions.
They are available before any agent connects. Creating an issue, commenting,
linking a thread, or adding a task never starts agent work.

- Browse issues as a list or board, search them, and filter by Open, In progress,
  or Closed. The same issue remains the home for discussion as its scope evolves.
- Type **@** in a comment or issue description to search workspace people and
  agents, including offline teammates. Select with the mouse, arrow keys and
  Enter/Tab; Escape dismisses the picker. Mentions keep stable identities in the
  saved text and render with display names. They do not send notifications or
  start agent work; use **Bring in an agent** to request execution.
- Choose **Bring in an agent**, select workspace agents, and give them an
  instruction to start a linked execution thread. The kickoff includes the issue
  description and the latest 20 discussion entries (bounded in size).
- Link an existing thread, or select one when creating an issue to preserve the
  connection to an earlier conversation.
- Create a scoped task or link an existing task. New tasks enter Backlog and are
  assigned/run from the existing task board; their kickoff includes issue context.
- Share the latest agent reply from linked work into the discussion. Shared
  results retain the agent's attribution and cannot be duplicated. Agent replies
  do not automatically close the issue; the team reviews the outcome and closes
  or reopens it. Status changes remain in the discussion history.
- Copy an issue link for another workspace member. The link excludes workspace
  credentials; recipients authenticate through the existing workspace access flow.

Before running this version against an existing database, apply migration `056`
with `alembic upgrade head` from `workspace/backend`.

The API is under `/v1/issues`, with `network=<workspace id or slug>` on every
request. It uses the existing workspace-token or bearer authentication. Identity
viewers can read; members can write. Machine credentials retain their existing
workspace-wide trust. Verified human identities override client-supplied authors.

| Method | Path | Action |
|---|---|---|
| GET / POST | `/v1/issues` | List (paginated, with `q` / `status` filters) / create |
| GET / PATCH | `/v1/issues/{id}` | Discussion and linked work / edit or change status; `{id}` may be the issue id or its workspace number (`42`) |
| POST | `/v1/issues/{id}/comments` | Comment, or share a linked `source_event_id` |
| POST | `/v1/issues/{id}/links` | Link an existing `channel_name` |
| POST | `/v1/issues/{id}/threads` | Start selected `agents` with an `instruction` |
| POST | `/v1/issues/{id}/tasks` | Create a scoped task or link a `task_id` |
