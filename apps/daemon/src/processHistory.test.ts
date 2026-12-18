import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import type { ThreadSnapshot } from "./types.js";
import { restoreToolHistory, retainProcessItems } from "./processHistory.js";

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
