import { mkdtemp, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CodexProcess } from "./codex.js";
import { CodexProfiles } from "./codexProfiles.js";
import { config } from "./config.js";
import { continuationSchema, withConversationTranscript } from "./profileContinuation.js";

const turn = {
  status: "completed", startedAt: 1730000000, completedAt: 1730000010, items: [
    { type: "userMessage", content: [{ type: "text", text: "Hello" }, { type: "localImage", path: "/private" }] },
    { type: "agentMessage", text: "private progress", phase: "commentary" },
    { type: "commandExecution", aggregatedOutput: "private log" },
    { type: "reasoning", text: "private reasoning" },
    { type: "agentMessage", text: "private blocked text", phase: "final_answer", moderation: { display: { mode: "hide" } } },
    { type: "agentMessage", text: "Answer", phase: "final_answer" },
  ],
};

describe("cross-profile continuation", () => {
  it("accepts only the target, optional model and supported ranges", () => {
    expect(continuationSchema.parse({ profile: "api", model: " m ", recentTurns: 1 }).model).toBe("m");
    for (const extra of [{ path: "/tmp" }, { cwd: "/tmp" }, { recentTurns: 0 }, { profile: "other" }, { modelProvider: "other" }]) {
      expect(continuationSchema.safeParse({ profile: "official", ...extra }).success).toBe(false);
    }
  });

  it("exports only public question and answer text, cleaning up on failure and rejecting unfinished turns", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "continue-"));
    try {
      await expect(withConversationTranscript(dir, dir, [turn], "test", async (source) => {
        if (process.platform !== "win32") expect((await stat(source.path)).mode & 0o777).toBe(0o600);
        const data = await readFile(source.path, "utf8");
        expect(data).not.toContain("private");
        const rows = data.trim().split("\n").map((line) => JSON.parse(line));
        expect(rows[0].payload.id).toBe(source.threadId);
        expect(rows.filter((r) => r.type === "response_item").map((r) => [r.payload.role, r.payload.content[0].text]))
          .toEqual([["user", "Hello"], ["assistant", "Answer"]]);
        throw new Error("fork failed");
      })).rejects.toThrow("fork failed");
      await expect(withConversationTranscript(dir, dir, [{ status: "inProgress" }], "test", vi.fn())).rejects.toThrow("执行");
      await expect(withConversationTranscript(dir, dir, [], "test", vi.fn())).rejects.toThrow("问答");
      expect(await readdir(dir)).toEqual([]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("restores chronological order for paged recent turns and slices legacy history", async () => {
    const server = new CodexProcess();
    const rpc = vi.spyOn(server, "request")
      .mockResolvedValueOnce({ thread: { id: "s", historyMode: "paginated" } })
      .mockResolvedValueOnce({ data: [3], nextCursor: "more" })
      .mockResolvedValueOnce({ data: [2], nextCursor: "older" })
      .mockResolvedValueOnce({ thread: { id: "old", historyMode: "legacy" } })
      .mockResolvedValueOnce({ thread: { id: "old", turns: [1, 2, 3] } });
    expect(await server.conversationTurns("s", 2)).toEqual([2, 3]);
    expect(rpc).toHaveBeenLastCalledWith("thread/turns/list", expect.objectContaining({ sortDirection: "desc", limit: 1, cursor: "more" }), undefined);
    expect(await server.conversationTurns("old", 1)).toEqual([3]);
  });

  it("requires login and an idle source, then routes the new thread only to the selected account", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "continue-"));
    const api = new CodexProcess(), official = new CodexProcess();
    const profiles = new CodexProfiles({ api, official });
    const previous = config.dataDir;
    try {
      config.dataDir = dir;
      const policy = { sandbox: { type: "dangerFullAccess" }, approvalPolicy: "never" };
      const rpc = vi.spyOn(api, "request").mockImplementation(async (method) => method === "thread/resume"
        ? policy : { thread: { id: "s", cwd: dir, model: "old-model", turns: [turn] } });
      const target = vi.spyOn(official, "request").mockResolvedValueOnce({ account: null });
      await expect(profiles.continueThread("s", { profile: "api" })).rejects.toThrow("另一个");
      await expect(profiles.continueThread("s", { profile: "official" })).rejects.toThrow("登录");
      vi.spyOn(api, "activeTurnId").mockReturnValueOnce("busy");
      await expect(profiles.continueThread("s", { profile: "official" })).rejects.toThrow("任务");
      target.mockResolvedValueOnce({ account: { type: "chatgpt" } })
        .mockResolvedValueOnce({ thread: { id: "new" }, model: "new-model", ...policy })
        .mockResolvedValue({ thread: { id: "new", cwd: dir, turns: [turn] } });
      const result = await profiles.continueThread("s", { profile: "official", model: "new-model" });
      expect(result.thread).toMatchObject({ id: "new", profile: "official", cwd: dir });
      expect(profiles.forThread("s")).toBe(api);
      expect(profiles.forThread("new")).toBe(official);
      expect(rpc).toHaveBeenCalledWith("thread/resume", { threadId: "s", excludeTurns: true });
      expect(target).toHaveBeenCalledWith("thread/fork", expect.objectContaining({ model: "new-model", cwd: await realpath(dir),
        deferGoalContinuation: true, sandbox: "danger-full-access", approvalPolicy: "never" }));
      const changed = { sandbox: "workspaceWrite", approvalPolicy: "untrusted" };
      vi.spyOn(official, "runtimeSettings").mockReturnValue(changed);
      rpc.mockResolvedValueOnce({ thread: { id: "back" }, sandbox: { type: "workspaceWrite" }, approvalPolicy: "untrusted" })
        .mockResolvedValue({ thread: { id: "back", cwd: dir, turns: [turn] } });
      const back = await profiles.continueThread("new", { profile: "api" });
      expect(back.thread.runtimeSettings).toMatchObject(changed);
      expect(rpc).toHaveBeenCalledWith("thread/fork", expect.objectContaining({ sandbox: "workspace-write", approvalPolicy: "untrusted" }));
      await expect(profiles.continueThread("new", { profile: "api" })).rejects.toThrow("目标账号未应用");
      expect(target.mock.calls.some(([method]) => method === "turn/start")).toBe(false);
      expect(await readdir(dir)).toEqual([]);
    } finally {
      config.dataDir = previous;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
