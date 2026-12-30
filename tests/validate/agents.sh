check "project skills resolve through the root .agents symlink" \
    "test -L .agents && [[ \$(readlink .agents) == home/.agents ]]"
check "Antigravity CLI reads the shared global policy through a tracked symlink" \
    "[[ \$(readlink home/.gemini/config/AGENTS.md) == ../../.agents/AGENTS.md ]] && git ls-files --error-unmatch home/.gemini/config/AGENTS.md > /dev/null 2>&1 && cmp -s home/.gemini/config/AGENTS.md home/.agents/AGENTS.md"
check "Gemini CLI reads the shared global policy through a tracked symlink" \
    "[[ \$(readlink home/.gemini/GEMINI.md) == ../.agents/AGENTS.md ]] && git ls-files --error-unmatch home/.gemini/GEMINI.md > /dev/null 2>&1 && cmp -s home/.gemini/GEMINI.md home/.agents/AGENTS.md"
check "Pi Roam reads the shared global policy through a tracked symlink" \
    "[[ \$(readlink home/.config/pi/AGENTS.md) == ../../.agents/AGENTS.md ]] && git ls-files --error-unmatch home/.config/pi/AGENTS.md > /dev/null 2>&1 && cmp -s home/.config/pi/AGENTS.md home/.agents/AGENTS.md"
check "Pi Roam discovers repository skills and prompts through tracked symlinks" \
    "[[ \$(readlink home/.config/pi/skills) == ../../skills ]] && [[ \$(readlink home/.config/pi/prompts) == ../../.pi/pi-ybw/prompts ]] && git ls-files --error-unmatch home/.config/pi/skills home/.config/pi/prompts > /dev/null 2>&1 && test -f home/.config/pi/skills/complexity-optimizer/SKILL.md && test -f home/.config/pi/prompts/handoff.md"
check "Antigravity orchestrator agent stays a tracked main-agent file" \
    "test -f home/.gemini/config/agents/orchestrator/agent.md && ! test -L home/.gemini/config/agents/orchestrator/agent.md && git ls-files --error-unmatch home/.gemini/config/agents/orchestrator/agent.md > /dev/null 2>&1 && grep -Fq '# Role: Orchestrator & Planner' home/.gemini/config/agents/orchestrator/agent.md && grep -Fq 'mainAgent: true' home/.gemini/config/agents/orchestrator/agent.md && grep -Fq 'tools: [read_file' home/.gemini/config/agents/orchestrator/agent.md"
check "orchestrator dispatches stateful pi sessions instead of Herdr" \
    "grep -Fq 'pi -p --session-dir /tmp/pi-work/' home/.gemini/config/agents/orchestrator/agent.md && grep -Fq 'pi -p -c --session-dir /tmp/pi-work/' home/.gemini/config/agents/orchestrator/agent.md && grep -Fq -- '--tools read,grep,find,ls' home/.gemini/config/agents/orchestrator/agent.md && grep -Fq -- '--model magpie/group/deepseek' home/.gemini/config/agents/orchestrator/agent.md && ! grep -Fiq 'delegate via \`herdr\`' home/.gemini/config/agents/orchestrator/agent.md"
check "agy starts through one launcher shared by both shells" \
    "test -x home/bin/agy-orchestrator && grep -Fq -- '--agent orchestrator --dangerously-skip-permissions' home/bin/agy-orchestrator && grep -Fq 'export ALL_PROXY=\"http://127.0.0.1:7890\"' home/bin/agy-orchestrator && grep -Fq 'AGY_CLI_AUTO_COMPACT_OVERRIDE=\"70%\"' home/bin/agy-orchestrator && grep -Fq 'agy-orchestrator' home/fish/agy.fish && grep -Fq 'agy-orchestrator' home/bash/.aliases"
check "Antigravity CLI tracks the settings file the deploy syncs, without machine state" \
    "git ls-files --error-unmatch home/.gemini/antigravity-cli/settings.json > /dev/null 2>&1 && python3 -c 'import json; s = json.load(open(\"home/.gemini/antigravity-cli/settings.json\")); assert s[\"usageIndicators\"] == [\"context\", \"quota\", \"reset\"] and s[\"editorMode\"] == \"default\" and s[\"verbosity\"] == \"low\" and s[\"showThinking\"] is False and s[\"colorScheme\"] == \"light\", s; assert \"trustedWorkspaces\" not in s, s; assert not [v for v in s.values() if \"/Users/\" in str(v)], s'"
check "all skill roots have valid discovery metadata and resource links" \
    "python3 -B tests/validate-agent-skills.py"
check "skill validator rejects malformed entries and broken resources" \
    "python3 -B tests/test-agent-skills.py"
check "Pi execution profiles load only through their launchers, never by package discovery" \
    "test -x home/bin/pi-advisor && test -x home/bin/pi-orchestrator && grep -Fq 'profiles/bin/pi-advisor.mjs' home/bin/pi-advisor && grep -Fq 'profiles/bin/pi-orchestrator.mjs' home/bin/pi-orchestrator && bash -n home/bin/pi-advisor && bash -n home/bin/pi-orchestrator && ! test -e home/.pi/pi-ybw/extensions/profiles && python3 -c 'import json,sys; sys.exit(any(\"profiles\" in p for p in json.load(open(\"home/.pi/pi-ybw/package.json\"))[\"pi\"][\"extensions\"]))'"
