import { describe, expect, it } from "vitest";
import { hasLongBody, PAGE_SIZE, pageAround, recentReplyStart, replyPreview } from "./replyPreview";
import type { Item } from "./types";

describe("historical reply previews", () => {
  it("counts only final replies, ignoring commands, user prompts and ongoing work", () => {
    const answers: Item[] = Array.from({ length: 4 }, (_, i) => ({ id: "a" + i, kind: "agent", status: i ? "final_answer" : "final" }));
    const history: Item[] = answers.flatMap(a => [{ id: "u" + a.id, kind: "user" }, a]);
    history.push({ id: "tool", kind: "command" }, { id: "active", kind: "agent", status: "inProgress" });
    expect(recentReplyStart(history)).toBe(3);
    expect(recentReplyStart(answers.slice(1))).toBe(0);
    expect(recentReplyStart([])).toBe(0);
  });

  it("limits both paragraphs and long lists without splitting a surrogate pair", () => {
    expect(hasLongBody("短回答")).toBe(false);
    expect(hasLongBody("长".repeat(901))).toBe(true);
    const list = "列表\n".repeat(25);
    expect(hasLongBody(list)).toBe(true);
    expect(replyPreview(list).split("\n").length).toBeLessThanOrEqual(10);
    expect(replyPreview("中".repeat(419) + "🌏".repeat(5000))).toBe("中".repeat(419));
  });

  it("keeps jumps bounded on either side, with an open tail for new messages", () => {
    expect(pageAround(10, 20)).toEqual({ start: 0, end: undefined });
    expect(pageAround(2, 3000)).toEqual({ start: 0, end: PAGE_SIZE });
    const middle = pageAround(1500, 3000);
    expect(middle.start).toBeLessThan(1500);
    expect(middle.end).toBeGreaterThan(1500);
    expect(middle.end! - middle.start).toBe(PAGE_SIZE);
    expect(pageAround(3000, 3000)).toEqual({ start: 3000 - PAGE_SIZE, end: undefined });
  });
});
