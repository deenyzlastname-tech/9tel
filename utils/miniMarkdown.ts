// A tiny Markdown reader for assistant replies: headings, bullet and numbered
// lists, code blocks, **bold**, *italic* and `code`. Anything else is shown as
// plain text, so a reply can never break the screen. No dependencies.

export type Span = { text: string; bold?: boolean; italic?: boolean; code?: boolean };
export type Block =
  | { type: "p"; spans: Span[] }
  | { type: "h"; spans: Span[] }
  | { type: "li"; marker: string; spans: Span[] }
  | { type: "code"; text: string };

const INLINE = /(\*\*[^*\n]+\*\*|`[^`\n]+`|(?<![*\w])\*(?=[^\s*])[^*\n]*?[^\s*]\*(?!\w)|(?<![*\w])\*[^\s*]\*(?!\w)|\[[^\]\n]+\]\([^)\s]+\))/g;

export function parseInline(text: string): Span[] {
  const spans: Span[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    const i = m.index ?? 0;
    if (i > last) spans.push({ text: text.slice(last, i) });
    const t = m[0];
    if (t.startsWith("**")) spans.push({ text: t.slice(2, -2), bold: true });
    else if (t.startsWith("`")) spans.push({ text: t.slice(1, -1), code: true });
    else if (t.startsWith("[")) spans.push({ text: t.slice(1, t.indexOf("]")) }); // link: keep the words only
    else spans.push({ text: t.slice(1, -1), italic: true });
    last = i + t.length;
  }
  if (last < text.length) spans.push({ text: text.slice(last) });
  return spans.length ? spans : [{ text }];
}

export function parseMarkdown(source: string): Block[] {
  const lines = String(source ?? "").replace(/\r/g, "").split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) blocks.push({ type: "p", spans: parseInline(para.join("\n")) });
    para = [];
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      flush();
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i++]);
      blocks.push({ type: "code", text: code.join("\n") });
      continue;
    }
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^\s{0,3}#{1,6}\s+(.*\S)\s*$/))) {
      flush();
      blocks.push({ type: "h", spans: parseInline(m[1]) });
    } else if ((m = line.match(/^\s*[-*•]\s+(.*)$/))) {
      flush();
      blocks.push({ type: "li", marker: "•", spans: parseInline(m[1]) });
    } else if ((m = line.match(/^\s*(\d{1,3})[.)]\s+(.*)$/))) {
      flush();
      blocks.push({ type: "li", marker: `${m[1]}.`, spans: parseInline(m[2]) });
    } else if (line.trim() === "") {
      flush();
    } else {
      para.push(line);
    }
  }
  flush();
  return blocks;
}

/** "[Attached: imports/a.txt]" lines the app adds to a message, split from the words. */
export function splitAttachments(content: string): { text: string; files: string[] } {
  const files: string[] = [];
  const text = String(content ?? "")
    .split("\n")
    .filter((line) => {
      const m = line.match(/^\[Attached: (.+)\]$/);
      if (m) files.push(m[1].replace(/^imports\//, ""));
      return !m;
    })
    .join("\n")
    .trim();
  return { text, files };
}
