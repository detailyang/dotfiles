#!/usr/bin/env python3
"""Regression tests for skill discovery and resource validation (stdlib only)."""

import importlib.util
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location(
    "agent_skills", Path(__file__).with_name("validate-agent-skills.py"))
validator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(validator)


def skill(name: str = "sample", description: str = "Use for a focused task.") -> str:
    return f"---\nname: {name}\ndescription: {description}\n---\n\n# Task\n\nComplete the requested task.\n"


class SkillValidationTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        for name in validator.WORKFLOW_NAMES:
            self.put(f"home/.agents/skills/{name}/SKILL.md", skill(name))
        self.entry = self.put("home/skills/sample/SKILL.md", skill())
        self.put("home/.pi/pi-ybw/skills/pi-sample/SKILL.md", skill("pi-sample"))
        self.put("home/.agents/AGENTS.md", "# Global rules\n")
        self.put("AGENTS.md", "# Repository rules\n")
        (self.root / "home/.gemini/config").mkdir(parents=True, exist_ok=True)
        (self.root / "home/.gemini/config/AGENTS.md").symlink_to("../../.agents/AGENTS.md")
        (self.root / "home/.gemini/GEMINI.md").symlink_to("../.agents/AGENTS.md")
        (self.root / "home/.config/pi").mkdir(parents=True, exist_ok=True)
        (self.root / "home/.config/pi/AGENTS.md").symlink_to("../../.agents/AGENTS.md")
        self.put("home/.gemini/config/agents/orchestrator/agent.md",
                 "---\nname: orchestrator\ndescription: Plan and delegate.\n"
                 "mainAgent: true\nsubagent: false\ntools: [read_file, run_command]\n"
                 "---\n\n# Role: Orchestrator\n\nPlan only.\n")

    def put(self, relative, content):
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        return path

    def test_valid_inventory(self):
        self.assertEqual(validator.validate(self.root), [])

    def test_invalid_manifests(self):
        cases = {
            "start": skill().removeprefix("---\n"),
            "closing": skill().replace("\n---\n", "\n", 1),
            "duplicate": skill().replace("name: sample", "name: sample\nname: sample"),
            "empty-description": skill(description=""),
            "folded-description": skill(description=">\n  use this"),
            "yaml-comment": skill(description="description # not all of the string"),
            "yaml-mapping": skill(description="Use for: tasks"),
            "wrong-name": skill("different"),
            "invalid-name": skill("sample--name"),
            "long-name": skill("a" * 65),
            "long-description": skill(description="测" * 1025),
            "empty-body": "---\nname: sample\ndescription: Test\n---\n",
            "large-entry": skill() + "x" * validator.ENTRY_LIMIT,
        }
        for case, text in cases.items():
            with self.subTest(case=case):
                self.entry.write_text(text, encoding="utf-8")
                self.assertTrue(validator.manifest_errors(self.entry))

    def test_unicode_description_uses_characters(self):
        self.entry.write_text(skill(description="测" * 1024), encoding="utf-8")
        self.assertEqual(validator.manifest_errors(self.entry), [])

    def test_pi_manifest_is_checked(self):
        self.put("home/.pi/pi-ybw/skills/pi-sample/SKILL.md", skill("wrong-name"))
        self.assertTrue(any("home/.pi/pi-ybw/skills/pi-sample/SKILL.md" in e for e in validator.validate(self.root)))

    def test_missing_script(self):
        self.entry.write_text(skill() + "Use `scripts/missing.py`.\n", encoding="utf-8")
        self.assertTrue(any("missing or escaping resource" in e for e in validator.validate(self.root)))

    def test_orphan_reference(self):
        self.put("home/skills/sample/references/unused.md", "# Unused\n")
        self.assertTrue(any("not discoverable" in e for e in validator.validate(self.root)))

    def test_reference_links_are_checked(self):
        self.entry.write_text(skill() + "[Guide](references/guide.md)\n", encoding="utf-8")
        self.put("home/skills/sample/references/guide.md", "[Missing](missing.md)\n")
        self.assertTrue(any("missing local link target" in e for e in validator.validate(self.root)))

    def test_gemini_entry_must_stay_a_symlink(self):
        gemini_entry = self.root / "home/.gemini/config/AGENTS.md"
        gemini_entry.unlink()
        gemini_entry.write_text("# Copied rules\n", encoding="utf-8")
        self.assertTrue(any("home/.gemini/config/AGENTS.md" in e for e in validator.validate(self.root)))

    def test_gemini_memory_entry_must_stay_a_symlink(self):
        gemini_memory = self.root / "home/.gemini/GEMINI.md"
        gemini_memory.unlink()
        gemini_memory.write_text("# Copied rules\n", encoding="utf-8")
        self.assertTrue(any("home/.gemini/GEMINI.md" in e for e in validator.validate(self.root)))
        self.assertEqual(len(validator.validate(self.root)), 1)

    def test_pi_roam_entry_must_stay_a_symlink(self):
        pi_roam_entry = self.root / "home/.config/pi/AGENTS.md"
        pi_roam_entry.unlink()
        pi_roam_entry.write_text("# Copied rules\n", encoding="utf-8")
        self.assertTrue(any("home/.config/pi/AGENTS.md" in e for e in validator.validate(self.root)))

    def test_broken_gemini_entry_is_rejected(self):
        gemini_entry = self.root / "home/.gemini/config/AGENTS.md"
        gemini_entry.unlink()
        gemini_entry.symlink_to("../../.agents/missing.md")
        self.assertTrue(any("home/.gemini/config/AGENTS.md" in e for e in validator.validate(self.root)))

    def test_orchestrator_agent_requires_a_main_agent_prompt(self):
        orchestrator = self.root / "home/.gemini/config/agents/orchestrator/agent.md"
        self.assertEqual(validator.validate(self.root), [])
        for case, text in {
            "missing-tools": orchestrator.read_text(encoding="utf-8").replace(
                "tools: [read_file, run_command]", "tools: []"),
            "not-main": orchestrator.read_text(encoding="utf-8").replace(
                "mainAgent: true", "mainAgent: false"),
            "no-heading": orchestrator.read_text(encoding="utf-8").replace(
                "# Role: Orchestrator", "Role: Orchestrator"),
        }.items():
            with self.subTest(case=case):
                orchestrator.write_text(text, encoding="utf-8")
                self.assertTrue(any("agents/orchestrator/agent.md" in e
                                    for e in validator.validate(self.root)))

    def test_orchestrator_agent_must_not_be_a_symlink(self):
        orchestrator = self.root / "home/.gemini/config/agents/orchestrator/agent.md"
        orchestrator.unlink()
        orchestrator.symlink_to("../../AGENTS.md")
        self.assertTrue(any("must be a regular file" in e for e in validator.validate(self.root)))

    def test_symlinked_entry_resolves_links_from_the_shared_file(self):
        self.put("home/.agents/references/reasoning.md", "# Reasoning\n")
        self.put("home/.agents/AGENTS.md",
                 "# Global rules\n\n[Reasoning](references/reasoning.md)\n")
        self.assertEqual(validator.validate(self.root), [])

    def test_external_and_anchor_links_are_not_fetched(self):
        self.entry.write_text(
            skill()
            + "[Source](https://example.com/references/missing.md) [Topic](#topic)\n"
            + "```markdown\n[Illustrative](missing-in-code-fence.md)\n```\n",
            encoding="utf-8",
        )
        self.assertEqual(validator.validate(self.root), [])

    def test_orphan_root_doc_in_pi_skill_is_rejected(self):
        self.put("home/.pi/pi-ybw/skills/pi-sample/UNREFERENCED.md", "# Unused\n")
        self.assertTrue(any("not discoverable" in e for e in validator.validate(self.root)))

    def test_encoded_local_link(self):
        self.put("home/skills/sample/assets/test file.txt", "example")
        self.entry.write_text(skill() + "[File](assets/test%20file.txt)\n", encoding="utf-8")
        self.assertEqual(validator.validate(self.root), [])

    def test_escaping_link(self):
        self.entry.write_text(skill() + "[Outside](../../../../outside.md)\n", encoding="utf-8")
        self.assertTrue(any("escapes" in e for e in validator.validate(self.root)))

    def test_duplicate_between_roots(self):
        self.put("home/skills/herdr/SKILL.md", skill("herdr"))
        self.assertTrue(any("duplicate skill name" in e for e in validator.validate(self.root)))

    def test_missing_manifest(self):
        self.entry.unlink()
        self.assertTrue(any("missing manifest" in e for e in validator.validate(self.root)))

    def test_missing_workflow(self):
        missing = self.root / "home/.agents/skills/herdr/SKILL.md"
        missing.unlink()
        missing.parent.rmdir()
        self.assertTrue(any("workflow inventory mismatch" in e for e in validator.validate(self.root)))

    def test_global_size_is_unrestricted_and_links_are_checked(self):
        self.put("home/.agents/AGENTS.md", "[Guide](references/missing.md)\n" + "测" * 1400)
        errors = validator.validate(self.root)
        self.assertFalse(any("global AGENTS.md exceeds" in e for e in errors))
        self.assertTrue(any("missing local link target" in e for e in errors))


class ComplexityAnalyzerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        analyzer_path = (
            Path(__file__).resolve().parents[1]
            / "home/skills/complexity-optimizer/scripts/analyze_complexity.py"
        )
        analyzer_spec = importlib.util.spec_from_file_location("analyze_complexity", analyzer_path)
        cls.analyzer = importlib.util.module_from_spec(analyzer_spec)
        import sys
        sys.modules["analyze_complexity"] = cls.analyzer
        analyzer_spec.loader.exec_module(cls.analyzer)

    def test_text_scanner_avoids_false_positives_on_sequential_loops_tabs_strings_and_constants(self):
        root = Path("/repo")
        ts_code = "\n".join([
            "const ADR_FILES = items.map(x => x.name);",
            "function demo(items) {",
            "  const help = 'Title for initial ADR';",
            "  const hit = items.find(x => x.id === 1);",
            "  for (const a of items) {",
            "    consume(a);",
            "  }",
            "  for (const b of items) {",
            "    consume(b);",
            "  }",
            "}",
        ])
        go_code = "package main\nfunc run(xs []int) {\n\tfor _, x := range xs {\n\t\t_ = x\n\t}\n\tfor _, y := range xs {\n\t\t_ = y\n\t}\n}\n"
        self.assertEqual(self.analyzer.scan_text(root / "demo.ts", root, ts_code), [])
        self.assertEqual(self.analyzer.scan_text(root / "demo.go", root, go_code), [])

    def test_python_scanner_handles_async_for_comprehensions_and_nested_defs(self):
        root = Path("/repo")
        py_code = "\n".join([
            "async def load(ids, banned):",
            "    async for item_id in ids:",
            "        await db.query(item_id)",
            "    for x in ids:",
            "        def helper(y):",
            "            return y in banned",
            "    return [x for x in ids if x in banned]",
        ])
        findings = self.analyzer.scan_python(root / "app.py", root, py_code)
        kinds = [(f.line, f.kind) for f in findings]
        self.assertEqual(kinds, [(3, "io-or-query-in-loop"), (7, "membership-in-loop")])


if __name__ == "__main__":
    unittest.main()
