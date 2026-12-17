// HTTP layer for the 9tel AI Assistant. The agent runs in the separate Go
// service in /assistant-go ("claw"). This controller:
//   - authenticates the app user (protect middleware),
//   - forwards chat turns to claw, tagged with the user's id,
//   - relays the device-tool round trip (claw asks, the app answers from the
//     phone itself, so nothing ever connects INTO the phone),
//   - relays history / reset.
// It deliberately sends NO 9tel account data (balance, numbers, calls) to the
// assistant. The service token never leaves the server.
//
// Env: CLAW_URL (e.g. https://ninetel-claw.onrender.com), CLAW_API_TOKEN

const crypto = require("crypto");
const User = require("../../models/User");

const TIMEOUT_MS = 90000;
const DEVICE_TOOLS = new Set([
  "device_info", "network_status", "battery_status", "storage_status", "app_status",
  // Actions: proposals the app only runs after the user taps Approve.
  "send_sms", "start_call", "block_number",
  "storage_locations", "storage_request_access", "storage_list", "storage_scan", "storage_read", "storage_write", "storage_delete", "storage_mkdir", "storage_copy", "storage_move",
  "calendar_events", "calendar_add_event", "contacts_search",
  "gmail_search", "gmail_read", "gmail_draft", "drive_search", "drive_read",
]);
const MAX_RESULTS = 8;
const MAX_OUTPUT_CHARS = 30000; // a read result can carry up to 20000 characters of file text

const clawConfig = () => ({
  url: (process.env.CLAW_URL || "").replace(/\/+$/, ""),
  token: process.env.CLAW_API_TOKEN || "",
});
const isConfigured = () => {
  const { url, token } = clawConfig();
  return Boolean(url && token);
};

// The Go service runs on a free Render instance that sleeps when idle; wake it
// (and wait for it) before the real request, like the app does for this API.
let clawAwakeAt = 0;
async function wakeClaw(maxWaitMs = 60000) {
  if (Date.now() - clawAwakeAt < 2 * 60 * 1000) return;
  const { url } = clawConfig();
  const startedAt = Date.now();
  while (Date.now() - startedAt < maxWaitMs) {
    try {
      const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(10000) });
      if (response.ok) {
        clawAwakeAt = Date.now();
        return;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

async function claw(path, { method = "GET", body } = {}) {
  const { url, token } = clawConfig();
  await wakeClaw();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(`${url}${path}`, {
      method,
      signal: controller.signal,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => null);
    return { status: response.status, data };
  } finally {
    clearTimeout(timer);
  }
}

const unavailable = (res) =>
  res.status(503).json({ code: "ASSISTANT_NOT_CONFIGURED", message: "The AI Assistant is not available right now." });

// Normalises claw's answer for the app: a final reply, or device calls to run.
function relay(res, code, data) {
  if (code === 200 && data?.reply) return res.json({ reply: data.reply });
  if (code === 200 && data?.turn_id && Array.isArray(data.pending)) {
    return res.json({
      turnId: data.turn_id,
      pending: data.pending.map((p) => ({
        id: String(p.id),
        name: String(p.name),
        arguments: typeof p.arguments === "string" ? p.arguments.slice(0, 30000) : "{}",
        action: Boolean(p.action),
      })),
    });
  }
  if (code === 400) return res.status(400).json({ message: data?.message || "Please ask again." });
  if (code === 429 && Number.isInteger(data?.limit)) return res.status(429).json({ code: "DAILY_LIMIT", limit: data.limit, message: String(data.message || "You've reached today's limit.").slice(0, 200) });
  if (code === 401) {
    console.error("claw rejected the backend token: CLAW_API_TOKEN differs between the backend and the claw service");
    return res.status(502).json({ message: "The assistant service rejected this server's token (CLAW_API_TOKEN must match on both services)." });
  }
  console.error("claw request failed:", code, data && data.message);
  // claw's own explanations (bad provider key, unknown model, quota) are safe to show.
  if (code === 502 && typeof data?.message === "string" && data.message.startsWith("The AI provider")) {
    return res.status(502).json({ message: data.message });
  }
  return res.status(502).json({ message: "The assistant could not answer right now. Please try again." });
}

// The message (and status) the app should see for a failed claw answer.
function relayError(code, data) {
  if (code === 400) return { status: 400, message: data?.message || "Please ask again." };
  if (code === 429 && Number.isInteger(data?.limit)) return { status: 429, code: "DAILY_LIMIT", message: String(data.message || "You've reached today's limit.").slice(0, 200) };
  if (code === 401) {
    console.error("claw rejected the backend token: CLAW_API_TOKEN differs between the backend and the claw service");
    return { status: 502, message: "The assistant service rejected this server's token (CLAW_API_TOKEN must match on both services)." };
  }
  console.error("claw request failed:", code, data && data.message);
  if (code === 502 && typeof data?.message === "string" && data.message.startsWith("The AI provider")) return { status: 502, message: data.message };
  return { status: 502, message: "The assistant could not answer right now. Please try again." };
}

const cleanPending = (data) => ({
  turnId: String(data.turn_id),
  pending: data.pending.map((p) => ({
    id: String(p.id),
    name: String(p.name),
    arguments: typeof p.arguments === "string" ? p.arguments.slice(0, 30000) : "{}",
    action: Boolean(p.action),
  })),
});

// Streams one turn to the app as server-sent events: status, delta, tool,
// reply, pending or error. If the app disconnects (Stop), claw's request is
// aborted too, which stops the model.
async function streamRelay(req, res, path, body) {
  const { url, token } = clawConfig();
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const controller = new AbortController();
  let finished = false;
  res.on("close", () => { if (!finished) controller.abort(); });
  const timer = setTimeout(() => controller.abort(new Error("timeout")), TIMEOUT_MS + 60000);
  try {
    if (Date.now() - clawAwakeAt >= 2 * 60 * 1000) send("status", { text: "waking" });
    await wakeClaw();
    const response = await fetch(`${url}${path}`, {
      method: "POST",
      signal: controller.signal,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, stream: true }),
    });
    if (!response.ok || !(response.headers.get("content-type") || "").includes("text/event-stream")) {
      const data = await response.json().catch(() => null);
      const failed = relayError(response.status, data);
      send("error", failed.code ? { message: failed.message, code: failed.code } : { message: failed.message });
      return;
    }
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let cut;
      while ((cut = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        if (block.startsWith(":")) { res.write(": ping\n\n"); continue; }
        const event = /^event: (.+)$/m.exec(block)?.[1];
        const raw = /^data: (.+)$/m.exec(block)?.[1];
        if (!event || !raw) continue;
        let data;
        try { data = JSON.parse(raw); } catch { continue; }
        if (event === "delta" && typeof data.text === "string") send("delta", { text: data.text });
        else if (event === "tool") send("tool", { name: String(data.name || "").slice(0, 60) });
        else if (event === "reply" && typeof data.text === "string") send("reply", { text: data.text });
        else if (event === "pending" && data.turn_id && Array.isArray(data.pending)) send("pending", cleanPending(data));
        else if (event === "error") send("error", { message: typeof data.message === "string" ? data.message.slice(0, 300) : "The assistant could not answer right now.", ...(data.limit ? { code: "DAILY_LIMIT" } : {}) });
      }
    }
  } catch (error) {
    if (!res.writableEnded && !res.destroyed) {
      const timedOut = /timeout/.test(String(error?.message)) || (error?.name === "AbortError" && !res.destroyed && !req.aborted);
      send("error", { message: timedOut ? "The assistant took too long to answer. Please try again." : "The assistant is unreachable. Please try again later." });
    }
  } finally {
    finished = true;
    clearTimeout(timer);
    res.end();
  }
}

function failure(res, error) {
  const timedOut = error && error.name === "AbortError";
  console.error("claw unreachable:", error && error.message);
  return res.status(timedOut ? 504 : 502).json({
    message: timedOut ? "The assistant took too long to answer. Please try again." : "The assistant is unreachable. Please try again later.",
  });
}

const status = (req, res) => res.json({ configured: isConfigured() });

const chat = async (req, res) => {
  if (!isConfigured()) return unavailable(res);
  const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
  if (!message) return res.status(400).json({ message: "Send a message to the assistant." });
  const model = typeof req.body?.model === "string" ? req.body.model.slice(0, 100) : "";
  const timezone = typeof req.body?.timezone === "string" ? req.body.timezone.slice(0, 64) : "";
  const deviceTools = (Array.isArray(req.body?.deviceTools) ? req.body.deviceTools : []).filter((n) => DEVICE_TOOLS.has(n));
  const body = { user_id: String(req.user._id), message, device_tools: deviceTools, timezone, model };
  if (req.body?.stream === true) return streamRelay(req, res, "/v1/chat", body);
  try {
    const { status: code, data } = await claw("/v1/chat", { method: "POST", body });
    return relay(res, code, data);
  } catch (error) {
    return failure(res, error);
  }
};

const cont = async (req, res) => {
  if (!isConfigured()) return unavailable(res);
  const turnId = typeof req.body?.turnId === "string" ? req.body.turnId : "";
  const raw = Array.isArray(req.body?.results) ? req.body.results.slice(0, MAX_RESULTS) : [];
  if (!turnId) return res.status(400).json({ message: "Please ask again." });
  if (req.body?.cancel === true) {
    // The user pressed Stop while a permission card or phone action was pending.
    try {
      const { status: code, data } = await claw("/v1/chat/continue", { method: "POST", body: { user_id: String(req.user._id), turn_id: turnId, cancel: true } });
      return relay(res, code, data);
    } catch (error) {
      return failure(res, error);
    }
  }
  const results = raw
    .filter((r) => r && typeof r.id === "string")
    .map((r) => {
      let output = r.output === undefined ? null : r.output;
      if (JSON.stringify(output).length > MAX_OUTPUT_CHARS) output = { error: "result too large" };
      return { id: r.id, output };
    });
  const body = { user_id: String(req.user._id), turn_id: turnId, results };
  if (req.body?.stream === true) return streamRelay(req, res, "/v1/chat/continue", body);
  try {
    const { status: code, data } = await claw("/v1/chat/continue", { method: "POST", body });
    return relay(res, code, data);
  } catch (error) {
    return failure(res, error);
  }
};

// The models the user may pick from (claw only accepts its own configured list).
const models = async (req, res) => {
  if (!isConfigured()) return res.json({ models: [], default: "" });
  try {
    const { status: code, data } = await claw("/v1/models");
    if (code !== 200 || !Array.isArray(data?.models)) throw new Error(`status ${code}`);
    return res.json({
      models: data.models.map((m) => ({ id: String(m.id), label: String(m.label || m.id) })),
      default: String(data.default || ""),
    });
  } catch (error) {
    console.error("claw models failed:", error.message);
    return res.json({ models: [], default: "" });
  }
};

const history = async (req, res) => {
  if (!isConfigured()) return res.json({ messages: [] });
  try {
    const { status: code, data } = await claw(`/v1/history?user_id=${encodeURIComponent(String(req.user._id))}`);
    if (code !== 200) throw new Error(`status ${code}`);
    return res.json({ messages: data?.messages || [], summary: typeof data?.summary === "string" ? data.summary.slice(0, 3000) : "" });
  } catch (error) {
    console.error("claw history failed:", error.message);
    // A sleeping service shouldn't block opening the tab.
    return res.json({ messages: [], summary: "" });
  }
};

// Turns an attached PDF or Word file into plain text (done by claw). The text
// goes back to the app only; nothing is stored here.
const extract = async (req, res) => {
  if (!isConfigured()) return unavailable(res);
  const data = typeof req.body?.data === "string" ? req.body.data : "";
  if (!data || data.length > 8.5 * 1024 * 1024 || !/^[A-Za-z0-9+/=\s]+$/.test(data.slice(0, 1000))) {
    return res.status(400).json({ message: "Please attach a PDF or Word file under 6 MB." });
  }
  try {
    const { status: code, data: out } = await claw("/v1/extract", { method: "POST", body: { data } });
    if (code === 200 && typeof out?.text === "string") return res.json({ text: out.text, truncated: Boolean(out.truncated) });
    if (code === 422 || code === 400) return res.status(422).json({ message: String(out?.error || "I couldn't read that file.").slice(0, 200) });
    throw new Error(`status ${code}`);
  } catch (error) {
    console.error("claw extract failed:", error.message);
    return res.status(502).json({ message: "I couldn't read that file right now. Please try again." });
  }
};

// Removes the last exchange so the app can regenerate or edit-and-resend.
const undo = async (req, res) => {
  if (!isConfigured()) return unavailable(res);
  try {
    const { status: code, data } = await claw(`/v1/history/undo?user_id=${encodeURIComponent(String(req.user._id))}`, { method: "POST" });
    if (code === 200 && typeof data?.text === "string") return res.json({ text: data.text });
    if (code === 409) return res.status(409).json({ message: "There is nothing to redo." });
    throw new Error(`status ${code}`);
  } catch (error) {
    console.error("claw undo failed:", error.message);
    return res.status(502).json({ message: "Couldn't do that right now. Please try again." });
  }
};

// What the assistant remembers about the user, and deleting it.
const memory = async (req, res) => {
  if (!isConfigured()) return res.json({ notes: [] });
  try {
    const { status: code, data } = await claw(`/v1/memory?user_id=${encodeURIComponent(String(req.user._id))}`);
    if (code !== 200 || !Array.isArray(data?.notes)) throw new Error(`status ${code}`);
    return res.json({ notes: data.notes.map((n) => String(n).slice(0, 500)) });
  } catch (error) {
    console.error("claw memory failed:", error.message);
    return res.status(502).json({ message: "Couldn't load what Aboki remembers. Please try again." });
  }
};

const forget = async (req, res) => {
  if (!isConfigured()) return unavailable(res);
  const user = encodeURIComponent(String(req.user._id));
  let query;
  if (req.query.all === "1") query = "&all=1";
  else {
    const index = Number.parseInt(String(req.query.index), 10);
    const text = typeof req.query.text === "string" ? req.query.text.slice(0, 500) : "";
    if (!Number.isInteger(index) || index < 0 || !text) return res.status(400).json({ message: "Invalid note." });
    query = `&index=${index}&text=${encodeURIComponent(text)}`;
  }
  try {
    const { status: code, data } = await claw(`/v1/memory?user_id=${user}${query}`, { method: "DELETE" });
    if (code === 200) return res.json({ ok: true });
    if (code === 409) return res.status(409).json({ message: data?.message || "That note has changed. Refresh the list." });
    throw new Error(`status ${code}`);
  } catch (error) {
    console.error("claw forget failed:", error.message);
    return res.status(502).json({ message: "Couldn't delete that right now. Please try again." });
  }
};

// Chat history: several conversations per user, and today's usage.
const uid = (req) => encodeURIComponent(String(req.user._id));
const convSafeId = (v) => (typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : "");

const conversations = async (req, res) => {
  if (!isConfigured()) return res.json({ conversations: [] });
  try {
    const { status: code, data } = await claw(`/v1/conversations?user_id=${uid(req)}`);
    if (code !== 200 || !Array.isArray(data?.conversations)) throw new Error(`status ${code}`);
    return res.json({
      conversations: data.conversations.slice(0, 40).map((c) => ({
        id: String(c.id), title: String(c.title || "Chat").slice(0, 80), updatedAt: String(c.updatedAt || ""), count: Number(c.count) || 0, active: Boolean(c.active),
      })),
    });
  } catch (error) {
    console.error("claw conversations failed:", error.message);
    return res.status(502).json({ message: "Couldn't load your chats. Please try again." });
  }
};

const conversationAction = (method, build) => async (req, res) => {
  if (!isConfigured()) return unavailable(res);
  const path = build(req);
  if (!path) return res.status(400).json({ message: "Invalid chat." });
  try {
    const { status: code } = await claw(path, { method });
    if (code === 200) return res.json({ ok: true });
    if (code === 404) return res.status(404).json({ message: "That chat no longer exists." });
    throw new Error(`status ${code}`);
  } catch (error) {
    console.error("claw conversation change failed:", error.message);
    return res.status(502).json({ message: "Couldn't change chats right now. Please try again." });
  }
};
const newConversation = conversationAction("POST", (req) => `/v1/conversations/new?user_id=${uid(req)}`);
const switchConversation = conversationAction("POST", (req) => (convSafeId(req.query.id) ? `/v1/conversations/switch?user_id=${uid(req)}&id=${req.query.id}` : ""));
const deleteConversation = conversationAction("DELETE", (req) => (convSafeId(req.query.id) ? `/v1/conversations?user_id=${uid(req)}&id=${req.query.id}` : ""));

const usage = async (req, res) => {
  if (!isConfigured()) return res.json({ used: 0, limit: 0 });
  try {
    const { status: code, data } = await claw(`/v1/usage?user_id=${uid(req)}`);
    if (code !== 200) throw new Error(`status ${code}`);
    return res.json({ used: Number(data.used) || 0, limit: Number(data.limit) || 0, resetsAt: String(data.resetsAt || "") });
  } catch (error) {
    console.error("claw usage failed:", error.message);
    return res.json({ used: 0, limit: 0 });
  }
};

const reset = async (req, res) => {
  if (!isConfigured()) return unavailable(res);
  try {
    const notes = req.query.notes === "1" ? "&notes=1" : "";
    const { status: code } = await claw(`/v1/history?user_id=${encodeURIComponent(String(req.user._id))}${notes}`, { method: "DELETE" });
    if (code !== 200) throw new Error(`status ${code}`);
    return res.json({ ok: true });
  } catch (error) {
    console.error("claw reset failed:", error.message);
    return res.status(502).json({ message: "Unable to clear the conversation." });
  }
};

// ---------------------------------------------------------------------------
// Called BY the claw service (not by the app) when a scheduled task finishes:
// pushes the result to the user's phone. Authenticated with the shared token.
const tokensMatch = (a, b) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

const notify = async (req, res) => {
  const { token } = clawConfig();
  const given = String(req.headers.authorization || "").replace(/^Bearer /, "");
  if (!token || !tokensMatch(given, token)) return res.status(401).json({ message: "unauthorized" });

  const { user_id: userId, title, body } = req.body || {};
  if (typeof userId !== "string" || !/^[a-f0-9]{24}$/i.test(userId)) return res.status(400).json({ message: "invalid user" });
  try {
    const user = await User.findById(userId).select("notification_token").lean();
    const to = user && user.notification_token;
    if (!to || !/^Expo(nent)?PushToken\[.+\]$/.test(to)) return res.status(404).json({ message: "no push token" });
    const response = await fetch("https://exp.host/--/api/v2/push/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        to,
        title: String(title || "9tel Assistant").slice(0, 80),
        body: String(body || "").slice(0, 200),
        sound: "default",
        channelId: "default",
        data: { type: "assistant" },
      }),
      signal: AbortSignal.timeout(15000),
    });
    return res.status(response.ok ? 200 : 502).json({ ok: response.ok });
  } catch (error) {
    console.error("assistant notify failed:", error.message);
    return res.status(502).json({ message: "push failed" });
  }
};

module.exports = { conversations, newConversation, switchConversation, deleteConversation, usage, chat, cont, status, history, reset, notify, models, extract, undo, memory, forget, isConfigured };
