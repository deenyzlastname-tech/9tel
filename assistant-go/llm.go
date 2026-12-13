package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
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

func (o *OpenAICompat) Complete(ctx context.Context, msgs []Message, tools []ToolSpec) (Message, error) {
	type fn struct {
		Type     string   `json:"type"`
		Function ToolSpec `json:"function"`
	}
	body := map[string]any{"model": o.Model, "messages": msgs, "temperature": 0.5}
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
		return Message{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, o.BaseURL+"/chat/completions", bytes.NewReader(payload))
	if err != nil {
		return Message{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+o.Key)
	resp, err := o.HTTP.Do(req)
	if err != nil {
		return Message{}, fmt.Errorf("llm request: %w", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode != http.StatusOK {
		return Message{}, fmt.Errorf("llm status %d", resp.StatusCode)
	}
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
