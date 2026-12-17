// One-shot, in-memory handoff from the Home "Ask Aboki" bar to the assistant screen.
// Only text the user typed into that bar is ever stored here, and it is sent
// once. Deep links never use this: they can only prefill the input.
let pending: string | null = null;

export function setPendingAsk(text: string) {
  const t = text.trim().slice(0, 2000);
  pending = t || null;
}

export function takePendingAsk(): string | null {
  const t = pending;
  pending = null;
  return t;
}
