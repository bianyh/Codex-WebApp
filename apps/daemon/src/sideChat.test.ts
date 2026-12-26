import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recoveryReason, SideChats, sidePrompt, sideQuestion } from "./sideChat.js";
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

const tlsError = "sample failed: stream error: IO error: peer closed connection without sending TLS close_notify: https://docs.rs/rustls/latest/rustls/manual/_03_howto/index.html#unexpected-eof";
const snapshot = {
  thread: { id: "t", title: "Task", status: "running", profile: "official", activeTurnId: "live", runtimeSettings: { model: "original" } },
  items: [
    { id: "1", kind: "user", text: "original task" }, { id: "2", kind: "agent", text: "progress today" },
    { id: "3", kind: "command", output: "private-output", command: "private-command" },
    { id: "4", kind: "reasoning", text: "private-reasoning" },
    { id: "5", kind: "user", queueId: "pending", text: "private-queue" },
  ],
  plan: [{ text: "plan step", completed: true }], pendingRequests: [],
} satisfies import("./types.js").ThreadSnapshot;

it.each([tlsError, "sample timed out", "sample failed: stream error: stream closed before response.completed"])(
  "recovers once using same-profile visible context without steering the active task: %s", async message => {
    const recover = vi.fn().mockResolvedValue("recovered");
    const chats = new SideChats(dir, recover);
    const source = {
      controlsThread: () => true, activeTurnId: () => "live", conversationTurns: vi.fn(),
      request: vi.fn().mockResolvedValueOnce({ text: "first answer", sourceTurnId: "live" })
        .mockRejectedValueOnce(new Error(message)),
    };
    await chats.ask("official", "t", source, "first");
    const result = await chats.ask("official", "t", source, "follow-up", "active-model", { snapshot });
    expect(result.messages).toHaveLength(2);
    expect(result.messages[1]).toMatchObject({ answer: "recovered", recovered: true });
    expect((await new SideChats(dir).read("official", "t")).messages).toEqual(result.messages);
    expect(source.request.mock.calls.map(args => args[0])).toEqual(["thread/sample", "thread/sample"]);
    expect(recover).toHaveBeenCalledExactlyOnceWith("official", expect.objectContaining({ model: "active-model", modelProvider: "openai" }));
    const prompt = recover.mock.calls[0]![1].prompt;
    for (const text of ["first answer", "follow-up", "original task", "progress today", "plan step"]) expect(prompt).toContain(text);
    expect(prompt).not.toContain("private-");
  },
);

it("does not retry authentication, quota, certificate, cancellation or non-sample timeouts", async () => {
  for (const message of ["sample failed: 429 " + tlsError, "sample failed: certificate expired " + tlsError,
    "unauthorized", "sample cancelled", "RPC timeout: thread/read", "sample failed: quota exceeded"])
    expect(recoveryReason(new Error(message))).toBeUndefined();
  const recover = vi.fn();
  const chats = new SideChats(dir, recover);
  const source = { controlsThread: () => true, activeTurnId: () => "live", conversationTurns: vi.fn(),
    request: vi.fn().mockRejectedValue(new Error("sample timed out")) };
  await expect(chats.ask("api", "t", source, "q", undefined, { snapshot })).rejects.toThrow("sample timed out");
  await expect(chats.ask("official", "other", source, "q", undefined, { snapshot })).rejects.toThrow("sample timed out");
  expect(recover).not.toHaveBeenCalled();
});

it("reports background progress, retains a failed draft and never appends a partial answer", async () => {
  let fail!: () => void;
  const recover = vi.fn(() => new Promise<string>((_, reject) => { fail = () => reject(new Error(tlsError)); }));
  const chats = new SideChats(dir, recover);
  const source = { controlsThread: () => true, activeTurnId: () => "live", conversationTurns: vi.fn(),
    request: vi.fn().mockRejectedValueOnce(new Error("sample timed out")).mockResolvedValue({ text: "reply", sourceTurnId: "live" }) };
  const opts = { snapshot, background: true };
  await chats.ask("official", "t", source, "draft", undefined, opts);
  await vi.waitFor(() => expect(recover).toHaveBeenCalledTimes(1));
  expect(await chats.read("official", "t")).toMatchObject({ pending: "draft", recovering: "timeout" });
  await expect(chats.ask("official", "t", source, "again", undefined, opts)).rejects.toThrow("已有旁问");
  fail();
  await vi.waitFor(() => expect(chats.busy).toBe(0));
  const result = await chats.read("official", "t");
  expect(result.messages).toHaveLength(0);
  expect(result.failure?.question).toBe("draft");
  expect(result.failure?.message).toContain("连接中断");
  expect(recover).toHaveBeenCalledTimes(1);
  await chats.ask("official", "t", source, "draft");
  expect((await chats.read("official", "t")).failure).toBeUndefined();
});
