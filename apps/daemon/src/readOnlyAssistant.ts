import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { config } from "./config.js";
import { CodexProcess } from "./codex.js";
import { officialCodexEnvironment } from "./codexProfiles.js";
import type { CodexProfile } from "./types.js";
import { record } from "./runtimeMapping.js";

// Never load the primary thread in this process. The worker has a temporary
// cwd, no attached environments, and no writable project or approval channel.
export async function readOnlyAnswer(profile: CodexProfile, input: {
  instructions: string; prompt: string; signal: AbortSignal;
  model?: string; modelProvider?: string; outputSchema?: object;
}) {
  const { signal } = input;
  signal.throwIfAborted();
  const cwd = await mkdtemp(path.join(tmpdir(), "codex-assistant-"));
  const official = profile === "official";
  const env = { ...process.env };
  delete env.CODEX_OFFICIAL_PROXY_URL;
  delete env.CODEX_OFFICIAL_HOME;
  delete env.CODEX_CONSOLE_RUNTIME_DIR;
  const server = new CodexProcess({
    quiet: true, cwd,
    environment: official ? officialCodexEnvironment(env, config.officialCodexHome, config.officialProxyUrl) : env,
    args: [
      ...(official ? ["-c", 'model_provider="openai"', "-c", 'forced_login_method="chatgpt"', "-c", 'cli_auth_credentials_store="file"'] : []),
      "-c", "features.hooks=false", "-c", "features.shell_tool=false", "-c", "features.unified_exec=false", "-c", "features.multi_agent=false",
      "-c", "features.view_image=false", "-c", "features.goals=false", "-c", "features.image_generation=false",
      "-c", "features.apps=false", "-c", 'web_search="disabled"', "-c", "mcp_servers={}",
    ],
  });
  let cleanup: (() => void) | undefined;
  try {
    const result = record(await server.request("thread/start", {
      cwd, ephemeral: true, sandbox: "read-only", approvalPolicy: "never", environments: [],
      baseInstructions: input.instructions, model: input.model, modelProvider: input.modelProvider,
    }, 15000));
    const id = record(result.thread).id;
    if (typeof id !== "string" || !id) throw new Error("无法创建临时只读会话");
    signal.throwIfAborted();
    return await new Promise<string>((resolve, reject) => {
      let answer = "";
      let lastError: string | undefined;
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      const unsubscribe = server.onEvent(({ threadId, sourceMethod, event }) => {
        if (sourceMethod === "server/exit") return reject(new Error("临时只读会话已退出"));
        if (threadId !== id) return;
        const item = record(event.item);
        if (sourceMethod === "item/completed" && item.type === "agentMessage" && item.phase !== "commentary" && typeof item.text === "string")
          answer = item.text;
        if (sourceMethod === "error" && !event.willRetry && typeof record(event.error).message === "string")
          lastError = String(record(event.error).message);
        if (sourceMethod === "turn/completed") {
          const turn = record(event.turn);
          const message = record(turn.error).message;
          if (turn.status === "completed" && answer.trim()) resolve(answer);
          else reject(new Error(typeof message === "string" ? message : lastError ?? "临时会话未返回文字回答"));
        }
      });
      cleanup = () => { signal.removeEventListener("abort", abort); unsubscribe(); };
      void server.request("turn/start", {
        threadId: id, input: [{ type: "text", text: input.prompt, text_elements: [] }],
        outputSchema: input.outputSchema,
      }, 15000).catch(reject);
    });
  } finally {
    cleanup?.();
    await server.stop();
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}
