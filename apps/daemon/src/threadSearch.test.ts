import { describe, expect, it, vi } from "vitest";
import { CodexProcess } from "./codex.js";
import { CodexProfiles } from "./codexProfiles.js";
import { parsePlan } from "./searchAssistant.js";
import { searchInput } from "./searchTypes.js";

const input = searchInput.parse({ term: " 报表 ", folder: "project/pdf", profile: "official", archived: true, scope: "content" });
describe("thread search", () => {
  it("uses native full text, filters folders and dates, registers the owner and never returns raw turns", async () => {
    const official = new CodexProcess();
    const profiles = new CodexProfiles({ official });
    const row = { thread: { id: "a", name: "other", cwd: "D:\\Project\\PDF", turns: ["private"], updatedAt: 100 }, snippet: "报表" };
    const rpc = vi.spyOn(official, "request").mockResolvedValueOnce({ data: [], nextCursor: "page2" })
      .mockResolvedValueOnce({ data: [row, { ...row, thread: { ...row.thread, id: "b", updatedAt: 90 } },
        { ...row, thread: { ...row.thread, id: "c", cwd: "/elsewhere" } }], nextCursor: "more" });
    const result = await profiles.searchThreads({ ...input, since: 100000, until: 101000 });
    expect(rpc).toHaveBeenLastCalledWith("thread/search", expect.objectContaining({ archived: true, cursor: "page2", searchTerm: "报表" }), 20000);
    expect(result.hits.map(h => h.id)).toEqual(["a"]);
    expect(result.nextCursor).toBe("more");
    expect(JSON.stringify(result)).not.toContain("private");
    expect(profiles.forThread("a")).toBe(official);
  });
  it("uses fast metadata for folder-only queries", async () => {
    const official = new CodexProcess();
    const rpc = vi.spyOn(official, "request").mockResolvedValue({ data: [] });
    await new CodexProfiles({ official }).searchThreads({ ...input, term: "" });
    expect(rpc).toHaveBeenCalledWith("thread/list", expect.objectContaining({ useStateDbOnly: true }));
  });
  it("only accepts search hints from the assistant", () => {
    expect(parsePlan('{"term":"PDF","folder":"","reply":"查找 PDF"}').term).toBe("PDF");
    expect(() => parsePlan('{"term":"","folder":"","reply":"ok","command":"ls"}')).toThrow();
  });
});
