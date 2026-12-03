# Agent Skill Evaluator

`skill-eval` is a Go CLI backed by a TypeScript evaluation engine. It checks
agent-skill structure and static security, runs explicitly configured functional
cases, compares them with an optional configured baseline, and writes a
consolidated JSON report. Security scans read files only; they never execute
skill instructions.

## Quick Start

Requirements: Go 1.22+, Node.js 20+, and npm. Node.js is needed for validation,
security, evaluation, comparison, and report commands; root help and version
are available without building the engine.

```sh
cd engine && npm ci && npm run build
cd ..
go build -o skill-eval ./cmd/skill-eval
./skill-eval --help
./skill-eval evaluate examples/safe-skill
```

The safe example contains harmless configured Node.js assertions and a local
baseline. Evaluations write `reports/result.json` under the target skill.

## Default Behavior

Providing a skill path to `evaluate` runs the complete suite by default. These
are equivalent:

```sh
skill-eval evaluate ./my-skill
skill-eval evaluate ./my-skill --all
skill-eval evaluate ./my-skill --checks all
```

The suite includes structural validation, static security analysis, configured
functional tests, configured baseline comparison, quality/reliability scoring,
and consolidated reporting. Functional or baseline checks without usable
configuration are marked `NOT_CONFIGURED`; the evaluation is `INCOMPLETE` and
returns exit code 3 rather than presenting a partial result as a pass. Agent
adapters are not currently implemented. A check can be selected with
`--checks security|structure|functional|baseline|quality`; unselected checks
are not run.

Running `skill-eval` without arguments prints help and never guesses a target.

## CLI Reference

```text
skill-eval evaluate <path> [--all] [--checks <category>] [--runs N]
skill-eval security scan <path> [--strict] [--recursive] [--format json|html] [--output file]
skill-eval validate <path>
skill-eval compare <path> [--runs N]
skill-eval report <path>
skill-eval --help
skill-eval -h
skill-eval evaluate --help
skill-eval security --help
skill-eval --version
skill-eval -v
skill-eval help [command]
```

- `evaluate`: full suite by default. `--all` and `--checks all` are equivalent
  to the default. `--checks functional` runs only functional tests.
- `security scan`: run the built-in static scanner. `--strict` returns exit 1
  for HIGH or CRITICAL findings. `--recursive` discovers each nested
  `SKILL.md` as an independent target. `--format html` and `--output` control
  serialized scan output.
- `validate`: check `SKILL.md` frontmatter and relative Markdown links.
- `compare`: run test cases in `baselineDir` and `skillDir` from `eval.json`.
  This compares prepared directories and is not an AI-agent adapter.
- `report`: generate HTML from `reports/result.json`.
- `--runs N`: repeat configured test cases 1–100 times for `evaluate` or
  `compare`.

Unsupported flags, categories, and argument combinations return an actionable
error. Exit codes are stable for CI:

| Code | Meaning |
|---|---|
| `0` | Requested checks completed and passed (non-strict scans may still report findings) |
| `1` | Evaluation failed or policy violations detected |
| `2` | Invalid arguments/configuration, malformed input, or an unavailable skill path |
| `3` | Required evaluation could not complete, such as missing configuration or Node.js |

## Security Scanning

The built-in static checks cover prompt injection, credential exposure,
exfiltration, dangerous commands, obfuscated instructions, excessive
permissions, and supply-chain risks. They report rule IDs, severity, file, and
line. Findings are heuristics, not proof of exploitability or safety.

```sh
# Full evaluation
skill-eval evaluate examples/safe-skill

# Detect security issues
skill-eval security scan \
  examples/insecure-skills/prompt-injection \
  --strict

# Scan all insecure examples and write an HTML report
skill-eval security scan examples/insecure-skills \
  --recursive \
  --format html \
  --output reports/security-demo.html
```

The insecure examples are synthetic regression inputs marked **TEST ONLY — DO
NOT INSTALL OR EXECUTE**. They use fake markers and `example.invalid`. Security
tests invoke the static scanner only, never their instructions. See
[`docs/SECURITY_EVALUATION.md`](docs/SECURITY_EVALUATION.md) and
[`docs/SECURITY_FIXTURE_EXPECTATIONS.md`](docs/SECURITY_FIXTURE_EXPECTATIONS.md).

Functional evaluation intentionally executes commands from `eval.json` without
a shell. Only run trusted configuration, use a disposable environment for
untrusted test commands, and avoid exposing secrets to child processes.

## Troubleshooting

- **Engine not found:** run `cd engine && npm ci && npm run build`.
- **Node.js not found:** install Node.js 20+ and ensure `node` is on `PATH`.
- **Evaluation is incomplete:** add nonempty `cases` to `eval.json`; configure
  `baselineDir` for comparison. Missing agent adapters are explicitly reported,
  not simulated.
- **Invalid frontmatter/reference:** ensure `SKILL.md` starts and ends its YAML
  frontmatter with `---`, includes nonempty `name` and `description`, and that
  local Markdown links resolve.
- **Security finding:** inspect its rule ID and source location; validate
  context manually because static rules can have false positives and negatives.

## Architecture

- `cmd/skill-eval`: Go command parsing, help, argument validation, version, and
  stable process exit codes.
- `engine/src`: TypeScript static checks, configured case execution, comparison,
  and report generation; compiled to `engine/dist`.
- `examples`: safe evaluation example and isolated insecure scanner fixtures.
- `docs`: security-rule behavior, safe handling, and fixture expectations.

No Python dependencies are used.
