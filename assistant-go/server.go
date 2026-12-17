package main

import (
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

type Server struct {
	cfg   Config
	agent *Agent
	store *Store
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]string{"status": "ok"})
	})
	mux.HandleFunc("POST /v1/chat", s.auth(s.chat))
	mux.HandleFunc("POST /v1/chat/continue", s.auth(s.cont))
	mux.HandleFunc("POST /v1/history/undo", s.auth(s.undo))
	mux.HandleFunc("GET /v1/memory", s.auth(s.memory))
	mux.HandleFunc("DELETE /v1/memory", s.auth(s.forget))
	mux.HandleFunc("GET /v1/usage", s.auth(s.usage))
	mux.HandleFunc("GET /v1/conversations", s.auth(s.conversations))
	mux.HandleFunc("POST /v1/conversations/new", s.auth(s.newConversation))
	mux.HandleFunc("POST /v1/conversations/switch", s.auth(s.switchConversation))
	mux.HandleFunc("DELETE /v1/conversations", s.auth(s.deleteConversation))
	mux.HandleFunc("POST /v1/extract", s.auth(s.extract))
	mux.HandleFunc("GET /v1/models", s.auth(s.models))
	mux.HandleFunc("GET /v1/history", s.auth(s.history))
	mux.HandleFunc("DELETE /v1/history", s.auth(s.reset))
	return mux
}

func (s *Server) auth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		got := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		if s.cfg.APIToken == "" || subtle.ConstantTimeCompare([]byte(got), []byte(s.cfg.APIToken)) != 1 {
			writeJSON(w, 401, map[string]string{"message": "unauthorized"})
			return
		}
		next(w, r)
	}
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

type chatRequest struct {
	UserID  string `json:"user_id"`
	Message string `json:"message"`
	Context string `json:"context"`
	Stream  bool   `json:"stream"`
	// DeviceTools names the on-phone tools the calling app can run.
	DeviceTools []string `json:"device_tools"`
	TimeZone    string   `json:"timezone"`
	Model       string   `json:"model"` // must be one of the configured models
}

type continueRequest struct {
	UserID  string         `json:"user_id"`
	TurnID  string         `json:"turn_id"`
	Results []DeviceResult `json:"results"`
	Stream  bool           `json:"stream"`
	Cancel  bool           `json:"cancel"` // the user pressed Stop while the turn was paused
}

func (s *Server) chat(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	var req chatRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, 400, map[string]string{"message": "invalid request"})
		return
	}
	if !validUser.MatchString(req.UserID) {
		writeJSON(w, 400, map[string]string{"message": "invalid user_id"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	s.agent.SetTimeZone(req.UserID, req.TimeZone)
	ctx = withModel(ctx, s.pickModel(req.Model))

	if !req.Stream {
		res, err := s.agent.Run(ctx, req.UserID, req.Message, req.Context, req.DeviceTools, nil)
		if err != nil {
			s.fail(w, err)
			return
		}
		writeJSON(w, 200, res)
		return
	}

	s.stream(w, func(send func(string, any)) (Result, error) {
		return s.agent.Run(ctx, req.UserID, req.Message, req.Context, req.DeviceTools, func(e Event) { send(e.Type, e) })
	})
}

// stream runs one turn and reports it as server-sent events: "delta" (text as
// it is written), "tool", then either "reply" (final text), "pending" (the
// phone must run something) or "error". A heartbeat keeps proxies from
// closing a quiet connection.
func (s *Server) stream(w http.ResponseWriter, run func(send func(string, any)) (Result, error)) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeJSON(w, 500, map[string]string{"message": "streaming unsupported"})
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	var mu sync.Mutex
	send := func(event string, v any) {
		b, _ := json.Marshal(v)
		mu.Lock()
		defer mu.Unlock()
		fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, b)
		flusher.Flush()
	}
	done := make(chan struct{})
	defer close(done)
	go func() {
		t := time.NewTicker(10 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-t.C:
				mu.Lock()
				fmt.Fprint(w, ": ping\n\n")
				flusher.Flush()
				mu.Unlock()
			}
		}
	}()
	res, err := run(send)
	if err != nil {
		log.Printf("chat error: %v", err)
		ev := map[string]any{"message": publicError(err)}
		var le *LimitError
		if errors.As(err, &le) {
			ev["limit"] = le.Limit
		}
		send("error", ev)
		return
	}
	if len(res.Pending) > 0 {
		send("pending", res)
	}
}

func (s *Server) cont(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 256<<10)
	var req continueRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || !validUser.MatchString(req.UserID) {
		writeJSON(w, 400, map[string]string{"message": "invalid request"})
		return
	}
	if req.Cancel {
		res, err := s.agent.Cancel(req.UserID, req.TurnID)
		if err != nil {
			s.fail(w, err)
			return
		}
		writeJSON(w, 200, res)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	if req.Stream {
		s.stream(w, func(send func(string, any)) (Result, error) {
			return s.agent.Continue(ctx, req.UserID, req.TurnID, req.Results, func(e Event) { send(e.Type, e) })
		})
		return
	}
	res, err := s.agent.Continue(ctx, req.UserID, req.TurnID, req.Results, nil)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, res)
}

func publicError(err error) string {
	var limit *LimitError
	if errors.As(err, &limit) {
		return limit.Error()
	}
	if errors.Is(err, errEmpty) {
		return "Send a message to the assistant."
	}
	if errors.Is(err, errNoTurn) || errors.Is(err, errBadTurn) {
		return err.Error()
	}
	var le *LLMError
	if errors.As(err, &le) {
		switch le.Status {
		case 401, 403:
			return "The AI provider rejected the assistant's API key (check LLM_API_KEY)."
		case 404:
			return "The AI provider does not know the configured model (check LLM_MODEL and LLM_BASE_URL)."
		case 429:
			return "The AI provider is rate-limiting or out of credit. Please try again later."
		}
		return "The AI provider returned an error. Please try again."
	}
	return "The assistant could not answer right now."
}

func (s *Server) fail(w http.ResponseWriter, err error) {
	var limit *LimitError
	if errors.As(err, &limit) {
		writeJSON(w, 429, map[string]any{"message": limit.Error(), "limit": limit.Limit})
		return
	}
	if errors.Is(err, errEmpty) || errors.Is(err, errNoTurn) || errors.Is(err, errBadTurn) {
		writeJSON(w, 400, map[string]string{"message": publicError(err)})
		return
	}
	log.Printf("chat error: %v", err)
	writeJSON(w, 502, map[string]string{"message": publicError(err)})
}

func (s *Server) history(w http.ResponseWriter, r *http.Request) {
	user := r.URL.Query().Get("user_id")
	sess, err := s.store.Load(user)
	if err != nil {
		writeJSON(w, 400, map[string]string{"message": "invalid user_id"})
		return
	}
	type item struct {
		ID        string    `json:"id"`
		Role      string    `json:"role"`
		Content   string    `json:"content"`
		CreatedAt time.Time `json:"createdAt"`
	}
	out := make([]item, 0, len(sess.Messages))
	for i, m := range sess.Messages {
		out = append(out, item{fmt.Sprintf("%d-%d", m.At.UnixMilli(), i), m.Role, m.Content, m.At})
	}
	writeJSON(w, 200, map[string]any{"messages": out, "summary": truncate(sess.Summary, 3000)})
}

func (s *Server) reset(w http.ResponseWriter, r *http.Request) {
	user := r.URL.Query().Get("user_id")
	if !validUser.MatchString(user) {
		writeJSON(w, 400, map[string]string{"message": "invalid user_id"})
		return
	}
	unlock := s.store.Lock(user)
	defer unlock()
	sess, err := s.store.Load(user)
	if err != nil {
		writeJSON(w, 500, map[string]string{"message": "unable to clear"})
		return
	}
	sess.Messages, sess.Summary = nil, ""
	if r.URL.Query().Get("notes") == "1" {
		sess.Memory = nil
	}
	if err := s.store.Save(user, sess); err != nil {
		writeJSON(w, 500, map[string]string{"message": "unable to clear"})
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// pickModel accepts only configured models; anything else uses the default.
func (s *Server) pickModel(id string) string {
	for _, m := range s.cfg.Models {
		if m.ID == id {
			return id
		}
	}
	return ""
}

func (s *Server) models(w http.ResponseWriter, r *http.Request) {
	models := s.cfg.Models
	if len(models) == 0 {
		models = []ModelOption{{ID: s.cfg.LLMModel, Label: s.cfg.LLMModel}}
	}
	writeJSON(w, 200, map[string]any{"models": models, "default": models[0].ID})
}

// extract turns an attached PDF or .docx (base64 in JSON) into plain text.
// Nothing is stored, and the text is returned to the app only.
func (s *Server) extract(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 9<<20)
	var req struct {
		Data string `json:"data"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "the file is too large or the request is invalid"})
		return
	}
	raw, err := base64.StdEncoding.DecodeString(req.Data)
	if err != nil || len(raw) == 0 || len(raw) > 6<<20 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "the file must be under 6 MB"})
		return
	}
	text, truncated, err := ExtractText(raw)
	if err != nil {
		writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"text": text, "truncated": truncated})
}

func (s *Server) undo(w http.ResponseWriter, r *http.Request) {
	user := r.URL.Query().Get("user_id")
	if !validUser.MatchString(user) {
		writeJSON(w, 400, map[string]string{"message": "invalid user_id"})
		return
	}
	text, err := s.agent.UndoLast(user)
	if err != nil {
		writeJSON(w, 409, map[string]string{"message": err.Error()})
		return
	}
	writeJSON(w, 200, map[string]string{"text": text})
}

func (s *Server) memory(w http.ResponseWriter, r *http.Request) {
	user := r.URL.Query().Get("user_id")
	if !validUser.MatchString(user) {
		writeJSON(w, 400, map[string]string{"message": "invalid user_id"})
		return
	}
	notes, err := s.agent.Memory(user)
	if err != nil {
		writeJSON(w, 500, map[string]string{"message": "unable to load notes"})
		return
	}
	writeJSON(w, 200, map[string]any{"notes": notes})
}

// forget deletes one note (?index=&text=) or all of them (?all=1).
func (s *Server) forget(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	user := q.Get("user_id")
	if !validUser.MatchString(user) {
		writeJSON(w, 400, map[string]string{"message": "invalid user_id"})
		return
	}
	if q.Get("all") == "1" {
		if err := s.agent.ForgetAllNotes(user); err != nil {
			writeJSON(w, 500, map[string]string{"message": "unable to forget"})
			return
		}
		writeJSON(w, 200, map[string]bool{"ok": true})
		return
	}
	idx, err := strconv.Atoi(q.Get("index"))
	if err != nil {
		writeJSON(w, 400, map[string]string{"message": "invalid index"})
		return
	}
	if err := s.agent.ForgetNote(user, idx, q.Get("text")); err != nil {
		writeJSON(w, 409, map[string]string{"message": err.Error()})
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func userParam(w http.ResponseWriter, r *http.Request) (string, bool) {
	user := r.URL.Query().Get("user_id")
	if !validUser.MatchString(user) {
		writeJSON(w, 400, map[string]string{"message": "invalid user_id"})
		return "", false
	}
	return user, true
}

func (s *Server) usage(w http.ResponseWriter, r *http.Request) {
	user, ok := userParam(w, r)
	if !ok {
		return
	}
	used, limit, resets, err := s.agent.Usage(user)
	if err != nil {
		writeJSON(w, 500, map[string]string{"message": "unable to read usage"})
		return
	}
	writeJSON(w, 200, map[string]any{"used": used, "limit": limit, "resetsAt": resets})
}

func (s *Server) conversations(w http.ResponseWriter, r *http.Request) {
	user, ok := userParam(w, r)
	if !ok {
		return
	}
	list, err := s.agent.Conversations(user)
	if err != nil {
		writeJSON(w, 500, map[string]string{"message": "unable to load conversations"})
		return
	}
	if list == nil {
		list = []ConvInfo{}
	}
	writeJSON(w, 200, map[string]any{"conversations": list})
}

func (s *Server) convResult(w http.ResponseWriter, err error) {
	switch {
	case err == nil:
		writeJSON(w, 200, map[string]bool{"ok": true})
	case errors.Is(err, errNoConv):
		writeJSON(w, 404, map[string]string{"message": err.Error()})
	default:
		writeJSON(w, 500, map[string]string{"message": "unable to change conversations"})
	}
}

func (s *Server) newConversation(w http.ResponseWriter, r *http.Request) {
	if user, ok := userParam(w, r); ok {
		s.convResult(w, s.agent.NewConversation(user))
	}
}

func (s *Server) switchConversation(w http.ResponseWriter, r *http.Request) {
	if user, ok := userParam(w, r); ok {
		s.convResult(w, s.agent.SwitchConversation(user, r.URL.Query().Get("id")))
	}
}

func (s *Server) deleteConversation(w http.ResponseWriter, r *http.Request) {
	if user, ok := userParam(w, r); ok {
		s.convResult(w, s.agent.DeleteConversation(user, r.URL.Query().Get("id")))
	}
}
