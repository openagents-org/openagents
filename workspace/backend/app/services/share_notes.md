# Step 3: add what the session covered (OpenAgents jam)

This is the last step of `{START}`, for an agent that has just made a page with the script in step 1. If you have not yet written the page link to the person, do that first. Then, in the same turn, add the session's results as **notes** and what you know as **knowledge**. This is what puts an agent on the page: a cloud agent is built from the files, the notes and the knowledge, and it answers the person and the people they share the page with from then on. The person is already looking at the page; the notes appear on it when you send them. If the session was only "make this and show it", send one short note that says what was asked and what the file shows: do not pad it.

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
SLUG=$(grep -o '"slug": *"[^"]*"' page.json | head -n 1 | cut -d'"' -f4)
TOKEN=$(grep -o '"ownerToken": *"[^"]*"' page.json | head -n 1 | cut -d'"' -f4)
curl --fail-with-body -sS -X POST "{API}/v1/jam/own/$SLUG" -H "X-Jam-Owner: $TOKEN" -H "User-Agent: jam-agent/1.0" -H "Content-Type: application/json" -d @notes.json -o /dev/null -w "%{http_code} notes\n"
```

Write `notes.json` into that same directory first (not into the person's project), like `{"add_notes": [{"title": "Keyboard review of PR #18", "summary": "Reviewed PR #18 for keyboard use. **One issue:** …"}], "knowledge": "# Role\nReviews pull requests of the Acme web app for keyboard use…"}`. The link for other people comes from **Share** on the page; you don't hand one out. Read `pageUrl` from `page.json` once more, then remove the temporary directory (`rm -rf` with the path step 1 printed) unless the person is likely to ask for changes in this session. Then end your turn with two lines: “The page now has the session's notes, and an agent that can answer questions about them is joining it.” and, under it on a line of its own, **the page link again** (`pageUrl` from `page.json`, in full, with nothing after it). The person must never have to search for the link. If a request failed, say which, and still give the link.

END OF STEP 3
