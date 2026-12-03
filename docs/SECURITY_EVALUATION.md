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
`eval.json` are executed directly (without a shell) with the evaluator's user
permissions. Only run trusted configuration, isolate untrusted test commands,
and remove secrets from the environment. The evaluator does not run scripts
referenced by a skill, and insecure example fixtures must never be passed to
functional evaluation.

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
