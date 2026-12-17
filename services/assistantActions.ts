import { tr } from "@/utils/tr";
import { cleanNumber, E164, sendMessage } from "@/services/messages";
import { blockNumber } from "@/services/blocked";
import {
  canRead,
  canWrite,
  canShareFolders,
  cleanGrantPath,
  cleanLocation,
  cleanPath,
  copyAt,
  deleteAt,
  mkdirAt,
  listDir,
  listLocations,
  MAX_FILE_CHARS,
  PRIVATE,
  readFileAt,
  requestAccess,
  scanDir,
  writeFileAt,
} from "@/services/assistantStorage";
import { addCalendarEvent, calendarEvents, parseStart, searchContacts } from "@/services/assistantConnected";
import { GOOGLE_TOOL_NAMES, runGoogleTool, type GoogleToolName } from "@/services/assistantGoogle";
import { READ_TOOL_NAMES, type DeviceToolName } from "@/services/deviceTools";
import { categoryOf, type PermissionCategory } from "@/services/assistantPermissions";

// Things Aboki AI can DO for the user. The server cannot run them: it only asks.
// The app checks every request again here, asks the user for permission once
// per kind of action (assistantPermissions.ts) and then runs it on the phone.

export const ACTION_TOOL_NAMES = [
  "send_sms",
  "start_call",
  "block_number",
  "storage_locations",
  "storage_request_access",
  "storage_list",
  "storage_scan",
  "storage_read",
  "storage_write",
  "storage_delete",
  "storage_mkdir",
  "storage_copy",
  "storage_move",
  "calendar_events",
  "calendar_add_event",
  "contacts_search",
  ...GOOGLE_TOOL_NAMES,
] as const;
export type ActionName = (typeof ACTION_TOOL_NAMES)[number];

export type ActionRequest = {
  name: ActionName | ReadToolName;
  /** The kind of permission this needs; remembered once the user allows it. */
  category: PermissionCategory;
  title: string;
  /** Exactly what will happen, shown to the user before they approve. */
  lines: string[];
  approveLabel: string;
  args: {
    to?: string;
    body?: string;
    number?: string;
    path?: string;
    content?: string;
    mode?: "overwrite" | "append";
    location?: string;
    dir?: string;
    reason?: string;
    from?: string;
    days_ahead?: number;
    days_back?: number;
    title?: string;
    start?: string;
    duration_minutes?: number;
    location?: string;
    notes?: string;
    query?: string;
    id?: string;
    subject?: string;
    max_results?: number;
  };
};

type ReadToolName = DeviceToolName;

export const isActionName = (name: string): name is ActionName => (ACTION_TOOL_NAMES as readonly string[]).includes(name);

const MAX_SMS = 1000;

type Draft = Omit<ActionRequest, "category">;

/** Returns the request to show, or null when the arguments are not acceptable. */
export function parseAction(name: string, rawArgs: string): ActionRequest | null {
  if (!isActionName(name)) return null;
  const draft = parseDraft(name, rawArgs);
  const category = categoryOf(name);
  return draft && category ? { ...draft, category } : null;
}

const READ_LINES: Record<ReadToolName, string> = {
  device_info: "model, Android/iOS version, screen, language and time zone",
  network_status: "whether you are on Wi-Fi or mobile data, and whether the internet is reachable",
  battery_status: "battery level, charging state and low-power mode",
  storage_status: "free and total storage space",
  app_status: "whether the app is open and whether notifications are allowed",
};

/** The request shown before the assistant reads facts about this phone. */
export function readRequest(name: string): ActionRequest | null {
  if (!(READ_TOOL_NAMES as readonly string[]).includes(name)) return null;
  const tool = name as ReadToolName;
  return {
    name: tool,
    category: "phone_info",
    title: tr("Let Aboki check your phone?"),
    lines: [tr("It will see: {{what}}.", { what: tr(READ_LINES[tool]) }), tr("It cannot see your contacts, messages or location.")],
    approveLabel: tr("Allow"),
    args: {},
  };
}

function parseDraft(name: ActionName, rawArgs: string): Draft | null {
  let args: any;
  try {
    args = JSON.parse(rawArgs || "{}");
  } catch {
    return null;
  }
  if (!args || typeof args !== "object") return null;

  if (name === "send_sms") {
    const to = cleanNumber(String(args.to ?? ""));
    const body = String(args.body ?? "").trim();
    if (!E164.test(to) || !body || body.length > MAX_SMS) return null;
    return {
      name,
      title: tr("Send this text message?"),
      lines: [tr("To: {{to}}", { to }), `“${body}”`],
      approveLabel: tr("Send"),
      args: { to, body },
    };
  }
  if (name === "start_call") {
    const to = cleanNumber(String(args.to ?? ""));
    if (!E164.test(to)) return null;
    return { name, title: tr("Start this call?"), lines: [tr("Call {{to}}", { to })], approveLabel: tr("Call"), args: { to } };
  }
  if (name.startsWith("storage_")) return parseStorage(name, args);
  if (name === "calendar_events") {
    const ahead = args.days_ahead === undefined ? 7 : Number(args.days_ahead);
    const back = args.days_back === undefined ? 0 : Number(args.days_back);
    if (!Number.isInteger(ahead) || !Number.isInteger(back) || ahead < 0 || ahead > 60 || back < 0 || back > 30) return null;
    return {
      name,
      title: tr("Let Aboki look at your calendar?"),
      lines: [tr("It will read event titles, times and places for the next {{days}} days.", { days: ahead })],
      approveLabel: tr("Allow"),
      args: { days_ahead: ahead, days_back: back },
    };
  }
  if (name === "calendar_add_event") {
    const title = String(args.title ?? "").trim();
    const start = String(args.start ?? "").trim();
    const duration = args.duration_minutes === undefined ? 60 : Number(args.duration_minutes);
    const when = parseStart(start);
    if (!title || title.length > 120 || !when || !Number.isInteger(duration) || duration < 5 || duration > 1440) return null;
    const location = String(args.location ?? "").trim().slice(0, 120);
    const notes = String(args.notes ?? "").trim().slice(0, 500);
    return {
      name,
      title: tr("Add this to your calendar?"),
      lines: [title, when.toLocaleString(), tr("{{minutes}} minutes", { minutes: duration }), ...(location ? [location] : [])],
      approveLabel: tr("Add"),
      args: { title, start, duration_minutes: duration, location, notes },
    };
  }
  if (name === "gmail_search" || name === "drive_search") {
    const query = String(args.query ?? "").trim();
    const max = args.max_results === undefined ? 5 : Number(args.max_results);
    if (!query || query.length > (name === "gmail_search" ? 200 : 100) || !Number.isInteger(max) || max < 1 || max > 10) return null;
    const mail = name === "gmail_search";
    return {
      name,
      title: mail ? tr("Let Aboki search your Gmail?") : tr("Let Aboki search your Google Drive?"),
      lines: [tr("Search for “{{query}}”.", { query }), mail ? tr("Sender, subject, date and a short snippet of up to {{max}} emails are shared with Aboki (and the AI service it uses).", { max }) : tr("Names of up to {{max}} files are shared with Aboki.", { max })],
      approveLabel: tr("Allow"),
      args: { query, max_results: max },
    };
  }
  if (name === "gmail_read" || name === "drive_read") {
    const id = String(args.id ?? "");
    if (!/^[A-Za-z0-9_-]{6,128}$/.test(id)) return null;
    const mail = name === "gmail_read";
    return {
      name,
      title: mail ? tr("Let Aboki read an email?") : tr("Let Aboki read a Drive file?"),
      lines: [mail ? tr("The text of one email you found will be shared with Aboki (and the AI service it uses).") : tr("The text of one file you found will be shared with Aboki (and the AI service it uses).")],
      approveLabel: tr("Allow"),
      args: { id },
    };
  }
  if (name === "gmail_draft") {
    const to = String(args.to ?? "").trim();
    const subject = String(args.subject ?? "").trim();
    const body = String(args.body ?? "").trim();
    if (!/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(to) || !subject || subject.length > 200 || /[\r\n]/.test(subject) || !body || body.length > 5000) return null;
    return {
      name,
      title: tr("Save this email as a draft?"),
      lines: [tr("To: {{to}}", { to }), tr("Subject: {{subject}}", { subject }), `“${body.length > 300 ? body.slice(0, 300) + "…" : body}”`, tr("It is saved in Gmail as a draft. It is not sent.")],
      approveLabel: tr("Save draft"),
      args: { to, subject, body },
    };
  }
  if (name === "contacts_search") {
    const query = String(args.query ?? "").trim();
    if (query.length < 2 || query.length > 60) return null;
    return {
      name,
      title: tr("Let Aboki look up a contact?"),
      lines: [tr("Search for “{{query}}”.", { query }), tr("Only the name and phone number of up to 5 matches are shared.")],
      approveLabel: tr("Allow"),
      args: { query },
    };
  }
  const number = cleanNumber(String(args.number ?? ""));
  if (!E164.test(number)) return null;
  return {
    name,
    title: tr("Block this number?"),
    lines: [tr("{{number}} will no longer be able to reach you.", { number })],
    approveLabel: tr("Block"),
    args: { number },
  };
}

const where = (location: string) => (location === PRIVATE ? tr("the assistant's private folder") : tr("the shared folder “{{name}}”", { name: location }));

function parseStorage(name: ActionName, args: any): Draft | null {
  const location = cleanLocation(args.location);
  if (!location) return null;
  const at = location === PRIVATE ? {} : { location };

  if (name === "storage_locations") {
    return { name, title: tr("Let Aboki see your shared folders?"), lines: [tr("It will see the names of the folders you have shared with it.")], approveLabel: tr("Allow"), args: {} };
  }
  if (name === "storage_request_access") {
    const reason = String(args.reason ?? "").trim().slice(0, 200);
    if (!reason) return null;
    const android = canShareFolders();
    return {
      name,
      title: android ? tr("Share a folder with Aboki?") : tr("Share files with Aboki?"),
      lines: [
        reason,
        android
          ? tr("Your phone will open its folder chooser. The assistant can only reach the one folder you pick, and you can remove it anytime in the AI model & permissions sheet.")
          : tr("Your phone will open its file chooser. Copies of the files you pick go into the assistant's folder; the originals are not touched."),
      ],
      approveLabel: android ? tr("Choose folder") : tr("Choose files"),
      args: { reason },
    };
  }
  if (name === "storage_list" || name === "storage_scan") {
    const dir = cleanGrantPath(String(args.dir ?? ""), true);
    if (dir === null) return null;
    const scan = name === "storage_scan";
    return {
      name,
      title: scan ? tr("Let Aboki analyze this location?") : tr("Let Aboki list this location?"),
      lines: [
        tr("Location: {{where}}{{dir}}", { where: where(location), dir: dir ? ` / ${dir}` : "" }),
        scan
          ? tr("It gets a summary: sizes and counts by file type, plus the names of the largest and oldest files. File contents are not read.")
          : tr("It will see the names and sizes of what is inside."),
      ],
      approveLabel: tr("Allow"),
      args: { ...at, ...(dir ? { dir } : {}) },
    };
  }
  if (name === "storage_read") {
    const path = location === PRIVATE ? cleanPath(String(args.path ?? "")) : cleanGrantPath(String(args.path ?? ""), false);
    if (!path || !canRead(path)) return null;
    return {
      name,
      title: tr("Let Aboki read this file?"),
      lines: [tr("File: {{path}} in {{where}}", { path, where: where(location) }), tr("Its text will be shared with Aboki (and the AI service it uses).")],
      approveLabel: tr("Allow"),
      args: { ...at, path },
    };
  }
  if (name === "storage_delete") {
    const path = location === PRIVATE ? cleanPath(String(args.path ?? "")) : cleanGrantPath(String(args.path ?? ""), false);
    if (!path) return null;
    return {
      name,
      title: tr("Delete this file?"),
      lines: [tr("File: {{path}} in {{where}}", { path, where: where(location) }), tr("This cannot be undone.")],
      approveLabel: tr("Delete"),
      args: { ...at, path },
    };
  }
  if (name === "storage_mkdir") {
    const path = cleanGrantPath(String(args.path ?? ""), false);
    if (!path || (location === PRIVATE && path.split("/").length > 3)) return null;
    return {
      name,
      title: tr("Create this folder?"),
      lines: [tr("Folder: {{path}} in {{where}}", { path, where: where(location) })],
      approveLabel: tr("Create"),
      args: { ...at, path },
    };
  }
  if (name === "storage_copy" || name === "storage_move") {
    const clean = (v: unknown) => (location === PRIVATE ? cleanPath(String(v ?? "")) : cleanGrantPath(String(v ?? ""), false));
    const from = clean(args.from);
    const to = clean(args.to);
    if (!from || !to || from === to) return null;
    const move = name === "storage_move";
    return {
      name,
      title: move ? tr("Move this file?") : tr("Copy this file?"),
      lines: [tr("From: {{from}}", { from }), tr("To: {{to}}", { to }), tr("In {{where}}", { where: where(location) })],
      approveLabel: move ? tr("Move") : tr("Copy"),
      args: { ...at, from, to },
    };
  }
  // storage_write
  const path = location === PRIVATE ? cleanPath(String(args.path ?? "")) : cleanGrantPath(String(args.path ?? ""), false);
  const content = String(args.content ?? "");
  const mode = args.mode === "append" ? "append" : "overwrite";
  if (!path || !canWrite(path) || !content || content.length > MAX_FILE_CHARS) return null;
  const preview = content.length > 300 ? `${content.slice(0, 300)}…` : content;
  return {
    name,
    title: mode === "append" ? tr("Add to this file?") : tr("Save this file?"),
    lines: [
      tr("File: {{path}} in {{where}}", { path, where: where(location) }),
      mode === "append" ? tr("Adds {{count}} characters to the end:", { count: content.length }) : tr("Saves {{count}} characters (replaces the file if it exists):", { count: content.length }),
      `“${preview}”`,
    ],
    approveLabel: tr("Save"),
    args: { ...at, path, content, mode },
  };
}

/** Runs an approved action. Never throws: failures come back as { error }. */
export async function executeAction(request: ActionRequest, openCall: (number: string) => void): Promise<unknown> {
  try {
    if (request.name === "send_sms") {
      await sendMessage(request.args.to!, request.args.body!);
      return { approved: true, done: true, result: "text message sent" };
    }
    if (request.name === "block_number") {
      await blockNumber(request.args.number!);
      return { approved: true, done: true, result: "number blocked" };
    }
    if (request.name === "calendar_events") return calendarEvents(request.args.days_ahead ?? 7, request.args.days_back ?? 0);
    if (request.name === "calendar_add_event") {
      const a = request.args;
      return addCalendarEvent({ title: a.title!, start: a.start!, duration_minutes: a.duration_minutes!, location: a.location, notes: a.notes });
    }
    if ((GOOGLE_TOOL_NAMES as readonly string[]).includes(request.name)) {
      return runGoogleTool(request.name as GoogleToolName, request.args as Record<string, unknown>);
    }
    if (request.name === "contacts_search") return searchContacts(request.args.query!);
    const location = request.args.location ?? PRIVATE;
    if (request.name === "storage_locations") return { approved: true, done: true, ...(await listLocations()) };
    if (request.name === "storage_request_access") return requestAccess();
    if (request.name === "storage_list") return { approved: true, done: true, ...(await listDir(location, request.args.dir ?? "")) };
    if (request.name === "storage_scan") return { approved: true, done: true, ...(await scanDir(location, request.args.dir ?? "")) };
    if (request.name === "storage_read") return { approved: true, done: true, ...(await readFileAt(location, request.args.path!)) };
    if (request.name === "storage_write") {
      return { approved: true, done: true, ...(await writeFileAt(location, request.args.path!, request.args.content!, request.args.mode ?? "overwrite")) };
    }
    if (request.name === "storage_delete") return { approved: true, done: true, ...(await deleteAt(location, request.args.path!)) };
    if (request.name === "storage_mkdir") return { approved: true, done: true, ...(await mkdirAt(location, request.args.path!)) };
    if (request.name === "storage_copy" || request.name === "storage_move") {
      return { approved: true, done: true, ...(await copyAt(location, request.args.from!, request.args.to!, request.name === "storage_move")) };
    }
    if (request.name === "start_call") {
      openCall(request.args.to!);
      return { approved: true, done: true, result: "call screen opened; the user taps to start the call" };
    }
    return { approved: true, done: false, error: "unsupported action" };
  } catch (e) {
    return { approved: true, done: false, error: (e as Error).message || "the action failed" };
  }
}
