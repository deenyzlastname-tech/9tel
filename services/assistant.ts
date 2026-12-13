import { tr } from "@/utils/tr";
import { ApiError, authedJson } from "@/services/http";
import { DEVICE_TOOL_NAMES, runDeviceTool } from "@/services/deviceTools";

export type AssistantMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  failed?: boolean;
};

type ChatResponse =
  | { reply: string }
  | { turnId: string; pending: { id: string; name: string }[] };

const MAX_ROUNDS = 4;
const signInMessage = () => tr("Sign in to use the AI Assistant.");

export const newMessageId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

// The agent runs on the 9tel server and keeps the conversation and its notes
// there, so the app only sends the new message and loads history on open.
export async function loadHistory(): Promise<AssistantMessage[]> {
  const data = await authedJson<{ messages: AssistantMessage[] }>("/api/v1/assistant/history", {
    signInMessage: signInMessage(),
  });
  return data.messages ?? [];
}

export async function clearHistory(forgetNotes = false): Promise<void> {
  await authedJson(`/api/v1/assistant/history${forgetNotes ? "?notes=1" : ""}`, { method: "DELETE" });
}

/**
 * Sends a message. When the assistant needs facts about this phone it asks
 * for them; the answers are read locally and sent back until it replies.
 * `onStatus` reports what is happening (e.g. checking the device).
 */
export async function askAssistant(message: string, onStatus?: (text: string) => void): Promise<string> {
  try {
    let response = await authedJson<ChatResponse>("/api/v1/assistant/chat", {
      method: "POST",
      body: { message, deviceTools: [...DEVICE_TOOL_NAMES] },
      signInMessage: signInMessage(),
    });
    for (let round = 0; round < MAX_ROUNDS && "pending" in response; round += 1) {
      onStatus?.(tr("Checking your phone…"));
      const results = await Promise.all(
        response.pending.map(async (call) => ({ id: call.id, output: await runDeviceTool(call.name) }))
      );
      response = await authedJson<ChatResponse>("/api/v1/assistant/continue", {
        method: "POST",
        body: { turnId: response.turnId, results },
        signInMessage: signInMessage(),
      });
    }
    if (!("reply" in response) || !response.reply) throw new Error(tr("The assistant returned an empty answer."));
    return response.reply;
  } catch (e) {
    if (e instanceof ApiError && e.status === 503) throw new Error(tr("The AI Assistant is not available right now."));
    throw e;
  }
}
