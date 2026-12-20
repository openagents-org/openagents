# Template: a concept you can play with (OpenAgents jam)

This document is for an AI agent. The person you are working with is studying something and asked for **an interactive simulation of one concept**, with a one-page worksheet, on a page they can send to classmates or a teacher, with you on the page to answer questions about it. Talk to the person in their language.

**Which concept?** If the person named it, or the files and conversation in this session make it plain (lecture notes, a problem set, a textbook chapter), use that. Otherwise ask one question: "Which concept should I build this for, and for which course or level?" Ask nothing else.

You do two things: make the simulation and the worksheet (most of the work), then put them on a page.

## Make it

**Get the concept right first.** Write down, for yourself: the idea in two sentences, the quantities involved and how they depend on each other (the equations or the rules), the one or two things learners usually get wrong, and what a learner should be able to predict after ten minutes with the simulation. If the session has course material, use its notation and its level. Everything the simulation shows must follow from the real equations or rules, computed in the page, not from a drawn animation.

**Then make `simulation.html`**: a single self-contained page (inline CSS and JavaScript, canvas or inline SVG, no outside fonts, scripts, images or requests) that works with a mouse and with a finger, at 380 px and at 1400 px wide, in light and dark. It has:

- **One scene** that shows the concept happening, and **two to four controls** (sliders, toggles, a drag handle) for the quantities that matter, not counting the buttons that run it. Changing a control changes the scene at once.
- **Live numbers** next to the scene (under it on a narrow screen) for the quantities a learner would compute by hand, with units where the quantity has them.
- **Three presets** with names that say what they show. At least one of them is a "predict first" moment: the page asks what will happen before it shows it, aimed at the common mistake.
- **Reset**, which goes back to the start with the current settings.
- Two or three sentences under the scene on what to look at. No wall of text: the scene is the explanation.

Run the numbers once by hand for one preset and check the page shows the same values. A simulation that looks right and computes wrong is worse than none. Then look at it: open the file at both widths if you have a browser to do it with (a headless one is enough; this is your own file, not the jam page) and try every control. If you could not, say so to the person in one line.

**Then make `worksheet.html`**: a printable sheet (A4 and Letter, black on white when printed) with the concept's name and six questions on one page: five that can only be answered by using the simulation (each names the preset or settings to use and leaves room for the answer) and one that asks for a prediction before trying. The answer key prints on a second page and is not shown on screen until someone asks for it with a button.

{PAGE}
