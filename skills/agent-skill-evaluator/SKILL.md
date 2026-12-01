---
name: agent-skill-evaluator
description: Evaluate coding-agent skills with reproducible executable test cases, baseline comparisons, evidence collection, and regression reports. Use when validating SKILL.md instructions or measuring whether a skill improves agent task outcomes.
---

# Agent Skill Evaluator

1. Identify the target skill and expected behavior. Verify SKILL.md structure using `skill-eval validate`.
2. Define executable, deterministic test cases in `eval.json`. Prefer assertions and tests to subjective LLM scoring.
3. Run `skill-eval evaluate` for a configured fixture. For meaningful skill lift, run `skill-eval compare` only after
   independently generating equivalent agent outputs with and without skill instructions.
4. Review the saved results, including failed cases and stderr. Report limitations, environment details, run count, and
   any unverified assumptions.
5. Never claim that executing the same fixture twice proves a skill caused improvement. Preserve raw evidence and
   require human review before updating a skill.

This skill uses the Go CLI and TypeScript engine included in the repository. No Python runtime is required.
