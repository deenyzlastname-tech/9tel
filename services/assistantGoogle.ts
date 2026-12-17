import * as WebBrowser from "expo-web-browser";
import { authedJson } from "@/services/http";
import { tr } from "@/utils/tr";

// Gmail and Google Drive for Aboki AI. The Google token lives on the 9tel
// server (encrypted); the app only asks the server to run a tool, after the
// user has allowed that kind of action.

export type GoogleStatus = { available: boolean; connected: boolean; email: string; gmail: boolean; drafts: boolean; drive: boolean };

const signInMessage = () => tr("Sign in to use the AI Assistant.");

export const GOOGLE_TOOL_NAMES = ["gmail_search", "gmail_read", "gmail_draft", "drive_search", "drive_read"] as const;
export type GoogleToolName = (typeof GOOGLE_TOOL_NAMES)[number];
export const isGoogleTool = (name: string): name is GoogleToolName => (GOOGLE_TOOL_NAMES as readonly string[]).includes(name);

export const getGoogleStatus = () => authedJson<GoogleStatus>("/api/v1/assistant/google/status", { signInMessage: signInMessage() });

/** Opens Google's sign-in page in the browser. Resolves when the user comes back. */
export async function connectGoogle(): Promise<void> {
  const { url } = await authedJson<{ url: string }>("/api/v1/assistant/google/connect", { method: "POST", signInMessage: signInMessage() });
  await WebBrowser.openBrowserAsync(url);
}

export const disconnectGoogle = () => authedJson("/api/v1/assistant/google/disconnect", { method: "POST", signInMessage: signInMessage() });

export async function runGoogleTool(name: GoogleToolName, args: Record<string, unknown>): Promise<unknown> {
  const data = await authedJson<{ output: unknown }>("/api/v1/assistant/google/run", {
    method: "POST",
    body: { name, arguments: args },
    signInMessage: signInMessage(),
  });
  return data.output;
}
