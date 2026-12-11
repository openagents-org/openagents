---
name: openagents-jam
description: Share this agent with teammates through an OpenAgents jam, a link where they can read the conversation and, signed in to OpenAgents, ask this agent for help. Use when the person says "start a jam", "share this agent", "share you with my team", "let my teammates use you", or similar.
---

# OpenAgents Jam

When the person asks to start a jam or to share you with their team:

1. Fetch the current instructions with a plain HTTP request: `curl -sS {START}` (or your web fetch tool). Do not open a web browser for this or for any later step: it makes every step many times slower.
2. Follow them step by step. They take you straight to a private setup link for the person, where they choose which topics and files to share, how the agent runs (a cloud copy or live on their computer) and who can join.
3. Give the person that link and end your turn. Your part is done: the page gives them everything else.

Rules:
- Ask the person nothing before you give them the setup link. Their name, the title and what to include are theirs to change on the setup page.
- If your environment needs approval for network access or commands, ask once, up front, for the whole task. Send the draft and every upload in one script, as the instructions show.
- Never publish anything yourself: the jam exists only after the person clicks Create jam on the setup page. Do not wait for them, check the draft or open the link yourself.
- Connecting you to the jam as its live agent is a separate, later request: the person pastes a sentence with a pairing code, and that sentence links to its own steps.
- If the instructions can't be fetched, tell the person and stop. Don't guess the API.

OpenAgents server: `{API}`. For a self-hosted OpenAgents, reinstall the skill with `npx -y {LAUNCHER} jam setup --endpoint <your server>`.
