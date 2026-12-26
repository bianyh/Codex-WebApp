import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import type { ThreadSnapshot } from "./types.js";
import { applyDelayedPreview, legacyProcessPage, restoreToolHistory, retainLiveTail, retainProcessItems } from "./processHistory.js";

function history(): ThreadSnapshot {
  return { thread: { id: "t", title: "T", status: "completed" }, pendingRequests: [], items: [
    { id: "u", turnId: "one", kind: "user" },
    { id: "c", turnId: "one", kind: "agent", status: "commentary" },
    { id: "a", turnId: "one", kind: "agent", status: "final_answer" },
  ] };
}

it("fills missing tools once without reviving reverted turns or replacing newer details", () => {
  const fresh = history(), old = history();
  old.items.push({ id: "x", turnId: "one", kind: "command" }, { id: "y", turnId: "gone", kind: "command" });
  retainProcessItems(fresh, old);
  retainProcessItems(fresh, old);
  expect(fresh.items.map(i => i.id)).toEqual(["u", "c", "x", "a"]);
});

it("does not append stale cached commands to a sliding history page", () => {
  const fresh = history(), old = history();
  old.items = Array.from({ length: 500 }, (_, i) => ({ id: String(i), kind: "command", turnId: "one" }));
  old.items.push({ id: "live", kind: "agent", turnId: "one", status: "commentary" });
  fresh.items = old.items.slice(-61, -1);
  retainLiveTail(fresh, old, "one");
  expect(fresh.items).toEqual(old.items.slice(-61));
  const newer = history();
  newer.items = [{ id: "newest", kind: "command", turnId: "one", createdAt: "2026-12-01T00:00:00Z" }];
  retainLiveTail(newer, fresh, "one");
  expect(newer.items.map(item => item.id)).toEqual(["newest"]);
});

it("rejects a delayed preview when the runtime has moved to another turn", () => {
  const initial = history(), updated = history();
  initial.thread.activeTurnId = "two";
  initial.items.push({ id: "new", kind: "user", turnId: "two" });
  expect(applyDelayedPreview(initial, updated, "one")).toBe(false);
  expect(initial.items.at(-1)?.id).toBe("new");
});

it("recovers legacy tool names only for matching visible turns and ignores incomplete lines", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "tool-history-"));
  try {
    const snap = history();
    const file = snap.thread.rolloutPath = path.join(dir, "history.jsonl");
    await writeFile(file, [
      { type: "event_msg", payload: { type: "task_started", turn_id: "one" } },
      { type: "response_item", payload: { type: "custom_tool_call", name: "exec", call_id: "1", input: "PRIVATE" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "gone" } },
      { type: "response_item", payload: { type: "function_call", name: "PRIVATE", call_id: "2" } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n{");
    await restoreToolHistory(snap);
    await restoreToolHistory(snap);
    expect(snap.items.map(i => i.id)).toEqual(["u", "c", "rollout-tool-1", "a"]);
    expect(JSON.stringify(snap)).not.toContain("PRIVATE");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("pages an old linked legacy turn beyond the preview window in public message order", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "old-history-"));
  try {
    const snap = history();
    snap.items[1]!.text = "progress";
    snap.items.splice(2, 0, { id: "compact", kind: "compaction", turnId: "one" });
    const file = snap.thread.rolloutPath = path.join(dir, "history.jsonl");
    const rows = [
      { type: "event_msg", payload: { type: "task_started", turn_id: "one" } },
      ...Array.from({ length: 61 }, (_, i) => ({ type: "response_item", payload: {
        type: "custom_tool_call", name: "exec", call_id: String(i), input: "PRIVATE",
      } })),
      { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "60", output: "PRIVATE" } },
      { type: "event_msg", payload: { type: "agent_message", message: "progress" } },
      { type: "response_item", payload: { type: "reasoning", content: "x".repeat(8 * 1024 * 1024) } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "other" } },
      { type: "response_item", payload: { type: "function_call", name: "PRIVATE", call_id: "other" } },
    ];
    await writeFile(file, rows.map(row => JSON.stringify(row)).join("\n"));
    const tail = await legacyProcessPage(snap, "one", undefined, true);
    expect(tail.items).toHaveLength(60);
    expect(tail.items.slice(-3).map(item => item.id)).toEqual(["rollout-tool-60", "c", "compact"]);
    expect(tail.items.at(-3)?.status).toBe("已返回");
    expect(JSON.stringify(tail)).not.toContain("PRIVATE");
    const rest = await legacyProcessPage(snap, "one", tail.nextCursor!, true);
    expect(rest.items.map(item => item.id)).toEqual(["rollout-tool-0", "rollout-tool-1", "rollout-tool-2"]);
    expect(rest.nextCursor).toBeNull();
    expect(snap.items).toHaveLength(4);
    await expect(legacyProcessPage(snap, "gone")).rejects.toThrow("不存在");
    await expect(legacyProcessPage(snap, "one", "-1")).rejects.toThrow("分页");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
