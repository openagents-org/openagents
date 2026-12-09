"""Cloud-copy tools of the Jam MCP server (hosted). Listed only when cloud copies are on.

A remote app (no agent on a computer) can leave a cloud copy: it proposes the
pack in prepare_jam, and after the person clicks Create jam it hands over the
selected files (add_jam_file), the selected skills (add_jam_skill) and finishes
the pack (finish_jam_copy).
"""
import copy as _copy

from app.services.jam_cloud import copies, packs

PREPARE_PROPERTIES = {
    "hosting": {"type": "string", "enum": ["local", "cloud"],
                "description": "Proposed: 'cloud' leaves a cloud copy that answers from the approved pack at any time, paid from "
                               "each asker's own credits; 'local' expects the person to connect their own agent. Left out, "
                               "the review page starts on a cloud copy. The person decides on the review page."},
    "knowledge": {"type": "string", "maxLength": packs.MAX_KNOWLEDGE_CHARS,
                  "description": "For a cloud copy: markdown written for another agent, saying what it needs to know to do this "
                                 "role without this conversation (decisions, conventions, how the files fit together). "
                                 "No credentials, private paths or personal data. The person can read and leave it out."},
    "skills": {"type": "array", "maxItems": packs.MAX_SKILLS, "items": {"type": "string", "pattern": "^[a-z0-9][a-z0-9-]{0,63}$"},
               "description": "For a cloud copy: names of skills the person may hand over (names only; contents are added "
                              "later with add_jam_skill, and only if selected)."},
}
PREPARE_FIELDS = tuple(PREPARE_PROPERTIES)

_JAM_ID = {"type": "string", "description": "The jam's id from get_jam_setup_status or list_jams."}
_WRITE = {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}

TOOLS = [
    {
        "name": "add_jam_skill",
        "title": "Add a selected skill to a jam's cloud copy",
        "description": "Hand a skill the person selected on the review page to the jam's cloud copy: the text of its SKILL.md "
                       "(frontmatter with name and description, then the instructions). Only selected names are accepted. "
                       "If the skill relies on other files, put what matters into this text.",
        "inputSchema": {"type": "object", "properties": {
            "jam_id": _JAM_ID,
            "name": {"type": "string", "description": "The skill's name, as selected."},
            "content": {"type": "string", "maxLength": packs.MAX_SKILL_CHARS, "description": "The SKILL.md text."},
        }, "required": ["jam_id", "name", "content"]},
        "annotations": _WRITE,
    },
    {
        "name": "finish_jam_copy",
        "title": "Finish a cloud copy's pack",
        "description": "Call once the selected files (add_jam_file) and skills (add_jam_skill) are handed over. The pack is "
                       "built and the copy is checked; when get_jam_setup_status shows copy.status 'ready' it answers in "
                       "the jam. Returns what is still missing instead when something selected hasn't been added "
                       "(pass allow_missing true to go ahead without it).",
        "inputSchema": {"type": "object", "properties": {
            "jam_id": _JAM_ID,
            "allow_missing": {"type": "boolean", "description": "Finish even if some selected files or skills were not added."},
        }, "required": ["jam_id"]},
        "annotations": _WRITE,
    },
]
INSTRUCTIONS = (
    " Where the person wants the agent to keep helping without their computer, propose a cloud copy: pass hosting "
    "'cloud' plus a knowledge summary (and skill names) to prepare_jam; after they create the jam, add the selected "
    "files and skills and call finish_jam_copy. Each person who asks a cloud copy pays from their own OpenAgents credits."
)


def tools(base: list) -> list:
    """The server's tool list with the cloud-copy additions."""
    out = _copy.deepcopy(base)
    for tool in out:
        if tool["name"] == "prepare_jam":
            tool["inputSchema"]["properties"].update(PREPARE_PROPERTIES)
    return out + TOOLS


def status(db, workspace, channel) -> dict:
    """What get_jam_setup_status adds for a jam with a cloud copy."""
    found = copies.cloud_copy_for(db, workspace.id, channel.name)
    if found is None:
        return {}
    view = copies.describe(db, found)
    progress = view.get("progress") or {}
    out = {"copy": {"status": view["status"], "error": view["error"], "selected_skills": view["selected"]["skills"],
                    "missing_files": progress.get("missingFiles", []), "missing_skills": progress.get("missingSkills", [])}}
    if view["status"] == "waiting_for_pack":
        out["next"] = ("This jam has a cloud copy waiting for its pack. Add each selected file with add_jam_file and each of "
                       "copy.selected_skills with add_jam_skill, then call finish_jam_copy.")
    elif view["status"] == "checking":
        out["next"] = "The cloud copy is being checked; call get_jam_setup_status again in a few seconds."
    elif view["status"] == "ready":
        out["next"] = "The cloud copy is ready and answers in the jam at any time. Share jam.guest_url with the person's teammates."
    elif view["status"] == "failed":
        out["next"] = f"The cloud copy couldn't be set up: {view['error'] or 'unknown reason'}. Call finish_jam_copy to try again."
    return out


def call(db, name: str, args: dict, workspace, channel, error):
    """Run a cloud-copy tool for the jam's owner. `error` is the MCP server's tool-error class."""
    found = copies.cloud_copy_for(db, workspace.id, channel.name)
    if found is None:
        raise error("This jam has no cloud copy (its agent runs on its owner's computer).")
    try:
        if name == "add_jam_skill":
            skill, content = (args.get("name") or "").strip(), args.get("content")
            if not isinstance(content, str):
                raise error("content must be the SKILL.md text")
            progress = copies.set_parts(db, found, skills={skill: content})
            db.commit()
            return {"jam_id": args.get("jam_id"), "name": skill, "stored": True,
                    "missing_files": progress["missingFiles"], "missing_skills": progress["missingSkills"]}
        if name == "finish_jam_copy":
            if found.status in ("checking", "ready") and found.pack_version and copies.complete(copies.pack_progress(db, found)):
                return {"jam_id": args.get("jam_id"), "status": found.status, "already": True}
            progress = copies.pack_progress(db, found)
            if not copies.complete(progress) and not args.get("allow_missing"):
                return {"jam_id": args.get("jam_id"), "status": found.status, "finished": False,
                        "missing_files": progress["missingFiles"], "missing_skills": progress["missingSkills"],
                        "next": "Add what is missing, or call again with allow_missing true to go ahead without it."}
            copies.seal(db, found)
            return {"jam_id": args.get("jam_id"), "status": found.status, "finished": True,
                    "next": "The copy is being checked. Call get_jam_setup_status until copy.status is ready (usually under a minute)."}
    except copies.CopyError as e:
        db.rollback()
        raise error(e.message)
    raise error(f"Unknown tool: {name}")
