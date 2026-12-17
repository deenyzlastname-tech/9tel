package main

import (
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"
)

const maxArchived = 30

var errNoConv = errors.New("that conversation no longer exists")

// LimitError is returned when a user has used today's message allowance.
type LimitError struct{ Limit int }

func (e *LimitError) Error() string {
	return fmt.Sprintf("You've used all %d messages for today. The limit resets at midnight UTC.", e.Limit)
}

func today(now time.Time) string { return now.UTC().Format("2006-01-02") }

// spend counts one message against the user's daily allowance.
func (a *Agent) spend(user string) error {
	if a.cfg.DailyLimit <= 0 {
		return nil
	}
	unlock := a.store.Lock(user)
	defer unlock()
	sess, err := a.store.Load(user)
	if err != nil {
		return err
	}
	day := today(a.now())
	if sess.Usage.Day != day {
		sess.Usage = UsageDay{Day: day}
	}
	if sess.Usage.Count >= a.cfg.DailyLimit {
		return &LimitError{Limit: a.cfg.DailyLimit}
	}
	sess.Usage.Count++
	return a.store.Save(user, sess)
}

// refund gives a message back when the answer failed through no fault of the user.
func (a *Agent) refund(user string) {
	if a.cfg.DailyLimit <= 0 {
		return
	}
	unlock := a.store.Lock(user)
	defer unlock()
	sess, err := a.store.Load(user)
	if err != nil || sess.Usage.Count == 0 || sess.Usage.Day != today(a.now()) {
		return
	}
	sess.Usage.Count--
	_ = a.store.Save(user, sess)
}

// Usage reports today's use for the settings screen.
func (a *Agent) Usage(user string) (used, limit int, resets time.Time, err error) {
	sess, err := a.store.Load(user)
	if err != nil {
		return 0, 0, time.Time{}, err
	}
	now := a.now().UTC()
	if sess.Usage.Day == today(now) {
		used = sess.Usage.Count
	}
	next := time.Date(now.Year(), now.Month(), now.Day()+1, 0, 0, 0, 0, time.UTC)
	return used, a.cfg.DailyLimit, next, nil
}

// ---- conversations ----------------------------------------------------------

func titleOf(msgs []StoredMsg) string {
	for _, m := range msgs {
		if m.Role != "user" {
			continue
		}
		var words []string
		for _, line := range strings.Split(m.Content, "\n") {
			if strings.HasPrefix(line, "[Attached:") || strings.TrimSpace(line) == "" {
				continue
			}
			words = append(words, strings.TrimSpace(line))
		}
		t := strings.Join(words, " ")
		if t == "" {
			t = "Attached document"
		}
		if r := []rune(t); len(r) > 60 {
			t = string(r[:60]) + "…"
		}
		return t
	}
	return "New chat"
}

func lastAt(msgs []StoredMsg) time.Time {
	if n := len(msgs); n > 0 {
		return msgs[n-1].At
	}
	return time.Time{}
}

// archiveCurrent moves the active conversation into the archive (if it has
// anything in it) and leaves an empty active one.
func archiveCurrent(sess *Session) {
	if len(sess.Messages) > 0 {
		id := sess.CurrentID
		if id == "" {
			id = newID()
		}
		sess.Archive = append([]Conv{{ID: id, Title: titleOf(sess.Messages), Summary: sess.Summary, Messages: sess.Messages, UpdatedAt: lastAt(sess.Messages)}}, sess.Archive...)
		if len(sess.Archive) > maxArchived {
			sess.Archive = sess.Archive[:maxArchived]
		}
	}
	sess.Messages, sess.Summary, sess.CurrentID = nil, "", newID()
}

// dropTurns forgets paused turns of a user: they belong to the conversation
// that is being left.
func (a *Agent) dropTurns(user string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for id, t := range a.turns {
		if t.user == user {
			delete(a.turns, id)
		}
	}
}

// ConvInfo is one row of the history list.
type ConvInfo struct {
	ID        string    `json:"id"`
	Title     string    `json:"title"`
	UpdatedAt time.Time `json:"updatedAt"`
	Count     int       `json:"count"`
	Active    bool      `json:"active"`
}

func (a *Agent) Conversations(user string) ([]ConvInfo, error) {
	sess, err := a.store.Load(user)
	if err != nil {
		return nil, err
	}
	var out []ConvInfo
	if len(sess.Messages) > 0 {
		id := sess.CurrentID
		if id == "" {
			id = "current"
		}
		out = append(out, ConvInfo{ID: id, Title: titleOf(sess.Messages), UpdatedAt: lastAt(sess.Messages), Count: len(sess.Messages), Active: true})
	}
	rest := make([]ConvInfo, 0, len(sess.Archive))
	for _, c := range sess.Archive {
		rest = append(rest, ConvInfo{ID: c.ID, Title: c.Title, UpdatedAt: c.UpdatedAt, Count: len(c.Messages)})
	}
	sort.SliceStable(rest, func(i, j int) bool { return rest[i].UpdatedAt.After(rest[j].UpdatedAt) })
	return append(out, rest...), nil
}

// NewConversation starts a fresh chat; the old one stays in the history.
func (a *Agent) NewConversation(user string) error {
	unlock := a.store.Lock(user)
	defer unlock()
	sess, err := a.store.Load(user)
	if err != nil {
		return err
	}
	if len(sess.Messages) == 0 {
		return nil // already a blank chat
	}
	a.dropTurns(user)
	archiveCurrent(sess)
	return a.store.Save(user, sess)
}

// SwitchConversation makes a saved conversation the active one.
func (a *Agent) SwitchConversation(user, id string) error {
	unlock := a.store.Lock(user)
	defer unlock()
	sess, err := a.store.Load(user)
	if err != nil {
		return err
	}
	if id == sess.CurrentID || (id == "current" && sess.CurrentID == "") {
		return nil
	}
	idx := -1
	for i, c := range sess.Archive {
		if c.ID == id {
			idx = i
		}
	}
	if idx < 0 {
		return errNoConv
	}
	chosen := sess.Archive[idx]
	sess.Archive = append(sess.Archive[:idx:idx], sess.Archive[idx+1:]...)
	a.dropTurns(user)
	archiveCurrent(sess)
	sess.Messages, sess.Summary, sess.CurrentID = chosen.Messages, chosen.Summary, chosen.ID
	return a.store.Save(user, sess)
}

// DeleteConversation removes a saved conversation, or empties the active one.
func (a *Agent) DeleteConversation(user, id string) error {
	unlock := a.store.Lock(user)
	defer unlock()
	sess, err := a.store.Load(user)
	if err != nil {
		return err
	}
	if id == sess.CurrentID || (id == "current" && sess.CurrentID == "") {
		a.dropTurns(user)
		sess.Messages, sess.Summary = nil, ""
		return a.store.Save(user, sess)
	}
	for i, c := range sess.Archive {
		if c.ID == id {
			sess.Archive = append(sess.Archive[:i:i], sess.Archive[i+1:]...)
			return a.store.Save(user, sess)
		}
	}
	return errNoConv
}
