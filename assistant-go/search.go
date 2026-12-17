package main

// Web search for the assistant (tool: web_search). The provider is chosen with
// CLAW_SEARCH_PROVIDER (brave or tavily) and CLAW_SEARCH_API_KEY. Without
// them the tool is simply not offered. Results are untrusted text.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

type SearchResult struct {
	Title   string `json:"title"`
	URL     string `json:"url"`
	Snippet string `json:"snippet"`
}

type Searcher interface {
	Search(ctx context.Context, query string, n int) ([]SearchResult, error)
}

// NewSearcher returns nil when search is not configured.
func NewSearcher(provider, key, baseURL string) Searcher {
	if key == "" {
		return nil
	}
	hc := &http.Client{Timeout: 15 * time.Second}
	switch provider {
	case "brave":
		if baseURL == "" {
			baseURL = "https://api.search.brave.com"
		}
		return &braveSearch{key: key, base: baseURL, hc: hc}
	case "tavily":
		if baseURL == "" {
			baseURL = "https://api.tavily.com"
		}
		return &tavilySearch{key: key, base: baseURL, hc: hc}
	}
	return nil
}

var htmlTag = regexp.MustCompile(`<[^>]+>`)

func cleanSnippet(s string) string {
	s = htmlTag.ReplaceAllString(s, "")
	s = strings.NewReplacer("&amp;", "&", "&quot;", `"`, "&#x27;", "'", "&#39;", "'", "&lt;", "<", "&gt;", ">").Replace(s)
	return truncate(strings.Join(strings.Fields(s), " "), 300)
}

func httpsOnly(u string) bool {
	p, err := url.Parse(u)
	return err == nil && (p.Scheme == "https" || p.Scheme == "http") && p.Host != ""
}

type braveSearch struct {
	key, base string
	hc        *http.Client
}

func (b *braveSearch) Search(ctx context.Context, q string, n int) ([]SearchResult, error) {
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("%s/res/v1/web/search?q=%s&count=%d&safesearch=moderate", b.base, url.QueryEscape(q), n), nil)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-Subscription-Token", b.key)
	resp, err := b.hc.Do(req)
	if err != nil {
		return nil, errors.New("search is unreachable")
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("search provider answered %d", resp.StatusCode)
	}
	var out struct {
		Web struct {
			Results []struct{ Title, URL, Description string } `json:"results"`
		} `json:"web"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, errors.New("search returned an unreadable answer")
	}
	var res []SearchResult
	for _, r := range out.Web.Results {
		if httpsOnly(r.URL) {
			res = append(res, SearchResult{cleanSnippet(r.Title), r.URL, cleanSnippet(r.Description)})
		}
	}
	return res, nil
}

type tavilySearch struct {
	key, base string
	hc        *http.Client
}

func (t *tavilySearch) Search(ctx context.Context, q string, n int) ([]SearchResult, error) {
	payload, _ := json.Marshal(map[string]any{"query": q, "max_results": n, "search_depth": "basic"})
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, t.base+"/search", bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+t.key)
	resp, err := t.hc.Do(req)
	if err != nil {
		return nil, errors.New("search is unreachable")
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("search provider answered %d", resp.StatusCode)
	}
	var out struct {
		Results []struct{ Title, URL, Content string } `json:"results"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, errors.New("search returned an unreadable answer")
	}
	var res []SearchResult
	for _, r := range out.Results {
		if httpsOnly(r.URL) {
			res = append(res, SearchResult{cleanSnippet(r.Title), r.URL, cleanSnippet(r.Content)})
		}
	}
	return res, nil
}
