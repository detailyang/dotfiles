# Design Guidelines on Demand

Read only the section relevant to the current task. Existing project design
tokens and brand specifications override the defaults below.

## Typography

### Core Defaults

| Role | Size | Line height | Tracking | Wrap |
| --- | --- | --- | --- | --- |
| Small all-caps label | 10px-12px | 1.3-1.4 | `0.06em`-`0.09em` | `balance` |
| Dense UI metadata | 12px-13px | 1.35-1.45 | `0` | default |
| Body prose (Latin) | 14px-16px | 1.5-1.6 | `0` to `-0.011em` | `pretty` |
| Body prose (CJK / mixed) | 14px-16px | 1.65-1.8 | `0` | default |
| Display heading (24px+) | 24px+ | 1.05-1.2 | `-0.02em` to `-0.03em` | `balance` |
| Inline monospace code | Body - 1px to 2px | inherit | `0` | default |

### Hierarchy and Proximity
- Serve structure first, aesthetics second. Build hierarchy with two levers:
  styling (size, weight, color) and space (margin, padding, indentation).
- Pull only the styling levers needed for clear scan order. Styling every
  element destroys contrast.
- Place headings closer to the content they introduce than to preceding
  content (for example, `20px`-`24px` top margin, `4px`-`8px` bottom margin).
- Keep intra-group spacing tighter than inter-group spacing (for example, `4px`
  between label and description, `20px`-`24px` between sibling groups).
- Do not add horizontal dividers after every list or settings row. Group items
  with whitespace; add a divider only when spacing alone is ambiguous.

### Measure, Leading, and Optical Density
- Constrain prose columns to `45ch`-`65ch` (~450px-660px at 16px sans; ~30-40
  CJK characters per line). Prefer `ch` so line length scales with font size.
- Use unitless `line-height` so leading scales with font size. Increase leading
  slightly as line length grows.
- Protect descenders (`p`, `y`, `g`). Do not combine tight `line-height` with
  `overflow: hidden` on buttons, badges, or inputs.
- Balance typographic color (overall visual gray density) with weight, leading,
  and tracking. With variable fonts (for example, Inter), pick an intermediate
  weight (such as `450`) when `400` looks light and `500` looks heavy.

### Line Wrapping and Alignment
- Default to left alignment. Avoid `text-align: justify` in standard web copy;
  greedy line-by-line wrapping produces uneven word gaps.
- Apply `text-wrap: balance` to short headings and UI titles. For landing-page
  hero copy, preserve semantic phrases or one sentence per line over mechanical
  balance.
- Apply `text-wrap: pretty` to Latin body paragraphs to reduce single-word last
  lines. Do not set `word-break: break-all` on mixed CJK/Latin prose.
- Bind short word pairs or value-unit pairs with `&nbsp;` instead of inserting
  hard `<br>` tags inside responsive prose.

### Typefaces, Perceived Size, and Scales
- Evaluate fonts on a full UI screen, not display banners. Verify small-size
  disambiguation (`I`, `l`, `1`; `rn` vs `m`). Default to `Inter` or `Geist`
  when no project font is specified.
- Use monospace for code, shortcuts, and version strings. Set
  `font-variant-numeric: tabular-nums` on proportional fonts whenever digits
  must align vertically (tables, metrics, timers, prices).
- Match perceived size (x-height), not raw `font-size`. Size inline monospace
  code `1px`-`2px` smaller than surrounding proportional text (for example,
  `14px` code in `16px` prose).
- For dense application UIs, use fine `1px`-`2px` steps at the small end of the
  scale (`11px`, `12px`, `13px`, `14px`, `15px`) with role-specific line
  heights (for example, `13px/18px` for tool/meta rows, `15px/24px` for
  multi-paragraph text).

### Font Loading and CLS
- Match fallback font metrics in `@font-face` with `size-adjust`,
  `ascent-override`, and `descent-override` to minimize FOUT layout shift.
- Subset fixed landing-page fonts and split dynamic web fonts with
  `unicode-range`.
- Render language switchers and native script labels in system fonts so a menu
  item does not trigger unnecessary font-subset downloads.

### Self-Check Before Finishing UI Changes
- Verify no redundant row dividers remain where spacing already separates
  groups.
- Verify prose width stays within `45ch`-`65ch` on desktop viewports.
- Verify display headings use tighter `line-height` and slightly negative
  tracking rather than inheriting body `1.5` leading.
- Verify numbers in tables/metrics use `tabular-nums`, inline code matches
  x-height, and no button or input clips descenders.
