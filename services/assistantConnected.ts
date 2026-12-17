import { Platform } from "react-native";
import * as Calendar from "expo-calendar";
import * as Contacts from "expo-contacts";

// Aboki AI's connection to the phone's own calendar and contacts. Everything
// runs on this phone, behind the system permission prompt; no account sign-in
// is used and nothing is stored by the server. Results are small summaries.

const DAY = 86400000;
const MAX_EVENTS = 40;

export type Outcome = { error: string } | Record<string, unknown>;

async function calendarIds(writable: boolean): Promise<Calendar.Calendar[] | { error: string }> {
  const perm = await Calendar.requestCalendarPermissionsAsync();
  if (!perm.granted) return { error: "The user did not allow calendar access in the phone's settings." };
  const all = await Calendar.getCalendarsAsync(Calendar.EntityTypes.EVENT);
  return writable ? all.filter((c) => c.allowsModifications) : all;
}

export async function calendarEvents(daysAhead: number, daysBack: number): Promise<Outcome> {
  const cals = await calendarIds(false);
  if (!Array.isArray(cals)) return cals;
  if (cals.length === 0) return { events: [], note: "No calendars on this phone." };
  const now = Date.now();
  const events = await Calendar.getEventsAsync(cals.map((c) => c.id), new Date(now - daysBack * DAY), new Date(now + (daysAhead + 1) * DAY));
  events.sort((a, b) => new Date(a.startDate).getTime() - new Date(b.startDate).getTime());
  const names = new Map(cals.map((c) => [c.id, c.title]));
  return {
    count: events.length,
    truncated: events.length > MAX_EVENTS,
    events: events.slice(0, MAX_EVENTS).map((e) => ({
      title: String(e.title ?? "").slice(0, 120),
      start: new Date(e.startDate).toISOString(),
      end: new Date(e.endDate).toISOString(),
      all_day: !!e.allDay,
      location: e.location ? String(e.location).slice(0, 120) : undefined,
      calendar: names.get(e.calendarId),
    })),
  };
}

export type NewEvent = { title: string; start: string; duration_minutes: number; location?: string; notes?: string };

/** A local "YYYY-MM-DDTHH:MM" is read as this phone's local time. */
export const parseStart = (s: string): Date | null => {
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
};

export async function addCalendarEvent(e: NewEvent): Promise<Outcome> {
  const start = parseStart(e.start);
  if (!start) return { error: "invalid start time" };
  const cals = await calendarIds(true);
  if (!Array.isArray(cals)) return cals;
  let id: string | undefined;
  if (Platform.OS === "ios") {
    try { id = (await Calendar.getDefaultCalendarAsync()).id; } catch {}
  }
  id = id ?? cals.find((c) => (c as any).isPrimary)?.id ?? cals[0]?.id;
  if (!id) return { error: "There is no calendar on this phone that can be edited." };
  await Calendar.createEventAsync(id, {
    title: e.title,
    startDate: start,
    endDate: new Date(start.getTime() + e.duration_minutes * 60000),
    location: e.location || undefined,
    notes: e.notes || undefined,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  return { approved: true, done: true, result: `event "${e.title}" added to the calendar` };
}

export async function searchContacts(query: string): Promise<Outcome> {
  const perm = await Contacts.requestPermissionsAsync();
  if (!perm.granted) return { error: "The user did not allow contacts access in the phone's settings." };
  const { data } = await Contacts.getContactsAsync({ name: query, fields: [Contacts.Fields.PhoneNumbers], pageSize: 5 });
  return {
    matches: data.slice(0, 5).map((c) => ({
      name: String(c.name ?? "").slice(0, 80),
      numbers: (c.phoneNumbers ?? []).slice(0, 3).map((n) => String(n.number ?? "").slice(0, 32)),
    })),
  };
}
