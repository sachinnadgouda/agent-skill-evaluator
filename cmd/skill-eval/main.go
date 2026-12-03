package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

const version = "0.3.0"

const rootHelp = `skill-eval evaluates agent skills for structure, security, behavior, and quality.

Usage:
  skill-eval <command> [arguments] [flags]

Commands:
  evaluate <path>       Run all configured evaluations (the default)
  security scan <path>  Analyze security risks without executing the skill
  validate <path>       Validate SKILL.md, frontmatter, and local references
  validate-archive <zip> Validate archive entries without extracting them
  compare <path>        Compare configured baseline and skill test cases
  report <path>         Generate HTML from the latest evaluation result
  help [command]        Show command help
  --version, -v         Show version
  --help, -h            Show help

An evaluation with no category selected runs all applicable checks. Functional
and baseline checks require configuration and explicit host-execution consent,
or are reported as skipped; the overall evaluation is incomplete, not successful.

Examples:
  skill-eval evaluate ./my-skill --allow-host-execution
  skill-eval evaluate ./my-skill --all
  skill-eval evaluate ./my-skill --checks all
  skill-eval evaluate ./my-skill --checks functional
  skill-eval security scan ./my-skill --strict
  skill-eval validate ./my-skill
  skill-eval compare ./my-skill

Exit codes:
  0  Requested checks completed and passed
  1  Evaluation failed or policy violations detected
  2  Invalid arguments or configuration
  3  Required evaluation could not complete`

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	if len(args) == 0 {
		fmt.Println(rootHelp)
		return 0
	}
	if isHelp(args[0]) {
		fmt.Println(rootHelp)
		return 0
	}
	if args[0] == "--version" || args[0] == "-v" {
		fmt.Println("skill-eval " + version)
		return 0
	}
	if args[0] == "help" {
		if len(args) == 1 || args[1] == "evaluate" || args[1] == "security" ||
			args[1] == "validate" || args[1] == "validate-archive" || args[1] == "compare" || args[1] == "report" {
			fmt.Print(commandHelp(args[1:]))
			return 0
		}
		fmt.Fprintf(os.Stderr, "unknown help topic %q\n", args[1])
		return 2
	}

	command := args[0]
	if command == "security" {
		if len(args) < 2 || isHelp(args[1]) {
			fmt.Print(commandHelp([]string{"security"}))
			return 0
		}
		if args[1] != "scan" {
			fmt.Fprintf(os.Stderr, "unsupported security command %q; use `skill-eval security scan <path>`\n", args[1])
			return 2
		}
		args = append([]string{"security-scan"}, args[2:]...)
	} else if command == "validate-archive" {
		if len(args) == 2 && isHelp(args[1]) {
			fmt.Print(commandHelp(args[:1]))
			return 0
		}
		if len(args) != 2 || strings.HasPrefix(args[1], "-") {
			fmt.Fprintln(os.Stderr, "validate-archive requires one zip path")
			return 2
		}
		if _, err := os.Stat(args[1]); err != nil {
			fmt.Fprintf(os.Stderr, "archive path %q is unavailable: %v\n", args[1], err)
			return 2
		}
		if err := validateArchive(args[1]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
		fmt.Println("archive entries are safe")
		return 0
	} else if command != "evaluate" && command != "validate" && command != "compare" && command != "report" {
		fmt.Fprintf(os.Stderr, "unknown command %q; run `skill-eval --help`\n", command)
		return 2
	}
	if len(args) > 1 && isHelp(args[1]) {
		fmt.Print(commandHelp(args[:1]))
		return 0
	}
	for _, arg := range args[1:] {
		if isHelp(arg) {
			fmt.Print(commandHelp(args[:1]))
			return 0
		}
	}
	if len(args) < 2 || strings.HasPrefix(args[1], "-") {
		fmt.Fprintf(os.Stderr, "%s requires a skill path; run `skill-eval %s --help`\n", args[0], args[0])
		return 2
	}
	if _, err := os.Stat(args[1]); err != nil {
		fmt.Fprintf(os.Stderr, "skill path %q is unavailable: %v\n", args[1], err)
		return 2
	}

	if err := validateArgs(args); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 2
	}
	engine, err := findEngine()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 3
	}
	node, err := exec.LookPath("node")
	if err != nil {
		fmt.Fprintln(os.Stderr, "Node.js is required for evaluation; install Node.js 20+ and try again")
		return 3
	}
	cmd := exec.Command(node, append([]string{engine}, args...)...)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH")}
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			return exit.ExitCode()
		}
		fmt.Fprintln(os.Stderr, err)
		return 3
	}
	return 0
}

func validateArgs(args []string) error {
	cmd := args[0]
	hasAll := false
	checks := ""
	for i := 2; i < len(args); i++ {
		arg := args[i]
		switch arg {
		case "--all", "--strict", "--recursive":
			if cmd != "evaluate" && arg == "--all" {
				return fmt.Errorf("%s does not support --all", cmd)
			}
			if arg == "--all" {
				hasAll = true
			}
			if cmd != "security-scan" && arg == "--strict" {
				return fmt.Errorf("--strict is only supported by `security scan`")
			}
			if cmd != "security-scan" && arg == "--recursive" {
				return fmt.Errorf("--recursive is only supported by `security scan`")
			}
		case "--allow-host-execution":
			if cmd != "evaluate" && cmd != "compare" {
				return fmt.Errorf("--allow-host-execution is only supported by evaluate or compare")
			}
		case "--checks", "--runs", "--format", "--output":
			if i+1 >= len(args) || strings.HasPrefix(args[i+1], "--") {
				return fmt.Errorf("%s requires a value", arg)
			}
			i++
			value := args[i]
			switch arg {
			case "--checks":
				if cmd != "evaluate" {
					return fmt.Errorf("--checks is only supported by evaluate")
				}
				if value != "all" && value != "security" && value != "structure" && value != "functional" && value != "baseline" && value != "quality" {
					return fmt.Errorf("unsupported check %q; choose all, security, structure, functional, baseline, or quality", value)
				}
				checks = value
			case "--runs":
				if cmd != "evaluate" && cmd != "compare" {
					return fmt.Errorf("--runs is only supported by evaluate or compare")
				}
			case "--format":
				if cmd != "security-scan" || (value != "json" && value != "html") {
					return fmt.Errorf("--format for security scan must be json or html")
				}
			case "--output":
				if cmd != "security-scan" {
					return fmt.Errorf("--output is only supported by security scan")
				}
			}
		case "--help", "-h":
			return nil
		default:
			if strings.HasPrefix(arg, "-") {
				return fmt.Errorf("unknown flag %q; run `skill-eval %s --help`", arg, cmd)
			}
			return fmt.Errorf("unexpected argument %q", arg)
		}
	}
	if hasAll && checks != "" && checks != "all" {
		return fmt.Errorf("--all cannot be combined with --checks %q; choose one evaluation selection", checks)
	}
	return nil
}

func findEngine() (string, error) {
	executable, err := os.Executable()
	if err == nil {
		candidate := filepath.Join(filepath.Dir(executable), "engine", "dist", "index.js")
		if _, statErr := os.Stat(candidate); statErr == nil {
			return candidate, nil
		}
	}
	candidate := filepath.Join("engine", "dist", "index.js")
	if _, err := os.Stat(candidate); err == nil {
		return candidate, nil
	}
	return "", fmt.Errorf("evaluation engine not found at engine/dist/index.js; build it with `cd engine && npm run build`")
}

func isHelp(arg string) bool { return arg == "--help" || arg == "-h" }

func commandHelp(args []string) string {
	topic := ""
	if len(args) > 0 {
		topic = args[0]
	}
	switch topic {
	case "evaluate":
		return `Run the complete applicable evaluation suite, or select checks.

Usage: skill-eval evaluate <path> [--all] [--checks all|security|structure|functional|baseline|quality] [--runs N] [--allow-host-execution]

With no category flag, --all, and --checks all, the same full suite runs.
Missing functional/baseline configuration is reported as skipped/incomplete.
Configured host commands require both an allowlist and explicit opt-in; required
isolation is skipped if an isolation backend is unavailable.
`
	case "security", "security-scan":
		return `Scan skills for prompt injection, credential exposure, exfiltration,
dangerous commands, obfuscation, excessive permissions, and supply-chain risks.
The scanner reads text only and never executes skill instructions.

Usage: skill-eval security scan <path> [--strict] [--recursive] [--format json|html] [--output file]
`
	case "validate":
		return "Validate SKILL.md frontmatter and referenced local files.\n\nUsage: skill-eval validate <path>\n"
	case "validate-archive":
		return "Validate a zip archive's paths, entry types, and uncompressed size limits without extraction.\n\nUsage: skill-eval validate-archive <zip>\n"
	case "compare":
		return "Compare configured baseline and skill test cases.\n\nUsage: skill-eval compare <path> [--runs N] [--allow-host-execution]\nRequires eval.json with cases and baselineDir. Host commands require an allowlist and explicit opt-in.\n"
	case "report":
		return "Generate an HTML report from the saved evaluation result.\n\nUsage: skill-eval report <path>\n"
	default:
		return rootHelp + "\n"
	}
}

func fail(e error) { fmt.Fprintln(os.Stderr, e); os.Exit(1) }
