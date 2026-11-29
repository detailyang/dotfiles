# Footer

A one-line footer that fits phone and desktop terminals:

```text
dotfiles  main ↑2↓1      Advisor · waiting  opus xhigh · ▰▰▰▱▱▱▱▱ 42%/356k · CH 87%
dotfiles  main ↑2↓1                                          opus xhigh · 42%
```

The left group shows the current directory name and Git branch with commits to
push (`↑`) or pull (`↓`) against the upstream. The full path and parent
directories are intentionally hidden. The right group shows extension
statuses, model, thinking level, a context meter with percentage, and the latest
prompt cache-hit rate.

As the terminal narrows, fields drop in this order: statuses move to a second
line, then cache-hit rate, full model ID (`group/opus-20251101` becomes
`opus`), full branch name, context meter, context window, thinking level, Git
counts, and branch. The directory name stays until it must be clipped. Context
percentage always stays visible; the meter and percentage turn yellow above 70%
and red above 90%.

Cache hit is read from the latest assistant response. Git counts use local state
only; the footer does not fetch.

`/footer` switches to Pi's default footer and back until the next `/reload`.

Design reference: [pi-minimal-footer](https://github.com/Ryu-CZ/pi-minimal-footer)
(MIT). Subscription usage is intentionally omitted.
