// claw is a small standalone AI-assistant runtime: an agent loop with tools,
// skills, persistent per-user memory and an HTTP API, built on the Go
// standard library only.
//
//	claw serve   run the HTTP service (used by the 9tel backend)
//	claw chat    talk to the agent in the terminal
package main

import (
	"bufio"
	"context"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

func build(cfg Config) (*Agent, *Store, *JobStore) {
	if cfg.LLMKey == "" {
		log.Fatal("LLM_API_KEY is required")
	}
	store, err := NewStore(cfg.DataDir)
	if err != nil {
		log.Fatalf("data dir: %v", err)
	}
	llm := &OpenAICompat{BaseURL: cfg.LLMBaseURL, Key: cfg.LLMKey, Model: cfg.LLMModel, HTTP: &http.Client{Timeout: cfg.LLMTimeout}}
	jobs, err := NewJobStore(cfg.DataDir)
	if err != nil {
		log.Fatalf("jobs: %v", err)
	}
	agent := NewAgent(cfg, llm, store, LoadSkills(cfg.SkillsDir), NewFetcher(false))
	agent.jobs = jobs
	agent.persona = LoadPersona(cfg.AgentDir)
	agent.searcher = NewSearcher(cfg.SearchProvider, cfg.SearchKey, cfg.SearchURL)
	return agent, store, jobs
}

func main() {
	cmd := "serve"
	if len(os.Args) > 1 {
		cmd = os.Args[1]
	}
	cfg := LoadConfig()
	switch cmd {
	case "serve":
		if cfg.APIToken == "" {
			log.Fatal("CLAW_API_TOKEN is required (the 9tel backend sends it as a Bearer token)")
		}
		agent, store, jobs := build(cfg)
		srv := &http.Server{
			Addr:              cfg.Listen,
			Handler:           (&Server{cfg: cfg, agent: agent, store: store}).Handler(),
			ReadHeaderTimeout: 10 * time.Second,
			ReadTimeout:       30 * time.Second,
			IdleTimeout:       60 * time.Second,
		}
		sctx, stopScheduler := context.WithCancel(context.Background())
		defer stopScheduler()
		go NewScheduler(agent, jobs, NewNotifier(cfg.NotifyURL, cfg.APIToken)).Run(sctx)
		go func() {
			stop := make(chan os.Signal, 1)
			signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
			<-stop
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			stopScheduler()
			_ = srv.Shutdown(ctx)
		}()
		log.Printf("claw listening on %s (model %s)", cfg.Listen, cfg.LLMModel)
		if err := srv.ListenAndServe(); err != http.ErrServerClosed {
			log.Fatal(err)
		}
	case "chat":
		agent, _, _ := build(cfg)
		in := bufio.NewScanner(os.Stdin)
		fmt.Print("you> ")
		for in.Scan() {
			line := strings.TrimSpace(in.Text())
			if line == "/quit" {
				return
			}
			if line != "" {
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
				res, err := agent.Run(ctx, "cli", line, "", nil, func(e Event) {
					if e.Type == "tool" {
						fmt.Printf("  [tool: %s]\n", e.Name)
					}
				})
				cancel()
				if err != nil {
					fmt.Println("error:", err)
				} else {
					fmt.Println("claw>", res.Reply)
				}
			}
			fmt.Print("you> ")
		}
	default:
		fmt.Fprintln(os.Stderr, "usage: claw [serve|chat]")
		os.Exit(2)
	}
}
