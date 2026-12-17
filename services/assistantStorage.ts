import { Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system";
import * as DocumentPicker from "expo-document-picker";
import { authedJson } from "@/services/http";
import { tr } from "@/utils/tr";

// Phone storage the AI Assistant may use, always under the user's control:
//  - "private": the assistant's own folder inside the app sandbox (always there)
//  - shared folders: Android only. The user picks a folder in the phone's own
//    system chooser (Storage Access Framework); the assistant can reach that
//    folder and nothing else. iPhone has no equivalent, so there the user
//    picks individual files, which are copied into the private folder.
// Every operation is approved by the user first (assistantActions.ts), and
// all paths are validated here again, whatever the server asked for.

export const MAX_FILE_CHARS = 20000;
export const PRIVATE = "private";
const MAX_FILES = 100;
const MAX_TOTAL_BYTES = 5 * 1024 * 1024;
const MAX_GRANTS = 5;
const SCAN_MAX_ENTRIES = 5000;
const SCAN_MAX_DEPTH = 8;
const SCAN_MAX_MS = 20000;
const LIST_MAX = 200;
const GRANTS_KEY = "assistant.grants.v1";

const WRITE_EXT = [".txt", ".md", ".json", ".csv"];
const READ_EXT = [...WRITE_EXT, ".log", ".xml", ".html", ".htm", ".yml", ".yaml", ".ini", ".tsv", ".js", ".ts", ".py"];

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,59}$/;
const GRANT_SEGMENT = /^[^/\\\0<>:*?"|]{1,100}$/;
const LOCATION = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/;

const extOf = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot).toLowerCase();
};

// ---------------------------------------------------------------- validation

/** Private-folder path: strict (3 levels, plain names, text extensions). */
export function cleanPath(input: string): string | null {
  const value = String(input ?? "").trim();
  if (!value || value.length > 120 || value.includes("\\") || value.includes("\0") || value.startsWith("/")) return null;
  const parts = value.split("/");
  if (parts.length > 3) return null;
  for (const part of parts) if (part === "." || part === ".." || !SEGMENT.test(part) || part.endsWith(".")) return null;
  return WRITE_EXT.includes(extOf(parts[parts.length - 1])) ? parts.join("/") : null;
}

/** Path inside a shared folder (or a sub-folder of the private one). */
export function cleanGrantPath(input: string, dirOk: boolean): string | null {
  const value = String(input ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (!value) return dirOk ? "" : null;
  if (value.length > 400 || value.includes("\\") || value.includes("\0")) return null;
  const parts = value.split("/");
  if (parts.length > SCAN_MAX_DEPTH) return null;
  for (const part of parts) if (part === "." || part === ".." || !GRANT_SEGMENT.test(part)) return null;
  return parts.join("/");
}

export function cleanLocation(input: unknown): string | null {
  const value = String(input ?? "").trim();
  if (!value || value.toLowerCase() === PRIVATE) return PRIVATE;
  return LOCATION.test(value) ? value : null;
}

export const canRead = (path: string) => READ_EXT.includes(extOf(path));
export const canWrite = (path: string) => WRITE_EXT.includes(extOf(path));

// -------------------------------------------------------------------- grants

export type Grant = { name: string; uri: string };

export async function getGrants(): Promise<Grant[]> {
  try {
    const parsed = JSON.parse((await AsyncStorage.getItem(GRANTS_KEY)) || "[]");
    return Array.isArray(parsed) ? parsed.filter((g) => g && typeof g.name === "string" && typeof g.uri === "string") : [];
  } catch {
    return [];
  }
}

async function saveGrants(grants: Grant[]) {
  try {
    await AsyncStorage.setItem(GRANTS_KEY, JSON.stringify(grants));
  } catch {}
}

export async function removeGrant(name: string): Promise<void> {
  await saveGrants((await getGrants()).filter((g) => g.name !== name));
}

const decodeSafe = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** "…/tree/primary%3ADownload%2FReports" -> "Reports" */
export function nameFromUri(uri: string): string {
  const tail = decodeSafe(uri.split("/").pop() || "");
  const last = tail.split(/[:/]/).filter(Boolean).pop() || "Folder";
  return last.replace(/[^A-Za-z0-9 ._-]/g, "").slice(0, 40) || "Folder";
}

// ------------------------------------------------------------- file adapters

type Node = { name: string; uri: string; isDir: boolean; bytes: number; modified?: number };

type Volume = {
  root: string;
  children(dirUri: string): Promise<Node[]>;
  /** Resolves "a/b/c" from the root to a node, or null. */
  find(rel: string): Promise<Node | null>;
  read(uri: string): Promise<string>;
  write(uri: string, text: string): Promise<void>;
  /** Creates a new file (and missing folders) and returns its uri. */
  create(rel: string, text: string): Promise<string>;
  /** Creates a folder path (and parents) and returns the folder uri. */
  mkdirp(rel: string): Promise<string>;
};

const SAF: any = (FileSystem as any).StorageAccessFramework;

async function statNode(uri: string, name: string): Promise<Node> {
  const info: any = await FileSystem.getInfoAsync(uri, { size: true });
  return {
    name,
    uri,
    isDir: Boolean(info.isDirectory),
    bytes: info.size ?? 0,
    modified: typeof info.modificationTime === "number" ? info.modificationTime : undefined,
  };
}

function makeVolume(root: string, listChildren: (dir: string) => Promise<string[]>, nameOf: (uri: string) => string, creator: (parent: string, name: string) => Promise<string>, mkdir: (parent: string, name: string) => Promise<string>): Volume {
  const children = async (dir: string) => {
    const out: Node[] = [];
    for (const child of await listChildren(dir)) out.push(await statNode(child, nameOf(child)));
    return out;
  };
  return {
    root,
    children,
    async find(rel) {
      let dir = root;
      const parts = rel.split("/").filter(Boolean);
      let node: Node | null = null;
      for (const part of parts) {
        node = (await children(dir)).find((n) => n.name === part) ?? null;
        if (!node) return null;
        dir = node.uri;
      }
      return node;
    },
    read: (uri) => FileSystem.readAsStringAsync(uri),
    write: (uri, text) => FileSystem.writeAsStringAsync(uri, text),
    async mkdirp(rel) {
      let dir = root;
      for (const part of rel.split("/").filter(Boolean)) {
        const found = (await children(dir)).find((n) => n.name === part);
        if (found && !found.isDir) throw new Error(`"${part}" is a file, not a folder`);
        dir = found ? found.uri : await mkdir(dir, part);
      }
      return dir;
    },
    async create(rel, text) {
      const parts = rel.split("/").filter(Boolean);
      const file = parts.pop()!;
      const dir = await this.mkdirp(parts.join("/"));
      const uri = await creator(dir, file);
      if (text) await FileSystem.writeAsStringAsync(uri, text);
      return uri;
    },
  };
}

const privateRoot = () => `${FileSystem.documentDirectory}assistant/`;

function privateVolume(): Volume {
  const enc = (n: string) => encodeURIComponent(n);
  return makeVolume(
    privateRoot(),
    async (dir) => {
      const info = await FileSystem.getInfoAsync(dir);
      if (!info.exists) return [];
      const names = await FileSystem.readDirectoryAsync(dir);
      const base = dir.endsWith("/") ? dir : `${dir}/`;
      return names.map((n) => `${base}${enc(decodeSafe(n))}`);
    },
    (uri) => decodeSafe(uri.replace(/\/+$/, "").split("/").pop() || ""),
    async (parent, name) => {
      const base = parent.endsWith("/") ? parent : `${parent}/`;
      const uri = `${base}${enc(name)}`;
      await FileSystem.writeAsStringAsync(uri, "");
      return uri;
    },
    async (parent, name) => {
      const base = parent.endsWith("/") ? parent : `${parent}/`;
      const uri = `${base}${enc(name)}/`;
      await FileSystem.makeDirectoryAsync(uri, { intermediates: true });
      return uri;
    }
  );
}

const MIME: Record<string, string> = {
  ".txt": "text/plain", ".md": "text/markdown", ".json": "application/json", ".csv": "text/csv",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp",
  ".pdf": "application/pdf", ".mp4": "video/mp4", ".mp3": "audio/mpeg", ".zip": "application/zip",
};

function safVolume(treeUri: string): Volume {
  return makeVolume(
    treeUri,
    (dir) => SAF.readDirectoryAsync(dir),
    (uri) => {
      const tail = decodeSafe(uri.split("/").pop() || "");
      return tail.split("/").pop() || tail;
    },
    async (parent, name) => {
      const ext = extOf(name);
      // Android appends the extension that belongs to the MIME type, so pass the
      // bare name for known types and the full name for anything else.
      const uri: string =
        MIME[ext] !== undefined
          ? await SAF.createFileAsync(parent, name.slice(0, name.length - ext.length), MIME[ext])
          : await SAF.createFileAsync(parent, name, "application/octet-stream");
      return uri;
    },
    async (parent, name) => {
      if (!SAF.makeDirectoryAsync) throw new Error("this phone cannot create folders here");
      return SAF.makeDirectoryAsync(parent, name);
    }
  );
}

async function volumeFor(location: string): Promise<Volume> {
  if (location === PRIVATE) return privateVolume();
  const grant = (await getGrants()).find((g) => g.name === location);
  if (!grant) throw new Error("that location is not shared with the assistant");
  return safVolume(grant.uri);
}

async function dirNode(vol: Volume, dir: string): Promise<string> {
  if (!dir) return vol.root;
  const node = await vol.find(dir);
  if (!node || !node.isDir) throw new Error("folder not found");
  return node.uri;
}

// ---------------------------------------------------------------- operations

export async function listLocations() {
  const grants = await getGrants();
  return {
    locations: [
      { name: PRIVATE, kind: "assistant's own folder" },
      ...grants.map((g) => ({ name: g.name, kind: "shared folder" })),
    ],
  };
}

export async function listDir(location: string, dir: string) {
  const vol = await volumeFor(location);
  const nodes = await vol.children(await dirNode(vol, dir));
  nodes.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
  return {
    location,
    dir,
    entries: nodes.slice(0, LIST_MAX).map((n) => (n.isDir ? { name: n.name, folder: true } : { name: n.name, bytes: n.bytes })),
    truncated: nodes.length > LIST_MAX,
  };
}

const CATEGORY: Record<string, string> = {};
for (const [cat, exts] of Object.entries({
  images: ".jpg .jpeg .png .gif .webp .heic .heif .bmp .svg",
  video: ".mp4 .mkv .mov .avi .webm .3gp",
  audio: ".mp3 .m4a .aac .wav .flac .ogg .opus .amr",
  documents: ".pdf .doc .docx .xls .xlsx .ppt .pptx .txt .md .csv .rtf .odt",
  archives: ".zip .rar .7z .tar .gz",
  apps: ".apk .aab .xapk",
})) for (const e of exts.split(" ")) CATEGORY[e] = cat;

const mb = (bytes: number) => Math.round((bytes / 1048576) * 10) / 10;

/** Walks a location on the phone and returns only a summary. */
export async function scanDir(location: string, dir: string, now: () => number = Date.now) {
  const vol = await volumeFor(location);
  const start = now();
  type F = { path: string; bytes: number; modified?: number };
  const files: F[] = [];
  let folders = 0;
  let truncated = false;

  const walk = async (uri: string, prefix: string, depth: number): Promise<void> => {
    if (truncated) return;
    if (depth > SCAN_MAX_DEPTH) { truncated = true; return; }
    for (const node of await vol.children(uri)) {
      if (files.length + folders >= SCAN_MAX_ENTRIES || now() - start > SCAN_MAX_MS) { truncated = true; return; }
      if (node.isDir) {
        folders += 1;
        await walk(node.uri, `${prefix}${node.name}/`, depth + 1);
      } else files.push({ path: `${prefix}${node.name}`, bytes: node.bytes, modified: node.modified });
    }
  };
  await walk(await dirNode(vol, dir), dir ? `${dir}/` : "", 1);

  const total = files.reduce((s, f) => s + f.bytes, 0);
  const byCat = new Map<string, { files: number; bytes: number }>();
  for (const f of files) {
    const cat = CATEGORY[extOf(f.path)] ?? "other";
    const c = byCat.get(cat) ?? { files: 0, bytes: 0 };
    c.files += 1;
    c.bytes += f.bytes;
    byCat.set(cat, c);
  }
  const dated = files.filter((f) => f.modified);
  const stamp = (f: F) => new Date((f.modified as number) * 1000).toISOString().slice(0, 10);
  const seen = new Map<string, string[]>();
  for (const f of files) {
    if (f.bytes < 10240) continue; // ignore tiny files
    const key = `${f.path.split("/").pop()}|${f.bytes}`;
    seen.set(key, [...(seen.get(key) ?? []), f.path]);
  }
  return {
    location,
    dir,
    files: files.length,
    folders,
    totalMb: mb(total),
    partial: truncated, // true when limits stopped the scan early
    byType: [...byCat.entries()].sort((a, b) => b[1].bytes - a[1].bytes).map(([type, v]) => ({ type, files: v.files, mb: mb(v.bytes) })),
    largest: [...files].sort((a, b) => b.bytes - a.bytes).slice(0, 15).map((f) => ({ path: f.path, mb: mb(f.bytes) })),
    oldest: [...dated].sort((a, b) => a.modified! - b.modified!).slice(0, 5).map((f) => ({ path: f.path, date: stamp(f) })),
    newest: [...dated].sort((a, b) => b.modified! - a.modified!).slice(0, 5).map((f) => ({ path: f.path, date: stamp(f) })),
    possibleDuplicates: [...seen.values()].filter((p) => p.length > 1).slice(0, 10).map((paths) => paths.slice(0, 4)),
  };
}

export async function readFileAt(location: string, path: string) {
  const vol = await volumeFor(location);
  const node = await vol.find(path);
  if (!node || node.isDir) throw new Error("file not found");
  const text = await vol.read(node.uri);
  return { location, path, content: text.slice(0, MAX_FILE_CHARS), truncated: text.length > MAX_FILE_CHARS };
}

async function privateUsage(): Promise<{ count: number; bytes: number }> {
  let count = 0;
  let bytes = 0;
  const vol = privateVolume();
  const walk = async (uri: string, depth: number) => {
    if (depth > 4) return;
    for (const n of await vol.children(uri)) {
      if (n.isDir) await walk(n.uri, depth + 1);
      else { count += 1; bytes += n.bytes; }
    }
  };
  await walk(vol.root, 1);
  return { count, bytes };
}

export async function writeFileAt(location: string, path: string, content: string, mode: "overwrite" | "append") {
  if (!content || content.length > MAX_FILE_CHARS) throw new Error("content must be 1 to 20000 characters");
  const vol = await volumeFor(location);
  const existing = await vol.find(path);
  if (existing?.isDir) throw new Error("that path is a folder");

  let next = content;
  if (mode === "append" && existing) next = (await vol.read(existing.uri)) + content;
  if (next.length > MAX_FILE_CHARS) throw new Error("the file would exceed 20000 characters");

  if (location === PRIVATE) {
    const usage = await privateUsage();
    if (!existing && usage.count >= MAX_FILES) throw new Error("the assistant's folder is full (100 files)");
    if (usage.bytes - (existing?.bytes ?? 0) + next.length * 3 > MAX_TOTAL_BYTES) throw new Error("the assistant's folder is out of space");
  }
  if (existing) await vol.write(existing.uri, next);
  else await vol.create(path, next);
  return { location, path, characters: next.length };
}

export async function deleteAt(location: string, path: string) {
  const vol = await volumeFor(location);
  const node = await vol.find(path);
  if (!node) throw new Error("file not found");
  if (node.isDir) throw new Error("that is a folder; only files can be deleted");
  await FileSystem.deleteAsync(node.uri, { idempotent: true });
  return { location, path };
}

export async function mkdirAt(location: string, path: string) {
  const vol = await volumeFor(location);
  const existing = await vol.find(path);
  if (existing && !existing.isDir) throw new Error("a file with that name already exists");
  await vol.mkdirp(path);
  return { location, path, created: !existing };
}

const COPY_TEXT_MAX_BYTES = 2 * 1024 * 1024;

/** Copies (or moves) one file inside a location. Never overwrites. */
export async function copyAt(location: string, from: string, to: string, move: boolean) {
  const vol = await volumeFor(location);
  const src = await vol.find(from);
  if (!src) throw new Error("source file not found");
  if (src.isDir) throw new Error("only files can be copied or moved, not folders");
  if (await vol.find(to)) throw new Error("something already exists at the destination");
  if (location === PRIVATE) {
    const usage = await privateUsage();
    if (!move && usage.count >= MAX_FILES) throw new Error("the assistant's folder is full (100 files)");
    if (!move && usage.bytes + src.bytes > MAX_TOTAL_BYTES) throw new Error("the assistant's folder is out of space");
  }
  if (canRead(from) && src.bytes <= COPY_TEXT_MAX_BYTES) {
    await vol.create(to, await vol.read(src.uri));
  } else {
    const dest = await vol.create(to, "");
    try {
      await FileSystem.copyAsync({ from: src.uri, to: dest });
    } catch {
      await FileSystem.deleteAsync(dest, { idempotent: true }).catch(() => undefined);
      throw new Error("this phone could not copy that kind of file here");
    }
  }
  if (move) await FileSystem.deleteAsync(src.uri, { idempotent: true });
  return { location, from, to, moved: move };
}

// ------------------------------------------------------------- user sharing

export const canShareFolders = () => Platform.OS === "android" && Boolean(SAF?.requestDirectoryPermissionsAsync);

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const READABLE_TYPES = ["text/*", "application/json", "application/xml", "application/x-yaml", "application/pdf", DOCX_MIME];
const MAX_IMPORT_BYTES = 2 * 1024 * 1024; // text files
const MAX_DOC_BYTES = 5 * 1024 * 1024; // PDF / Word, before text extraction
const isPdfOrWord = (a: { name?: string; mimeType?: string }) =>
  a.mimeType === "application/pdf" || a.mimeType === DOCX_MIME || /\.(pdf|docx)$/i.test(a.name ?? "");

/**
 * The user picks documents with the phone's own chooser; copies go into
 * imports/ in the private folder (originals are never touched). With
 * textOnly the chooser is limited to files the assistant can read.
 */
export async function importDocuments(readableOnly = false): Promise<{ imported: string[]; note?: string }> {
  const picked = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true, type: readableOnly ? READABLE_TYPES : "*/*" });
  if (picked.canceled || !picked.assets?.length) return { imported: [] };
  const vol = privateVolume();
  const imported: string[] = [];
  const notes: string[] = [];
  for (const asset of picked.assets.slice(0, 20)) {
    const safe = (asset.name || "file").replace(/[^A-Za-z0-9._ -]/g, "_").replace(/^[._-]+/, "f").slice(0, 60);
    try {
      await FileSystem.makeDirectoryAsync(`${vol.root}imports/`, { intermediates: true });
      if (isPdfOrWord(asset)) {
        // The text is extracted by the 9tel server (nothing is stored there)
        // and kept as a .txt file on this phone that the assistant can read.
        if ((asset.size ?? 0) > MAX_DOC_BYTES) { notes.push(`${safe} is over 5 MB`); continue; }
        const data = await FileSystem.readAsStringAsync(asset.uri, { encoding: FileSystem.EncodingType.Base64 });
        const out = await authedJson<{ text: string; truncated?: boolean }>("/api/v1/assistant/extract", {
          method: "POST",
          body: { data },
          signInMessage: tr("Sign in to use the AI Assistant."),
        });
        const name = `${safe.slice(0, 55)}.txt`;
        await FileSystem.writeAsStringAsync(`${vol.root}imports/${encodeURIComponent(name)}`, out.text, { encoding: FileSystem.EncodingType.UTF8 });
        imported.push(`imports/${name}`);
        if (out.truncated) notes.push(`${safe}: only the first ${MAX_FILE_CHARS} characters were kept`);
        continue;
      }
      if ((asset.size ?? 0) > MAX_IMPORT_BYTES) { notes.push(`${safe} is over 2 MB`); continue; }
      await FileSystem.copyAsync({ from: asset.uri, to: `${vol.root}imports/${encodeURIComponent(safe)}` });
      imported.push(`imports/${safe}`);
    } catch (e) {
      notes.push(`${safe}: ${(e as Error).message || "could not be added"}`);
    }
  }
  return { imported, note: notes.length ? notes.join(". ") + "." : undefined };
}

/**
 * Opens the phone's own chooser. Android: the user picks a folder to share.
 * iPhone: the user picks files, which are copied into imports/ in the
 * assistant's private folder (a copy, so the originals are never touched).
 */
export async function requestAccess(): Promise<unknown> {
  if (canShareFolders()) {
    const result = await SAF.requestDirectoryPermissionsAsync();
    if (!result?.granted) return { approved: true, granted: false, note: "The user did not choose a folder." };
    const grants = await getGrants();
    const existing = grants.find((g) => g.uri === result.directoryUri);
    if (existing) return { approved: true, granted: true, location: existing.name };
    if (grants.length >= MAX_GRANTS) return { approved: true, granted: false, error: "At most 5 folders can be shared; the user must remove one first." };
    let name = nameFromUri(result.directoryUri);
    for (let i = 2; grants.some((g) => g.name.toLowerCase() === name.toLowerCase() || name.toLowerCase() === PRIVATE); i += 1) name = `${nameFromUri(result.directoryUri)} ${i}`;
    await saveGrants([...grants, { name, uri: result.directoryUri }]);
    return { approved: true, granted: true, location: name };
  }
  const { imported, note } = await importDocuments();
  if (imported.length === 0) return { approved: true, granted: false, note: note || "The user did not choose any files." };
  return { approved: true, granted: true, location: PRIVATE, imported, note: "Copies are in the private folder under imports/." };
}
