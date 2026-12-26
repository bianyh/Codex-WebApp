import type { Item } from "./types";

export const PAGE_SIZE = 96;
const KEEP_FULL = 3;

export function isFinalAgentMessage(item: Item): boolean {
  return item.kind === "agent" && (item.status === "final_answer" || item.status === "final");
}

// Count from the end of the conversation, not the end of the displayed page.
export function recentReplyStart(items: readonly Item[]) {
  let remaining = KEEP_FULL;
  for (let i = items.length - 1; i >= 0; i--) {
    if (isFinalAgentMessage(items[i]!) && --remaining === 0) return i;
  }
  return 0;
}

export function hasLongBody(text: string) {
  if (text.length > 900) return true;
  return text.split("\n", 19).length > 18;
}

// Bound the parser input itself. Clipping fully rendered Markdown still pays
// for every code block, table, formula and diagram on each thread entry.
export function replyPreview(text: string) {
  const prefix = text.slice(0, 420).split("\n", 10).join("\n");
  const boundary = Math.max(prefix.lastIndexOf("\n"), prefix.lastIndexOf(" "));
  const end = boundary >= prefix.length * 0.75 ? boundary : prefix.length;
  return prefix.slice(0, end).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
}

export function pageAround(position: number, count: number) {
  const start = Math.max(0, Math.min(position - PAGE_SIZE / 2, count - PAGE_SIZE));
  return { start, end: start + PAGE_SIZE >= count ? undefined : start + PAGE_SIZE };
}
