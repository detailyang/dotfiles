check "project skills resolve through the root .agents symlink" \
    "test -L .agents && [[ \$(readlink .agents) == home/.agents ]]"
check "Antigravity CLI reads the shared global policy through a tracked symlink" \
    "[[ \$(readlink home/.gemini/config/AGENTS.md) == ../../.agents/AGENTS.md ]] && git ls-files --error-unmatch home/.gemini/config/AGENTS.md > /dev/null 2>&1 && cmp -s home/.gemini/config/AGENTS.md home/.agents/AGENTS.md"
check "Antigravity orchestrator agent stays a tracked main-agent file" \
    "test -f home/.gemini/config/agents/orchestrator/agent.md && ! test -L home/.gemini/config/agents/orchestrator/agent.md && git ls-files --error-unmatch home/.gemini/config/agents/orchestrator/agent.md > /dev/null 2>&1 && grep -Fq '# Role: Orchestrator & Planner' home/.gemini/config/agents/orchestrator/agent.md && grep -Fq 'mainAgent: true' home/.gemini/config/agents/orchestrator/agent.md && grep -Fq 'tools: [read_file' home/.gemini/config/agents/orchestrator/agent.md"
check "agy starts through one launcher shared by both shells" \
    "test -x home/bin/agy-orchestrator && grep -Fq -- '--agent orchestrator --dangerously-skip-permissions' home/bin/agy-orchestrator && grep -Fq 'agy-orchestrator' home/fish/agy.fish && grep -Fq 'agy-orchestrator' home/bash/.aliases"
check "all skill roots have valid discovery metadata and resource links" \
    "python3 -B tests/validate-agent-skills.py"
check "skill validator rejects malformed entries and broken resources" \
    "python3 -B tests/test-agent-skills.py"
check "show-me preserves its upstream MIT license" \
    "test -f .agents/skills/show-me/LICENSE && grep -Fq 'Copyright (c) 2026 HumanLayer' .agents/skills/show-me/LICENSE"
