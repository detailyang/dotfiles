---
name: ui-review
description: Run a full visual UI/UX review, write a style book, and apply it until every visible screen complies.
---

Do a full UI/UX review of this app. Go through every visible UI and the code behind it. Use your visual capability actively: take screenshots, do not review from code only.

1. Look first, fix nothing.
- Cover every page, menu, hover, expanded, hold-to-show, empty, loading, running and error state, on desktop, tablet and phone, in light and dark.
- Count every font size, line height, color, opacity, radius, icon size and gap that actually renders. The rare ones are usually mistakes.
- Resolve inconsistency by majority, or by your own design taste.
- Write the result down as a "style book": one short file in the repo.

2. Professionalize the style book.
- Swiss grid, type, spacing, color, shades, opacity, icons, motion, interaction.
- Search for best practice from the best designers in the world.
- One job, one component. One property, one short scale.

3. Apply it until every visible corner is compliant.
- Lock it with shared components and a test that fails when anything goes off the scale. Otherwise it will drift back.

4. Repeat.
- Each round, look for a kind of fault the last one did not measure. Looking at the same thing twice finds nothing.
- Stop when a fresh round finds nothing.

Easy to miss:
- Same semantic level, same design, same behavior. Whether two elements are on the same level needs your reasoning and visual inspection.
- Icons at the same level have the same visual size, not just the same box. Some logos are not drawn to look equal, so correct them one by one.
- Only plain text wraps. Buttons, tabs, labels and chips never do. No room: slide it or fade it.
- An icon and its text share one vertical center. Measure it: 1px is visible.
- Everything clickable responds to hover, consistently. Anything shown on hover is also reachable by touch.
- No tutorial text on the surface. Users know their own app. Explanations go on hover.
- No panel takes more space than its content needs.
- Old content appears at once. It should never look like a slow replay.
- What the screen says is true right now. A running job does not show its next start time.
- One format for times, numbers and sizes.
- Test the odd widths (390, 820, 1100, 1440, 1920), long titles, empty lists and lists of 100.

How to work:
- Script it: open, screenshot and measure every screen. Then read what the script prints.
- Plant a fault first, to prove your check can fail.
- Use real data, but block all writes.
- Before fixing something odd, check git log. It may be on purpose.
- Every fix leaves a rule in the style book and a check in the test.
- Decide small things yourself. Ask only if it changes what a feature does.
- Report briefly: what was wrong, what you decided, what you left alone and why, how to undo it. If you broke something yourself, say so.
