---
name: design-audit
description: Audit all design elements for consistency — margins, padding, borders — and propose changes to the design system, including typography and iconography, inspired by The Design of Everyday Things and Don't Make Me Think.
argument-hint: "[components, pages, tokens, or leave empty for the whole design surface]"
---

Audit every design element on the given surface for consistency, then propose concrete changes to the design system. Be guided by two books:

- **The Design of Everyday Things (Don Norman)** — affordances, signifiers, feedback, conceptual models, mapping, and visibility. Every control should advertise what it does, every action should confirm what happened, and the interface should match the user's mental model.
- **Don't Make Me Think (Steve Krug)** — scanability, convention over innovation, zero-ambiguity labels, and keeping jargon out of the UI. If a user has to stop and think about what something is or does, it has failed.

Audit scope: $ARGUMENTS

If no scope is given, audit the whole design surface — every component, page, style file, token file, and asset directory you can find. Read the design system source of truth (tokens, themes, shared components) before auditing individual usages.

## Audit checklist

**Consistency**
- Margins, padding, and spacing: same role → same value. Flag one-off pixel values that duplicate or contradict tokens.
- Borders, radii, shadows: consistent weight, color, and corner treatment per component tier.
- Color usage: semantic tokens used correctly; no raw hex values bypassing the token system.
- States: hover, focus, active, disabled, loading, error — every interactive element should handle them the same way.

**Usability (Norman / Krug)**
- Signifiers: does every affordance have a visible, unambiguous signifier? Hidden or ambiguous controls get flagged.
- Feedback: does every action produce immediate, clear feedback? Silent failures get flagged.
- Scanability: can a first-time user find the primary action without reading? Dense text, jargon, and clever-but-unclear labels get flagged.
- Convention: does anything reinvent a pattern users already know (back buttons, breadcrumbs, standard icon meanings) for no benefit?

**Design system proposals**
- Typography: audit the type scale — hierarchy, weight, line-height, font-family usage. Propose token-level changes (e.g., consolidate sizes, fix inconsistent line-heights) and flag call-site overrides.
- Icons: audit the icon set for consistency in stroke weight, size, grid alignment, and metaphor. Propose additions, replacements, or consolidation — and flag icons whose meaning violates common convention.
- Propose new or changed tokens/components only where the audit shows a real, repeated pattern — not for one-off cases.

## Rules

- Verify each finding against actual code/styles — do not flag based on names, comments, or assumptions about intent.
- Distinguish "inconsistent" (fix-worthy) from "deliberately different" (leave alone or flag for human review).
- Keep unrelated refactors out of the change.
- Preserve working behavior and existing conventions unless the audit explicitly recommends changing them.
- Run the checks documented for each changed surface.

## Final output

1. Audit findings grouped by category (spacing, borders, color, states, typography, icons, usability), each with file paths and the evidence for each.
2. Design system changes applied, with rationale tied to the specific pattern that justified them.
3. Recommendations left for review, with evidence and a suggested action.
4. Verification results and anything that still needs human review.
