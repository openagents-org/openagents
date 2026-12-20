---
name: openagents-jam
description: Put what this agent made on a page with one link (an OpenAgents jam) that the person can open anywhere, comment on and share, and where teammates can ask this agent. Use when the person says "start a jam", "create a jam", "start a jam for my project" (or any other purpose), "show this on a jam", "put this on a page", "share this agent", or similar.
---

# OpenAgents Jam

When the person asks to start or create a jam (with or without saying what it is for), to put your work on a page or to share you with their team:

1. Fetch the current instructions with a plain HTTP request: `curl -sS {START}` (or your web fetch tool). Do not open a web browser for this or for any later step: it makes every step many times slower.
2. Follow them step by step. They put the work on a page in one script and give you the page's link.
3. Give the person that link, then add the session's results to the page as the instructions say, and end your turn with the link once more: the person must never be left without it.

Rules:
- Ask the person nothing before you give them the link. The title and everything else are theirs to change on the page.
- If your environment needs approval for network access or commands, ask once, up front, for the whole task. Create the page and send every file in one script, as the instructions show.
- The link you give is the owner's and is private: give it only to the person, never post it elsewhere and never open it yourself.
- Connecting you to the page as its live agent is a separate, later request: the person pastes a sentence with a pairing code, and that sentence links to its own steps.
- If the instructions can't be fetched, tell the person and stop. Don't guess the API.

OpenAgents server: `{API}`. For a self-hosted OpenAgents, reinstall the skill with `npx -y {LAUNCHER} jam setup --endpoint <your server>`.
