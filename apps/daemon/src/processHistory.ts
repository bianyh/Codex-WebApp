import { open, realpath } from "node:fs/promises";
import type { ThreadSnapshot, TimelineItem } from "./types.js";

function processItem(item: TimelineItem) {
  return item.kind !== "user" && item.kind !== "system" &&
    !(item.kind === "agent" && (item.status === "final_answer" || item.status === "final"));
}

// A paginated preview intentionally omits most of the turn. Only carry over
// the live suffix past the persisted page, never append the omitted prefix.
export function retainLiveTail(snapshot: ThreadSnapshot, previous: ThreadSnapshot | undefined, turnId: string) {
  if (!previous || previous.thread.id !== snapshot.thread.id) return;
  const current = snapshot.items.filter(item => item.turnId === turnId);
  const last = current.at(-1);
  const recent = previous.items.slice(-60).filter(item => item.turnId === turnId);
  if (!last) {
    if (snapshot.thread.activeTurnId === turnId) snapshot.items.push(...recent);
    return;
  }
  if (snapshot.items.at(-1) !== last) return;
  const present = new Set(current.map(item => item.id));
  const overlap = recent.findIndex(item => item.id === last.id);
  const missing = recent.slice(overlap + 1).filter(item =>
    !present.has(item.id) && (item.createdAt && last.createdAt
      ? item.createdAt > last.createdAt || (item.createdAt === last.createdAt && overlap >= 0)
      : overlap >= 0));
  snapshot.items.push(...missing);
}

export function applyDelayedPreview(initial: ThreadSnapshot, updated: ThreadSnapshot, turnId: string) {
  if (initial.thread.id !== updated.thread.id ||
      (initial.thread.activeTurnId && initial.thread.activeTurnId !== turnId) ||
      (initial.items.at(-1)?.turnId !== turnId && initial.thread.activeTurnId !== turnId) ||
      updated.items.at(-1)?.turnId !== turnId) return false;
  // The response was in flight while the browser could already receive
  // events. Keep current activity, approval, plan and streaming state.
  retainLiveTail(updated, initial, turnId);
  initial.items = updated.items;
  const changes = new Map(updated.changedFiles?.map(file => [file.path, file]));
  for (const file of initial.changedFiles ?? []) changes.set(file.path, file);
  initial.changedFiles = [...changes.values()];
  return true;
}

// Only fill gaps in turns still present in the authoritative history. A revert
// must never resurrect a deleted turn, prompt or final response.
export function retainProcessItems(snapshot: ThreadSnapshot, previous?: ThreadSnapshot) {
  if (!previous || snapshot.thread.id !== previous.thread.id) return;
  const groups = new Map<string, TimelineItem[]>();
  const present = new Set(snapshot.items.map(item => item.turnId + ":" + item.id));
  for (const item of previous.items) {
    if (!item.turnId || !processItem(item) || item.kind === "agent" || item.kind === "reasoning" ||
      item.id.startsWith("rollout-tool-") || present.has(item.turnId + ":" + item.id)) continue;
    if (!groups.has(item.turnId)) groups.set(item.turnId, []);
    groups.get(item.turnId)!.push(item);
  }
  insertMissing(snapshot, groups);
}

function insertMissing(snapshot: ThreadSnapshot, groups: Map<string, TimelineItem[]>) {
  if (!groups.size) return;
  const last = new Map<string, number>();
  for (const [index, item] of snapshot.items.entries()) {
    if (item.turnId && groups.has(item.turnId)) last.set(item.turnId, index);
  }
  if (!last.size) return;
  snapshot.items = snapshot.items.flatMap((item, index) => {
    if (!item.turnId || last.get(item.turnId) !== index) return [item];
    const extra = groups.get(item.turnId);
    if (!extra) return [item];
    return item.kind === "user" || processItem(item) ? [item, ...extra] : [...extra, item];
  });
}

// Legacy thread/read can omit custom tools entirely. Read only a bounded tail
// of the server-provided rollout, and expose names/times, never raw tool
// arguments, encrypted reasoning, or private response payloads.
export async function restoreToolHistory(snapshot: ThreadSnapshot) {
  const path = snapshot.thread.rolloutPath;
  if (!path || !path.endsWith(".jsonl")) return;
  const missing = new Set(snapshot.items.map(item => item.turnId).filter(Boolean));
  for (const item of snapshot.items) if (processItem(item) && item.kind !== "agent" && item.kind !== "reasoning") missing.delete(item.turnId);
  if (!missing.size) return;
  const file = await open(await realpath(path), "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return;
    const size = Math.min(stat.size, 8 * 1024 * 1024);
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await file.read(buffer, 0, size, stat.size - size);
    const groups = new Map<string, TimelineItem[]>();
    let turnId: string | undefined;
    const seen = new Map<string, TimelineItem>();
    for (const line of buffer.toString("utf8", 0, bytesRead).split("\n")) {
      if (!line.includes('"task_started"') && !line.includes('tool_call') && !line.includes('function_call')) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const call = row?.payload;
      if (row?.type === "event_msg" && call?.type === "task_started") {
        turnId = typeof call.turn_id === "string" && missing.has(call.turn_id) ? call.turn_id : undefined;
      } else if (turnId && row?.type === "response_item" && (call?.type === "custom_tool_call_output" || call?.type === "function_call_output")) {
        const item = seen.get(call.call_id);
        if (!item || item.turnId !== turnId) continue;
        item.status = "已返回";
        const start = Date.parse(item.createdAt ?? ""), end = Date.parse(row.timestamp);
        if (end >= start) item.durationMs = end - start;
        item.text = "工具已返回结果 · " + (item.createdAt ? new Date(start).toLocaleString("zh-CN") : "时间未知");
      } else if (turnId && row?.type === "response_item" && (call?.type === "custom_tool_call" || call?.type === "function_call") &&
        typeof call.name === "string" && typeof call.call_id === "string") {
        if (seen.has(call.call_id)) continue;

        if (!groups.has(turnId)) groups.set(turnId, []);
        const item: TimelineItem = { id: "rollout-tool-" + call.call_id, turnId, kind: "mcp", title: call.name.slice(0, 120),
          createdAt: typeof row.timestamp === "string" ? row.timestamp : undefined, text: "此工具的执行明细未由 Codex 返回。" };
        seen.set(call.call_id, item);
        groups.get(turnId)!.push(item);
      }
    }
    insertMissing(snapshot, groups);
  } finally { await file.close(); }
}
