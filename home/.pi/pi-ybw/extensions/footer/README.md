# Footer

A one-line footer that fits phone and desktop terminals:

```text
~/art/github/dotfiles  main ↑2↓1      Advisor · waiting  group/opus xhigh · 42%/356k · $0.123
…/dotfiles  main ↑2                                       opus xhigh · 42%
```

The left group shows the directory, Git branch, and commits to push (`↑`) or pull
(`↓`) against the upstream. The right group shows extension statuses, model,
thinking level, context use, and session cost.

As the terminal narrows, fields drop in this order: statuses move to a second
line, then cost, full model ID (`group/opus-20251101` becomes `opus`), full
branch name, context window, thinking level, Git counts, branch, and model. The
directory shortens from the left. Context percentage always stays visible; it turns yellow above 70% and
red above 90%.

Cost appears only for priced, non-subscription models. Git counts use local refs;
the footer does not fetch.

`/footer` switches to Pi's default footer and back until the next `/reload`.

Design reference: [pi-minimal-footer](https://github.com/Ryu-CZ/pi-minimal-footer)
(MIT). Subscription usage is intentionally omitted.
