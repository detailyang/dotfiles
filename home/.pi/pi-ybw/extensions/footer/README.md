# Footer

A one-line footer that fits phone and desktop terminals:

```text
dotfiles (main)     Advisor · waiting  opus xhigh · 42%/356k · 87%
dotfiles (main)                                          opus xhigh · 42%
```

The left group shows the current directory name in bold accent color, then the
Git branch in parentheses in the link color. The full path, parent directories, and upstream divergence counts
are intentionally hidden. The right group shows the model name (falling back to
the model ID), thinking level, context usage, and the latest prompt cache-hit
rate.

Usage stays text-only: no progress bar. The context percentage is green below
70%, yellow above 70%, and red above 90%. The hit rate is green at 90% or more and muted otherwise.

Extension statuses always occupy one separate line when present, so the footer
height never changes with terminal width; stable chrome avoids reflow artifacts
in terminals that render inline images.

As the terminal narrows, fields drop in this order: hit rate, full model ID
(`group/opus-20251101` becomes `opus`), full branch name, context window, and
thinking level. The directory name and context percentage stay until the
terminal is extremely narrow.

Cache hit is read from the latest assistant response. The branch comes from
Pi's footer data; the footer runs no Git commands and does not fetch.

`/footer` switches to Pi's default footer and back until the next `/reload`.

Design reference: [pi-minimal-footer](https://github.com/Ryu-CZ/pi-minimal-footer)
(MIT). Subscription usage is intentionally omitted.
