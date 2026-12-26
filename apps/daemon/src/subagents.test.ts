import { expect, it, vi } from "vitest";
import { CodexProcess } from "./codex.js";
import { listSubagents, previewSubagent, subagentProcessPage, subagentTimeline } from "./subagents.js";
import { structuredItem } from "./runtimeMapping.js";

const worker = { id: "worker", parentThreadId: null, historyMode: "paginated", preview: "task",
  source: { subAgent: { thread_spawn: { parent_thread_id: "parent", agent_nickname: "Ada" } } }, private: "excluded" };

it("finds current and archived direct children, including nested parent fields", async () => {
  const request = vi.fn().mockResolvedValueOnce({ data: [worker, { id: "other", parentThreadId: "wrong" }], nextCursor: "next" })
    .mockResolvedValueOnce({ data: [worker] }).mockResolvedValueOnce({ data: [{ id: "old", parentThreadId: "parent" }] });
  const rows = await listSubagents({ request }, "parent");
  expect(rows).toMatchObject([{ id: "worker", name: "Ada" }, { id: "old", archived: true }]);
  expect(JSON.stringify(rows)).not.toContain("excluded");
  expect(request.mock.calls[1]?.[1]).toMatchObject({ cursor: "next", useStateDbOnly: true, parentThreadId: "parent" });
});

it("maps lifecycle events and state-only receivers independently of tool completion", () => {
  expect(structuredItem({ type: "subAgentActivity", agentThreadId: "w", agentPath: "/root/test", kind: "started", model: "model" }))
    .toMatchObject({ agentThreads: [{ id: "w", name: "/root/test", status: "running", model: "model" }] });
  expect(structuredItem({ type: "collabAgentToolCall", receiverThreadIds: [], status: "completed", agentsStates: { a: { status: "running" } } }))
    .toMatchObject({ agentThreads: [{ id: "a", status: "running" }] });
});

it("previews only public actions and answers without resuming a child", async () => {
  const request = vi.fn().mockResolvedValueOnce({ thread: worker })
    .mockResolvedValueOnce({ data: [{ id: "turn", status: "completed", items: [{ type: "agentMessage", phase: "final_answer", text: "OK" }] }] })
    .mockResolvedValueOnce({ data: [
      { item: { type: "commandExecution", command: "pwd", aggregatedOutput: "excluded" } },
      { item: { type: "reasoning", text: "excluded" } },
      { item: { type: "agentMessage", text: "inspecting", phase: "commentary" } },
    ] });
  const preview = await previewSubagent({ request }, "parent", "worker");
  expect(preview).toMatchObject({ status: "completed", message: "OK", progress: "inspecting", actions: [{ label: "pwd" }] });
  expect(JSON.stringify(preview)).not.toContain("excluded");
  expect(request.mock.calls.map(call => call[0])).toEqual(["thread/read", "thread/turns/list", "thread/items/list"]);
});

it("rejects unrelated children and keeps the summary on detail errors", async () => {
  const request = vi.fn().mockResolvedValueOnce({ thread: worker });
  await expect(previewSubagent({ request }, "other", "worker")).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(1);
  request.mockResolvedValueOnce({ thread: worker }).mockResolvedValueOnce({ data: [{ id: "turn", status: "failed", error: { message: "timeout" } }] }).mockRejectedValueOnce(new Error());
  expect(await previewSubagent({ request }, "parent", "worker")).toMatchObject({ error: "timeout", partial: true });
});

it("reads multiple worker turns, including completed actions and on-demand pages, without taking control", async () => {
  const server = new CodexProcess();
  const user = { id: "u", type: "userMessage", content: [{ type: "text", text: "inspect" }] };
  const answer = { id: "a", type: "agentMessage", phase: "final_answer", text: "Done" };
  const command = { id: "cmd", type: "commandExecution", command: "pwd", aggregatedOutput: "output", exitCode: 0 };
  const hidden = { type: "reasoning", id: "r", text: "excluded" };
  const request = vi.spyOn(server, "request").mockResolvedValueOnce({ thread: worker })
    .mockResolvedValueOnce({ data: [
      { id: "old", status: "completed", items: [{ ...user, id: "first" }] },
      { id: "new", status: "completed", items: [user, answer] },
    ] })
    .mockResolvedValueOnce({ data: [answer, hidden, command, user].map(item => ({ turnId: "new", item })) });
  const view = await subagentTimeline(server, "parent", "worker");
  expect(view).toMatchObject({ status: "completed", paginated: true, items: [
    { id: "first", deferredProcess: true }, { id: "u" },
    { kind: "command", output: "output", exitCode: 0 }, { id: "a" },
  ] });
  expect(JSON.stringify(view)).not.toContain("excluded");
  expect(request.mock.calls.map(c => c[0])).toEqual(["thread/read", "thread/turns/list", "thread/items/list"]);
  request.mockResolvedValueOnce({ thread: worker }).mockResolvedValueOnce({
    data: [hidden, command].map(item => ({ turnId: "old", item })), nextCursor: "next",
  });
  const page = await subagentProcessPage(server, "parent", "worker", "old");
  expect(page).toMatchObject({ items: [{ kind: "command" }], nextCursor: "next" });
  request.mockResolvedValue({ thread: worker });
  await expect(subagentProcessPage(server, "wrong", "worker", "old")).rejects.toThrow("不属于");
  await expect(subagentTimeline(server, "wrong", "worker")).rejects.toThrow("不属于");
});

it("renders legacy worker changes and errors through read-only history", async () => {
  const server = new CodexProcess();
  const thread = { ...worker, historyMode: "legacy" };
  const request = vi.spyOn(server, "request").mockResolvedValueOnce({ thread })
    .mockResolvedValueOnce({ thread: { ...thread, turns: [{ id: "one", status: "failed", error: { message: "timeout" },
      items: [{ id: "change", type: "fileChange", changes: [{ path: "report.md", diff: "+done" }] }] }] } });
  const view = await subagentTimeline(server, "parent", "worker");
  expect(view).toMatchObject({ status: "failed", paginated: false, items: [
    { kind: "file_change", path: "report.md", diff: "+done" }, { kind: "system", text: "timeout" },
  ] });
  expect(request.mock.calls.map(c => c[0])).toEqual(["thread/read", "thread/read"]);
});
