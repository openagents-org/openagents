"""What the "start a jam" instructions say about cloud copies (hosted).

`share_instructions.md` has three placeholders; where cloud copies are on they are
filled with these texts, elsewhere with nothing, so a self-hosted server's
instructions never mention a choice it can't offer.
"""

INTRO = """- On the setup page the person chooses how you take part. **Live on this computer** is what the points above describe. **Cloud copy** leaves a copy of your role that runs on OpenAgents Cloud from a pack they approve (your role, a knowledge summary you write, the files and skills they pick). A cloud copy answers at any time, can't reach this computer, and each person who asks pays from their own OpenAgents credits (every new account gets free credits), so it costs the person nothing when others use it.
"""

DRAFT = """### Offer a cloud copy

Add these optional fields to the draft so the person can pick a cloud copy on the setup page (they decide there; you only propose):

- `"hosting"`: `"cloud"` when the person asked to publish the agent, leave a copy, or not depend on their computer; otherwise leave it out.
- `"knowledge"`: markdown written for another agent (up to 100,000 characters): what a copy of you must know to do this role without this session. Cover the decisions made, conventions, how the work and files fit together, and known pitfalls. Leave out credentials, private paths, personal data and anything the person hasn't agreed to share. The person can read it on the setup page and leave it out.
- `"skills"`: names of Agent Skills (folders with a `SKILL.md`) this role relies on and the person may want to hand over, as lowercase names with digits and hyphens. Names only at this stage.

Everything in a cloud copy's pack can be read by the people who use the copy. Never put secrets in it.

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
