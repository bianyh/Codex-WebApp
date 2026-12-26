import { z } from "zod";
import { readOnlyAnswer } from "./readOnlyAssistant.js";

export const assistantInput = z.object({
  profile: z.enum(["api", "official"]),
  messages: z.array(z.string().trim().min(1).max(800)).min(1).max(5),
});
const plan = z.object({ term: z.string().trim().max(240), folder: z.string().trim().max(1024),
  reply: z.string().trim().min(1).max(500) }).strict();

export function parsePlan(raw: string) {
  return plan.parse(JSON.parse(raw.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, "")));
}

// Only the user's search hints go to the planner. It never receives the local hits.
export async function suggestSearch(input: z.infer<typeof assistantInput>, signal: AbortSignal) {
  try {
    const answer = await readOnlyAnswer(input.profile, {
      signal, prompt: JSON.stringify(input.messages),
      instructions: "你是本地对话检索条件助手。禁止执行工具。输入为按时间排序的用户搜索提示，最后一条可以修正前面的要求。输出 JSON，term 为最可能出现在原文的一个短子串，禁止拼接多个词或使用搜索语法。folder 仅在明确指定文件夹时填写路径片段。没有对应条件用空字符串。reply 简短说明检索条件，不能编造查询结果。",
      outputSchema: { type: "object", properties: { term: { type: "string" }, folder: { type: "string" }, reply: { type: "string" } },
        required: ["term", "folder", "reply"], additionalProperties: false },
    });
    return parsePlan(answer);
  } catch { throw new Error("搜索助手未能生成条件"); }
}
