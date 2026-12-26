import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SideChats, sidePrompt, sideQuestion } from "./sideChat.js";
import { liveUpdateSchema } from "./executionSettings.js";
import { CodexProcess } from "./codex.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "side-chat-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it("samples the matching active window without writing to the primary thread and scopes history to profile and thread", async () => {
  const chats = new SideChats(dir);
  const source = {
    controlsThread: () => true, activeTurnId: () => "live", conversationTurns: vi.fn(),
    request: vi.fn().mockResolvedValue({ text: "answer", sourceTurnId: "live" }),
  };
  await chats.ask("api", "t", source, "question", "model-b");
  expect(source.conversationTurns).not.toHaveBeenCalled();
  expect(source.request).toHaveBeenCalledExactlyOnceWith("thread/sample", {
    threadId: "t", expectedTurnId: "live", disableMcp: true, model: "model-b", allowInProgressTurn: true,
    interruptOnCancel: false, stream: false, prompt: expect.stringContaining("question"),
  }, expect.any(Number));
  const restored = new SideChats(dir);
  expect((await restored.read("api", "t")).messages[0]?.answer).toBe("answer");
  expect((await restored.read("official", "t")).messages).toEqual([]);
  expect((await restored.read("api", "other")).messages).toEqual([]);
  await restored.clear("api", "t");
  expect((await restored.read("api", "t")).messages).toEqual([]);
});

it("does not sample external sessions, accept a stale source or commit unusable answers", async () => {
  const chats = new SideChats(dir);
  const source = {
    controlsThread: vi.fn().mockReturnValueOnce(false).mockReturnValue(true),
    activeTurnId: () => undefined, conversationTurns: vi.fn().mockResolvedValue([{ id: "last" }]),
    request: vi.fn().mockResolvedValueOnce({ text: "answer", sourceTurnId: "wrong" })
      .mockResolvedValueOnce({ text: null, sourceTurnId: "last" }),
  };
  const ask = () => chats.ask("api", "t", source, "status?");
  await expect(ask()).rejects.toThrow("加载");
  expect(source.request).not.toHaveBeenCalled();
  await expect(ask()).rejects.toThrow("切换轮次");
  await expect(ask()).rejects.toThrow("文字回答");
  expect(source.conversationTurns).toHaveBeenCalledWith("t", 1);
  expect(chats.busy).toBe(0);
  expect((await chats.read("api", "t")).messages).toEqual([]);
});

it("prevents double submits and clearing during inference", async () => {
  const chats = new SideChats(dir);
  const source = { controlsThread: () => true, activeTurnId: () => "live", conversationTurns: vi.fn(),
    request: vi.fn().mockResolvedValue({ text: "ok", sourceTurnId: "live" }) };
  const first = chats.ask("api", "t", source, "question");
  await expect(chats.ask("api", "t", source, "duplicate")).rejects.toThrow("已有旁问");
  await expect(chats.clear("api", "t")).rejects.toThrow("等待");
  await first;
  expect(source.request).toHaveBeenCalledTimes(1);
});

it("caps replayed history and rejects client-selected sampling options and unrelated settings", () => {
  const message = { question: "q", answer: "a".repeat(48000), at: 1, sourceTurnId: "t" };
  const prompt = sidePrompt([message, { ...message, question: "latest" }], "followup");
  expect(prompt).toContain("latest");
  expect(prompt).toContain("followup");
  expect(prompt.length).toBeLessThan(49000);
  expect(sideQuestion.safeParse({ question: "q", threadId: "other" }).success).toBe(false);
  for (const changes of [{}, { mode: "plan" }, { approvalPolicy: "never" }, { serviceTier: "unknown" }])
    expect(liveUpdateSchema.safeParse({ turnId: "live", changes }).success).toBe(false);
  expect(liveUpdateSchema.safeParse({ turnId: "live", changes: { effort: "persistent" } }).success).toBe(true);
});

it("requires a real applied response and never auto-unloads legacy threads", async () => {
  const server = new CodexProcess();
  const rpc = vi.spyOn(server, "request").mockResolvedValueOnce({ status: "targetUnavailable" })
    .mockRejectedValueOnce(new Error("requires step_model_switching"));
  server["handleLine"](JSON.stringify({ method: "turn/started", params: { threadId: "t", turn: { id: "live" } } }));
  await expect(server.updateTurnSettings("t", "old", { effort: "high" })).rejects.toThrow();
  await expect(server.updateTurnSettings("t", "live", { effort: "high" })).rejects.toThrow("未确认");
  await expect(server.updateTurnSettings("t", "live", { effort: "high" })).rejects.toThrow("载入");
  expect(server.needsSwitchReload("t")).toBe(true);
  await expect(server.reloadForSwitching("t")).rejects.toThrow("空闲");
  expect(rpc.mock.calls.map(call => call[0])).toEqual(["turn/settings/update", "turn/settings/update"]);
});
