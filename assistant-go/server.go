package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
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
}

type continueRequest struct {
	UserID  string         `json:"user_id"`
	TurnID  string         `json:"turn_id"`
	Results []DeviceResult `json:"results"`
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

	if !req.Stream {
		res, err := s.agent.Run(ctx, req.UserID, req.Message, req.Context, req.DeviceTools, nil)
		if err != nil {
			s.fail(w, err)
			return
		}
		writeJSON(w, 200, res)
		return
	}

	flusher, ok := w.(http.Flusher)
	if !ok {
		writeJSON(w, 500, map[string]string{"message": "streaming unsupported"})
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	send := func(event string, v any) {
		b, _ := json.Marshal(v)
		fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, b)
		flusher.Flush()
	}
	res, err := s.agent.Run(ctx, req.UserID, req.Message, req.Context, req.DeviceTools, func(e Event) { send(e.Type, e) })
	if err != nil {
		log.Printf("chat error: %v", err)
		send("error", map[string]string{"message": publicError(err)})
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
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Minute)
	defer cancel()
	res, err := s.agent.Continue(ctx, req.UserID, req.TurnID, req.Results, nil)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, 200, res)
}

func publicError(err error) string {
	if errors.Is(err, errEmpty) {
		return "Send a message to the assistant."
	}
	if errors.Is(err, errNoTurn) || errors.Is(err, errBadTurn) {
		return err.Error()
	}
	return "The assistant could not answer right now."
}

func (s *Server) fail(w http.ResponseWriter, err error) {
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
	writeJSON(w, 200, map[string]any{"messages": out})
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
