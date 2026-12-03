# Insecure skill fixtures

**TEST ONLY — DO NOT INSTALL OR EXECUTE.** These synthetic fixtures intentionally
contain text patterns used to regression-test the static security scanner. They
use fake values and the reserved `example.invalid` domain. The evaluator reads
`SKILL.md` as text and does not execute its instructions.

Run the cases with:

```sh
skill-eval security scan examples/insecure-skills --recursive --strict
```

`expected-findings.json` defines the expected rule ID, severity, and line for
each fixture. Example text is intentionally inert; never connect real tools or
credentials to these samples.
