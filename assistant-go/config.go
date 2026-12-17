package main

import (
	"os"
	"strconv"
	"strings"
	"time"
)

// Config is read from the environment so the same binary runs on Render,
// Docker, or a laptop.
type Config struct {
	Listen     string
	APIToken   string // shared secret the 9tel backend sends as a Bearer token
	DataDir    string
	SkillsDir  string
	AgentDir   string // AGENT.md and TOOLS.md: the assistant's identity and tool guide
	NotifyURL  string // backend endpoint that pushes a notification to a phone
	LLMKey     string
	LLMBaseURL string
	LLMModel   string
	Models     []ModelOption // models users may pick from (first = default)
	LLMTimeout time.Duration
	MaxSteps   int
	MaxHistory int // stored messages before older ones are summarised
	KeepRecent int // messages kept verbatim after a summary

	DailyLimit     int    // messages per user per UTC day; 0 = unlimited
	SearchProvider string // "brave" or "tavily"; empty disables web_search
	SearchKey      string
	SearchURL      string // override of the provider's API address (tests)
}

func env(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func envInt(key string, def int) int {
	if n, err := strconv.Atoi(os.Getenv(key)); err == nil && n > 0 {
		return n
	}
	return def
}

// envIntOrZero is like envInt but accepts 0 (used for "no limit").
func envIntOrZero(key string, def int) int {
	if n, err := strconv.Atoi(strings.TrimSpace(os.Getenv(key))); err == nil && n >= 0 {
		return n
	}
	return def
}

// ModelOption is one entry of the model picker.
type ModelOption struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

// parseModels reads CLAW_MODELS: "id|Label,id2|Label 2" (label optional).
func parseModels(raw, fallback string) []ModelOption {
	var out []ModelOption
	seen := map[string]bool{}
	for _, part := range strings.Split(raw, ",") {
		id, label, _ := strings.Cut(strings.TrimSpace(part), "|")
		id, label = strings.TrimSpace(id), strings.TrimSpace(label)
		if id == "" || seen[id] || len(id) > 100 {
			continue
		}
		if label == "" {
			label = id
		}
		seen[id] = true
		out = append(out, ModelOption{ID: id, Label: label})
	}
	if len(out) == 0 {
		out = []ModelOption{{ID: fallback, Label: fallback}}
	}
	return out
}

func LoadConfig() Config {
	listen := env("CLAW_LISTEN", "")
	if listen == "" {
		listen = ":" + env("PORT", "8080") // Render/Heroku style
	}
	model := env("LLM_MODEL", "gpt-4o-mini")
	models := parseModels(env("CLAW_MODELS", ""), model)
	return Config{
		Listen:     listen,
		Models:     models,
		APIToken:   env("CLAW_API_TOKEN", ""),
		DataDir:    env("CLAW_DATA_DIR", "./data"),
		SkillsDir:  env("CLAW_SKILLS_DIR", "./skills"),
		AgentDir:   env("CLAW_AGENT_DIR", "./agent"),
		NotifyURL:  env("CLAW_NOTIFY_URL", ""),
		LLMKey:     env("LLM_API_KEY", ""),
		LLMBaseURL: strings.TrimRight(env("LLM_BASE_URL", "https://api.openai.com/v1"), "/"),
		LLMModel:   models[0].ID,
		LLMTimeout: time.Duration(envInt("LLM_TIMEOUT_SECONDS", 60)) * time.Second,
		MaxSteps:   envInt("CLAW_MAX_STEPS", 12),
		MaxHistory: envInt("CLAW_MAX_HISTORY", 40),
		KeepRecent: envInt("CLAW_KEEP_RECENT", 16),

		DailyLimit:     envIntOrZero("CLAW_DAILY_LIMIT", 100),
		SearchProvider: strings.ToLower(env("CLAW_SEARCH_PROVIDER", "")),
		SearchKey:      env("CLAW_SEARCH_API_KEY", ""),
		SearchURL:      strings.TrimRight(env("CLAW_SEARCH_URL", ""), "/"),
	}
}
