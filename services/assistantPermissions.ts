import AsyncStorage from "@react-native-async-storage/async-storage";
import { tr } from "@/utils/tr";

// The assistant asks the user for permission ONCE per kind of action, and the
// answer is remembered on this phone until the user takes it back (Aboki AI >
// the chip icon > Permissions). "Just this once" is never remembered. Choosing a
// folder or files with the phone's own chooser is always a fresh user action.

export type PermissionCategory =
  | "phone_info"
  | "files_read"
  | "files_write"
  | "files_delete"
  | "messaging"
  | "calls"
  | "blocklist"
  | "calendar_read"
  | "calendar_write"
  | "contacts"
  | "gmail_read"
  | "gmail_draft"
  | "drive_read"
  | "picker";

const STORED: PermissionCategory[] = ["phone_info", "files_read", "files_write", "files_delete", "messaging", "calls", "blocklist", "calendar_read", "calendar_write", "contacts", "gmail_read", "gmail_draft", "drive_read"];
const KEY = "assistant.permissions.v1";

export const categoryLabel = (c: PermissionCategory): string => {
  switch (c) {
    case "phone_info": return tr("Phone information");
    case "files_read": return tr("Read files");
    case "files_write": return tr("Create and edit files");
    case "files_delete": return tr("Delete files");
    case "messaging": return tr("Send text messages");
    case "calls": return tr("Start calls");
    case "blocklist": return tr("Blacklist numbers");
    case "calendar_read": return tr("Read your calendar");
    case "calendar_write": return tr("Add calendar events");
    case "contacts": return tr("Look up contacts");
    case "gmail_read": return tr("Read your Gmail");
    case "gmail_draft": return tr("Save Gmail drafts");
    case "drive_read": return tr("Read your Google Drive");
    default: return tr("Choose folders");
  }
};

/** What the assistant will be able to do without asking again. */
export const categoryAbility = (c: PermissionCategory): string => {
  switch (c) {
    case "phone_info": return tr("check your phone's model, connection, battery, storage and app status");
    case "files_read": return tr("browse, scan and read files in the folders you share");
    case "files_write": return tr("create, edit, copy and move files in the folders you share");
    case "files_delete": return tr("delete files in the folders you share");
    case "messaging": return tr("send text messages from your 9tel number");
    case "calls": return tr("open the call screen to call a number");
    case "blocklist": return tr("add numbers to your blacklist");
    case "calendar_read": return tr("see your upcoming calendar events");
    case "calendar_write": return tr("add events to your calendar");
    case "contacts": return tr("look up a contact's phone number by name");
    case "gmail_read": return tr("search and read your emails");
    case "gmail_draft": return tr("save email drafts in Gmail (it never sends them)");
    case "drive_read": return tr("search and read your Google Drive files");
    default: return "";
  }
};

const TOOL_CATEGORY: Record<string, PermissionCategory> = {
  device_info: "phone_info",
  network_status: "phone_info",
  battery_status: "phone_info",
  storage_status: "phone_info",
  app_status: "phone_info",
  storage_locations: "files_read",
  storage_list: "files_read",
  storage_scan: "files_read",
  storage_read: "files_read",
  storage_write: "files_write",
  storage_mkdir: "files_write",
  storage_copy: "files_write",
  storage_move: "files_write",
  storage_delete: "files_delete",
  storage_request_access: "picker",
  send_sms: "messaging",
  start_call: "calls",
  block_number: "blocklist",
  calendar_events: "calendar_read",
  calendar_add_event: "calendar_write",
  contacts_search: "contacts",
  gmail_search: "gmail_read",
  gmail_read: "gmail_read",
  gmail_draft: "gmail_draft",
  drive_search: "drive_read",
  drive_read: "drive_read",
};

export const categoryOf = (tool: string): PermissionCategory | null => TOOL_CATEGORY[tool] ?? null;

export async function getPermissions(): Promise<PermissionCategory[]> {
  try {
    const parsed = JSON.parse((await AsyncStorage.getItem(KEY)) || "[]");
    return Array.isArray(parsed) ? parsed.filter((c): c is PermissionCategory => STORED.includes(c)) : [];
  } catch {
    return [];
  }
}

async function save(list: PermissionCategory[]) {
  try {
    await AsyncStorage.setItem(KEY, JSON.stringify(list));
  } catch {}
}

export const hasPermission = async (c: PermissionCategory) => STORED.includes(c) && (await getPermissions()).includes(c);

export async function grantPermission(c: PermissionCategory) {
  if (!STORED.includes(c)) return;
  const current = await getPermissions();
  if (!current.includes(c)) await save([...current, c]);
}

export async function revokePermission(c: PermissionCategory) {
  await save((await getPermissions()).filter((x) => x !== c));
}
