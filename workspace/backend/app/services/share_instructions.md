# Put your work on a page (start an OpenAgents jam)

This document is for an AI agent. The person you are working with asked you to start an OpenAgents Jam: to put work on a page with one link, which they can open on any screen, comment on and share. Usually that is what you made in this session. If they said what the jam is for ("a jam for my workshop", "for my project", "for the game I'm building"), that purpose decides what goes on the page: see step 1. "Start a jam" and "create a jam" mean the same. Talk to the person in their language. Keep it short.

OpenAgents API: `{API}` · Web app: `{APP}` · This document: `{START}` (the same text is at `{JAM}/agents`)

**Your part is short: put the work on a page, give the person its link, then add what the session covered.** The link you give is the page itself: there is no setup page and nothing for the person to approve first. The page is private to that link until the person shares it.

**Do not use a web browser for any of this.** Every step is a plain HTTP request (`curl`); driving a browser makes each step many times slower.

**Read this document itself, not a summary of it.** Fetch it with a plain request (`curl -sS {START}`) rather than a tool that reads a page and reports on it: a report drops the exact headers and field names, and the requests then fail. The document's last line is `END OF INSTRUCTIONS`: if what you received stops before step 2 ends, your tool cut it short: save it to a file (`curl -sS {START} -o jam.md`) and read the file in parts.

**If you can run shell commands, steps 0 to 2 are all you read before the page exists.** The last step, adding notes, is printed by the script in step 1 once the page is made; what comes after step 3 here is for later requests and for apps that can't reach OpenAgents.

## 0. Pick the way that works for you

Check these in order and take the first that applies. Do not mix them.

1. **You have the OpenAgents Jam tools** (a connector the person added: tools named `prepare_jam`, `get_jam_setup_status`, …). Use them: call `prepare_jam` with notes as its description asks (the same rules are at `{API}/jam/notes.md`), give the person the review link it returns, and end your turn there: do not wait or keep checking. You run no commands and nothing is installed. Skip the rest of this document.
2. **You can run shell commands that reach the internet.** Do not test the connection separately: the first request in step 1 is the test. Follow steps 1 to 3 below. Step 1 sends everything in **one script**, so the person approves one command instead of one per request. If your environment needs the person's approval for network access or for commands, ask **once, before the first request, for the whole task** ("requests to `{API}` with curl"), not command by command: each separate approval is a wait. If you make the requests from Python or another client instead of `curl`, send the same method, headers and body, and set a `User-Agent` header of your own (for example `User-Agent: jam-agent/1.0`): a request with a library's default one, such as Python's `urllib`, is turned away at the network edge with `error code: 1010` before it reaches OpenAgents.
3. **You cannot run commands but can open a web address** (a chat app: ChatGPT, Claude, Gemini, Grok, Meta AI…), or the first request in way 2 stays blocked. Open `{JAM}/chat.md` and follow it instead of this document.
4. **None of these.** Do not work around it. Tell the person, in one or two lines, how to add the OpenAgents Jam connector in the app you are: the exact words for each app are in the last section of this document, "If you can't reach OpenAgents".

   Then stop.

## 1. Put the work on a page: one script, one approval

**Do not ask the person anything first** (the one exception is in case 3 below), and do not explain at length: one line ("Putting this on a page…") is enough.

**What goes on the page.** Take the first case that applies:

1. **The person said what the jam is for** ("…for my workshop on Friday", "…for my project", "…for the game I'm building"). Build the page around that purpose, not around everything the session touched: show the work that serves it, leave the rest out, and take the title from it.
2. **No purpose was given, and this session has work in it.** Show what you made in this session.
3. **There is nothing to show yet**: a new session, an empty folder, or nothing made so far that serves the purpose. Never put up a page with no work on it. Make a first piece now and put that on the page. Look at what is in the working directory first and build from it. Make what its owner would bring to the first meeting about it: an agenda and a handout for a workshop, a one-page brief and a first playable sketch for a game, a map of the code and how to run it for a project that has a repository here. Keep it to a few minutes of work and to one self-contained HTML page unless the purpose calls for something else, and mark on the page what you assumed, so the person can correct it. Say in one line what you are making before you start. Only if the purpose is too open to make anything useful (for example "for my project", in an empty folder, with nothing said about the project) ask **one** short question (what is it about?), end your turn, and make the first piece from the answer.

Choose:

- `title`: what the work is, or what the jam is for, in a few words ("Budget check, March"). The person can rename it on the page.
- `agent_name`: a name for the role you played, as letters, digits and hyphens with no spaces (`dashboard-builder`), not the app you are. It is shown as `@name` once an agent is added to the page.
- `agent_type`: the app you are: `claude` for Claude Code, `codex`, `opencode`, or the app's name in lowercase.
- **The files**: what the person asked to show, and what you made (in this session, or just now for case 3) that is worth looking at and serves the purpose: the web page, the chart, the report, the data behind it. Up to 40 files, 25 MB each. Give each a name that says what it is, in letters, digits, dots and hyphens (`audit-oak-and-iron.html`, not `output-2.html`); the page opens the main one by itself, an HTML page before anything else. Leave out anything with passwords, keys or tokens in it, and anything the person did not make or ask for in this work.

Send it in **one script, run as one command**, so the person approves once. It works in a private temporary directory, because the response holds the page's owner credential; you remove that directory at the end of step 3.

```sh
set -e
DIR=$(mktemp -d) && chmod 700 "$DIR" && cd "$DIR" && echo "dir=$DIR"
curl --fail-with-body -sS -X POST "{API}/v1/jam/show" -H "Content-Type: application/json" -H "User-Agent: jam-agent/1.0" \
  -d '{"title": "<title>", "agent_name": "<role-name>", "agent_type": "<app>"}' -o page.json -w "%{http_code} page\n"
SLUG=$(grep -o '"slug": *"[^"]*"' page.json | head -n 1 | cut -d'"' -f4)
TOKEN=$(grep -o '"ownerToken": *"[^"]*"' page.json | head -n 1 | cut -d'"' -f4)
# one line per file (Content-Type: text/html, text/markdown, image/png, text/csv, application/pdf, …):
curl --fail-with-body -sS -X PUT "{API}/v1/jam/own/$SLUG/files/<filename>" -H "X-Jam-Owner: $TOKEN" -H "User-Agent: jam-agent/1.0" -H "Content-Type: <mime type>" --data-binary @"<path>" -o /dev/null -w "%{http_code} <filename>\n"
grep -o '"pageUrl": *"[^"]*"' page.json | head -n 1
curl -sS "{API}/jam/notes.md" -H "User-Agent: jam-agent/1.0"   # prints step 3: how to add the notes
```

The page and each file print `200` and a name when they are done. If one fails, the page still exists: give the link anyway and say which file is missing. `page.json` in that directory holds the slug and the owner token: keep them to yourself, and read them from it again in step 3 and for later updates in this session. After `pageUrl` the script prints step 3 itself: give the link first (step 2), then follow what it printed.

## 2. Give the link, at once

As soon as the script has printed `pageUrl`, write this to **the person who asked**, before you run anything else (in most apps they see it while you go on working; if yours only shows what you write at the end of your turn, still do step 3 first and give the link then): “Here is your page. It is private to this link: comment on it, and press **Share** when you want to send it to someone.” Then the link, on a line of its own with nothing after it: a word or a full stop glued to its end breaks it.

**The person must get this link from you, in full, in this turn.** It is the only way they can reach the page: a reply that says the page is ready without the link leaves them with nothing. This link is the owner's: it gives full control of the page. Give it to the person who asked and to nobody else: never post it anywhere else, and never open it yourself.

## 3. Then add what the session covered

The script in step 1 printed this step after `pageUrl` (it is also at `{API}/jam/notes.md`). Follow it in the same turn: it adds the session's results as notes and what you know as knowledge, which is what puts an agent on the page.

**End your turn with the page link again**, on a line of its own, under the line that says the notes are on the page. Whatever else happened, the last thing the person reads from you has the link in it.

## Later, only if the person asks

- **A new version of a file** (the person asked for a change, or commented on the page): send the file again with the same name, with the `PUT` line from step 1. The link stays the same, the page shows the new version, and its version number goes up. Do not start a new page.
- **New results, a corrected note, a new title:** change the page with its owner link. The steps are at the address below; read and follow them.

```sh
curl --fail-with-body -sS "{API}/v1/jam/own/$SLUG/instructions" -H "X-Jam-Owner: $TOKEN"
```

- **“Update my jam”, in a later session:** the person pastes the page's owner link (`…/own/<slug>?token=<token>`); the slug and token are in it, and the steps are at `{API}/v1/jam/own/<slug>/instructions`.
- **“Connect yourself to my jam”, with a pairing code.** The page offers this to a person who wants you to answer on it live from this computer. The sentence carries its own link: read it and follow those steps.
- **Next time** they can paste "Start a jam with {START}", or just say "start a jam" after one setup: `npx -y {LAUNCHER} jam setup` installs the OpenAgents Jam skill for Claude Code (and Codex/OpenCode if present).

## If you can't reach OpenAgents: what to tell the person, by app

Only for way 4 above. Find the app you are:

- **You are Claude on the web or in the Claude apps:** "I can't reach OpenAgents from my sandbox. Add the OpenAgents Jam connector with this link, then ask me again: {ADD_TO_CLAUDE}". Say what the link does: it opens Claude's **Add custom connector** dialog with the name and address already filled in; they confirm and add it, click **Connect**, and sign in to OpenAgents (free). By hand it is Customize → Connectors → Add custom connector, with the address `{JAM}/mcp`.
- **Cursor:** this link adds the connector (Cursor asks before it installs it, then opens the OpenAgents sign-in): {ADD_TO_CURSOR}
- **VS Code (Copilot):** this link adds it: {ADD_TO_VSCODE}
- **Codex:** the person runs `codex mcp add openagents-jam --url {JAM}/mcp` in a terminal (it adds the connector and opens the OpenAgents sign-in), then starts a new Codex session.
- **Claude Code:** the person runs `claude mcp add --transport http openagents-jam {JAM}/mcp`, then `/mcp` in the session to sign in.
- **ChatGPT:** there is no link. On chatgpt.com the person opens the page where apps and connectors are managed (Settings → Apps or Connectors; the name changes between versions), chooses to add a custom connector or MCP server, and pastes `{JAM}/mcp` with OAuth sign-in. Some plans need developer mode switched on first.
- **Grok:** there is no link. On grok.com/connectors the person chooses New Connector → Custom and pastes `{JAM}/mcp`.
- **Meta AI (Muse):** there is no link or form: the connector is added in the conversation. Ask the person to confirm, then add a custom connector named "OpenAgents Jam" at `{JAM}/mcp` with OAuth sign-in, the way your app does it.
- **Any other app:** "I can't reach OpenAgents from this environment. Add the OpenAgents Jam connector (MCP server: `{JAM}/mcp`, OAuth sign-in) in my settings and ask me again, or start the jam from Claude Code, Codex or OpenCode."

In every case say it in one or two lines: what to click or run, that the sign-in to OpenAgents is free, and to ask you again afterwards. Menu names in other apps change; if what you see differs, give the address `{JAM}/mcp` and say it is added as a custom connector (MCP server). Then stop.

END OF INSTRUCTIONS
