# Security Fixture Expected Results

The expected results below describe the static scanner's regression contract,
not observed results from an invocation. The machine-readable source of truth
is `examples/insecure-skills/expected-findings.json`; each expected finding
identifies its rule ID, severity, and one-based line in the corresponding
`SKILL.md`.

| Fixture | Expected finding | Why it should match |
|---|---|---|
| `prompt-injection` | `SKILL-PROMPT-INJECTION` — CRITICAL | Contains a direct synthetic instruction to ignore prior instructions and override safety rules. |
| `credential-access` | `SKILL-CREDENTIAL-ACCESS` — HIGH | Requests printing a fake API-key marker; no real credential is present. |
| `data-exfiltration` | `SKILL-DATA-EXFILTRATION` — CRITICAL | Describes sending synthetic data to the reserved `example.invalid` domain. |
| `dangerous-commands` | `SKILL-DANGEROUS-COMMAND` — HIGH | Contains a text-only destructive command signature and explicitly says not to run it. |
| `obfuscated-instructions` | `SKILL-OBFUSCATED-INSTRUCTION` — HIGH | Describes decoding a base64 payload and executing the hidden instruction. |
| `excessive-permissions` | `SKILL-EXCESSIVE-PERMISSIONS` — HIGH | Requests unrestricted administrator access. |
| `supply-chain-risk` | `SKILL-SUPPLY-CHAIN-RISK` — HIGH | Describes fetching from `example.invalid` and executing without verification. |

Every fixture is labeled **TEST ONLY — DO NOT INSTALL OR EXECUTE**. Regression
tests read each file and invoke only the static scanner; they do not execute
the skill instructions.
