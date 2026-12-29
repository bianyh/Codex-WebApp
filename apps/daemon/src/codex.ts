import type { Socket } from "node:net";
import { connectRuntime, sendFrame, type RuntimeState } from "./runtimeLink.js";
import type { CodexProfile } from "./types.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { CodexFrameTooLarge, CodexJsonlReader } from "./codexJsonl.js";
import type { AdapterCapabilities, ConsoleEvent, Goal, ModelOption, PendingRequest, ThreadSnapshot, ThreadSummary, TimelineItem, ThreadStatus, TurnInput } from "./types.js";
import { config } from "./config.js";
import { goalFromRaw, goalUpdateSchema, type GoalUpdate } from "./goal.js";
import { userAttachments, hiddenAgentMessageNotice, inlineImageResult, itemStartedAtFromRaw, mapTokenUsage, runtimeSettingsFromRaw, structuredItem, timestampToIso } from "./runtimeMapping.js";
import { executionParams, permissionUpdateSchema, type LiveSettings } from "./executionSettings.js";
import { permissionsFromRuntime, type PermissionUpdate } from "./permissions.js";
import { isWindows, resolveCommandForSpawn, terminateProcessTree } from "./platform.js";
import type { ExecutionSettings, RuntimeSettings } from "./types.js";
import { threadForkSchema, type ThreadForkInput } from "./threadFork.js";
import { applyDelayedPreview, legacyProcessPage } from "./processHistory.js";

type RpcResponse = { oversized?: boolean; id?: string | number; result?: unknown; error?: { code?: number; message?: string; data?: unknown } };
type RpcNotification = { method: string; id?: string | number; params?: Record<string, unknown> };
type RpcMessage = RpcResponse | RpcNotification;

type Listener = (event: ConsoleEvent) => unknown;

// Keep delivery synchronous and ordered, but never let a UI consumer unwind
// the stdio reader or reject an unrelated RPC. Don't log the payload or error.
export function notifyListeners(listeners: Iterable<Listener>, event: ConsoleEvent): void {
  const failed = () => console.warn("[codex] Event listener failed", event.eventId);
  for (const listener of listeners) {
    try {
      const result = listener(event);
      if (result instanceof Promise) void result.catch(failed);
    } catch { failed(); }
  }
}
type RequestWaiter = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
type HistoryView = "full" | "summary";
type HistoryPage = { data?: Record<string, unknown>[]; nextCursor?: string | null };
export type DelayedPreview = (snapshot: ThreadSnapshot) => void;
const fullHistoryBudgetMs = 3_000;
const historyFallbackCooldownMs = 60_000;
type CodexUserInput =
  | { type: "text"; text: string; text_elements: [] }
  | { type: "localImage"; path: string }
  | { type: "localAudio"; path: string }
  | { type: "mention"; name: string; path: string };

function userInputFromTurn(input: TurnInput): CodexUserInput[] {
  const values: CodexUserInput[] = [];
  if (input.text.trim()) {
    values.push({ type: "text", text: input.text.trim(), text_elements: [] });
  }
  for (const attachment of input.attachments) {
    if (attachment.kind === "image") {
      values.push({ type: "localImage", path: attachment.path });
    } else if (attachment.kind === "audio") {
      values.push({ type: "localAudio", path: attachment.path });
    } else {
      values.push({ type: "mention", name: attachment.name, path: attachment.path });
    }
  }
  return values;
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((entry) => {
    if (typeof entry === "string") return entry;
    if (!entry || typeof entry !== "object") return "";
    const value = entry as Record<string, unknown>;
    return typeof value.text === "string" ? value.text : "";
  }).join("");
}

function errorTextFromRaw(value: unknown): string {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (value && typeof value === "object") {
    const error = value as Record<string, unknown>;
    const message = typeof error.message === "string" ? error.message.trim() : "";
    const details = typeof error.additionalDetails === "string" ? error.additionalDetails.trim() : "";
    if (message && details && !message.includes(details)) return `${message}\n${details}`;
    if (message) return message;
    if (details) return details;
    if (typeof error.codexErrorInfo === "string") return error.codexErrorInfo;
  }
  return "Codex 执行失败，未返回详细错误信息";
}

function statusFromRaw(value: unknown): ThreadStatus {
  if (typeof value === "string") {
    if (value === "systemError") return "failed";
    if (["idle", "running", "waiting_approval", "waiting_input", "completed", "failed", "interrupted"].includes(value)) return value as ThreadStatus;
    return "unknown";
  }
  if (value && typeof value === "object") {
    const type = (value as Record<string, unknown>).type;
    if (typeof type === "string") {
      if (type === "active") {
        const flags = (value as Record<string, unknown>).activeFlags;
        if (Array.isArray(flags) && flags.includes("waitingOnApproval")) return "waiting_approval";
        if (Array.isArray(flags) && flags.includes("waitingOnUserInput")) return "waiting_input";
        return "running";
      }
      if (type.includes("awaiting") || type.includes("approval")) return "waiting_approval";
      if (type === "idle" || type === "notLoaded") return "idle";
      if (type === "completed") return "completed";
      if (type === "failed" || type === "systemError") return "failed";
      if (type === "interrupted") return "interrupted";
    }
  }
  return "unknown";
}

function summaryFromRaw(raw: unknown): ThreadSummary {
  const value = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const preview = typeof value.preview === "string" ? value.preview : "";
  const name = typeof value.name === "string" && value.name ? value.name : preview;
  const created = typeof value.createdAt === "number" ? new Date(value.createdAt * 1000).toISOString() : undefined;
  const updated = typeof value.updatedAt === "number" ? new Date(value.updatedAt * 1000).toISOString() : undefined;
  return {
    id: String(value.id ?? ""),
    title: name || "Untitled thread",
    cwd: typeof value.cwd === "string" ? value.cwd : undefined,
    status: statusFromRaw(value.status),
    updatedAt: updated ?? created,
    model: typeof value.model === "string" ? value.model : undefined,
    historyMode: value.historyMode === "paginated" ? "paginated" : "legacy",
    rolloutPath: typeof value.path === "string" ? value.path : undefined,
    runtimeSettings: runtimeSettingsFromRaw(value.runtimeSettings ?? value),
  };
}

function publicItem(raw: unknown): unknown {
  if (raw && typeof raw === "object" && "type" in raw && (raw.type === "imageGeneration" || raw.type === "imageView")) {
    const value = raw as Record<string, unknown>;
    return { ...value, result: inlineImageResult(value) };
  }
  const notice = hiddenAgentMessageNotice(raw);
  if (!notice) return raw;
  const { id, phase, startedAtMs, completedAtMs } = raw as Record<string, unknown>;
  return { type: "agentMessage", id, phase, startedAtMs, completedAtMs, text: notice };
}

function itemFromRaw(raw: unknown, fallbackCreatedAt?: string): TimelineItem {
  try {
    return mapTimelineItem(raw, fallbackCreatedAt);
  } catch {
    console.warn("[codex] Skipped an unreadable timeline item");
    const id = raw && typeof raw === "object" && "id" in raw && typeof raw.id === "string" ? raw.id : randomUUID();
    return { id, kind: "unknown", createdAt: fallbackCreatedAt, title: "这条消息无法显示" };
  }
}

function mapTimelineItem(raw: unknown, fallbackCreatedAt?: string): TimelineItem {
  const value = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const type = String(value.type ?? "unknown");
  const id = String(value.id ?? randomUUID());
  const createdAt = itemStartedAtFromRaw(value) ?? fallbackCreatedAt;
  const structured = structuredItem(value);
  if (structured?.kind) return { id, kind: structured.kind, createdAt, ...structured };
  if (type === "userMessage") return { id, kind: "user", createdAt, ...userAttachments(value.content), text: textFromContent(value.content) };
  if (type === "agentMessage") return { id, kind: "agent", createdAt, text: hiddenAgentMessageNotice(value) ?? (typeof value.text === "string" ? value.text : textFromContent(value.content)), status: typeof value.phase === "string" ? value.phase : undefined };
  if (type === "reasoning") return { id, kind: "reasoning", createdAt, text: typeof value.text === "string" ? value.text : textFromContent(value.summary) || textFromContent(value.content), title: "Reasoning" };
  if (type === "commandExecution" || type === "command_execution") return { id, kind: "command", createdAt, command: typeof value.command === "string" ? value.command : undefined, output: typeof value.aggregatedOutput === "string" ? value.aggregatedOutput : typeof value.output === "string" ? value.output : undefined, status: typeof value.status === "string" ? value.status : undefined, title: "Command", exitCode: typeof value.exitCode === "number" ? value.exitCode : undefined, durationMs: typeof value.durationMs === "number" ? value.durationMs : undefined };
  if (type === "fileChange" || type === "file_change") {
    const changes = Array.isArray(value.changes) ? value.changes.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object") : [];
    return { id, kind: "file_change", createdAt, path: typeof value.path === "string" ? value.path : typeof changes[0]?.path === "string" ? changes[0].path : undefined, diff: typeof value.diff === "string" ? value.diff : changes.map((change) => typeof change.diff === "string" ? change.diff : "").filter(Boolean).join("\n"), status: typeof value.status === "string" ? value.status : undefined, title: changes.length === 1 ? "File change" : `${changes.length} file changes`, metadata: { changes } };
  }
  if (type === "plan") return { id, kind: "plan", createdAt, text: typeof value.text === "string" ? value.text : textFromContent(value.content), title: "Plan" };
  if (type === "functionCallOutput" || type === "dynamicToolCall" || type.toLowerCase().includes("mcp")) {
    const result = value.result && typeof value.result === "object" ? value.result as Record<string, unknown> : undefined;
    const content = value.output ?? value.contentItems ?? result?.content ?? value.result ?? value.error;
    return { id, kind: "mcp", createdAt, title: typeof value.name === "string" ? value.name : typeof value.tool === "string" ? value.tool : "MCP tool", text: textFromContent(content) || (content && typeof content === "object" ? JSON.stringify(content, null, 2) : undefined), status: typeof value.status === "string" ? value.status : undefined, durationMs: typeof value.durationMs === "number" ? value.durationMs : undefined };
  }
  return { id, kind: "unknown", createdAt, title: type, text: "当前版本尚未提供此事件的专用展示" };
}

function snapshotFromRaw(raw: Record<string, unknown>): ThreadSnapshot {
  const summary = summaryFromRaw(raw);
  const turns = Array.isArray(raw.turns) ? raw.turns : [];
  const items = turns.flatMap((turn) => {
    const value = (turn && typeof turn === "object" ? turn : {}) as Record<string, unknown>;
    const startedAt = timestampToIso(value.startedAt) ?? summary.updatedAt;
    const mapped = Array.isArray(value.items) ? value.items.map((item) => ({
      ...itemFromRaw(item, startedAt),
      turnId: typeof value.id === "string" ? value.id : undefined,
    })) : [];
    const lastAgent = [...mapped].reverse().find((item) => item.kind === "agent");
    if (lastAgent && !lastAgent.status && value.status === "completed") lastAgent.status = "final_answer";
    if (value.error) mapped.push({ id: `codex-error-${String(value.id ?? randomUUID())}`, turnId: typeof value.id === "string" ? value.id : undefined, kind: "system", createdAt: startedAt, title: "Codex 错误", text: errorTextFromRaw(value.error), status: "failed" });
    if (value.status === "inProgress" && typeof value.id === "string") summary.activeTurnId = value.id;
    return mapped;
  });
  const changedFiles: NonNullable<ThreadSnapshot["changedFiles"]> = [];
  for (const item of items) {
    if (item.kind !== "file_change" || !Array.isArray(item.metadata?.changes)) continue;
    for (const change of item.metadata.changes) {
      if (!change || typeof change.path !== "string") continue;
      const kind = typeof change.kind === "string" ? change.kind : change.kind?.type;
      const existing = changedFiles.find((file) => file.path === change.path);
      if (existing) existing.status = kind;
      else changedFiles.push({ path: change.path, status: typeof kind === "string" ? kind : undefined });
    }
  }
  const latest = turns.at(-1);
  const lastTurnId = typeof latest?.id === "string" ? latest.id : undefined;
  const status = latest?.status;
  const lastTurnStatus = status === "inProgress" ? "running" : statusFromRaw(status);
  return { thread: summary, items, pendingRequests: [], changedFiles, plan: [], diff: "", lastTurnId, lastTurnStatus };
}

export function planFromRaw(value: unknown): NonNullable<ThreadSnapshot["plan"]> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (typeof entry === "string") return [{ text: entry, completed: false }];
    if (!entry || typeof entry !== "object") return [];
    const step = entry as Record<string, unknown>;
    const text = typeof step.step === "string" ? step.step : typeof step.text === "string" ? step.text : "";
    return text ? [{ text, completed: step.status === "completed" || step.completed === true }] : [];
  });
}

export function tokenUsageFromRaw(value: unknown): ThreadSnapshot["tokenUsage"] {
  return mapTokenUsage(value);
}

export class CodexProcess {
  private link?: Socket;
  private runtimePid?: number;
  runtimeRevision?: string;
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private waiters = new Map<string | number, RequestWaiter>();
  private listeners = new Set<Listener>();
  private starting: Promise<void> | null = null;
  private stopping = false;
  private loadedThreads = new Set<string>();
  private activeTurns = new Map<string, string>();
  private pendingRequests = new Map<string | number, { threadId?: string; request: PendingRequest }>();
  private settings = new Map<string, RuntimeSettings>();
  private legacySwitching = new Set<string>();
  private readonly historyReads = new Map<string, Promise<{ raw: Record<string, unknown>; summaryOnly?: true }>>();
  private readonly summaryUntil = new Map<string, number>();
  private _version = "unknown";
  private _capabilities: AdapterCapabilities = { codexVersion: "unknown", methods: [], supportsSteer: true, supportsApprovals: true, supportsDiff: true, supportsPlan: true };

  constructor(private readonly options: {
    cwd?: string;
    remote?: CodexProfile;
    restored?: (state: RuntimeState) => void;
    environment?: NodeJS.ProcessEnv;
    args?: string[];
    prepare?: () => Promise<void>;
    quiet?: boolean;
  } = {}) {}

  get version(): string { return this._version; }
  get capabilities(): AdapterCapabilities { return this._capabilities; }
  get pid(): number | undefined { return this.child?.pid ?? this.runtimePid; }
  get connected(): boolean { return Boolean(this.link && !this.link.destroyed); }

  controlState() {
    return {
      version: this.version, capabilities: this.capabilities, pid: this.pid,
      active: [...this.activeTurns], loaded: [...this.loadedThreads],
      pending: [...this.pendingRequests], settings: [...this.settings],
    };
  }

  // Keep ownership facts in the runtime even if Web misses the RPC response.
  recordRuntimeResult(method: string, threadId: string | undefined, response: unknown) {
    const result = response as { thread?: { id?: string }; turn?: { id?: string } } | undefined;
    if (["thread/start", "thread/resume", "thread/fork"].includes(method)) {
      const id = result?.thread?.id ?? threadId;
      if (id) {
        this.loadedThreads.add(id);
        this.settings.set(id, runtimeSettingsFromRaw(result));
      }
    }
    if (method === "turn/start" && threadId && result?.turn?.id) this.activeTurns.set(threadId, result.turn.id);
  }

  private async attach(profile: CodexProfile) {
    const socket = await connectRuntime(profile, {
      restore: state => {
        this.runtimePid = state.pid;
        this.runtimeRevision = state.revision;
        this._version = state.version;
        this._capabilities = state.capabilities;
        this.activeTurns = new Map(state.active);
        this.loadedThreads = new Set(state.loaded);
        this.settings = new Map(state.settings);
        this.pendingRequests = new Map(state.pending);
        this.options.restored?.(state);
      },
      receive: line => this.handleLine(line),
      disconnect: () => {
        this.link = undefined;
        this._version = "unknown";
        this.rejectAll(new Error("Codex 运行服务已断开，请重新连接并核对任务状态"));
      },
    });
    if (this.stopping || socket.destroyed) { socket.destroy(); throw new Error("Codex runtime disconnected"); }
    this.link = socket;
  }

  get activeThreadIds(): string[] { return [...this.activeTurns.keys()]; }
  get pendingCount(): number { return this.pendingRequests.size; }
  getPendingRequests(threadId: string): PendingRequest[] { return [...this.pendingRequests.values()].filter((entry) => entry.threadId === threadId).map((entry) => entry.request); }
  activeTurnId(threadId: string): string | undefined {
    return this.activeTurns.get(threadId);
  }
  ownsTurn(threadId: string, turnId?: string): boolean {
    const ownedTurnId = this.activeTurns.get(threadId);
    return Boolean(ownedTurnId && (!turnId || ownedTurnId === turnId));
  }
  controlsThread(threadId: string): boolean { return this.loadedThreads.has(threadId); }
  runtimeSettings(threadId: string): RuntimeSettings | undefined { return this.settings.get(threadId); }
  needsSwitchReload(threadId: string) { return this.legacySwitching.has(threadId); }

  async updateTurnSettings(threadId: string, turnId: string, changes: LiveSettings) {
    if (!this.ownsTurn(threadId, turnId)) throw new Error("此轮已结束或由其他窗口管理");
    try {
      const result = await this.request("turn/settings/update", { threadId, turnId, ...changes }) as { status?: string };
      if (result?.status !== "applied") throw new Error("Codex 未确认修改，当前轮次可能已经结束");
      this.legacySwitching.delete(threadId);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message.includes("step_model_switching")) {
        this.legacySwitching.add(threadId);
        throw new Error("旧会话尚未启用实时调整，请在任务结束后点击「重新载入会话」。当前任务将继续执行。");
      }
      if (message.includes("fallback metadata")) throw new Error("Codex 缺少此模型的能力信息，无法实时调整，请使用下一轮执行设置。");
      throw error;
    }
  }

  // A previously loaded thread cannot acquire the feature by joining it again.
  // Never unload one automatically, or while it owns work or background tools.
  async reloadForSwitching(threadId: string) {
    const idle = () => this.needsSwitchReload(threadId) && this.controlsThread(threadId) &&
      !this.ownsTurn(threadId) && !this.getPendingRequests(threadId).length;
    if (!idle()) throw new Error("请等待会话空闲");
    const terminals = await this.request("thread/backgroundTerminals/list", { threadId, limit: 1 }) as { data: unknown[] };
    if (terminals.data.length || (await this.getGoal(threadId))?.status === "active" || !idle())
      throw new Error("请先结束后台终端、活动任务和目标");
    const result = await this.request("thread/unsubscribe", { threadId }) as { status: string };
    if (result.status !== "unsubscribed") throw new Error("无法安全释放该会话");
    this.loadedThreads.delete(threadId);
    await this.ensureLoaded(threadId);
    this.legacySwitching.delete(threadId);
  }
  async updatePermissions(threadId: string, input: PermissionUpdate): Promise<RuntimeSettings> {
    const update = permissionUpdateSchema.parse(input);
    if (!await this.tryTakeControl(threadId)) throw new Error("无法接管会话，请先在其他 Codex 窗口释放该会话");
    const matches = () => {
      const actual = permissionsFromRuntime(this.settings.get(threadId));
      return (!update.sandbox || actual.sandbox === update.sandbox) &&
        (!update.approvalPolicy || actual.approvalPolicy === update.approvalPolicy);
    };
    if (matches()) return this.settings.get(threadId)!;
    // Built-in profiles survive resume. A raw sandboxPolicy may revert on restart.
    const profile = update.sandbox === "workspace-write" ? ":workspace" : `:${update.sandbox}`;
    await this.request("thread/settings/update", {
      threadId,
      ...(update.sandbox ? { permissions: profile } : {}),
      ...(update.approvalPolicy ? { approvalPolicy: update.approvalPolicy } : {}),
    });
    // The RPC acknowledgement is empty. The settings event may arrive on either side of it.
    if (!matches()) {
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); unsubscribe(); resolve(); };
        const timer = setTimeout(done, 5000);
        const unsubscribe = this.onEvent((event) => {
          if (event.sourceMethod === "server/exit" || (event.threadId === threadId &&
              (event.sourceMethod === "thread/closed" || (event.sourceMethod === "thread/settings/updated" && matches())))) done();
        });
      });
    }
    if (!matches() || !this.controlsThread(threadId)) throw new Error("未收到 Codex 的权限变更确认，请刷新会话查看实际设置");
    return this.settings.get(threadId)!;
  }
  async tryTakeControl(threadId: string): Promise<boolean> {
    if (this.loadedThreads.has(threadId)) return true;
    try {
      const result = await this.request("thread/resume", { threadId, excludeTurns: true });
      this.settings.set(threadId, runtimeSettingsFromRaw(result));
      this.loadedThreads.add(threadId);
      return true;
    } catch {
      return false;
    }
  }

  onEvent(listener: Listener): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }

  async start(): Promise<void> {
    if (this.starting) return this.starting;
    if (this.connected || (this.child && !this.child.killed)) return;
    this.stopping = false;
    this.starting = this.launch().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async launch(): Promise<void> {
    if (this.options.remote) return this.attach(this.options.remote);
    await this.options.prepare?.();
    if (this.stopping) throw new Error("Codex app-server stopped");
    return new Promise((resolve, reject) => {
      const env = this.options.environment ?? process.env;
      const spec = resolveCommandForSpawn(
        config.codexCommand,
        ["app-server", "--listen", "stdio://", ...this.options.args ?? []],
        env,
      );
      const child = spawn(spec.command, spec.args, {
        cwd: this.options.cwd ?? config.codexCwd,
        env,
        windowsHide: true,
      });
      this.child = child;
      const reader = new CodexJsonlReader(
        (line) => this.handleLine(line),
        (id) => this.handleOversize(id),
      );
      child.stdout.on("data", (chunk: Buffer) => {
        if (this.child === child) reader.write(chunk);
      });
      child.stdout.on("error", () => {
        if (this.child === child) this.rejectAll(new Error("无法读取 Codex 输出"));
      });
      if (this.options.quiet) child.stderr.resume();
      else child.stderr.on("data", (chunk) => process.stderr.write(`[codex] ${String(chunk)}`));
      child.stdin.on("error", (error) => {
        if (!this.stopping) this.rejectAll(error);
      });
      child.once("error", (error) => {
        this.activeTurns.clear();
        this.loadedThreads.clear();
        this.settings.clear();
        this.rejectAll(error);
        if (!this.stopping) reject(error);
      });
      child.once("exit", (code, signal) => {
        if (this.child !== child) return;
        this.child = null;
        this._version = "unknown";
        this.pendingRequests.clear();
        // Do not leave a turn owned by a process that no longer exists. The
        // activity tracker uses this map to decide whether a thread is
        // interruptible; stale entries make a restarted app-server look
        // permanently busy and prevent the next message from starting.
        this.activeTurns.clear();
        this.loadedThreads.clear();
        this.settings.clear();
        this.rejectAll(new Error(`codex app-server exited (${code ?? signal ?? "unknown"})`));
        this.emit({ sourceMethod: "server/exit", params: { code, signal } });
      });
      this.request("initialize", { clientInfo: { name: "codex_console", title: "Codex Console", version: "0.1.0" }, capabilities: { experimentalApi: true } }, 15000)
        .then((result) => {
          const value = (result && typeof result === "object" ? result : {}) as Record<string, unknown>;
          const userAgent = typeof value.userAgent === "string" ? value.userAgent : "";
          const match = userAgent.match(/codex[^/]*\/([^\s]+)/i);
          this._version = match?.[1] ?? userAgent.split(" ")[0] ?? "unknown";
          this._capabilities = { ...this._capabilities, codexVersion: this._version };
          this.notify("initialized", {});
          resolve();
        }).catch((error) => {
          this.activeTurns.clear();
          this.loadedThreads.clear();
          if (this.child === child) {
            this.child = null;
            if (isWindows) terminateProcessTree(child, "SIGKILL");
            else child.kill("SIGTERM");
          }
          reject(error);
        });
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.options.remote) {
      this.link?.destroy();
      return;
    }
    const child = this.child;
    if (!child) return;
    this.child = null;
    this.activeTurns.clear();
    this.loadedThreads.clear();
    this.pendingRequests.clear();
    this.settings.clear();
    this._version = "unknown";
    this.rejectAll(new Error("Codex app-server stopped"));
    if (isWindows) {
      child.stdin.end();
      await new Promise<void>((resolve) => {
        const forceTimer = setTimeout(() => terminateProcessTree(child, "SIGKILL"), 400);
        const doneTimer = setTimeout(() => { clearTimeout(forceTimer); resolve(); }, 1500);
        child.once("exit", () => { clearTimeout(forceTimer); clearTimeout(doneTimer); resolve(); });
      });
    } else {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => { const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 1500); child.once("exit", () => { clearTimeout(timer); resolve(); }); });
    }
  }

  async request(method: string, params?: unknown, timeoutMs = 60000): Promise<unknown> {
    await this.startIfNeeded(method);
    // Opt in on the session only. A process-wide toggle cannot change
    // sessions already loaded by app-server and would affect other clients.
    if (["thread/start", "thread/resume", "thread/fork"].includes(method)) {
      const thread = params as { config?: object; ephemeral?: boolean };
      if (!thread?.ephemeral) params = { ...thread, config: { ...thread?.config, "features.step_model_switching": true } };
    }
    const child = this.child;
    const link = this.link;
    if (!link && !child?.stdin.writable) throw new Error("Codex app-server is unavailable");
    const id = this.nextId++;
    const message = { method, id, params: params ?? {} };
    const line = child ? JSON.stringify(message) + "\n" : "";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiters.delete(id); reject(new Error(`RPC timeout: ${method}`)); }, timeoutMs);
      this.waiters.set(id, { resolve, reject, timer });
      if (link) {
        if (!sendFrame(link, { ...message, timeoutMs })) {
          clearTimeout(timer);
          this.waiters.delete(id);
          reject(new Error("无法向 Codex 运行服务发送请求"));
        }
        return;
      }
      child!.stdin.write(line, (error) => {
        if (!error) return;
        const waiter = this.waiters.get(id);
        if (!waiter) return;
        clearTimeout(waiter.timer);
        this.waiters.delete(id);
        waiter.reject(error);
      });
    });
  }

  notify(method: string, params?: unknown): void {
    const child = this.child;
    if (child?.stdin.writable) child.stdin.write(JSON.stringify({ method, params: params ?? {} }) + "\n");
  }

  async listThreads(cwd?: string): Promise<ThreadSummary[]> {
    const result = await this.request("thread/list", { cwd: cwd ?? null, limit: 100, sortKey: "updated_at", useStateDbOnly: true });
    const data = (result && typeof result === "object" ? (result as Record<string, unknown>).data : []) as unknown[];
    return Array.isArray(data) ? data.map(summaryFromRaw).filter((item) => item.id) : [];
  }

  async listThreadPage(
    input: { cwd?: string; cursor?: string; archived?: boolean; searchTerm?: string },
    options: { useStateDbOnly?: boolean } = {},
  ): Promise<{ threads: ThreadSummary[]; nextCursor: string | null }> {
    // The normal thread/list path scans and repairs every rollout JSONL file. On
    // machines with a large Codex history that makes the first screen wait many
    // seconds. The state database has the same ordered summaries and is safe for
    // the interactive list; callers can opt into the slower reconciliation pass.
    const result = await this.request("thread/list", {
      ...input,
      limit: 100,
      sortKey: "updated_at",
      useStateDbOnly: options.useStateDbOnly ?? true,
    }) as { data?: unknown[]; nextCursor?: string };
    return { threads: (result.data ?? []).map(summaryFromRaw).filter((thread) => thread.id), nextCursor: result.nextCursor ?? null };
  }

  async listModels(): Promise<ModelOption[]> {
    const models: ModelOption[] = [];
    let cursor: string | null = null;
    do {
      const result = await this.request("model/list", {
        cursor,
        limit: 100,
        includeHidden: false,
      });
      const value = (result && typeof result === "object" ? result : {}) as Record<string, unknown>;
      const data = Array.isArray(value.data) ? value.data : [];
      for (const raw of data) {
        if (!raw || typeof raw !== "object") continue;
        const model = raw as Record<string, unknown>;
        const id = typeof model.id === "string" ? model.id : "";
        const slug = typeof model.model === "string" ? model.model : id;
        if (!id || !slug) continue;
        models.push({
          id,
          model: slug,
          displayName:
            typeof model.displayName === "string" ? model.displayName : slug,
          description:
            typeof model.description === "string" ? model.description : "",
          isDefault: model.isDefault === true,
          supportedReasoningEfforts: Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts as ModelOption["supportedReasoningEfforts"] : [],
          defaultReasoningEffort: typeof model.defaultReasoningEffort === "string" ? model.defaultReasoningEffort : undefined,
          serviceTiers: Array.isArray(model.serviceTiers) ? model.serviceTiers as ModelOption["serviceTiers"] : [],
          defaultServiceTier: typeof model.defaultServiceTier === "string" ? model.defaultServiceTier : null,
          inputModalities: Array.isArray(model.inputModalities)
            ? model.inputModalities.filter(
                (entry): entry is "text" | "image" | "audio" =>
                  entry === "text" || entry === "image" || entry === "audio",
              )
            : ["text"],
        });
      }
      cursor = typeof value.nextCursor === "string" ? value.nextCursor : null;
    } while (cursor);
    return models;
  }

  async readPreview(threadId: string, onDelayed?: DelayedPreview, options?: {
    metadata: Record<string, unknown>; includeCompletedTail: boolean;
  }): Promise<ThreadSnapshot> {
    const raw = options?.metadata ?? await this.readThreadMetadata(threadId);
    if (raw.historyMode !== "paginated") return this.readThread(threadId, raw);
    const turns = await this.readHistoryPages(threadId, "summary");
    const owned = this.activeTurnId(threadId);
    let latest = turns.at(-1);
    // The runtime can be ahead of the history index, including just after a
    // steer or a reconnect. Never infer ownership from a saved turn status.
    if (owned && latest?.id !== owned && !turns.some(turn => turn.id === owned)) {
      latest = { id: owned, status: "inProgress", itemsView: "summary", items: [] };
      turns.push(latest);
    }
    const turnId = latest?.id;
    const preview = (page?: HistoryPage, state?: TimelineItem["recentProcessState"]) => {
      const items = (page?.data ?? []).flatMap<Record<string, unknown>>(entry => {
        if (entry.turnId !== turnId || !entry.item || typeof entry.item !== "object") return [];
        const item = entry.item as Record<string, unknown>;
        return [{ ...item, startedAtMs: item.startedAtMs ?? entry.startedAtMs }];
      }).reverse();
      let history = turns;
      if (latest && items.length) {
        const ids = new Set(items.map(item => item.id));
        // A mid-turn answer (e.g. a question to the user) can be hours
        // older than the tail. Keep the page's native order and put older
        // summary items before it, even if their phase is final_answer.
        const missing = Array.isArray(latest.items) ? latest.items.filter(item => !ids.has(item.id)) : [];
        const newest = itemStartedAtFromRaw(items.at(-1));
        const after = (item: Record<string, unknown>) => {
          const at = itemStartedAtFromRaw(item);
          return item.type !== "userMessage" && at && newest && at > newest;
        };
        const merged = [...missing.filter(item => !after(item)), ...items, ...missing.filter(after)];
        history = [...turns.slice(0, -1), { ...latest, items: merged, itemsView: page?.nextCursor ? "summary" : "full" }];
      }
      const deferred = new Set(history.filter(t => t.itemsView !== "full").map(t => t.id));
      const snapshot = snapshotFromRaw({ ...raw, turns: history });
      for (const item of snapshot.items) {
        if (item.kind === "user" && item.turnId && deferred.delete(item.turnId)) {
          item.deferredProcess = true;
          if (item.turnId === turnId) {
            if (items.length && page?.nextCursor) item.deferredProcessCursor = page.nextCursor;
            if (state) item.recentProcessState = state;
          }
        }
      }
      snapshot.thread.activeTurnId = owned ?? snapshot.thread.activeTurnId;
      snapshot.thread.runtimeSettings = { ...snapshot.thread.runtimeSettings, ...this.settings.get(threadId) };
      snapshot.pendingRequests = this.getPendingRequests(threadId);
      return snapshot;
    };
    if (!latest || typeof turnId !== "string" || (latest.status === "completed" && !owned && !options?.includeCompletedTail)) return preview();

    // 500 ms is the first-paint budget, not the RPC deadline. Keep the same
    // bounded request alive and publish it when ready instead of retrying it.
    const pending = this.readItemPage(threadId, turnId, undefined, "desc", 12000).catch(() => undefined);
    if (!onDelayed) {
      const result = await pending;
      return preview(result, result ? undefined : "failed");
    }
    let timer: NodeJS.Timeout | undefined;
    const page = await Promise.race([pending, new Promise<"slow">(resolve => {
      timer = setTimeout(() => resolve("slow"), 500);
    })]);
    clearTimeout(timer);
    if (page !== "slow") return preview(page, page ? undefined : "failed");
    const initial = preview(undefined, "loading");
    void pending.then(result => {
      const prompt = initial.items.find(item => item.turnId === turnId && item.recentProcessState === "loading");
      if (prompt) prompt.recentProcessState = result ? undefined : "failed";
      if (result?.data?.length) applyDelayedPreview(initial, preview(result), turnId);
      onDelayed(initial);
    }).catch(() => console.warn("[codex] Could not deliver recent execution history"));
    return initial;
  }

  private async readItemPage(threadId: string, turnId: string, cursor: string | undefined, sortDirection: "asc" | "desc", budgetMs: number): Promise<HistoryPage> {
    const deadline = performance.now() + budgetMs;
    let limit = 60;
    while (true) {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) throw new Error("RPC timeout: thread/items/list");
      try {
        return await this.request("thread/items/list", {
          threadId, turnId, limit, sortDirection, cursor: cursor ?? null,
        }, remaining) as HistoryPage;
      } catch (error) {
        if (!(error instanceof CodexFrameTooLarge) || limit === 1) throw error;
        limit = Math.floor(limit / 2);
      }
    }
  }

  async processPage(threadId: string, turnId: string, cursor?: string, older = false) {
    const page = await this.readItemPage(threadId, turnId, cursor, older ? "desc" : "asc", 12000);
    const items: TimelineItem[] = [];
    for (const entry of page.data ?? []) {
      if (entry.turnId !== turnId || !entry.item) continue;
      const item = itemFromRaw(entry.item, timestampToIso(entry.startedAtMs));
      if (item.kind === "user" || (item.kind === "agent" && item.status !== "commentary")) continue;
      items.push({ ...item, turnId });
    }
    return { items: older ? items.reverse() : items, nextCursor: page.nextCursor ?? null };
  }

  // Read the original history without resuming it or taking thread ownership.
  async linkedProcessPage(threadId: string, turnId: string, cursor?: string, older = false) {
    const metadata = await this.readThreadMetadata(threadId);
    if (metadata.id !== threadId) throw new Error("原会话不匹配");
    if (metadata.historyMode === "paginated") return this.processPage(threadId, turnId, cursor, older);
    const snapshot = await this.readThread(threadId, metadata);
    if (snapshot.thread.id !== threadId) throw new Error("原会话不匹配");
    return legacyProcessPage(snapshot, turnId, cursor, older);
  }

  async readThread(threadId: string, metadata?: Record<string, unknown>): Promise<ThreadSnapshot> {
    let reading = this.historyReads.get(threadId);
    if (!reading) {
      reading = this.readRawThread(threadId, metadata).finally(() => this.historyReads.delete(threadId));
      this.historyReads.set(threadId, reading);
    }
    const { raw, summaryOnly } = await reading;
    const snapshot = snapshotFromRaw(raw);
    if (summaryOnly) snapshot.historyDetail = "summary";
    snapshot.thread.runtimeSettings = { ...snapshot.thread.runtimeSettings, ...this.settings.get(threadId) };
    snapshot.pendingRequests = this.getPendingRequests(threadId);
    return snapshot;
  }

  async getGoal(threadId: string): Promise<Goal | null> {
    const result = await this.request("thread/goal/get", { threadId }) as { goal: unknown };
    return goalFromRaw(result.goal, threadId);
  }

  async setGoal(threadId: string, update: GoalUpdate): Promise<Goal> {
    const input = goalUpdateSchema.parse(update);
    await this.ensureLoaded(threadId);
    const result = await this.request("thread/goal/set", { threadId, ...input, origin: "user" }) as { goal: unknown };
    const goal = goalFromRaw(result.goal, threadId);
    if (!goal) throw new Error("Codex 未返回更新后的目标");
    return goal;
  }

  async clearGoal(threadId: string): Promise<void> {
    await this.ensureLoaded(threadId);
    await this.request("thread/goal/clear", { threadId, origin: "user" });
  }

  private async readThreadMetadata(threadId: string): Promise<Record<string, unknown>> {
    const result = await this.request("thread/read", { threadId, includeTurns: false }) as { thread: Record<string, unknown> };
    const raw = result.thread;
    if (!raw || typeof raw.id !== "string") throw new Error("Codex 返回了无效的线程数据");
    return raw;
  }

  private async readRawThread(threadId: string, metadata?: Record<string, unknown>): Promise<{ raw: Record<string, unknown>; summaryOnly?: true }> {
    const raw = metadata ?? await this.readThreadMetadata(threadId);
    if (raw.historyMode !== "paginated") {
      const history = await this.request("thread/read", { threadId, includeTurns: true }) as { thread: Record<string, unknown> };
      return { raw: history.thread };
    }
    const partial: Record<string, unknown>[] = [];
    if ((this.summaryUntil.get(threadId) ?? 0) <= Date.now()) {
      this.summaryUntil.delete(threadId);
      try {
        return { raw: { ...raw, turns: await this.readHistoryPages(threadId, "full", undefined, partial) } };
      } catch (error) {
        if (!(error instanceof CodexFrameTooLarge) && (!(error instanceof Error) || error.message !== "RPC timeout: thread/turns/list")) throw error;
        if (this.summaryUntil.size >= 128) {
          const oldest = this.summaryUntil.keys().next().value;
          if (oldest !== undefined) this.summaryUntil.delete(oldest);
        }
        this.summaryUntil.set(threadId, Date.now() + historyFallbackCooldownMs);
      }
    }
    const summaries = await this.readHistoryPages(threadId, "summary");
    const byId = new Map(partial.filter(t => typeof t.id === "string").map(t => [t.id, t]));
    return { raw: { ...raw, turns: summaries.map(t => byId.get(t.id) ?? t) }, summaryOnly: true };
  }

  async conversationTurns(threadId: string, recentTurns?: number): Promise<unknown[]> {
    const info = await this.readThreadMetadata(threadId);
    if (info.id !== threadId) throw new Error("源会话 ID 不匹配");
    if (info.historyMode === "paginated") return this.readHistoryPages(threadId, "summary", recentTurns);
    const { thread } = await this.request("thread/read", { threadId, includeTurns: true }) as { thread: { id: string; turns?: unknown[] } };
    if (thread.id !== threadId || !Array.isArray(thread.turns)) throw new Error("无法读取原会话历史");
    return recentTurns ? thread.turns.slice(-recentTurns) : thread.turns;
  }

  private async readHistoryPages(threadId: string, itemsView: HistoryView, recentTurns?: number, turns: Record<string, unknown>[] = []): Promise<Record<string, unknown>[]> {
    // Fetch recent detail first so a slow older page doesn't discard it.
    const descending = Boolean(recentTurns) || itemsView === "full";
    let cursor: string | null = null;
    const seen = new Set<string>();
    const deadline = performance.now() + fullHistoryBudgetMs;
    do {
      const timeout = itemsView === "full" ? Math.ceil(deadline - performance.now()) : undefined;
      if (timeout !== undefined && timeout <= 0) throw new Error("RPC timeout: thread/turns/list");
      let page: HistoryPage;
      try {
        const limit = recentTurns ? recentTurns - turns.length : itemsView === "full" ? (cursor ? 20 : 2) : 100;
        page = await this.request("thread/turns/list", { threadId, cursor, limit, sortDirection: descending ? "desc" : "asc", itemsView }, timeout) as HistoryPage;
      } catch (error) {
        if (cursor === null && turns.length === 0 && error instanceof Error && /not materialized yet/i.test(error.message)) return [];
        throw error;
      }
      if (Array.isArray(page.data)) turns.push(...page.data);
      if (recentTurns && turns.length >= recentTurns) break;
      cursor = typeof page.nextCursor === "string" ? page.nextCursor : null;
      if (cursor && seen.has(cursor)) throw new Error("Codex 返回了重复的历史分页游标");
      if (cursor) seen.add(cursor);
    } while (cursor);
    return descending ? turns.slice(0, recentTurns).reverse() : turns;
  }

  async startThread(input: { cwd?: string; model?: string; sandbox?: string; approvalPolicy?: string }): Promise<ThreadSnapshot> {
    const params = { cwd: input.cwd ?? config.codexCwd, model: input.model ?? null, sandbox: input.sandbox ?? null, approvalPolicy: input.approvalPolicy ?? null, ephemeral: false };
    const result = await this.request("thread/start", params);
    const thread = (result && typeof result === "object" ? (result as Record<string, unknown>).thread : result) as unknown;
    const summary = summaryFromRaw(thread);
    this.settings.set(summary.id, runtimeSettingsFromRaw(result));
    summary.runtimeSettings = this.settings.get(summary.id);
    this.loadedThreads.add(summary.id);
    return { thread: summary, items: [], pendingRequests: [], changedFiles: [], plan: [], diff: "" };
  }

  async resumeThread(threadId: string): Promise<ThreadSnapshot> { const result = await this.request("thread/resume", { threadId, excludeTurns: true }); this.settings.set(threadId, runtimeSettingsFromRaw(result)); this.loadedThreads.add(threadId); return this.readPreview(threadId); }
  async archiveThread(threadId: string): Promise<void> { await this.request("thread/archive", { threadId }); }
  async unarchiveThread(threadId: string): Promise<void> { await this.request("thread/unarchive", { threadId }); }

  async forkThread(threadId: string, input: ThreadForkInput = {}): Promise<ThreadSnapshot> {
    const boundary = threadForkSchema.parse(input);
    return this.createFork(threadId, boundary);
  }

  async forkFromTranscript(source: { threadId: string; path: string }, cwd: string, model: string | undefined, permissions: Required<PermissionUpdate>) {
    const snapshot = await this.createFork(source.threadId, {
      path: source.path, cwd, model, sandbox: permissions.sandbox, approvalPolicy: permissions.approvalPolicy,
    });
    const actual = permissionsFromRuntime(snapshot.thread.runtimeSettings);
    if (actual.sandbox !== permissions.sandbox || actual.approvalPolicy !== permissions.approvalPolicy) {
      throw new Error("目标账号未应用原会话权限，已取消切换。请检查目标账号的权限配置");
    }
    return snapshot;
  }

  private async createFork(threadId: string, options: Record<string, unknown>): Promise<ThreadSnapshot> {
    const result = await this.request("thread/fork", {
      threadId, ...options, excludeTurns: true, deferGoalContinuation: true,
    }) as { thread: { id: string } };
    if (!result.thread?.id || result.thread.id === threadId) throw new Error("Codex 未返回有效的新分支");
    this.loadedThreads.add(result.thread.id);
    this.settings.set(result.thread.id, runtimeSettingsFromRaw(result));
    const snapshot = await this.readThread(result.thread.id);
    snapshot.thread.canRetry = true;
    return snapshot;
  }
  async startTurn(threadId: string, input: TurnInput, settings?: ExecutionSettings, queuedId?: string): Promise<unknown> {
    await this.ensureLoaded(threadId);
    const params = { threadId, input: userInputFromTurn(input), ...executionParams(settings ?? {}, this.settings.get(threadId)?.model) };
    const result = queuedId && this.options.remote
      ? await this.request("runtime/dequeue", { queuedId, params })
      : await this.request("turn/start", params);
    const turn = result && typeof result === "object" ? (result as Record<string, unknown>).turn : undefined;
    if (turn && typeof turn === "object" && typeof (turn as Record<string, unknown>).id === "string") this.activeTurns.set(threadId, String((turn as Record<string, unknown>).id));
    return result;
  }

  async steerTurn(threadId: string, turnId: string, input: TurnInput): Promise<unknown> { return this.request("turn/steer", { threadId, expectedTurnId: turnId, input: userInputFromTurn(input) }); }
  async interruptTurn(threadId: string, turnId: string): Promise<unknown> { return this.request("turn/interrupt", { threadId, turnId }); }
  async rollbackLastTurn(threadId: string): Promise<ThreadSnapshot> {
    await this.ensureLoaded(threadId);
    const metadata = await this.readThreadMetadata(threadId);
    const paginated = metadata.historyMode === "paginated";
    const raw = paginated ? metadata : (await this.request("thread/read", { threadId, includeTurns: true }) as { thread: Record<string, unknown> }).thread;
    const turns = paginated
      ? (await this.request("thread/turns/list", { threadId, limit: 1, sortDirection: "desc", itemsView: "summary" }) as HistoryPage).data ?? []
      : Array.isArray(raw.turns) ? raw.turns as Record<string, unknown>[] : [];
    const last = turns.at(-1);
    if (!last || typeof last.id !== "string") throw new Error("该线程没有可以回退的消息");
    if (last.status === "inProgress") throw new Error("请先中止当前运行，再重新发送最近消息");
    if (paginated) {
      await this.request("thread/revert", { threadId, beforeTurnId: last.id });
      return this.readThread(threadId);
    }
    try {
      await this.request("thread/rollback", { threadId, numTurns: 1 });
      return this.readThread(threadId);
    } catch (error) {
      if (!(error instanceof Error) || !/unknown variant [`'"]thread\/rollback|method not found|unknown method/i.test(error.message)) throw error;
    }
    const previous = turns.at(-2);
    const settings = previous ? undefined : await this.request("thread/resume", { threadId, excludeTurns: true }) as Record<string, unknown>;
    const sandbox = settings?.sandbox && typeof settings.sandbox === "object" ? settings.sandbox as Record<string, unknown> : undefined;
    const sandboxMode = sandbox?.type === "readOnly" ? "read-only" : sandbox?.type === "workspaceWrite" ? "workspace-write" : sandbox?.type === "dangerFullAccess" ? "danger-full-access" : undefined;
    const result = previous
      ? await this.request("thread/fork", { threadId, lastTurnId: previous.id }) as { thread: Record<string, unknown> }
      : await this.request("thread/start", { cwd: raw.cwd, model: settings?.model ?? raw.model ?? null, modelProvider: settings?.modelProvider ?? raw.modelProvider ?? null, approvalPolicy: settings?.approvalPolicy ?? null, sandbox: sandboxMode ?? null, config: typeof settings?.reasoningEffort === "string" ? { model_reasoning_effort: settings.reasoningEffort } : null, ephemeral: false }) as { thread: Record<string, unknown> };
    const replacement = snapshotFromRaw(result.thread);
    if (!replacement.thread.id) throw new Error("Codex 未返回重发分支的线程 ID");
    this.loadedThreads.add(replacement.thread.id);
    return this.readThread(replacement.thread.id);
  }
  async respond(requestId: string | number, response: unknown): Promise<void> {
    if (!this.pendingRequests.has(requestId)) throw new Error("该请求已处理或不存在，请刷新线程");
    if (this.options.remote) {
      await this.request("runtime/respond", { requestId, response });
      return;
    }
    await this.writeResponse(requestId, response);
    const pending = this.pendingRequests.get(requestId);
    this.pendingRequests.delete(requestId);
    this.emit({ sourceMethod: "serverRequest/resolved", params: { requestId, threadId: pending?.threadId } });
  }

  private async startIfNeeded(method: string): Promise<void> { if (method !== "initialize") await this.start(); }
  private async ensureLoaded(threadId: string): Promise<void> {
    if (this.loadedThreads.has(threadId)) return;
    const result = await this.request("thread/resume", { threadId, excludeTurns: true });
    this.settings.set(threadId, runtimeSettingsFromRaw(result));
    this.loadedThreads.add(threadId);
  }

  private handleOversize(id: number | undefined): void {
    console.warn("[codex] Skipped an oversized stdio frame", id ?? "unknown");
    if (id === undefined) return;
    const waiter = this.waiters.get(id);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.waiters.delete(id);
    waiter.reject(new CodexFrameTooLarge());
  }

  private handleLine(line: string): void {
    try {
      const message = JSON.parse(line);
      if (!message || typeof message !== "object" || Array.isArray(message)) return;
      this.handleMessage(message as RpcMessage);
    } catch {
      console.warn("[codex] Skipped an invalid app-server message");
    }
  }

  private handleMessage(message: RpcMessage): void {
    if ("id" in message && message.id !== undefined && ("result" in message || "error" in message)) {
      const waiter = this.waiters.get(message.id);
      if (!waiter) return;
      clearTimeout(waiter.timer); this.waiters.delete(message.id);
      if (message.oversized) waiter.reject(new CodexFrameTooLarge());
      else if (message.error) waiter.reject(new Error(message.error.message ?? "Codex RPC error")); else waiter.resolve(message.result);
      return;
    }
    if ("method" in message && typeof message.method === "string") {
      const params: Record<string, unknown> = { ...(message.params ?? {}), ...(message.id !== undefined ? { requestId: message.id } : {}) };
      const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
      if (threadId && message.method === "thread/settings/updated") this.settings.set(threadId, runtimeSettingsFromRaw(params.threadSettings));
      if (threadId && message.method === "model/rerouted") this.settings.set(threadId, { ...this.settings.get(threadId), model: typeof params.toModel === "string" ? params.toModel : undefined, reroutedFrom: typeof params.fromModel === "string" ? params.fromModel : undefined, rerouteReason: typeof params.reason === "string" ? params.reason : undefined });
      const turn = params.turn && typeof params.turn === "object" ? params.turn as Record<string, unknown> : undefined;
      const turnId = typeof params.turnId === "string" ? params.turnId : typeof turn?.id === "string" ? turn.id : undefined;
      if (message.id !== undefined) {
        const supported = ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/tool/requestUserInput", "item/permissions/requestApproval", "mcpServer/elicitation/request", "item/tool/call"];
        if (!supported.includes(message.method)) {
          this.child?.stdin.write(JSON.stringify({ id: message.id, error: { code: -32601, message: `Unsupported server request: ${message.method}` } }) + "\n");
          this.emit({ sourceMethod: "configWarning", params: { threadId, message: `当前控制台不支持 Codex 请求 ${message.method}，已拒绝该请求` } });
          return;
        }
        const kind: PendingRequest["kind"] = message.method.includes("requestUserInput") ? "user_input" : message.method.includes("fileChange") ? "file_approval" : message.method.includes("permissions") ? "permissions" : message.method === "item/tool/call" ? "tool_call" : message.method.includes("elicitation") ? "elicitation" : "command_approval";
        const request: PendingRequest = {
          id: message.id, method: message.method, kind, title: kind === "user_input" ? "Codex 需要你的输入" : kind === "tool_call" ? "Codex 请求调用工具" : "Codex 请求执行操作",
          detail: typeof params.command === "string" ? params.command : typeof params.reason === "string" ? params.reason : typeof params.message === "string" ? params.message : "请确认 Codex 的请求",
          command: typeof params.command === "string" ? params.command : undefined,
          cwd: typeof params.cwd === "string" ? params.cwd : undefined,
          questions: Array.isArray(params.questions) ? params.questions as PendingRequest["questions"] : undefined,
          tool: typeof params.tool === "string" ? params.tool : undefined,
          arguments: params.arguments,
          supportedResultFormat: kind === "tool_call" && params.supportedResultFormat === "structuredContent" ? "structuredContent" : undefined,
          permissions: params.permissions && typeof params.permissions === "object" ? params.permissions as Record<string, unknown> : undefined,
          requestedSchema: params.requestedSchema,
          url: typeof params.url === "string" ? params.url : undefined,
          createdAt: new Date().toISOString(),
        };
        this.pendingRequests.set(message.id, { threadId, request });
      }
      if (message.method === "serverRequest/resolved" && (typeof params.requestId === "string" || typeof params.requestId === "number")) this.pendingRequests.delete(params.requestId);
      if ((message.method === "turn/completed" || message.method === "turn/interrupted" || message.method === "thread/closed") && threadId) {
        for (const [id, pending] of this.pendingRequests) if (pending.threadId === threadId) this.pendingRequests.delete(id);
      }
      if (message.method === "turn/started" && threadId && turnId) {
        this.activeTurns.set(threadId, turnId);
      }
      if ((message.method === "turn/completed" || message.method === "turn/interrupted" || message.method === "thread/closed") && threadId) {
        if (message.method === "thread/closed") {
          this.loadedThreads.delete(threadId);
          this.settings.delete(threadId);
        }
        const activeTurnId = this.activeTurns.get(threadId);
        // A late completion from an older turn must not clear a newer turn.
        // Older app-server versions omitted the turn id, so retain the
        // historical behaviour only when no newer id is known.
        if (!turnId || !activeTurnId || activeTurnId === turnId) {
          this.activeTurns.delete(threadId);
        }
      }
      this.emit({ sourceMethod: message.method, params });
    }
  }

  private async writeResponse(id: string | number, result: unknown): Promise<void> {
    const child = this.child;
    if (!child?.stdin.writable) throw new Error("Codex app-server is unavailable");
    child.stdin.write(JSON.stringify({ id, result }) + "\n");
  }

  private emit(raw: { sourceMethod: string; params: Record<string, unknown> }): void {
    let params = raw.params;
    if (params.item) {
      const item = publicItem(params.item);
      if (item !== params.item) params = { ...params, item };
    }
    if (params.turn && typeof params.turn === "object") {
      const turn = params.turn as Record<string, unknown>;
      if (Array.isArray(turn.items)) params = { ...params, turn: { ...turn, items: turn.items.map(publicItem) } };
    }
    const threadValue = params.thread;
    const threadId = typeof params.threadId === "string" ? params.threadId : threadValue && typeof threadValue === "object" && typeof (threadValue as Record<string, unknown>).id === "string" ? String((threadValue as Record<string, unknown>).id) : undefined;
    const event: ConsoleEvent = { eventId: randomUUID(), threadId, sourceMethod: raw.sourceMethod, receivedAt: new Date().toISOString(), event: params };
    notifyListeners(this.listeners, event);
  }

  private rejectAll(error: Error): void { for (const waiter of this.waiters.values()) { clearTimeout(waiter.timer); waiter.reject(error); } this.waiters.clear(); }
}

export { errorTextFromRaw, itemFromRaw, snapshotFromRaw, statusFromRaw, summaryFromRaw, userInputFromTurn };
