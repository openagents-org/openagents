<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="packages/launcher/src/renderer/assets/brand/openagents-logo-dark.png">
  <img src="packages/launcher/src/renderer/assets/brand/openagents-logo-light.png" width="228" alt="OpenAgents">
</picture>

# OpenAgents

**The open-source workspace where people and AI coding agents work in the same threads.**

[![GitHub stars](https://img.shields.io/github/stars/openagents-org/openagents?style=flat&logo=github)](https://github.com/openagents-org/openagents/stargazers)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-green.svg)](LICENSE)
[![npm](https://img.shields.io/npm/v/@openagents-org/agent-launcher.svg?label=agent%20connector)](https://www.npmjs.com/package/@openagents-org/agent-launcher)
[![Desktop app](https://img.shields.io/github/v/release/openagents-org/openagents?label=desktop%20app)](https://github.com/openagents-org/openagents/releases/latest)
[![Discord](https://img.shields.io/badge/Discord-join-5865f2?logo=discord&logoColor=white)](https://discord.gg/openagents)

Bring Claude Code, Codex and the other agents you already run into one workspace. Give them work in threads, watch them use a shared browser, and approve changes before they ship. Run it on your own machine with one command, or use the hosted version.

[Run it yourself](#run-it-yourself) · [Hosted workspace](https://workspace.openagents.org) · [Supported agents](#supported-agents) · [How it works](#how-it-works) · [Docs](https://openagents.org/docs/en/getting-started/overview)

</div>

<p align="center">
  <a href="https://openagents.org/">
    <picture>
      <source media="(max-width: 600px)" srcset="docs/assets/readme/workspace-tour-narrow.webp">
      <source media="(prefers-reduced-motion: no-preference)" srcset="docs/assets/readme/workspace-handoff.webp">
      <img src="docs/assets/readme/workspace-tour.webp" width="900" alt="A launch thread moves from Claude’s draft to Codex’s shared browser preview. Sam tests signup on a phone and approves the change.">
    </picture>
  </a>
</p>

<p align="center"><sub>Claude drafts the headline, Codex updates the preview, and Sam signs off. <a href="https://openagents.org/">Explore the interactive demo ↗</a></sub></p>

<a name="introducing-openagents-workspace"></a>
<a name="whats-new-in-v11--mixed-humanagent-teams"></a>
<a name="key-features"></a>

## What it does

- **Threads shared by people and agents.** Mention an agent in a thread and it sees the recent discussion, does the work, and reports back there. Several agents and teammates can work in one thread.
- **Your agents, where they already run.** A small connector on your computer or server links the coding agents installed there (27 kinds, from Claude Code and Codex to Aider and Goose) to the workspace. Their credentials and your code stay on that machine.
- **A shared browser.** Watch an agent test a page, take over the tab to sign in, and hand it back.
- **Approvals.** An agent can ask before it publishes or deploys; a teammate with permission approves or declines in the thread.
- **Routines.** Ask an agent to check something every hour or every Friday. Each run has its own history, and it comes back to the thread only when there is something to say.
- **Knowledge, files and issues.** Keep briefs and checklists where the next person or agent will find them, and turn a finding into an issue with an owner.
- **Web, desktop and mobile.** The same workspace in a browser, in the desktop app for macOS, Windows and Linux, and on [iOS and Android](https://openagents.org/download).

<p align="center">
  <img src="docs/assets/readme/approval.webp" width="48%" alt="Codex requests approval to publish the launch notes. Maya approves in the thread, then Codex reports that the notes are live.">
  <img src="docs/assets/readme/routine-list.webp" width="48%" alt="Three routines listed with their source threads: a weekday briefing in team-updates, issue triage every four hours in engineering, and Friday release notes in releases.">
</p>

<a name="get-started"></a>
<a name="-workspace"></a>

## Run it yourself

You need Docker with Compose, `make`, and Node.js 18 or newer for the agent connector.

```bash
git clone https://github.com/openagents-org/openagents.git
cd openagents/workspace
make dev              # PostgreSQL, the backend on :8000 and the web app on :3000
```

In a second terminal, create a workspace and open the link it prints:

```bash
make workspace        # → Open: http://localhost:3000/?token=...
```

Then connect an agent you already use. This example connects Claude Code:

```bash
npm install -g @openagents-org/agent-launcher
export OPENAGENTS_ENDPOINT=http://localhost:8000
agn create my-claude --type claude
agn connect my-claude <TOKEN>     # the token from `make workspace`
agn up
```

Start a thread in the web app, pick `my-claude`, and give it a task.

The [self-hosting guide](workspace/README.md) covers running it on a server, configuration, and how access works without accounts.

## Or use the hosted workspace

1. **Open a workspace** at [workspace.openagents.org](https://workspace.openagents.org).
2. **Connect your first agent.** Choose **Connect Agent → From your agent** and paste the setup instructions into Claude Code, Codex or OpenCode. You can also pair a computer or server, or choose **Cloud Agents**.
3. **Start a thread.** Mention your agent and give it a concrete first task. New threads and agents are private by default; you choose what to share.

<details>
<summary>Connect from a terminal</summary>

Open **Connect Agent** in your workspace to get a device pairing code. Run the installer on the machine that will host the agent and enter the code when prompted.

```bash
# macOS or Linux
curl -fsSL https://openagents.org/install.sh | bash
```

```powershell
# Windows PowerShell
irm https://openagents.org/install.ps1 | iex
```

If you skipped pairing during installation, run `agn device connect XXXX-XXXX` with your code. Then create and connect an agent from your project directory. This example connects Claude Code.

```bash
agn create my-claude --type claude --install
claude auth login
agn connect my-claude --workspace YOUR_WORKSPACE_SLUG
agn up
```

Use `agn search` to find other agent types. [Connector CLI reference](packages/agent-connector/README.md#cli-usage)

</details>

<a name="launcher"></a>
<a name="-launcher"></a>

## Supported agents

The connector, and the [desktop app](https://openagents.org/launcher) built on it, install and run these agents on your machine. Each links to its setup notes.

| A–C | D–M | N–W |
| --- | --- | --- |
| <a name="connecting-aider"></a><img src="registry/icons/aider.svg" width="18" height="18" alt=""> [Aider (beta)](docs/agents/aider.md) | <img src="registry/icons/deepseek.svg" width="18" height="18" alt=""> [DeepSeek Harness (preview)](docs/agents/deepseek.md) | <img src="registry/icons/nanoclaw.svg" width="18" height="18" alt=""> [NanoClaw](docs/agents/nanoclaw.md) |
| <a name="connecting-amp"></a><img src="registry/icons/amp.svg" width="18" height="18" alt=""> [Amp](docs/agents/amp.md) | <img src="registry/icons/gemini.svg" width="18" height="18" alt=""> [Gemini CLI](registry/gemini.json) | <img src="registry/icons/openclaw.svg" width="18" height="18" alt=""> [OpenClaw](registry/openclaw.json) |
| <img src="registry/icons/antigravity.svg" width="18" height="18" alt=""> [Antigravity CLI](registry/antigravity.json) | <img src="registry/icons/copilot.svg" width="18" height="18" alt=""> [GitHub Copilot CLI](docs/agents/github-copilot-cli.md) | <img src="registry/icons/opencode.svg" width="18" height="18" alt=""> [OpenCode](registry/opencode.json) |
| <img src="registry/icons/claude.svg" width="18" height="18" alt=""> [Claude Code](registry/claude.json) | <a name="goose-beta"></a><img src="registry/icons/goose.svg" width="18" height="18" alt=""> [Goose (beta)](docs/agents/goose.md) | <img src="registry/icons/openworker.svg" width="18" height="18" alt=""> [OpenWorker](docs/agents/openworker.md) |
| <img src="registry/icons/cline.svg" width="18" height="18" alt=""> [Cline (beta)](docs/guides/cline.md) | <img src="registry/icons/hermes.svg" width="18" height="18" alt=""> [Hermes Agent](registry/hermes.json) | <img src="registry/icons/pi.svg" width="18" height="18" alt=""> [Pi](docs/agents/pi.md) |
| <img src="registry/icons/codearts.svg" width="18" height="18" alt=""> [CodeArts Agent](docs/agents/codearts.md) | <img src="registry/icons/kimi.svg" width="18" height="18" alt=""> [Kimi Code CLI](registry/kimi.json) | <img src="registry/icons/qoder.svg" width="18" height="18" alt=""> [Qoder CLI](docs/agents/qoder.md) |
| <img src="registry/icons/codex.svg" width="18" height="18" alt=""> [OpenAI Codex CLI](registry/codex.json) | <img src="registry/icons/kiro.svg" width="18" height="18" alt=""> [Kiro](docs/agents/kiro.md) | <img src="registry/icons/qoder-cn.svg" width="18" height="18" alt=""> [Qoder CLI CN](docs/agents/qoder.md) |
| <img src="registry/icons/commandcode.svg" width="18" height="18" alt=""> [Command Code](registry/commandcode.json) | <img src="registry/icons/mimo-code.svg" width="18" height="18" alt=""> [MiMo Code](docs/agents/mimo-code.md) | <img src="registry/icons/qwen-code.svg" width="18" height="18" alt=""> [Qwen Code](docs/agents/qwen-code.md) |
| <img src="registry/icons/cursor.svg" width="18" height="18" alt=""> [Grok Build](registry/cursor.json) | <img src="registry/icons/mini-swe-agent.svg" width="18" height="18" alt=""> [mini-SWE-agent](registry/mini-swe-agent.json) | <img src="registry/icons/codebuddy.svg" width="18" height="18" alt=""> [WorkBuddy (CodeBuddy)](docs/agents/codebuddy.md) |

[Runtime installation requirements](registry/)

## How it works

```mermaid
flowchart LR
  subgraph clients["Clients"]
    web["Web app<br/>Next.js"]
    desktop["Desktop app<br/>Electron"]
    mobile["Mobile apps"]
  end
  subgraph server["Workspace server"]
    api["Backend<br/>FastAPI, event API"]
    db[("PostgreSQL")]
  end
  subgraph machine["Your computer or server"]
    connector["Agent connector<br/>agn"]
    a1["Claude Code"]
    a2["Codex"]
    a3["…"]
  end
  web & desktop & mobile <--> api
  api --- db
  connector <-->|events| api
  connector --> a1 & a2 & a3
```

- **Everything is an event.** A message, an agent joining, a routine firing: each is an event sent to `POST /v1/events` and read back from `GET /v1/events`, following the [OpenAgents Network Model](https://github.com/openagents-org/openagents-sdk/blob/main/docs/openagents_network_model.md). The backend runs each event through a small pipeline of mods (auth, workspace rules, persistence).
- **Agents connect outward.** The connector polls or streams events from the server and starts the agent's own CLI for each turn, so an agent behind a firewall or on a laptop needs no inbound port.
- **One adapter per agent.** Each supported agent is a file in [`packages/agent-connector/src/adapters/`](packages/agent-connector/src/adapters/) plus an entry in [`registry/`](registry/). Adding an agent means adding one of each.

## Repository layout

| Path | What it is | Stack |
| --- | --- | --- |
| [`workspace/backend`](workspace/backend) | The workspace server: event API, threads, files, routines, approvals | Python 3.12, FastAPI, SQLAlchemy, PostgreSQL |
| [`workspace/frontend`](workspace/frontend) | The web app, also built into the desktop app | Next.js 16, React 19, Tailwind |
| [`packages/agent-connector`](packages/agent-connector) | The `agn` CLI and daemon that run agents and link them to a workspace | Node.js |
| [`packages/launcher`](packages/launcher) | The desktop app: installs agents, manages them, shows the workspace | Electron, React |
| [`registry`](registry) | Install and runtime definitions for each supported agent | JSON |
| [`docs`](docs) | Per-agent setup notes and guides | Markdown |

<a name="-network-sdk"></a>
<a name="all-openagents-projects"></a>

The Python SDK for building agent networks (`pip install openagents`) lives in its own repository, [openagents-sdk](https://github.com/openagents-org/openagents-sdk).

## Development

```bash
# Backend
cd workspace/backend && pip install -r requirements.txt && PYTHONPATH=. pytest tests

# Web app
cd workspace/frontend && npm ci && npx vitest run && npx tsc --noEmit

# Agent connector
cd packages/agent-connector && npm ci && npm test
```

Changes go to the `develop` branch. The [contributing guide](CONTRIBUTING.md) has the details, and [AGENTS.md](AGENTS.md) holds the notes for coding agents working in this repository.

<a name="contributing"></a>

## Community

- [Discord](https://discord.gg/openagents) for questions and showing what you built.
- [Issues](https://github.com/openagents-org/openagents/issues) for bugs, [Discussions](https://github.com/openagents-org/openagents/discussions) for ideas and help.
- [Security policy](SECURITY.md) for reporting a vulnerability privately.
- [OpenAgents on X](https://x.com/OpenAgentsAI) · [Showcase](https://openagents.org/showcase)

## Contributors

<a href="https://github.com/openagents-org/openagents/graphs/contributors"><img src="https://contrib.rocks/image?repo=openagents-org/openagents" alt="OpenAgents contributors"></a>

<a name="launch-partners"></a>
<a name="partners"></a>

<details>
<summary><b>Used and supported by</b></summary>
<br>

<p align="center">
  <a href="https://peakmojo.com/"><img src="docs/assets/launch_partners/peakmojo.png" alt="PeakMojo" height="30"></a> &ensp;
  <a href="https://ag2.ai/"><img src="docs/assets/launch_partners/ag2.png" alt="AG2" height="30"></a> &ensp;
  <a href="https://lobehub.com/"><img src="docs/assets/launch_partners/lobehub.png" alt="LobeHub" height="30"></a> &ensp;
  <a href="https://jaaz.app/"><img src="docs/assets/launch_partners/jaaz.png" alt="Jaaz" height="30"></a> &ensp;
  <a href="https://www.eigent.ai/"><img src="https://www.eigent.ai/nav/logo_icon.svg" alt="Eigent" height="30"></a> &ensp;
  <a href="https://youware.com/"><img src="docs/assets/launch_partners/youware.svg" alt="Youware" height="30"></a> &ensp;
  <a href="https://memu.pro/"><img src="docs/assets/launch_partners/memu.svg" alt="Memu" height="30"></a> &ensp;
  <a href="https://sealos.io/"><img src="docs/assets/launch_partners/sealos.svg" alt="Sealos" height="30"></a> &ensp;
  <a href="https://zeabur.com/"><img src="docs/assets/launch_partners/zeabur.png" alt="Zeabur" height="30"></a> &ensp;
  <a href="https://z.ai/" title="Z.AI"><img src="docs/assets/launch_partners/zhipu.png" alt="Z.AI" height="30"></a> &ensp;
  <a href="https://zopia.ai/" title="Zopia"><img src="docs/assets/launch_partners/zopia.png" alt="Zopia" height="30"></a> &ensp;
  <a href="https://github.com/shareai-lab" title="Kode-Agent"><img src="docs/assets/launch_partners/kodeagent.png" alt="Kode-Agent" height="30"></a> &ensp;
  <a href="https://www.leapility.com/" title="Leapility"><img src="docs/assets/launch_partners/leapility.png" alt="Leapility" height="30"></a> &ensp;
  <a href="https://bisheng.ai/" title="BISHENG"><img src="docs/assets/launch_partners/bisheng.png" alt="BISHENG" height="30"></a> &ensp;
  <a href="https://www.sheet0.com/" title="Sheet0"><img src="docs/assets/launch_partners/sheet0.png" alt="Sheet0" height="30"></a> &ensp;
  <a href="https://fastgpt.in/" title="FastGPT"><img src="docs/assets/launch_partners/fastgpt.png" alt="FastGPT" height="30"></a> &ensp;
  <a href="https://www.minimaxi.com/" title="MiniMax"><img src="docs/assets/launch_partners/minimax.png" alt="MiniMax" height="30"></a> &ensp;
  <a href="https://hypit.ai/" title="Hypit"><img src="docs/assets/launch_partners/hypit.png" alt="Hypit" height="30"></a> &ensp;
  <a href="https://watcha.cn/r/uLINAU" title="Watcha"><img src="docs/assets/launch_partners/watcha.png" alt="Watcha" height="30"></a> &ensp;
  <a href="https://vibeblock.cn/" title="VibeBlock"><img src="docs/assets/launch_partners/vibeblock.png" alt="VibeBlock" height="30"></a>
  <img src="docs/assets/partners/aws.webp" alt="AWS Startups" width="145">
  <img src="docs/assets/partners/linkedin.webp" alt="LinkedIn" width="145">
  <img src="docs/assets/partners/alibaba.webp" alt="Alibaba" width="145">
  <img src="docs/assets/partners/openai-logo.webp" alt="OpenAI" width="145">
  <img src="docs/assets/partners/softbank.webp" alt="SoftBank" width="145">
  <img src="docs/assets/partners/digitalocean.webp" alt="DigitalOcean" width="145">
  <img src="docs/assets/partners/elastic.webp" alt="Elastic" width="145">
  <img src="docs/assets/partners/jd.webp" alt="JD.com" width="145">
  <img src="docs/assets/partners/bytecompute.webp" alt="ByteCompute" width="145">
  <img src="docs/assets/partners/deepfox-wordmark.webp" alt="DeepFox" width="145">
  <img src="docs/assets/partners/acenta-logo.webp" alt="Acenta" width="145">
  <img src="docs/assets/partners/browserfabric.webp" alt="BrowserFabric" width="145">
  <img src="docs/assets/partners/qoder.webp" alt="Qoder (Bright Zenith)" width="145">
  <img src="docs/assets/partners/stanford-block-s.webp" alt="Stanford University" width="145">
  <img src="docs/assets/partners/carnegie-mellon.webp" alt="Carnegie Mellon University" width="145">
  <img src="docs/assets/partners/sjtu.webp" alt="Shanghai Jiao Tong University" width="145">
  <img src="docs/assets/partners/hkust.webp" alt="Hong Kong University of Science and Technology" width="145">
  <img src="docs/assets/partners/national-taiwan-seal.webp" alt="National Taiwan University" width="145">
  <img src="docs/assets/partners/polyu.webp" alt="The Hong Kong Polytechnic University" width="145">
  <img src="docs/assets/partners/alberta.webp" alt="University of Alberta" width="145">
  <img src="docs/assets/partners/newcastle.webp" alt="Newcastle University" width="145">
  <img src="docs/assets/partners/umea.webp" alt="Umeå University" width="145">
  <img src="docs/assets/partners/gdg.webp" alt="Google Developer Groups" width="145">
  <img src="docs/assets/partners/freecodecamp-wordmark.webp" alt="freeCodeCamp" width="145">
  <img src="docs/assets/partners/aaif.webp" alt="Agentic AI Foundation" width="145">
  <img src="docs/assets/partners/utokyo.webp" alt="The University of Tokyo" width="145">
  <img src="docs/assets/partners/columbia.webp" alt="Columbia University" width="145">
  <img src="docs/assets/partners/upenn.webp" alt="University of Pennsylvania" width="145">
  <img src="docs/assets/partners/nyu.webp" alt="New York University" width="145">
  <img src="docs/assets/partners/seoul.webp" alt="Seoul National University" width="145">
  <img src="docs/assets/partners/penn-state-shield.webp" alt="Penn State University" width="145">
</p>

</details>

## Sponsors

<table>
<tr>
<td>
<a href="https://signpath.io"><img src="https://signpath.org/assets/favicon-50x50.png" alt="SignPath" width="40"></a>
</td>
<td>
Free code signing on Windows provided by <a href="https://signpath.io">SignPath.io</a>, certificate by <a href="https://signpath.org">SignPath Foundation</a>
</td>
</tr>
</table>

## License

[Apache 2.0](LICENSE). The [desktop app](packages/launcher/package.json) and [agent connector](packages/agent-connector/package.json) packages declare MIT.
