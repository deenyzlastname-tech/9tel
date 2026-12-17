import AsyncStorage from "@react-native-async-storage/async-storage";
import NetInfo from "@react-native-community/netinfo";
import { tr } from "@/utils/tr";
import { ApiError, authedJson, authedStream } from "@/services/http";
import { READ_TOOL_NAMES, runDeviceTool } from "@/services/deviceTools";
import { ACTION_TOOL_NAMES, executeAction, isActionName, parseAction, readRequest, type ActionRequest } from "@/services/assistantActions";
import { getGoogleStatus, isGoogleTool } from "@/services/assistantGoogle";
import { grantPermission, hasPermission } from "@/services/assistantPermissions";

export type AssistantMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  failed?: boolean;
};

type ChatResponse =
  | { reply: string }
  | { turnId: string; pending: { id: string; name: string; arguments?: string }[] };

const MAX_ROUNDS = 10;
const signInMessage = () => tr("Sign in to use the AI Assistant.");

export const newMessageId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

// The agent runs on the 9tel server and keeps the conversation and its notes
// there, so the app only sends the new message and loads history on open.
export async function loadHistory(): Promise<{ messages: AssistantMessage[]; summary: string }> {
  const data = await authedJson<{ messages: AssistantMessage[]; summary?: string }>("/api/v1/assistant/history", {
    signInMessage: signInMessage(),
  });
  return { messages: data.messages ?? [], summary: typeof data.summary === "string" ? data.summary : "" };
}

// ---- several chats ----------------------------------------------------------
export type ChatInfo = { id: string; title: string; updatedAt: string; count: number; active: boolean };

export async function getChats(): Promise<ChatInfo[]> {
  const data = await authedJson<{ conversations: ChatInfo[] }>("/api/v1/assistant/conversations", { signInMessage: signInMessage() });
  return data.conversations ?? [];
}
/** Starts a blank chat. The current one stays in the list. */
export async function startNewChat(): Promise<void> {
  await authedJson("/api/v1/assistant/conversations/new", { method: "POST" });
}
export async function openChat(id: string): Promise<void> {
  await authedJson(`/api/v1/assistant/conversations/switch?id=${encodeURIComponent(id)}`, { method: "POST" });
}
export async function deleteChat(id: string): Promise<void> {
  await authedJson(`/api/v1/assistant/conversations?id=${encodeURIComponent(id)}`, { method: "DELETE" });
}

// ---- daily usage ------------------------------------------------------------
export type Usage = { used: number; limit: number; resetsAt: string };
export async function getUsage(): Promise<Usage> {
  const data = await authedJson<Usage>("/api/v1/assistant/usage", { signInMessage: signInMessage() });
  return { used: data.used ?? 0, limit: data.limit ?? 0, resetsAt: data.resetsAt ?? "" };
}

/** True when the phone has no internet connection at all (unknown counts as online). */
export async function isOffline(): Promise<boolean> {
  try {
    const state = await NetInfo.fetch();
    return state.isConnected === false || state.isInternetReachable === false;
  } catch {
    return false;
  }
}

/**
 * One clear sentence for what went wrong, so people know whether to wait,
 * check their connection, or come back tomorrow.
 */
export function friendlyError(e: unknown): string {
  const err = e as { message?: string; status?: number; code?: string };
  if (err?.code === "OFFLINE") return err.message || tr("You\u2019re offline. Connect to the internet and try again.");
  if (err?.code === "DAILY_LIMIT") return err.message || tr("You\u2019ve reached today\u2019s message limit. It resets at midnight UTC.");
  if (err?.code === "RATE_LIMIT" || err?.status === 429) return tr("You\u2019re sending messages too fast. Wait a minute, then try again.");
  if (err?.status === 504) return tr("Aboki took too long to answer. Try again, or ask something shorter.");
  if (err?.status === 503) return tr("Aboki isn\u2019t available right now. Please try again later.");
  return err?.message || tr("Something went wrong. Please try again.");
}

export async function clearHistory(forgetNotes = false): Promise<void> {
  await authedJson(`/api/v1/assistant/history${forgetNotes ? "?notes=1" : ""}`, { method: "DELETE" });
}

function localTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

export type AiModel = { id: string; label: string };

const MODEL_KEY = "assistant.model.v1";

/** The models the server offers (empty when the assistant is unavailable). */
export async function getModels(): Promise<{ models: AiModel[]; default: string }> {
  const data = await authedJson<{ models: AiModel[]; default: string }>("/api/v1/assistant/models", {
    signInMessage: signInMessage(),
  });
  return { models: data.models ?? [], default: data.default ?? "" };
}

export async function getSelectedModel(): Promise<string> {
  try {
    return (await AsyncStorage.getItem(MODEL_KEY)) || "";
  } catch {
    return "";
  }
}

export async function setSelectedModel(id: string): Promise<void> {
  try {
    await AsyncStorage.setItem(MODEL_KEY, id);
  } catch {}
}

export type AssistantUi = {
  /** The reply as written so far (the whole text each time). Cleared when Aboki starts using a tool. */
  onDelta?: (text: string) => void;
  /** Aborted when the user presses Stop. */
  signal?: AbortSignal;
  /** Reports progress, e.g. "Checking your phone…". */
  onStatus?: (text: string) => void;
  /**
   * Shows the action and asks the user. "always" remembers the answer for that
   * kind of action, so they are asked only once; "once" is not remembered.
   */
  confirm: (request: ActionRequest) => Promise<"always" | "once" | "deny">;
  /** Opens the call screen for a number (after the user approved). */
  openCall: (number: string) => void;
};

async function answer(call: { name: string; arguments?: string }, ui: AssistantUi): Promise<unknown> {
  const request = isActionName(call.name) ? parseAction(call.name, call.arguments ?? "{}") : readRequest(call.name);
  if (!request) return { approved: false, error: "invalid or unsupported request" };
  if (isGoogleTool(call.name)) {
    // No point asking permission for something that cannot work yet.
    const g = await getGoogleStatus().catch(() => null);
    if (!g?.available) return { error: "Gmail and Drive are not set up on this server." };
    if (!g.connected) return { error: "Google is not connected. Tell the user to connect Google from the chip icon at the top of this screen (AI model & permissions), then ask again." };
  }
  // Already allowed once for this kind of action: just do it. Choosing a folder
  // (category "picker") is never remembered; the phone's chooser is the consent.
  if (!(await hasPermission(request.category))) {
    ui.onStatus?.(tr("Waiting for your permission…"));
    const decision = await ui.confirm(request);
    if (decision === "deny") return { approved: false, note: "The user declined. Do not ask again for the same thing; offer another way." };
    if (decision === "always") await grantPermission(request.category);
  }
  ui.onStatus?.(tr("Working on it…"));
  if (!isActionName(call.name)) return runDeviceTool(call.name);
  return executeAction(request, ui.openCall);
}

const isAbort = (e: unknown) => (e as Error)?.name === "AbortError";
const stoppedText = (partial: string) => (partial.trim() ? `${partial.trim()}\n\n${tr("Stopped.")}` : tr("Stopped."));

/** One request to the server, read as a live stream. Resolves with the final answer. */
async function round(path: string, body: Record<string, unknown>, ui: AssistantUi, partial: { text: string }): Promise<ChatResponse> {
  let result: ChatResponse | null = null;
  let failure: { message: string; code?: string } | null = null;
  partial.text = "";
  await authedStream(
    path,
    { ...body, stream: true },
    ({ event, data }) => {
      if (event === "status") ui.onStatus?.(tr("Waking up Aboki… this can take up to a minute."));
      else if (event === "delta" && typeof data?.text === "string") {
        partial.text += data.text;
        ui.onDelta?.(partial.text);
      } else if (event === "tool") {
        partial.text = "";
        ui.onDelta?.("");
      } else if (event === "reply" && typeof data?.text === "string") result = { reply: data.text };
      else if (event === "pending" && data?.turnId && Array.isArray(data.pending)) result = { turnId: data.turnId, pending: data.pending };
      else if (event === "error") failure = { message: typeof data?.message === "string" ? data.message : tr("The assistant could not answer right now. Please try again."), code: typeof data?.code === "string" ? data.code : undefined };
    },
    { signal: ui.signal, signInMessage: signInMessage() }
  );
  if (failure) throw new ApiError((failure as { message: string }).message, undefined, (failure as { code?: string }).code);
  if (!result) throw new Error(tr("The assistant returned an empty answer."));
  return result;
}

/**
 * Sends a message. The answer streams in as it is written. When the assistant
 * needs facts about this phone, or wants to do something for the user, it asks:
 * the user is asked once per kind of action, the phone runs it, and the results
 * go back until it replies. Stop (ui.signal) ends everything cleanly and the
 * server keeps the exchange, so the screen and the saved chat match.
 */
export async function askAssistant(message: string, ui: AssistantUi): Promise<string> {
  const partial = { text: "" };
  let turnId = "";
  if (await isOffline()) throw new ApiError(tr("You\u2019re offline. Connect to the internet and try again. Your message is kept."), undefined, "OFFLINE");
  try {
    const model = (await getSelectedModel()) || undefined;
    let response = await round(
      "/api/v1/assistant/chat",
      { message, deviceTools: [...READ_TOOL_NAMES, ...ACTION_TOOL_NAMES], timezone: localTimeZone(), model },
      ui,
      partial
    );
    for (let i = 0; i < MAX_ROUNDS && "pending" in response; i += 1) {
      turnId = response.turnId;
      ui.onStatus?.(tr("Working on it…"));
      const results = [];
      // Sequential: an approval dialog must never stack on another.
      for (const call of response.pending) {
        if (ui.signal?.aborted) break;
        results.push({ id: call.id, output: await answer(call, ui) });
      }
      if (ui.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      const resume = turnId;
      turnId = ""; // the server takes the turn over now; a Stop from here is handled there
      response = await round("/api/v1/assistant/continue", { turnId: resume, results }, ui, partial);
    }
    if (!("reply" in response) || !response.reply) throw new Error(tr("The assistant returned an empty answer."));
    return response.reply;
  } catch (e) {
    if (isAbort(e)) {
      // Stopped while a permission card / phone action was pending: tell the server so it can close the turn.
      if (turnId) await authedJson("/api/v1/assistant/continue", { method: "POST", body: { turnId, cancel: true } }).catch(() => {});
      return stoppedText(partial.text);
    }
    if (e instanceof ApiError && e.status === 503) throw new Error(tr("The AI Assistant is not available right now."));
    throw e;
  }
}

/** Removes the last exchange on the server and returns what the user had written. */
export async function undoLast(): Promise<string> {
  const data = await authedJson<{ text: string }>("/api/v1/assistant/history/undo", { method: "POST", signInMessage: signInMessage() });
  return data.text;
}

/** What Aboki remembers about the user (notes it saved), and removing them. */
export async function getMemory(): Promise<string[]> {
  const data = await authedJson<{ notes: string[] }>("/api/v1/assistant/memory", { signInMessage: signInMessage() });
  return data.notes ?? [];
}

export async function forgetNote(index: number, text: string): Promise<void> {
  await authedJson(`/api/v1/assistant/memory?index=${index}&text=${encodeURIComponent(text)}`, { method: "DELETE" });
}

export async function forgetAllNotes(): Promise<void> {
  await authedJson("/api/v1/assistant/memory?all=1", { method: "DELETE" });
}
