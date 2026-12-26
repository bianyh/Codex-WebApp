import { randomUUID } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { executionSettingsSchema } from "./executionSettings.js";
import { hiddenAgentMessageNotice, record, timestampToIso } from "./runtimeMapping.js";
import { resolveServerDirectory } from "./serverDirectory.js";

export const continuationSchema = z.object({
  profile: z.enum(["api", "official"]),
  model: executionSettingsSchema.shape.model,
  recentTurns: z.union([z.literal(1), z.literal(10), z.literal(30)]).optional(),
}).strict();
export type ContinuationInput = z.infer<typeof continuationSchema>;

// A paginated rollout can reference ancestors in the source profile's database.
// Give thread/fork a self-contained transcript instead. Never copy a provider's
// session metadata, reasoning, tool payloads, or encrypted response items.
function transcriptTurn(value: unknown, fallbackTime: string, turnId: string): string {
  const turn = record(value);
  if (turn.status === "inProgress") throw new Error("请先结束正在执行的任务");
  const items = Array.isArray(turn.items) ? turn.items.map(record) : [];
  const started = timestampToIso(turn.startedAt) ?? fallbackTime;
  const ended = timestampToIso(turn.completedAt) ?? started;
  const line = (timestamp: string, type: string, payload: unknown) =>
    JSON.stringify({ timestamp, type, payload }) + "\n";
  let body = "";
  const lastAgent = [...items].reverse().find((item) => item.type === "agentMessage");
  for (const item of items) {
    const user = item.type === "userMessage";
    const final = item.type === "agentMessage" && !hiddenAgentMessageNotice(item) &&
      (item.phase === "final_answer" || (!item.phase && item === lastAgent && turn.status === "completed"));
    if (!user && !final) continue;
    const content = Array.isArray(item.content) ? item.content.map(record) : [];
    const text = user ? content.filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text).join("\n") : typeof item.text === "string" ? item.text : "";
    const message = text.trim() ? text : user && content.length ? "［原消息含非文本内容，请按需重新添加附件］" : "";
    if (!message) continue;
    const time = timestampToIso(item.startedAtMs) ?? (user ? started : ended);
    if (user) body += line(time, "event_msg", { type: "user_message", message, images: [], local_images: [], text_elements: [] });
    body += line(time, "response_item", {
      type: "message", role: user ? "user" : "assistant",
      content: [{ type: user ? "input_text" : "output_text", text: message }],
    });
    if (final) body += line(time, "event_msg", { type: "agent_message", message, phase: "final_answer" });
  }
  if (!body) return "";
  return line(started, "event_msg", { type: "task_started", turn_id: turnId, started_at: Math.floor(Date.parse(started) / 1000) }) +
    body + line(ended, "event_msg", { type: "task_complete", turn_id: turnId, completed_at: Math.floor(Date.parse(ended) / 1000) });
}

export async function withConversationTranscript<T>(
  dataDir: string, cwd: string, turns: unknown[], version: string,
  consume: (source: { threadId: string; path: string }, sourceTurns: Map<string, string>) => Promise<T>,
): Promise<T> {
  const parent = await resolveServerDirectory(dataDir, process.cwd());
  const dir = await mkdtemp(path.join(parent, "continuation-"));
  const threadId = randomUUID();
  // Keep the association out of both the transcript and the fork RPC.
  const sourceTurns = new Map<string, string>();
  const timestamp = new Date().toISOString();
  try {
    const filename = path.join(dir, `rollout-${timestamp.slice(0, 19).replaceAll(":", "-")}-${threadId}.jsonl`);
    const file = await open(filename, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify({ timestamp, type: "session_meta", payload: {
        id: threadId, timestamp, cwd, originator: "codex_console", cli_version: version, source: "vscode",
      } }) + "\n");
      let written = false;
      for (const turn of turns) {
        const turnId = randomUUID();
        const text = transcriptTurn(turn, timestamp, turnId);
        if (!text) continue;
        const original = record(turn).id;
        if (typeof original === "string" && original) sourceTurns.set(turnId, original);
        await file.writeFile(text);
        written = true;
      }
      if (!written) throw new Error("没有可用于续聊的问答，请先在原会话发送消息");
    } finally { await file.close(); }
    return await consume({ threadId, path: filename }, sourceTurns);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
