import type { CodexProfiles } from "./codexProfiles.js";
import type { CodexProfile, ConsoleEvent, TaskStopped } from "./types.js";
import type { LiveSettings } from "./executionSettings.js";
import { record } from "./runtimeMapping.js";
import { continuationText, finish, idle, isNetworkFailure, retry, setAuto, TurnControls, type TurnControl } from "./turnControl.js";

// Runs in Web, independently of browser connections. All changes go through
// the same per-thread lock as start, steer, rollback and queue dispatch.
export class TaskRunner {
  readonly controls: TurnControls;
  private live = new Map<string, string>();
  private errors = new Map<string, { turnId: string; error: unknown }>();
  private checking = new Set<string>();

  constructor(private options: {
    directory: string;
    codex: CodexProfiles;
    queued: (id: string) => boolean;
    unavailable: (id: string) => boolean;
    serialize: (id: string, fn: () => Promise<void>) => Promise<void>;
    changed: (id: string, state: TurnControl) => void;
    stopped: (id: string, turnId: string, status: TaskStopped["status"]) => void;
  }) {
    this.controls = new TurnControls(options.directory, options.changed);
  }

  private state(id: string) {
    return this.controls.get(id) ?? idle(this.options.codex.profileForThread(id));
  }

  watch(id: string) {
    const turnId = this.options.codex.forThread(id).activeTurnId(id);
    const state = this.state(id);
    if (turnId && state.phase === "idle") {
      this.live.set(id, turnId);
      return this.controls.save(id, { ...state, phase: "running", turnId });
    }
  }

  async clear(id: string) {
    this.live.delete(id);
    this.errors.delete(id);
    const state = this.controls.get(id);
    if (state) await this.controls.save(id, idle(state.profile, state.auto));
  }

  async blockQueue(id: string, turnId: string) {
    if (!this.options.queued(id)) return;
    const state = this.state(id);
    await this.controls.save(id, { ...idle(state.profile, state.auto), phase: "blocked", turnId });
  }

  async auto(id: string, enabled: boolean) {
    await this.controls.save(id, setAuto(this.state(id), enabled));
    if (enabled) await this.watch(id);
  }

  async updateSettings(id: string, turnId: string, changes: LiveSettings) {
    const state = this.state(id);
    const server = this.options.codex.forThread(id);
    if (this.options.unavailable(id) || !server.ownsTurn(id, turnId) ||
        !["running", "idle"].includes(state.phase) || (state.turnId && state.turnId !== turnId))
      throw new Error("当前轮次已变化或不受控制台管理，请检查运行状态");
    await server.updateTurnSettings(id, turnId, changes);
    if (!server.ownsTurn(id, turnId)) throw new Error("该轮已结束，设置不会应用于下一轮");
    this.live.set(id, turnId);
    await this.controls.save(id, { ...state, phase: "running", turnId, overrides: { ...state.overrides, ...changes } });
  }

  async interrupt(id: string, turnId: string, pause: boolean) {
    const server = this.options.codex.forThread(id);
    if (!server.ownsTurn(id, turnId)) throw new Error("当前任务已改变，请刷新后重试");
    const state = this.state(id);
    if (state.phase === "pausing" || state.phase === "stopping") throw new Error("正在等待 Codex 确认中断");
    this.live.set(id, turnId);
    await this.controls.save(id, { ...state, phase: pause ? "pausing" : "stopping", turnId, retryAt: undefined });
    try {
      if (server.ownsTurn(id, turnId)) await server.interruptTurn(id, turnId);
    } catch (error) {
      if (server.ownsTurn(id, turnId)) await this.controls.save(id, state);
      throw error;
    }
  }

  async action(id: string, action: "continue" | "next" | "cancel", turnId: string) {
    const state = this.state(id);
    // Stop releases normal sends. Its continuation is opt-in and identified
    // by the latest interrupted Codex turn, even for pre-upgrade history.
    if (action === "continue" && (state.phase === "idle" || state.phase === "blocked" && state.turnId === turnId))
      return this.resume(id, state, turnId);
    if (state.turnId !== turnId || !["paused", "network", "retrying", "blocked"].includes(state.phase))
      throw new Error("任务状态已变化");
    if (action === "continue") return this.resume(id, state);
    if (action === "next" && !this.options.queued(id)) throw new Error("队列为空");
    await this.controls.save(id, action === "cancel" && this.options.queued(id)
      ? { ...state, phase: "blocked", retryAt: undefined } : idle(state.profile, state.auto));
  }

  event({ threadId: id, sourceMethod: method, event }: ConsoleEvent) {
    if (id && method === "thread/closed") {
      const state = this.controls.get(id);
      this.live.delete(id);
      this.errors.delete(id);
      if (state && ["running", "pausing", "stopping"].includes(state.phase)) this.reconcile(id, state);
      return;
    }
    if (!id || !["turn/started", "turn/completed", "turn/interrupted", "error", "model/rerouted"].includes(method)) return;
    const turn = record(event.turn);
    const turnId = typeof event.turnId === "string" ? event.turnId : turn.id;
    if (typeof turnId !== "string" || !turnId || (method === "error" && event.willRetry === true)) return;
    void this.options.serialize(id, async () => {
      const state = this.state(id);
      if (method === "turn/started") {
        this.live.set(id, turnId);
        this.errors.delete(id);
        if (state.turnId !== turnId && (state.auto || this.options.queued(id) || state.phase !== "idle")) {
          await this.controls.save(id, { ...idle(state.profile, state.auto), phase: "running", turnId });
        }
        return;
      }
      if (this.live.get(id) !== turnId) return;
      if (method === "model/rerouted") {
        if (state.overrides?.model && typeof event.toModel === "string")
          await this.controls.save(id, { ...state, overrides: { ...state.overrides, model: event.toModel } });
        return;
      }
      if (method === "error") {
        this.errors.set(id, { turnId, error: event.error });
        return;
      }
      const lastError = this.errors.get(id);
      this.live.delete(id);
      this.errors.delete(id);
      const failure = turn.error ?? (lastError?.turnId === turnId ? lastError.error : undefined);
      const status = method === "turn/interrupted" ? "interrupted" : turn.status ?? event.status;
      const next = finish({ ...state, turnId }, status, failure, this.options.queued(id));
      if (state.phase !== "idle" || next.phase !== "idle") await this.controls.save(id, next);
      // Only the first terminal event for the live turn reaches here. Don't
      // notify on idle polls, replayed snapshots or an automatic retry.
      if (next.phase === "retrying") return;
      if (status === "completed" || status === "interrupted")
        this.options.stopped(id, turnId, next.phase === "paused" ? "paused" : status);
      else if (status === "failed" || status === "systemError")
        this.options.stopped(id, turnId, "failed");
    }).catch(() => console.warn("[turns] Could not update task state"));
  }

  private async latest(id: string) {
    return record((await this.options.codex.forThread(id).conversationTurns(id, 1)).at(-1));
  }

  private async resume(id: string, state: TurnControl, expectedTurnId = state.turnId) {
    const { codex, unavailable } = this.options;
    const server = codex.forThread(id);
    if (state.profile !== codex.profileForThread(id) || !server.connected || unavailable(id) ||
      server.ownsTurn(id) || server.getPendingRequests(id).length)
      throw new Error("请等待当前任务或审批结束");
    if (state.phase === "retrying" && !server.controlsThread(id)) throw new Error("运行实例已改变，请手动继续");
    await codex.requireLogin(state.profile);
    const latest = await this.latest(id);
    const network = state.phase === "network" || state.phase === "retrying";
    if (!expectedTurnId || latest.id !== expectedTurnId || latest.status !== (network ? "failed" : "interrupted"))
      throw new Error("上次中断的任务已变化，请检查最新消息");
    if (!await server.tryTakeControl(id) || server.ownsTurn(id) || unavailable(id))
      throw new Error("无法接管正在其他窗口运行的任务");
    // Persist the dispatch barrier first. A lost RPC acknowledgement must
    // never replay an operation that may already be executing.
    const barrier: TurnControl = { ...state, turnId: expectedTurnId, phase: "running", retryAt: undefined, attempts: state.attempts + 1 };
    await this.controls.save(id, barrier);
    try {
      const result = record(await server.startTurn(id, { text: continuationText, attachments: [] }));
      const turnId = record(result.turn).id;
      if (typeof turnId !== "string") throw new Error("未收到继续执行的轮次 ID");
      this.live.set(id, turnId);
      await this.controls.save(id, { ...barrier, turnId });
    } catch (error) {
      const transport = isNetworkFailure(error instanceof Error ? error.message : error);
      await this.controls.save(id, !network ? state : transport && state.auto
        ? retry({ ...state, attempts: barrier.attempts })
        : { ...state, phase: "network", retryAt: undefined });
      throw error;
    }
  }

  // Reconcile only watched turns after a Web restart. A newer turn always
  // supersedes a stored retry; never infer success merely because Codex is idle.
  restore(profile: CodexProfile, active: [string, string][]) {
    const running = new Map(active);
    for (const [id, turnId] of running) this.live.set(id, turnId);
    for (const [id, state] of this.controls.entries()) {
      if (state.profile !== profile) continue;
      const turnId = running.get(id);
      if (turnId) {
        if (state.turnId !== turnId) void this.controls.save(id, { ...idle(profile, state.auto), phase: "running", turnId });
      } else if (["running", "pausing", "stopping"].includes(state.phase)) {
        this.reconcile(id, state);
      }
    }
  }

  private reconcile(id: string, state: TurnControl) {
    this.checking.add(id);
    void this.options.serialize(id, async () => {
      if (this.controls.get(id) !== state) return;
      const server = this.options.codex[state.profile];
      const latest = server.controlsThread(id) ? await this.latest(id).catch(() => ({} as Record<string, unknown>)) : {};
      if (server.ownsTurn(id)) return;
      this.live.delete(id);
      this.errors.delete(id);
      const match = latest.id === state.turnId;
      await this.controls.save(id, finish(state, match ? latest.status : undefined, match ? latest.error : undefined, this.options.queued(id)));
    }).finally(() => this.checking.delete(id)).catch(() => console.warn("[turns] Could not reconcile task"));
  }

  tick() {
    for (const [id, state] of this.controls.entries()) {
      if (state.phase !== "retrying" || !state.auto || !state.retryAt || state.retryAt > Date.now()
        || this.checking.has(id) || !this.options.codex[state.profile].connected) continue;
      this.checking.add(id);
      void this.options.serialize(id, async () => {
        if (this.controls.get(id) !== state) return;
        try { await this.resume(id, state); }
        catch (error) {
          if (this.controls.get(id) === state) {
            const next: TurnControl = isNetworkFailure(error instanceof Error ? error.message : error)
              ? retry({ ...state, attempts: state.attempts + 1 }) : { ...state, phase: "network", retryAt: undefined };
            await this.controls.save(id, next);
          }
          const current = this.controls.get(id);
          if (current?.phase === "network" && state.turnId && current.turnId === state.turnId)
            this.options.stopped(id, state.turnId, "failed");
        }
      }).finally(() => this.checking.delete(id)).catch(() => console.warn("[turns] Retry failed"));
    }
  }
}
