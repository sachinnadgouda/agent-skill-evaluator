package main

import (
	"strings"
	"testing"
)

func TestValidateArgsAcceptsSupportedEvaluationForms(t *testing.T) {
	tests := [][]string{
		{"evaluate", "./skill"},
		{"evaluate", "./skill", "--all"},
		{"evaluate", "./skill", "--checks", "all"},
		{"evaluate", "./skill", "--checks", "functional"},
		{"evaluate", "./skill", "--allow-host-execution"},
		{"security-scan", "./skill", "--strict"},
		{"security-scan", "./skills", "--recursive", "--format", "html", "--output", "report.html"},
		{"validate", "./skill"},
		{"compare", "./skill", "--runs", "3"},
		{"benchmark", "./skill", "--agent", "codex", "--project", "./project", "--runs", "2", "--allow-agent-execution"},
		{"compare", "./skill", "--reference-skill", "./previous", "--agent", "codex", "--project", "./project", "--allow-agent-execution"},
	}
	for _, args := range tests {
		if err := validateArgs(args); err != nil {
			t.Errorf("%v unexpectedly failed: %v", args, err)
		}
	}
}

func TestValidateArgsRejectsUnsupportedCombinationsActionably(t *testing.T) {
	tests := []struct {
		args []string
		want string
	}{
		{[]string{"validate", "./skill", "--strict"}, "only supported by `security scan`"},
		{[]string{"evaluate", "./skill", "--format", "html"}, "must be json or html"},
		{[]string{"evaluate", "./skill", "--checks", "unknown"}, "choose all, security"},
		{[]string{"compare", "./skill", "--recursive"}, "only supported by `security scan`"},
		{[]string{"security-scan", "./skill", "--format"}, "requires a value"},
		{[]string{"evaluate", "./skill", "--checks", "functional", "--all"}, "cannot be combined"},
		{[]string{"validate", "./skill", "--allow-host-execution"}, "only supported by evaluate or compare"},
		{[]string{"benchmark", "./skill", "--agent", "unknown"}, "requires codex or claude"},
		{[]string{"evaluate", "./skill", "--allow-agent-execution"}, "only supported by benchmark"},
		{[]string{"benchmark", "./skill", "--project"}, "requires a directory path"},
		{[]string{"compare", "./skill", "--agent", "codex"}, "require --reference-skill"},
		{[]string{"compare", "./skill", "--reference-skill", "./previous", "--agent", "codex", "--project", "./project", "--allow-host-execution"}, "not used by agent comparison"},
	}

	for _, test := range tests {
		err := validateArgs(test.args)
		if err == nil || !strings.Contains(err.Error(), test.want) {
			t.Errorf("%v error = %v, want text %q", test.args, err, test.want)
		}
	}
}

func TestBenchmarkHelpDocumentsConsentAndIncompleteBehavior(t *testing.T) {
	help := commandHelp([]string{"benchmark"})
	for _, text := range []string{"--agent codex|claude", "--project", "--allow-agent-execution", "reported incomplete"} {
		if !strings.Contains(help, text) {
			t.Errorf("benchmark help missing %q", text)
		}
	}
}

func TestRootHelpDocumentsPurposeDefaultsAndExitCodes(t *testing.T) {
	for _, text := range []string{"evaluates agent skills", "default", "--checks all", "benchmark <path>", "Exit codes:", "3  Required evaluation"} {
		if !strings.Contains(rootHelp, text) {
			t.Errorf("root help missing %q", text)
		}
	}
}

func TestEvaluateHelpDocumentsDefaultsAndIncompleteStatus(t *testing.T) {
	help := commandHelp([]string{"evaluate"})
	for _, text := range []string{"--all", "--checks", "skipped/incomplete"} {
		if !strings.Contains(help, text) {
			t.Errorf("evaluate help missing %q", text)
		}
	}
}
