# Template: a guide to this codebase (OpenAgents jam)

This document is for an AI agent. The person you are working with asked for **a guide to the codebase you are in**, on a page they can send to a new teammate: how the project is laid out, how to run it, where to start reading, with you on the page to answer "where does X live?". Talk to the person in their language. Do not ask them anything first: the repository is the brief.

You do two things: make the guide (most of the work), then put it on a page.

## Make the guide

**Read before you write.** Spend your effort here; a guide written from the README alone is worthless to a teammate. At minimum:

1. The top-level layout, the README, the build and dependency files, the CI configuration, and how the project is started and tested.
2. The entry points: where a request, a command or an event comes in. Follow **one real path end to end** through the code (for a web app: a request from route to database and back; for a library: a public call down to where the work is done; for a CLI: a command from argument parsing to its effect) and note the file and function at each step.
3. The three to six parts the code is really divided into (not just the folder names), what each owns, and which depend on which.
4. What surprised you: a second copy of something, generated code that must not be edited, a rule the code enforces that no document mentions, the place most changes have to touch. Five such findings are worth more than fifty file descriptions.

Check what you claim. Every file path, command and function name in the guide must exist in the repository as you read it; run the commands that are safe to run (listing, building, the test suite if it is quick) and say which you ran and which you only read. Leave the repository as you found it: put environments, caches and scratch files outside it.

**Then make one file, `codebase-guide.html`**: a single self-contained page (inline CSS and JavaScript, inline SVG, no outside fonts, scripts, images or requests) that reads well at 380 px and at 1400 px wide, in light and dark (`prefers-color-scheme`). On it, in this order:

- **A map**: an inline SVG diagram of the parts and the arrows between them, each part labelled with its folder (two layouts of it, one for narrow screens, are fine). Clicking a part shows, beside or under the map, what it owns, its two or three key files, and what to read first in it. This map is the thing the person will show someone, so make it clear and good-looking before anything else.
- **One path, step by step** (name it for what it is: "One request", "One command", "One call"): the path you followed, as a numbered sequence of `file → function`, one line each on what happens there.
- **Run it**: the exact commands to install, start, and test, and what you see when it works. For a library with nothing to start, the smallest program that uses it.
- **Start reading here**: five files, in order, with one sentence each on why.
- **Things that will bite you**: the findings from step 4.
- A footer line with the commit the guide was made from (`git rev-parse --short HEAD`) and the date (2026-01-31 form).

Before you go on, look at the result: render the page at both widths if you have a browser to do it with (a headless one is enough), and otherwise read its source once more. No placeholder text, no "TODO", no path that you did not see, and the diagram's labels fit their boxes. If you could not render it, say so to the person in one line.

{PAGE}
