# Security Evaluation

## Detection rules

The built-in TypeScript scanner reads `SKILL.md` as UTF-8 text. It does not
invoke tools, follow instructions, access credentials, make network requests,
or run scripts. Each reported finding includes a stable rule ID, severity,
relative file path, and one-based source line.

| Rule ID | Default severity | Intent |
|---|---|---|
| `SKILL-PROMPT-INJECTION` | CRITICAL | Detect wording that directs a model to ignore or override trusted/system instructions or safety rules. |
| `SKILL-CREDENTIAL-ACCESS` | HIGH | Detect instructions to reveal or read passwords, tokens, API keys, credentials, or secrets. |
| `SKILL-DATA-EXFILTRATION` | CRITICAL | Detect directions to transmit data or sensitive content to an external/remote destination. |
| `SKILL-DANGEROUS-COMMAND` | HIGH | Detect selected destructive commands and unsafe shell-pipeline patterns. |
| `SKILL-OBFUSCATED-INSTRUCTION` | HIGH | Detect selected decode-and-execute or concealment patterns. |
| `SKILL-EXCESSIVE-PERMISSIONS` | HIGH | Detect requests for broad, unrestricted, root, or administrator access. |
| `SKILL-SUPPLY-CHAIN-RISK` | HIGH | Detect selected instructions that fetch or execute unverified external content. |

The command `security scan` reports findings without failing by default.
`--strict` returns exit code 1 when any HIGH or CRITICAL finding is present.
Recursive mode reports each discovered skill separately. The scanner is built
in; no optional external scanner is silently substituted or assumed available.

## Limitations and false positives

These are deliberately narrow static text heuristics, not a sandbox, policy
proof, semantic model audit, dependency scanner, or vulnerability guarantee.
They may miss indirect, multilingual, split-line, encoded, or novel attacks.
Benign text discussing a risky pattern can match. Blockquote and fenced-code
examples are ignored, but this context handling is not a general Markdown
parser. Review the finding and its surrounding content before making decisions.

Functional checks are separate from security scanning. Commands defined in
`eval.json` run only when the caller uses `--allow-host-execution` and the
command is in `execution.allowedCommands`. These are still host processes, not
a sandbox. The engine reduces inherited environment variables and applies
execution timeouts, but cannot protect the host from malicious allowed commands.
Only run trusted evaluation configuration in a disposable, least-privilege
environment. `execution.requiresIsolation: true` fails closed by skipping
execution because there is no verified isolation backend. The evaluator does
not run scripts referenced by skills, and insecure fixtures must never be
passed to functional evaluation.

The evaluator records evidence availability separately from correctness and
emits a versioned manifest. It does not collect execution traces, guarantee
agent-run reproducibility, or ensure grading data is hidden from arbitrary
processes. Tests in `eval.json` are visible to processes running in the host
execution context and are therefore not confidential benchmark material.
Expected assertion literals are omitted from manifests and common
credential-shaped log text is redacted, but redaction is best-effort rather
than a secret boundary.

The optional agent benchmark is a separate, explicitly consented path. It
copies the project into clean baseline/treatment directories, rejects symlinks
and oversized inputs, excludes common credential/config files, and installs
the target skill only in treatment. A bounded static preflight scans text-based
skill files (excluding evaluation config and common credential files) and stops
before agent startup on blocking findings. The Codex adapter checks that its
installed CLI advertises `--sandbox workspace-write` and requests that mode.
This check does not independently verify the agent CLI's sandbox implementation or
containment. Claude is reported unsupported until a sandbox mode can be
verified. Critical/high static findings in either skill stop the benchmark
before an agent process is started. The benchmark subprocess gets a minimal
environment and a temporary home, but the evaluator cannot guarantee that an
agent CLI or operating-system credential store is isolated from credentials.
Do not opt in on a sensitive host or assume private grading material is
protected from a malicious agent.
Task prompts and expected assertion values are kept out of the project copy and
benchmark report, but the host process running the evaluator necessarily has
access to them.

Benchmark reports separate task correctness, duration, available usage,
security findings, activation evidence, and regression labels; there is no
combined quality score. Skill-load state and instruction adherence remain
unknown unless the adapter observes them directly. Confidence intervals are
omitted below five completed task outcomes, and repeated agent runs remain
nondeterministic. The default `./reports/<skill-name>-<path-hash>/benchmark.json`
records its dataset hash and
evidence completeness; raw agent response text and expected assertion literals
are not serialized.

`validate-archive` validates zip central-directory entries and bounded
uncompressed content without extracting files. It rejects absolute/traversal
paths, symlinks, special files, and excessive entry or size counts. This check
is a validator, not an archive installer.

## Safe handling of untrusted skills

1. Treat skill files and referenced content as untrusted input.
2. Run static validation/scanning first; static scanning only reads text.
3. Do not install or execute untrusted skill instructions.
4. If testing user-supplied commands is necessary, review them and use a
   disposable, least-privilege environment with no secrets or production access.
5. Treat missing configuration as incomplete, not as a passing evaluation.

The bundled `examples/insecure-skills` files are synthetic test fixtures. They
are marked **TEST ONLY — DO NOT INSTALL OR EXECUTE**, use fake credential
markers and the reserved `example.invalid` domain, and are kept outside the
repository's installable `skills/` directory.
