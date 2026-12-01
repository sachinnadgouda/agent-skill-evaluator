package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

func main() {
	if len(os.Args) < 3 {
		fmt.Fprintln(os.Stderr, "usage: skill-eval <validate|evaluate|compare|report> <skill-path> [--runs N]")
		os.Exit(2)
	}
	command, path := os.Args[1], os.Args[2]
	if command == "validate" {
		b, e := os.ReadFile(filepath.Join(path, "SKILL.md"))
		if e != nil {
			fail(e)
		}
		s := string(b)
		valid := strings.HasPrefix(s, "---\n") && strings.Contains(s, "\nname:") && strings.Contains(s, "\ndescription:")
		json.NewEncoder(os.Stdout).Encode(map[string]any{"valid": valid, "path": path})
		if !valid {
			os.Exit(1)
		}
		return
	}
	if command != "evaluate" && command != "compare" && command != "report" {
		fail(fmt.Errorf("unknown command: %s", command))
	}
	args := append([]string{"engine/dist/index.js", command, path}, os.Args[3:]...)
	c := exec.Command("node", args...)
	c.Stdout = os.Stdout
	c.Stderr = os.Stderr
	if e := c.Run(); e != nil {
		fail(e)
	}
}
func fail(e error) { fmt.Fprintln(os.Stderr, e); os.Exit(1) }
