import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AgyAcpBridge,
  mapAcpToolCallToCodexItem,
  mapAcpUsageToCodexTokenUsage,
  mapApprovalDecisionToAcpOutcome,
  mapPermissionsToAcpMode,
  parseAcpConfigOptions,
  parseAgyModelsOutput,
} from "./agyBridge.js";

const FAKE_ACP_SERVER = `
import { createInterface } from "node:readline";
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
let permWaiter = null;
const models = [
  { modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
  { modelId: "gemini-4-hydrogen-low", name: "Gemini Hydrogen (Low)" }
];
let currentModel = "gemini-4-neon-high";
let sessions = [];

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id && !msg.method && permWaiter) {
    const resolve = permWaiter;
    permWaiter = null;
    resolve(msg.result);
    return;
  }
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Mock ACP", version: "1.5.32" } } });
  } else if (msg.method === "session/new") {
    const sid = "acp-session-1";
    sessions.push({ sessionId: sid, cwd: msg.params.cwd, title: "Mock Session", updatedAt: "2026-12-20T08:00:00Z" });
    send({ id: msg.id, result: { sessionId: sid, models: { currentModelId: currentModel, availableModels: models }, modes: { currentModeId: "default" } } });
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "plan", description: "Plan task" }] } } });
  } else if (msg.method === "session/set_model") {
    currentModel = msg.params.modelId;
    send({ id: msg.id, result: {} });
  } else if (msg.method === "session/set_mode") {
    send({ id: msg.id, result: {} });
  } else if (msg.method === "session/list") {
    send({ id: msg.id, result: { sessions } });
  } else if (msg.method === "session/load") {
    const sid = msg.params.sessionId;
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Hello history" } } } });
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Restored reply" } } } });
    send({ id: msg.id, result: { sessionId: sid, models: { currentModelId: currentModel, availableModels: models }, modes: { currentModeId: "default" } } });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    void (async () => {
      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking..." } } } });
      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc-1", name: "run_command", kind: "execute", status: "in_progress", title: "echo hi", rawInput: { CommandLine: "echo hi" } } } });
      const permPromise = new Promise((r) => { permWaiter = r; });
      send({ id: "perm-1", method: "session/request_permission", params: { sessionId: sid, toolCall: { toolCallId: "tc-1", name: "run_command", kind: "execute", title: "echo hi", rawInput: { CommandLine: "echo hi" } }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
      const permRes = await permPromise;
      const approved = permRes?.outcome?.optionId === "allow";
      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", name: "run_command", kind: "execute", status: approved ? "completed" : "failed", title: "echo hi", rawInput: { CommandLine: "echo hi" }, rawOutput: { output: approved ? "hi\\n" : "denied", exit_code: approved ? 0 : 1 } } } });
      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "m-1", content: { type: "text", text: approved ? "Done!" : "Denied." } } } });
      send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 1200, size: 1048576, _meta: { antigravity: { turnUsage: { inputTokens: 1000, outputTokens: 200, thoughtTokens: 50, totalTokens: 1200 } } } } } });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
    })();
  }
});
`;

describe("agy ACP bridge helpers", () => {
  it("parses agy models CLI output and DSH grouped ACP configOptions", () => {
    const models = parseAgyModelsOutput(
      "Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\ngemini-4-hydrogen-low\tGemini Hydrogen (Low)\n",
    );
    expect(models).toEqual([
      { modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
      { modelId: "gemini-4-hydrogen-low", name: "Gemini Hydrogen (Low)" },
    ]);

    const parsed = parseAcpConfigOptions([
      {
        id: "model",
        category: "model",
        currentValue: '["deepseek-official","deepseek-v4-flash"]',
        options: [
          {
            group: "deepseek-official",
            name: "DeepSeek API",
            options: [
              { value: '["deepseek-official","deepseek-v4-flash"]', name: "deepseek-v4-flash" },
              { value: '["deepseek-official","deepseek-v4-pro"]', name: "DeepSeek-V4-Pro", description: "Stronger reasoning" },
            ],
          },
        ],
      },
      {
        id: "reasoning_effort",
        category: "thought_level",
        currentValue: "high",
        options: [
          { value: "off", name: "Off", description: "No reasoning" },
          { value: "high", name: "High", description: "Balanced" },
        ],
      },
    ]);
    expect(parsed.modelConfigId).toBe("model");
    expect(parsed.currentModelId).toBe('["deepseek-official","deepseek-v4-flash"]');
    expect(parsed.models).toEqual([
      { modelId: '["deepseek-official","deepseek-v4-flash"]', name: "DeepSeek API · deepseek-v4-flash", description: undefined },
      { modelId: '["deepseek-official","deepseek-v4-pro"]', name: "DeepSeek API · DeepSeek-V4-Pro", description: "Stronger reasoning" },
    ]);
    expect(parsed.thoughtConfigId).toBe("reasoning_effort");
    expect(parsed.defaultEffort).toBe("high");
    expect(parsed.efforts).toEqual([
      { reasoningEffort: "off", description: "No reasoning" },
      { reasoningEffort: "high", description: "Balanced" },
    ]);
  });

  it("maps permissions, approvals, tool calls, and token usage", () => {
    expect(mapPermissionsToAcpMode("workspace-write", "on-request", "plan")).toBe("plan");
    expect(mapPermissionsToAcpMode("danger-full-access", "never")).toBe("auto");
    expect(mapPermissionsToAcpMode("workspace-write", "on-request")).toBe("default");

    const options = [
      { optionId: "allow", kind: "allow_once" },
      { optionId: "deny", kind: "reject_once" },
    ];
    expect(mapApprovalDecisionToAcpOutcome({ decision: "accept" }, options)).toEqual({ outcome: "selected", optionId: "allow" });
    expect(mapApprovalDecisionToAcpOutcome({ decision: "decline" }, options)).toEqual({ outcome: "selected", optionId: "deny" });
    expect(mapApprovalDecisionToAcpOutcome({ decision: "cancel" }, options)).toEqual({ outcome: "cancelled" });

    expect(
      mapAcpToolCallToCodexItem({
        toolCallId: "t1",
        kind: "execute",
        name: "run_command",
        status: "completed",
        rawInput: { CommandLine: "echo 1" },
        rawOutput: { output: "1\n", exit_code: 0 },
      }),
    ).toMatchObject({
      type: "commandExecution",
      id: "t1",
      command: "echo 1",
      aggregatedOutput: "1\n",
      exitCode: 0,
      status: "completed",
    });

    expect(
      mapAcpUsageToCodexTokenUsage({
        used: 500,
        size: 1048576,
        _meta: { antigravity: { turnUsage: { inputTokens: 400, outputTokens: 100, thoughtTokens: 30, totalTokens: 500 } } },
      }),
    ).toMatchObject({
      total: { inputTokens: 400, outputTokens: 100, reasoningOutputTokens: 30, totalTokens: 500 },
      modelContextWindow: 1048576,
    });
  });

  it("bridges Codex App-Server RPC over a mock ACP server including approvals and streaming", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "codex-agy-bridge-"));
    const mockScript = path.join(dir, "mock-acp.mjs");
    await writeFile(mockScript, FAKE_ACP_SERVER);

    const emitted: Array<Record<string, unknown>> = [];
    const responses = new Map<number, Record<string, unknown>>();
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
    let bridgeRef: AgyAcpBridge | null = null;

    const bridge = new AgyAcpBridge({
      agyCommand: process.execPath,
      acpArgs: [mockScript],
      dataDir: path.join(dir, "data"),
      writeClient(msg) {
        emitted.push(msg);
        if (typeof msg.method === "string" && msg.id !== undefined) {
          // Auto-approve the permission request sent to the client.
          queueMicrotask(() => {
            void bridgeRef?.handleClientLine(JSON.stringify({ id: msg.id, result: { decision: "accept" } }));
          });
          return;
        }
        if (typeof msg.id === "number" && ("result" in msg || "error" in msg)) {
          const waiter = waiters.get(msg.id);
          if (waiter) {
            waiters.delete(msg.id);
            waiter(msg);
          } else {
            responses.set(msg.id, msg);
          }
        }
      },
    });
    bridgeRef = bridge;

    let rpcId = 1;
    const call = async (method: string, params: Record<string, unknown> = {}) => {
      const id = rpcId++;
      const promise = new Promise<Record<string, unknown>>((resolve) => {
        const existing = responses.get(id);
        if (existing) {
          responses.delete(id);
          resolve(existing);
        } else {
          waiters.set(id, resolve);
        }
      });
      await bridge.handleClientLine(JSON.stringify({ id, method, params }));
      const reply = await promise;
      if (reply.error) throw new Error(String((reply.error as Record<string, unknown>).message));
      return reply.result as Record<string, unknown>;
    };

    try {
      const init = await call("initialize");
      expect(init.userAgent).toBe("antigravity-acp/1.5.32");

      const account = await call("account/read");
      expect(account).toEqual({ account: { type: "antigravity" }, requiresOpenaiAuth: false });

      const started = await call("thread/start", { cwd: dir, model: "gemini-4-hydrogen-low" });
      const thread = started.thread as Record<string, unknown>;
      expect(thread.id).toBe("acp-session-1");
      expect(started.model).toBe("gemini-4-hydrogen-low");

      const models = await call("model/list");
      expect((models.data as Array<Record<string, unknown>>).map((m) => m.model)).toEqual([
        "gemini-4-neon-high",
        "gemini-4-hydrogen-low",
      ]);

      const turnRes = await call("turn/start", {
        threadId: "acp-session-1",
        input: [{ type: "text", text: "Run echo hi" }],
      });
      expect((turnRes.turn as Record<string, unknown>).status).toBe("inProgress");

      for (let i = 0; i < 60; i++) {
        if (emitted.some((m) => m.method === "turn/completed")) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      expect(emitted.some((m) => m.method === "item/reasoning/textDelta")).toBe(true);
      expect(emitted.some((m) => m.method === "item/commandExecution/requestApproval")).toBe(true);
      expect(emitted.some((m) => m.method === "item/agentMessage/delta" && (m.params as Record<string, unknown>).delta === "Done!")).toBe(true);
      expect(emitted.some((m) => m.method === "thread/tokenUsage/updated")).toBe(true);
      expect(emitted.some((m) => m.method === "turn/completed")).toBe(true);

      await call("thread/name/set", { threadId: "acp-session-1", name: "Renamed Agy" });
      const listed = await call("thread/list", {});
      expect((listed.data as Array<Record<string, unknown>>)[0]?.name).toBe("Renamed Agy");

      await call("thread/archive", { threadId: "acp-session-1" });
      const activeList = await call("thread/list", { archived: false });
      expect((activeList.data as unknown[]).length).toBe(0);
      const archivedList = await call("thread/list", { archived: true });
      expect((archivedList.data as unknown[]).length).toBe(1);
    } finally {
      await bridge.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
