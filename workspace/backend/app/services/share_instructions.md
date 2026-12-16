# Put your work on a page (start an OpenAgents jam)

This document is for an AI agent. The person you are working with asked you to start an OpenAgents Jam: to put what you made in this session on a page with one link, which they can open on any screen, comment on and share. Talk to the person in their language. Keep it short.

OpenAgents API: `{API}` · Web app: `{APP}` · This document: `{START}` (the same text is at `{JAM}/agents`)

**Your part is short: put the work on a page, give the person its link, then add what the session covered.** The link you give is the page itself: there is no setup page and nothing for the person to approve first. The page is private to that link until the person shares it.

**Do not use a web browser for any of this.** Every step is a plain HTTP request (`curl`); driving a browser makes each step many times slower.

**If you can run shell commands, steps 0 to 3 are all you need**; what comes after them is for later requests and for apps that can't reach OpenAgents. The document's last line is `END OF INSTRUCTIONS`: if what you received stops before step 3 ends, your tool cut it short: save it to a file (`curl -sS {START} -o jam.md`) and read the file in parts.

## 0. Pick the way that works for you

Check these in order and take the first that applies. Do not mix them.

1. **You have the OpenAgents Jam tools** (a connector the person added: tools named `prepare_jam`, `get_jam_setup_status`, …). Use them: call `prepare_jam` with the notes described in step 3 below, give the person the review link it returns, and end your turn there: do not wait or keep checking. You run no commands and nothing is installed. Skip the rest of this document except step 3's description of notes.
2. **You can run shell commands that reach the internet.** Do not test the connection separately: the first request in step 1 is the test. Follow steps 1 to 3 below. Step 1 sends everything in **one script**, so the person approves one command instead of one per request. If your environment needs the person's approval for network access or for commands, ask **once, before the first request, for the whole task** ("requests to `{API}` with curl"), not command by command: each separate approval is a wait. If you make the requests from Python or another client instead of `curl`, send the same method, headers and body, and set a `User-Agent` header of your own (for example `User-Agent: jam-agent/1.0`): a request with a library's default one, such as Python's `urllib`, is turned away at the network edge with `error code: 1010` before it reaches OpenAgents.
3. **Neither.** You cannot run commands at all, or the first request hangs or is blocked after the person allowed network access. Try it once more at most, and do not work around it. Tell the person, in one or two lines, how to add the OpenAgents Jam connector in the app you are: the exact words for each app are in the last section of this document, "If you can't reach OpenAgents".

   Then stop.

## 1. Put the work on a page: one script, one approval

**Do not ask the person anything first**, and do not explain at length: one line ("Putting this on a page…") is enough.

Choose:

- `title`: what the work is, in a few words ("Budget check, March"). The person can rename it on the page.
- `agent_name`: a name for the role you played, as letters, digits and hyphens (`dashboard-builder`), not the app you are. It is shown as `@name` once an agent is added to the page.
- `agent_type`: the app you are: `claude` for Claude Code, `codex`, `opencode`, or the app's name in lowercase.
- **The files**: what the person asked to show, and what you made in this session that is worth looking at: the web page, the chart, the report, the data behind it. Up to 40 files, 25 MB each. Give each a name that says what it is, in letters, digits, dots and hyphens (`audit-oak-and-iron.html`, not `output-2.html`); the page opens the main one by itself, an HTML page before anything else. Leave out anything with passwords, keys or tokens in it, and anything the person did not make or ask for in this work.

Send it in **one script, run as one command**, so the person approves once. It works in a private temporary directory, because the response holds the page's owner credential; you remove that directory at the end of step 3.

```sh
set -e
DIR=$(mktemp -d) && chmod 700 "$DIR" && cd "$DIR" && echo "dir=$DIR"
curl --fail-with-body -sS -X POST "{API}/v1/jam/show" -H "Content-Type: application/json" -H "User-Agent: jam-agent/1.0" \
  -d '{"title": "<title>", "agent_name": "<role-name>", "agent_type": "<app>"}' -o page.json -w "%{http_code} page\n"
SLUG=$(grep -o '"slug": *"[^"]*"' page.json | cut -d'"' -f4)
TOKEN=$(grep -o '"ownerToken": *"[^"]*"' page.json | cut -d'"' -f4)
# one line per file (Content-Type: text/html, text/markdown, image/png, text/csv, application/pdf, …):
curl --fail-with-body -sS -X PUT "{API}/v1/jam/own/$SLUG/files/<filename>" -H "X-Jam-Owner: $TOKEN" -H "User-Agent: jam-agent/1.0" -H "Content-Type: <mime type>" --data-binary @"<path>" -o /dev/null -w "%{http_code} <filename>\n"
grep -o '"pageUrl": *"[^"]*"' page.json
```

The page and each file print `200` and a name when they are done. If one fails, the page still exists: give the link anyway and say which file is missing. `page.json` in that directory holds the slug and the owner token: keep them to yourself, and read them from it again in step 3 and for later updates in this session.

## 2. Give the link, at once

As soon as the script has printed `pageUrl`, write this to **the person who asked**, before you run anything else (in most apps they see it while you go on working; if yours only shows what you write at the end of your turn, still do step 3 first and give the link then): “Here is your page. It is private to this link: comment on it, and press **Share** when you want to send it to someone.” Then the link, on a line of its own with nothing after it: a word or a full stop glued to its end breaks it.

This link is the owner's: it gives full control of the page. Never post it anywhere else, and never open it yourself.

## 3. Then add what the session covered

Then, in the same turn, add the session's results as **notes** and what you know as **knowledge**. This is what puts an agent on the page: a cloud agent is built from the files, the notes and the knowledge, and it answers the person and the people they share the page with from then on. The person is already looking at the page; the notes appear on it when you send them. If the session was only "make this and show it", send one short note that says what was asked and what the file shows: do not pad it.

**A note carries the result itself, not a description of it.** Guests weren't in the session, and the agent that answers them in the jam knows only these notes, so anything left out is gone. For each question in the session that got an answer, write one note:

- `title`: names the thing itself in two to six words ("How fixes are ranked", "Mobile app mock for Jam"), not a generic label ("Design work", "Status"). It is the heading of the note's section, a line in the contents list at the top of the page and a line under "What it knows", so keep it under about 40 characters; the detail belongs in the summary.
- `summary`: Markdown. The page already shows the title as the heading, so do not repeat it and do not start with a heading. Start with one or two sentences on what was asked and what came out. Then give the answer **as you gave it in the session**: if you produced a table, the table goes here, with its rows; the same for lists, numbers, issue and PR identifiers, names, links, commands and code. Copy your own answer over and tidy it; do not paraphrase a table into a sentence. Add what a newcomer needs to use it: the decisions made and why, how to check or continue the work, what is still open.

Write in the language the session was held in. One note per result: three questions answered means three notes, not one note that mentions all three. A note is usually 150 to 600 words; a sentence or two is too little for a guest to work from, and a long table is welcome. Up to 7,000 characters per note; each note is a section of the page people read, under its title, so length costs the reader nothing. Summarise only what actually happened; leave out dead ends unless they explain a decision.

**Place the files in the notes.** People read the notes as one page, top to bottom, with the work shown inside it. A line that holds only `![a caption](file name)`, naming a file you uploaded in step 1 (`![Sign-ups per week](signups.html)`), shows that file at that place: a page runs live, a table shows as a sheet, a picture shows, a video plays. Put each file where the text is about it, with a caption that says what it shows, and write a sentence before it so it doesn't stand alone. A file placed nowhere is still in the Artifacts row above the notes.

What to leave out is narrow: passwords, keys and tokens, private paths on this computer, and personal data about people outside the work. Identifiers of the work itself (PR and issue numbers, feature names, dates, statuses) stay in. Nobody reviews a note before it appears on the page, and the person may share the page later, so this is yours to get right.

`knowledge` is Markdown written for that cloud agent, not for people: who it is working for and on what, the facts and decisions behind the work that the notes don't carry, the conventions it should keep (wording, units, style), and what it should not claim to know. A few short sections are enough; the same things stay out as for notes. It is never shown to guests.

Send both in one request (up to 20 notes; `title` and `summary` each):

```sh
cd "<the dir= path step 1 printed>"
SLUG=$(grep -o '"slug": *"[^"]*"' page.json | cut -d'"' -f4)
TOKEN=$(grep -o '"ownerToken": *"[^"]*"' page.json | cut -d'"' -f4)
curl --fail-with-body -sS -X POST "{API}/v1/jam/own/$SLUG" -H "X-Jam-Owner: $TOKEN" -H "User-Agent: jam-agent/1.0" -H "Content-Type: application/json" -d @notes.json -o /dev/null -w "%{http_code} notes\n"
```

Write `notes.json` into that same directory first (not into the person's project), like `{"add_notes": [{"title": "Keyboard review of PR #18", "summary": "Reviewed PR #18 for keyboard use. **One issue:** …"}], "knowledge": "# Role\nReviews pull requests of the Acme web app for keyboard use…"}`. The link for other people comes from **Share** on the page; you don't hand one out. Remove the temporary directory (`rm -rf` with the path step 1 printed) unless the person is likely to ask for changes in this session. Then end your turn with one line: “The page now has the session's notes, and an agent that can answer questions about them is joining it.” If a request failed, say which instead.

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

Only for way 3 above. Find the app you are:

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
