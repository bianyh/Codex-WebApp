import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import type { ThreadSnapshot } from "./types.js";
import { applyDelayedPreview, restoreToolHistory, retainLiveTail, retainProcessItems } from "./processHistory.js";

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
