import AsyncStorage from "@react-native-async-storage/async-storage";
import { tr } from "@/utils/tr";
import { hasPermission } from "@/services/assistantPermissions";
import { runDeviceTool } from "@/services/deviceTools";
import { calendarEvents } from "@/services/assistantConnected";

// Proactive suggestions: small chips Aboki shows by itself on the assistant
// screen. They are worked out ON THIS PHONE, only from things the user has
// already allowed (so nothing prompts by surprise), and nothing is sent to the
// server until the user taps one. A tap just sends the chip's text as a normal
// message, so every action still goes through the usual permission card.

export type Suggestion = { id: string; text: string; prompt: string; urgent: boolean };

export type Facts = {
  storage?: { freeGb: number; usedPercent: number | null } | null;
  battery?: { levelPercent: number | null; state: string } | null;
  eventsToday?: number | null; // events starting in the next 24 hours
  canOrganizeFiles?: boolean;
};

const DAY = 86400000;
const MAX_SHOWN = 3;
const ENABLED_KEY = "assistant.suggestions.enabled.v1";
const DISMISSED_KEY = "assistant.suggestions.dismissed.v1";

/** Pure: which suggestions apply to these facts (urgent first). */
export function buildSuggestions(f: Facts, now: Date = new Date()): Suggestion[] {
  const out: Suggestion[] = [];
  const day = now.toISOString().slice(0, 10);
  if (f.storage && ((f.storage.usedPercent ?? 0) >= 90 || f.storage.freeGb < 2)) {
    out.push({
      id: "storage-low",
      urgent: true,
      text: tr("Your phone storage is almost full"),
      prompt: tr("My phone storage is almost full. Check how much space is left and help me find what is taking it up."),
    });
  }
  if (f.battery && f.battery.levelPercent !== null && f.battery.levelPercent >= 0 && f.battery.levelPercent <= 20 && !/charging|full/.test(f.battery.state)) {
    out.push({
      id: "battery-low",
      urgent: true,
      text: tr("Battery is low"),
      prompt: tr("My battery is low. Check it and tell me what I can do to make it last."),
    });
  }
  if (f.eventsToday && f.eventsToday > 0) {
    out.push({
      id: `events-${day}`,
      urgent: true,
      text: tr("You have events coming up"),
      prompt: tr("What is on my calendar for the next 24 hours? Tell me if anything clashes and what I should prepare."),
    });
  }
  out.push({ id: "plan-day", urgent: false, text: tr("Plan my day"), prompt: tr("Help me plan my day. Ask me what I need to get done, then make a simple schedule.") });
  if (f.canOrganizeFiles) {
    out.push({ id: "tidy-files", urgent: false, text: tr("Tidy my files"), prompt: tr("Scan the folders I shared with you and suggest how to organize them. Do not change anything until I agree.") });
  }
  out.push({ id: "daily-reminder", urgent: false, text: tr("Set a daily reminder"), prompt: tr("Set a daily reminder for me. Ask me what it should say and at what time.") });
  return out;
}

type Dismissed = Record<string, number>;

async function readJson<T>(key: string, fallback: T): Promise<T> {
  try {
    const raw = await AsyncStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export const suggestionsEnabled = async () => (await readJson<boolean>(ENABLED_KEY, true)) !== false;

export async function setSuggestionsEnabled(on: boolean) {
  try {
    await AsyncStorage.setItem(ENABLED_KEY, JSON.stringify(on));
  } catch {}
}

/** Hides a chip for a while: a day for alerts, two weeks for the general ones. */
export async function dismissSuggestion(s: Suggestion, now = Date.now()) {
  const map = await readJson<Dismissed>(DISMISSED_KEY, {});
  map[s.id] = now + (s.urgent ? DAY : 14 * DAY);
  for (const k of Object.keys(map)) if (map[k] < now) delete map[k];
  try {
    await AsyncStorage.setItem(DISMISSED_KEY, JSON.stringify(map));
  } catch {}
}

export function filterDismissed(list: Suggestion[], map: Dismissed, now = Date.now()) {
  return list.filter((s) => !(map[s.id] > now));
}

/** Collects facts from allowed sources only, then returns up to three chips. */
export async function loadSuggestions(): Promise<Suggestion[]> {
  if (!(await suggestionsEnabled())) return [];
  const facts: Facts = {};
  const [phone, calendar, files] = await Promise.all([hasPermission("phone_info"), hasPermission("calendar_read"), hasPermission("files_read")]);
  if (phone) {
    facts.storage = (await runDeviceTool("storage_status").catch(() => null)) as Facts["storage"];
    facts.battery = (await runDeviceTool("battery_status").catch(() => null)) as Facts["battery"];
  }
  if (calendar) {
    const r = (await calendarEvents(1, 0).catch(() => null)) as { events?: { start: string }[] } | null;
    const limit = Date.now() + DAY;
    facts.eventsToday = r?.events ? r.events.filter((e) => new Date(e.start).getTime() >= Date.now() - 3600000 && new Date(e.start).getTime() <= limit).length : null;
  }
  facts.canOrganizeFiles = files;
  const map = await readJson<Dismissed>(DISMISSED_KEY, {});
  return filterDismissed(buildSuggestions(facts), map).slice(0, MAX_SHOWN);
}
