import { edit, operation, operateFile, revision, saveText } from "./fileOperations.js";
import { SideChats, sideQuestion } from "./sideChat.js";
import { TaskRunner } from "./taskRunner.js";
import { controlInput } from "./turnControl.js";
import { listSubagents, previewSubagent, subagentProcessPage, subagentTimeline } from "./subagents.js";
import { searchInput } from "./searchTypes.js";
import { assistantInput, suggestSearch } from "./searchAssistant.js";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { stdin as processStdin } from "node:process";
import { Readable } from "node:stream";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import type { WebSocket } from "ws";
import { sendToSockets } from "./socketDelivery.js";
import { z } from "zod";
import { allowedOrigin, config } from "./config.js";
import { loadState, getCustomModels, getState, persistState, setCustomModels } from "./state.js";
import { authenticated, login, logout, requireAuth, setPassword } from "./auth.js";
import { errorTextFromRaw, itemFromRaw, planFromRaw, statusFromRaw, tokenUsageFromRaw } from "./codex.js";
import { launchStandaloneRuntime } from "./runtimeLink.js";
import { CodexProfiles } from "./codexProfiles.js";
import { goalFromRaw, goalUnsupported, goalUpdateSchema } from "./goal.js";
import { executionSettingsSchema, liveUpdateSchema, permissionUpdateSchema } from "./executionSettings.js";
import { QuotaCache } from "./quotaCache.js";
import { inventoryFromRaw, quotasFromRaw, runtimeSettingsFromRaw } from "./runtimeMapping.js";
import type { CodexProfile, ProfilesStatus, ExecutionSettings, QueueEntry, RuntimeInventory, RuntimeSettings } from "./types.js";
import { ExternalCodexController } from "./externalCodex.js";
import { ThreadActivityTracker, type ThreadActivity } from "./threadActivity.js";
import { ThreadIndexReconciler } from "./threadIndex.js";
import { threadForkSchema } from "./threadFork.js";
import { retainLiveTail, retainProcessItems, restoreToolHistory } from "./processHistory.js";
import { continuationSchema } from "./profileContinuation.js";
import { runWorkspaceCommand } from "./workspaceCommand.js";
import { resolveServerDirectory, resolveServerPath } from "./serverDirectory.js";
import { officePreviewKind, OfficePreviewCache, OfficePreviewError } from "./officePreview.js";
import { saveUpload, UploadBodyError } from "./upload.js";
import { sendFileBytes, videoFormat } from "./mediaFile.js";
import { VideoPreview, VideoPreviewError } from "./videoPreview.js";
import type { ConsoleEvent, GoalState, ModelOption, ThreadSnapshot, ThreadStatus, ThreadSummary, TurnAttachment, TurnInput } from "./types.js";

const daemon = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" } });
const codex = new CodexProfiles({
  restore(profile, state) {
    // The runtime is authoritative after reconnect. Discard stale Web caches.
    for (const [id, thread] of knownThreads) {
      if (thread.profile !== profile) continue;
      queuedTurns.delete(id);
      activeCompactions.delete(id);
      lastActivities.delete(id);
      snapshots.delete(id);
    }
    for (const { thread, entries } of state.queues) {
      knownThreads.set(thread.id, { ...thread, profile });
      queuedTurns.set(thread.id, entries);
    }
    runner.restore(profile, state.active);
    for (const id of state.compacting) activeCompactions.add(id);
    for (const socket of sockets) {
      const id = subscriptions.get(socket);
      if (id && knownThreads.get(id)?.profile === profile) socket.close(1012, "Resync");
    }
  },
});
const officialQuota = new QuotaCache(async () => {
  await codex.requireLogin("official");
  return codex.official.request("account/rateLimits/read", {}, 30000);
});
const sockets = new Set<WebSocket>();
const snapshots = new Map<string, ThreadSnapshot>();
const knownThreads = new Map<string, ThreadSummary>();
const lastActivities = new Map<string, ThreadActivity>();
const subscriptions = new Map<WebSocket, string>();
const goalStates = new Map<string, GoalState>();
const activeCompactions = new Set<string>();
const archivedIds = new Set<string>();
const externalCodex = new ExternalCodexController({
  isIgnoredPid: (pid) => codex.pids.includes(pid),
});
type QueuedTurn = QueueEntry;
const queuedTurns = new Map<string, QueuedTurn[]>();
const drainingQueues = new Set<string>();
const turnOperations = new Map<string, Promise<void>>();
const sideChats = new SideChats(config.dataDir);
const runner = new TaskRunner({
  directory: config.dataDir, codex, serialize: serializeTurnOperation,
  queued: id => Boolean(queuedTurns.get(id)?.length),
  unavailable: id => activeCompactions.has(id) || archivedIds.has(id),
  changed: (threadId, control) => broadcast({ type: "turn_control", threadId, control }, threadId),
  stopped: (threadId, turnId, status) => {
    const thread = knownThreads.get(threadId);
    if (archivedIds.has(threadId) || (!thread && !codex.forThread(threadId).controlsThread(threadId))) return;
    const title = (snapshots.get(threadId)?.thread.title || thread?.title)?.split("\n", 1)[0]?.trim().slice(0, 60);
    broadcast({ type: "task_stopped", threadId, turnId, status, title });
  },
});
let refreshingActivities: Promise<void> | null = null;
let cachedApiModels: ModelOption[] = [];
const runningCommands = new Map<string, AbortController>();
const officePreviews = new OfficePreviewCache();
const videoPreviews = new VideoPreview();
const activityTracker = new ThreadActivityTracker(
  (threadId, turnId) => codex.forThread(threadId).ownsTurn(threadId, turnId),
  (rolloutPath) => externalCodex.ownerFor(rolloutPath),
  (id) => codex.forThread(id).activeTurnId(id),
);
let planningSearch = false;
const threadIndex = new ThreadIndexReconciler({
  scan: (archived) => codex.listThreadPage({ archived }, { useStateDbOnly: false }),
  updated: (archived) => broadcast({ type: "thread_index_updated", archived }),
  failed: () => daemon.log.warn("后台线程索引补全失败；快速列表仍可用，稍后将重试"),
});
let startedAt = Date.now();

function isTurnActiveStatus(status: ThreadStatus): boolean {
  return status === "running" || status === "waiting_approval" || status === "waiting_input";
}

function requestId(request: { id: string | number }): string { return String(request.id); }
function ok<T>(request: { id: string | number }, data: T) { return { ok: true, data, requestId: requestId(request) }; }
function failure(request: { id: string | number }, code: string, message: string, retryable = false) { return { ok: false, error: { code, message, retryable }, requestId: requestId(request) }; }

function publicThread(thread: ThreadSummary): ThreadSummary {
  const { rolloutPath: _rolloutPath, ...value } = thread;
  return { ...value, runtimeSettings: codex.forThread(thread.id).runtimeSettings(thread.id) ?? value.runtimeSettings };
}

async function refreshedSnapshot(id: string) {
  const snapshot = await codex.readPreview(id, initial => {
    // The page may finish during enrichment, after subscription, or after a
    // different snapshot has already replaced this one (including revert).
    if (snapshots.get(id) === initial) {
      broadcast({ type: "thread_snapshot", eventId: randomUUID(), snapshot: publicSnapshot(initial) }, id);
    }
  });
  if (snapshot.thread.historyMode !== "paginated") retainProcessItems(snapshot, snapshots.get(id));
  if (snapshot.historyDetail === "summary" || snapshot.thread.historyMode === "legacy") {
    await restoreToolHistory(snapshot).catch(() => { /* An unavailable rollout must not block history. */ });
  }
  return snapshot;
}

function cachePreview(snapshot: ThreadSnapshot) {
  const { id, activeTurnId, historyMode } = snapshot.thread;
  if (historyMode === "paginated" && activeTurnId) retainLiveTail(snapshot, snapshots.get(id), activeTurnId);
  snapshots.set(id, snapshot);
}

function publicSnapshot(snapshot: ThreadSnapshot): ThreadSnapshot {
  return { ...snapshot, needsSwitchReload: codex.forThread(snapshot.thread.id).needsSwitchReload(snapshot.thread.id), control: runner.controls.get(snapshot.thread.id), compaction: activeCompactions.has(snapshot.thread.id) ? "running" : snapshot.compaction, thread: publicThread(snapshot.thread), pendingRequests: codex.forThread(snapshot.thread.id).getPendingRequests(snapshot.thread.id), goalState: goalStates.get(snapshot.thread.id) };
}

async function readGoalState(threadId: string): Promise<GoalState> {
  if (!knownThreads.has(threadId)) {
    knownThreads.set(threadId, await codex.readSummary(threadId));
  }
  const canControl = codex.forThread(threadId).controlsThread(threadId);
  const goal = await codex.forThread(threadId).getGoal(threadId);
  const state: GoalState = { goal, supported: true, canControl, controlReason: canControl ? undefined : "此线程由其他 Codex 窗口持有，或尚未由控制台接管。请在原窗口暂停/退出后重新打开线程；控制台不会强制关闭它。" };
  goalStates.set(threadId, state);
  return state;
}

function broadcast(payload: object, threadId?: string): void {
  sendToSockets(sockets, payload, (socket) => !threadId || subscriptions.get(socket) === threadId);
}

const uploadRoot = path.join(config.dataDir, "uploads");
let activeUploads = 0;

function customModelOption(model: string, displayName: string): ModelOption {
  return {
    id: `custom:${model}`,
    model,
    displayName,
    description: "自定义模型名称，由本机 Codex 配置的模型提供商解析",
    isDefault: false,
    isCustom: true,
    profile: "api",
    inputModalities: ["text", "image", "audio"],
  };
}

function mergeModels(official: ModelOption[], profile: CodexProfile): ModelOption[] {
  const result: ModelOption[] = official.map((entry) => ({ ...entry, profile }));
  if (profile === "official") return result;
  const known = new Set(official.map((entry) => entry.model));
  for (const entry of getCustomModels()) {
    if (known.has(entry.model)) continue;
    result.push(customModelOption(entry.model, entry.displayName));
    known.add(entry.model);
  }
  return result;
}

function queueState(threadId: string): void {
  broadcast({ type: "turn_queue_state", threadId, queue: queuedTurns.get(threadId) ?? [] }, threadId);
}
async function saveQueue(threadId: string, entries: QueueEntry[]) {
  const thread = knownThreads.get(threadId);
  if (!thread) throw new Error("请先打开线程");
  await codex.forThread(threadId).request("runtime/queue", { thread, entries });
  if (entries.length) queuedTurns.set(threadId, entries);
  else queuedTurns.delete(threadId);
}

async function queueTurn(threadId: string, input: TurnInput, settings: ExecutionSettings = {}): Promise<string> {
  const id = randomUUID();
  const queue = [...(queuedTurns.get(threadId) ?? [])];
  if (queue.length >= 1000) throw new Error("此线程排队指令已达到上限，请先处理队列");
  queue.push({ id, ...input, ...settings, createdAt: new Date().toISOString() });
  await runner.watch(threadId);
  await saveQueue(threadId, queue);
  broadcast(
    {
      type: "turn_queued",
      threadId,
      queuedId: id,
      queueLength: queue.length,
      text: input.text,
      attachments: input.attachments.map(({ name, kind, size }) => ({ name, kind, size })),
    },
    threadId,
  );
  queueState(threadId);
  return id;
}

function uploadKind(mime: string): TurnAttachment["kind"] {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  return "file";
}

async function resolveTurnInput(action: Record<string, unknown>): Promise<TurnInput> {
  const text = typeof action.text === "string" ? action.text.trim() : "";
  const rawAttachments = Array.isArray(action.attachments)
    ? action.attachments.slice(0, 8)
    : [];
  const attachments: TurnAttachment[] = [];
  await mkdir(uploadRoot, { recursive: true, mode: 0o700 });
  let canonicalRoot = await realpath(uploadRoot);
  for (const raw of rawAttachments) {
    if (!raw || typeof raw !== "object") continue;
    const value = raw as Record<string, unknown>;
    if (typeof value.path !== "string") continue;
    const canonicalPath = await realpath(value.path);
    if (
      canonicalPath !== canonicalRoot &&
      !canonicalPath.startsWith(`${canonicalRoot}${path.sep}`)
    ) {
      throw new Error("附件不属于本控制台的上传目录");
    }
    const metadata = await stat(canonicalPath);
    if (!metadata.isFile()) {
      throw new Error("附件不存在或不是文件");
    }
    const mime =
      typeof value.mime === "string" && value.mime.length <= 160
        ? value.mime
        : "application/octet-stream";
    attachments.push({
      name:
        typeof value.name === "string" && value.name.trim()
          ? path.basename(value.name.trim()).slice(0, 180)
          : path.basename(canonicalPath),
      path: canonicalPath,
      mime,
      size: metadata.size,
      kind: uploadKind(mime),
    });
  }
  if (!text && attachments.length === 0) throw new Error("消息不能为空");
  return { text, attachments };
}

const delay = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

async function serializeTurnOperation(
  threadId: string,
  operation: () => Promise<void>,
): Promise<void> {
  const previous = turnOperations.get(threadId);
  const current = (previous?.catch(() => undefined) ?? Promise.resolve()).then(operation);
  turnOperations.set(threadId, current);
  try {
    await current;
  } finally {
    if (turnOperations.get(threadId) === current) turnOperations.delete(threadId);
  }
}

async function takeControl(thread: ThreadSummary): Promise<boolean> {
  if (await codex.forThread(thread.id).tryTakeControl(thread.id)) return true;
  if (!codex.forThread(thread.id).connected) return false;
  const owner = await externalCodex.ownerFor(thread.rolloutPath);
  if (!owner || owner.active) return false;
  await externalCodex.closeIdleOwner(thread.rolloutPath);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await delay(250);
    if (await codex.forThread(thread.id).tryTakeControl(thread.id)) return true;
  }
  return false;
}

async function drainQueuedTurns(threadId: string): Promise<void> {
  if (drainingQueues.has(threadId)) return;
  drainingQueues.add(threadId);
  try { await serializeTurnOperation(threadId, () => drainQueuedTurnsLocked(threadId)); }
  finally { drainingQueues.delete(threadId); }
}
async function drainQueuedTurnsLocked(threadId: string): Promise<void> {
  const queue = queuedTurns.get(threadId);
  const thread = knownThreads.get(threadId);
  if (!queue?.length || !thread || runner.controls.held(threadId) || archivedIds.has(threadId)) return;
  const activity = await activityTracker.inspect(thread);
  if (isTurnActiveStatus(activity.status) || activeCompactions.has(threadId)) return;
  try {
    const server = codex.forThread(threadId);
    if (!server.connected || server.ownsTurn(threadId) || server.getPendingRequests(threadId).length) return;
    if (!(await takeControl(thread))) return;
    const next = queue[0];
    if (!next) return;
    await codex.requireLogin(codex.profileForThread(threadId));
    await codex.forThread(threadId).startTurn(
      threadId,
      { text: next.text, attachments: next.attachments },
      { model: next.model, effort: next.effort, serviceTier: next.serviceTier, mode: next.mode },
      next.id,
    );
    queue.shift();
    if (queue.length === 0) queuedTurns.delete(threadId);
    else queuedTurns.set(threadId, queue);
    broadcast(
      {
        type: "turn_dequeued",
        threadId,
        queuedId: next.id,
        queueLength: queue.length,
      },
      threadId,
    );
    queueState(threadId);
  } catch (error) {
    // A rejected turn/start has no completed turn to recover from. Keep
    // the head for explicit retry instead of resubmitting it every poll.
    if (queue[0]) await runner.blockQueue(threadId, queue[0].id);
    broadcast(
      {
        type: "error",
        error: {
          code: "queued_turn_failed",
          message:
            error instanceof Error
              ? error.message
              : "排队指令发送失败，请检查后点击下一条重试",
          retryable: true,
        },
      },
      threadId,
    );
  }
}

function pushEvent(event: ConsoleEvent): void {
  const isRequest = event.event.requestId !== undefined && (
    event.sourceMethod === "item/commandExecution/requestApproval" ||
    event.sourceMethod === "item/fileChange/requestApproval" ||
    event.sourceMethod === "item/tool/requestUserInput" ||
    event.sourceMethod === "item/permissions/requestApproval" ||
    event.sourceMethod === "mcpServer/elicitation/request" ||
    event.sourceMethod === "item/tool/call"
  );
  if (isRequest && !event.threadId) return;
  const payload = isRequest
    ? { type: "server_request", eventId: event.eventId, threadId: event.threadId, request: codex.forThread(event.threadId!).getPendingRequests(event.threadId!).find((request) => request.id === event.event.requestId) }
    : { type: "thread_event", eventId: event.eventId, threadId: event.threadId, event: { method: event.sourceMethod, params: event.event, receivedAt: event.receivedAt } };
  sendToSockets(sockets, payload, (socket) => {
    const subscribed = subscriptions.get(socket);
    return event.threadId ? subscribed === event.threadId : Boolean(subscribed && snapshots.get(subscribed)?.thread.profile === event.profile);
  });
}

function updateSnapshot(event: ConsoleEvent): void {
  if (event.sourceMethod === "server/exit") {
    for (const id of activeCompactions) {
      if (codex.profileForThread(id) !== event.profile) continue;
      activeCompactions.delete(id);
      const snapshot = snapshots.get(id);
      if (snapshot) snapshot.compaction = "failed";
    }
  }
  if (!event.threadId) return;
  if (!snapshots.has(event.threadId) && (["turn/completed", "turn/interrupted", "thread/closed", "thread/compacted"].includes(event.sourceMethod) ||
    (event.sourceMethod === "error" && event.event.willRetry !== true))) activeCompactions.delete(event.threadId);
  if (event.sourceMethod === "thread/goal/updated" || event.sourceMethod === "thread/goal/cleared") {
    const previous = goalStates.get(event.threadId);
    try {
      const goal = event.sourceMethod === "thread/goal/cleared" ? null : goalFromRaw(event.event.goal, event.threadId);
      goalStates.set(event.threadId, { ...previous, goal, supported: true, canControl: codex.forThread(event.threadId).controlsThread(event.threadId) });
    } catch { daemon.log.warn("忽略无效的 Codex 目标通知"); }
  }
  const snapshot = snapshots.get(event.threadId);
  if (!snapshot) return;
  const params = event.event;
  const method = event.sourceMethod;
  if (method === "thread/settings/updated") snapshot.thread.runtimeSettings = runtimeSettingsFromRaw(params.threadSettings);
  if (method === "model/rerouted") snapshot.thread.runtimeSettings = { ...snapshot.thread.runtimeSettings, model: typeof params.toModel === "string" ? params.toModel : undefined, reroutedFrom: typeof params.fromModel === "string" ? params.fromModel : undefined, rerouteReason: typeof params.reason === "string" ? params.reason : undefined };
  if (method === "thread/name/updated" && typeof params.threadName === "string") { snapshot.thread.title = params.threadName; const thread = knownThreads.get(event.threadId); if (thread) thread.title = params.threadName; }
  if (method === "thread/compacted") { snapshot.compaction = "completed"; activeCompactions.delete(event.threadId); }
  const turn = params.turn && typeof params.turn === "object" ? params.turn as Record<string, unknown> : undefined;
  const turnId = typeof params.turnId === "string" ? params.turnId : typeof turn?.id === "string" ? turn.id : undefined;
  if ((method === "turn/completed" || method === "turn/interrupted") && turnId && snapshot.thread.activeTurnId && turnId !== snapshot.thread.activeTurnId) return;
  if (method === "error" || method === "thread/realtime/error") {
    const message = errorTextFromRaw(params.error ?? params.message ?? params.additionalDetails);
    if (!snapshot.items.some((item) => item.kind === "system" && item.text === message)) {
      snapshot.items.push({ id: `codex-error-${String(params.turnId ?? randomUUID())}`, kind: "system", title: "Codex 错误", text: message, status: "failed" });
    }
    if (params.willRetry !== true) {
      if (activeCompactions.delete(event.threadId)) snapshot.compaction = "failed";
      snapshot.thread.status = "failed";
      snapshot.thread.activeTurnId = undefined;
      snapshot.thread.canInterrupt = false;
    }
  } else if (method === "item/agentMessage/delta") {
    const itemId = String(params.itemId ?? params.id ?? "streaming-agent");
    let item = snapshot.items.find((candidate) => candidate.id === itemId);
    if (!item) { item = { id: itemId, turnId: turnId ?? snapshot.thread.activeTurnId, createdAt: event.receivedAt, kind: "agent", text: "" }; snapshot.items.push(item); }
    item.text = `${item.text ?? ""}${String(params.delta ?? params.text ?? "")}`;
  } else if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
    const itemId = String(params.itemId ?? params.id ?? "streaming-reasoning");
    let item = snapshot.items.find((candidate) => candidate.id === itemId);
    if (!item) { item = { id: itemId, turnId: turnId ?? snapshot.thread.activeTurnId, createdAt: event.receivedAt, kind: "reasoning", title: "Reasoning", text: "" }; snapshot.items.push(item); }
    item.text = `${item.text ?? ""}${String(params.delta ?? params.text ?? "")}`;
  } else if (method === "item/plan/delta") {
    const itemId = String(params.itemId ?? params.id ?? "streaming-plan");
    let item = snapshot.items.find((candidate) => candidate.id === itemId);
    if (!item) { item = { id: itemId, turnId: turnId ?? snapshot.thread.activeTurnId, createdAt: event.receivedAt, kind: "plan", title: "Plan", text: "", status: "inProgress" }; snapshot.items.push(item); }
    item.text = `${item.text ?? ""}${String(params.delta ?? "")}`;
  } else if (method === "item/commandExecution/outputDelta" || method === "command/exec/outputDelta") {
    const itemId = String(params.itemId ?? params.id ?? "streaming-command");
    let item = snapshot.items.find((candidate) => candidate.id === itemId);
    if (!item) { item = { id: itemId, turnId: turnId ?? snapshot.thread.activeTurnId, createdAt: event.receivedAt, kind: "command", title: "Command", output: "" }; snapshot.items.push(item); }
    item.output = `${item.output ?? ""}${String(params.delta ?? params.output ?? "")}`;
  } else if (method === "item/fileChange/outputDelta") {
    const itemId = String(params.itemId ?? params.id ?? "streaming-file-change");
    let item = snapshot.items.find((candidate) => candidate.id === itemId);
    if (!item) { item = { id: itemId, turnId: turnId ?? snapshot.thread.activeTurnId, createdAt: event.receivedAt, kind: "file_change", title: "File change", diff: "", status: "inProgress" }; snapshot.items.push(item); }
    item.diff = `${item.diff ?? ""}${String(params.delta ?? "")}`;
  } else if ((method === "item/started" || method === "item/completed") && params.item && typeof params.item === "object") {
    const mapped = itemFromRaw(params.item, event.receivedAt);
    mapped.turnId = turnId ?? snapshot.thread.activeTurnId;
    if (mapped.kind === "compaction") { mapped.status = method === "item/completed" ? "completed" : "inProgress"; mapped.text = method === "item/completed" ? "上下文压缩完成" : "正在压缩上下文"; snapshot.compaction = method === "item/completed" ? "completed" : "running"; if (method === "item/completed") activeCompactions.delete(event.threadId); else activeCompactions.add(event.threadId); }
    const index = snapshot.items.findIndex((candidate) => candidate.id === mapped.id);
    if (index >= 0) snapshot.items[index] = { ...snapshot.items[index], ...mapped };
    else snapshot.items.push(mapped);
    if (mapped.kind === "file_change") {
      const changes = Array.isArray(mapped.metadata?.changes) ? mapped.metadata.changes.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object") : [];
      snapshot.changedFiles ??= [];
      for (const change of changes) {
        if (typeof change.path !== "string") continue;
        const existing = snapshot.changedFiles.find((entry) => entry.path === change.path);
        const kind = change.kind && typeof change.kind === "object" ? change.kind as Record<string, unknown> : undefined;
        const status = typeof change.kind === "string" ? change.kind : typeof kind?.type === "string" ? kind.type : mapped.status ?? "modified";
        if (existing) existing.status = status; else snapshot.changedFiles.push({ path: change.path, status });
      }
      if (mapped.diff) snapshot.diff = mapped.diff;
    }
  } else if (method === "turn/completed" || method === "turn/interrupted") {
    const terminalStatus = method === "turn/interrupted" ? "interrupted"
      : typeof turn?.status === "string" ? turn.status : typeof params.status === "string" ? params.status : "completed";
    if ((terminalStatus === "failed" || terminalStatus === "systemError") && turn?.error) {
      const message = errorTextFromRaw(turn.error);
      if (!snapshot.items.some((item) => item.kind === "system" && item.text === message)) {
        snapshot.items.push({ id: `codex-error-${String(turn.id ?? randomUUID())}`, kind: "system", title: "Codex 错误", text: message, status: "failed" });
      }
    }
    snapshot.thread.status = terminalStatus === "interrupted" ? "interrupted" : terminalStatus === "failed" || terminalStatus === "systemError" ? "failed" : "completed";
    snapshot.lastTurnId = turnId ?? snapshot.thread.activeTurnId;
    snapshot.lastTurnStatus = snapshot.thread.status;
    if (snapshot.compaction === "running") snapshot.compaction = terminalStatus === "completed" ? "completed" : "failed";
    activeCompactions.delete(event.threadId);
    snapshot.thread.activeTurnId = undefined;
    snapshot.thread.canInterrupt = false;
    const lastAgent = [...snapshot.items].reverse().find((item) => item.kind === "agent");
    if (terminalStatus === "completed" && lastAgent && !lastAgent.status) lastAgent.status = "final_answer";
  } else if (method === "turn/started") {
    snapshot.lastTurnId = turnId;
    snapshot.lastTurnStatus = "running";
    snapshot.thread.status = "running";
    snapshot.thread.activeTurnId = turnId;
    snapshot.thread.canInterrupt = true;
    snapshot.thread.activitySource = "console";
  } else if (method === "thread/status/changed") {
    const status = statusFromRaw(params.status);
    if (!(status === "idle" && snapshot.thread.activeTurnId)) snapshot.thread.status = status;
  } else if (method === "turn/diff/updated") {
    snapshot.diff = typeof params.diff === "string" ? params.diff : snapshot.diff;
  } else if (method === "turn/plan/updated") {
    const plan = params.plan;
    snapshot.plan = planFromRaw(plan);
  } else if (method === "thread/tokenUsage/updated") {
    const usage = params.tokenUsage;
    snapshot.tokenUsage = tokenUsageFromRaw(usage) ?? snapshot.tokenUsage;
  }
}

// Snapshot mapping and live delivery fail independently.
codex.onEvent(event => runner.event(event));
codex.onEvent(updateSnapshot);
codex.onEvent((event) => {
  if (event.sourceMethod === "profile/changed") {
    officialQuota.clear();
    if (!event.event.failed) void officialQuota.refresh();
    broadcast({ type: "profile_changed", failed: event.event.failed === true });
    return;
  }
  pushEvent(event);
});

async function refreshThreadActivities(): Promise<void> {
  for (const thread of knownThreads.values()) {
    const activity = await activityTracker.inspect(thread);
    const previous = lastActivities.get(thread.id);
    const changed = !previous || previous.status !== activity.status || previous.activeTurnId !== activity.activeTurnId || previous.canInterrupt !== activity.canInterrupt || previous.activitySource !== activity.activitySource;
    lastActivities.set(thread.id, activity);
    thread.status = activity.status;
    thread.activeTurnId = activity.activeTurnId;
    thread.canInterrupt = activity.canInterrupt;
    thread.canRetry = !isTurnActiveStatus(activity.status) && codex.forThread(thread.id).controlsThread(thread.id);
    thread.activitySource = activity.activitySource;
    const snapshot = snapshots.get(thread.id);
    if (snapshot) snapshot.thread = { ...snapshot.thread, ...thread,
      runtimeSettings: codex.forThread(thread.id).runtimeSettings(thread.id) ?? snapshot.thread.runtimeSettings ?? thread.runtimeSettings };
    if (changed) broadcast({ type: "thread_activity", activity: { ...activity, canRetry: thread.canRetry } }, undefined);

    const isObservedExternalRun = activity.status === "running" && activity.activitySource === "external" && [...subscriptions.values()].includes(thread.id);
    const justFinishedExternalRun = changed && previous?.status === "running" && activity.status !== "running" && [...subscriptions.values()].includes(thread.id);
    // Do not keep replacing a pending preview on every external polling tick.
    const loading = isObservedExternalRun && snapshot?.items.some(item => item.recentProcessState === "loading");
    if ((isObservedExternalRun && !loading) || justFinishedExternalRun) {
      try {
        const fresh = await refreshedSnapshot(thread.id);
        fresh.thread = { ...fresh.thread, ...thread };
        cachePreview(fresh);
        broadcast({ type: "thread_snapshot", eventId: randomUUID(), snapshot: publicSnapshot(fresh) }, thread.id);
      } catch {
        // The rollout activity remains authoritative while another process owns the writer lock.
      }
    }
    if (!isTurnActiveStatus(activity.status) && queuedTurns.get(thread.id)?.length && !runner.controls.held(thread.id)) {
      void drainQueuedTurns(thread.id);
    }
  }
}

function scheduleThreadActivityRefresh(): void {
  if (refreshingActivities) return;
  refreshingActivities = refreshThreadActivities().catch(() => {
    daemon.log.warn("刷新线程状态失败，将在下次轮询重试");
  }).finally(() => {
    refreshingActivities = null;
  });
}

const textExtensions = new Set([".txt", ".md", ".mdx", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".csv", ".tsv", ".log", ".xml", ".html", ".css", ".scss", ".less", ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".py", ".rs", ".go", ".java", ".kt", ".kts", ".c", ".h", ".cc", ".cpp", ".hpp", ".sh", ".bash", ".zsh", ".fish", ".sql", ".tex", ".bib", ".vue", ".svelte", ".env", ".gitignore"]);
const mimeTypes: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp", ".svg": "image/svg+xml", ".avif": "image/avif",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".m4a": "audio/mp4", ".flac": "audio/flac",
  ".pdf": "application/pdf", ".md": "text/markdown; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".json": "application/json; charset=utf-8", ".html": "text/html; charset=utf-8",
  ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".ppt": "application/vnd.ms-powerpoint", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function fileKind(filePath: string) {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".md" || extension === ".mdx") return "markdown";
  if (mimeTypes[extension]?.startsWith("image/")) return "image";
  if (videoFormat(filePath)) return "video";
  if (mimeTypes[extension]?.startsWith("audio/")) return "audio";
  if (extension === ".pdf") return "pdf";
  const officeKind = officePreviewKind(filePath);
  if (officeKind) return officeKind;
  if (textExtensions.has(extension) || !extension) return "text";
  return "binary";
}

async function readPasswordFromStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    const readline = await import("node:readline/promises");
    const rl = readline.createInterface({ input: processStdin, output: process.stdout });
    const value = await rl.question("设置登录密码（至少 12 个字符）: ");
    rl.close();
    return value;
  }
  return new Promise((resolve) => { let value = ""; processStdin.setEncoding("utf8"); processStdin.on("data", (chunk) => { value += chunk; }); processStdin.on("end", () => resolve(value.trim())); });
}

async function runCli(): Promise<boolean> {
  const command = process.argv[2];
  if (command !== "password") return false;
  await loadState();
  const action = process.argv[3] ?? "set";
  if (action !== "set" && action !== "change") throw new Error("用法: npm run start -- password set|change");
  const password = process.argv[4] ?? await readPasswordFromStdin();
  await setPassword(password);
  console.log("密码已保存。启动服务后使用该密码登录。");
  return true;
}

async function buildServer(): Promise<void> {
  await loadState();
  await runner.controls.load();
  await daemon.register(cookie);
  await daemon.register(websocket);
  const activityTimer = setInterval(() => { runner.tick(); scheduleThreadActivityRefresh(); }, 1200);
  activityTimer.unref();
  daemon.addHook("onClose", async () => {
    clearInterval(activityTimer);
    await runner.controls.flush();
    threadIndex.close();
    for (const controller of runningCommands.values()) controller.abort();
    runningCommands.clear();
    await videoPreviews.close();
  });
  daemon.get("/api/healthz", async (request) => {
    const active = new Set([...codex.api.activeThreadIds, ...codex.official.activeThreadIds]);
    for (const [id, activity] of lastActivities) if (isTurnActiveStatus(activity.status)) active.add(id);
    return ok(request, {
      ok: true, daemonVersion: "0.1.0", buildRevision: process.env.CODEX_CONSOLE_BUILD_REVISION,
      runtimeIsolated: true, runtimeRevision: codex.api.runtimeRevision,
      runtimeConnected: codex.api.connected && (!codex.configured || codex.official.connected),
      codexVersion: codex.version, appServer: codex.version === "unknown" ? "starting" : "ready",
      officialCodexVersion: codex.official.version,
      officialAppServer: !codex.configured ? "disabled" : codex.official.version === "unknown" ? "starting" : "ready",
      activeThreads: active.size, activeCommands: runningCommands.size, activeUploads, activeVideoConversions: Number(videoPreviews.busy),
      queuedTurns: [...queuedTurns.values()].reduce((total, queue) => total + queue.length, 0),
      pendingRequests: codex.api.pendingCount + codex.official.pendingCount + Number(codex.loginPending),
      turnOperations: turnOperations.size + activeCompactions.size + Number(planningSearch) + sideChats.busy, loadedThreads: snapshots.size,
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    });
  });
  daemon.post<{ Body: { password?: string } }>("/api/auth/login", async (request, reply) => { await login(request, reply, typeof request.body?.password === "string" ? request.body.password : ""); return; });
  daemon.post("/api/auth/logout", async (request, reply) => { if (!(await requireAuth(request, reply))) return; await logout(request, reply); });
  daemon.get("/api/auth/me", async (request, reply) => { if (!(await requireAuth(request, reply))) return; return ok(request, { authenticated: true, passwordConfigured: Boolean(getState().passwordHash), codexVersion: codex.version }); });
  daemon.get<{ Querystring: { profile?: string } }>("/api/models", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const profile = request.query.profile ?? "api";
    if (profile !== "official" && profile !== "api") return reply.code(400).send(failure(request, "invalid_profile", "账号类型无效"));
    try {
      await codex.requireLogin(profile);
      const loaded = await codex[profile].listModels();
      if (profile === "api") cachedApiModels = loaded;
      return ok(request, mergeModels(loaded, profile));
    } catch (error) {
      const customModels = mergeModels([], profile);
      if (customModels.length > 0) return ok(request, customModels);
      return reply.code(503).send(
        failure(
          request,
          "models_unavailable",
          error instanceof Error ? error.message : "无法读取模型列表",
          true,
        ),
      );
    }
  });
  daemon.get("/api/profiles", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    reply.header("Cache-Control", "no-store");
    const [api, official] = await Promise.all([codex.status("api"), codex.status("official")]);
    return ok(request, { api, official: { ...official, proxyConfigured: codex.configured } } satisfies ProfilesStatus);
  });
  daemon.post("/api/profiles/official/login/start", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    reply.header("Cache-Control", "no-store");
    if (!codex.configured) return reply.code(409).send(failure(request, "proxy_not_configured", "尚未配置官方 Codex 代理"));
    try {
      return ok(request, await codex.startLogin());
    } catch {
      return reply.code(503).send(failure(request, "official_login_failed", "无法开始官方登录，请检查本机代理和账号状态后重试", true));
    }
  });
  daemon.post<{ Body: { model?: string; displayName?: string } }>("/api/models/custom", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const parsed = z.object({
      model: z.string().trim().min(1).max(160).regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+\-]*$/, "模型名只能包含字母、数字、点、横线、下划线、斜线、冒号、@ 和加号"),
      displayName: z.string().trim().max(160).refine((value) => !/[\u0000-\u001f\u007f]/.test(value), "显示名称不能包含控制字符").optional(),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(failure(request, "invalid_model", parsed.error.issues[0]?.message ?? "模型名无效"));
    const models = getCustomModels();
    if (models.some((entry) => entry.model === parsed.data.model)) {
      return reply.code(409).send(failure(request, "model_exists", "该自定义模型已经存在"));
    }
    if (cachedApiModels.some((entry) => entry.model === parsed.data.model)) {
      return reply.code(409).send(failure(request, "model_exists", "该模型已经由 Codex 提供，无需重复添加"));
    }
    const entry = { model: parsed.data.model, displayName: parsed.data.displayName || parsed.data.model };
    await setCustomModels([...models, entry]);
    return reply.code(201).send(ok(request, customModelOption(entry.model, entry.displayName)));
  });
  daemon.delete<{ Body: { model?: string } }>("/api/models/custom", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const parsed = z.object({ model: z.string().trim().min(1).max(160) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(failure(request, "invalid_model", "模型名无效"));
    const models = getCustomModels();
    const next = models.filter((entry) => entry.model !== parsed.data.model);
    if (next.length === models.length) return reply.code(404).send(failure(request, "model_not_found", "没有找到该自定义模型"));
    await setCustomModels(next);
    return ok(request, null);
  });

  await daemon.register(async (uploads) => {
    uploads.addHook("onRequest", async (request, reply) => { await requireAuth(request, reply); });
    uploads.addContentTypeParser("application/octet-stream", (_request, payload, done) => done(null, payload));
    for (const [route, attachment] of [["/api/uploads", true], ["/api/fs/upload", false]] as const) {
      uploads.post<{ Querystring: { path?: string; name?: string; mime?: string }; Body: Readable }>(route, async (request, reply) => {
        if (!(request.body instanceof Readable)) return reply.code(415).send(failure(request, "invalid_upload", "仅支持二进制文件上传"));
        const rawName = typeof request.query.name === "string" ? request.query.name.trim() : "";
        const name = path.basename(rawName || (attachment ? "attachment" : "")).slice(0, 180);
        if (!attachment && (!rawName || rawName !== name || name === "." || name === ".." || /[\\/\u0000-\u001f\u007f]/.test(name))) {
          return reply.code(400).send(failure(request, "invalid_upload_name", "文件名不能包含路径分隔符或控制字符"));
        }
        activeUploads++;
        try {
          if (attachment) {
            const mime = typeof request.query.mime === "string" ? request.query.mime.slice(0, 160) || "application/octet-stream" : "application/octet-stream";
            const rawExtension = path.extname(name).toLowerCase();
            const extension = /^\.[a-z0-9]{1,12}$/.test(rawExtension) ? rawExtension : "";
            const directory = path.join(uploadRoot, new Date().toISOString().slice(0, 10));
            await mkdir(directory, { recursive: true, mode: 0o700 });
            const id = randomUUID();
            const safe = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
            const storedName = Buffer.byteLength(safe) <= 200 && !/[. ]$/.test(safe) ? id + "--" + safe : id + extension;
            const storedPath = path.join(await resolveServerDirectory(directory, config.codexCwd), storedName);
            const { size } = await saveUpload(request.body, storedPath, request.headers["content-length"]);
            return reply.code(201).send(ok(request, { id, name, path: storedPath, mime, size, kind: uploadKind(mime) }));
          }
          const directory = await resolveServerDirectory(request.query.path || config.codexCwd, config.codexCwd);
          const storedPath = path.join(directory, name);
          const metadata = await saveUpload(request.body, storedPath, request.headers["content-length"]);
          return reply.code(201).send(ok(request, { name, path: storedPath, type: "file", kind: fileKind(storedPath), size: metadata.size, modifiedAt: metadata.mtime.toISOString(), hidden: name.startsWith(".") }));
        } catch (error) {
          if (error instanceof UploadBodyError) return reply.code(400).send(failure(request, error.code, error.message));
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "EEXIST") return reply.code(409).send(failure(request, "file_exists", "同名文件已经存在"));
          if (code === "ENOSPC" || code === "EDQUOT") return reply.code(507).send(failure(request, "insufficient_storage", "服务器存储空间不足"));
          return reply.code(400).send(failure(request, "upload_failed", error instanceof Error ? error.message : "无法上传文件"));
        } finally {
          activeUploads--;
        }
      });
    }
  });

  daemon.get("/api/projects", async (request, reply) => { if (!(await requireAuth(request, reply))) return; return ok(request, getState().projects); });
  daemon.post<{ Body: { name?: string; path?: string } }>("/api/projects", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const parsed = z.object({ name: z.string().min(1).max(80), path: z.string().min(1) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(failure(request, "invalid_input", "项目名称和路径不能为空"));
    try {
      const canonicalPath = await resolveServerDirectory(parsed.data.path, config.codexCwd);
      const project = { id: crypto.randomUUID(), name: parsed.data.name, canonicalPath, enabled: true };
      getState().projects.push(project); await persistState(); return reply.code(201).send(ok(request, project));
    } catch (error) { return reply.code(400).send(failure(request, "invalid_path", error instanceof Error ? error.message : "项目路径无效")); }
  });

  daemon.post("/api/fs/operate", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const result = operation.safeParse(request.body);
    if (!result.success) return reply.code(400).send(failure(request, "invalid_operation", "请检查文件名和操作参数"));
    try { return ok(request, await operateFile(result.data, config.codexCwd)); }
    catch (e) {
      const exists = (e as NodeJS.ErrnoException).code === "EEXIST";
      return reply.code(exists ? 409 : 400).send(failure(request, "operation_failed", exists ? "同名文件或目录已存在" : (e as Error).message));
    }
  });
  daemon.post("/api/fs/save", { bodyLimit: 32 * 1024 * 1024 }, async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    try {
      const data = edit.parse(request.body);
      return ok(request, await saveText(data, target => ["text","markdown"].includes(fileKind(target))));
    } catch (e) { return reply.code(409).send(failure(request, "save_failed", (e as Error).message)); }
  });

  daemon.get<{ Querystring: { path?: string } }>("/api/fs/list", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    try {
      const directory = await resolveServerDirectory(request.query.path || config.codexCwd, config.codexCwd);
      const dirents = await readdir(directory, { withFileTypes: true });
      const entries = await Promise.all(dirents.slice(0, 1000).map(async (entry) => {
        const entryPath = path.join(directory, entry.name);
        try {
          const resolved = await resolveServerPath(entryPath, directory);
          const metadata = await stat(resolved);
          return { name: entry.name, path: resolved, link: entry.isSymbolicLink(), type: metadata.isDirectory() ? "directory" : "file", kind: metadata.isDirectory() ? "directory" : fileKind(resolved), size: metadata.size, modifiedAt: metadata.mtime.toISOString(), hidden: entry.name.startsWith(".") };
        } catch { return null; }
      }));
      const visible = entries.filter((entry): entry is NonNullable<typeof entry> => Boolean(entry)).sort((left, right) => left.type === right.type ? left.name.localeCompare(right.name) : left.type === "directory" ? -1 : 1);
      const root = path.parse(directory).root;
      return ok(request, { path: directory, root, parent: directory === root ? null : path.dirname(directory), entries: visible, truncated: dirents.length > 1000 });
    } catch (error) { return reply.code(400).send(failure(request, "invalid_path", error instanceof Error ? error.message : "无法读取目录")); }
  });

  daemon.post<{ Body: { parent?: string; name?: string } }>("/api/fs/directories", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const parsed = z.object({
      parent: z.string().min(1),
      name: z.string().trim().min(1).max(120).refine(
        (name) => name !== "." && name !== ".." && !/[\\/\u0000-\u001f\u007f]/.test(name),
        "文件夹名称不能包含路径分隔符或控制字符",
      ),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(failure(request, "invalid_directory_name", parsed.error.issues[0]?.message ?? "文件夹名称无效"));
    try {
      const parent = await resolveServerDirectory(parsed.data.parent, config.codexCwd);
      const directory = path.join(parent, parsed.data.name);
      await mkdir(directory, { mode: 0o700 });
      const canonicalPath = await resolveServerDirectory(directory, config.codexCwd);
      return reply.code(201).send(ok(request, { name: parsed.data.name, path: canonicalPath, parent }));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return reply.code(409).send(failure(request, "directory_exists", "同名文件或文件夹已经存在"));
      return reply.code(400).send(failure(request, "create_directory_failed", error instanceof Error ? error.message : "无法创建文件夹"));
    }
  });

  daemon.get<{ Querystring: { path?: string } }>("/api/fs/server-directories", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    try {
      const directory = await resolveServerDirectory(request.query.path || config.codexCwd, config.codexCwd);
      const dirents = await readdir(directory, { withFileTypes: true });
      const entries = await Promise.all(dirents.slice(0, 1000).map(async (entry) => {
        try {
          const resolved = await resolveServerDirectory(path.join(directory, entry.name), directory);
          const metadata = await stat(resolved);
          return {
            name: entry.name,
            path: resolved,
            type: "directory" as const,
            kind: "directory" as const,
            size: metadata.size,
            modifiedAt: metadata.mtime.toISOString(),
            hidden: entry.name.startsWith("."),
          };
        } catch {
          return null;
        }
      }));
      const visible = entries
        .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
        .sort((left, right) => left.name.localeCompare(right.name));
      const root = path.parse(directory).root;
      return ok(request, {
        path: directory,
        root,
        parent: directory === root ? null : path.dirname(directory),
        entries: visible,
        truncated: dirents.length > 1000,
      });
    } catch (error) {
      return reply.code(400).send(failure(request, "invalid_path", error instanceof Error ? error.message : "无法读取服务器目录"));
    }
  });

  daemon.post<{ Body: { parent?: string; name?: string } }>("/api/fs/server-directories", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const parsed = z.object({
      parent: z.string().min(1),
      name: z.string().trim().min(1).max(120).refine(
        (name) => name !== "." && name !== ".." && !/[\\/\u0000-\u001f\u007f]/.test(name),
        "文件夹名称不能包含路径分隔符或控制字符",
      ),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(failure(request, "invalid_directory_name", parsed.error.issues[0]?.message ?? "文件夹名称无效"));
    try {
      const parent = await resolveServerDirectory(parsed.data.parent, config.codexCwd);
      const directory = path.join(parent, parsed.data.name);
      await mkdir(directory, { mode: 0o700 });
      const canonicalPath = await resolveServerDirectory(directory, config.codexCwd);
      return reply.code(201).send(ok(request, { name: parsed.data.name, path: canonicalPath, parent }));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return reply.code(409).send(failure(request, "directory_exists", "同名文件或文件夹已经存在"));
      return reply.code(400).send(failure(request, "create_directory_failed", error instanceof Error ? error.message : "无法创建文件夹"));
    }
  });

  daemon.get<{ Querystring: { path?: string } }>("/api/fs/content", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    try {
      if (!request.query.path) return reply.code(400).send(failure(request, "missing_path", "缺少文件路径"));
      const filePath = await resolveServerPath(request.query.path, config.codexCwd);
      const metadata = await stat(filePath);
      if (!metadata.isFile()) return reply.code(400).send(failure(request, "not_file", "所选路径不是文件"));
      const kind = fileKind(filePath);
      if (kind !== "text" && kind !== "markdown") return reply.code(415).send(failure(request, "binary_file", "该文件需要使用媒体预览"));
      if (metadata.size > 5 * 1024 * 1024) return reply.code(413).send(failure(request, "file_too_large", "文本文件超过 5 MiB，请下载后查看"));
      const bytes = await readFile(filePath);
      const content = bytes.toString("utf8");
      const editable = !bytes.includes(0) && Buffer.from(content).equals(bytes);
      return ok(request, { revision: editable ? revision(bytes) : undefined, path: filePath, name: path.basename(filePath), kind, size: metadata.size, modifiedAt: metadata.mtime.toISOString(), content });
    } catch (error) { return reply.code(400).send(failure(request, "read_failed", error instanceof Error ? error.message : "无法读取文件")); }
  });

  for (const [route, kind] of [["/api/fs/word-preview", "word"], ["/api/fs/presentation-preview", "presentation"]] as const) {
    daemon.get<{ Querystring: { path?: string } }>(route, async (request, reply) => {
      if (!(await requireAuth(request, reply))) return;
      if (typeof request.query.path !== "string" || !request.query.path) return reply.code(400).send(failure(request, "missing_path", "缺少文件路径"));
      try {
        const pdf = await officePreviews.render(request.query.path, config.codexCwd, config.libreOfficeCommand, kind);
        return reply.type("application/pdf").header("Cache-Control", "private, no-store").header("X-Content-Type-Options", "nosniff").send(pdf);
      } catch (error) {
        if (error instanceof OfficePreviewError) return reply.code(error.status).send(failure(request, error.code, error.message, error.status === 429 || error.status === 409));
        return reply.code(404).send(failure(request, "read_failed", "无法读取预览文件，请确认文件存在且可读取。"));
      }
    });
  }

  daemon.route<{ Querystring: { path?: string } }>({
      method: ["GET", "HEAD", "POST"], url: "/api/fs/video-preview",
      handler: async (request, reply) => {
        if (!(await requireAuth(request, reply))) return;
        if (typeof request.query.path !== "string" || !request.query.path) return reply.code(400).send(failure(request, "missing_path", "缺少视频路径"));
        const create = request.method === "POST";
        try {
          const filename = await videoPreviews.prepare(request.query.path, config.codexCwd, config.ffmpegCommand, create);
          if (create) return reply.header("Cache-Control", "no-store").send(ok(request, null));
          return await sendFileBytes(request, reply, filename, "video/mp4", "preview.mp4");
        } catch (error) {
          if (error instanceof VideoPreviewError) return reply.code(error.status).send(failure(request, error.code, error.message, error.status === 429 || error.status === 409));
          return reply.code(404).send(failure(request, "read_failed", "无法读取视频或兼容版本，请重新打开预览。"));
        }
      },
  });

  daemon.route<{ Querystring: { path?: string } }>({ method: ["GET", "HEAD"], url: "/api/fs/raw", handler: async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    try {
      if (!request.query.path) return reply.code(400).send(failure(request, "missing_path", "缺少文件路径"));
      const filePath = await resolveServerPath(request.query.path, config.codexCwd);
      const metadata = await stat(filePath);
      if (!metadata.isFile()) return reply.code(400).send(failure(request, "not_file", "所选路径不是文件"));
      const contentType = videoFormat(filePath)?.mime ?? mimeTypes[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
      return await sendFileBytes(request, reply, filePath, contentType, path.basename(filePath));
    } catch (error) { return reply.code(404).send(failure(request, "read_failed", error instanceof Error ? error.message : "无法读取文件")); }
  } });

  daemon.post<{ Body: { cwd?: string; command?: string; commandId?: string } }>("/api/commands", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const parsed = z.object({
      cwd: z.string().min(1),
      command: z.string().trim().min(1).max(16_000),
      commandId: z.string().uuid().optional(),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(failure(request, "invalid_command", "当前路径、命令和命令 ID 必须有效"));
    if (runningCommands.size >= 2) return reply.code(429).send(failure(request, "command_busy", "已有太多命令正在执行，请稍后重试", true));
    const commandId = parsed.data.commandId ?? randomUUID();
    if (runningCommands.has(commandId)) return reply.code(409).send(failure(request, "command_exists", "该命令已经在运行"));
    const controller = new AbortController();
    runningCommands.set(commandId, controller);
    try {
      const cwd = await resolveServerDirectory(parsed.data.cwd, config.codexCwd);
      const result = await runWorkspaceCommand({ command: parsed.data.command, cwd, shell: config.shellCommand, signal: controller.signal });
      return ok(request, { ...result, commandId });
    } catch (error) {
      return reply.code(400).send(failure(request, "command_failed", error instanceof Error ? error.message : "命令执行失败"));
    } finally {
      runningCommands.delete(commandId);
    }
  });
  daemon.delete<{ Params: { commandId: string } }>("/api/commands/:commandId", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const controller = runningCommands.get(request.params.commandId);
    if (!controller) return reply.code(404).send(failure(request, "command_not_found", "命令已经结束或不存在"));
    controller.abort();
    return ok(request, null);
  });

  daemon.post("/api/search/threads", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const parsed = searchInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(failure(request, "invalid_search", "搜索条件无效"));
    try {
      const page = await codex.searchThreads(parsed.data);
      for (const hit of page.hits) {
        if (parsed.data.archived) archivedIds.add(hit.id); else archivedIds.delete(hit.id);
      }
      return ok(request, page);
    } catch {
      return reply.code(503).send(failure(request, "search_failed", "搜索失败，请重试或切换到标题搜索"));
    }
  });
  daemon.post("/api/search/assistant", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const parsed = assistantInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(failure(request, "invalid_prompt", "请输入简短搜索提示"));
    if (planningSearch) return reply.code(409).send(failure(request, "busy", "搜索助手正在处理另一条请求"));
    planningSearch = true;
    const abort = new AbortController();
    reply.raw.once("close", () => abort.abort());
    try {
      await codex.requireLogin(parsed.data.profile);
      const result = await suggestSearch(parsed.data, AbortSignal.any([abort.signal, AbortSignal.timeout(45000)]));
      return ok(request, result);
    } catch {
      return reply.code(503).send(failure(request, "assistant_failed", "Codex 未能生成搜索条件，请检查账号或使用本地搜索"));
    } finally { planningSearch = false; }
  });

  const pinnedIds = () => z.array(z.string()).catch([]).parse(getState().preferences?.pinnedThreads);
  async function pinThread(id: string, enabled: boolean) {
    const ids = pinnedIds().filter(value => value !== id);
    if (enabled) ids.unshift(id);
    getState().preferences ??= {};
    getState().preferences.pinnedThreads = ids;
    await persistState();
    broadcast({ type: "thread_index_updated", archived: false });
    return ids;
  }
  daemon.post<{ Params: { threadId: string } }>("/api/threads/:threadId/pin", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const parsed = z.object({ pinned: z.boolean() }).safeParse(request.body);
    const id = request.params.threadId;
    if (!parsed.success || (parsed.data.pinned && (!knownThreads.has(id) || archivedIds.has(id))))
      return reply.code(400).send(failure(request, "invalid_pin", "请先加载未归档的会话"));
    return ok(request, await pinThread(id, parsed.data.pinned));
  });
  daemon.get<{ Querystring: { cwd?: string; cursor?: string; archived?: string; search?: string; page?: string } }>("/api/threads", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    try {
      const archived = request.query.archived === "true";
      const page = await codex.listThreadPage({ cwd: request.query.cwd, cursor: request.query.cursor, archived, searchTerm: request.query.search?.slice(0, 200) });
      const pinned = archived ? [] : pinnedIds();
      if (!request.query.cursor && !request.query.search && !request.query.cwd && request.query.page === "true") {
        const missing = pinned.filter(id => !page.threads.some(t => t.id === id));
        const extra = await Promise.all(missing.map(async id => knownThreads.get(id) ?? await codex.readSummary(id).catch(() => undefined)));
        page.threads = [...extra.filter((t): t is ThreadSummary => !!t), ...page.threads];
      }
      const threads = page.threads.map((thread) => {
        if (archived) archivedIds.add(thread.id); else archivedIds.delete(thread.id);
        // Do not make the first screen wait for N rollout tails and /proc owner
        // checks. Reuse the last observation, then push fresh activity over WS.
        const activity = lastActivities.get(thread.id);
        const result = { ...thread, ...(activity ? {
          status: activity.status, activeTurnId: activity.activeTurnId,
          canInterrupt: activity.canInterrupt, activitySource: activity.activitySource,
        } : {}), canRetry: !archived && !isTurnActiveStatus(activity?.status ?? thread.status) && codex.forThread(thread.id).controlsThread(thread.id) };
        knownThreads.set(result.id, result);
        return publicThread(result);
      });
      scheduleThreadActivityRefresh();
      threadIndex.request(archived);
      return ok(request, request.query.page === "true" ? { threads, pinned, nextCursor: page.nextCursor } : threads);
    } catch (error) { return reply.code(503).send(failure(request, "codex_unavailable", error instanceof Error ? error.message : "Codex 不可用", true)); }
  });
  daemon.post<{ Body: { archived?: boolean } }>("/api/threads/refresh", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const parsed = z.object({ archived: z.boolean().optional() }).safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send(failure(request, "invalid_refresh", "线程筛选必须有效"));
    return ok(request, { scheduled: threadIndex.request(parsed.data.archived ?? false, true) });
  });
  daemon.get<{ Params: { threadId: string } }>("/api/threads/:threadId/subagents", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const { threadId } = request.params;
    try {
      return ok(request, await listSubagents(await codex.resolve(threadId), threadId));
    } catch { return reply.code(503).send(failure(request, "subagents_unavailable", "子智能体列表暂不可用", true)); }
  });
  daemon.get<{ Params: { threadId: string; childId: string }; Querystring: { timeline?: string; turnId?: string; cursor?: string } }>("/api/threads/:threadId/subagents/:childId", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const { threadId, childId } = request.params;
    try {
      const server = await codex.resolve(threadId);
      const { timeline, turnId, cursor } = request.query;
      if (turnId) return ok(request, await subagentProcessPage(server, threadId, childId, turnId, cursor));
      if (timeline === "1") return ok(request, await subagentTimeline(server, threadId, childId));
      return ok(request, await previewSubagent(server, threadId, childId));
    } catch { return reply.code(503).send(failure(request, "subagent_unavailable", "暂时无法读取该子智能体的记录", true)); }
  });
  daemon.get<{ Params: { threadId: string; turnId: string }; Querystring: { cursor?: string; direction?: string } }>(
    "/api/threads/:threadId/process/:turnId", async (request, reply) => {
      if (!(await requireAuth(request, reply))) return;
      const { threadId, turnId } = request.params;
      try {
        return ok(request, await codex.processPage(threadId, turnId, request.query.cursor, request.query.direction === "older"));
      } catch {
        return reply.code(503).send(failure(request, "process_unavailable", "无法读取这轮执行明细，请重试", true));
      }
    });
  daemon.get<{ Params: { threadId: string } }>("/api/threads/:threadId", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    try {
      const snapshot = await refreshedSnapshot(request.params.threadId);
      snapshot.compaction = snapshots.get(snapshot.thread.id)?.compaction;
      snapshot.tokenUsage = snapshots.get(snapshot.thread.id)?.tokenUsage ?? snapshot.tokenUsage;
      snapshot.thread = await activityTracker.enrich(snapshot.thread);
      if (!snapshot.historyDetail && !isTurnActiveStatus(snapshot.thread.status) && !archivedIds.has(snapshot.thread.id)) {
        await codex.forThread(snapshot.thread.id).tryTakeControl(snapshot.thread.id);
        snapshot.thread.runtimeSettings = codex.forThread(snapshot.thread.id).runtimeSettings(snapshot.thread.id) ?? snapshot.thread.runtimeSettings;
      }
      snapshot.thread.canRetry = !archivedIds.has(snapshot.thread.id) && !isTurnActiveStatus(snapshot.thread.status) && codex.forThread(snapshot.thread.id).controlsThread(snapshot.thread.id);
      knownThreads.set(snapshot.thread.id, snapshot.thread); cachePreview(snapshot);
      return ok(request, publicSnapshot(snapshot));
    } catch (error) {
      const message = error instanceof Error ? error.message : "无法读取线程";
      const missing = /not found|does not exist|no rollout found|invalid thread id|thread not loaded|线程不存在/i.test(message);
      return reply.code(missing ? 404 : 503).send(failure(request, missing ? "thread_not_found" : "thread_read_failed", message, !missing));
    }
  });
  daemon.post<{ Body: { cwd?: string; model?: string; sandbox?: string; approvalPolicy?: string; profile?: string } }>("/api/threads", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const parsed = z.object({
      cwd: z.string().trim().min(1).optional(),
      model: z.string().optional(),
      sandbox: z.string().optional(),
      approvalPolicy: z.string().optional(),
      profile: z.enum(["api", "official"]).optional(),
    }).safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send(failure(request, "invalid_thread", "线程工作目录和设置必须有效"));
    let cwd: string | undefined;
    try {
      cwd = parsed.data.cwd
        ? await resolveServerDirectory(parsed.data.cwd, config.codexCwd)
        : undefined;
    } catch (error) {
      return reply.code(400).send(failure(request, "invalid_path", error instanceof Error ? error.message : "线程工作目录无效"));
    }
    try {
      const snapshot = await codex.startThread({ ...parsed.data, cwd });
      snapshot.thread.canRetry = true;
      knownThreads.set(snapshot.thread.id, snapshot.thread);
      snapshots.set(snapshot.thread.id, snapshot);
      return reply.code(201).send(ok(request, publicSnapshot(snapshot)));
    } catch (error) {
      return reply.code(503).send(failure(request, "codex_unavailable", error instanceof Error ? error.message : "无法创建线程", true));
    }
  });
  daemon.post<{ Params: { threadId: string } }>("/api/threads/:threadId/resume", async (request, reply) => { if (!(await requireAuth(request, reply))) return; try { const snapshot = await codex.resumeThread(request.params.threadId); snapshot.thread.canRetry = true; knownThreads.set(snapshot.thread.id, snapshot.thread); snapshots.set(snapshot.thread.id, snapshot); return ok(request, publicSnapshot(snapshot)); } catch (error) { return reply.code(503).send(failure(request, "resume_failed", error instanceof Error ? error.message : "无法恢复线程", true)); } });
  daemon.post<{ Params: { threadId: string } }>("/api/threads/:threadId/archive", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    try { await serializeTurnOperation(request.params.threadId, async () => {
      const thread = knownThreads.get(request.params.threadId) ?? await codex.readSummary(request.params.threadId);
      if ((thread && isTurnActiveStatus((await activityTracker.inspect(thread)).status)) || queuedTurns.get(request.params.threadId)?.length || activeCompactions.has(request.params.threadId)) throw new Error("请先结束活动任务并处理排队指令，再归档线程");
      await codex.forThread(request.params.threadId).archiveThread(request.params.threadId); snapshots.delete(request.params.threadId); knownThreads.delete(request.params.threadId); lastActivities.delete(request.params.threadId);
      archivedIds.add(request.params.threadId);
      if (pinnedIds().includes(request.params.threadId)) await pinThread(request.params.threadId, false);
      await runner.clear(request.params.threadId);
    }); return ok(request, null); } catch (error) { return reply.code(409).send(failure(request, "archive_failed", error instanceof Error ? error.message : "无法归档线程", true)); }
  });
  daemon.post<{ Params: { threadId: string } }>("/api/threads/:threadId/unarchive", async (request, reply) => { if (!(await requireAuth(request, reply))) return; try { await serializeTurnOperation(request.params.threadId, async () => { await (await codex.resolve(request.params.threadId)).unarchiveThread(request.params.threadId); archivedIds.delete(request.params.threadId); }); return ok(request, null); } catch (error) { return reply.code(503).send(failure(request, "unarchive_failed", error instanceof Error ? error.message : "无法恢复线程", true)); } });

  daemon.patch<{ Params: { threadId: string } }>("/api/threads/:threadId/name", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const parsed = z.object({ name: z.string().trim().min(1).max(200) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(failure(request, "invalid_name", "名称必须为 1–200 个字符"));
    try { await serializeTurnOperation(request.params.threadId, async () => { await (await codex.resolve(request.params.threadId)).request("thread/name/set", { threadId: request.params.threadId, name: parsed.data.name }); const thread = knownThreads.get(request.params.threadId); if (thread) thread.title = parsed.data.name; const snapshot = snapshots.get(request.params.threadId); if (snapshot) snapshot.thread.title = parsed.data.name; }); return ok(request, null); }
    catch (error) { return reply.code(409).send(failure(request, "rename_failed", error instanceof Error ? error.message : "重命名失败")); }
  });
  daemon.patch<{ Params: { threadId: string } }>("/api/threads/:threadId/permissions", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const input = permissionUpdateSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send(failure(request, "invalid_permissions", "沙箱或审批策略无效"));
    const id = request.params.threadId;
    try {
      let settings: RuntimeSettings | undefined;
      await serializeTurnOperation(id, async () => {
        if (archivedIds.has(id)) throw new Error("请先恢复归档线程");
        const snapshot = snapshots.get(id);
        if (!snapshot) throw new Error("请先打开会话再修改权限");
        const server = codex.forThread(id);
        if (activeCompactions.has(id)) throw new Error("请等待上下文压缩结束");
        if (server.getPendingRequests(id).length) throw new Error("请先处理当前审批或输入请求");
        if (!server.controlsThread(id) && (await activityTracker.inspect(snapshot.thread)).activitySource === "external") {
          throw new Error("当前会话正在其他 Codex 窗口中执行，请等待该任务结束");
        }
        settings = await server.updatePermissions(id, input.data);
        snapshot.thread.runtimeSettings = settings;
        const known = knownThreads.get(id);
        if (known) known.runtimeSettings = settings;
      });
      return ok(request, settings);
    } catch (error) {
      return reply.code(409).send(failure(request, "permissions_failed", error instanceof Error ? error.message : "无法修改会话权限", true));
    }
  });
  daemon.post<{ Params: { threadId: string } }>("/api/threads/:threadId/continue", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const input = continuationSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send(failure(request, "invalid_continuation", "请检查目标账号、模型和问答范围"));
    const id = request.params.threadId;
    try {
      let created: ThreadSnapshot | undefined;
      await serializeTurnOperation(id, async () => {
        const thread = knownThreads.get(id) ?? await codex.readSummary(id);
        if (archivedIds.has(id)) throw new Error("请先恢复归档线程");
        if (activeCompactions.has(id) || queuedTurns.get(id)?.length || isTurnActiveStatus((await activityTracker.inspect(thread)).status)) {
          throw new Error("请先结束当前任务并处理排队指令，再切换账号");
        }
        created = await codex.continueThread(id, input.data);
        knownThreads.set(created.thread.id, created.thread);
        snapshots.set(created.thread.id, created);
      });
      return reply.code(201).send(ok(request, publicSnapshot(created!)));
    } catch (error) {
      return reply.code(409).send(failure(request, "continuation_failed", error instanceof Error ? error.message : "无法切换账号"));
    }
  });
  daemon.post<{ Params: { threadId: string } }>("/api/threads/:threadId/fork", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const parsed = threadForkSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send(failure(request, "invalid_fork", "分支设置无效"));
    try {
      let snapshot: ThreadSnapshot | undefined;
      await serializeTurnOperation(request.params.threadId, async () => {
        const thread = knownThreads.get(request.params.threadId) ?? await codex.readSummary(request.params.threadId);
        if (activeCompactions.has(thread.id) || queuedTurns.get(thread.id)?.length || isTurnActiveStatus((await activityTracker.inspect(thread)).status)) throw new Error("请先结束当前任务并处理排队指令，再创建分支");
        snapshot = await codex.forkThread(thread.id, parsed.data);
        knownThreads.set(snapshot.thread.id, snapshot.thread);
        snapshots.set(snapshot.thread.id, snapshot);
      });
      return ok(request, publicSnapshot(snapshot!));
    }
    catch (error) { return reply.code(409).send(failure(request, "fork_failed", error instanceof Error ? error.message : "无法创建分支")); }
  });
  daemon.post<{ Params: { threadId: string } }>("/api/threads/:threadId/compact", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    try { await serializeTurnOperation(request.params.threadId, async () => { const snapshot = snapshots.get(request.params.threadId); if (!snapshot) throw new Error("请先打开线程"); if (isTurnActiveStatus((await activityTracker.inspect(snapshot.thread)).status) || activeCompactions.has(request.params.threadId) || queuedTurns.get(request.params.threadId)?.length || archivedIds.has(request.params.threadId)) throw new Error("请等当前任务及排队指令结束后压缩上下文"); if (!(await codex.forThread(request.params.threadId).tryTakeControl(request.params.threadId))) throw new Error("外部 Codex 持有此线程，无法压缩"); snapshot.compaction = "running"; activeCompactions.add(request.params.threadId); try { await codex.forThread(request.params.threadId).request("thread/compact/start", { threadId: request.params.threadId }); } catch (error) { snapshot.compaction = "failed"; activeCompactions.delete(request.params.threadId); throw error; } broadcast({ type: "thread_snapshot", snapshot: publicSnapshot(snapshot) }, request.params.threadId); }); return ok(request, null); }
    catch (error) { return reply.code(409).send(failure(request, "compact_failed", error instanceof Error ? error.message : "压缩失败")); }
  });
  daemon.route<{ Params: { threadId: string } }>({
    method: ["GET", "POST", "DELETE"], url: "/api/threads/:threadId/side-chat",
    handler: async (request, reply) => {
      if (!(await requireAuth(request, reply))) return;
      reply.header("Cache-Control", "private, no-store");
      const id = request.params.threadId;
      try {
        const profile = codex.profileForThread(id);
        if (request.method === "GET") return ok(request, await sideChats.read(profile, id));
        if (request.method === "DELETE") return ok(request, await sideChats.clear(profile, id));
        const input = sideQuestion.safeParse(request.body);
        if (!input.success) return reply.code(400).send(failure(request, "invalid_question", "问题长度应为 1 到 8000 个字符"));
        const server = codex.forThread(id);
        if (!knownThreads.has(id) || archivedIds.has(id) || !server.connected)
          throw new Error("请先打开已连接的主会话");
        const state = runner.controls.get(id);
        const snapshot = snapshots.get(id);
        // Never await inference inside the lock used by the primary turn.
        const result = await sideChats.ask(profile, id, server, input.data.question,
          state?.turnId === server.activeTurnId(id) ? state?.overrides?.model : undefined, {
            background: input.data.background,
            snapshot: snapshot && { ...snapshot, thread: publicThread(snapshot.thread), goalState: goalStates.get(id) },
          });
        if (result.pending) reply.code(202);
        return ok(request, result);
      } catch (error) {
        return reply.code(409).send(failure(request, "side_chat_failed", error instanceof Error ? error.message : "旁问失败"));
      }
    },
  });
  daemon.patch<{ Params: { threadId: string } }>("/api/threads/:threadId/turn-settings", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const id = request.params.threadId;
    const input = liveUpdateSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send(failure(request, "invalid_turn_settings", "请检查模型、思考程度和 Fast 设置"));
    try {
      await serializeTurnOperation(id, async () => {
        if (!knownThreads.has(id)) throw new Error("请先打开会话");
        await runner.updateSettings(id, input.data.turnId, input.data.changes);
      });
      return ok(request, runner.controls.get(id) ?? null);
    } catch (error) {
      const snapshot = snapshots.get(id);
      if (snapshot && codex.forThread(id).needsSwitchReload(id))
        broadcast({ type: "turn_reload_required", threadId: id }, id);
      return reply.code(409).send(failure(request, "turn_settings_failed", error instanceof Error ? error.message : "无法更新当前轮次"));
    }
  });
  daemon.post<{ Params: { threadId: string } }>("/api/threads/:threadId/reload-switching", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const id = request.params.threadId;
    try {
      await serializeTurnOperation(id, async () => {
        const snapshot = snapshots.get(id);
        if (!snapshot || archivedIds.has(id) || queuedTurns.has(id) || runner.controls.held(id) ||
          activeCompactions.has(id) || isTurnActiveStatus((await activityTracker.inspect(snapshot.thread)).status))
          throw new Error("会话未空闲，请等待任务和队列结束");
        await codex.forThread(id).reloadForSwitching(id);
        broadcast({ type: "thread_snapshot", snapshot: publicSnapshot(snapshot) }, id);
      });
      return ok(request, null);
    } catch (error) {
      return reply.code(409).send(failure(request, "switch_reload_failed", error instanceof Error ? error.message : "无法重新载入会话"));
    }
  });
  daemon.post<{ Params: { threadId: string } }>("/api/threads/:threadId/queue", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const id = request.params.threadId;
    const input = executionSettingsSchema.extend({ text: z.string().trim().min(1).max(100000) }).strict().safeParse(request.body);
    if (!input.success) return reply.code(400).send(failure(request, "invalid_queue", "请检查后续指令及执行设置"));
    try {
      await serializeTurnOperation(id, async () => {
        if (!knownThreads.has(id) || archivedIds.has(id)) throw new Error("请先打开未归档的会话");
        const { text, ...settings } = input.data;
        await queueTurn(id, { text, attachments: [] }, settings);
      });
      void drainQueuedTurns(id);
      return ok(request, queuedTurns.get(id) ?? []);
    } catch (error) {
      return reply.code(409).send(failure(request, "queue_failed", error instanceof Error ? error.message : "加入队列失败"));
    }
  });
  daemon.post<{ Params: { threadId: string } }>("/api/threads/:threadId/control", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const id = request.params.threadId;
    const parsed = controlInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(failure(request, "invalid_control", "无效的执行控制操作"));
    const input = parsed.data;
    try {
      await serializeTurnOperation(id, async () => {
        if (!knownThreads.has(id) || archivedIds.has(id)) throw new Error("请先打开未归档的线程");
        if (input.action === "auto") await runner.auto(id, input.enabled);
        else if (input.action === "pause") await runner.interrupt(id, input.turnId, true);
        else await runner.action(id, input.action, input.turnId);
      });
      if (input.action === "next") void drainQueuedTurns(id);
      return ok(request, runner.controls.get(id) ?? null);
    } catch (error) {
      return reply.code(409).send(failure(request, "control_failed", error instanceof Error ? error.message : "无法更改任务状态"));
    }
  });
  daemon.get<{ Params: { threadId: string } }>("/api/threads/:threadId/queue", async (request, reply) => { if (!(await requireAuth(request, reply))) return; return ok(request, queuedTurns.get(request.params.threadId) ?? []); });
  daemon.patch<{ Params: { threadId: string } }>("/api/threads/:threadId/queue", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const parsed = z.discriminatedUnion("action", [z.object({ action: z.literal("delete"), id: z.string() }), z.object({ action: z.literal("edit"), id: z.string(), text: z.string().trim().max(100000) }), z.object({ action: z.literal("reorder"), ids: z.array(z.string()).max(1000) })]).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(failure(request, "invalid_queue", "排队操作无效"));
    try { await serializeTurnOperation(request.params.threadId, async () => {
      let queue = (queuedTurns.get(request.params.threadId) ?? []).map(entry => ({ ...entry })); const input = parsed.data;
      if (input.action === "reorder") {
        if (input.ids.length !== queue.length || new Set(input.ids).size !== queue.length || input.ids.some((id) => !queue.some((entry) => entry.id === id))) throw new Error("队列已变化，请刷新后重试");
        queue = input.ids.map((id) => queue.find((entry) => entry.id === id)!);
      } else { const index = queue.findIndex((entry) => entry.id === input.id); const entry = queue[index]; if (!entry) throw new Error("该指令已开始执行或取消"); if (input.action === "delete") queue.splice(index, 1); else { if (!input.text && !entry.attachments.length) throw new Error("消息不能为空"); entry.text = input.text; } }
      await saveQueue(request.params.threadId, queue);
      if (!queue.length && runner.controls.get(request.params.threadId)?.phase === "blocked")
        await runner.clear(request.params.threadId);
      queueState(request.params.threadId);
    }); return ok(request, queuedTurns.get(request.params.threadId) ?? []); }
    catch (error) { return reply.code(409).send(failure(request, "queue_changed", error instanceof Error ? error.message : "队列操作失败")); }
  });
  daemon.route({
    method: ["GET", "POST"], url: "/api/profiles/official/quotas",
    handler: async (request, reply) => {
      if (!(await requireAuth(request, reply))) return;
      reply.header("Cache-Control", "private, no-store");
      if (request.method === "POST") await officialQuota.refresh();
      return ok(request, officialQuota.read());
    },
  });
  daemon.get<{ Querystring: { threadId?: string } }>("/api/runtime/status", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const id = request.query.threadId;
    const thread = id ? knownThreads.get(id) ?? await codex.readSummary(id).catch(() => undefined) : undefined;
    if (id && !thread) return reply.code(404).send(failure(request, "thread_not_found", "无法确定线程所属账号"));
    const server = thread ? codex.forThread(thread.id) : codex.api;
    const cwd = thread?.cwd ?? config.codexCwd;
    const unavailable = { available: false, error: "当前 Codex 版本、配置或模型提供商不提供此状态", entries: [] };
    const read = async (method: string, params: unknown, map: (raw: unknown) => unknown) => { try { return map(await server.request(method, params, 12000)); } catch { return unavailable; } };
    const [quotas, mcp, skills, plugins, hooks] = await Promise.all([
      server === codex.official ? officialQuota.read() : read("account/rateLimits/read", {}, quotasFromRaw),
      (async () => {
        try {
          const data: unknown[] = []; let cursor: string | null = null; const seen = new Set<string>();
          do { const page = await server.request("mcpServerStatus/list", { ...(thread ? { threadId: thread.id } : {}), limit: 100, cursor }, 12000) as { data?: unknown[]; nextCursor?: string }; data.push(...(page.data ?? [])); cursor = page.nextCursor ?? null; if (cursor && seen.has(cursor)) throw new Error("Repeated MCP cursor"); if (cursor) seen.add(cursor); } while (cursor);
          return inventoryFromRaw("mcp", { data });
        } catch { return unavailable; }
      })(),
      read("skills/list", { cwds: [cwd] }, (raw) => inventoryFromRaw("skills", raw)),
      read("plugin/installed", { cwds: [cwd] }, (raw) => inventoryFromRaw("plugins", raw)),
      read("hooks/list", { cwds: [cwd] }, (raw) => inventoryFromRaw("hooks", raw)),
    ]);
    return ok(request, { quotas, mcp, skills, plugins, hooks } as RuntimeInventory);
  });

  daemon.get<{ Params: { threadId: string } }>("/api/threads/:threadId/goal", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    try { return ok(request, await readGoalState(request.params.threadId)); }
    catch (error) {
      if (goalUnsupported(error)) return ok(request, { goal: null, supported: false, canControl: false, controlReason: "当前 Codex 版本或配置不支持目标模式" });
      return reply.code(503).send(failure(request, "goal_read_failed", error instanceof Error ? error.message : "无法读取目标", true));
    }
  });
  daemon.patch<{ Params: { threadId: string } }>("/api/threads/:threadId/goal", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    const parsed = goalUpdateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(failure(request, "invalid_goal", parsed.error.issues[0]?.message ?? "目标设置无效"));
    try {
      let state: GoalState | undefined;
      await serializeTurnOperation(request.params.threadId, async () => {
        const server = await codex.resolve(request.params.threadId);
        if (!(await server.tryTakeControl(request.params.threadId))) throw new Error("当前线程被其他 Codex 窗口占用，无法修改目标。请先在原窗口暂停或退出，再重新打开线程。");
        const existing = await server.getGoal(request.params.threadId);
        const update = existing ? parsed.data : { ...parsed.data, status: parsed.data.status ?? ("paused" as const) };
        const goal = await server.setGoal(request.params.threadId, update);
        state = { goal, supported: true, canControl: true };
        goalStates.set(request.params.threadId, state);
        broadcast({ type: "goal_state", threadId: request.params.threadId, state }, request.params.threadId);
      });
      return ok(request, state);
    } catch (error) { return reply.code(409).send(failure(request, "goal_update_failed", error instanceof Error ? error.message : "无法修改目标", true)); }
  });
  daemon.delete<{ Params: { threadId: string } }>("/api/threads/:threadId/goal", async (request, reply) => {
    if (!(await requireAuth(request, reply))) return;
    try {
      const state: GoalState = { goal: null, supported: true, canControl: true };
      await serializeTurnOperation(request.params.threadId, async () => {
        const server = await codex.resolve(request.params.threadId);
        if (!(await server.tryTakeControl(request.params.threadId))) throw new Error("当前线程被其他 Codex 窗口占用，无法删除目标。请先在原窗口暂停或退出，再重新打开线程。");
        await server.clearGoal(request.params.threadId);
        goalStates.set(request.params.threadId, state);
        broadcast({ type: "goal_state", threadId: request.params.threadId, state }, request.params.threadId);
      });
      return ok(request, state);
    } catch (error) { return reply.code(409).send(failure(request, "goal_delete_failed", error instanceof Error ? error.message : "无法删除目标", true)); }
  });

  daemon.get("/ws", { websocket: true }, (socket: WebSocket, request) => {
    socket.on("error", () => daemon.log.warn("WebSocket 连接发生错误"));
    void (async () => {
      if (!allowedOrigin(request.headers.origin)) { socket.close(4403, "Invalid origin"); return; }
      if (!(await authenticated(request))) { socket.close(4401, "Unauthenticated"); return; }
      sockets.add(socket);
      sendToSockets([socket], { type: "server_ready", codexVersion: codex.version, capabilities: codex.capabilities });
      socket.on("message", async (raw) => {
        let action: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(String(raw));
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("无效的请求格式");
          action = parsed as Record<string, unknown>;
          if (action.type === "subscribe_thread" && typeof action.threadId === "string") {
            subscriptions.set(socket, action.threadId);
            let snapshot = snapshots.get(action.threadId);
            if (!snapshot) {
              snapshot = await refreshedSnapshot(action.threadId);
              snapshot.thread = await activityTracker.enrich(snapshot.thread);
              knownThreads.set(snapshot.thread.id, snapshot.thread);
              cachePreview(snapshot);
            }
            sendToSockets([socket], { type: "thread_snapshot", eventId: randomUUID(), snapshot: publicSnapshot(snapshot) });
            const queue = queuedTurns.get(action.threadId) ?? [];
            sendToSockets([socket], {
              type: "turn_queue_state",
              threadId: action.threadId,
              queue,
            });
            return;
          }
          if (typeof action.threadId === "string" && ["start_turn", "steer_turn", "queue_turn"].includes(String(action.type))) {
            await codex.requireLogin(codex.profileForThread(action.threadId));
          }
          if (action.type === "start_turn" && typeof action.threadId === "string" && (typeof action.text === "string" || Array.isArray(action.attachments))) {
            await serializeTurnOperation(action.threadId, async () => {
              const thread = knownThreads.get(action.threadId as string) ?? snapshots.get(action.threadId as string)?.thread;
              if (!thread) throw new Error("线程尚未加载");
              if (archivedIds.has(thread.id)) throw new Error("请先恢复归档线程，再发送消息");
              const input = await resolveTurnInput(action);
              const model = typeof action.model === "string" && action.model ? action.model : undefined;
              const settings = executionSettingsSchema.parse({ model, effort: action.effort, serviceTier: action.serviceTier, mode: action.mode });
              const activity = await activityTracker.inspect(thread);
              if (isTurnActiveStatus(activity.status) || activeCompactions.has(thread.id) || runner.controls.held(thread.id) || queuedTurns.get(thread.id)?.length) {
                await queueTurn(action.threadId as string, input, settings);
                return;
              }
              if (!(await takeControl(thread))) {
                await queueTurn(action.threadId as string, input, settings);
                return;
              }
              await codex.forThread(action.threadId as string).startTurn(action.threadId as string, input, settings);
            });
            return;
          }
          if (action.type === "steer_turn" && typeof action.threadId === "string" && typeof action.turnId === "string" && (typeof action.text === "string" || Array.isArray(action.attachments))) {
            await serializeTurnOperation(action.threadId, async () => {
              const input = await resolveTurnInput(action);
              const phase = runner.controls.get(action.threadId as string)?.phase;
              if (phase !== "pausing" && phase !== "stopping" && codex.forThread(action.threadId as string).ownsTurn(action.threadId as string, action.turnId as string)) {
                await codex.forThread(action.threadId as string).steerTurn(action.threadId as string, action.turnId as string, input);
              } else {
                await queueTurn(action.threadId as string, input, executionSettingsSchema.parse({ model: action.model, effort: action.effort, serviceTier: action.serviceTier, mode: action.mode }));
              }
            });
            return;
          }
          if (action.type === "queue_turn" && typeof action.threadId === "string" && (typeof action.text === "string" || Array.isArray(action.attachments))) {
            await serializeTurnOperation(action.threadId, async () => {
              if (!knownThreads.has(action.threadId as string) || archivedIds.has(action.threadId as string)) throw new Error("请先打开未归档的线程");
              const input = await resolveTurnInput(action);
              await queueTurn(action.threadId as string, input, executionSettingsSchema.parse({ model: action.model, effort: action.effort, serviceTier: action.serviceTier, mode: action.mode }));
              void drainQueuedTurns(action.threadId as string);
            });
            return;
          }
          if (action.type === "interrupt_turn" && typeof action.threadId === "string") {
            await serializeTurnOperation(action.threadId, async () => {
              const ownedTurnId = codex.forThread(action.threadId as string).activeTurnId(action.threadId as string);
              if (ownedTurnId) {
                if (action.turnId && action.turnId !== ownedTurnId) throw new Error("任务已经发生变化");
                await runner.interrupt(action.threadId as string, ownedTurnId, false);
                return;
              }
              const thread = knownThreads.get(action.threadId as string) ?? snapshots.get(action.threadId as string)?.thread;
              const activity = thread
                ? await activityTracker.inspect(thread)
                : undefined;
              if (
                !thread ||
                !(await externalCodex.interrupt(
                  thread.rolloutPath,
                  activity?.status === "running" &&
                    activity.activitySource === "external",
                ))
              ) {
                throw new Error("没有找到拥有该 Turn 的活动 Codex 进程，状态可能刚刚发生变化");
              }
              await runner.blockQueue(thread.id, activity?.activeTurnId ?? "external");
              broadcast(
                {
                  type: "interrupt_requested",
                  threadId: action.threadId,
                  turnId: typeof action.turnId === "string" ? action.turnId : undefined,
                },
                action.threadId as string,
              );
            });
            return;
          }
          if (action.type === "retry_last_turn" && typeof action.threadId === "string" && typeof action.text === "string" && action.text.trim()) {
            await serializeTurnOperation(action.threadId, async () => {
              if (activeCompactions.has(action.threadId as string) || queuedTurns.get(action.threadId as string)?.length) throw new Error("请先等待上下文压缩完成并处理排队指令，再回退重发");
              const activity = await activityTracker.inspect(knownThreads.get(action.threadId as string) ?? snapshots.get(action.threadId as string)?.thread ?? { id: action.threadId as string, title: "", status: "unknown" });
              if (isTurnActiveStatus(activity.status)) throw new Error("请先中止当前运行，再编辑并重新发送最近消息");
              const input = await resolveTurnInput(action);
              const rolledBack = await codex.rollbackLastTurn(action.threadId as string);
              await runner.clear(action.threadId as string);
              rolledBack.thread.canRetry = true;
              knownThreads.set(rolledBack.thread.id, rolledBack.thread);
              snapshots.set(rolledBack.thread.id, rolledBack);
              const replaced = rolledBack.thread.id !== action.threadId;
              broadcast({ type: "thread_snapshot", eventId: randomUUID(), snapshot: publicSnapshot(rolledBack), replacesThreadId: replaced ? action.threadId : undefined }, action.threadId as string);
              if (replaced) {
                for (const [client, threadId] of subscriptions) if (threadId === action.threadId) subscriptions.set(client, rolledBack.thread.id);
              }
              try {
                await codex.forThread(rolledBack.thread.id).startTurn(rolledBack.thread.id, input, executionSettingsSchema.parse({ model: action.model, effort: action.effort, serviceTier: action.serviceTier, mode: action.mode }));
              } catch (error) {
                broadcast({ type: "error", threadId: rolledBack.thread.id, error: { code: "retry_failed", message: error instanceof Error ? error.message : "重发失败，历史已回退，请直接重新发送", retryable: true } }, rolledBack.thread.id);
              }
            });
            return;
          }
          if (action.type === "respond_request" && (typeof action.requestId === "string" || typeof action.requestId === "number")) {
            const subscribed = subscriptions.get(socket);
            if (!subscribed || (action.threadId !== undefined && action.threadId !== subscribed)) throw new Error("请在原线程处理这项请求");
            await codex.respond(subscribed, action.requestId, action.response ?? {});
            return;
          }
          sendToSockets([socket], { type: "error", error: { code: "invalid_action", message: "不支持的操作", retryable: false } });
          } catch (error) {
            sendToSockets([socket], {
              type: "error",
              threadId: typeof action.threadId === "string" ? action.threadId : undefined,
              turnId: typeof action.turnId === "string" ? action.turnId : undefined,
              error: { code: "action_failed", message: error instanceof Error ? error.message : "操作失败", retryable: true },
            });
          }
      });
      socket.on("close", () => { sockets.delete(socket); subscriptions.delete(socket); });
    })().catch(() => { daemon.log.warn("WebSocket 初始化失败"); socket.terminate(); });
  });

  const webRoot = path.resolve(process.cwd(), "dist/web");
  try { await daemon.register(fastifyStatic, { root: webRoot, prefix: "/" }); daemon.setNotFoundHandler((request, reply) => { if (request.url.startsWith("/api/") || request.url === "/ws") return reply.code(404).send({ ok: false, error: { code: "not_found", message: "Not found", retryable: false } }); return reply.sendFile("index.html"); }); } catch { daemon.log.warn("dist/web 不存在，开发模式请使用 Vite"); }
}

const cliHandled = await runCli();
if (!cliHandled) {
  await buildServer();
  await launchStandaloneRuntime();
  let closing = false;
  let connecting = false;
  async function connect() {
    if (closing || connecting || (codex.api.connected && (!codex.configured || codex.official.connected))) return;
    connecting = true;
    try {
      await codex.start();
      if (codex.configured) void officialQuota.refresh();
    } catch { /* A separately managed runtime may still be starting. */ }
    finally { connecting = false; }
  }
  await connect();
  await daemon.listen({ host: config.host, port: config.port });
  const reconnect = setInterval(() => void connect(), 1000);
  reconnect.unref();
  daemon.log.info(`Codex Console listening on http://${config.host}:${config.port}`);
  const close = async () => {
    closing = true;
    clearInterval(reconnect);
    await codex.stop();
    await daemon.close();
    process.exit(0);
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}
