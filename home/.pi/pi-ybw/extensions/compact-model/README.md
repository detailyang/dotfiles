# Compact Model

Runs context compaction on a configured model and thinking level instead of the
session model. Both settings are optional and live in the global settings file
`~/.pi/agent/settings.json`:

```json
{
  "compaction": {
    "model": "magpie/group/gemini",
    "thinkingLevel": "medium"
  }
}
```

- `compaction.model` takes a `provider/modelId` pair from `pi --list-models`.
- `compaction.thinkingLevel` takes `minimal`, `low`, `medium`, `high`, `xhigh`,
  or `max`. Without it, the session thinking level applies.
- Each run reports the resolved model and level before summarizing, for example
  `Compaction: magpie/group/deepseek [xhigh] (manual)`. The same pair is stored
  in the compaction entry's `details.compactionModel` and
  `details.compactionThinkingLevel`, so `pi` session files keep the record.
- Remove both keys to compact with the session model again. Pi's own
  `compaction.enabled`, `reserveTokens`, `keepRecentTokens`, and `modelOverrides`
  keys keep working beside them.

A configured value that cannot be resolved stops compaction and reports the
error, rather than silently compacting with something else. This extension owns
the `session_before_compact` result; extensions that add summary instructions,
such as [loop](../loop/README.md), register a supplier instead of compacting
themselves.
