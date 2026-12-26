import { errorTextFromRaw, itemFromRaw, statusFromRaw, type CodexProcess } from "./codex.js";
import { record } from "./runtimeMapping.js";
import { restoreToolHistory } from "./processHistory.js";
import type { Subagent, SubagentPreview } from "./types.js";

type Reader = Pick<CodexProcess, "request">;
const text = (v: unknown) => typeof v === "string" && v.trim() ? v : undefined;

function child(raw: unknown, parent: string): Subagent | undefined {
  const row = record(raw);
  const spawn = record(record(record(row.source).subAgent).thread_spawn);
  const id = text(row.id);
  if (!id || id === parent || (row.parentThreadId ?? spawn.parent_thread_id) !== parent) return;
  return {
    id, name: text(row.agentNickname) ?? text(spawn.agent_nickname) ?? text(spawn.agent_path),
    role: text(row.agentRole) ?? text(spawn.agent_role), model: text(row.model), effort: text(row.reasoningEffort),
    task: text(row.preview)?.slice(0, 1000), status: statusFromRaw(row.status),
  };
}

export async function listSubagents(server: Reader, parentThreadId: string) {
  const found = new Map<string, Subagent>();
  for (const archived of [false, true]) {
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = record(await server.request("thread/list", {
        parentThreadId, sourceKinds: ["subAgent", "subAgentThreadSpawn", "subAgentOther"],
        archived, useStateDbOnly: true, limit: 100, cursor,
      }, 5000));
      for (const entry of Array.isArray(page.data) ? page.data : []) {
        const agent = child(entry, parentThreadId);
        if (agent && !found.has(agent.id)) found.set(agent.id, { ...agent, archived });
      }
      cursor = text(page.nextCursor);
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
    } while (true);
  }
  return [...found.values()];
}

// Previewing a worker must not resume it, take its writer lock or subscribe
// the main WebSocket to a different thread.
async function validatedChild(server: Reader, parent: string, threadId: string) {
  const { thread } = record(await server.request("thread/read", { threadId, includeTurns: false }, 5000));
  const agent = child(thread, parent);
  if (!agent || agent.id !== threadId) throw new Error("子线程不属于当前会话");
  return { agent, metadata: record(thread) };
}

export async function subagentTimeline(server: Pick<CodexProcess, "request" | "readPreview">, parent: string, threadId: string): Promise<SubagentPreview> {
  const { agent, metadata } = await validatedChild(server, parent, threadId);
  const snapshot = await server.readPreview(threadId, undefined, { metadata, includeCompletedTail: true });
  if (snapshot.thread.id !== threadId) throw new Error("子线程 ID 不匹配");
  const paginated = metadata.historyMode === "paginated";
  if (!paginated) await restoreToolHistory(snapshot).catch(() => {});
  const status = snapshot.lastTurnStatus;
  return {
    ...agent, cwd: snapshot.thread.cwd, paginated, actions: [],
    status: ["waiting_approval", "waiting_input", "running", "failed"].includes(agent.status ?? "") ||
      !status || status === "unknown" ? agent.status : status,
    items: snapshot.items.filter(item => item.kind !== "reasoning"),
  };
}

export async function subagentProcessPage(server: Pick<CodexProcess, "request" | "processPage">, parent: string, threadId: string, turnId: string, cursor?: string) {
  await validatedChild(server, parent, threadId);
  const page = await server.processPage(threadId, turnId, cursor, true);
  return { ...page, items: page.items.filter(item => item.kind !== "reasoning") };
}

export async function previewSubagent(server: Reader, parent: string, threadId: string): Promise<SubagentPreview> {
  const { agent, metadata: thread } = await validatedChild(server, parent, threadId);
  const page = record(await server.request("thread/turns/list", {
    threadId, limit: 1, sortDirection: "desc", itemsView: "summary",
  }, 6000));
  const turn = record(Array.isArray(page.data) ? page.data[0] : null);
  const items = (Array.isArray(turn.items) ? turn.items : []).map(raw => itemFromRaw(raw));
  const status = turn.status === "inProgress" ? "running" : statusFromRaw(turn.status);
  const preview: SubagentPreview = {
    ...agent,
    status: ["waiting_approval", "waiting_input", "running", "failed"].includes(agent.status ?? "") || status === "unknown" ? agent.status : status,
    task: items.find(i => i.kind === "user")?.text || agent.task,
    message: items.filter(i => i.kind === "agent" && i.status !== "commentary").at(-1)?.text,
    error: turn.error ? errorTextFromRaw(turn.error) : undefined,
    actions: [],
  };
  if (record(thread).historyMode !== "paginated" || !text(turn.id)) return preview;
  try {
    const detail = record(await server.request("thread/items/list", {
      threadId, turnId: turn.id, limit: 12, sortDirection: "desc",
    }, 5000));
    for (const entry of Array.isArray(detail.data) ? detail.data : []) {
      const raw = record(record(entry).item);
      if (!["agentMessage", "commandExecution", "fileChange", "webSearch", "mcpToolCall", "plan"].includes(String(raw.type))) continue;
      if (raw.type === "agentMessage") {
        const message = itemFromRaw(raw);
        if (message.status === "final_answer") preview.message ||= message.text;
        else if (message.text !== preview.message) preview.progress ||= message.text;
        continue;
      }
      const label = text(raw.command) ?? text(raw.tool) ?? text(raw.query) ?? text(raw.text)
        ?? (Array.isArray(raw.changes) ? raw.changes.map(c => text(record(c).path)).filter(Boolean).join(", ") : "");
      if (label) preview.actions.push({ label: label.slice(0, 500), status: text(raw.status) });
    }
    preview.actions.reverse();
  } catch { preview.partial = true; }
  return preview;
}
