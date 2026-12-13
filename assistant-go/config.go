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
	LLMKey     string
	LLMBaseURL string
	LLMModel   string
	LLMTimeout time.Duration
	MaxSteps   int
	MaxHistory int // stored messages before older ones are summarised
	KeepRecent int // messages kept verbatim after a summary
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

func LoadConfig() Config {
	listen := env("CLAW_LISTEN", "")
	if listen == "" {
		listen = ":" + env("PORT", "8080") // Render/Heroku style
	}
	return Config{
		Listen:     listen,
		APIToken:   env("CLAW_API_TOKEN", ""),
		DataDir:    env("CLAW_DATA_DIR", "./data"),
		SkillsDir:  env("CLAW_SKILLS_DIR", "./skills"),
		LLMKey:     env("LLM_API_KEY", ""),
		LLMBaseURL: strings.TrimRight(env("LLM_BASE_URL", "https://api.openai.com/v1"), "/"),
		LLMModel:   env("LLM_MODEL", "gpt-4o-mini"),
		LLMTimeout: time.Duration(envInt("LLM_TIMEOUT_SECONDS", 60)) * time.Second,
		MaxSteps:   envInt("CLAW_MAX_STEPS", 6),
		MaxHistory: envInt("CLAW_MAX_HISTORY", 40),
		KeepRecent: envInt("CLAW_KEEP_RECENT", 16),
	}
}
