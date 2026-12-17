package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func sseProvider(t *testing.T, chunks []string, hold <-chan struct{}) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		f := w.(http.Flusher)
		for i, c := range chunks {
			fmt.Fprintf(w, "data: %s\n\n", c)
			f.Flush()
			if hold != nil && i == 1 {
				select {
				case <-hold:
				case <-r.Context().Done():
					return
				}
			}
		}
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
}

func TestCompleteStreamTextAndToolCalls(t *testing.T) {
	srv := sseProvider(t, []string{
		`{"choices":[{"delta":{"content":"Hel"}}]}`,
		`{"choices":[{"delta":{"content":"lo **you**"}}]}`,
	}, nil)
	defer srv.Close()
	llm := &OpenAICompat{BaseURL: srv.URL, Key: "k", Model: "m", HTTP: srv.Client()}
	var got []string
	m, err := llm.CompleteStream(context.Background(), []Message{{Role: "user", Content: "hi"}}, nil, func(d string) { got = append(got, d) })
	if err != nil || m.Content != "Hello **you**" || len(got) != 2 {
		t.Fatalf("%v %q %v", err, m.Content, got)
	}

	srv2 := sseProvider(t, []string{
		`{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"current_","arguments":"{"}}]}}]}`,
		`{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"time","arguments":"}"}}]}}]}`,
	}, nil)
	defer srv2.Close()
	llm2 := &OpenAICompat{BaseURL: srv2.URL, Key: "k", Model: "m", HTTP: srv2.Client()}
	m, err = llm2.CompleteStream(context.Background(), nil, nil, func(string) { t.Fatal("no text expected") })
	if err != nil || len(m.ToolCalls) != 1 || m.ToolCalls[0].Function.Name != "current_time" || m.ToolCalls[0].Function.Arguments != "{}" || m.ToolCalls[0].ID != "c1" {
		t.Fatalf("%v %+v", err, m.ToolCalls)
	}

	// A provider that ignores "stream" still works.
	plain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"choices":[{"message":{"role":"assistant","content":"plain answer"}}]}`)
	}))
	defer plain.Close()
	llm3 := &OpenAICompat{BaseURL: plain.URL, Key: "k", Model: "m", HTTP: plain.Client()}
	got = nil
	m, err = llm3.CompleteStream(context.Background(), nil, nil, func(d string) { got = append(got, d) })
	if err != nil || m.Content != "plain answer" || len(got) != 1 {
		t.Fatalf("%v %v", err, m)
	}
}

func TestStopKeepsPartialAnswer(t *testing.T) {
	hold := make(chan struct{})
	srv := sseProvider(t, []string{
		`{"choices":[{"delta":{"content":"First part. "}}]}`,
		`{"choices":[{"delta":{"content":"Second part."}}]}`,
	}, hold)
	defer srv.Close()
	defer close(hold)
	llm := &OpenAICompat{BaseURL: srv.URL, Key: "k", Model: "m", HTTP: srv.Client()}
	ag, store := newTestAgent(t, llm)
	ctx, cancel := context.WithCancel(context.Background())
	seen := make(chan struct{}, 4)
	done := make(chan Result, 1)
	go func() {
		res, _ := ag.Run(ctx, "u1", "tell me a story", "", nil, func(e Event) {
			if e.Type == "delta" {
				seen <- struct{}{}
			}
		})
		done <- res
	}()
	<-seen
	<-seen // both pieces arrived; the provider now stalls
	cancel()
	select {
	case res := <-done:
		if !strings.Contains(res.Reply, "First part. Second part.") || !strings.HasSuffix(res.Reply, stoppedNote) {
			t.Fatalf("reply %q", res.Reply)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Run did not stop")
	}
	sess, _ := store.Load("u1")
	if len(sess.Messages) != 2 || sess.Messages[0].Content != "tell me a story" || !strings.HasSuffix(sess.Messages[1].Content, stoppedNote) {
		t.Fatalf("stored %+v", sess.Messages)
	}
}

func TestCancelPausedTurnUndoAndMemory(t *testing.T) {
	llm := &fakeLLM{replies: []Message{toolCall("1", "battery_status", "{}"), {Role: "assistant", Content: "done"}}}
	ag, store := newTestAgent(t, llm)
	res, err := ag.Run(context.Background(), "u1", "how is my battery?", "", []string{"battery_status"}, nil)
	if err != nil || res.TurnID == "" {
		t.Fatal(err, res)
	}
	if _, err := ag.Cancel("someone-else", res.TurnID); err == nil {
		t.Fatal("another user must not cancel it")
	}
	out, err := ag.Cancel("u1", res.TurnID)
	if err != nil || out.Reply != stoppedNote {
		t.Fatal(err, out)
	}
	if _, err := ag.Cancel("u1", res.TurnID); err == nil {
		t.Fatal("a turn can only be cancelled once")
	}
	sess, _ := store.Load("u1")
	if len(sess.Messages) != 2 || sess.Messages[1].Content != stoppedNote {
		t.Fatalf("%+v", sess.Messages)
	}

	// Undo removes the last exchange and returns the user's words.
	llm.i = 0
	llm.replies = []Message{{Role: "assistant", Content: "hello"}}
	if _, err := ag.Run(context.Background(), "u1", "second question", "", nil, nil); err != nil {
		t.Fatal(err)
	}
	text, err := ag.UndoLast("u1")
	if err != nil || text != "second question" {
		t.Fatal(err, text)
	}
	sess, _ = store.Load("u1")
	if len(sess.Messages) != 2 {
		t.Fatalf("%+v", sess.Messages)
	}
	if _, err := ag.UndoLast("nobody"); err == nil {
		t.Fatal("nothing to undo")
	}

	// Notes: list, delete one (text must match), delete all.
	sess, _ = store.Load("u1")
	sess.Memory = []string{"likes tea", "lives in Lagos"}
	_ = store.Save("u1", sess)
	notes, _ := ag.Memory("u1")
	if len(notes) != 2 {
		t.Fatal(notes)
	}
	if err := ag.ForgetNote("u1", 0, "wrong text"); err == nil {
		t.Fatal("stale delete must fail")
	}
	if err := ag.ForgetNote("u1", 0, "likes tea"); err != nil {
		t.Fatal(err)
	}
	notes, _ = ag.Memory("u1")
	if len(notes) != 1 || notes[0] != "lives in Lagos" {
		t.Fatal(notes)
	}
	if err := ag.ForgetAllNotes("u1"); err != nil {
		t.Fatal(err)
	}
	if notes, _ = ag.Memory("u1"); len(notes) != 0 {
		t.Fatal(notes)
	}
}

func TestStreamEndpointsOverHTTP(t *testing.T) {
	srv := sseProvider(t, []string{
		`{"choices":[{"delta":{"content":"Hi "}}]}`,
		`{"choices":[{"delta":{"content":"there"}}]}`,
	}, nil)
	defer srv.Close()
	llm := &OpenAICompat{BaseURL: srv.URL, Key: "k", Model: "m", HTTP: srv.Client()}
	ag, store := newTestAgent(t, llm)
	ts := httptest.NewServer((&Server{cfg: Config{APIToken: "tok"}, agent: ag, store: store}).Handler())
	defer ts.Close()
	do := func(method, path, body string) (int, string) {
		req, _ := http.NewRequest(method, ts.URL+path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer tok")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var sb strings.Builder
		buf := make([]byte, 4096)
		for {
			n, err := resp.Body.Read(buf)
			sb.Write(buf[:n])
			if err != nil {
				break
			}
		}
		return resp.StatusCode, sb.String()
	}
	code, out := do("POST", "/v1/chat", `{"user_id":"u1","message":"hello","stream":true}`)
	i1, i2, i3 := strings.Index(out, "event: delta"), strings.LastIndex(out, "event: delta"), strings.Index(out, "event: reply")
	if code != 200 || i1 < 0 || i2 <= i1 || i3 < i2 || !strings.Contains(out, "Hi there") {
		t.Fatalf("%d %q", code, out)
	}
	if strings.Count(out, "event: reply") != 1 {
		t.Fatalf("reply sent twice: %q", out)
	}
	code, out = do("POST", "/v1/history/undo?user_id=u1", "")
	if code != 200 || !strings.Contains(out, "hello") {
		t.Fatalf("%d %s", code, out)
	}
	if code, _ = do("POST", "/v1/history/undo?user_id=u1", ""); code != 409 {
		t.Fatal(code)
	}
	sess, _ := store.Load("u1")
	sess.Memory = []string{"a note"}
	_ = store.Save("u1", sess)
	if code, out = do("GET", "/v1/memory?user_id=u1", ""); code != 200 || !strings.Contains(out, "a note") {
		t.Fatal(code, out)
	}
	if code, _ = do("DELETE", "/v1/memory?user_id=u1&index=0&text=nope", ""); code != 409 {
		t.Fatal(code)
	}
	if code, _ = do("DELETE", "/v1/memory?user_id=u1&index=0&text=a+note", ""); code != 200 {
		t.Fatal(code)
	}
}
