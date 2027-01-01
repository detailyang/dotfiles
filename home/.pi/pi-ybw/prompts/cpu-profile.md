---
name: cpu-profile
description: Collect a CPU profile and rank 10 optimization opportunities by expected speedup.
argument-hint: "<app>"
---

Collect a CPU profile for ${1:-<app>} on its Linux host for the last hour and find 10 areas that can be optimized. Figure out yourself how to collect the profile using what is already available on the host; do not install tools or use external profiling services. If a full hour is not available, collect a representative on-demand sample and state the actual collection window. Don't write code yet, produce an enumerated table of optimizations and the expected speed up based on the CPU profile, sorted by speed up, and include a column for trade-offs/downsides. Use subagents.

If the app or host access is missing, ask before collecting data.
