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

const TIMEOUT_MS = 90000;
const DEVICE_TOOLS = new Set(["device_info", "network_status", "battery_status", "storage_status", "app_status"]);
const MAX_RESULTS = 8;
const MAX_OUTPUT_CHARS = 4000;

const clawConfig = () => ({
  url: (process.env.CLAW_URL || "").replace(/\/+$/, ""),
  token: process.env.CLAW_API_TOKEN || "",
});
const isConfigured = () => {
  const { url, token } = clawConfig();
  return Boolean(url && token);
};

async function claw(path, { method = "GET", body } = {}) {
  const { url, token } = clawConfig();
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
      pending: data.pending.map((p) => ({ id: String(p.id), name: String(p.name) })),
    });
  }
  if (code === 400) return res.status(400).json({ message: data?.message || "Please ask again." });
  console.error("claw request failed:", code, data && data.message);
  return res.status(502).json({ message: "The assistant could not answer right now. Please try again." });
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
  const deviceTools = (Array.isArray(req.body?.deviceTools) ? req.body.deviceTools : []).filter((n) => DEVICE_TOOLS.has(n));
  try {
    const { status: code, data } = await claw("/v1/chat", {
      method: "POST",
      body: { user_id: String(req.user._id), message, device_tools: deviceTools },
    });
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
  const results = raw
    .filter((r) => r && typeof r.id === "string")
    .map((r) => {
      let output = r.output === undefined ? null : r.output;
      if (JSON.stringify(output).length > MAX_OUTPUT_CHARS) output = { error: "result too large" };
      return { id: r.id, output };
    });
  try {
    const { status: code, data } = await claw("/v1/chat/continue", {
      method: "POST",
      body: { user_id: String(req.user._id), turn_id: turnId, results },
    });
    return relay(res, code, data);
  } catch (error) {
    return failure(res, error);
  }
};

const history = async (req, res) => {
  if (!isConfigured()) return res.json({ messages: [] });
  try {
    const { status: code, data } = await claw(`/v1/history?user_id=${encodeURIComponent(String(req.user._id))}`);
    if (code !== 200) throw new Error(`status ${code}`);
    return res.json({ messages: data?.messages || [] });
  } catch (error) {
    console.error("claw history failed:", error.message);
    // A sleeping service shouldn't block opening the tab.
    return res.json({ messages: [] });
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

module.exports = { chat, cont, status, history, reset, isConfigured };
