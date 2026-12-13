package main

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// Skill is a markdown instruction file the agent can load on demand:
//
//	---
//	name: esim-help
//	description: when the user asks about eSIM
//	---
//	...instructions...
type Skill struct{ Name, Description, Body string }

func LoadSkills(dir string) map[string]Skill {
	out := map[string]Skill{}
	files, _ := filepath.Glob(filepath.Join(dir, "*.md"))
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			continue
		}
		sk := parseSkill(string(b))
		if sk.Name == "" {
			sk.Name = strings.TrimSuffix(filepath.Base(f), ".md")
		}
		out[sk.Name] = sk
	}
	return out
}

func parseSkill(text string) Skill {
	var sk Skill
	text = strings.ReplaceAll(text, "\r\n", "\n")
	if strings.HasPrefix(text, "---\n") {
		if end := strings.Index(text[4:], "\n---"); end >= 0 {
			for _, line := range strings.Split(text[4:4+end], "\n") {
				k, v, ok := strings.Cut(line, ":")
				if !ok {
					continue
				}
				switch strings.TrimSpace(k) {
				case "name":
					sk.Name = strings.TrimSpace(v)
				case "description":
					sk.Description = strings.TrimSpace(v)
				}
			}
			text = strings.TrimLeft(text[4+end+4:], "\n")
		}
	}
	sk.Body = strings.TrimSpace(text)
	return sk
}

func skillIndex(skills map[string]Skill) string {
	if len(skills) == 0 {
		return ""
	}
	names := make([]string, 0, len(skills))
	for n := range skills {
		names = append(names, n)
	}
	sort.Strings(names)
	var b strings.Builder
	for _, n := range names {
		b.WriteString("- " + n + ": " + skills[n].Description + "\n")
	}
	return b.String()
}
