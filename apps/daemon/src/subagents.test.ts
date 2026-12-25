import { expect, it, vi } from "vitest";
import { listSubagents, previewSubagent } from "./subagents.js";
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
