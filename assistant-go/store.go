package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sync"
	"time"
)

type StoredMsg struct {
	Role    string    `json:"role"`
	Content string    `json:"content"`
	At      time.Time `json:"at"`
}

// Session is everything the agent remembers about one user.
type Session struct {
	Summary  string      `json:"summary,omitempty"` // compacted older conversation
	Messages []StoredMsg `json:"messages"`
	Memory   []string    `json:"memory"`              // durable notes
	TimeZone string      `json:"time_zone,omitempty"` // IANA name sent by the app

	// Messages/Summary above are the ACTIVE conversation. Older ones are kept
	// in Archive, newest first, and swapped in when the user opens them.
	CurrentID string   `json:"current_id,omitempty"`
	Archive   []Conv   `json:"archive,omitempty"`
	Usage     UsageDay `json:"usage,omitempty"` // messages sent today (UTC), for the daily limit
}

// Conv is a saved conversation.
type Conv struct {
	ID        string      `json:"id"`
	Title     string      `json:"title"`
	Summary   string      `json:"summary,omitempty"`
	Messages  []StoredMsg `json:"messages"`
	UpdatedAt time.Time   `json:"updated_at"`
}

// UsageDay counts a user's messages for one UTC day.
type UsageDay struct {
	Day   string `json:"day"`
	Count int    `json:"count"`
}

var validUser = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// Store keeps one JSON file per user under DataDir. Writes are atomic
// (temp file + rename). Point DataDir at a persistent volume in production.
type Store struct {
	dir   string
	mu    sync.Mutex
	locks map[string]*sync.Mutex
}

func NewStore(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	// Fail at startup, with a clear message, rather than on the first chat.
	probe := filepath.Join(dir, ".write-test")
	if err := os.WriteFile(probe, []byte("ok"), 0o600); err != nil {
		return nil, fmt.Errorf("data directory %q is not writable by this process: %w", dir, err)
	}
	_ = os.Remove(probe)
	return &Store{dir: dir, locks: map[string]*sync.Mutex{}}, nil
}

// Lock serialises turns for one user so two requests can't interleave.
func (s *Store) Lock(user string) func() {
	s.mu.Lock()
	l, ok := s.locks[user]
	if !ok {
		l = &sync.Mutex{}
		s.locks[user] = l
	}
	s.mu.Unlock()
	l.Lock()
	return l.Unlock
}

func (s *Store) path(user string) (string, error) {
	if !validUser.MatchString(user) {
		return "", errors.New("invalid user id")
	}
	return filepath.Join(s.dir, user+".json"), nil
}

func (s *Store) Load(user string) (*Session, error) {
	p, err := s.path(user)
	if err != nil {
		return nil, err
	}
	b, err := os.ReadFile(p)
	if errors.Is(err, os.ErrNotExist) {
		return &Session{}, nil
	}
	if err != nil {
		return nil, err
	}
	var sess Session
	if err := json.Unmarshal(b, &sess); err != nil {
		return nil, err
	}
	return &sess, nil
}

func (s *Store) Save(user string, sess *Session) error {
	p, err := s.path(user)
	if err != nil {
		return err
	}
	b, err := json.Marshal(sess)
	if err != nil {
		return err
	}
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, p)
}
