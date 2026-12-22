import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { config } from "./config.js";
import { CodexProcess } from "./codex.js";
import { officialCodexEnvironment } from "./codexProfiles.js";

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
  const cwd = await mkdtemp(path.join(tmpdir(), "codex-search-"));
  const official = input.profile === "official";
  const env = { ...process.env };
  delete env.CODEX_OFFICIAL_PROXY_URL;
  delete env.CODEX_OFFICIAL_HOME;
  delete env.CODEX_CONSOLE_RUNTIME_DIR;
  const server = new CodexProcess({
    quiet: true, cwd,
    environment: official ? officialCodexEnvironment(env, config.officialCodexHome, config.officialProxyUrl) : env,
    args: [
      ...(official ? ["-c", 'model_provider="openai"', "-c", 'forced_login_method="chatgpt"', "-c", 'cli_auth_credentials_store="file"'] : []),
      "-c", "features.shell_tool=false", "-c", "features.unified_exec=false", "-c", "features.multi_agent=false",
      "-c", "features.view_image=false", "-c", "features.goals=false", "-c", "features.image_generation=false",
      "-c", "features.apps=false", "-c", 'web_search="disabled"', "-c", "mcp_servers={}",
    ],
  });
  try {
    const { thread } = await server.request("thread/start", {
      cwd, ephemeral: true, sandbox: "read-only", approvalPolicy: "never", environments: [],
      baseInstructions: "你是本地对话检索条件助手。禁止执行工具。输入为按时间排序的用户搜索提示，最后一条可以修正前面的要求。输出 JSON，term 为最可能出现在原文的一个短子串，禁止拼接多个词或使用搜索语法。folder 仅在明确指定文件夹时填写路径片段。没有对应条件用空字符串。reply 简短说明检索条件，不能编造查询结果。",
    }, 12000) as { thread: { id: string } };
    signal.throwIfAborted();
    return await new Promise<ReturnType<typeof parsePlan>>((resolve, reject) => {
      let answer = "";
      const fail = () => reject(new Error("搜索助手未能生成条件"));
      signal.addEventListener("abort", fail, { once: true });
      server.onEvent(({ threadId, sourceMethod, event }) => {
        if (sourceMethod === "server/exit") return fail();
        if (threadId !== thread.id) return;
        const item = event.item as { type?: string; text?: string } | undefined;
        if (sourceMethod === "item/completed" && item?.type === "agentMessage") answer = item.text ?? "";
        if (sourceMethod === "turn/completed") {
          try {
            if ((event.turn as { status?: string })?.status !== "completed") return fail();
            resolve(parsePlan(answer));
          } catch { fail(); }
        }
      });
      void server.request("turn/start", {
        threadId: thread.id, input: [{ type: "text", text: JSON.stringify(input.messages), text_elements: [] }],
        outputSchema: { type: "object", properties: { term: { type: "string" }, folder: { type: "string" }, reply: { type: "string" } },
          required: ["term", "folder", "reply"], additionalProperties: false },
      }, 15000).catch(fail);
    });
  } finally {
    await server.stop();
    await rm(cwd, { recursive: true, force: true, maxRetries: 2 });
  }
}
