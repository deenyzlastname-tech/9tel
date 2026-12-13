package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// fakeLLM replays scripted replies and records what it was sent.
type fakeLLM struct {
	replies []Message
	seen    [][]Message
	i       int
}

func (f *fakeLLM) Complete(_ context.Context, msgs []Message, _ []ToolSpec) (Message, error) {
	f.seen = append(f.seen, msgs)
	if f.i >= len(f.replies) {
		return f.replies[len(f.replies)-1], nil
	}
	m := f.replies[f.i]
	f.i++
	return m, nil
}

func toolCall(id, name, args string) Message {
	var c ToolCall
	c.ID, c.Type = id, "function"
	c.Function.Name, c.Function.Arguments = name, args
	return Message{Role: "assistant", ToolCalls: []ToolCall{c}}
}

func newTestAgent(t *testing.T, llm LLM) (*Agent, *Store) {
	t.Helper()
	store, err := NewStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	cfg := Config{MaxSteps: 5, MaxHistory: 40, KeepRecent: 16}
	return NewAgent(cfg, llm, store, map[string]Skill{"esim": {Name: "esim", Description: "d", Body: "ESIM BODY"}}, NewFetcher(true)), store
}

func TestDirectReplyIsStored(t *testing.T) {
	a, store := newTestAgent(t, &fakeLLM{replies: []Message{{Role: "assistant", Content: "Hello!"}}})
	reply, err := runT(a, context.Background(), "u1", "hi", "", nil)
	if err != nil || reply != "Hello!" {
		t.Fatalf("reply=%q err=%v", reply, err)
	}
	sess, _ := store.Load("u1")
	if len(sess.Messages) != 2 || sess.Messages[0].Content != "hi" {
		t.Fatalf("bad session: %+v", sess.Messages)
	}
}

func TestToolLoopRememberAndContext(t *testing.T) {
	llm := &fakeLLM{replies: []Message{
		toolCall("c1", "remember", `{"fact":"Speaks Yoruba"}`),
		{Role: "assistant", Content: "Noted."},
	}}
	a, store := newTestAgent(t, llm)
	var events []string
	reply, err := runT(a, context.Background(), "u1", "I speak Yoruba", "Credit: $2.50", func(e Event) { events = append(events, e.Type+":"+e.Name) })
	if err != nil || reply != "Noted." {
		t.Fatalf("reply=%q err=%v", reply, err)
	}
	sess, _ := store.Load("u1")
	if len(sess.Memory) != 1 || sess.Memory[0] != "Speaks Yoruba" {
		t.Fatalf("memory: %v", sess.Memory)
	}
	if !strings.Contains(llm.seen[0][0].Content, "Credit: $2.50") {
		t.Fatal("host context missing from prompt")
	}
	if strings.Join(events, ",") != "tool:remember,reply:" {
		t.Fatalf("events: %v", events)
	}
	// next turn sees the saved note
	llm.replies, llm.i = []Message{{Role: "assistant", Content: "ok"}}, 0
	_, _ = runT(a, context.Background(), "u1", "again", "", nil)
	if !strings.Contains(llm.seen[len(llm.seen)-1][0].Content, "Speaks Yoruba") {
		t.Fatal("note not injected in next turn")
	}
}

func TestStepLimitStopsLoop(t *testing.T) {
	llm := &fakeLLM{replies: []Message{toolCall("c", "current_time", `{}`)}}
	a, _ := newTestAgent(t, llm)
	reply, err := runT(a, context.Background(), "u1", "loop", "", nil)
	if err != nil || !strings.Contains(reply, "couldn't finish") {
		t.Fatalf("reply=%q err=%v", reply, err)
	}
	if len(llm.seen) != 5 {
		t.Fatalf("expected 5 model calls, got %d", len(llm.seen))
	}
}

func TestBadToolsAreHarmless(t *testing.T) {
	llm := &fakeLLM{replies: []Message{
		{Role: "assistant", ToolCalls: []ToolCall{toolCall("a", "rm_rf", `{`).ToolCalls[0], toolCall("b", "load_skill", `{"name":"nope"}`).ToolCalls[0]}},
		{Role: "assistant", Content: "fine"},
	}}
	a, _ := newTestAgent(t, llm)
	reply, err := runT(a, context.Background(), "u1", "x", "", nil)
	if err != nil || reply != "fine" {
		t.Fatalf("reply=%q err=%v", reply, err)
	}
}

func TestSkillLoads(t *testing.T) {
	llm := &fakeLLM{replies: []Message{toolCall("a", "load_skill", `{"name":"esim"}`), {Role: "assistant", Content: "done"}}}
	a, _ := newTestAgent(t, llm)
	_, _ = runT(a, context.Background(), "u1", "esim?", "", nil)
	last := llm.seen[1][len(llm.seen[1])-1]
	if last.Role != "tool" || !strings.Contains(last.Content, "ESIM BODY") {
		t.Fatalf("skill not returned: %+v", last)
	}
}

func TestCompactionSummarisesOldMessages(t *testing.T) {
	llm := &fakeLLM{replies: []Message{{Role: "assistant", Content: "r"}}}
	a, store := newTestAgent(t, llm)
	a.cfg.MaxHistory, a.cfg.KeepRecent = 6, 2
	for i := 0; i < 5; i++ {
		_, _ = runT(a, context.Background(), "u1", fmt.Sprintf("m%d", i), "", nil)
	}
	sess, _ := store.Load("u1")
	if sess.Summary == "" || len(sess.Messages) > 6 {
		t.Fatalf("summary=%q n=%d", sess.Summary, len(sess.Messages))
	}
}

func TestUserIDValidation(t *testing.T) {
	store, _ := NewStore(t.TempDir())
	for _, bad := range []string{"", "../etc/passwd", "a/b", strings.Repeat("a", 65)} {
		if _, err := store.Load(bad); err == nil {
			t.Fatalf("accepted %q", bad)
		}
	}
}

func TestBlockedIPs(t *testing.T) {
	for _, ip := range []string{"127.0.0.1", "10.0.0.5", "192.168.1.1", "169.254.169.254", "172.16.0.1", "100.64.0.1", "::1", "0.0.0.0", "fe80::1", "fc00::1"} {
		if !blockedIP(net.ParseIP(ip)) {
			t.Errorf("%s should be blocked", ip)
		}
	}
	for _, ip := range []string{"8.8.8.8", "1.1.1.1", "2606:4700::1111"} {
		if blockedIP(net.ParseIP(ip)) {
			t.Errorf("%s should be allowed", ip)
		}
	}
}

func TestFetchRefusesPrivateAndBadSchemes(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("secret")) }))
	defer ts.Close()
	f := NewFetcher(false) // production mode: loopback test server must be refused
	if _, err := f.Fetch(context.Background(), ts.URL, 100); err == nil {
		t.Fatal("loopback fetch should fail")
	}
	for _, u := range []string{"file:///etc/passwd", "ftp://x.com/a", "http://user:pw@x.com/"} {
		if _, err := f.Fetch(context.Background(), u, 100); err == nil {
			t.Fatalf("accepted %s", u)
		}
	}
}

func TestFetchStripsHTMLAndTruncates(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		w.Write([]byte("<html><script>evil()</script><body><p>Hello &amp; welcome</p></body></html>"))
	}))
	defer ts.Close()
	text, err := NewFetcher(true).Fetch(context.Background(), ts.URL, 1000)
	if err != nil || text != "Hello & welcome" {
		t.Fatalf("text=%q err=%v", text, err)
	}
}

func serverFor(t *testing.T, llm LLM) (*httptest.Server, *Store) {
	a, store := newTestAgent(t, llm)
	srv := &Server{cfg: Config{APIToken: "tok"}, agent: a, store: store}
	return httptest.NewServer(srv.Handler()), store
}

func do(t *testing.T, method, url, body string) (*http.Response, string) {
	req, _ := http.NewRequest(method, url, strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer tok")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var sb strings.Builder
	buf := make([]byte, 4096)
	for {
		n, e := resp.Body.Read(buf)
		sb.Write(buf[:n])
		if e != nil {
			break
		}
	}
	return resp, sb.String()
}

func TestHTTPAPI(t *testing.T) {
	ts, _ := serverFor(t, &fakeLLM{replies: []Message{{Role: "assistant", Content: "pong"}}})
	defer ts.Close()

	req, _ := http.NewRequest("POST", ts.URL+"/v1/chat", strings.NewReader(`{}`))
	if resp, _ := http.DefaultClient.Do(req); resp.StatusCode != 401 {
		t.Fatalf("expected 401, got %d", resp.StatusCode)
	}
	resp, body := do(t, "POST", ts.URL+"/v1/chat", `{"user_id":"u1","message":"ping"}`)
	var out map[string]string
	_ = json.Unmarshal([]byte(body), &out)
	if resp.StatusCode != 200 || out["reply"] != "pong" {
		t.Fatalf("chat: %d %s", resp.StatusCode, body)
	}
	if resp, _ = do(t, "POST", ts.URL+"/v1/chat", `{"user_id":"../x","message":"a"}`); resp.StatusCode != 400 {
		t.Fatalf("bad user: %d", resp.StatusCode)
	}
	if resp, _ = do(t, "POST", ts.URL+"/v1/chat", `{"user_id":"u1","message":"  "}`); resp.StatusCode != 400 {
		t.Fatalf("empty message: %d", resp.StatusCode)
	}
	_, hist := do(t, "GET", ts.URL+"/v1/history?user_id=u1", "")
	if !strings.Contains(hist, "pong") {
		t.Fatalf("history: %s", hist)
	}
	_, sse := do(t, "POST", ts.URL+"/v1/chat", `{"user_id":"u1","message":"again","stream":true}`)
	if !strings.Contains(sse, "event: reply") {
		t.Fatalf("sse: %s", sse)
	}
	do(t, "DELETE", ts.URL+"/v1/history?user_id=u1", "")
	_, hist = do(t, "GET", ts.URL+"/v1/history?user_id=u1", "")
	if strings.Contains(hist, "pong") {
		t.Fatalf("history not cleared: %s", hist)
	}
}

func TestOpenAICompatClient(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer k" || r.URL.Path != "/chat/completions" {
			w.WriteHeader(401)
			return
		}
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		if req["model"] != "m" || req["tools"] == nil {
			w.WriteHeader(400)
			return
		}
		w.Write([]byte(`{"choices":[{"message":{"role":"assistant","content":"hi","tool_calls":[{"id":"1","type":"function","function":{"name":"current_time","arguments":"{}"}}]}}]}`))
	}))
	defer ts.Close()
	c := &OpenAICompat{BaseURL: ts.URL, Key: "k", Model: "m", HTTP: ts.Client()}
	m, err := c.Complete(context.Background(), []Message{{Role: "user", Content: "x"}}, []ToolSpec{BuiltinTools()[0].Spec})
	if err != nil || len(m.ToolCalls) != 1 || m.ToolCalls[0].Function.Name != "current_time" {
		t.Fatalf("m=%+v err=%v", m, err)
	}
}

func runT(a *Agent, ctx context.Context, user, text, hctx string, emit func(Event)) (string, error) {
	res, err := a.Run(ctx, user, text, hctx, nil, emit)
	return res.Reply, err
}

func TestDeviceToolRoundTrip(t *testing.T) {
	llm := &fakeLLM{replies: []Message{
		toolCall("d1", "network_status", `{}`),
		{Role: "assistant", Content: "You are on Wi-Fi."},
	}}
	a, store := newTestAgent(t, llm)
	res, err := a.Run(context.Background(), "u1", "am I online?", "", []string{"network_status"}, nil)
	if err != nil || res.TurnID == "" || len(res.Pending) != 1 || res.Pending[0].Name != "network_status" {
		t.Fatalf("expected pending device call, got %+v err=%v", res, err)
	}
	if sess, _ := store.Load("u1"); len(sess.Messages) != 0 {
		t.Fatal("turn must not be stored before it finishes")
	}
	res, err = a.Continue(context.Background(), "u1", res.TurnID, []DeviceResult{{ID: "d1", Output: json.RawMessage(`{"type":"wifi","isConnected":true}`)}}, nil)
	if err != nil || res.Reply != "You are on Wi-Fi." {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	last := llm.seen[1][len(llm.seen[1])-1]
	if last.Role != "tool" || !strings.Contains(last.Content, "device_reported") || !strings.Contains(last.Content, "wifi") {
		t.Fatalf("device result not fed back: %+v", last)
	}
	if sess, _ := store.Load("u1"); len(sess.Messages) != 2 {
		t.Fatalf("turn should be stored once finished: %+v", sess.Messages)
	}
}

func TestDeviceToolOnlyWhenClientSupportsIt(t *testing.T) {
	llm := &fakeLLM{replies: []Message{{Role: "assistant", Content: "ok"}}}
	a, _ := newTestAgent(t, llm)
	_, _ = a.Run(context.Background(), "u1", "hi", "", nil, nil)
	for _, spec := range []string{"device_info", "network_status"} {
		if strings.Contains(fmt.Sprint(a.specs(nil)), spec) {
			t.Fatalf("%s offered to a client that cannot run it", spec)
		}
	}
	if !strings.Contains(fmt.Sprint(a.specs(map[string]bool{"device_info": true})), "device_info") {
		t.Fatal("supported device tool should be offered")
	}
	// A model that calls an unsupported device tool just gets an error result.
	llm2 := &fakeLLM{replies: []Message{toolCall("x", "device_info", `{}`), {Role: "assistant", Content: "can't"}}}
	a2, _ := newTestAgent(t, llm2)
	res, err := a2.Run(context.Background(), "u1", "hi", "", nil, nil)
	if err != nil || res.Reply != "can't" || res.TurnID != "" {
		t.Fatalf("res=%+v err=%v", res, err)
	}
}

func TestContinueIsSingleUseAndUserBound(t *testing.T) {
	llm := &fakeLLM{replies: []Message{toolCall("d1", "device_info", `{}`), {Role: "assistant", Content: "done"}}}
	a, _ := newTestAgent(t, llm)
	res, _ := a.Run(context.Background(), "u1", "model?", "", []string{"device_info"}, nil)

	if _, err := a.Continue(context.Background(), "u2", res.TurnID, nil, nil); err == nil {
		t.Fatal("another user must not resume the turn")
	}
	if _, err := a.Continue(context.Background(), "u1", res.TurnID, []DeviceResult{{ID: "d1", Output: json.RawMessage(`{}`)}}, nil); err != nil {
		t.Fatalf("owner should still be able to resume after a stranger tried: %v", err)
	}
	llm.replies, llm.i = []Message{toolCall("d1", "device_info", `{}`), {Role: "assistant", Content: "done"}}, 0
	res, _ = a.Run(context.Background(), "u1", "model?", "", []string{"device_info"}, nil)
	if _, err := a.Continue(context.Background(), "u1", res.TurnID, []DeviceResult{{ID: "forged", Output: json.RawMessage(`{}`)}}, nil); err == nil {
		t.Fatal("results for unknown call ids must be rejected")
	}
	llm.replies, llm.i = []Message{toolCall("d1", "device_info", `{}`), {Role: "assistant", Content: "done"}}, 0
	res, _ = a.Run(context.Background(), "u1", "model?", "", []string{"device_info"}, nil)
	if _, err := a.Continue(context.Background(), "u1", res.TurnID, nil, nil); err != nil {
		t.Fatalf("missing results should degrade, not fail: %v", err)
	}
	if _, err := a.Continue(context.Background(), "u1", res.TurnID, nil, nil); err == nil {
		t.Fatal("a turn must be resumable only once")
	}
}

func TestPromptDeniesAccountAccess(t *testing.T) {
	a, _ := newTestAgent(t, &fakeLLM{replies: []Message{{Role: "assistant", Content: "x"}}})
	p := a.systemPrompt(&Session{}, "", map[string]bool{"device_info": true})
	if !strings.Contains(p, "NO access to the user's 9tel account") || strings.Contains(strings.ToLower(p), "credit:") {
		t.Fatalf("prompt: %s", p)
	}
}

func TestHTTPDeviceFlow(t *testing.T) {
	llm := &fakeLLM{replies: []Message{toolCall("d1", "device_info", `{}`), {Role: "assistant", Content: "Pixel 8"}}}
	ts, _ := serverFor(t, llm)
	defer ts.Close()
	_, body := do(t, "POST", ts.URL+"/v1/chat", `{"user_id":"u1","message":"what phone?","device_tools":["device_info"]}`)
	var first Result
	_ = json.Unmarshal([]byte(body), &first)
	if first.TurnID == "" || len(first.Pending) != 1 {
		t.Fatalf("first: %s", body)
	}
	cont := fmt.Sprintf(`{"user_id":"u1","turn_id":%q,"results":[{"id":"d1","output":{"model":"Pixel 8"}}]}`, first.TurnID)
	_, body = do(t, "POST", ts.URL+"/v1/chat/continue", cont)
	var second Result
	_ = json.Unmarshal([]byte(body), &second)
	if second.Reply != "Pixel 8" {
		t.Fatalf("second: %s", body)
	}
	if resp, _ := do(t, "POST", ts.URL+"/v1/chat/continue", cont); resp.StatusCode != 400 {
		t.Fatalf("replay should be rejected, got %d", resp.StatusCode)
	}
}

func TestAllDeviceToolsOfferedWhenSupported(t *testing.T) {
	a, _ := newTestAgent(t, &fakeLLM{replies: []Message{{Role: "assistant", Content: "x"}}})
	all := map[string]bool{}
	for _, tool := range DeviceTools() {
		all[tool.Spec.Name] = true
	}
	for _, name := range []string{"device_info", "network_status", "battery_status", "storage_status", "app_status"} {
		if !all[name] || !strings.Contains(fmt.Sprint(a.specs(all)), name) {
			t.Fatalf("missing device tool %s", name)
		}
	}
	for name := range all {
		if strings.Contains(name, "account") {
			t.Fatalf("no account tools allowed: %s", name)
		}
	}
}
