package main

import (
	"os"
	"path/filepath"
	"strings"
)

// defaultPersona is used when the agent/ folder is missing.
const defaultPersona = "You are Aboki AI, a friendly, capable general-purpose assistant inside the 9tel app. Help with any task. Be concise and honest, reply in the user's language, and report results truthfully."

// LoadPersona reads AGENT.md (who the assistant is and how it behaves) and
// TOOLS.md (how to use each tool) so they can be edited without touching
// code. The safety rules stay in code and are always appended after these.
func LoadPersona(dir string) string {
	var parts []string
	for _, name := range []string{"AGENT.md", "TOOLS.md"} {
		if b, err := os.ReadFile(filepath.Join(dir, name)); err == nil {
			if t := strings.TrimSpace(string(b)); t != "" {
				parts = append(parts, t)
			}
		}
	}
	if len(parts) == 0 {
		return defaultPersona
	}
	return strings.Join(parts, "\n\n")
}
