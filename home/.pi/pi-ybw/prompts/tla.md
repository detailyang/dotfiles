---
name: tla
description: Extract implicit state machines from a codebase into a verified TLA+ specification and turn counterexamples into reproductions.
argument-hint: "[paths, modules, or focus area]"
---

Analyze the codebase to locate implicit state machines hidden in boolean flags, enums, lifecycle callbacks, and concurrent flows. Extract every state variable, transition condition, and side effect, and map each transition back to its exact source file and line numbers. Write a formal TLA+ specification defining the state space, Next-state relation, and critical safety and liveness invariants. Verify the specification to find counterexample traces for race conditions, deadlocks, or invalid state transitions, and translate any counterexample into a concrete reproduction scenario in the codebase.

Scope: $ARGUMENTS

If arguments are present, treat them as the paths, modules, or focus area to analyze and state that scope before modeling. If no arguments are present, use the whole repository and list the state machines you found before choosing which ones to specify.
