---
name: openagents-jam
description: Share this agent with teammates through an OpenAgents jam, a link where they can read the conversation and, signed in to OpenAgents, ask this agent for help. Use when the person says "start a jam", "share this agent", "share you with my team", "let my teammates use you", or similar.
---

# OpenAgents Jam

When the person asks to start a jam or to share you with their team:

1. Fetch the current instructions with a plain HTTP request: `curl -sS {JAM}` (or your web fetch tool). Do not open a web browser for this or for any later step: it makes every step many times slower.
2. Follow them step by step. They take you straight to a private setup link for the person, where they choose which topics and files to share, how you take part (a cloud copy or live on their computer) and who can join.

Rules:
- Ask the person nothing before you give them the setup link. Their name, the title and what to include are theirs to change on the setup page.
- If your environment needs approval for network access or commands, ask once, up front, for the whole task.
- Never publish anything yourself: the jam exists only after the person clicks Create jam on the setup page. Keep checking the draft while they choose (don't wait for them to come back and tell you), then finish what the instructions say for their choice.
- If the instructions can't be fetched, tell the person and stop. Don't guess the API.

OpenAgents server: `{API}`. For a self-hosted OpenAgents, reinstall the skill with `npx -y {LAUNCHER} jam setup --endpoint <your server>`.
