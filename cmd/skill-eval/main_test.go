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
	}
	for _, test := range tests {
		err := validateArgs(test.args)
		if err == nil || !strings.Contains(err.Error(), test.want) {
			t.Errorf("%v error = %v, want text %q", test.args, err, test.want)
		}
	}
}

func TestRootHelpDocumentsPurposeDefaultsAndExitCodes(t *testing.T) {
	for _, text := range []string{"evaluates agent skills", "default", "--checks all", "Exit codes:", "3  Required evaluation"} {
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
