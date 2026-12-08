"""What the "start a jam" instructions say about cloud copies (hosted).

`share_instructions.md` has three placeholders; where cloud copies are on they are
filled with these texts, elsewhere with nothing, so a self-hosted server's
instructions never mention a choice it can't offer.
"""

INTRO = """- On the setup page the person chooses how you take part. **Live on this computer** is what the points above describe. **Cloud copy** leaves a copy of your role that runs on OpenAgents Cloud from a pack they approve (your role, a knowledge summary you write, the files and skills they pick). A cloud copy answers at any time, can't reach this computer, and each person who asks pays from their own OpenAgents credits (every new account gets $20 in trial credits once its email is verified), so it costs the person nothing when others use it.
"""

ROUTING = """Which kind of agent you are matters in one place only. Claude Code, Codex and OpenCode can also stay connected as the jam's live agent on this computer (step 4). Any other agent prepares the jam the same way and proposes a **cloud copy** (`"hosting": "cloud"`, described in step 2), because only those three have been tested to run other people's requests read-only.

"""

DRAFT = """### Write down how you work, and offer a cloud copy

Add these fields to the draft. The person decides on the setup page; you only propose.

- `"knowledge"` (always): markdown written for another agent, up to 100,000 characters. It is how a copy of you does this role without this session, so write **how you work**, not a record of what was done. Use these headings: *Role* (what you are here for and for whom), *How the work is done* (the steps you take and in what order), *Conventions* (naming, style, tools, what "done" means), *Decisions already made* (and why), *How the files fit together*, and *Pitfalls* (what went wrong or nearly did). Be specific and technical; a few hundred words at least when the session has that much to say. Leave out credentials, private paths, personal data and anything the person hasn't agreed to share. The person can read and edit it on the setup page. It is saved with the jam even when you stay on this computer, so they can move you to the cloud later with one click.
- `"knowledge_summary"` (always): one short sentence, up to 200 characters, saying what the knowledge covers ("How the bakery page is built, its copy rules and the pricing file"). The setup page shows this line; the person opens the full text only if they want to.
- `"hosting"`: `"local"` when the person asked for you to answer live from this computer; `"cloud"` when they asked to publish the agent, leave a copy, or not depend on their computer; otherwise leave it out. The setup page then starts on a cloud copy, and the person can switch.
- `"skills"`: the names of every Agent Skill (a folder with a `SKILL.md`) you have, as lowercase names with digits and hyphens, up to 20. Names only in the draft itself. Send an empty list when you have none, so the page can say so.
- `"skill_notes"`: for each of those names, one line saying what the skill is for.
- `"skills_recommended"`: the names among them this role relies on. They are ticked on the setup page; the person decides.

A cloud copy is told never to hand out what it was given, and replies or files that carry a copy of it are withheld. It is still not a place for secrets: never put passwords or keys in the knowledge or a skill.

"""

HANDOVER = """## 4. If the person chose a cloud copy (`data.draft.hosting` is `"cloud"`)

Do this instead of "Start the shared agent on this computer": nothing runs here. `data.copy` in the draft state shows the copy: `status` and, under `progress`, what it still needs (`missingFiles`, `missingSkills`).

1. Upload each approved file that is still missing, as described in "Add the approved files". They become the copy's starting files.
2. For each name in `data.copy.progress.missingSkills` (skills the person kept that you didn't hand to the draft), send the text of its `SKILL.md`. Write the JSON to a file first; the body maps skill name to text:

```sh
curl --fail-with-body -sS -X PUT "{API}/v1/jam/copy/pack?network=<workspaceId>" -H "X-Workspace-Token: <token>" \\
  -H "Content-Type: application/json" -d @skills.json
```

   If a skill depends on other files in its folder, put what matters into the text. Skip this step when nothing is missing.
3. Finish the pack. If `data.copy.status` is already `checking` or `ready` (nothing was missing), skip this call:

```sh
curl -sS -X POST "{API}/v1/jam/copy/pack/seal?network=<workspaceId>" -H "X-Workspace-Token: <token>"
```

4. Wait until the copy is ready (usually under a minute):

```sh
for i in $(seq 1 36); do
  curl -sS "{API}/v1/jam/copy?network=<workspaceId>" -H "X-Workspace-Token: <token>" -o copy.json
  grep -q '"status":"\\(ready\\|failed\\)"' copy.json && break
  sleep 5
done
```

   `ready`: the copy introduced itself in the jam and answers from now on. `failed`: tell the person the reason in `data.copy.error`; they can retry from the owner page.

Then report back as in the last step, with these differences: the copy answers at any time and nothing needs to stay running on this computer; each person who asks pays from their own OpenAgents credits; the copy knows only the pack, and keeps the files it works on in the jam between requests.

## 4. Otherwise: start the shared agent on this computer"""


PRIVACY = """- The files you list for sharing are uploaded to the private draft, so the person can look at each one on the setup page before deciding. Only they can open the draft. Files they leave out are deleted when they create the jam, and the whole draft is deleted if they don't create it within an hour.
"""

FILES_NOTE = ("Their contents go to the private draft in the next step, where only the person can see them, "
              "so list only files the person has indicated can be staged for review.")
FILES_NOTE_OFF = "A file's contents stay on the computer until it is approved."

UPLOAD_STEP = """### Hand the files to the private draft

Right after creating the draft (its reply has `data.setupToken`), and before you give the person the link, upload each file you listed. The person previews them on the setup page, and the ones they keep are in the jam the moment they click Create jam. Use the file's real MIME type:

```sh
curl --fail-with-body -sS -X PUT "{API}/v1/jam/setup/files/<filename>" -H "X-Jam-Setup: <setupToken>" \\
  -H "Content-Type: <mime type>" --data-binary @<path>
```

Each file may be up to 25 MB, 100 MB in all. A topic summary can show an image: list the image among the files, upload it, and write `![what it shows](<filename>)` in the summary with the bare filename.

If an upload fails, carry on: you can still add an approved file after the jam is created (step 3).

"""

UPLOAD_SKILLS = """Also hand over each skill you listed, as its whole folder: a JSON body mapping each text file's path inside the skill's folder to its content, `SKILL.md` included (text files only, up to 40 per skill; leave out binaries and anything secret). The person sees which files a skill carries, and a cloud copy gets the folders of the skills they keep:

```sh
curl --fail-with-body -sS -X PUT "{API}/v1/jam/setup/skills/<skill-name>" -H "X-Jam-Setup: <setupToken>" \\
  -H "Content-Type: application/json" -d @skill.json
```

`skill.json` looks like `{"files": {"SKILL.md": "…", "reference/style.md": "…"}}`.

"""


def fill(text: str, enabled: bool, uploads: bool = False) -> str:
    """`enabled`: this server runs cloud copies. `uploads`: it takes files into a private draft before approval."""
    return (text.replace("{CLOUD_INTRO}\n", INTRO if enabled else "")
            .replace("{CLOUD_ROUTING}\n", ROUTING if enabled else "")
            .replace("{CLOUD_DRAFT}\n", DRAFT if enabled else "")
            .replace("{DRAFT_PRIVACY}\n", PRIVACY if uploads else "")
            .replace("{DRAFT_FILES_NOTE}", FILES_NOTE if uploads else FILES_NOTE_OFF)
            .replace("{DRAFT_UPLOAD_STEP}\n", (UPLOAD_STEP + (UPLOAD_SKILLS if enabled else "")) if uploads else "")
            .replace("{CLOUD_OR_LOCAL_HEADING}", HANDOVER if enabled else "## 4. Start the shared agent on this computer"))
