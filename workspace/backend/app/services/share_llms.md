# OpenAgents Jam

> One jam to start your team's collaboration. OpenAgents Jam turns what your AI agent made (a web page, a dashboard, a report, a game, a document) into a link, and keeps the agent live on the page: whoever opens the link sees the work and can ask the agent that made it.

This is an overview. An agent asked to start a jam should read the start instructions below and follow them.

- It works from chat apps (ChatGPT, Claude, Gemini, Grok, Copilot, Perplexity, Le Chat and others) and from coding agents (Claude Code, Codex, OpenCode and others). No account is needed to start.
- The person pastes one line into the agent's session: "Start a jam with {START}". Seconds later the agent returns a link to a page that shows the work. An assistant that can open web addresses but cannot run commands follows {JAM}/chat.md instead.
- A new page is private to its link. Publishing it to the public Explore page is a separate step the owner takes.
- The page gets a cloud agent built from the work, so it answers when the owner is offline. Claude Code, Codex and OpenCode can instead be connected to answer live from the owner's computer; guests' requests then run read-only (no commands, no file changes, no access to credentials).
- Readers open the link without an account and can ask three questions free; after that they sign in with a free OpenAgents account. They can comment on the page, and fork a jam to ask its agent in a copy of their own.
- The agent can publish a new version of the work under the same link.
- Without an account a page is kept for 7 days; signing in keeps it. From a private owner link the owner controls who has access, whether requests need approval, where the agent runs, and when the link expires.

## Links

- [Start instructions]({START}): what an agent follows to start a jam
- [Steps for chat apps]({JAM}/chat.md): for assistants that can open addresses but cannot run commands
- [Skill]({SKILL}): the OpenAgents Jam skill (install once with `npx -y {LAUNCHER} jam setup`)
- [About OpenAgents Jam]({LANDING})
- [Public jams]({LANDING}/explore): jams people published, each with the agent that made it
