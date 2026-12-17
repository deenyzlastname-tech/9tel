package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"sort"
	"strings"
)

// Message is one OpenAI-style chat message.
type Message struct {
	Role       string     `json:"role"`
	Content    string     `json:"content,omitempty"`
	ToolCalls  []ToolCall `json:"tool_calls,omitempty"`
	ToolCallID string     `json:"tool_call_id,omitempty"`
}

type ToolCall struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

// ToolSpec is what the model is told about a tool.
type ToolSpec struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters"`
}

type modelKey struct{}

// withModel asks the provider client to use a specific model for this call.
func withModel(ctx context.Context, model string) context.Context {
	if model == "" {
		return ctx
	}
	return context.WithValue(ctx, modelKey{}, model)
}

func modelFrom(ctx context.Context) string {
	m, _ := ctx.Value(modelKey{}).(string)
	return m
}

// LLMError carries the provider's HTTP status so callers can tell a bad key
// from a busy provider.
type LLMError struct{ Status int }

func (e *LLMError) Error() string { return fmt.Sprintf("llm status %d", e.Status) }

// LLM is the only thing the agent needs from a model provider.
type LLM interface {
	Complete(ctx context.Context, msgs []Message, tools []ToolSpec) (Message, error)
}

// OpenAICompat talks to any OpenAI-compatible /chat/completions endpoint
// (OpenAI, OpenRouter, Groq, Ollama, Anthropic's compat layer, ...).
type OpenAICompat struct {
	BaseURL, Key, Model string
	HTTP                *http.Client
}

func (o *OpenAICompat) newRequest(ctx context.Context, msgs []Message, tools []ToolSpec, stream bool) (*http.Request, error) {
	type fn struct {
		Type     string   `json:"type"`
		Function ToolSpec `json:"function"`
	}
	model := o.Model
	if m := modelFrom(ctx); m != "" {
		model = m
	}
	body := map[string]any{"model": model, "messages": msgs, "temperature": 0.5}
	if stream {
		body["stream"] = true
	}
	if len(tools) > 0 {
		wrapped := make([]fn, len(tools))
		for i, t := range tools {
			wrapped[i] = fn{Type: "function", Function: t}
		}
		body["tools"] = wrapped
		body["tool_choice"] = "auto"
	}
	payload, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, o.BaseURL+"/chat/completions", bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+o.Key)
	return req, nil
}

func parseCompletion(raw []byte) (Message, error) {
	var out struct {
		Choices []struct {
			Message Message `json:"message"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return Message{}, fmt.Errorf("llm response: %w", err)
	}
	if len(out.Choices) == 0 {
		return Message{}, errors.New("llm returned no choices")
	}
	m := out.Choices[0].Message
	m.Role = "assistant"
	return m, nil
}

func (o *OpenAICompat) Complete(ctx context.Context, msgs []Message, tools []ToolSpec) (Message, error) {
	req, err := o.newRequest(ctx, msgs, tools, false)
	if err != nil {
		return Message{}, err
	}
	resp, err := o.HTTP.Do(req)
	if err != nil {
		return Message{}, fmt.Errorf("llm request: %w", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode != http.StatusOK {
		log.Printf("llm provider answered %d: %s", resp.StatusCode, truncate(string(raw), 300))
		return Message{}, &LLMError{Status: resp.StatusCode}
	}
	return parseCompletion(raw)
}

// StreamLLM is an LLM that can report the answer as it is written.
type StreamLLM interface {
	CompleteStream(ctx context.Context, msgs []Message, tools []ToolSpec, onDelta func(string)) (Message, error)
}

// CompleteStream asks for a server-sent-event stream and calls onDelta with
// each piece of text. Tool calls are assembled from their fragments. If the
// provider ignores "stream" and sends a normal JSON answer, that works too.
func (o *OpenAICompat) CompleteStream(ctx context.Context, msgs []Message, tools []ToolSpec, onDelta func(string)) (Message, error) {
	req, err := o.newRequest(ctx, msgs, tools, true)
	if err != nil {
		return Message{}, err
	}
	resp, err := o.HTTP.Do(req)
	if err != nil {
		return Message{}, fmt.Errorf("llm request: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
		log.Printf("llm provider answered %d: %s", resp.StatusCode, truncate(string(raw), 300))
		return Message{}, &LLMError{Status: resp.StatusCode}
	}
	if !strings.Contains(resp.Header.Get("Content-Type"), "text/event-stream") {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		m, err := parseCompletion(raw)
		if err == nil && m.Content != "" && len(m.ToolCalls) == 0 {
			onDelta(m.Content)
		}
		return m, err
	}

	var content strings.Builder
	calls := map[int]*ToolCall{}
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "[DONE]" {
			break
		}
		var chunk struct {
			Error   json.RawMessage `json:"error"`
			Choices []struct {
				Delta struct {
					Content   string `json:"content"`
					ToolCalls []struct {
						Index    int    `json:"index"`
						ID       string `json:"id"`
						Function struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"delta"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(data), &chunk); err != nil {
			continue
		}
		if len(chunk.Error) > 0 && string(chunk.Error) != "null" {
			log.Printf("llm stream error: %s", truncate(string(chunk.Error), 300))
			return Message{}, errors.New("llm stream error")
		}
		for _, c := range chunk.Choices {
			if d := c.Delta.Content; d != "" {
				content.WriteString(d)
				onDelta(d)
			}
			for _, tc := range c.Delta.ToolCalls {
				cur := calls[tc.Index]
				if cur == nil {
					cur = &ToolCall{}
					calls[tc.Index] = cur
				}
				if tc.ID != "" {
					cur.ID = tc.ID
				}
				cur.Type = "function"
				cur.Function.Name += tc.Function.Name
				cur.Function.Arguments += tc.Function.Arguments
			}
		}
	}
	if err := sc.Err(); err != nil {
		if ctx.Err() != nil {
			return Message{}, ctx.Err()
		}
		return Message{}, fmt.Errorf("llm stream: %w", err)
	}
	if ctx.Err() != nil {
		return Message{}, ctx.Err()
	}
	m := Message{Role: "assistant", Content: content.String()}
	idx := make([]int, 0, len(calls))
	for i := range calls {
		idx = append(idx, i)
	}
	sort.Ints(idx)
	for _, i := range idx {
		m.ToolCalls = append(m.ToolCalls, *calls[i])
	}
	return m, nil
}
