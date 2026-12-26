import { open, realpath } from "node:fs/promises";
import { CodexJsonlReader } from "./codexJsonl.js";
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

// Legacy Codex cannot page by turn. Scope the native read to the requested
// turn before recovering omitted tool names and paging the public details.
export async function legacyProcessPage(snapshot: ThreadSnapshot, turnId: string, cursor?: string, older = false) {
  const offset = cursor === undefined ? 0 : /^legacy:\d+$/.test(cursor) ? Number(cursor.slice(7)) : NaN;
  if (!Number.isSafeInteger(offset)) throw new Error("无效的执行过程分页");
  const scoped = { ...snapshot, items: snapshot.items.filter(item => item.turnId === turnId) };
  if (!scoped.items.length) throw new Error("原轮次已不存在");
  await restoreToolHistory(scoped, turnId).catch(() => {});
  const items = scoped.items.filter(item => processItem(item) && (item.kind !== "reasoning" || item.text?.trim()));
  const end = Math.min(items.length, offset + 60);
  if (offset > end) throw new Error("执行过程分页已失效");
  return {
    items: older ? items.slice(items.length - end, items.length - offset) : items.slice(offset, end),
    nextCursor: end < items.length ? "legacy:" + end : null,
  };
}

// Initial previews read only a bounded tail. An explicit request can reach
// older turns using bounded frames. Expose names/times, never raw arguments,
// encrypted reasoning or private response payloads.
export async function restoreToolHistory(snapshot: ThreadSnapshot, requestedTurn?: string) {
  const path = snapshot.thread.rolloutPath;
  if (!path || !path.endsWith(".jsonl")) return;
  const missing = new Set(snapshot.items.map(item => item.turnId).filter(Boolean));
  // A plan or compaction is not evidence that Codex included the tools.
  for (const item of snapshot.items) {
    if (item.kind === "command" || item.kind === "file_change" || item.kind === "mcp") missing.delete(item.turnId);
  }
  if (!missing.size) return;
  const file = await open(await realpath(path), "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return;
    const limit = 8 * 1024 * 1024;
    let offset = requestedTurn ? 0 : Math.max(0, stat.size - limit);
    let done = false;
    const groups = new Map<string, TimelineItem[]>();
    let turnId: string | undefined;
    const seen = new Map<string, TimelineItem>();
    // Legacy item timestamps can all be the turn start. Use matching public
    // messages as anchors, without importing any message text from the log.
    const agents = requestedTurn ? snapshot.items.filter(item => item.kind === "agent") : [];
    let nextAgent = 0;
    const before = new Map<TimelineItem, TimelineItem[]>();
    const reader = new CodexJsonlReader(line => {
      if (done || (!line.includes('"task_started"') && !line.includes('tool_call') && !line.includes('function_call')
        && !(requestedTurn && turnId && line.includes('"agent_message"')))) return;
      let row;
      try { row = JSON.parse(line); } catch { return; }
      const call = row?.payload;
      if (row?.type === "event_msg" && call?.type === "task_started") {
        if (requestedTurn && turnId === requestedTurn) { done = true; return; }
        turnId = typeof call.turn_id === "string" && missing.has(call.turn_id) ? call.turn_id : undefined;
      } else if (requestedTurn && turnId && row?.type === "event_msg" && call?.type === "agent_message") {
        const agent = agents[nextAgent];
        if (!agent || !agent.text || agent.text !== call.message) return;
        nextAgent++;
        const pending = groups.get(turnId);
        if (pending) { before.set(agent, pending); groups.delete(turnId); }
      } else if (turnId && row?.type === "response_item" && (call?.type === "custom_tool_call_output" || call?.type === "function_call_output")) {
        const item = seen.get(call.call_id);
        if (!item || item.turnId !== turnId) return;
        item.status = "已返回";
        const start = Date.parse(item.createdAt ?? ""), end = Date.parse(row.timestamp);
        if (end >= start) item.durationMs = end - start;
        item.text = "工具已返回结果 · " + (item.createdAt ? new Date(start).toLocaleString("zh-CN") : "时间未知");
      } else if (turnId && row?.type === "response_item" && (call?.type === "custom_tool_call" || call?.type === "function_call") &&
        typeof call.name === "string" && typeof call.call_id === "string") {
        if (seen.has(call.call_id)) return;

        if (!groups.has(turnId)) groups.set(turnId, []);
        const item: TimelineItem = { id: "rollout-tool-" + call.call_id, turnId, kind: "mcp", title: call.name.slice(0, 120),
          createdAt: typeof row.timestamp === "string" ? row.timestamp : undefined, text: "此工具的执行明细未由 Codex 返回。" };
        seen.set(call.call_id, item);
        groups.get(turnId)!.push(item);
      }
    }, () => {}, limit);
    const buffer = Buffer.allocUnsafe(256 * 1024);
    while (!done && offset < stat.size) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, stat.size - offset), offset);
      if (!bytesRead) break;
      reader.write(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    reader.write(Buffer.from("\n"));
    if (before.size) snapshot.items = snapshot.items.flatMap(item => [...before.get(item) ?? [], item]);
    insertMissing(snapshot, groups);
  } finally { await file.close(); }
}
