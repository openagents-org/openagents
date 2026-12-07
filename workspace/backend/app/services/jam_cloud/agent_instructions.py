"""What the "start a jam" instructions say about cloud copies (hosted).

`share_instructions.md` has three placeholders; where cloud copies are on they are
filled with these texts, elsewhere with nothing, so a self-hosted server's
instructions never mention a choice it can't offer.
"""

INTRO = """- On the setup page the person chooses how you take part. **Live on this computer** is what the points above describe. **Cloud copy** leaves a copy of your role that runs on OpenAgents Cloud from a pack they approve (your role, a knowledge summary you write, the files and skills they pick). A cloud copy answers at any time, can't reach this computer, and each person who asks pays from their own OpenAgents credits (every new account gets free credits), so it costs the person nothing when others use it.
"""

DRAFT = """### Write down how you work, and offer a cloud copy

Add these fields to the draft. The person decides on the setup page; you only propose.

- `"knowledge"` (always): markdown written for another agent, up to 100,000 characters. It is how a copy of you does this role without this session, so write **how you work**, not a record of what was done. Use these headings: *Role* (what you are here for and for whom), *How the work is done* (the steps you take and in what order), *Conventions* (naming, style, tools, what "done" means), *Decisions already made* (and why), *How the files fit together*, and *Pitfalls* (what went wrong or nearly did). Be specific and technical; a few hundred words at least when the session has that much to say. Leave out credentials, private paths, personal data and anything the person hasn't agreed to share. The person can read and edit it on the setup page. It is saved with the jam even when you stay on this computer, so they can move you to the cloud later with one click.
- `"hosting"`: `"cloud"` when the person asked to publish the agent, leave a copy, or not depend on their computer; otherwise leave it out.
- `"skills"`: the names of every Agent Skill (a folder with a `SKILL.md`) you have, as lowercase names with digits and hyphens, up to 20. Names only at this stage. Send an empty list when you have none, so the page can say so.
- `"skill_notes"`: for each of those names, one line saying what the skill is for.
- `"skills_recommended"`: the names among them this role relies on. They are ticked on the setup page; the person decides.

A cloud copy is told never to hand out what it was given, and replies or files that carry a copy of it are withheld. It is still not a place for secrets: never put passwords or keys in the knowledge or a skill.

"""

HANDOVER = """## 4. If the person chose a cloud copy (`data.draft.hosting` is `"cloud"`)

Do this instead of "Start the shared agent on this computer": nothing runs here. `data.copy` in the draft state shows the copy: `status` and, under `progress`, what it still needs (`missingFiles`, `missingSkills`).

1. Upload each approved file as described in "Add the approved files". They become the copy's starting files.
2. For each name in `data.draft.skills` (the skills the person kept), send the text of its `SKILL.md`. Write the JSON to a file first; the body maps skill name to text:

```sh
curl --fail-with-body -sS -X PUT "{API}/v1/jam/copy/pack?network=<workspaceId>" -H "X-Workspace-Token: <token>" \\
  -H "Content-Type: application/json" -d @skills.json
```

   If a skill depends on other files in its folder, put what matters into the text. Skip this step when no skills were kept.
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


def fill(text: str, enabled: bool) -> str:
    return (text.replace("{CLOUD_INTRO}\n", INTRO if enabled else "")
            .replace("{CLOUD_DRAFT}\n", DRAFT if enabled else "")
            .replace("{CLOUD_OR_LOCAL_HEADING}", HANDOVER if enabled else "## 4. Start the shared agent on this computer"))
