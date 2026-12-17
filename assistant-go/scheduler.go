package main

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"net/http"
	"strings"
	"time"
)

// Notifier tells the 9tel backend to push a notification to a user's phone.
type Notifier interface {
	Notify(ctx context.Context, user, title, body string) error
}

type httpNotifier struct {
	url, token string
	client     *http.Client
}

func NewNotifier(url, token string) Notifier {
	if url == "" {
		return nil
	}
	// The backend may be asleep on a free plan; the first request wakes it.
	return &httpNotifier{url: url, token: token, client: &http.Client{Timeout: 70 * time.Second}}
}

func (n *httpNotifier) Notify(ctx context.Context, user, title, body string) error {
	payload, _ := json.Marshal(map[string]string{"user_id": user, "title": title, "body": body})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, n.url, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+n.token)
	resp, err := n.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		log.Printf("notify: backend answered %d", resp.StatusCode)
	}
	return nil
}

// Scheduler runs due jobs in the background.
type Scheduler struct {
	agent    *Agent
	jobs     *JobStore
	notifier Notifier
	every    time.Duration
}

func NewScheduler(agent *Agent, jobs *JobStore, notifier Notifier) *Scheduler {
	return &Scheduler{agent: agent, jobs: jobs, notifier: notifier, every: 30 * time.Second}
}

// Run blocks until ctx is cancelled. It also runs once immediately, which
// catches up on jobs that came due while the service was asleep or down.
func (s *Scheduler) Run(ctx context.Context) {
	s.Tick(ctx, time.Now())
	t := time.NewTicker(s.every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-t.C:
			s.Tick(ctx, now)
		}
	}
}

func (s *Scheduler) Tick(ctx context.Context, now time.Time) {
	for _, job := range s.jobs.Claim(now) {
		if ctx.Err() != nil {
			return
		}
		s.runJob(ctx, job, now)
	}
}

func (s *Scheduler) runJob(ctx context.Context, job Job, now time.Time) {
	jctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	late := ""
	if lag := now.Sub(job.RunAt); lag > 10*time.Minute {
		late = " (this ran late because the assistant was offline at the scheduled time)"
	}
	reply, err := s.agent.RunScheduled(jctx, job, late)
	if err != nil {
		log.Printf("scheduled job %s failed: %v", job.ID, err)
		s.jobs.MarkFailed(job.ID)
		s.notify(ctx, job.User, "Scheduled task didn't finish", "I couldn't complete: "+truncate(job.Task, 80))
		return
	}
	s.notify(ctx, job.User, "9tel Assistant", truncate(strings.Join(strings.Fields(reply), " "), 180))
}

func (s *Scheduler) notify(ctx context.Context, user, title, body string) {
	if s.notifier == nil {
		return
	}
	nctx, cancel := context.WithTimeout(ctx, 80*time.Second)
	defer cancel()
	if err := s.notifier.Notify(nctx, user, title, body); err != nil {
		log.Printf("notify failed: %v", err)
	}
}
