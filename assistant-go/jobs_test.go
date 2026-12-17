package main

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeNotifier struct {
	mu   sync.Mutex
	sent []string
}

func (f *fakeNotifier) Notify(_ context.Context, user, title, body string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sent = append(f.sent, user+"|"+title+"|"+body)
	return nil
}

var t0 = time.Date(2026, 12, 14, 8, 0, 0, 0, time.UTC) // 09:00 in Lagos (UTC+1)

func jobAgent(t *testing.T, llm LLM) (*Agent, *JobStore, *Store) {
	a, store := newTestAgent(t, llm)
	js, err := NewJobStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	a.jobs = js
	a.now = func() time.Time { return t0 }
	return a, js, store
}

func TestScheduleTaskThroughTheAgent(t *testing.T) {
	llm := &fakeLLM{replies: []Message{
		toolCall("j1", "schedule_task", `{"task":"Remind me to call Ade","at":"2026-12-15T09:00","repeat":"daily"}`),
		{Role: "assistant", Content: "Done, every day at 09:00."},
	}}
	a, js, _ := jobAgent(t, llm)
	a.SetTimeZone("u1", "Africa/Lagos")
	if _, err := a.Run(context.Background(), "u1", "remind me daily", "", nil, nil); err != nil {
		t.Fatal(err)
	}
	jobs := js.List("u1")
	if len(jobs) != 1 || jobs[0].Repeat != "daily" || jobs[0].TimeZone != "Africa/Lagos" {
		t.Fatalf("jobs: %+v", jobs)
	}
	if want := time.Date(2026, 12, 15, 8, 0, 0, 0, time.UTC); !jobs[0].RunAt.Equal(want) {
		t.Fatalf("local 09:00 Lagos should be 08:00 UTC, got %v", jobs[0].RunAt)
	}
	if !strings.Contains(llm.seen[0][0].Content, "Africa/Lagos") || !strings.Contains(llm.seen[0][0].Content, "schedule_task") {
		t.Fatal("prompt should state the time zone and the scheduling ability")
	}
	if len(js.List("u2")) != 0 {
		t.Fatal("jobs must be per user")
	}
}

func TestScheduleValidation(t *testing.T) {
	loc := time.UTC
	for name, tc := range map[string]struct {
		at string
		in int
	}{
		"past":       {"2026-12-13T09:00", 0},
		"too soon":   {"", 0},
		"too far":    {"2028-01-01T09:00", 0},
		"garbage":    {"tomorrow-ish", 0},
		"soon minus": {"2026-12-14T08:00:30", 0},
	} {
		if _, err := parseWhen(tc.at, tc.in, loc, t0); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
	if got, err := parseWhen("", 30, loc, t0); err != nil || !got.Equal(t0.Add(30*time.Minute)) {
		t.Fatalf("in_minutes: %v %v", got, err)
	}
	lagos, _ := time.LoadLocation("Africa/Lagos")
	if got, _ := parseWhen("2026-12-14T10:00", 0, lagos, t0); !got.Equal(time.Date(2026, 12, 14, 9, 0, 0, 0, time.UTC)) {
		t.Fatalf("local time not converted: %v", got)
	}
}

func TestJobLimitPerUser(t *testing.T) {
	js, _ := NewJobStore(t.TempDir())
	for i := 0; i < maxActiveJobsPerUser; i++ {
		if err := js.Add(&Job{User: "u1", Task: "x", RunAt: t0.Add(time.Hour), Repeat: "none"}); err != nil {
			t.Fatal(err)
		}
	}
	if err := js.Add(&Job{User: "u1", Task: "x", RunAt: t0.Add(time.Hour), Repeat: "none"}); err == nil {
		t.Fatal("limit not enforced")
	}
	if err := js.Add(&Job{User: "u2", Task: "x", RunAt: t0.Add(time.Hour), Repeat: "none"}); err != nil {
		t.Fatal("another user should be unaffected")
	}
}

func TestClaimIsAtMostOnceAndAdvancesRecurring(t *testing.T) {
	js, _ := NewJobStore(t.TempDir())
	_ = js.Add(&Job{User: "u1", Task: "once", RunAt: t0.Add(-time.Minute), Repeat: "none", TimeZone: "UTC"})
	_ = js.Add(&Job{User: "u1", Task: "daily", RunAt: t0.Add(-49 * time.Hour), Repeat: "daily", TimeZone: "UTC"})
	_ = js.Add(&Job{User: "u1", Task: "later", RunAt: t0.Add(time.Hour), Repeat: "none", TimeZone: "UTC"})
	due := js.Claim(t0)
	if len(due) != 2 {
		t.Fatalf("due=%d", len(due))
	}
	if again := js.Claim(t0); len(again) != 0 {
		t.Fatal("a claimed slot must not be claimed twice")
	}
	var daily Job
	for _, j := range js.List("u1") {
		if j.Task == "daily" {
			daily = j
		}
	}
	if !daily.RunAt.After(t0) || daily.RunAt.Sub(t0) > 24*time.Hour {
		t.Fatalf("missed slots should be skipped, next=%v", daily.RunAt)
	}
	if len(js.List("u1")) != 2 { // daily + later; "once" is done
		t.Fatalf("active: %+v", js.List("u1"))
	}
}

func TestJobsSurviveRestartAndCancelIsOwnerOnly(t *testing.T) {
	dir := t.TempDir()
	js, _ := NewJobStore(dir)
	job := &Job{User: "u1", Task: "x", RunAt: t0.Add(time.Hour), Repeat: "none", TimeZone: "UTC"}
	_ = js.Add(job)
	js2, err := NewJobStore(dir)
	if err != nil || len(js2.List("u1")) != 1 {
		t.Fatalf("reload failed: %v", err)
	}
	if js2.Cancel("u2", job.ID) {
		t.Fatal("another user cancelled it")
	}
	if !js2.Cancel("u1", job.ID) || len(js2.List("u1")) != 0 {
		t.Fatal("owner cancel failed")
	}
}

func TestSchedulerRunsDueJobAndNotifies(t *testing.T) {
	llm := &fakeLLM{replies: []Message{{Role: "assistant", Content: "Time to call Ade!"}}}
	a, js, store := jobAgent(t, llm)
	_ = js.Add(&Job{User: "u1", Task: "Remind me to call Ade", RunAt: t0.Add(-30 * time.Minute), Repeat: "none", TimeZone: "UTC"})
	n := &fakeNotifier{}
	NewScheduler(a, js, n).Tick(context.Background(), t0)
	if len(n.sent) != 1 || !strings.Contains(n.sent[0], "Time to call Ade!") || !strings.HasPrefix(n.sent[0], "u1|") {
		t.Fatalf("sent=%v", n.sent)
	}
	sess, _ := store.Load("u1")
	if len(sess.Messages) != 2 || !strings.HasPrefix(sess.Messages[0].Content, "⏰") {
		t.Fatalf("result must land in the chat: %+v", sess.Messages)
	}
	if !strings.Contains(llm.seen[0][len(llm.seen[0])-1].Content, "ran late") && !strings.Contains(llm.seen[0][len(llm.seen[0])-1].Content, "due now") {
		t.Fatal("model should be told this is a due task")
	}
	NewScheduler(a, js, n).Tick(context.Background(), t0)
	if len(n.sent) != 1 {
		t.Fatal("job ran twice")
	}
}

func TestScheduledRunCannotScheduleOrUsePhone(t *testing.T) {
	llm := &fakeLLM{replies: []Message{
		toolCall("s", "schedule_task", `{"task":"loop","in_minutes":5}`),
		{Role: "assistant", Content: "ok"},
	}}
	a, js, _ := jobAgent(t, llm)
	_ = js.Add(&Job{User: "u1", Task: "t", RunAt: t0.Add(-time.Minute), Repeat: "none", TimeZone: "UTC"})
	NewScheduler(a, nil2(js), &fakeNotifier{}).Tick(context.Background(), t0)
	if n := len(js.List("u1")); n != 0 {
		t.Fatalf("a background run created %d new jobs", n)
	}
	for _, spec := range a.specs(map[string]bool{}, true) {
		if spec.Name == "schedule_task" || spec.Name == "send_sms" || spec.Name == "device_info" {
			t.Fatalf("%s offered to a background run", spec.Name)
		}
	}
}

func nil2(js *JobStore) *JobStore { return js }

func TestFailedOneShotIsMarkedAndUserTold(t *testing.T) {
	a, js, _ := jobAgent(t, &failingLLM{})
	_ = js.Add(&Job{User: "u1", Task: "Do thing", RunAt: t0.Add(-time.Minute), Repeat: "none", TimeZone: "UTC"})
	n := &fakeNotifier{}
	NewScheduler(a, js, n).Tick(context.Background(), t0)
	if len(n.sent) != 1 || !strings.Contains(n.sent[0], "couldn't") && !strings.Contains(n.sent[0], "didn't finish") {
		t.Fatalf("sent=%v", n.sent)
	}
	if len(js.List("u1")) != 0 {
		t.Fatal("failed one-shot should leave the active list")
	}
}

type failingLLM struct{}

func (failingLLM) Complete(context.Context, []Message, []ToolSpec) (Message, error) {
	return Message{}, &LLMError{Status: 500}
}

func TestNextRunKeepsLocalClockAcrossDST(t *testing.T) {
	ny := "America/New_York"
	prev := time.Date(2026, 3, 7, 14, 0, 0, 0, time.UTC) // 09:00 EST
	next := nextRun(prev, "daily", ny, time.Date(2026, 3, 8, 15, 0, 0, 0, time.UTC))
	loc, _ := time.LoadLocation(ny)
	if h := next.In(loc).Hour(); h != 9 {
		t.Fatalf("local hour drifted to %d (%v)", h, next)
	}
}
