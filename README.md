# Agent Skill Evaluator

Go CLI + TypeScript test execution engine. No Python dependency.

## Requirements

Go 1.22+, Node.js 20+, npm. Node.js is required for evaluate/compare/report; validate is Go-only.

## Build

```sh
cd engine && npm install && npm run build && cd ..
go build -o skill-eval ./cmd/skill-eval
```

## Try it

```sh
./skill-eval validate examples/sample-skill
./skill-eval evaluate examples/sample-skill --runs 3
./skill-eval report examples/sample-skill
```

## Commands

- `validate`: basic frontmatter presence check (not full YAML validation).
- `evaluate`: execute `eval.json` cases in `skillDir` or skill directory; store `reports/result.json`.
- `compare`: execute cases against `baselineDir` and `skillDir` configured in `eval.json`. **This compares directories
  of prepared outputs; it does not invoke AI agents or prove causal skill lift.**
- `report`: generate an HTML view of saved JSON.

## Security

Evaluation cases run arbitrary commands. Only evaluate trusted fixtures and repositories, preferably inside a disposable
sandbox. Commands are executed without a shell, but still have the permissions of the current user. Avoid secrets in the
environment. The HTML report displays JSON as text, not executable markup.

## Roadmap / integration status

NVIDIA SkillEvaluator, Alibaba skill-up, Claude Code and Codex adapters are **not implemented** in this MVP. Future
adapters should use explicit versioned JSON contracts and run inside isolated environments. This project is original
scaffolding informed by public concepts; no upstream implementation files are copied. Verify third-party licenses before
incorporating dependencies.
