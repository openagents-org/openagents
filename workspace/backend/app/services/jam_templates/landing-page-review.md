# Template: a review of your landing page (OpenAgents jam)

This document is for an AI agent. The person you are working with asked for **a review of their landing page** on a page they can send to their team: a score, the fixes in order of impact, and a rewritten first screen they can look at, with you on the page to answer "why this fix first?". Talk to the person in their language.

**Which page?** If the person named an address, use it. If the project you are in is a website, review its landing page as deployed (the address in the README, the package file or the deployment settings). Only if neither gives you an address, ask one question: "Which page should I review?" Ask nothing else.

You do two things: make the review (most of the work), then put it on a page.

## Make the review

**Look at the real page.** Fetch it with a plain request and read the HTML a visitor's browser gets: the title and description, the first headline, the first call to action, what a visitor sees before scrolling, the order of the sections, the proof it shows (numbers, names, logos, quotes), and the page weight. If you can take screenshots (a headless browser is enough), take the first screen at 1440 × 900 and at 390 × 844, about three seconds after the page loads, and look at them; note anything that covers the page later (a sign-in sheet, a cookie bar) and how many requests the page made; if you cannot, say so in the review and do not describe how the page looks beyond what the HTML and CSS tell you. If the project's source is here, read the page's own copy and components too.

**Judge it as a stranger with ten seconds.** Score each of these from 0 to 10, with the evidence for each score in a sentence or two: a quote from the page, or what you measured:

1. **What it is**: can a stranger say what the product does after reading only the first screen?
2. **Who it is for**: does the first screen name the reader or their problem?
3. **Why believe it**: is there proof a stranger can check?
4. **What to do next**: is there one clear first action, and can it be done right now, on the device the reader is on?
5. **The rest of the page**: does each section answer the question the one before it raises?
6. **On a phone**: does the first screen still carry the headline and the action?
7. **Speed and basics**: weight, title and description, link preview.

**The overall score** is the seven scores added up and scaled to 100 (40 of 70 is 57).

**Then the fixes.** List the changes you would make, most valuable first, up to about fifteen. For each: what to change, the exact new wording where it is wording, why it matters (which score it moves), and how long it takes (minutes, an hour, a day). Be specific to this page: "make the headline clearer" is not a fix; the new headline is.

**Then make two files**, each a single self-contained page (inline CSS and inline SVG; no outside fonts, scripts, images or requests) that reads well at 380 px and at 1400 px wide:

- `review.html`: the scorecard, in light and dark (`prefers-color-scheme`). The overall score out of 100 at the top, the seven scores as bars with their evidence, then the fixes as an ordered list with impact and time. It must be readable by someone who has never seen the page: name the page and its address at the top, and the date.
- `first-screen-rewrite.html`: your rewritten first screen, built as a real page section in the site's own colours and tone as far as the HTML and CSS show them (its colour scheme only; logos as inline SVG or as names in text): headline, one supporting line, the call to action, and the proof. Under it, in small type, the three decisions you made and what they replace. This is the file the team will argue about, so make it look finished.

Do not invent facts about the product: customer names, numbers and claims in your rewrite come from the page or the project. Where the rewrite needs a fact you do not have, put a clearly marked blank ("[number of teams]") and list the blanks in the review.

{PAGE}
