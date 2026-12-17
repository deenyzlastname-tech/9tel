// Gmail and Google Drive for the AI Assistant.
//
// Flow: the app asks /connect for a Google sign-in URL and opens it in the
// browser; Google redirects to /callback on this server, which stores the
// refresh token (encrypted). The assistant's google tools are then run by the
// APP calling POST /run (after the user allowed that kind of action there), so
// the Google token never reaches the app or the AI service.
//
// Scopes: gmail.readonly (search/read mail), gmail.compose (create DRAFTS only;
// this code never sends mail), drive.readonly (search/read files).
//
// Env: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI
//      (https://<backend>/api/v1/assistant/google/callback), GOOGLE_TOKEN_KEY
//      (any long random secret; used to derive the AES-256 key).

const crypto = require("crypto");
const axios = require("axios");
const jwt = require("jsonwebtoken");
const GoogleLink = require("../../models/GoogleLink");

const SCOPES = {
  gmail_read: "https://www.googleapis.com/auth/gmail.readonly",
  gmail_compose: "https://www.googleapis.com/auth/gmail.compose",
  drive_read: "https://www.googleapis.com/auth/drive.readonly",
};
const ALL_SCOPES = ["openid", "email", ...Object.values(SCOPES)];
const MAX_TEXT = 12000;
const MAX_DOWNLOAD = 2 * 1024 * 1024;
const TOOLS = ["gmail_search", "gmail_read", "gmail_draft", "drive_search", "drive_read"];
const NEEDS = { gmail_search: "gmail_read", gmail_read: "gmail_read", gmail_draft: "gmail_compose", drive_search: "drive_read", drive_read: "drive_read" };

const cfg = () => ({
  id: process.env.GOOGLE_CLIENT_ID || "",
  secret: process.env.GOOGLE_CLIENT_SECRET || "",
  redirect: process.env.GOOGLE_REDIRECT_URI || "",
  key: process.env.GOOGLE_TOKEN_KEY || "",
});
const isConfigured = () => {
  const c = cfg();
  return Boolean(c.id && c.secret && c.redirect && c.key.length >= 16);
};

// ---- token encryption -------------------------------------------------------
const aesKey = () => crypto.createHash("sha256").update(cfg().key).digest();
function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", aesKey(), iv);
  const enc = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString("base64")).join(".");
}
function decrypt(blob) {
  const [iv, tag, enc] = String(blob).split(".").map((p) => Buffer.from(p, "base64"));
  const d = crypto.createDecipheriv("aes-256-gcm", aesKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
}

// ---- access tokens (memory only) -------------------------------------------
const cache = new Map(); // userId -> { token, exp }
class NotConnected extends Error {}

async function accessToken(userId) {
  const hit = cache.get(userId);
  if (hit && hit.exp > Date.now() + 60000) return hit.token;
  const link = await GoogleLink.findOne({ user: userId });
  if (!link) throw new NotConnected("Google is not connected. Ask the user to connect Google in the AI model & permissions sheet.");
  const c = cfg();
  try {
    const { data } = await axios.post(
      "https://oauth2.googleapis.com/token",
      new URLSearchParams({ client_id: c.id, client_secret: c.secret, refresh_token: decrypt(link.refresh_token_enc), grant_type: "refresh_token" }).toString(),
      { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 15000 }
    );
    cache.set(userId, { token: data.access_token, exp: Date.now() + (data.expires_in || 3000) * 1000 });
    return data.access_token;
  } catch (e) {
    if (e?.response?.data?.error === "invalid_grant") {
      await GoogleLink.deleteOne({ user: userId });
      cache.delete(userId);
      throw new NotConnected("The Google connection expired or was revoked. Ask the user to connect Google again.");
    }
    throw e;
  }
}

const hasScope = (link, need) => String(link.scope || "").split(" ").includes(SCOPES[need]);

// ---- connect / callback / status / disconnect -------------------------------
const page = (title, text) =>
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>` +
  `<body style="font-family:system-ui;max-width:420px;margin:15vh auto;padding:0 20px;text-align:center;color:#211B59"><h2>${title}</h2><p>${text}</p></body>`;

const connect = async (req, res) => {
  if (!isConfigured()) return res.status(503).json({ message: "Google connection is not set up on the server." });
  const c = cfg();
  const state = jwt.sign({ id: String(req.user._id), n: crypto.randomBytes(8).toString("hex"), p: "google" }, process.env.JWT_SECRET, { expiresIn: "10m" });
  const q = new URLSearchParams({
    client_id: c.id, redirect_uri: c.redirect, response_type: "code", scope: ALL_SCOPES.join(" "),
    access_type: "offline", prompt: "consent", include_granted_scopes: "true", state,
  });
  res.json({ url: `https://accounts.google.com/o/oauth2/v2/auth?${q}` });
};

const callback = async (req, res) => {
  res.set("Content-Type", "text/html; charset=utf-8");
  if (!isConfigured()) return res.status(503).send(page("Not available", "Google connection is not set up."));
  if (req.query.error) return res.send(page("Not connected", "Google sign-in was cancelled. You can close this page and return to the app."));
  let userId;
  try {
    const st = jwt.verify(String(req.query.state || ""), process.env.JWT_SECRET);
    if (st.p !== "google") throw new Error("bad state");
    userId = st.id;
  } catch {
    return res.status(400).send(page("Link expired", "Please go back to the app and tap Connect Google again."));
  }
  try {
    const c = cfg();
    const { data } = await axios.post(
      "https://oauth2.googleapis.com/token",
      new URLSearchParams({ code: String(req.query.code || ""), client_id: c.id, client_secret: c.secret, redirect_uri: c.redirect, grant_type: "authorization_code" }).toString(),
      { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 15000 }
    );
    const existing = await GoogleLink.findOne({ user: userId });
    const refresh = data.refresh_token || (existing ? decrypt(existing.refresh_token_enc) : "");
    if (!refresh) return res.status(400).send(page("Not connected", "Google did not return access. Please try again."));
    let email = "";
    try {
      email = JSON.parse(Buffer.from(String(data.id_token || "").split(".")[1] || "", "base64url").toString("utf8")).email || "";
    } catch {}
    await GoogleLink.findOneAndUpdate({ user: userId }, { email, scope: data.scope || "", refresh_token_enc: encrypt(refresh) }, { upsert: true, new: true });
    cache.set(userId, { token: data.access_token, exp: Date.now() + (data.expires_in || 3000) * 1000 });
    res.send(page("Google connected", "You can close this page and return to the app."));
  } catch (e) {
    console.error("google callback failed:", e?.response?.data || e.message);
    res.status(502).send(page("Not connected", "Something went wrong. Please try again."));
  }
};

const status = async (req, res) => {
  const link = isConfigured() ? await GoogleLink.findOne({ user: req.user._id }) : null;
  res.json({
    available: isConfigured(),
    connected: Boolean(link),
    email: link?.email || "",
    gmail: Boolean(link && hasScope(link, "gmail_read")),
    drafts: Boolean(link && hasScope(link, "gmail_compose")),
    drive: Boolean(link && hasScope(link, "drive_read")),
  });
};

const disconnect = async (req, res) => {
  const link = await GoogleLink.findOne({ user: req.user._id });
  if (link) {
    try {
      await axios.post("https://oauth2.googleapis.com/revoke", new URLSearchParams({ token: decrypt(link.refresh_token_enc) }).toString(), {
        headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10000,
      });
    } catch {}
    await GoogleLink.deleteOne({ user: req.user._id });
  }
  cache.delete(String(req.user._id));
  res.json({ ok: true });
};

// ---- tools -------------------------------------------------------------------
const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const DRIVE = "https://www.googleapis.com/drive/v3";
const clip = (s, n = MAX_TEXT) => (String(s ?? "").length > n ? String(s).slice(0, n) + "\n[cut]" : String(s ?? ""));
const int = (v, d, lo, hi) => {
  const n = v === undefined || v === null ? d : Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) throw new TypeError(`must be ${lo} to ${hi}`);
  return n;
};
const str = (v, lo, hi, name) => {
  const s = String(v ?? "").trim();
  if (s.length < lo || s.length > hi) throw new TypeError(`${name} must be ${lo} to ${hi} characters`);
  return s;
};
const ID = /^[A-Za-z0-9_-]{6,128}$/;
const header = (headers, name) => (headers || []).find((h) => h.name.toLowerCase() === name)?.value || "";

function mailText(payload) {
  const parts = [];
  const walk = (p) => {
    if (!p) return;
    if (p.parts) p.parts.forEach(walk);
    else if (p.body?.data && !p.filename) parts.push({ type: p.mimeType, text: Buffer.from(p.body.data, "base64url").toString("utf8") });
  };
  walk(payload);
  const plain = parts.find((p) => p.type === "text/plain");
  if (plain) return plain.text;
  const html = parts.find((p) => p.type === "text/html");
  return html ? html.text.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim() : "";
}

const rfc2047 = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`);

const run = {
  async gmail_search(t, a) {
    const q = str(a.query, 1, 200, "query");
    const max = int(a.max_results, 5, 1, 10);
    const { data } = await axios.get(`${GMAIL}/messages`, { headers: { Authorization: `Bearer ${t}` }, params: { q, maxResults: max }, timeout: 20000 });
    const out = [];
    for (const m of data.messages || []) {
      const { data: d } = await axios.get(`${GMAIL}/messages/${m.id}`, {
        headers: { Authorization: `Bearer ${t}` }, params: { format: "metadata", metadataHeaders: ["From", "Subject", "Date"] }, timeout: 20000,
      });
      out.push({ id: m.id, from: header(d.payload?.headers, "from"), subject: header(d.payload?.headers, "subject"), date: header(d.payload?.headers, "date"), snippet: clip(d.snippet, 200) });
    }
    return { messages: out };
  },
  async gmail_read(t, a) {
    const id = String(a.id || "");
    if (!ID.test(id)) throw new TypeError("invalid id");
    const { data } = await axios.get(`${GMAIL}/messages/${id}`, { headers: { Authorization: `Bearer ${t}` }, params: { format: "full" }, timeout: 20000 });
    const h = data.payload?.headers;
    return { id, from: header(h, "from"), to: header(h, "to"), subject: header(h, "subject"), date: header(h, "date"), body: clip(mailText(data.payload)) };
  },
  async gmail_draft(t, a) {
    const to = str(a.to, 3, 200, "to");
    const subject = str(a.subject, 1, 200, "subject");
    const body = str(a.body, 1, 5000, "body");
    if (!/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(to)) throw new TypeError("to must be one email address");
    if (/[\r\n]/.test(subject)) throw new TypeError("subject must be one line");
    const raw = [`To: ${to}`, `Subject: ${rfc2047(subject)}`, "MIME-Version: 1.0", 'Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64", "", Buffer.from(body, "utf8").toString("base64")].join("\r\n");
    await axios.post(`${GMAIL}/drafts`, { message: { raw: Buffer.from(raw).toString("base64url") } }, { headers: { Authorization: `Bearer ${t}` }, timeout: 20000 });
    return { done: true, result: "Draft saved in Gmail. It was NOT sent: the user reviews and sends it from Gmail." };
  },
  async drive_search(t, a) {
    const q = str(a.query, 1, 100, "query").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const max = int(a.max_results, 5, 1, 10);
    const { data } = await axios.get(`${DRIVE}/files`, {
      headers: { Authorization: `Bearer ${t}` }, timeout: 20000,
      params: { q: `(name contains '${q}' or fullText contains '${q}') and trashed = false`, pageSize: max, orderBy: "modifiedTime desc", fields: "files(id,name,mimeType,modifiedTime,size)" },
    });
    return { files: (data.files || []).map((f) => ({ id: f.id, name: clip(f.name, 120), type: f.mimeType, modified: f.modifiedTime, size: f.size })) };
  },
  async drive_read(t, a) {
    const id = String(a.id || "");
    if (!ID.test(id)) throw new TypeError("invalid id");
    const auth = { Authorization: `Bearer ${t}` };
    const { data: meta } = await axios.get(`${DRIVE}/files/${id}`, { headers: auth, params: { fields: "id,name,mimeType,size" }, timeout: 20000 });
    const mime = meta.mimeType || "";
    const exportAs = { "application/vnd.google-apps.document": "text/plain", "application/vnd.google-apps.presentation": "text/plain", "application/vnd.google-apps.spreadsheet": "text/csv" }[mime];
    const textual = /^text\//.test(mime) || /json|xml|yaml|markdown/.test(mime);
    if (!exportAs && !textual) return { error: `I can only read documents, sheets, slides and text files (this is ${mime}).` };
    if (!exportAs && Number(meta.size) > MAX_DOWNLOAD) return { error: "That file is too large to read." };
    const { data } = await axios.get(exportAs ? `${DRIVE}/files/${id}/export` : `${DRIVE}/files/${id}`, {
      headers: auth, params: exportAs ? { mimeType: exportAs } : { alt: "media" }, responseType: "text", transformResponse: (x) => x,
      maxContentLength: MAX_DOWNLOAD, timeout: 30000,
    });
    return { name: clip(meta.name, 120), type: mime, text: clip(data) };
  },
};

const runTool = async (req, res) => {
  const name = String(req.body?.name || "");
  if (!TOOLS.includes(name)) return res.status(400).json({ message: "Unknown tool." });
  let args;
  try {
    args = typeof req.body.arguments === "string" ? JSON.parse(req.body.arguments || "{}") : req.body.arguments || {};
    if (!args || typeof args !== "object") throw new Error("bad");
  } catch {
    return res.status(400).json({ message: "Invalid arguments." });
  }
  try {
    const userId = String(req.user._id);
    const token = await accessToken(userId);
    const link = await GoogleLink.findOne({ user: userId });
    if (!link || !hasScope(link, NEEDS[name])) {
      return res.json({ output: { error: "The user did not grant this permission when connecting Google. They can reconnect and tick it." } });
    }
    const output = await run[name](token, args);
    res.json({ output });
  } catch (e) {
    if (e instanceof NotConnected) return res.json({ output: { error: e.message } });
    if (e instanceof TypeError) return res.json({ output: { error: e.message } });
    const code = e?.response?.status;
    console.error("google tool failed:", name, code, e?.response?.data?.error?.message || e.message);
    if (code === 403 || code === 401) return res.json({ output: { error: "Google refused the request. The API may not be enabled or the permission was not granted." } });
    if (code === 404) return res.json({ output: { error: "Not found." } });
    res.json({ output: { error: "Google did not answer. Try again." } });
  }
};

module.exports = { connect, callback, status, disconnect, runTool, isConfigured, _test: { encrypt, decrypt, mailText, run } };
