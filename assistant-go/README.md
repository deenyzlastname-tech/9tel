# claw: the 9tel AI Assistant service

A small standalone agent runtime in Go (standard library only, one static binary).

- Agent loop with tool calling (max steps configurable)
- Per-user persistent memory: conversation, durable notes, auto-summary of old history
- Skills: markdown files in `skills/` the agent loads on demand
- Server tools: `current_time`, `remember`, `forget`, `web_fetch` (SSRF-guarded), `load_skill`
- Device tools, run on the user's own phone by the app: `device_info`, `network_status`, `battery_status`, `storage_status`, `app_status`. No ngrok or open port is needed: claw pauses the turn and asks the app, which answers from local APIs over its normal request (see below)
- Action tools (`send_sms`, `start_call`, `block_number`): proposals only. The server validates the arguments, the app shows the exact action and runs it only after the user taps Approve, and the outcome (done / declined / error) goes back to the agent. One action per step
- Long-running work: `schedule_task`, `list_tasks`, `cancel_task`. The user can ask for a reminder or a daily/weekly job. A scheduler inside the service runs it when due, with the app closed, saves the result in the chat and asks the 9tel backend to push it to the phone. Limits: 10 active tasks per user, one year ahead, daily or weekly repeats only, a repeating task ends after 90 runs. Background runs cannot use the phone, send texts or schedule more tasks. Due jobs are claimed before they run, so a restart never runs the same slot twice, and slots missed while offline are skipped for repeating tasks
- Phone storage, all approved by the user one operation at a time: `storage_locations`, `storage_request_access`, `storage_list`, `storage_scan`, `storage_read`, `storage_write`, `storage_delete`. Reachable places: the assistant's own private folder (always) and, on Android, folders the user picks in the phone's system folder chooser (Storage Access Framework); on iPhone the user picks files, which are copied into the private folder. `storage_scan` runs ON the phone and returns only a summary (counts and sizes by type, largest/oldest/newest files, possible duplicates). Reads are limited to text-like files (20,000 chars), writes to .txt/.md/.json/.csv, and deleting is private-folder only. The user can see and remove shared folders from the Phone access button. File contents read by the assistant go to the server and the LLM provider and are treated as data, never instructions. Background (scheduled) runs get no storage access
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
| `LLM_MODEL` | `gpt-4o-mini` | default model when `CLAW_MODELS` is not set |
| `CLAW_MODELS` | empty | models users may pick from in the app: `id\|Label,id2\|Label 2` (first = default). A request for any model not on this list is ignored and the default is used, so users cannot run up cost on expensive models |
| `CLAW_API_TOKEN` | required for `serve` | shared secret; the 9tel backend sends it as `Authorization: Bearer` |
| `CLAW_DATA_DIR` | `./data` | one JSON file per user. **Mount a persistent volume here** or memory is lost on redeploy |
| `CLAW_SKILLS_DIR` | `./skills` | |
| `CLAW_LISTEN` / `PORT` | `:8080` | |
| `CLAW_NOTIFY_URL` | empty | backend endpoint that pushes a notification, e.g. `https://<backend>/api/v1/assistant/internal/notify`. Without it, scheduled results still reach the chat but no push is sent |
| `CLAW_DAILY_LIMIT` | 100 | messages per user per UTC day (cost control). `0` = unlimited. Failed answers are refunded. Over the limit the API answers 429 with the limit |
| `CLAW_SEARCH_PROVIDER` / `CLAW_SEARCH_API_KEY` | empty | enables the `web_search` tool: `brave` or `tavily` plus that provider's key (max 3 searches per answer). Without a key the tool is not offered |
| `CLAW_MAX_STEPS` | 12 | model/tool rounds per message |
| `CLAW_MAX_HISTORY` / `CLAW_KEEP_RECENT` | 40 / 16 | when to summarise, and how much to keep verbatim |

| `CLAW_AGENT_DIR` | `./agent` | folder with `AGENT.md` (who Aboki AI is) and `TOOLS.md` (how to use its tools); edit them to change behavior, no rebuild needed |

## Persona and skills

Aboki AI is a general-purpose assistant. `agent/AGENT.md` and `agent/TOOLS.md` are loaded at startup and placed before the hard safety rules, which cannot be overridden by them. `skills/*.md` are loaded on demand (`load_skill`): esim, numbers, writing, research, planning, file-organizer, phone-help.

## File manager tools (run on the phone)

`storage_locations`, `storage_list`, `storage_scan`, `storage_read`, `storage_write`, `storage_mkdir`, `storage_copy`, `storage_move`, `storage_delete`, `storage_request_access`. They work in the app's private folder and in folders the user picks with the system chooser (Android) or picked files (iOS). The app asks the user once per kind of action and remembers the answer ("Always allow"); the user can revoke it in the app.

## Connected apps (on the phone, no sign-in)

`calendar_events`, `calendar_add_event` and `contacts_search` use the phone's own calendar (including Google calendars synced to it) and contacts, behind the system permission prompt and the app's ask-once card. Nothing is stored on the server. 

## Gmail and Google Drive (needs Google sign-in)

`gmail_search`, `gmail_read`, `gmail_draft` (drafts only, never sends), `drive_search`, `drive_read`. The user taps Connect Google in the app; the 9tel backend stores the refresh token encrypted and runs the calls when the app asks, so claw and the model never see the token. Backend env: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, `GOOGLE_TOKEN_KEY`. Email and file text is treated as untrusted.

## Proactive suggestions (in the app)

Chips above the message box ("Your phone storage is almost full", "Battery is low", "You have events coming up", "Plan my day", "Tidy my files", "Set a daily reminder"). They are worked out on the phone, only from sources the user already allowed, with no server call; tapping one sends its text as a normal message, so actions still need the usual permission. Users can hide a chip or switch suggestions off in the AI model & permissions sheet. Scheduled tasks (`schedule_task`) are the push-notification side of proactivity.

## Attached PDF and Word files

`POST /v1/extract` (JSON `{data: base64}`) returns `{text, truncated}` for text-based PDFs and `.docx` files, using only the Go standard library (`extract.go`). Scanned PDFs (no text), password-protected PDFs and old `.doc` files are refused with a clear message. The app saves the text as `imports/<name>.txt` on the phone; the server keeps nothing. Limits: 6 MB file, 20000 characters of text.

## Streaming, Stop, undo and notes

- `POST /v1/chat` and `/v1/chat/continue` with `"stream": true` answer with server-sent events: `delta` (text as it is written), `tool`, `reply`, `pending`, `error` (plus `: ping` heartbeats). The backend relays them to the app.
- **Stop:** the app closes the connection; the model request is cancelled and the exchange is saved with the part already written plus "Stopped.". If a turn was paused (permission card), `continue` with `"cancel": true` closes it the same way.
- `POST /v1/history/undo` removes the last exchange and returns the user's text (used by Regenerate and Edit).
- `GET /v1/memory`, `DELETE /v1/memory?index=&text=` (text must match) and `DELETE /v1/memory?all=1` list and delete the notes Aboki saved.

## API (all except /health need the Bearer token)

- `POST /v1/chat` `{"user_id","message","context","stream","device_tools"}` returns `{"reply"}`, or `{"turn_id","pending":[{"id","name","arguments"}]}` when it needs the phone to run device tools.
- `POST /v1/chat/continue` `{"user_id","turn_id","results":[{"id","output"}]}` resumes that turn (single use, 5 min, bound to the same user) and returns the same shape.
- Stream mode of `/v1/chat` also sends a `pending` event. With `stream:true` it answers with SSE events `tool` and `reply` (or `error`). `context` is optional trusted text from the backend added to the prompt.
- `GET /v1/history?user_id=` returns `{"messages":[...]}`
- `DELETE /v1/history?user_id=[&notes=1]` clears the chat (and notes)
- `GET /v1/models` returns `{"models":[{"id","label"}],"default"}`; `/v1/chat` accepts `"model"` from that list
- `GET /health`

## Safety

- Only the 9tel backend can call it (shared token); `user_id` is validated (no path tricks).
- `web_fetch` blocks private, loopback, link-local and metadata IPs at connect time (covers redirects and DNS rebinding), ignores proxy env vars, allows only http/https, caps size and time.
- The agent has no shell, file or money-moving tools. Web content is labelled untrusted.

## Test

    go vet ./... && go test -race ./...

## Scheduled tasks need an always-on service

Tasks only fire while the service is running. On Render's free plan the service sleeps after about 15 minutes without traffic, so a task would run late, when it next wakes (the assistant then says it ran late). For on-time reminders use an always-on paid instance, or ping `/health` every 5-10 minutes from an external cron service. Jobs live in `jobs.json` in `CLAW_DATA_DIR`, so mount a persistent disk there or they are lost on redeploy.


## Chats and usage

Each user can keep up to 30 earlier conversations besides the open one. Endpoints (all need the bearer token and `user_id`): `GET /v1/conversations`, `POST /v1/conversations/new`, `POST /v1/conversations/switch?id=`, `DELETE /v1/conversations?id=`, `GET /v1/usage`. `GET /v1/history` also returns `summary`, the compacted text of older messages in the open chat.
