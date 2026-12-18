"""Templates for a jam (hosted): what to make, then put on a page.

"Start a jam with https://<jam host>/skill.md" puts what a session already made on a page. A
template is for someone who has nothing to show yet: its address, used the same way ("Start a jam
with https://<jam host>/t/codebase-guide.md"), tells the agent what to make first, to which
standard, and then hands over to the ordinary instructions with the title, files and notes chosen.
One per kind of visitor the landing page speaks to: an engineer, a startup team, a student.
"""
from pathlib import Path
from typing import Optional

_DIR = Path(__file__).resolve().parent

# name -> what the shared ending (_page.md) is filled with.
TEMPLATES = {
    "codebase-guide": {
        "for": "engineer",
        "title": "A guide to your codebase",
        "TITLE_RULE": "the project's name and \"codebase guide\" (\"Acme API: codebase guide\")",
        "AGENT_NAME": "codebase-guide",
        "FILES_RULE": "`codebase-guide.html` only. Do not upload source files.",
        "NOTES": (
            "  1. **The map**: two or three sentences on what the project is and how it is divided, then a line that places `codebase-guide.html`.\n"
            "  2. **Things that will bite you**: your findings, each with the file it is in.\n"
            "  3. **Run it**: the commands, what you ran yourself and what you only read.\n"
            "  4. **Ask it**: four questions a new teammate could ask you on this page, written as questions, specific to this codebase."),
        "KNOWLEDGE": ("what the project is, the parts and what each owns, the full list of entry points and key files with one line each, the path you followed step by step, the five files to read first, "
                      "the conventions you saw (naming, tests, where configuration lives), the commit the guide was made from, and a line "
                      "saying it should answer from this and say so when a question is about code it has not read."),
        "NEXT": "send the link to a new teammate, or ask you here to go deeper into one part.",
        "PRIVATE": "Describe the code; do not paste files of it. A short snippet that shows a point is fine. ",
    },
    "landing-page-review": {
        "for": "startup",
        "title": "A review of your landing page",
        "TITLE_RULE": "the product's name and \"landing page review\" (\"Acme: landing page review\")",
        "AGENT_NAME": "page-reviewer",
        "FILES_RULE": "the screenshots if you took them, then `first-screen-rewrite.html`, then `review.html`.",
        "NOTES": (
            "  1. **The score**: the page, its address, the overall score, the one-sentence verdict and the seven scores as a table, then a line that places `review.html`, then the screenshots if you took them.\n"
            "  2. **The fixes, in order**: the full list as a table: fix, new wording, why, time.\n"
            "  3. **A rewritten first screen**: what you changed and why, then a line that places `first-screen-rewrite.html`.\n"
            "  4. **What I could not check**: what you did not see or know (no screenshots, the blanks in the rewrite, numbers you had no access to).\n"
            "  5. **Ask it**: four questions the team could ask you on this page, specific to this product."),
        "KNOWLEDGE": ("the product and who it is for as the page states it, the seven scores with their evidence, every fix with its reasoning, "
                      "the page's current copy for the first screen, and a line saying it reviews pages by these seven points and does not "
                      "invent facts about the product."),
        "NEXT": "send the link to the team and comment on the rewrite, or ask you here to review another page the same way.",
        "PRIVATE": "",
    },
    "concept-lab": {
        "for": "student",
        "title": "A concept you can play with",
        "TITLE_RULE": "the concept's name and what it is (\"Gradient descent: a lab\")",
        "AGENT_NAME": "concept-lab",
        "FILES_RULE": "`worksheet.html`, then `simulation.html`.",
        "NOTES": (
            "  1. **Try it**: the concept in two sentences and what to do first, then a line that places `simulation.html`.\n"
            "  2. **What is going on**: the equations or rules the simulation computes, in the course's notation, and what each control changes.\n"
            "  3. **The mistake most people make**: the common misconception and the preset that shows it.\n"
            "  4. **Worksheet**: what it asks, then a line that places `worksheet.html`.\n"
            "  5. **Ask it**: four questions a classmate could ask you on this page."),
        "KNOWLEDGE": ("the concept at the level of the course, the equations or rules and the units, how the simulation computes each number, "
                      "the worksheet's answers with the reasoning, and a line saying it helps a learner reach an answer with hints before it gives one."),
        "NEXT": "send the link to a classmate, or ask you here to add a preset or build the next concept.",
        "PRIVATE": "",
    },
}


def render(name: str, start_url: str) -> Optional[str]:
    """The template's text for an agent, or None for a name that isn't one."""
    spec = TEMPLATES.get(name)
    if spec is None:
        return None
    page = (_DIR / "_page.md").read_text(encoding="utf-8")
    for key, value in spec.items():
        page = page.replace("{" + key + "}", value)
    return (_DIR / f"{name}.md").read_text(encoding="utf-8").replace("{PAGE}", page.strip()).replace("{START}", start_url).strip() + "\n"
