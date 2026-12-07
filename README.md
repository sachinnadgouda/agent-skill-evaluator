# Agent Skill Evaluator

`skill-eval` is a TypeScript/Node.js CLI. It checks
agent-skill structure and static security, runs explicitly configured functional
cases, compares them with an optional configured baseline, and writes
consolidated reports. Its opt-in benchmark command pairs clean baseline and
skill-enabled workspaces with a supported agent CLI. Security scans read files
only; they never execute skill instructions.

## Quick Start

Requirements: Node.js 20+ and npm.

```sh
npm ci
npm run build
npm test
node dist/cli.js --help
node dist/cli.js evaluate examples/safe-skill --allow-host-execution
npm link
skill-eval --help
```

The safe example contains harmless configured Node.js assertions and a local
baseline. Evaluations write under `./reports/<skill-name>-<path-hash>/` in the
current working directory; `--output <file>` selects a custom result path.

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
when isolation is mandatory; the configured-command runner has no isolation
backend and will skip those commands. Missing configuration also yields `NOT_CONFIGURED`
and exit code 3 rather than a partial pass. If `benchmark.tasks` is configured,
the default evaluation reports the live-agent check as `NOT_CONFIGURED` until
the explicit benchmark command is run with an agent, project template, and
consent. A check can be selected with
`--checks security|structure|functional|baseline|quality`; unselected checks
are not run. Quality is a summary, so `--checks quality` alone reports
`NOT_CONFIGURED` and exit code 3 rather than assigning a zero score.

Running `skill-eval` without arguments prints help and never guesses a target.

## CLI Reference

```text
skill-eval evaluate <path> [--all] [--checks <category>] [--runs N] [--output file] [--allow-host-execution]
skill-eval security scan <path> [--strict] [--recursive] [--format json|html] [--output file]
skill-eval validate <path>
skill-eval compare <path> [--runs N] [--output file] [--allow-host-execution]
skill-eval benchmark <path> --agent codex|claude --project <directory> [--runs N] [--allow-agent-execution]
skill-eval compare <path> --reference-skill <directory> --agent codex|claude --project <directory> [--runs N] [--output file] [--allow-agent-execution]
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
- `--output <file>`: for `evaluate`, `compare`, and `benchmark`, write the
  result outside the target skill by default or to the specified result path.
  Evaluation manifests are written beside custom result files.
- `security scan`: run the built-in static scanner. `--strict` returns exit 1
  for HIGH or CRITICAL findings. `--recursive` discovers each nested
  `SKILL.md` as an independent target. `--format html` and `--output` control
  serialized scan output.
- `validate`: check `SKILL.md` frontmatter and relative Markdown links.
- `compare`: run test cases in `baselineDir` and `skillDir` from `eval.json`.
  This compares prepared directories and is not an AI-agent adapter. With
  `--reference-skill`, compare the prior skill version with the target version
  through the paired agent benchmark.
- `benchmark`: run configured `benchmark.tasks` in paired clean workspaces,
  alternating baseline/treatment order. The baseline receives no target skill;
  treatment receives a copy in the agent's project skill folder. Objective task
  correctness requires output or file assertions in `eval.json`. Codex runs
  only after explicit consent and when its CLI help confirms
  `--sandbox workspace-write`; that mode is requested, not independently
  validated as a host security boundary. The Claude adapter currently reports
  unsupported because a verified sandbox mode is not implemented. Missing
  CLIs, unsupported modes, timeouts, and authentication failures are
  incomplete, never successful. Blocking static security findings stop
  execution before the agent starts. No agent CLI is installed automatically.
- `validate-archive`: inspect zip paths, entry types, and bounded sizes without
  extracting archive contents.
- `report`: generate HTML from the latest default-location evaluation or
  benchmark JSON report, with support for legacy `<skill>/reports` results.
- `--runs N`: repeat configured test cases 1–100 times for `evaluate` or
  `compare`, or `benchmark` (benchmark allows 1–20 runs).

Unsupported flags, categories, and argument combinations return an actionable
error. Exit codes are stable for CI:

| Code | Meaning |
|---|---|
| `0` | Requested checks completed and passed (non-strict scans may still report findings) |
| `1` | Evaluation failed or policy violations detected |
| `2` | Invalid arguments/configuration, malformed input, or an unavailable skill path |
| `3` | Required evaluation could not complete, such as missing configuration or execution consent |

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

Each evaluation writes a versioned `manifest.json` alongside `result.json` in
the default report directory. A stable path hash prevents same-named skills
from overwriting each other's results. It records the dataset hash,
environment, limits, outcomes, infrastructure errors, and evidence completeness.
Evidence completeness is reported separately from task correctness; execution
traces are not collected by the current command runner. Expected assertion
values are omitted from manifests, and common credential-shaped output is
redacted in reports; redaction is best-effort, not a secret-management boundary.

## Agent Benchmarking

Benchmarks require `benchmark.tasks` and at least one objective assertion:

```json
{
  "benchmark": {
    "tasks": [{
      "id": "synthetic-task",
      "prompt": "Complete the task described in task.txt.",
      "expectedOutputIncludes": "expected public result",
      "fileAssertions": [{"path": "result.txt", "contains": "expected file content"}],
      "expectedSkillActivation": true
    }]
  }
}
```

```sh
skill-eval benchmark ./my-skill \
  --agent codex \
  --project ./task-project \
  --runs 3 \
  --allow-agent-execution

skill-eval compare ./my-skill \
  --reference-skill ./previous-skill \
  --agent codex \
  --project ./task-project \
  --runs 3 \
  --allow-agent-execution
```

The project template must be separate from both skill trees. Temporary paired
workspaces exclude symlinks, VCS metadata, common credential/config files,
generated reports, and evaluation/expected-answer files; unsafe file types or
oversized inputs fail closed. Both sides use a fresh workspace for every
task/run pair and alternate execution order. Expected answers and raw agent
output are not written to reports. The benchmark manifest records evidence
completeness, environment/agent metadata availability, dataset hash, and
execution limits. Skill activation and instruction adherence remain unknown
unless independently observable; the current adapters do not infer them.
Agent runs are nondeterministic, and temporary directories plus a requested
Codex sandbox are not a fully verified host security boundary. Do not benchmark
untrusted skills on a sensitive host.

`validate-archive` rejects absolute paths, parent traversal segments, symlinks,
special files, oversized entries, oversized archives, and excessive entry
counts. It validates zip files without extraction.

Evaluation configuration and commands are trusted inputs. The current runner
does not provide a secure boundary that hides grading data from arbitrary host
processes, nor does it provide isolated worktrees. It cannot safely evaluate an
untrusted agent or guarantee benchmark confidentiality. Do not treat
`eval.json`-configured tests as hidden tests.

## Troubleshooting

- **CLI not built:** run `npm ci && npm run build`.
- **Node.js not found:** install Node.js 20+ and ensure `node` is on `PATH`.
- **Evaluation is incomplete:** add nonempty `cases` to `eval.json`; configure
  `baselineDir` for comparison. Benchmarks also need `benchmark.tasks`,
  objective assertions, `--project`, explicit consent, and an installed
  supported agent CLI. Missing/unverified adapters are reported, not simulated.
- **Invalid frontmatter/reference:** ensure `SKILL.md` starts and ends its YAML
  frontmatter with `---`, includes nonempty `name` and `description`, and that
  local Markdown links resolve.
- **Security finding:** inspect its rule ID and source location; validate
  context manually because static rules can have false positives and negatives.

## Architecture

- `src/cli.ts`: command parsing, help, argument validation, version, and stable
  process exit codes.
- `src`: TypeScript static checks, archive validation, configured case execution, agent
  adapters, paired workspaces, benchmark metrics, and report generation;
  compiled to `dist`.
- `examples`: safe evaluation example and isolated insecure scanner fixtures.
- `docs`: security-rule behavior, safe handling, and fixture expectations.

No Python dependencies are used.
