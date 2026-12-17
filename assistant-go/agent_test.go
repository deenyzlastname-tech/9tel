package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

// fakeLLM replays scripted replies and records what it was sent.
type fakeLLM struct {
	replies []Message
	seen    [][]Message
	models  []string
	i       int
}

func (f *fakeLLM) Complete(ctx context.Context, msgs []Message, _ []ToolSpec) (Message, error) {
	f.seen = append(f.seen, msgs)
	f.models = append(f.models, modelFrom(ctx))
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
		if strings.Contains(fmt.Sprint(a.specs(nil, false)), spec) {
			t.Fatalf("%s offered to a client that cannot run it", spec)
		}
	}
	if !strings.Contains(fmt.Sprint(a.specs(map[string]bool{"device_info": true}, false)), "device_info") {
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
	p := a.systemPrompt(&Session{}, "", map[string]bool{"device_info": true}, false)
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
		if !all[name] || !strings.Contains(fmt.Sprint(a.specs(all, false)), name) {
			t.Fatalf("missing device tool %s", name)
		}
	}
	for name := range all {
		if strings.Contains(name, "account") {
			t.Fatalf("no account tools allowed: %s", name)
		}
	}
}

func TestProviderErrorsAreExplained(t *testing.T) {
	for status, want := range map[int]string{401: "LLM_API_KEY", 404: "LLM_MODEL", 429: "rate-limiting", 500: "provider returned an error"} {
		got := publicError(fmt.Errorf("wrapped: %w", &LLMError{Status: status}))
		if !strings.Contains(got, want) {
			t.Errorf("status %d: %q lacks %q", status, got, want)
		}
	}
}

func TestStoreRefusesUnwritableDir(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can write anywhere")
	}
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	if _, err := NewStore(dir); err == nil {
		t.Fatal("expected an error for a read-only data dir")
	}
}

func TestActionIsProposedWithCleanArgsAndNeverExecutedByServer(t *testing.T) {
	llm := &fakeLLM{replies: []Message{
		toolCall("s1", "send_sms", `{"to":"+234 801 234 5678","body":"  On my way  "}`),
		{Role: "assistant", Content: "Sent."},
	}}
	a, store := newTestAgent(t, llm)
	res, err := a.Run(context.Background(), "u1", "text Ade I'm on my way", "", []string{"send_sms"}, nil)
	if err != nil || len(res.Pending) != 1 || !res.Pending[0].Action {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	var args map[string]string
	_ = json.Unmarshal([]byte(res.Pending[0].Arguments), &args)
	if args["to"] != "+2348012345678" || args["body"] != "On my way" {
		t.Fatalf("args not normalised: %v", args)
	}
	// declined by the user: the agent must be told and nothing is claimed as done
	res, err = a.Continue(context.Background(), "u1", res.TurnID, []DeviceResult{{ID: "s1", Output: json.RawMessage(`{"approved":false}`)}}, nil)
	if err != nil || res.Reply == "" {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	last := llm.seen[1][len(llm.seen[1])-1]
	if !strings.Contains(last.Content, `"approved":false`) {
		t.Fatalf("decline not passed back: %s", last.Content)
	}
	if sess, _ := store.Load("u1"); len(sess.Messages) != 2 {
		t.Fatal("turn should be stored after completion")
	}
}

func TestBadActionArgumentsNeverReachTheApp(t *testing.T) {
	for name, args := range map[string]string{
		"send_sms":     `{"to":"0801234","body":"hi"}`,
		"start_call":   `{"to":"not a number"}`,
		"block_number": `{"number":""}`,
	} {
		llm := &fakeLLM{replies: []Message{toolCall("x", name, args), {Role: "assistant", Content: "need a valid number"}}}
		a, _ := newTestAgent(t, llm)
		res, err := a.Run(context.Background(), "u1", "do it", "", []string{name}, nil)
		if err != nil || len(res.Pending) != 0 || res.Reply == "" {
			t.Fatalf("%s: invalid args were forwarded: res=%+v err=%v", name, res, err)
		}
	}
	// too-long text is refused too
	long := strings.Repeat("a", 1001)
	llm := &fakeLLM{replies: []Message{toolCall("x", "send_sms", fmt.Sprintf(`{"to":"+2348012345678","body":%q}`, long)), {Role: "assistant", Content: "too long"}}}
	a, _ := newTestAgent(t, llm)
	if res, _ := a.Run(context.Background(), "u1", "x", "", []string{"send_sms"}, nil); len(res.Pending) != 0 {
		t.Fatal("overlong message forwarded")
	}
}

func TestOnlyOneCallPerStepButFileBatchesAreFine(t *testing.T) {
	calls := []ToolCall{
		toolCall("a", "start_call", `{"to":"+2348012345678"}`).ToolCalls[0],
		toolCall("b", "start_call", `{"to":"+2348099999999"}`).ToolCalls[0],
		toolCall("c", "storage_move", `{"from":"a.txt","to":"b.txt"}`).ToolCalls[0],
		toolCall("d", "storage_mkdir", `{"path":"Review"}`).ToolCalls[0],
	}
	a, _ := newTestAgent(t, &fakeLLM{replies: []Message{{Role: "assistant", ToolCalls: calls}}})
	res, _ := a.Run(context.Background(), "u1", "x", "", []string{"start_call", "storage_move", "storage_mkdir"}, nil)
	names := []string{}
	for _, p := range res.Pending {
		names = append(names, p.Name)
	}
	if strings.Join(names, ",") != "start_call,storage_move,storage_mkdir" {
		t.Fatalf("pending: %v", names)
	}
}

func TestAtMostThreeTextsAndEightActionsPerStep(t *testing.T) {
	var calls []ToolCall
	for i := 0; i < 5; i++ {
		calls = append(calls, toolCall(fmt.Sprintf("s%d", i), "send_sms", `{"to":"+2348012345678","body":"hi"}`).ToolCalls[0])
	}
	a, _ := newTestAgent(t, &fakeLLM{replies: []Message{{Role: "assistant", ToolCalls: calls}}})
	if res, _ := a.Run(context.Background(), "u1", "x", "", []string{"send_sms"}, nil); len(res.Pending) != 3 {
		t.Fatalf("texts per step: %d", len(res.Pending))
	}
	calls = nil
	for i := 0; i < 12; i++ {
		calls = append(calls, toolCall(fmt.Sprintf("m%d", i), "storage_mkdir", fmt.Sprintf(`{"path":"d%d"}`, i)).ToolCalls[0])
	}
	a2, _ := newTestAgent(t, &fakeLLM{replies: []Message{{Role: "assistant", ToolCalls: calls}}})
	if res, _ := a2.Run(context.Background(), "u1", "x", "", []string{"storage_mkdir"}, nil); len(res.Pending) != 8 {
		t.Fatalf("actions per step: %d", len(res.Pending))
	}
}

func TestPersonaAndSkillsAreLoadedFromMarkdown(t *testing.T) {
	persona := LoadPersona("agent")
	if !strings.Contains(persona, "Aboki AI") || !strings.Contains(persona, "any task") || !strings.Contains(persona, "storage_move") {
		t.Fatalf("persona files not as expected: %.200s", persona)
	}
	if LoadPersona(t.TempDir()) != defaultPersona {
		t.Fatal("missing folder should fall back to the built-in persona")
	}
	a, _ := newTestAgent(t, &fakeLLM{replies: []Message{{Role: "assistant", Content: "x"}}})
	a.persona = "CUSTOM PERSONA"
	p := a.systemPrompt(&Session{}, "", nil, false)
	if !strings.HasPrefix(p, "CUSTOM PERSONA") || !strings.Contains(p, "NO access to the user's 9tel account") {
		t.Fatal("hard rules must follow the persona and cannot be edited away")
	}
	skills := LoadSkills("skills")
	for _, name := range []string{"writing", "research", "planning", "file-organizer", "phone-help", "esim", "numbers"} {
		if skills[name].Description == "" || skills[name].Body == "" {
			t.Errorf("skill %s missing or empty", name)
		}
	}
}

func TestActionToolsOnlyOfferedWhenClientSupportsThem(t *testing.T) {
	a, _ := newTestAgent(t, &fakeLLM{replies: []Message{{Role: "assistant", Content: "x"}}})
	if strings.Contains(fmt.Sprint(a.specs(map[string]bool{"device_info": true}, false)), "send_sms") {
		t.Fatal("send_sms offered to a client that did not declare it")
	}
	p := a.systemPrompt(&Session{}, "", map[string]bool{"send_sms": true}, false)
	if !strings.Contains(p, "asks the user for permission") {
		t.Fatal("prompt must explain that actions need permission")
	}
	p = a.systemPrompt(&Session{}, "", map[string]bool{"device_info": true}, false)
	if strings.Contains(p, "asks the user for permission") {
		t.Fatal("prompt promises actions the client cannot run")
	}
}

func TestCleanPath(t *testing.T) {
	good := []string{"notes.txt", "notes/todo.txt", "a/b/c.json", "My List.md", "data-1_2.csv"}
	bad := []string{"", "/etc/passwd.txt", "../x.txt", "a/../b.txt", "a/b/c/d.txt", "notes", "run.sh", "x.TXT.exe", ".hidden.txt", "a\\b.txt", "a//b.txt", "file.", "bad*.txt", strings.Repeat("a", 130) + ".txt"}
	for _, p := range good {
		if got, err := cleanPath(p); err != nil || got != p {
			t.Errorf("%q rejected: %v", p, err)
		}
	}
	for _, p := range bad {
		if _, err := cleanPath(p); err == nil {
			t.Errorf("%q accepted", p)
		}
	}
	if _, err := cleanPath("Notes.TXT"); err != nil {
		t.Errorf("extension check should ignore case: %v", err)
	}
}

func TestStorageWriteIsProposedNotExecuted(t *testing.T) {
	llm := &fakeLLM{replies: []Message{
		toolCall("w1", "storage_write", `{"path":"notes/todo.txt","content":"buy sim","mode":"append"}`),
		{Role: "assistant", Content: "Saved."},
	}}
	a, _ := newTestAgent(t, llm)
	res, err := a.Run(context.Background(), "u1", "save a note", "", []string{"storage_write"}, nil)
	if err != nil || len(res.Pending) != 1 || !res.Pending[0].Action || res.Pending[0].Name != "storage_write" {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	var args map[string]string
	_ = json.Unmarshal([]byte(res.Pending[0].Arguments), &args)
	if args["path"] != "notes/todo.txt" || args["mode"] != "append" || args["content"] != "buy sim" {
		t.Fatalf("args: %v", args)
	}
}

func TestStorageRejectsUnsafeRequestsBeforeAskingTheUser(t *testing.T) {
	cases := map[string]string{
		"storage_write":  `{"path":"../../etc/passwd.txt","content":"x"}`,
		"storage_read":   `{"path":"/data/user/0/app/secret.json"}`,
		"storage_delete": `{"path":"script.sh"}`,
	}
	for name, args := range cases {
		llm := &fakeLLM{replies: []Message{toolCall("x", name, args), {Role: "assistant", Content: "can't"}}}
		a, _ := newTestAgent(t, llm)
		res, _ := a.Run(context.Background(), "u1", "x", "", []string{name}, nil)
		if len(res.Pending) != 0 {
			t.Fatalf("%s: unsafe request reached the app", name)
		}
	}
	tooBig := fmt.Sprintf(`{"path":"a.txt","content":%q}`, strings.Repeat("x", maxFileChars+1))
	llm := &fakeLLM{replies: []Message{toolCall("x", "storage_write", tooBig), {Role: "assistant", Content: "too big"}}}
	a, _ := newTestAgent(t, llm)
	if res, _ := a.Run(context.Background(), "u1", "x", "", []string{"storage_write"}, nil); len(res.Pending) != 0 {
		t.Fatal("oversized write reached the app")
	}
}

func TestStorageListNeedsApprovalToo(t *testing.T) {
	llm := &fakeLLM{replies: []Message{toolCall("l", "storage_list", `{}`), {Role: "assistant", Content: "ok"}}}
	a, _ := newTestAgent(t, llm)
	res, _ := a.Run(context.Background(), "u1", "what files?", "", []string{"storage_list"}, nil)
	if len(res.Pending) != 1 || !res.Pending[0].Action {
		t.Fatalf("list must be an approved action: %+v", res)
	}
	if !strings.Contains(a.systemPrompt(&Session{}, "", map[string]bool{"storage_read": true}, false), "private folder") {
		t.Fatal("prompt should describe the storage rules")
	}
}

func TestBackgroundRunsGetNoStorage(t *testing.T) {
	a, _ := newTestAgent(t, &fakeLLM{replies: []Message{{Role: "assistant", Content: "x"}}})
	for _, spec := range a.specs(map[string]bool{}, true) {
		if strings.HasPrefix(spec.Name, "storage_") {
			t.Fatalf("%s offered to a background run", spec.Name)
		}
	}
}

func validate(t *testing.T, tool, args string) (map[string]string, error) {
	t.Helper()
	for _, tl := range StorageTools() {
		if tl.Spec.Name == tool {
			out, err := tl.Validate(json.RawMessage(args))
			if err != nil {
				return nil, err
			}
			var m map[string]string
			_ = json.Unmarshal(out, &m)
			return m, nil
		}
	}
	t.Fatalf("no tool %s", tool)
	return nil, nil
}

func TestSharedFolderRules(t *testing.T) {
	// reading a shared folder: deeper paths and log/xml files are fine
	m, err := validate(t, "storage_read", `{"location":"Download","path":"reports/2026/jan/notes.log"}`)
	if err != nil || m["location"] != "Download" || m["path"] != "reports/2026/jan/notes.log" {
		t.Fatalf("m=%v err=%v", m, err)
	}
	// but never traversal, binaries, or odd locations
	for _, args := range []string{
		`{"location":"Download","path":"../secret.txt"}`,
		`{"location":"Download","path":"a/../b.txt"}`,
		`{"location":"Download","path":"photo.jpg"}`,
		`{"location":"Download","path":"app.apk"}`,
		`{"location":"../etc","path":"a.txt"}`,
		`{"location":"a/b","path":"a.txt"}`,
		`{"location":"Download","path":"a/b/c/d/e/f/g/h/i.txt"}`,
	} {
		if _, err := validate(t, "storage_read", args); err == nil {
			t.Errorf("accepted %s", args)
		}
	}
	// writes outside private are limited to the 4 text types
	if _, err := validate(t, "storage_write", `{"location":"Download","path":"x.log","content":"a"}`); err == nil {
		t.Error("write of .log in a shared folder accepted")
	}
	if _, err := validate(t, "storage_write", `{"location":"Download","path":"out/x.csv","content":"a,b"}`); err != nil {
		t.Errorf("csv write refused: %v", err)
	}
	// file-manager operations work in shared folders, with the same path rules
	if m, err := validate(t, "storage_delete", `{"location":"Download","path":"old/photo.jpg"}`); err != nil || m["location"] != "Download" {
		t.Errorf("delete in a shared folder refused: %v", err)
	}
	if _, err := validate(t, "storage_delete", `{"location":"Download","path":"../x.jpg"}`); err == nil {
		t.Error("delete traversal accepted")
	}
	if m, err := validate(t, "storage_move", `{"location":"Download","from":"a.jpg","to":"Photos/2026/a.jpg"}`); err != nil || m["to"] != "Photos/2026/a.jpg" {
		t.Errorf("move refused: %v", err)
	}
	for _, args := range []string{
		`{"location":"Download","from":"a.jpg","to":"../a.jpg"}`,
		`{"location":"Download","from":"a.jpg","to":"a.jpg"}`,
		`{"location":"Download","from":"","to":"b.jpg"}`,
	} {
		if _, err := validate(t, "storage_copy", args); err == nil {
			t.Errorf("accepted %s", args)
		}
	}
	// private folder keeps the strict text-only rules for copy/move
	if _, err := validate(t, "storage_move", `{"from":"a.txt","to":"b.exe"}`); err == nil {
		t.Error("private move to .exe accepted")
	}
	if m, err := validate(t, "storage_mkdir", `{"location":"Download","path":"Review/2026"}`); err != nil || m["path"] != "Review/2026" {
		t.Errorf("mkdir refused: %v", err)
	}
	if _, err := validate(t, "storage_mkdir", `{"location":"Download","path":"../Review"}`); err == nil {
		t.Error("mkdir traversal accepted")
	}
	if _, err := validate(t, "storage_delete", `{"path":"a.txt"}`); err != nil {
		t.Errorf("private delete refused: %v", err)
	}
	// scan / list accept an optional sub-folder
	m, err = validate(t, "storage_scan", `{"location":"DCIM","dir":"Camera"}`)
	if err != nil || m["dir"] != "Camera" {
		t.Fatalf("scan: %v %v", m, err)
	}
	if _, err := validate(t, "storage_scan", `{"location":"DCIM","dir":"../.."}`); err == nil {
		t.Error("scan traversal accepted")
	}
	// private is the default and is not echoed back
	m, _ = validate(t, "storage_list", `{"location":"Private"}`)
	if _, has := m["location"]; has {
		t.Errorf("private should be implicit: %v", m)
	}
}

func TestRequestAccessIsAnApprovedAction(t *testing.T) {
	llm := &fakeLLM{replies: []Message{toolCall("r", "storage_request_access", `{"reason":"Analyze what uses your space"}`), {Role: "assistant", Content: "ok"}}}
	a, _ := newTestAgent(t, llm)
	res, _ := a.Run(context.Background(), "u1", "analyze my phone storage", "", []string{"storage_request_access"}, nil)
	if len(res.Pending) != 1 || !res.Pending[0].Action {
		t.Fatalf("pending=%+v", res.Pending)
	}
	llm2 := &fakeLLM{replies: []Message{toolCall("r", "storage_request_access", `{"reason":""}`), {Role: "assistant", Content: "x"}}}
	a2, _ := newTestAgent(t, llm2)
	if res, _ := a2.Run(context.Background(), "u1", "x", "", []string{"storage_request_access"}, nil); len(res.Pending) != 0 {
		t.Fatal("request without a reason reached the app")
	}
}

func TestParseModels(t *testing.T) {
	got := parseModels(" gpt-4o-mini|Fast , gpt-4o|Smart,gpt-4o|dupe,,plain ", "x")
	if len(got) != 3 || got[0].ID != "gpt-4o-mini" || got[0].Label != "Fast" || got[2].Label != "plain" {
		t.Fatalf("got %+v", got)
	}
	if fb := parseModels("", "fallback"); len(fb) != 1 || fb[0].ID != "fallback" {
		t.Fatalf("fallback: %+v", fb)
	}
}

func TestModelPickerAllowlistAndResume(t *testing.T) {
	llm := &fakeLLM{replies: []Message{toolCall("d1", "device_info", `{}`), {Role: "assistant", Content: "done"}}}
	a, store := newTestAgent(t, llm)
	cfg := Config{APIToken: "tok", Models: []ModelOption{{"fast", "Fast"}, {"smart", "Smart"}}}
	ts := httptest.NewServer((&Server{cfg: cfg, agent: a, store: store}).Handler())
	defer ts.Close()

	_, body := do(t, "GET", ts.URL+"/v1/models", "")
	if !strings.Contains(body, `"default":"fast"`) || !strings.Contains(body, `"label":"Smart"`) {
		t.Fatalf("models: %s", body)
	}
	// an allowed model is used, and a resumed turn keeps it
	_, body = do(t, "POST", ts.URL+"/v1/chat", `{"user_id":"u1","message":"phone?","model":"smart","device_tools":["device_info"]}`)
	var first Result
	_ = json.Unmarshal([]byte(body), &first)
	cont := fmt.Sprintf(`{"user_id":"u1","turn_id":%q,"results":[{"id":"d1","output":{"model":"x"}}]}`, first.TurnID)
	do(t, "POST", ts.URL+"/v1/chat/continue", cont)
	if len(llm.models) != 2 || llm.models[0] != "smart" || llm.models[1] != "smart" {
		t.Fatalf("models used: %v", llm.models)
	}
	// an unknown model must never reach the provider
	llm2 := &fakeLLM{replies: []Message{{Role: "assistant", Content: "ok"}}}
	a2, store2 := newTestAgent(t, llm2)
	ts2 := httptest.NewServer((&Server{cfg: cfg, agent: a2, store: store2}).Handler())
	defer ts2.Close()
	do(t, "POST", ts2.URL+"/v1/chat", `{"user_id":"u1","message":"hi","model":"gpt-super-expensive"}`)
	do(t, "POST", ts2.URL+"/v1/chat", `{"user_id":"u1","message":"hi again"}`)
	for _, m := range llm2.models {
		if m != "" {
			t.Fatalf("unlisted model sent to provider: %q", m)
		}
	}
}

func TestConnectedToolValidation(t *testing.T) {
	find := func(name string) Tool {
		for _, tl := range connectedTools() {
			if tl.Spec.Name == name {
				return tl
			}
		}
		t.Fatalf("missing %s", name)
		return Tool{}
	}
	ok := func(name, args string) string {
		out, err := find(name).Validate(json.RawMessage(args))
		if err != nil {
			t.Fatalf("%s %s: %v", name, args, err)
		}
		return string(out)
	}
	bad := func(name, args string) {
		if _, err := find(name).Validate(json.RawMessage(args)); err == nil {
			t.Fatalf("%s %s should fail", name, args)
		}
	}
	if got := ok("calendar_events", `{}`); got != `{"days_ahead":7,"days_back":0}` {
		t.Fatal(got)
	}
	bad("calendar_events", `{"days_ahead":61}`)
	ok("calendar_add_event", `{"title":"Dentist","start":"2026-12-20T15:30"}`)
	bad("calendar_add_event", `{"title":"Dentist","start":"tomorrow"}`)
	bad("calendar_add_event", `{"title":"","start":"2026-12-20T15:30"}`)
	bad("calendar_add_event", `{"title":"x","start":"2026-12-20T15:30","duration_minutes":2}`)
	ok("contacts_search", `{"query":"Ada"}`)
	bad("contacts_search", `{"query":"A"}`)
}

func TestGoogleToolValidation(t *testing.T) {
	find := func(name string) Tool {
		for _, tl := range googleTools() {
			if tl.Spec.Name == name {
				return tl
			}
		}
		t.Fatalf("missing %s", name)
		return Tool{}
	}
	check := func(name, args string, wantOK bool) {
		_, err := find(name).Validate(json.RawMessage(args))
		if (err == nil) != wantOK {
			t.Fatalf("%s %s: err=%v wantOK=%v", name, args, err, wantOK)
		}
	}
	check("gmail_search", `{"query":"from:bob newer_than:7d"}`, true)
	check("gmail_search", `{"query":""}`, false)
	check("gmail_search", `{"query":"x","max_results":50}`, false)
	check("gmail_read", `{"id":"18c3f0a1b2"}`, true)
	check("gmail_read", `{"id":"../etc"}`, false)
	check("gmail_draft", `{"to":"bob@example.com","subject":"Hi","body":"Hello"}`, true)
	check("gmail_draft", `{"to":"a@b.co,c@d.co","subject":"Hi","body":"x"}`, false)
	check("gmail_draft", `{"to":"bob@example.com","subject":"Hi\nBcc: x@y.z","body":"x"}`, false)
	check("drive_search", `{"query":"budget 2026"}`, true)
	check("drive_read", `{"id":"1AbCdEfGh"}`, true)
}
