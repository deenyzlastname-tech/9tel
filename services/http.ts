import AsyncStorage from "@react-native-async-storage/async-storage";
import { tr } from "@/utils/tr";
import { API_BASE, refreshGuestSession } from "@/config/client";

export class ApiError extends Error {
  status?: number;
  /** Machine-readable reason from the server, e.g. DAILY_LIMIT or RATE_LIMIT. */
  code?: string;
  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let lastAwakeAt = 0;

// The API runs on a free Render instance that goes to sleep when idle. While
// it boots, Render answers with an HTML 502/503 page — which the old code
// could not parse, so every feature showed its generic fallback text
// ("Unable to send message." / "Unable to start a video call."). Ping /health
// first (cheap when awake) so the real request only goes out once the server
// is actually up.
export async function wakeBackend(maxWaitMs = 60000): Promise<void> {
  if (Date.now() - lastAwakeAt < 2 * 60 * 1000) return;
  const startedAt = Date.now();
  while (Date.now() - startedAt < maxWaitMs) {
    try {
      const response = await fetch(`${API_BASE}/health`);
      if (response.ok) {
        lastAwakeAt = Date.now();
        return;
      }
    } catch {
      // network error — retry below
    }
    await sleep(2500);
  }
}

function explain(status: number, parsed: any): string {
  if (parsed && typeof parsed.message === "string" && parsed.message) return parsed.message;
  if (status === 401) return tr("Your session has expired. Please sign in again.");
  if (status === 404) return tr("This feature isn't available on the server yet (404). The backend needs to be redeployed with the latest code.");
  if (status === 429) return tr("You\u2019re sending requests too fast. Wait a minute, then try again.");
  if (status >= 500) return tr("The server is temporarily unavailable ({{status}}). Please try again in a moment.", { status });
  return tr("Request failed ({{status}}).", { status });
}

type Options = { method?: "GET" | "POST" | "PUT" | "DELETE"; body?: unknown; signInMessage?: string };

export async function authedJson<T = any>(path: string, options: Options = {}): Promise<T> {
  let token = await AsyncStorage.getItem("token");
  if (!token) throw new ApiError(options.signInMessage || tr("Sign in to continue."), 401);

  await wakeBackend();

  const send = (jwt: string) =>
    fetch(`${API_BASE}${path}`, {
      method: options.method || "GET",
      headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });

  let response: Response;
  try {
    response = await send(token);
    if (response.status === 401) {
      const fresh = await refreshGuestSession();
      if (fresh) response = await send(fresh);
    }
  } catch {
    throw new ApiError(tr("Can't reach the server. Check your internet connection and try again."));
  }

  const parsed = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(explain(response.status, parsed), response.status, typeof parsed?.code === "string" ? parsed.code : undefined);
  return parsed as T;
}

export type StreamEvent = { event: string; data: any };

/** Splits server-sent-event text into complete events; returns the unread rest. */
export function parseSse(buffer: string): { events: StreamEvent[]; rest: string } {
  const events: StreamEvent[] = [];
  let rest = buffer.replace(/\r\n/g, "\n");
  let cut: number;
  while ((cut = rest.indexOf("\n\n")) >= 0) {
    const block = rest.slice(0, cut);
    rest = rest.slice(cut + 2);
    const event = /^event: (.+)$/m.exec(block)?.[1];
    const raw = /^data: (.+)$/m.exec(block)?.[1];
    if (!event || raw === undefined) continue; // comments / heartbeats
    try {
      events.push({ event, data: JSON.parse(raw) });
    } catch {
      // ignore a damaged event
    }
  }
  return { events, rest };
}

/**
 * POSTs and reads the answer as server-sent events while it arrives (XHR
 * delivers partial text on both platforms; fetch streaming does not on all).
 * A server that ignores streaming and answers with plain JSON still works: the
 * JSON is turned into the same events. Aborting the signal closes the
 * connection, which stops the model on the server.
 */
export async function authedStream(
  path: string,
  body: unknown,
  onEvent: (e: StreamEvent) => void,
  options: { signal?: AbortSignal; signInMessage?: string } = {}
): Promise<void> {
  const token = await AsyncStorage.getItem("token");
  if (!token) throw new ApiError(options.signInMessage || tr("Sign in to continue."), 401);
  await wakeBackend();

  const attempt = (jwt: string) =>
    new Promise<{ status: number; unauthorized?: boolean }>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let read = 0;
      let rest = "";
      let started = false;
      const pump = () => {
        const text = xhr.responseText || "";
        if (text.length <= read) return;
        const chunk = text.slice(read);
        read = text.length;
        if (!(xhr.getResponseHeader("Content-Type") || "").includes("text/event-stream")) return; // JSON: read at the end
        const parsed = parseSse(rest + chunk);
        rest = parsed.rest;
        for (const e of parsed.events) {
          started = true;
          onEvent(e);
        }
      };
      const onAbort = () => {
        xhr.abort();
        const err = new Error("aborted");
        err.name = "AbortError";
        reject(err);
      };
      if (options.signal?.aborted) return onAbort();
      options.signal?.addEventListener("abort", onAbort);
      const done = () => options.signal?.removeEventListener("abort", onAbort);
      xhr.open("POST", `${API_BASE}${path}`);
      xhr.setRequestHeader("Authorization", `Bearer ${jwt}`);
      xhr.setRequestHeader("Content-Type", "application/json");
      xhr.setRequestHeader("Accept", "text/event-stream, application/json");
      xhr.onprogress = pump;
      xhr.onreadystatechange = () => { if (xhr.readyState === 3) pump(); };
      xhr.onerror = () => { done(); reject(new ApiError(tr("Can't reach the server. Check your internet connection and try again."))); };
      xhr.ontimeout = xhr.onerror;
      xhr.onload = () => {
        done();
        const type = xhr.getResponseHeader("Content-Type") || "";
        if (xhr.status === 401 && !started) return resolve({ status: 401, unauthorized: true });
        if (xhr.status >= 200 && xhr.status < 300 && type.includes("text/event-stream")) {
          pump();
          const tail = parseSse(rest + "\n\n");
          tail.events.forEach(onEvent);
          return resolve({ status: xhr.status });
        }
        let parsed: any = null;
        try { parsed = JSON.parse(xhr.responseText); } catch {}
        if (xhr.status < 200 || xhr.status >= 300) return reject(new ApiError(explain(xhr.status, parsed), xhr.status, typeof parsed?.code === "string" ? parsed.code : undefined));
        // Plain JSON answer (a server without streaming): same events.
        if (parsed?.reply) onEvent({ event: "reply", data: { text: parsed.reply } });
        else if (parsed?.turnId) onEvent({ event: "pending", data: parsed });
        resolve({ status: xhr.status });
      };
      xhr.send(JSON.stringify(body));
    });

  try {
    const first = await attempt(token);
    if (first.unauthorized) {
      const fresh = await refreshGuestSession();
      if (!fresh) throw new ApiError(explain(401, null), 401);
      await attempt(fresh);
    }
  } catch (e) {
    throw e;
  }
}
