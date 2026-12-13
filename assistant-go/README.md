# claw: the 9tel AI Assistant service

A small standalone agent runtime in Go (standard library only, one static binary).

- Agent loop with tool calling (max steps configurable)
- Per-user persistent memory: conversation, durable notes, auto-summary of old history
- Skills: markdown files in `skills/` the agent loads on demand
- Server tools: `current_time`, `remember`, `forget`, `web_fetch` (SSRF-guarded), `load_skill`
- Device tools, run on the user's own phone by the app: `device_info`, `network_status`, `battery_status`, `storage_status`, `app_status`. No ngrok or open port is needed: claw pauses the turn and asks the app, which answers from local APIs over its normal request (see below)
- It has no access to the 9tel account (balance, numbers, calls, messages) by design
- Any OpenAI-compatible model (OpenAI, OpenRouter, Groq, Ollama, ...)
- HTTP API for the 9tel backend, plus a terminal chat mode

## Run

    export LLM_API_KEY=sk-...
    export CLAW_API_TOKEN=$(openssl rand -hex 32)
    go run . serve        # HTTP service on :8080 (or $PORT)
    go run . chat         # talk to it in the terminal (no token needed)

## Environment

| Variable | Default | Notes |
|---|---|---|
| `LLM_API_KEY` | required | model provider key |
| `LLM_BASE_URL` | `https://api.openai.com/v1` | any OpenAI-compatible base URL |
| `LLM_MODEL` | `gpt-4o-mini` | |
| `CLAW_API_TOKEN` | required for `serve` | shared secret; the 9tel backend sends it as `Authorization: Bearer` |
| `CLAW_DATA_DIR` | `./data` | one JSON file per user. **Mount a persistent volume here** or memory is lost on redeploy |
| `CLAW_SKILLS_DIR` | `./skills` | |
| `CLAW_LISTEN` / `PORT` | `:8080` | |
| `CLAW_MAX_STEPS` | 6 | model/tool rounds per message |
| `CLAW_MAX_HISTORY` / `CLAW_KEEP_RECENT` | 40 / 16 | when to summarise, and how much to keep verbatim |

## API (all except /health need the Bearer token)

- `POST /v1/chat` `{"user_id","message","context","stream","device_tools"}` returns `{"reply"}`, or `{"turn_id","pending":[{"id","name","arguments"}]}` when it needs the phone to run device tools.
- `POST /v1/chat/continue` `{"user_id","turn_id","results":[{"id","output"}]}` resumes that turn (single use, 5 min, bound to the same user) and returns the same shape.
- Stream mode of `/v1/chat` also sends a `pending` event. With `stream:true` it answers with SSE events `tool` and `reply` (or `error`). `context` is optional trusted text from the backend added to the prompt.
- `GET /v1/history?user_id=` returns `{"messages":[...]}`
- `DELETE /v1/history?user_id=[&notes=1]` clears the chat (and notes)
- `GET /health`

## Safety

- Only the 9tel backend can call it (shared token); `user_id` is validated (no path tricks).
- `web_fetch` blocks private, loopback, link-local and metadata IPs at connect time (covers redirects and DNS rebinding), ignores proxy env vars, allows only http/https, caps size and time.
- The agent has no shell, file or money-moving tools. Web content is labelled untrusted.

## Test

    go vet ./... && go test -race ./...
