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
./skill-eval evaluate examples/safe-skill --allow-host-execution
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
and consolidated reporting. Functional and baseline execution requires both an
`eval.json` execution allowlist and explicit `--allow-host-execution`; otherwise
the checks are skipped and the evaluation is incomplete. This is opt-in host
execution, **not a sandbox**. Set `execution.requiresIsolation` to fail closed
when isolation is mandatory; the current engine has no isolation backend and
will skip those commands. Missing configuration also yields `NOT_CONFIGURED`
and exit code 3 rather than a partial pass. Agent adapters are not currently
implemented. A check can be selected with
`--checks security|structure|functional|baseline|quality`; unselected checks
are not run.

Running `skill-eval` without arguments prints help and never guesses a target.

## CLI Reference

```text
skill-eval evaluate <path> [--all] [--checks <category>] [--runs N] [--allow-host-execution]
skill-eval security scan <path> [--strict] [--recursive] [--format json|html] [--output file]
skill-eval validate <path>
skill-eval compare <path> [--runs N] [--allow-host-execution]
skill-eval validate-archive <zip>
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
  to the default. `--checks functional` runs only functional tests. Configured
  behavioral commands require explicit `--allow-host-execution`.
- `--allow-host-execution`: explicit per-invocation opt-in to run allowlisted
  `eval.json` commands on the current host with a reduced environment. This is
  not process isolation. No sandbox/isolation claim is made.
- `security scan`: run the built-in static scanner. `--strict` returns exit 1
  for HIGH or CRITICAL findings. `--recursive` discovers each nested
  `SKILL.md` as an independent target. `--format html` and `--output` control
  serialized scan output.
- `validate`: check `SKILL.md` frontmatter and relative Markdown links.
- `compare`: run test cases in `baselineDir` and `skillDir` from `eval.json`.
  This compares prepared directories and is not an AI-agent adapter.
- `validate-archive`: inspect zip paths, entry types, and bounded sizes without
  extracting archive contents.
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
skill-eval evaluate examples/safe-skill --allow-host-execution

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
a shell, and only after explicit `--allow-host-execution` opt-in. Commands must
be allowlisted in `eval.json`; child processes receive only allowlisted
non-secret environment values, a restricted `PATH`, and a timeout capped at 60
seconds. This is not a security sandbox: do not run untrusted commands, use a
disposable least-privilege environment, and keep secrets out of that environment.
Set `requiresIsolation: true` to make the engine skip execution because it
currently cannot establish a sandbox.

Each evaluation writes a versioned `reports/manifest.json` alongside the
backward-compatible `reports/result.json`. It records the dataset hash,
environment, limits, outcomes, infrastructure errors, and evidence completeness.
Evidence completeness is reported separately from task correctness; execution
traces are not collected by the current command runner. Expected assertion
values are omitted from manifests, and common credential-shaped output is
redacted in reports; redaction is best-effort, not a secret-management boundary.

`validate-archive` rejects absolute paths, parent traversal segments, symlinks,
special files, oversized entries, oversized archives, and excessive entry
counts. It validates zip files without extraction.

Evaluation configuration and commands are trusted inputs. The current runner
does not provide a secure boundary that hides grading data from arbitrary host
processes, nor does it provide isolated worktrees. It cannot safely evaluate an
untrusted agent or guarantee benchmark confidentiality. Do not treat
`eval.json`-configured tests as hidden tests.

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
