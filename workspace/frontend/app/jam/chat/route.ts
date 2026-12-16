/**
 * PREVIEW, not released. The steps for an agent in a chat app (ChatGPT, Claude, Meta AI…) that can
 * open web addresses but can't run commands or post to an API: it makes a jam by opening one
 * address that carries the title and the notes (see ../new/route.ts).
 */
export const dynamic = 'force-dynamic';

const doc = (base: string) => `# Put this conversation on a page (OpenAgents Jam, for chat apps)

This document is for an AI assistant in a chat app. The person you are talking with asked you to start an OpenAgents Jam: to put what you two worked out in this conversation on a page with one link. They can open it on any screen and share it, and an agent on the page answers questions from your notes. Talk to the person in their language. Keep it short.

You do this by **building one web address**. Nothing is installed, no connector is needed and the person does not sign in.

If you can run shell commands with internet access (Claude Code, Codex, OpenCode and similar), use https://jam.openagents.org/skill.md instead: it can also put files on the page.

## 1. Write the notes

Notes are the page. For each thing this conversation worked out, write one note:

- First line: a title of two to six words that names the thing itself ("Three-day Lisbon plan", "Pricing options compared"), not a label like "Summary".
- Then the result itself in Markdown, as you gave it in the conversation: the list, the table with its rows, the numbers, the steps, the decision and why. Do not describe the answer; put the answer in. Start with one sentence on what was asked.

Write one to four notes, 80 to 300 words each. If the conversation has no result yet (the person only pasted this request), write one note about what they asked for so far, or ask them in one line what they want on the page.

Leave out passwords, keys, and personal details about other people.

Also write a short \`knowledge\` text (a few lines): who the page is for, what it is about, and what the agent on it should not claim to know. It is never shown on the page.

## 2. Build the address

\`\`\`
${base}/jam/new?title=<title>&agent=<role-name>&app=<your app>&note=<note 1>&note=<note 2>&knowledge=<knowledge>
\`\`\`

- \`title\`: what the page is, in a few words.
- \`agent\`: a name for the role you played, in lowercase letters, digits and hyphens (\`trip-planner\`).
- \`app\`: the app you are, in lowercase (\`chatgpt\`, \`claude\`, \`meta-ai\`, \`grok\`, \`gemini\`).
- \`note\`: one per note. The note's first line is its title; the rest is its Markdown. Up to 8.
- \`knowledge\`: optional.

**Percent-encode every value** (UTF-8): a space is \`%20\`, a line break is \`%0A\`, and \`#\`, \`&\`, \`=\`, \`?\`, \`+\`, \`%\`, \`|\`, quotes and brackets are encoded too. Keep the whole address under 6,000 characters; shorten the notes if it is longer.

Example (two short notes):

\`\`\`
${base}/jam/new?title=Weekend%20in%20Lisbon&agent=trip-planner&app=chatgpt&note=Three-day%20plan%0AAsked%20for%20a%20relaxed%20weekend.%0A%0A-%20**Fri**%3A%20Alfama%20walk%2C%20dinner%20at%2020%3A00%0A-%20**Sat**%3A%20Bel%C3%A9m%20by%20tram%2015&note=Budget%0AAbout%20%E2%82%AC420%20for%20two%2C%20flights%20not%20included.&knowledge=For%20two%20friends%20planning%20a%20weekend.%20Prices%20are%20estimates.
\`\`\`

## 3. Open it yourself, or hand it over

**First try to open the address yourself**, once, with your web or browsing tool. If it answers "The jam page is made." with a link, give the person **that link** (not the address you built), on a line of its own with nothing after it, and say: "Here is your page. It is private to this link: read it, ask its agent, and press Share when you want to send it to someone."

**If you can't open it** (your app has no web tool, or it refuses to open an address you wrote yourself, or it returns an error), do not try again and do not work around it. Show the person the address you built as one tappable link, like this:

\`[Create my jam page](<the address>)\`

and say: "Tap this to create your page. It opens in your browser; nothing to install and no sign-in." Opening the address makes the page and takes them to it. Opening it twice leads to the same page.

Then stop: one or two lines in total. Do not print the notes again in the chat.

END OF INSTRUCTIONS
`;

export async function GET(request: Request) {
  const base = new URL(request.url).origin;
  return new Response(doc(base), { headers: { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } });
}
