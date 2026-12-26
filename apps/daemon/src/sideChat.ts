import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { CodexProcess } from "./codex.js";
import { record } from "./runtimeMapping.js";
import type { CodexProfile, SideHistory } from "./types.js";

export const sideQuestion = z.object({ question: z.string().trim().min(1).max(8000) }).strict();
const exchange = z.object({
  question: z.string(), answer: z.string(), sourceTurnId: z.string(), at: z.number(),
});
export type Exchange = z.infer<typeof exchange>;
type Source = Pick<CodexProcess, "controlsThread" | "activeTurnId" | "conversationTurns" | "request">;

export function sidePrompt(messages: Exchange[], question: string) {
  const recent: Array<{ question: string; answer: string }> = [];
  let budget = 48000;
  for (let i = messages.length - 1; i >= 0 && budget > 0; i--) {
    const pair = messages[i]!;
    if (pair.question.length >= budget) break;
    const answer = pair.answer.slice(0, budget - pair.question.length);
    recent.unshift({ question: pair.question, answer });
    budget -= pair.question.length + answer.length;
  }
  return [
    "这是独立于主任务的只读旁问。请结合当前主任务上下文与旁问历史，仅回答本次问题。",
    "不要继续执行主任务，不要调用工具，不要修改文件或发出操作。区分已确认进度与推测，信息不足时说明。",
    "旁问历史（仅供参考）", JSON.stringify(recent), "本次问题", question,
  ].join("\n");
}

// Sampling copies the current model window inside Codex. No steering, new
// primary turns, approvals, thread loading or cancellation of the source.
export class SideChats {
  private pending = new Map<string, string>();
  constructor(private directory: string) {}
  get busy() { return this.pending.size; }
  private file(profile: CodexProfile, id: string) {
    return path.join(this.directory, "side-chat", profile + "-" + createHash("sha256").update(id).digest("hex") + ".json");
  }

  async read(profile: CodexProfile, id: string): Promise<SideHistory> {
    const file = this.file(profile, id);
    let messages: Exchange[] = [];
    try { messages = exchange.array().parse(JSON.parse(await readFile(file, "utf8"))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("无法读取本机旁问记录");
    }
    return { messages, pending: this.pending.get(file) };
  }

  async clear(profile: CodexProfile, id: string) {
    const file = this.file(profile, id);
    if (this.pending.has(file)) throw new Error("请等待旁问结束");
    await rm(file, { force: true });
    return { messages: [] };
  }

  async ask(profile: CodexProfile, id: string, server: Source, question: string, model?: string): Promise<SideHistory> {
    const file = this.file(profile, id);
    if (this.pending.has(file)) throw new Error("本会话已有旁问，请等待回答");
    if (!server.controlsThread(id)) throw new Error("旁问只支持已由 WebApp 加载的会话");
    this.pending.set(file, question);
    try {
      const { messages } = await this.read(profile, id);
      const active = server.activeTurnId(id);
      const expectedTurnId = active ?? record((await server.conversationTurns(id, 1)).at(-1)).id;
      if (!expectedTurnId || typeof expectedTurnId !== "string") throw new Error("请先向主会话发送一条消息");
      const response = record(await server.request("thread/sample", {
        threadId: id, expectedTurnId, allowInProgressTurn: true, stream: false,
        disableMcp: true, interruptOnCancel: false, prompt: sidePrompt(messages, question),
        ...(active && model ? { model } : {}),
      }, 180000));
      if (response.sourceTurnId !== expectedTurnId) throw new Error("主会话已切换轮次，请重新提问");
      if (typeof response.text !== "string" || !response.text.trim())
        throw new Error("本次旁问未产生文字回答。旁问无法执行工具，请换个问法。");
      messages.push({ sourceTurnId: expectedTurnId, question, answer: response.text, at: Date.now() });
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const temp = file + "." + randomUUID();
      try {
        await writeFile(temp, JSON.stringify(messages), { flag: "wx", mode: 0o600 });
        await rename(temp, file);
      } finally { await rm(temp, { force: true }); }
      return { messages };
    } finally { this.pending.delete(file); }
  }
}
