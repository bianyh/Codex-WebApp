import { chmod } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import type { CodexProcess } from "./codex.js";
import { CodexFrameTooLarge, CodexJsonlReader } from "./codexJsonl.js";
import { isWindows } from "./platform.js";
import { sendFrame, socketPath, type RuntimeQueue, type RuntimeState } from "./runtimeLink.js";
import type { CodexProfile, ConsoleEvent } from "./types.js";

type Call = { id: number; method: string; params: Record<string, unknown>; timeoutMs: number };

// Lives in the runtime service. No browser sockets, timeline mapping, HTTP or
// file previews here. Only the runtime ever writes to app-server stdin.
export async function serveProfile(profile: CodexProfile, codex: CodexProcess) {
  const filename = await socketPath(profile, true);
  const queues = new Map<string, RuntimeQueue>();
  const compacting = new Set<string>();
  const mutations = new Set<Promise<void>>();
  const dispatching = new Set<string>();
  let login: RuntimeState["login"];
  let client: Socket | undefined;
  let ready = false;
  const listener = (event: ConsoleEvent) => {
    const { sourceMethod: method, threadId, event: params } = event;
    if (method === "account/login/completed" && params.loginId === login?.id) login = undefined;
    if (threadId && (["thread/compacted", "turn/completed", "turn/interrupted", "thread/closed"].includes(method) || (method === "error" && params.willRetry !== true))) compacting.delete(threadId);
    if (method === "server/exit") { compacting.clear(); login = undefined; }
    if (!ready || !client) return;
    const id = method !== "serverRequest/resolved" && params.requestId !== undefined &&
      codex.getPendingRequests(threadId ?? "").some(request => request.id === params.requestId && request.method === method)
      ? params.requestId : undefined;
    if (!sendFrame(client, { method, params, id })) client.destroy();
    if (method === "server/exit") client.end();
  };
  const unsubscribe = codex.onEvent(listener);

  async function execute(call: Call) {
    const { method, params, timeoutMs } = call;
    if (method === "runtime/respond") return codex.respond(params.requestId as string | number, params.response);
    if (method === "runtime/queue") {
      const value = params as RuntimeQueue;
      if (!value.thread?.id || !Array.isArray(value.entries) || dispatching.has(value.thread.id)) throw new Error("队列正在执行，请稍后重试");
      if (value.entries.length) queues.set(value.thread.id, value);
      else queues.delete(value.thread.id);
      return null;
    }
    const dequeue = method === "runtime/dequeue";
    const rpc = dequeue ? "turn/start" : method;
    const input = dequeue ? params.params as Record<string, unknown> : params;
    const threadId = typeof input.threadId === "string" ? input.threadId : undefined;
    const queue = threadId ? queues.get(threadId) : undefined;
    if (dequeue && (!threadId || !queue || queue.entries[0]?.id !== params.queuedId || codex.ownsTurn(threadId) || dispatching.has(threadId))) {
      throw new Error("队列状态已改变，请重新读取");
    }
    if (rpc === "turn/start" && threadId) {
      if (dispatching.has(threadId) || codex.ownsTurn(threadId)) throw new Error("当前会话已有正在运行的任务");
      dispatching.add(threadId);
    }
    if (rpc === "thread/compact/start" && threadId) compacting.add(threadId);
    try {
      const result = await codex.request(rpc, input, timeoutMs);
      codex.recordRuntimeResult(rpc, threadId, result);
      if (dequeue && queue && threadId) {
        queue.entries.shift();
        if (!queue.entries.length) queues.delete(threadId);
      }
      if (rpc === "account/login/start") {
        const id = (result as {loginId?: string})?.loginId;
        if (id) login = { id, expires: Date.now() + 900000 };
      }
      if (rpc === "account/login/cancel") login = undefined;
      return result;
    } catch (error) {
      if (rpc === "thread/compact/start" && threadId) compacting.delete(threadId);
      throw error;
    } finally {
      if (rpc === "turn/start" && threadId) dispatching.delete(threadId);
    }
  }

  async function handle(socket: Socket, call: Call) {
    try {
      const result = await execute(call);
      if (!socket.destroyed && !sendFrame(socket, { id: call.id, result: result ?? null })) throw new CodexFrameTooLarge();
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 8192) : "Codex 请求失败";
      sendFrame(socket, { id: call.id, error: { message }, oversized: error instanceof CodexFrameTooLarge });
    }
  }

  async function attach(socket: Socket) {
    // Resolve any in-flight writes from the old connection before handing off
    // ownership. Never replay a lost turn/start or approval response.
    await Promise.all([codex.start(), ...mutations]);
    if (socket.destroyed || socket !== client) return;
    const state: RuntimeState = {
      ...codex.controlState(), revision: process.env.CODEX_CONSOLE_BUILD_REVISION,
      queues: [...queues.values()], compacting: [...compacting],
      login: login && login.expires > Date.now() ? login : undefined,
    };
    if (!sendFrame(socket, { protocol: 1, profile, state })) { socket.destroy(); return; }
    ready = true;
    const reader = new CodexJsonlReader(line => {
      if (socket !== client || socket.destroyed) return;
      try {
        const call = JSON.parse(line) as Call;
        if (!Number.isSafeInteger(call.id) || typeof call.method !== "string" || !call.params ||
          ["initialize", "initialized", "shutdown", "exit"].includes(call.method)) { socket.destroy(); return; }
        const task = handle(socket, call);
        if (!/\/(?:read|list|get)$/.test(call.method)) {
          mutations.add(task);
          void task.finally(() => mutations.delete(task));
        }
      } catch { socket.destroy(); }
    }, () => socket.destroy());
    socket.on("data", (chunk: Buffer) => reader.write(chunk));
  }

  const accept = (socket: Socket) => {
    socket.on("error", () => socket.destroy());
    if (client && !client.destroyed) { socket.destroy(); return; }
    client = socket;
    ready = false;
    socket.on("close", () => { if (client === socket) { client = undefined; ready = false; } });
    void attach(socket).catch(() => socket.destroy());
  };
  const server = isWindows
    ? await (await import("./windowsPipe.js")).createPipeServer(filename, accept)
    : createServer(accept);
  server.listen(filename);
  await once(server, "listening");
  if (!isWindows) await chmod(filename, 0o600);
  void codex.start().catch(() => console.warn("[runtime] Codex startup failed; will retry on connection"));
  return () => { unsubscribe(); client?.destroy(); server.close(); };
}
