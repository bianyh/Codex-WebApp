import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { record } from "./runtimeMapping.js";
import { liveSettingsSchema } from "./executionSettings.js";
import type { CodexProfile } from "./types.js";

const control = z.object({
  profile: z.enum(["api", "official"]),
  auto: z.boolean(),
  phase: z.enum(["idle", "running", "pausing", "stopping", "paused", "network", "retrying", "blocked"]),
  turnId: z.string().optional(),
  overrides: liveSettingsSchema.optional(),
  attempts: z.number().int().nonnegative(),
  retryAt: z.number().optional(),
});
export type TurnControl = z.infer<typeof control>;
export const controlInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("auto"), enabled: z.boolean() }),
  z.object({ action: z.enum(["pause", "continue", "cancel", "next"]), turnId: z.string().min(1) }),
]);

export const continuationText = "请从上次中断处继续完成尚未完成的任务。先核对已有进度、文件和仍在运行的命令，不要重复已完成的操作。若某项操作是否生效无法确认且重复执行会产生副作用，先向我确认。";

const networkCodes = new Set(["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected"]);
export function isNetworkFailure(error: unknown): boolean {
  const raw = record(error);
  const info = raw.codexErrorInfo;
  const code = typeof info === "string" ? info : Object.keys(record(info))[0];
  const status = record(record(info)[code ?? ""]).httpStatusCode ?? raw.httpStatusCode;
  const message = [typeof error === "string" ? error : raw.message, raw.additionalDetails]
    .filter(v => typeof v === "string").join(" ");
  // A disconnect wrapper may contain a definitive rejection by the provider.
  if (status != null && ![408, 502, 503, 504, 522, 524].includes(Number(status))) return false;
  if (/unauthorized|forbidden|quota|billing|context (?:window|length)|rate.?limit|usage.?limit|invalid (?:api|request)|policy|authentication|certificate|\b(?:400|401|402|403|404|407|413|422|429)\b|额度|鉴权|配额|限流/i.test(message)) return false;
  if (code && networkCodes.has(code)) return true;
  if (code && !["other", "responseTooManyFailedAttempts"].includes(code)) return false;
  if (status != null) return true;
  return /stream disconnected before completion|error sending request|websocket (?:closed|connection failed)|connection (?:reset|refused|failed|timed out|closed)|network (?:is )?(?:unreachable|unavailable)|waiting for network|timeout waiting for (?:an? )?(?:sse|stream)|idle timeout waiting for|dns error|\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b|网络连接失败|网络中断/i.test(message);
}

export function idle(profile: CodexProfile, auto = false): TurnControl {
  return { profile, auto, phase: "idle", attempts: 0 };
}

export function retry(state: TurnControl, now = Date.now()): TurnControl {
  const delay = Math.min(300, 5 * 2 ** Math.min(state.attempts, 6));
  return { ...state, phase: "retrying", retryAt: now + delay * 1000 };
}

export function setAuto(state: TurnControl, enabled: boolean): TurnControl {
  const next = { ...state, auto: enabled };
  if (!enabled && state.phase === "retrying") return { ...next, phase: "network", retryAt: undefined };
  if (enabled && state.phase === "network") return retry(next);
  return next;
}

// Only terminal notifications count. "error" with willRetry or an idle
// thread/status/changed is NOT a turn boundary.
export function finish(state: TurnControl, status: unknown, error: unknown, queued: boolean): TurnControl {
  const done = idle(state.profile, state.auto);
  const hold: TurnControl = { ...done, phase: "blocked", turnId: state.turnId };
  if (state.phase === "pausing" && status === "interrupted") return { ...hold, phase: "paused" };
  if (state.phase === "stopping" || state.phase === "pausing") return queued ? hold : done;
  if (status === "completed") return done;
  if (status === "failed" && isNetworkFailure(error)) {
    const interrupted: TurnControl = { ...hold, attempts: state.attempts, phase: "network" };
    return state.auto ? retry(interrupted) : interrupted;
  }
  return queued ? hold : done;
}

// Only control metadata lives here. Prompts, attachments and queue contents
// remain in Codex and the existing isolated runtime.
export class TurnControls {
  private states = new Map<string, TurnControl>();
  private writes = Promise.resolve();
  private readonly file: string;
  constructor(directory: string, private changed: (id: string, state: TurnControl) => void) {
    this.file = path.join(directory, "turn-controls.json");
  }

  async load() {
    try {
      const data = JSON.parse(await readFile(this.file, "utf8"));
      this.states = new Map(z.array(z.tuple([z.string(), control])).parse(data));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[turns] Could not load task controls");
    }
  }

  entries() { return this.states.entries(); }
  get(id: string) { return this.states.get(id); }
  held(id: string) {
    const state = this.get(id);
    return !!state && state.phase !== "idle";
  }
  save(id: string, state: TurnControl) {
    if (state.phase === "idle" && !state.auto) this.states.delete(id);
    else this.states.set(id, state);
    this.changed(id, state);
    this.writes = this.writes.then(async () => {
      const temp = this.file + "." + randomUUID();
      try {
        await writeFile(temp, JSON.stringify([...this.states]), { mode: 0o600, flag: "wx" });
        await rename(temp, this.file);
      } finally { await rm(temp, { force: true }); }
    }).catch(() => console.warn("[turns] Failed to persist task controls"));
    return this.writes;
  }
  flush() { return this.writes; }
}
