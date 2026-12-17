package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"
)

// Job is work the user asked the assistant to do later (once, or every day /
// week). It runs on the server, with the app closed, and the result is pushed
// to the phone and added to the chat.
type Job struct {
	ID       string    `json:"id"`
	User     string    `json:"user"`
	Task     string    `json:"task"`
	RunAt    time.Time `json:"run_at"`
	Repeat   string    `json:"repeat"` // "none" | "daily" | "weekly"
	TimeZone string    `json:"time_zone"`
	Runs     int       `json:"runs"`
	Status   string    `json:"status"` // "active" | "done" | "failed" | "cancelled"
	Created  time.Time `json:"created"`
}

const (
	maxActiveJobsPerUser = 10
	maxJobRuns           = 90 // a recurring job ends by itself after this many runs
	maxJobHorizon        = 365 * 24 * time.Hour
	minJobLead           = time.Minute
	maxTaskChars         = 500
)

// JobStore keeps all jobs in one JSON file (atomic rewrite on every change).
type JobStore struct {
	mu   sync.Mutex
	path string
	jobs map[string]*Job
}

func NewJobStore(dir string) (*JobStore, error) {
	js := &JobStore{path: filepath.Join(dir, "jobs.json"), jobs: map[string]*Job{}}
	b, err := os.ReadFile(js.path)
	if errors.Is(err, os.ErrNotExist) {
		return js, nil
	}
	if err != nil {
		return nil, err
	}
	var list []*Job
	if err := json.Unmarshal(b, &list); err != nil {
		return nil, err
	}
	for _, j := range list {
		js.jobs[j.ID] = j
	}
	return js, nil
}

func (js *JobStore) saveLocked() error {
	list := make([]*Job, 0, len(js.jobs))
	for _, j := range js.jobs {
		// finished jobs are kept briefly for "list", then dropped
		if j.Status != "active" && time.Since(j.RunAt) > 7*24*time.Hour {
			continue
		}
		list = append(list, j)
	}
	sort.Slice(list, func(a, b int) bool { return list[a].Created.Before(list[b].Created) })
	b, err := json.Marshal(list)
	if err != nil {
		return err
	}
	tmp := js.path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, js.path)
}

func (js *JobStore) activeCount(user string) int {
	n := 0
	for _, j := range js.jobs {
		if j.User == user && j.Status == "active" {
			n++
		}
	}
	return n
}

func (js *JobStore) Add(j *Job) error {
	js.mu.Lock()
	defer js.mu.Unlock()
	if js.activeCount(j.User) >= maxActiveJobsPerUser {
		return errors.New("too many scheduled tasks: cancel one first (limit 10)")
	}
	j.ID, j.Status, j.Created = newID()[:8], "active", time.Now().UTC()
	js.jobs[j.ID] = j
	return js.saveLocked()
}

func (js *JobStore) List(user string) []Job {
	js.mu.Lock()
	defer js.mu.Unlock()
	var out []Job
	for _, j := range js.jobs {
		if j.User == user && j.Status == "active" {
			out = append(out, *j)
		}
	}
	sort.Slice(out, func(a, b int) bool { return out[a].RunAt.Before(out[b].RunAt) })
	return out
}

func (js *JobStore) Cancel(user, id string) bool {
	js.mu.Lock()
	defer js.mu.Unlock()
	j, ok := js.jobs[id]
	if !ok || j.User != user || j.Status != "active" {
		return false
	}
	j.Status = "cancelled"
	_ = js.saveLocked()
	return true
}

// Claim returns the jobs that are due and moves each one forward BEFORE it
// runs (recurring: to its next slot; one-shot: out of "active"), so a crash
// or restart can never run the same slot twice.
func (js *JobStore) Claim(now time.Time) []Job {
	js.mu.Lock()
	defer js.mu.Unlock()
	var due []Job
	for _, j := range js.jobs {
		if j.Status != "active" || j.RunAt.After(now) {
			continue
		}
		due = append(due, *j)
		j.Runs++
		if j.Repeat == "none" || j.Runs >= maxJobRuns {
			j.Status = "done"
			continue
		}
		j.RunAt = nextRun(j.RunAt, j.Repeat, j.TimeZone, now)
	}
	if len(due) > 0 {
		_ = js.saveLocked()
	}
	sort.Slice(due, func(a, b int) bool { return due[a].RunAt.Before(due[b].RunAt) })
	return due
}

func (js *JobStore) MarkFailed(id string) {
	js.mu.Lock()
	defer js.mu.Unlock()
	if j, ok := js.jobs[id]; ok && j.Repeat == "none" {
		j.Status = "failed"
		_ = js.saveLocked()
	}
}

// nextRun is the first slot after `now` on the job's daily/weekly cadence,
// kept at the same local clock time (so it survives daylight-saving shifts).
// Slots missed while the server was down are skipped, not replayed.
func nextRun(prev time.Time, repeat, zone string, now time.Time) time.Time {
	loc, err := time.LoadLocation(zone)
	if err != nil {
		loc = time.UTC
	}
	step := 1
	if repeat == "weekly" {
		step = 7
	}
	t := prev.In(loc)
	for !t.After(now) {
		t = t.AddDate(0, 0, step)
	}
	return t.UTC()
}
