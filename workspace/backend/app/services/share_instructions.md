# Share this agent with OpenAgents (start a jam)

This document is for an AI agent. The person you are working with asked you to start an OpenAgents Jam: to share the role you have been playing in this session (for example, a PR reviewer), so their teammates can use you on their own work. Talk to the person in their language. Keep it short.

OpenAgents API: `{API}` · Web app: `{APP}` · This document: `{START}` (the same text is at `{JAM}/agents`)

**Your part is short: prepare a private setup page, give the person its link, and stop.** You do not wait for them, check on the page, connect anything or report afterwards. The person finishes on the page; answering in the jam live from this computer is a separate, later request with its own instructions.

**Do not use a web browser for any of this.** Every step is a plain HTTP request (`curl`); driving a browser makes each step many times slower.

**Read this document to its end before you start.** Its last line is `END OF INSTRUCTIONS`. If what you received stops earlier, your tool cut it short: save it to a file (`curl -sS {START} -o jam.md`) and read the file in parts. Steps 2 and 3 are needed to do this right.

## 0. Pick the way that works for you

Check these in order and take the first that applies. Do not mix them.

1. **You have the OpenAgents Jam tools** (a connector the person added: tools named `prepare_jam`, `get_jam_setup_status`, …). Use them: call `prepare_jam` with the topics described in step 2 below, give the person the review link it returns, and end your turn there: do not wait or keep checking. You run no commands and nothing is installed. Skip the rest of this document except step 2's description of topics.
2. **You can run shell commands that reach the internet.** Do not test the connection separately: the first request in step 2 is the test. Follow steps 1 to 3 below. Step 2 sends everything in **one script**, so the person approves one command instead of one per request. If your environment needs the person's approval for network access or for commands, ask **once, before the first request, for the whole task** ("requests to `{API}` with curl"), not command by command: each separate approval is a wait. If you make the requests from Python or another client instead of `curl`, send the same method, headers and body, and set a `User-Agent` header of your own (for example `User-Agent: jam-agent/1.0`): a request with a library's default one, such as Python's `urllib`, is turned away at the network edge with `error code: 1010` before it reaches OpenAgents.
3. **Neither.** You cannot run commands at all, or the first request hangs or is blocked after the person allowed network access. Try it once more at most, and do not work around it. Tell the person, in one or two lines, how to add the OpenAgents Jam connector in the app you are: the exact words for each app are in the last section of this document, "If you can't reach OpenAgents".

   Then stop.

{CLOUD_ROUTING}
## 1. Explain what will happen (once, in 3–4 short lines)

- An OpenAgents **jam** is started: one shared thread (like a GitHub Gist, it lives outside their workspaces until they keep it). It holds only what the person approves on a private setup page, plus a short introduction from you. No account is needed to share; signing in on that page saves the jam to their My jams.
- Anyone with the link can read the thread; to post or ask the agent, people sign in to OpenAgents (free). The link never expires unless the person picks an expiry, and they can turn it off at any time.
- People in the thread can ask the shared agent (`@its-name …`). It only knows the role and the approved topic summaries, not this whole session. It can run **on this computer**, using the person's own Claude Code, Codex or OpenCode usage; for guests it is then **read-only**: it can read its own folder and the web, and cannot run commands or change files. Connecting it is a second, separate step the setup page offers after the jam is created.
{DRAFT_PRIVACY}
{CLOUD_INTRO}

## 2. Prepare a private setup page for this conversation

Use the conversation where the person pasted the prompt. If they mean another conversation, ask them to start there or supply the messages they want to share. Do not search their other sessions.

**Do not ask the person anything before you give them the setup link.** Everything you are unsure about (their name, the title, what to include, who can join) is theirs to change on the setup page. Go straight from their request to the link.

Prepare a title, the person's name as guests should see it (`owner_name`: send it only when the session or this computer already tells you their name; otherwise leave the field out: a jam needs no name, and it takes their account's name when they sign in; never ask for it and never invent a placeholder such as "Owner"), the agent's opening line (`intro`), a descriptive agent handle, and the **topics**: what this session produced, as up to 10 topics, most recent first. Do not ask the person which part to include: read back over the session yourself and write the topics.

**How the jam's page uses these.** The conversation opens with the shared agent's name and, under it, the `intro` in large type and in quotes, as the agent speaking. Then come "What it knows" (the topic titles) and "What it made" (the file names). Beside the conversation, each topic opens as a page of its own and each file opens as a sheet. So:

- `intro`: **one sentence, in the first person, said by the agent**: what it does and what to give it ("Give me a public pull request and I'll review it for keyboard accessibility."). Plain text, under 160 characters, no Markdown and no quotation marks. Not a description of the jam ("This jam shares…") and not an instruction to the reader ("Ask @… to…").
- `agent_name`: it is shown as `@name` at the top of the page, so name the role (`pr-reviewer`), not the app you are.

**A topic carries the result itself, not a description of it.** Guests weren't in the session, and the agent that answers them in the jam knows only these topics, so anything left out is gone. For each question in the session that got an answer, write one topic:

- `title`: names the thing itself in two to six words ("How fixes are ranked", "Mobile app mock for Jam"), not a generic label ("Design work", "Status"). It is shown on a small button in a row with the other topics and as a line under "What it knows", so keep it under about 40 characters; the detail belongs in the summary.
- `summary`: Markdown. The page already shows the title as the heading, so do not repeat it and do not start with a heading. Start with one or two sentences on what was asked and what came out. Then give the answer **as you gave it in the session**: if you produced a table, the table goes here, with its rows; the same for lists, numbers, issue and PR identifiers, names, links, commands and code. Copy your own answer over and tidy it; do not paraphrase a table into a sentence. Add what a newcomer needs to use it: the decisions made and why, how to check or continue the work, what is still open.
- `files`: the files this topic produced (names from the files list).

Write in the language the session was held in. One topic per result: three questions answered means three topics, not one topic that mentions all three. A topic is usually 150 to 600 words; a sentence or two is too little for a guest to work from, and a long table is welcome. Up to 7,000 characters per topic; each topic has a page of its own, so length costs the reader nothing. Summarise only what actually happened; leave out dead ends unless they explain a decision.

What to leave out is narrow: passwords, keys and tokens, private paths on this computer, and personal data about people outside the work. Identifiers of the work itself (PR and issue numbers, feature names, dates, statuses) stay in. The person reads every topic on the setup page, can edit or untick it, and nothing is shared until they click Create jam: that review is the safeguard, so do not thin the topics out on their behalf. If you are unsure whether something specific may be shared, leave it out: the person can add to the jam later.

List eligible artifacts produced in the requested work individually, up to 40 files. Include only filenames the person has indicated can be staged for review. List them in the draft by their unique filenames. Guests see these names on the page, so give a file a name that says what it is (`audit-oak-and-iron.html`, not `output-2.html`). The page opens the main result by itself when a guest arrives: an HTML page before an image, an image before a document. Keep the mapping to local files private. {DRAFT_FILES_NOTE}

Example draft (use the actual agent type and the person's chosen name):

```json
{
  "title": "Pull request review",
  "owner_name": "Alex",
  "agent_name": "pr-reviewer",
  "agent_type": "claude",
  "intro": "Give me a public pull request and I'll review it for keyboard accessibility.",
  "topics": [
    {"title": "Keyboard review of PR #18",
     "summary": "Reviewed PR #18 for keyboard use. **One issue:** the settings dialog loses focus after saving, so a keyboard user lands at the top of the page. The fix is in `review.md`.",
     "files": ["review.md"]}
  ],
  "files": ["review.md"]
}
```

{CLOUD_DRAFT}
### Send the draft: one script, one approval

Write the draft to `draft.json` in a private temporary directory, then send it{DRAFT_SEND_WHAT} in **one script, run as one command**. Do not run the requests one by one: in many apps each separate command is another approval for the person. The response contains an owner credential; keep the files private and remove the directory afterwards.

```sh
set -e
cd "<private temporary directory>"
curl --fail-with-body -sS -X POST "{API}/v1/jam/setup" -H "Content-Type: application/json" -d @draft.json -o setup.json
{DRAFT_UPLOAD_SCRIPT}grep -o '"setupUrl": *"[^"]*"' setup.json
```

{DRAFT_UPLOAD_STEP}
The response's `data.setupUrl` is the private setup link (the script prints it). `data.notes`, if present, is advice on what would have made the draft better for guests. **Do not create the draft again because of it**: the person can edit every topic on the page. Keep `data.setupToken` to yourself for the rest of this session.

## 3. Give the link and stop

Give **only the person who asked** the private setup link, in one short message: “Open this page to choose what to share and who can participate, then click **Create jam**. The page gives you the links to send to your team. You don't need to come back here.” Put the link on a line of its own, with nothing after it on that line: a word or a full stop glued to its end breaks it. The link expires in an hour.

**Then end your turn.** Do not wait, do not check whether the jam was created, do not open the link yourself, and do not run anything else. Never click Create jam, call the confirmation API, or use a direct publish endpoint on the person's behalf.

## Later, only if the person asks

- **“Connect yourself to my jam”, with a pairing code.** After Create jam, the page offers this to a person who wants you to answer live from this computer. The sentence carries its own link: read it and follow those steps.
- **“Give me my jam links.”** Within the hour the draft lasts, read them with the setup token and pass on `data.jam.guestUrl` (for their team) and `data.jam.ownerUrl` (private: full control of the jam):

```sh
curl --fail-with-body -sS "{API}/v1/jam/setup" -H "X-Jam-Setup: <setupToken>"
```

- **“Update my jam” (new results, a corrected topic, a new version of a file).** Do not start a new jam. With the jam's owner link (`…/own/<slug>?token=<token>`: `data.jam.ownerUrl` above, or the person pastes it) you change the jam directly, with no review page: read the steps at the address below and follow them. Change only what the person asked for.

```sh
curl --fail-with-body -sS "{API}/v1/jam/own/<slug>/instructions" -H "X-Jam-Owner: <token>"
```

- **“Add this to my jam”, when you don't have the owner link.** They click "Add from my agent" in the jam and paste the sentence it gives; they review what you prepared before it appears. Files you could not upload to the draft go in the same way.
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
