import { describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CodexProcess, errorTextFromRaw, itemFromRaw, planFromRaw, snapshotFromRaw, summaryFromRaw, tokenUsageFromRaw, userInputFromTurn } from "./codex.js";
import { ExternalCodexController } from "./externalCodex.js";
import { CodexFrameTooLarge } from "./codexJsonl.js";
import {
  parseLatestRolloutActivity,
  ThreadActivityTracker,
} from "./threadActivity.js";

describe("Codex protocol mapping", () => {
  it("keeps surrounding history and the turn status when an item cannot be mapped", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const snapshot = snapshotFromRaw({ id: "t", turns: [{ id: "turn", status: "completed", items: [
        { id: "u", type: "userMessage", content: "hello" },
        { id: "broken", type: { toString: null }, text: "private" },
        { id: "a", type: "agentMessage", text: "done" },
      ] }] });
      expect(snapshot.items).toMatchObject([
        { id: "u", text: "hello" }, { id: "broken", kind: "unknown", turnId: "turn" },
        { id: "a", text: "done", status: "final_answer" },
      ]);
      expect(JSON.stringify([snapshot, warn.mock.calls])).not.toContain("private");
    } finally { warn.mockRestore(); }
  });

  it("does not retain redundant image bytes in snapshots or live notifications", () => {
    const item = { id: "i", type: "imageGeneration", savedPath: "/tmp/file.png", result: "a".repeat(80) };
    expect(itemFromRaw(item)).toMatchObject({ path: item.savedPath, imageData: undefined });
    const adapter = new CodexProcess();
    const receive = vi.fn();
    adapter.onEvent(receive);
    adapter["handleLine"](JSON.stringify({ method: "item/completed", params: { item } }));
    adapter["handleLine"](JSON.stringify({ method: "turn/completed", params: { turn: { items: [item] } } }));
    expect(receive).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(receive.mock.calls)).not.toContain(item.result);
    expect(receive.mock.calls[0]?.[0].event.item.savedPath).toBe(item.savedPath);
  });

  it("uses the model name, not its provider label", () => {
    expect(summaryFromRaw({ id: "t", model: "new-model", modelProvider: "openai" }).model).toBe("new-model");
    expect(summaryFromRaw({ id: "t", modelProvider: "openai" }).model).toBeUndefined();
  });
  it("does not label unfinished legacy agent messages as final", () => {
    expect(snapshotFromRaw({ id: "t", turns: [{ id: "turn", status: "inProgress", items: [{ type: "agentMessage", id: "a", text: "Working" }] }] }).items[0]?.status).toBeUndefined();
  });
  it("maps current plans and token usage in the daemon", () => {
    expect(planFromRaw([{ step: "done", status: "completed" }])).toEqual([{ text: "done", completed: true }]);
    expect(tokenUsageFromRaw({ total: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } })).toEqual({ input: 2, output: 3, total: 5 });
  });
  it("maps uploaded attachments to native Codex user input", () => {
    expect(userInputFromTurn({
      text: "inspect these",
      attachments: [
        { name: "screen.png", path: "/tmp/screen.png", mime: "image/png", size: 10, kind: "image" },
        { name: "notes.txt", path: "/tmp/notes.txt", mime: "text/plain", size: 20, kind: "file" },
      ],
    })).toEqual([
      { type: "text", text: "inspect these", text_elements: [] },
      { type: "localImage", path: "/tmp/screen.png" },
      { type: "mention", name: "notes.txt", path: "/tmp/notes.txt" },
    ]);
  });

  it("maps thread summaries into stable UI fields", () => {
    const result = summaryFromRaw({ id: "thread-1", preview: "hello", cwd: "/workspace", status: { type: "notLoaded" }, updatedAt: 1_700_000_000 });
    expect(result).toMatchObject({ id: "thread-1", title: "hello", cwd: "/workspace", status: "idle" });
    expect(result.updatedAt).toBe("2023-11-14T22:13:20.000Z");
  });

  it("attaches a normalized timestamp when mapping timeline items", () => {
    expect(itemFromRaw({ type: "userMessage", id: "u1", content: [{ type: "text", text: "hello" }] }, "2024-01-02T03:04:05.000Z")).toMatchObject({
      kind: "user",
      createdAt: "2024-01-02T03:04:05.000Z",
    });
    expect(itemFromRaw({ type: "agentMessage", id: "a1", text: "hello", createdAt: 1_704_164_645 })).toMatchObject({
      kind: "agent",
      createdAt: "2024-01-02T03:04:05.000Z",
    });
  });

  it("uses 0.169 item lifecycle timestamps instead of the turn or receipt time", () => {
    const startedAtMs = 1_704_164_645_321;
    const snapshot = snapshotFromRaw({ id: "t", turns: [{ id: "turn", status: "completed", startedAt: 1_704_164_600, items: [
      { type: "userMessage", id: "u", startedAtMs, content: [{ type: "text", text: "Hello" }] },
      { type: "agentMessage", id: "a", startedAtMs: startedAtMs + 1000, completedAtMs: startedAtMs + 9000, text: "Done", phase: "final_answer" },
    ] }] });
    expect(snapshot.items.map((item) => item.createdAt)).toEqual(["2024-01-02T03:04:05.321Z", "2024-01-02T03:04:06.321Z"]);
  });

  it.each(["hide", "block"])("honors the 0.170 %s display mode in history and live events", (mode) => {
    const item = { type: "agentMessage", id: "a", text: "Withheld response", phase: "final_answer", startedAtMs: 1_704_164_645_321, moderation: { moderated: true, display: { mode, version: 1 } } };
    const notice = "Codex 未公开显示这条回复。";
    expect(itemFromRaw(item)).toMatchObject({ text: notice, createdAt: "2024-01-02T03:04:05.321Z" });
    expect(itemFromRaw({ ...item, moderation: { moderated: false, display: { mode: "show", version: 1 } } }).text).toBe(item.text);
    const adapter = new CodexProcess();
    const listener = vi.fn();
    adapter.onEvent(listener);
    adapter["handleLine"](JSON.stringify({ method: "item/completed", params: { threadId: "t", turnId: "turn", item } }));
    adapter["handleLine"](JSON.stringify({ method: "turn/completed", params: { threadId: "t", turn: { id: "turn", items: [item] } } }));
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener.mock.calls[0]?.[0].event.item).toEqual({ type: "agentMessage", id: "a", phase: "final_answer", startedAtMs: item.startedAtMs, completedAtMs: undefined, text: notice });
    expect(listener.mock.calls[1]?.[0].event.turn.items[0].text).toBe(notice);
    expect(JSON.stringify(listener.mock.calls)).not.toContain(item.text);
  });

  it("keeps approval and user-input waits as active statuses", () => {
    expect(summaryFromRaw({ id: "approval", status: { type: "active", activeFlags: ["waitingOnApproval"] } }).status).toBe("waiting_approval");
    expect(summaryFromRaw({ id: "input", status: { type: "active", activeFlags: ["waitingOnUserInput"] } }).status).toBe("waiting_input");
  });

  it("retains the advertised format when a pending dynamic tool request is restored", () => {
    const adapter = new CodexProcess();
    adapter["handleLine"](JSON.stringify({
      id: 7,
      method: "item/tool/call",
      params: { threadId: "t", tool: "example", arguments: {}, supportedResultFormat: "structuredContent" },
    }));
    expect(adapter.getPendingRequests("t")).toMatchObject([
      { id: 7, kind: "tool_call", tool: "example", supportedResultFormat: "structuredContent" },
    ]);
  });

  it("maps common app-server items without exposing raw protocol to the UI", () => {
    expect(itemFromRaw({ type: "userMessage", id: "u1", content: [{ type: "text", text: "hello" }] })).toMatchObject({ id: "u1", kind: "user", text: "hello" });
    expect(itemFromRaw({ type: "commandExecution", id: "c1", command: "ls", aggregatedOutput: "file.txt", status: "completed" })).toMatchObject({ id: "c1", kind: "command", command: "ls", output: "file.txt" });
    expect(itemFromRaw({ type: "futureItem", id: "x1" })).toMatchObject({ id: "x1", kind: "unknown", title: "futureItem" });
  });

  it("extracts useful details from failed Codex turns", () => {
    expect(errorTextFromRaw({ message: "context window exceeded", additionalDetails: "Try a shorter prompt" })).toBe("context window exceeded\nTry a shorter prompt");
    expect(errorTextFromRaw({ codexErrorInfo: "serverOverloaded" })).toBe("serverOverloaded");
    expect(errorTextFromRaw(undefined)).toBe("Codex 执行失败，未返回详细错误信息");
  });

  it("extracts changed files and diffs from completed fileChange items", () => {
    expect(itemFromRaw({ type: "fileChange", id: "f1", status: "completed", changes: [{ path: "src/app.ts", kind: "update", diff: "@@ -1 +1 @@" }] })).toMatchObject({ id: "f1", kind: "file_change", path: "src/app.ts", diff: "@@ -1 +1 @@", metadata: { changes: [{ path: "src/app.ts", kind: "update" }] } });
  });
});

describe("history and resend compatibility", () => {
  it.each(["inProgress", "interrupted", "failed"])("keeps a mid-turn final answer before newer %s work", async status => {
    const server = new CodexProcess();
    vi.spyOn(server, "request")
      .mockResolvedValueOnce({ thread: { id: "t", historyMode: "paginated" } })
      .mockResolvedValueOnce({ data: [{ id: "x", status, itemsView: "summary", items: [
        { type: "userMessage", id: "u" },
        { type: "agentMessage", id: "a", phase: "final_answer", startedAtMs: 1700000000000 },
      ] }] })
      .mockResolvedValueOnce({ data: [
        { turnId: "x", startedAtMs: 1700018000000, item: { id: "cmd", type: "commandExecution", aggregatedOutput: "fresh" } },
        { turnId: "x", startedAtMs: 1700017999000, item: { id: "msg", type: "agentMessage", phase: "commentary" } },
      ], nextCursor: "older" });
    const preview = await server.readPreview("t");
    expect(preview.items.map(item => item.id)).toEqual(["u", "a", "msg", "cmd"]);
    expect(preview.items.at(-1)).toMatchObject({ createdAt: new Date(1700018000000).toISOString(), output: "fresh" });
    expect(preview.thread.activeTurnId).toBe(status === "inProgress" ? "x" : undefined);
  });

  it("looks up a running turn even before the summary index includes it", async () => {
    const server = new CodexProcess();
    server.recordRuntimeResult("turn/start", "t", { turn: { id: "new" } });
    const rpc = vi.spyOn(server, "request")
      .mockResolvedValueOnce({ thread: { id: "t", historyMode: "paginated" } })
      .mockResolvedValueOnce({ data: [{ id: "old", status: "completed", items: [{ id: "old-u", type: "userMessage" }] }] })
      .mockResolvedValueOnce({ data: [
        { turnId: "new", item: { id: "latest", type: "commandExecution" } },
        { turnId: "new", item: { id: "u", type: "userMessage" } },
      ] });
    const preview = await server.readPreview("t");
    expect(preview.thread.activeTurnId).toBe("new");
    expect(preview.items.map(item => item.id)).toEqual(["old-u", "u", "latest"]);
    expect(rpc).toHaveBeenLastCalledWith("thread/items/list", expect.objectContaining({ turnId: "new" }), expect.any(Number));
  });

  it("renders a slow page after first paint without losing newer live events or changing ownership", async () => {
    vi.useFakeTimers();
    try {
      const server = new CodexProcess();
      server.recordRuntimeResult("turn/start", "t", { turn: { id: "x" } });
      const rpc = vi.spyOn(server, "request")
        .mockResolvedValueOnce({ thread: { id: "t", historyMode: "paginated" } })
        .mockResolvedValueOnce({ data: [{ id: "x", status: "completed", items: [{ id: "u", type: "userMessage" }] }] })
        .mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve({
          data: [{ turnId: "x", startedAtMs: 1700000000000, item: { id: "cmd", type: "commandExecution" } }], nextCursor: "before",
        }), 800)));
      const publish = vi.fn();
      const reading = server.readPreview("t", publish);
      await vi.advanceTimersByTimeAsync(501);
      const preview = await reading;
      expect(preview.items[0]?.recentProcessState).toBe("loading");
      expect(publish).not.toHaveBeenCalled();
      preview.items.push({ turnId: "x", id: "live", kind: "agent", text: "streaming", createdAt: new Date(1700000000300).toISOString() });
      preview.thread.status = "waiting_approval";
      await vi.advanceTimersByTimeAsync(300);
      expect(publish).toHaveBeenCalledExactlyOnceWith(preview);
      expect(preview.items.map(item => item.id)).toEqual(["u", "cmd", "live"]);
      expect(preview.items[0]?.deferredProcessCursor).toBe("before");
      expect(preview.items[0]?.recentProcessState).toBeUndefined();
      expect(preview.thread.status).toBe("waiting_approval");
      expect(rpc).toHaveBeenCalledTimes(3);
    } finally { vi.useRealTimers(); }
  });

  it("leaves a retry action when the recent page is unavailable", async () => {
    const server = new CodexProcess();
    vi.spyOn(server, "request")
      .mockResolvedValueOnce({ thread: { id: "t", historyMode: "paginated" } })
      .mockResolvedValueOnce({ data: [{ id: "x", status: "inProgress", items: [{ id: "u", type: "userMessage" }] }] })
      .mockRejectedValueOnce(new Error("RPC timeout: thread/items/list"));
    expect((await server.readPreview("t", vi.fn())).items[0]).toMatchObject({ deferredProcess: true, recentProcessState: "failed" });
  });

  it("opens an active turn from its newest items without requesting a whole turn", async () => {
    const server = new CodexProcess();
    const entry = (id: string) => ({ turnId: "x", item: { id, type: "commandExecution" } });
    const rpc = vi.spyOn(server, "request")
      .mockResolvedValueOnce({ thread: { id: "t", historyMode: "paginated" } })
      .mockResolvedValueOnce({ data: [{ id: "x", status: "inProgress", itemsView: "summary", items: [{ id: "u", type: "userMessage" }] }] })
      .mockResolvedValueOnce({ data: [entry("4"), entry("3")], nextCursor: "older" })
      .mockRejectedValueOnce(new CodexFrameTooLarge())
      .mockResolvedValueOnce({ data: [entry("2"), entry("1")], nextCursor: "oldest" });
    const snapshot = await server.readPreview("t");
    expect(snapshot.thread.activeTurnId).toBe("x");
    expect(snapshot.items.map(item => item.id)).toEqual(["u", "3", "4"]);
    expect(snapshot.items[0]).toMatchObject({ deferredProcess: true, deferredProcessCursor: "older" });
    expect(rpc).toHaveBeenLastCalledWith("thread/items/list", { threadId: "t", turnId: "x", sortDirection: "desc", cursor: null, limit: 60 }, expect.any(Number));
    const page = await server.processPage("t", "x", "older", true);
    expect(page.items.map(item => item.id)).toEqual(["1", "2"]);
    expect(page.nextCursor).toBe("oldest");
    expect(rpc).toHaveBeenLastCalledWith("thread/items/list", { threadId: "t", turnId: "x", sortDirection: "desc", cursor: "older", limit: 30 }, expect.any(Number));
  });

  it("rejects only the oversized RPC and falls back to summaries", async () => {
    const server = new CodexProcess();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const resolved = vi.fn(), rejected = vi.fn();
    try {
      for (const id of [1, 2]) server["waiters"].set(id, { resolve: resolved, reject: rejected, timer: setTimeout(() => {}, 500) });
      server["handleOversize"](undefined);
      server["handleOversize"](1);
      server["handleLine"]('{"id":2,"result":"ok"}');
      expect(rejected).toHaveBeenCalledExactlyOnceWith(expect.any(CodexFrameTooLarge));
      expect(resolved).toHaveBeenCalledExactlyOnceWith("ok");
      expect(server["waiters"].size).toBe(0);
      vi.spyOn(server, "request")
        .mockRejectedValueOnce(new CodexFrameTooLarge())
        .mockResolvedValueOnce({ data: [{ id: "turn", items: [{ type: "userMessage", id: "prompt" }] }] });
      await expect(server.readThread("t", { id: "t", historyMode: "paginated" })).resolves.toMatchObject({
        historyDetail: "summary", items: [{id:"prompt"}],
      });
    } finally { warn.mockRestore(); }
  });

  it("defers completed process data, scopes item pages to a turn and skips duplicate answers", async () => {
    const server = new CodexProcess();
    const rpc = vi.spyOn(server, "request")
      .mockResolvedValueOnce({ thread: { id: "t", historyMode: "paginated" } })
      .mockResolvedValueOnce({ data: [{ id: "x", status: "completed", itemsView: "summary", items: [{ id: "u", type: "userMessage" }] }] })
      .mockResolvedValueOnce({ data: [
        { turnId: "other", item: { type: "commandExecution", id: "foreign" } },
        { turnId: "x", item: { type: "agentMessage", phase: "final_answer", id: "a" } },
        { turnId: "x", item: { type: "commandExecution", id: "c", aggregatedOutput: "test" } },
      ], nextCursor: "next" });
    expect((await server.readPreview("t")).items[0]?.deferredProcess).toBe(true);
    expect(rpc).toHaveBeenLastCalledWith("thread/turns/list", expect.objectContaining({ itemsView: "summary" }), undefined);
    expect(await server.processPage("t", "x")).toMatchObject({ items: [{ id: "c", output: "test" }], nextCursor: "next" });
  });
  it("returns empty history for a new, unmaterialized paginated thread", async () => {
    const process = new CodexProcess();
    vi.spyOn(process, "request").mockImplementation(async (method) => {
      if (method === "thread/read") return { thread: { id: "new", historyMode: "paginated" } };
      throw new Error("thread new is not materialized yet; thread/turns/list is unavailable before first user message");
    });
    await expect(process.readThread("new")).resolves.toMatchObject({ thread: { id: "new" }, items: [] });
  });
  it("keeps the original rollback method when an older server supports it", async () => {
    const process = new CodexProcess();
    const rpc = vi.spyOn(process, "request").mockImplementation(async (method) => {
      if (method === "thread/read") return { thread: { id: "t", turns: [{ id: "last", status: "completed", items: [] }] } };
      return {};
    });
    expect((await process.rollbackLastTurn("t")).thread.id).toBe("t");
    expect(rpc).toHaveBeenCalledWith("thread/rollback", { threadId: "t", numTurns: 1 });
    expect(rpc.mock.calls.some(([method]) => method === "thread/fork")).toBe(false);
  });
  it("selects the most recent native summary turn without reading full history before revert", async () => {
    const process = new CodexProcess();
    const rpc = vi.spyOn(process, "request").mockImplementation(async (method, params) => {
      const input = params as Record<string, unknown>;
      if (method === "thread/read") return { thread: { id: "t", historyMode: "paginated" } };
      if (method === "thread/turns/list") return input.itemsView === "summary" && input.sortDirection === "desc"
        ? { data: [{ id: "last", status: "completed", items: [] }], nextCursor: "older" }
        : { data: [{ id: "first", status: "completed", items: [] }], nextCursor: null };
      return {};
    });
    const result = await process.rollbackLastTurn("t");
    expect(result.thread.id).toBe("t");
    expect(rpc).toHaveBeenCalledWith("thread/turns/list", { threadId: "t", limit: 1, sortDirection: "desc", itemsView: "summary" });
    expect(rpc).toHaveBeenCalledWith("thread/revert", { threadId: "t", beforeTurnId: "last" });
    expect(rpc.mock.calls.some(([method]) => method === "thread/rollback")).toBe(false);
  });
  it("keeps recent full turns in chronological order when an older page stalls", async () => {
    const adapter = new CodexProcess();
    const rpc = vi.spyOn(adapter, "request").mockImplementation(async (method, params) => {
      if (method === "thread/read") return { thread: { id: "t", historyMode: "paginated" } };
      const { cursor, itemsView } = params as { cursor?: string; itemsView: string };
      if (itemsView === "summary") return { data: ["old", "new"].map(id => ({ id, items: [{ type: "userMessage", id }] })) };
      if (cursor) throw new Error("RPC timeout: thread/turns/list");
      return { data: [{ id: "new", items: [{ id: "c", type: "commandExecution", command: "pwd" }] }], nextCursor: "older" };
    });
    expect((await adapter.readThread("t")).items.map(i => i.id)).toEqual(["old", "c"]);
    expect(rpc).toHaveBeenCalledWith("thread/turns/list", expect.objectContaining({ itemsView: "full", sortDirection: "desc" }), expect.any(Number));
  });
  it("falls back to every summary page after a stalled full page and coalesces concurrent reads", async () => {
    const process = new CodexProcess();
    const rpc = vi.spyOn(process, "request").mockImplementation(async (method, params) => {
      const { itemsView, cursor } = params as { itemsView?: string; cursor?: string };
      if (method === "thread/read") return { thread: { id: "large-branch", historyMode: "paginated" } };
      if (itemsView === "full" && !cursor) return { data: [{ id: "obsolete", items: [] }], nextCursor: "stalled" };
      if (itemsView === "full") throw new Error("RPC timeout: thread/turns/list");
      return cursor
        ? { data: [{ id: "latest", status: "completed", items: [{ id: "reply", type: "agentMessage", text: "Latest reply" }] }] }
        : { data: [{ id: "earlier", status: "completed", items: [{ id: "prompt", type: "userMessage", content: [{ type: "text", text: "Prompt" }] }] }], nextCursor: "more" };
    });
    const [first, second] = await Promise.all([process.readThread("large-branch"), process.readThread("large-branch")]);
    expect(first).not.toBe(second);
    expect(first).toMatchObject({ historyDetail: "summary", items: [{ turnId: "earlier", text: "Prompt" }, { turnId: "latest", text: "Latest reply", status: "final_answer" }] });
    expect(second).toEqual(first);
    expect(rpc.mock.calls.filter(([, params]) => (params as { itemsView?: string }).itemsView === "full")).toHaveLength(2);
    await process.readThread("large-branch");
    expect(rpc.mock.calls.filter(([, params]) => (params as { itemsView?: string }).itemsView === "full")).toHaveLength(2);
  });
  it("preserves legacy history by forking through the previous turn when rollback was removed", async () => {
    const process = new CodexProcess();
    const original = { id: "t", historyMode: "legacy", turns: [{ id: "first", status: "completed", items: [] }, { id: "last", status: "completed", items: [] }] };
    const rpc = vi.spyOn(process, "request").mockImplementation(async (method, params) => {
      const input = params as Record<string, unknown>;
      if (method === "thread/read") return { thread: input.threadId === "branch" ? { ...original, id: "branch", turns: original.turns.slice(0, 1) } : original };
      if (method === "thread/rollback") throw new Error("Invalid request: unknown variant `thread/rollback`");
      if (method === "thread/fork") return { thread: { id: "branch", turns: [] } };
      return {};
    });
    expect((await process.rollbackLastTurn("t")).thread.id).toBe("branch");
    expect(rpc).toHaveBeenCalledWith("thread/fork", { threadId: "t", lastTurnId: "first" });
    expect(rpc.mock.calls.some(([method]) => method === "thread/revert")).toBe(false);
  });
  it("does not fall back or truncate when rollback returns an operational failure", async () => {
    const process = new CodexProcess();
    const rpc = vi.spyOn(process, "request").mockImplementation(async (method) => {
      if (method === "thread/read") return { thread: { id: "t", historyMode: "legacy", turns: [{ id: "last", status: "completed", items: [] }] } };
      if (method === "thread/rollback") throw new Error("Thread is busy");
      return {};
    });
    await expect(process.rollbackLastTurn("t")).rejects.toThrow("Thread is busy");
    expect(rpc.mock.calls.some(([method]) => method === "thread/fork" || method === "thread/start")).toBe(false);
  });
});

describe("server-request lifecycle", () => {
  it("restores typed pending requests in snapshots and clears them on resolution", async () => {
    const process = new CodexProcess();
    const transport = process as unknown as { handleLine(line: string): void };
    transport.handleLine(JSON.stringify({ id: 42, method: "item/permissions/requestApproval", params: { threadId: "t", permissions: { network: { enabled: true }, fileSystem: null } } }));
    vi.spyOn(process, "request").mockResolvedValue({ thread: { id: "t", turns: [] } });
    expect((await process.readThread("t")).pendingRequests[0]).toMatchObject({ id: 42, kind: "permissions", permissions: { network: { enabled: true } } });
    transport.handleLine(JSON.stringify({ method: "serverRequest/resolved", params: { requestId: 42 } }));
    expect(process.getPendingRequests("t")).toEqual([]);
  });
  it("does not leave unsupported requests waiting forever", () => {
    const process = new CodexProcess();
    const events: string[] = [];
    process.onEvent((event) => events.push(event.sourceMethod));
    (process as unknown as { handleLine(line: string): void }).handleLine(JSON.stringify({ id: 43, method: "future/request", params: { threadId: "t" } }));
    expect(process.getPendingRequests("t")).toEqual([]);
    expect(events).toEqual(["configWarning"]);
  });
});

describe("cross-window thread activity", () => {
  it("recognizes an unfinished external turn from rollout events", () => {
    const text = [
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "old-turn" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "active-turn" } }),
      JSON.stringify({ type: "response_item", payload: { type: "reasoning" } }),
    ].join("\n");
    expect(parseLatestRolloutActivity("thread-1", text)).toEqual({ threadId: "thread-1", status: "running", activeTurnId: "active-turn" });
  });

  it("clears running state after completion or interruption", () => {
    const completed = `${JSON.stringify({ payload: { type: "task_started", turn_id: "turn-1" } })}\n${JSON.stringify({ payload: { type: "task_complete", turn_id: "turn-1" } })}`;
    const interrupted = `${JSON.stringify({ payload: { type: "task_started", turn_id: "turn-2" } })}\n${JSON.stringify({ payload: { type: "turn_aborted", turn_id: "turn-2" } })}`;
    expect(parseLatestRolloutActivity("thread-1", completed)?.status).toBe("idle");
    expect(parseLatestRolloutActivity("thread-1", interrupted)?.status).toBe("interrupted");
  });

  it("does not preserve a stale running status without a live owner", async () => {
    const tracker = new ThreadActivityTracker(
      () => false,
      async () => null,
    );
    await expect(
      tracker.inspect({
        id: "thread-1",
        title: "stale",
        status: "running",
      }),
    ).resolves.toMatchObject({
      status: "idle",
      canInterrupt: false,
      activeTurnId: undefined,
      activitySource: undefined,
    });
  });

  it("keeps a locally owned approval wait interruptible", async () => {
    const tracker = new ThreadActivityTracker(
      () => true,
      async () => null,
    );
    await expect(
      tracker.inspect({
        id: "thread-approval",
        title: "approval",
        status: "waiting_approval",
        activeTurnId: "turn-approval",
      }),
    ).resolves.toMatchObject({
      status: "waiting_approval",
      activeTurnId: "turn-approval",
      canInterrupt: true,
      activitySource: "console",
    });
  });

  it("recognizes an unfinished turn owned by an external app-server", async () => {
    const rolloutRoot = await mkdtemp(path.join(os.tmpdir(), "codex-rollout-"));
    const rolloutPath = path.join(rolloutRoot, "rollout-test.jsonl");
    await writeFile(
      rolloutPath,
      JSON.stringify({
        payload: { type: "task_started", turn_id: "app-server-turn" },
      }),
    );
    const tracker = new ThreadActivityTracker(
      () => false,
      async () => ({ active: false, kind: "app-server" }),
    );
    try {
      await expect(
        tracker.inspect({
          id: "thread-1",
          title: "app-server",
          status: "running",
          rolloutPath,
        }),
      ).resolves.toMatchObject({
        status: "running",
        activeTurnId: "app-server-turn",
        canInterrupt: true,
        activitySource: "external",
      });

      await writeFile(
        rolloutPath,
        [
          JSON.stringify({
            payload: { type: "task_started", turn_id: "app-server-turn" },
          }),
          JSON.stringify({
            payload: { type: "task_complete", turn_id: "app-server-turn" },
          }),
        ].join("\n"),
      );
      await expect(
        tracker.inspect({
          id: "thread-1",
          title: "app-server",
          status: "running",
          rolloutPath,
        }),
      ).resolves.toMatchObject({
        status: "idle",
        activeTurnId: undefined,
        canInterrupt: false,
        activitySource: undefined,
      });
    } finally {
      await rm(rolloutRoot, { recursive: true, force: true });
    }
  });

  it("shares one process scan and detects an interruptible external turn", async () => {
    const procRoot = await mkdtemp(path.join(os.tmpdir(), "codex-proc-"));
    const rolloutPath = path.join(
      procRoot,
      "home",
      ".codex",
      "sessions",
      "rollout-test.jsonl",
    );
    const ownerPid = 101;
    const inhibitorPid = 202;
    const ownerRoot = path.join(procRoot, String(ownerPid));
    const inhibitorRoot = path.join(procRoot, String(inhibitorPid));
    await mkdir(path.dirname(rolloutPath), { recursive: true });
    await writeFile(
      rolloutPath,
      JSON.stringify({
        payload: { type: "task_started", turn_id: "external-turn" },
      }),
    );
    await mkdir(path.join(ownerRoot, "fd"), { recursive: true });
    await mkdir(path.join(ownerRoot, "task", String(ownerPid)), {
      recursive: true,
    });
    await writeFile(
      path.join(ownerRoot, "cmdline"),
      "/usr/bin/codex\0--yolo\0test\0",
    );
    await writeFile(path.join(ownerRoot, "comm"), "codex\n");
    await writeFile(
      path.join(ownerRoot, "task", String(ownerPid), "children"),
      String(inhibitorPid),
    );
    let fallbackLink: string | undefined;
    try {
      await symlink(rolloutPath, path.join(ownerRoot, "fd", "9"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      fallbackLink = path.join(ownerRoot, "fd", "9");
      await writeFile(fallbackLink, rolloutPath);
    }
    await mkdir(path.join(inhibitorRoot, "task", String(inhibitorPid)), {
      recursive: true,
    });
    await writeFile(
      path.join(inhibitorRoot, "cmdline"),
      "/usr/bin/systemd-inhibit\0--why\0Codex is running an active turn\0",
    );
    await writeFile(
      path.join(inhibitorRoot, "task", String(inhibitorPid), "children"),
      "",
    );

    let discoveryCount = 0;
    const signals: Array<[number, NodeJS.Signals]> = [];
    const controller = new ExternalCodexController({
      procRoot,
      cacheMs: 10_000,
      discoverPids: async () => {
        discoveryCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return [ownerPid];
      },
      ...(fallbackLink ? { readLink: async (linkPath) => (linkPath === fallbackLink ? rolloutPath : "") } : {}),
      signalProcess: (pid, signal) => signals.push([pid, signal]),
    });

    try {
      const owners = await Promise.all(
        Array.from({ length: 40 }, () => controller.ownerFor(rolloutPath)),
      );
      expect(discoveryCount).toBe(1);
      expect(owners.every((owner) => owner?.pid === ownerPid && owner.active))
        .toBe(true);

      const tracker = new ThreadActivityTracker(
        () => false,
        (candidate) => controller.ownerFor(candidate),
      );
      await expect(
        tracker.inspect({
          id: "thread-1",
          title: "external",
          status: "running",
          rolloutPath,
        }),
      ).resolves.toMatchObject({
        status: "running",
        activeTurnId: "external-turn",
        canInterrupt: true,
        activitySource: "external",
      });

      await expect(controller.interrupt(rolloutPath)).resolves.toBe(true);
      expect(signals).toEqual([[ownerPid, "SIGINT"]]);
      await writeFile(path.join(ownerRoot, "cgroup"), "0::/user.slice/app.slice/codex-console-runtime.service\n");
      expect(await controller.ownerFor(rolloutPath, true)).toBeNull();
      expect(await controller.interrupt(rolloutPath, true)).toBe(false);
      expect(await controller.closeIdleOwner(rolloutPath)).toBe(false);
      expect(signals).toHaveLength(1);
    } finally {
      await rm(procRoot, { recursive: true, force: true });
    }
  });
});
