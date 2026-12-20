import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CodexJsonlReader } from "./codexJsonl.js";
import { resolveCommandForSpawn, terminateProcessTree } from "./platform.js";

function resolveAcpSpawn(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  if (process.platform === "win32" && /\.cmd$/i.test(command) && existsSync(command)) {
    try {
      const content = readFileSync(command, "utf8").slice(0, 8192);
      const electronMatch = content.match(
        /"%~dp0([^"\r\n]+?\.exe)"\s+--expose-internals\s+"%~dp0([^"\r\n]+?\.js)"/i,
      );
      if (electronMatch?.[1] && electronMatch[2]) {
        const dir = path.dirname(command);
        const exePath = path.resolve(dir, electronMatch[1]);
        const scriptPath = path.resolve(dir, electronMatch[2]);
        if (existsSync(exePath)) {
          return {
            command: exePath,
            args: ["--expose-internals", scriptPath, ...args],
            env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
          };
        }
      }
    } catch {
      /* Fall back to resolveCommandForSpawn below. */
    }
  }
  const spec = resolveCommandForSpawn(command, args, env);
  return { command: spec.command, args: spec.args, env };
}

export type AcpProvider = "antigravity" | "dsh";

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
};

export type AcpModel = { modelId: string; name: string; description?: string };
export type AcpThoughtOption = { reasoningEffort: string; description: string };
type AcpPermissionOption = { optionId: string; name?: string; kind?: string };
type AcpCommand = { name: string; description?: string };

type BridgeTurn = {
  id: string;
  status: "inProgress" | "completed" | "failed" | "interrupted";
  startedAt: number;
  error?: { message: string };
  items: Array<Record<string, unknown>>;
};

type BridgeSession = {
  id: string;
  cwd: string;
  title: string;
  updatedAt: number;
  createdAt: number;
  model: string;
  effort?: string;
  modeId: string;
  sandbox: string;
  approvalPolicy: string;
  loaded: boolean;
  loading: boolean;
  turns: BridgeTurn[];
  activeTurnId?: string;
  streamReasoningId?: string;
  streamAgentId?: string;
  streamToolItems: Map<string, Record<string, unknown>>;
  pendingPermissions: Map<number, { acpId: string | number; options: AcpPermissionOption[] }>;
};

type PersistedMeta = {
  titles: Record<string, string>;
  archived: string[];
};

const IMAGE_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
};

const AUDIO_MIMES: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
};

const DEFAULT_META: PersistedMeta = { titles: {}, archived: [] };

export function parseAgyModelsOutput(output: string): AcpModel[] {
  const models: AcpModel[] = [];
  const seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line)) continue;
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const modelId = line.slice(0, tab).trim();
    const name = line.slice(tab + 1).trim() || modelId;
    if (!modelId || seen.has(modelId) || /\s/.test(modelId)) continue;
    seen.add(modelId);
    models.push({ modelId, name });
  }
  return models;
}

export function parseAcpConfigOptions(configOptions: unknown): {
  modelConfigId?: string;
  currentModelId?: string;
  models: AcpModel[];
  thoughtConfigId?: string;
  defaultEffort?: string;
  efforts: AcpThoughtOption[];
} {
  const result: {
    modelConfigId?: string;
    currentModelId?: string;
    models: AcpModel[];
    thoughtConfigId?: string;
    defaultEffort?: string;
    efforts: AcpThoughtOption[];
  } = { models: [], efforts: [] };
  if (!Array.isArray(configOptions)) return result;

  for (const raw of configOptions) {
    if (!raw || typeof raw !== "object") continue;
    const opt = raw as Record<string, unknown>;
    const id = typeof opt.id === "string" ? opt.id : "";
    const category = typeof opt.category === "string" ? opt.category : "";
    const options = Array.isArray(opt.options) ? opt.options : [];

    if (category === "model" || id === "model") {
      result.modelConfigId = id || "model";
      if (typeof opt.currentValue === "string" && opt.currentValue) {
        result.currentModelId = opt.currentValue;
      }
      const seen = new Set<string>();
      for (const item of options) {
        if (!item || typeof item !== "object") continue;
        const entry = item as Record<string, unknown>;
        if (Array.isArray(entry.options)) {
          const groupLabel = typeof entry.name === "string" && entry.name.trim()
            ? entry.name.trim()
            : typeof entry.group === "string"
              ? entry.group
              : "";
          for (const nested of entry.options) {
            if (!nested || typeof nested !== "object") continue;
            const leaf = nested as Record<string, unknown>;
            const value = typeof leaf.value === "string" ? leaf.value : "";
            if (!value || seen.has(value)) continue;
            seen.add(value);
            const leafName = typeof leaf.name === "string" && leaf.name.trim() ? leaf.name.trim() : value;
            result.models.push({
              modelId: value,
              name: groupLabel ? `${groupLabel} · ${leafName}` : leafName,
              description: typeof leaf.description === "string" ? leaf.description : undefined,
            });
          }
        } else if (typeof entry.value === "string" && entry.value) {
          if (seen.has(entry.value)) continue;
          seen.add(entry.value);
          result.models.push({
            modelId: entry.value,
            name: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : entry.value,
            description: typeof entry.description === "string" ? entry.description : undefined,
          });
        }
      }
    } else if (category === "thought_level" || id === "reasoning_effort" || id === "thought_level") {
      result.thoughtConfigId = id || "reasoning_effort";
      if (typeof opt.currentValue === "string" && opt.currentValue) {
        result.defaultEffort = opt.currentValue;
      }
      for (const item of options) {
        if (!item || typeof item !== "object") continue;
        const entry = item as Record<string, unknown>;
        const value = typeof entry.value === "string" ? entry.value : "";
        if (!value) continue;
        result.efforts.push({
          reasoningEffort: value,
          description: typeof entry.description === "string" && entry.description
            ? entry.description
            : typeof entry.name === "string"
              ? entry.name
              : value,
        });
      }
    }
  }
  return result;
}

export function mapPermissionsToAcpMode(sandbox?: string | null, approvalPolicy?: string | null, collabMode?: string): string {
  if (collabMode === "plan") return "plan";
  if (approvalPolicy === "never") return "auto";
  if (sandbox === "danger-full-access") return "auto";
  if (sandbox === "workspace-write" && approvalPolicy === "on-failure") return "accept-edits";
  return "default";
}

export function mapAcpModeToSandboxAndApproval(modeId?: string): { sandbox: string; approvalPolicy: string } {
  if (modeId === "auto") return { sandbox: "danger-full-access", approvalPolicy: "never" };
  if (modeId === "accept-edits") return { sandbox: "workspace-write", approvalPolicy: "on-failure" };
  return { sandbox: "workspace-write", approvalPolicy: "on-request" };
}

function sandboxPolicyFromName(sandbox: string): { type: string } {
  if (sandbox === "read-only") return { type: "readOnly" };
  if (sandbox === "danger-full-access") return { type: "dangerFullAccess" };
  return { type: "workspaceWrite" };
}

export function mapApprovalDecisionToAcpOutcome(
  response: unknown,
  options: AcpPermissionOption[],
): { outcome: "selected"; optionId: string } | { outcome: "cancelled" } {
  const value = (response && typeof response === "object" ? response : {}) as Record<string, unknown>;
  const decision = typeof value.decision === "string" ? value.decision : "";
  const findByKind = (kinds: string[]) =>
    options.find((opt) => typeof opt.kind === "string" && kinds.includes(opt.kind))?.optionId;
  if (decision === "acceptForSession" || decision === "accept") {
    const preferred =
      decision === "acceptForSession"
        ? findByKind(["allow_always", "allow_once"])
        : findByKind(["allow_once", "allow_always"]);
    const optionId = preferred ?? options.find((opt) => /allow/i.test(opt.optionId))?.optionId ?? options[0]?.optionId;
    if (optionId) return { outcome: "selected", optionId };
  }
  if (decision === "decline") {
    const optionId = findByKind(["reject_once", "reject_always"]) ?? options.find((opt) => /deny|reject/i.test(opt.optionId))?.optionId;
    if (optionId) return { outcome: "selected", optionId };
  }
  return { outcome: "cancelled" };
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(extractTextContent).filter(Boolean).join("\n");
  }
  if (content && typeof content === "object") {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if (obj.content) return extractTextContent(obj.content);
  }
  return "";
}

export function mapAcpToolCallToCodexItem(update: Record<string, unknown>, existing?: Record<string, unknown>): Record<string, unknown> {
  const id = String(update.toolCallId ?? existing?.id ?? randomUUID());
  const kind = String(update.kind ?? existing?._acpKind ?? "");
  const name = String(update.name ?? existing?._acpName ?? "");
  const title = typeof update.title === "string" ? update.title : typeof existing?._acpTitle === "string" ? String(existing._acpTitle) : name;
  const rawInput = (update.rawInput ?? update.args ?? existing?._acpInput ?? {}) as Record<string, unknown>;
  const rawOutput = (update.rawOutput ?? {}) as Record<string, unknown>;
  const rawStatus = typeof update.status === "string" ? update.status : "in_progress";
  const status = rawStatus === "completed" ? "completed" : rawStatus === "failed" || rawStatus === "cancelled" ? "failed" : "inProgress";
  const startedAtMs = typeof existing?.startedAtMs === "number" ? existing.startedAtMs : Date.now();
  const contentText = extractTextContent(update.content);
  const outputText =
    typeof rawOutput.output === "string"
      ? rawOutput.output
      : typeof rawOutput.content === "string"
        ? rawOutput.content
        : contentText;

  if (kind === "execute" || /command|shell|bash|terminal/i.test(name)) {
    const command =
      typeof rawInput.CommandLine === "string"
        ? rawInput.CommandLine
        : typeof rawInput.command === "string"
          ? rawInput.command
          : title || name;
    const exitCode = typeof rawOutput.exit_code === "number" ? rawOutput.exit_code : typeof rawOutput.exitCode === "number" ? rawOutput.exitCode : undefined;
    return {
      type: "commandExecution",
      id,
      command,
      aggregatedOutput: outputText || (typeof existing?.aggregatedOutput === "string" ? existing.aggregatedOutput : ""),
      exitCode,
      status,
      startedAtMs,
    };
  }

  if (kind === "edit" || /edit_file|write_file|replace_file|multi_replace/i.test(name)) {
    const targetPath =
      typeof rawInput.Path === "string"
        ? rawInput.Path
        : typeof rawInput.path === "string"
          ? rawInput.path
          : typeof rawInput.TargetFile === "string"
            ? rawInput.TargetFile
            : title;
    const diff = outputText || (typeof existing?.diff === "string" ? existing.diff : "");
    return {
      type: "fileChange",
      id,
      path: targetPath,
      diff,
      changes: targetPath ? [{ path: targetPath, kind: "modified", diff }] : [],
      status,
      startedAtMs,
    };
  }

  if (kind === "search" && /web/i.test(name)) {
    const query = typeof rawInput.query === "string" ? rawInput.query : title;
    return {
      type: "webSearch",
      id,
      query,
      results: [],
      status,
      startedAtMs,
    };
  }

  return {
    type: "mcpToolCall",
    id,
    tool: name || title || "ACP Tool",
    output: outputText || (typeof existing?.output === "string" ? existing.output : title),
    status,
    startedAtMs,
  };
}

export function mapAcpUsageToCodexTokenUsage(update: Record<string, unknown>): Record<string, unknown> | undefined {
  const used = typeof update.used === "number" && Number.isFinite(update.used) ? update.used : undefined;
  const size = typeof update.size === "number" && Number.isFinite(update.size) ? update.size : undefined;
  const meta = update._meta && typeof update._meta === "object" ? update._meta as Record<string, unknown> : undefined;
  const agy = meta?.antigravity && typeof meta.antigravity === "object" ? meta.antigravity as Record<string, unknown> : undefined;
  const turn = agy?.turnUsage && typeof agy.turnUsage === "object" ? agy.turnUsage as Record<string, unknown> : undefined;
  if (!turn && used === undefined) return undefined;
  const total = {
    inputTokens: typeof turn?.inputTokens === "number" ? turn.inputTokens : used ?? 0,
    outputTokens: typeof turn?.outputTokens === "number" ? turn.outputTokens : 0,
    cachedInputTokens: typeof turn?.cachedReadTokens === "number" ? turn.cachedReadTokens : undefined,
    reasoningOutputTokens: typeof turn?.thoughtTokens === "number" ? turn.thoughtTokens : undefined,
    totalTokens: typeof turn?.totalTokens === "number" ? turn.totalTokens : used ?? 0,
  };
  return {
    total,
    last: total,
    ...(size ? { modelContextWindow: size } : {}),
  };
}

function isoToUnixSeconds(value: unknown, fallback = Math.floor(Date.now() / 1000)): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 10_000_000_000 ? Math.floor(value / 1000) : Math.floor(value);
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return Math.floor(parsed / 1000);
  }
  return fallback;
}

function fallbackSessionTitle(provider: AcpProvider, sessionId: string, cwd?: string): string {
  const prefix = provider === "dsh" ? "DSH" : "Antigravity";
  const folder = cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() : "";
  const shortId = sessionId.replace(/^session-/, "").slice(0, 8);
  return folder ? `${prefix} · ${folder} (${shortId})` : `${prefix} 会话 (${shortId})`;
}

export class AgyAcpBridge {
  private child: ChildProcessWithoutNullStreams | null = null;
  private acpNextId = 1;
  private acpWaiters = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private clientNextId = 1;
  private clientWaiters = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private sessions = new Map<string, BridgeSession>();
  private availableModels: AcpModel[] = [];
  private defaultModelId = "";
  private hasLegacyModelsApi = false;
  private modelConfigId?: string;
  private thoughtConfigId?: string;
  private defaultEffort?: string;
  private supportedEfforts: AcpThoughtOption[] = [];
  private availableCommands: AcpCommand[] = [];
  private agentName = "";
  private agentVersion = "unknown";
  private supportsLoadSession = false;
  private supportsResumeSession = false;
  private supportsCloseSession = false;
  private supportsForkSession = false;
  private supportsImages = true;
  private supportsAudio = true;
  private initialized = false;
  private meta: PersistedMeta = structuredClone(DEFAULT_META);
  private metaLoaded = false;

  constructor(
    private readonly options: {
      provider?: AcpProvider;
      agyCommand?: string;
      acpArgs?: string[];
      dataDir?: string;
      env?: NodeJS.ProcessEnv;
      writeClient: (message: Record<string, unknown>) => void;
    },
  ) {}

  private get provider(): AcpProvider {
    if (this.options.provider) return this.options.provider;
    return process.env.CODEX_ACP_PROVIDER === "dsh" ? "dsh" : "antigravity";
  }

  private get providerLabel(): string {
    return this.provider === "dsh" ? "DSH" : "Antigravity";
  }

  private get command(): string {
    if (this.options.agyCommand) return this.options.agyCommand;
    if (this.provider === "dsh") return process.env.CODEX_DSH_COMMAND ?? "dsh";
    return process.env.CODEX_AGY_COMMAND ?? "agy";
  }

  private get acpArgs(): string[] {
    if (this.options.acpArgs) return this.options.acpArgs;
    return this.provider === "dsh" ? ["--profile", "acp"] : ["acp", "--stdio"];
  }

  private get metaPath(): string {
    const dir = this.options.dataDir ?? process.env.CODEX_CONSOLE_DATA_DIR ?? path.join(os.homedir(), ".local", "state", "codex-console");
    return path.join(dir, `${this.provider}-meta.json`);
  }

  private async loadMeta(): Promise<void> {
    if (this.metaLoaded) return;
    this.metaLoaded = true;
    try {
      const parsed = JSON.parse(await readFile(this.metaPath, "utf8")) as Partial<PersistedMeta>;
      this.meta = {
        titles: parsed.titles && typeof parsed.titles === "object" ? parsed.titles : {},
        archived: Array.isArray(parsed.archived) ? parsed.archived.filter((x): x is string => typeof x === "string") : [],
      };
    } catch {
      this.meta = structuredClone(DEFAULT_META);
    }
  }

  private async saveMeta(): Promise<void> {
    try {
      await mkdir(path.dirname(this.metaPath), { recursive: true, mode: 0o700 });
      await writeFile(this.metaPath, JSON.stringify(this.meta, null, 2) + "\n", { mode: 0o600 });
    } catch {
      /* Ignore metadata persistence errors if dataDir is read-only. */
    }
  }

  private async ensureAcp(): Promise<void> {
    if (this.child && !this.child.killed && this.initialized) return;
    const env = this.options.env ?? process.env;
    const spec = resolveAcpSpawn(this.command, this.acpArgs, env);
    const child = spawn(spec.command, spec.args, {
      env: spec.env,
      windowsHide: true,
    });
    this.child = child;
    const reader = new CodexJsonlReader((line) => this.handleAcpLine(line), () => {});
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.child === child) reader.write(chunk);
    });
    child.stderr.resume();
    child.once("error", (error) => {
      this.rejectAcpWaiters(error);
    });
    child.once("exit", (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.initialized = false;
      this.rejectAcpWaiters(new Error(`${this.providerLabel} ACP exited (${code ?? signal ?? "unknown"})`));
    });
    const initResult = await this.requestAcp("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: `codex-console-${this.provider}-bridge`, version: "0.1.0" },
    }, 30000) as Record<string, unknown>;
    const info = initResult.agentInfo && typeof initResult.agentInfo === "object" ? initResult.agentInfo as Record<string, unknown> : {};
    this.agentName = typeof info.name === "string" && info.name ? info.name : `${this.provider}-acp`;
    this.agentVersion = typeof info.version === "string" && info.version ? info.version : "1.0.0";
    const caps = initResult.agentCapabilities && typeof initResult.agentCapabilities === "object"
      ? initResult.agentCapabilities as Record<string, unknown>
      : {};
    const sessionCaps = (caps.sessionCapabilities ?? caps.session_capabilities ?? {}) as Record<string, unknown>;
    const promptCaps = (caps.promptCapabilities ?? {}) as Record<string, unknown>;
    this.supportsLoadSession = Boolean(caps.loadSession || caps.load_session || sessionCaps.load);
    this.supportsResumeSession = Boolean(sessionCaps.resume);
    this.supportsCloseSession = Boolean(sessionCaps.close);
    this.supportsForkSession = Boolean(sessionCaps.fork);
    this.supportsImages = promptCaps.image !== false;
    this.supportsAudio = promptCaps.audio !== false;
    this.initialized = true;
  }

  private requestAcp(method: string, params: Record<string, unknown>, timeoutMs = 120000): Promise<unknown> {
    const child = this.child;
    if (!child?.stdin.writable) return Promise.reject(new Error(`${this.providerLabel} ACP server is not running`));
    const id = this.acpNextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.acpWaiters.delete(id);
        reject(new Error(`${this.providerLabel} ACP timeout: ${method}`));
      }, timeoutMs);
      this.acpWaiters.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  private notifyAcp(method: string, params: Record<string, unknown>): void {
    if (this.child?.stdin.writable) {
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    }
  }

  private replyAcp(id: string | number, result: unknown): void {
    if (this.child?.stdin.writable) {
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
    }
  }

  private requestClient(method: string, params: Record<string, unknown>, timeoutMs = 600000): Promise<unknown> {
    const id = this.clientNextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.clientWaiters.delete(id);
        reject(new Error(`Approval timeout: ${method}`));
      }, timeoutMs);
      this.clientWaiters.set(id, { resolve, reject, timer });
      this.options.writeClient({ id, method, params });
    });
  }

  private emitClient(method: string, params: Record<string, unknown>): void {
    this.options.writeClient({ method, params });
  }

  private rejectAcpWaiters(error: Error): void {
    for (const waiter of this.acpWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.acpWaiters.clear();
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.initialized = false;
    this.rejectAcpWaiters(new Error("Bridge stopped"));
    for (const waiter of this.clientWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("Bridge stopped"));
    }
    this.clientWaiters.clear();
    if (!child) return;
    if (process.platform === "win32") {
      child.stdin.end();
      terminateProcessTree(child, "SIGKILL");
    } else {
      child.kill("SIGTERM");
    }
  }

  private async fetchAgyModelsViaCli(): Promise<AcpModel[]> {
    const env = this.options.env ?? process.env;
    const spec = resolveAcpSpawn(this.command, ["models"], env);
    return new Promise((resolve) => {
      const child = spawn(spec.command, spec.args, {
        env: spec.env,
        windowsHide: true,
      });
      let out = "";
      const timer = setTimeout(() => {
        terminateProcessTree(child, "SIGKILL");
        resolve([]);
      }, 20000);
      child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
      child.stderr.resume();
      child.once("error", () => { clearTimeout(timer); resolve([]); });
      child.once("close", () => { clearTimeout(timer); resolve(parseAgyModelsOutput(out)); });
    });
  }

  private async discoverConfigModels(): Promise<void> {
    if (this.provider === "antigravity") {
      this.availableModels = await this.fetchAgyModelsViaCli();
      return;
    }
    // For ACP servers exposing models only via configOptions (such as DSH),
    // prefer resuming an existing session + closing it so we do not create a stray session.
    const listed = await this.requestAcp("session/list", {}, 20000)
      .catch(() => ({ sessions: [] })) as { sessions?: Array<Record<string, unknown>> };
    const existing = Array.isArray(listed.sessions) ? listed.sessions[0] : undefined;
    if (existing && typeof existing.sessionId === "string" && this.supportsResumeSession) {
      const cwd = typeof existing.cwd === "string" && existing.cwd ? existing.cwd : process.cwd();
      const resumed = await this.requestAcp("session/resume", {
        sessionId: existing.sessionId,
        cwd,
        mcpServers: [],
      }, 20000).catch(() => null) as Record<string, unknown> | null;
      if (resumed) {
        this.ingestSessionMetadata(resumed);
        if (this.supportsCloseSession) {
          await this.requestAcp("session/close", { sessionId: existing.sessionId }, 10000).catch(() => {});
        }
        if (this.availableModels.length) return;
      }
    }
    const created = await this.requestAcp("session/new", { cwd: process.cwd(), mcpServers: [] }, 25000) as Record<string, unknown>;
    this.ingestSessionMetadata(created);
    if (typeof created.sessionId === "string" && this.supportsCloseSession) {
      await this.requestAcp("session/close", { sessionId: created.sessionId }, 10000).catch(() => {});
    }
  }

  private ingestSessionMetadata(result: Record<string, unknown>): void {
    const models = result.models && typeof result.models === "object" ? result.models as Record<string, unknown> : undefined;
    if (typeof models?.currentModelId === "string" && models.currentModelId) {
      this.defaultModelId = models.currentModelId;
    }
    if (Array.isArray(models?.availableModels) && models.availableModels.length > 0) {
      this.hasLegacyModelsApi = true;
      this.availableModels = models.availableModels
        .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
        .map((entry) => ({
          modelId: String(entry.modelId ?? ""),
          name: String(entry.name ?? entry.modelId ?? ""),
          description: typeof entry.description === "string" ? entry.description : undefined,
        }))
        .filter((entry) => Boolean(entry.modelId));
    }

    const parsedConfig = parseAcpConfigOptions(result.configOptions);
    if (parsedConfig.modelConfigId) this.modelConfigId = parsedConfig.modelConfigId;
    if (parsedConfig.thoughtConfigId) this.thoughtConfigId = parsedConfig.thoughtConfigId;
    if (parsedConfig.defaultEffort) this.defaultEffort = parsedConfig.defaultEffort;
    if (parsedConfig.efforts.length > 0) this.supportedEfforts = parsedConfig.efforts;
    if (!this.hasLegacyModelsApi && parsedConfig.models.length > 0) {
      this.availableModels = parsedConfig.models;
      if (parsedConfig.currentModelId) this.defaultModelId = parsedConfig.currentModelId;
    }
  }

  private async applyModel(sessionId: string, modelId: string): Promise<void> {
    if (!this.hasLegacyModelsApi && this.modelConfigId) {
      const updated = await this.requestAcp("session/set_config_option", {
        sessionId,
        configId: this.modelConfigId,
        value: modelId,
      }, 15000) as Record<string, unknown>;
      if (updated) this.ingestSessionMetadata(updated);
      return;
    }
    try {
      await this.requestAcp("session/set_model", { sessionId, modelId }, 15000);
    } catch (error) {
      if (this.modelConfigId) {
        const updated = await this.requestAcp("session/set_config_option", {
          sessionId,
          configId: this.modelConfigId,
          value: modelId,
        }, 15000) as Record<string, unknown>;
        if (updated) this.ingestSessionMetadata(updated);
        return;
      }
      throw error;
    }
  }

  private async applyEffort(sessionId: string, effort: string): Promise<void> {
    if (!this.thoughtConfigId) return;
    const updated = await this.requestAcp("session/set_config_option", {
      sessionId,
      configId: this.thoughtConfigId,
      value: effort,
    }, 15000).catch(() => null) as Record<string, unknown> | null;
    if (updated) this.ingestSessionMetadata(updated);
  }

  private getOrCreateSession(sessionId: string, seed?: Partial<BridgeSession>): BridgeSession {
    let session = this.sessions.get(sessionId);
    if (!session) {
      const now = Math.floor(Date.now() / 1000);
      session = {
        id: sessionId,
        cwd: seed?.cwd ?? process.cwd(),
        title: seed?.title ?? this.meta.titles[sessionId] ?? fallbackSessionTitle(this.provider, sessionId, seed?.cwd),
        updatedAt: seed?.updatedAt ?? now,
        createdAt: seed?.createdAt ?? now,
        model: seed?.model ?? this.defaultModelId,
        effort: seed?.effort ?? this.defaultEffort,
        modeId: seed?.modeId ?? "default",
        sandbox: seed?.sandbox ?? "workspace-write",
        approvalPolicy: seed?.approvalPolicy ?? "on-request",
        loaded: seed?.loaded ?? false,
        loading: false,
        turns: [],
        streamToolItems: new Map(),
        pendingPermissions: new Map(),
      };
      this.sessions.set(sessionId, session);
    } else if (seed) {
      if (seed.cwd) session.cwd = seed.cwd;
      if (seed.title && !this.meta.titles[sessionId]) session.title = seed.title;
      if (seed.updatedAt) session.updatedAt = seed.updatedAt;
      if (seed.model) session.model = seed.model;
      if (seed.effort) session.effort = seed.effort;
      if (seed.modeId) session.modeId = seed.modeId;
    }
    return session;
  }

  private sessionSummaryRaw(session: BridgeSession, includeTurns = false): Record<string, unknown> {
    const title = this.meta.titles[session.id] ?? session.title;
    const status = session.pendingPermissions.size > 0
      ? { type: "active", activeFlags: ["waitingOnApproval"] }
      : session.activeTurnId
        ? { type: "active", activeFlags: [] }
        : { type: "idle" };
    return {
      id: session.id,
      name: title,
      preview: title,
      cwd: session.cwd,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      status,
      model: session.model,
      modelProvider: this.provider,
      ...(session.effort ? { effort: session.effort } : {}),
      approvalPolicy: session.approvalPolicy,
      sandbox: sandboxPolicyFromName(session.sandbox),
      ...(includeTurns ? { turns: session.turns } : {}),
    };
  }

  private runtimeSettingsPayload(session: BridgeSession): Record<string, unknown> {
    return {
      model: session.model,
      modelProvider: this.provider,
      ...(session.effort ? { effort: session.effort } : {}),
      approvalPolicy: session.approvalPolicy,
      sandbox: sandboxPolicyFromName(session.sandbox),
      collaborationMode: { mode: session.modeId === "plan" ? "plan" : "default" },
    };
  }

  private handleAcpLine(line: string): void {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return;
    }
    if (message.id !== undefined && ("result" in message || "error" in message)) {
      const numericId = typeof message.id === "number" ? message.id : Number(message.id);
      const waiter = this.acpWaiters.get(numericId);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      this.acpWaiters.delete(numericId);
      if (message.error) waiter.reject(new Error(message.error.message ?? `${this.providerLabel} ACP error`));
      else waiter.resolve(message.result);
      return;
    }
    if (message.method === "session/update" && message.params) {
      this.handleAcpSessionUpdate(message.params);
      return;
    }
    if (message.method === "session/request_permission" && message.id !== undefined && message.params) {
      void this.handleAcpPermissionRequest(message.id, message.params);
    }
  }

  private async handleAcpPermissionRequest(acpId: string | number, params: Record<string, unknown>): Promise<void> {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const session = this.sessions.get(sessionId);
    const toolCall = params.toolCall && typeof params.toolCall === "object" ? params.toolCall as Record<string, unknown> : {};
    const options = Array.isArray(params.options) ? params.options as AcpPermissionOption[] : [];
    const kind = String(toolCall.kind ?? "");
    const rawInput = (toolCall.rawInput ?? toolCall.args ?? {}) as Record<string, unknown>;
    const command = typeof rawInput.CommandLine === "string" ? rawInput.CommandLine : typeof rawInput.command === "string" ? rawInput.command : undefined;
    const title = typeof toolCall.title === "string" ? toolCall.title : typeof toolCall.name === "string" ? toolCall.name : `${this.providerLabel} 操作确认`;
    const isEdit = kind === "edit";
    const method = isEdit ? "item/fileChange/requestApproval" : "item/commandExecution/requestApproval";
    const codexParams: Record<string, unknown> = {
      threadId: sessionId,
      turnId: session?.activeTurnId,
      itemId: typeof toolCall.toolCallId === "string" ? toolCall.toolCallId : randomUUID(),
      reason: title,
      ...(command ? { command } : {}),
      ...(session?.cwd ? { cwd: session.cwd } : {}),
    };
    const pendingKey = this.clientNextId;
    session?.pendingPermissions.set(pendingKey, { acpId, options });
    try {
      const response = await this.requestClient(method, codexParams);
      const outcome = mapApprovalDecisionToAcpOutcome(response, options);
      this.replyAcp(acpId, { outcome });
    } catch {
      this.replyAcp(acpId, { outcome: { outcome: "cancelled" } });
    } finally {
      session?.pendingPermissions.delete(pendingKey);
    }
  }

  private handleAcpSessionUpdate(params: Record<string, unknown>): void {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    const update = params.update && typeof params.update === "object" ? params.update as Record<string, unknown> : undefined;
    if (!update) return;
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";

    if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
      this.availableCommands = update.availableCommands
        .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
        .map((entry) => ({ name: String(entry.name ?? ""), description: typeof entry.description === "string" ? entry.description : undefined }))
        .filter((entry) => Boolean(entry.name));
      return;
    }

    if (kind === "config_option_update") {
      this.ingestSessionMetadata(update);
      return;
    }

    if (!sessionId) return;
    const session = this.getOrCreateSession(sessionId);

    if (kind === "session_info_update" && typeof update.title === "string" && update.title.trim()) {
      if (!this.meta.titles[sessionId]) {
        session.title = update.title.trim();
        if (!session.loading) {
          this.emitClient("thread/name/updated", { threadId: sessionId, threadName: session.title });
        }
      }
      return;
    }

    if (kind === "usage_update") {
      const tokenUsage = mapAcpUsageToCodexTokenUsage(update);
      if (tokenUsage && !session.loading) {
        this.emitClient("thread/tokenUsage/updated", { threadId: sessionId, tokenUsage });
      }
      return;
    }

    if (kind === "plan" && Array.isArray(update.entries)) {
      const plan = update.entries
        .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
        .map((entry) => ({
          step: String(entry.content ?? entry.step ?? ""),
          status: entry.status === "completed" ? "completed" : "inProgress",
        }))
        .filter((entry) => Boolean(entry.step));
      if (!session.loading) {
        this.emitClient("turn/plan/updated", { threadId: sessionId, turnId: session.activeTurnId, plan });
      }
      return;
    }

    if (session.loading) {
      this.appendHistoryReplayUpdate(session, kind, update);
      return;
    }

    const turnId = session.activeTurnId;
    const currentTurn = turnId ? session.turns.find((turn) => turn.id === turnId) : undefined;

    if (kind === "agent_thought_chunk") {
      const text = extractTextContent(update.content);
      if (!text) return;
      if (!session.streamReasoningId) {
        session.streamReasoningId = `acp-reason-${randomUUID()}`;
        const item = { type: "reasoning", id: session.streamReasoningId, text: "", startedAtMs: Date.now() };
        currentTurn?.items.push(item);
        this.emitClient("item/started", { threadId: sessionId, turnId, item });
      }
      const item = currentTurn?.items.find((entry) => entry.id === session.streamReasoningId);
      if (item) item.text = `${String(item.text ?? "")}${text}`;
      this.emitClient("item/reasoning/textDelta", { threadId: sessionId, turnId, itemId: session.streamReasoningId, delta: text });
      return;
    }

    if (kind === "agent_message_chunk") {
      const text = extractTextContent(update.content);
      if (!text) return;
      this.finishStreamingReasoning(session, turnId, currentTurn);
      if (!session.streamAgentId) {
        session.streamAgentId = typeof update.messageId === "string" && update.messageId ? `${turnId ?? "t"}-${update.messageId}` : `acp-msg-${randomUUID()}`;
        const item = { type: "agentMessage", id: session.streamAgentId, text: "", startedAtMs: Date.now() };
        currentTurn?.items.push(item);
        this.emitClient("item/started", { threadId: sessionId, turnId, item });
      }
      const item = currentTurn?.items.find((entry) => entry.id === session.streamAgentId);
      if (item) item.text = `${String(item.text ?? "")}${text}`;
      this.emitClient("item/agentMessage/delta", { threadId: sessionId, turnId, itemId: session.streamAgentId, delta: text });
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      this.finishStreamingReasoning(session, turnId, currentTurn);
      this.finishStreamingAgent(session, turnId, currentTurn, false);
      const toolCallId = String(update.toolCallId ?? randomUUID());
      const existing = session.streamToolItems.get(toolCallId);
      const mapped = mapAcpToolCallToCodexItem(update, existing);
      session.streamToolItems.set(toolCallId, {
        ...mapped,
        _acpKind: update.kind ?? existing?._acpKind,
        _acpName: update.name ?? existing?._acpName,
        _acpTitle: update.title ?? existing?._acpTitle,
        _acpInput: update.rawInput ?? update.args ?? existing?._acpInput,
      });
      if (currentTurn) {
        const idx = currentTurn.items.findIndex((entry) => entry.id === mapped.id);
        if (idx >= 0) currentTurn.items[idx] = mapped;
        else currentTurn.items.push(mapped);
      }
      const eventMethod = mapped.status === "completed" || mapped.status === "failed" ? "item/completed" : "item/started";
      this.emitClient(eventMethod, { threadId: sessionId, turnId, item: mapped });
    }
  }

  private appendHistoryReplayUpdate(session: BridgeSession, kind: string, update: Record<string, unknown>): void {
    const ensureTurn = (): BridgeTurn => {
      let turn = session.turns.at(-1);
      if (!turn) {
        turn = { id: `acp-turn-${session.turns.length + 1}`, status: "completed", startedAt: session.updatedAt, items: [] };
        session.turns.push(turn);
      }
      return turn;
    };
    if (kind === "user_message_chunk") {
      const text = extractTextContent(update.content);
      if (!text) return;
      const last = session.turns.at(-1);
      const lastItem = last?.items.at(-1);
      if (last && last.items.length === 1 && lastItem?.type === "userMessage") {
        lastItem.content = [{ type: "text", text: `${extractTextContent(lastItem.content)}${text}` }];
      } else {
        session.turns.push({
          id: `acp-turn-${session.turns.length + 1}`,
          status: "completed",
          startedAt: session.updatedAt,
          items: [{ type: "userMessage", id: `acp-u-${session.turns.length + 1}`, content: [{ type: "text", text }] }],
        });
      }
      return;
    }
    if (kind === "agent_thought_chunk") {
      const text = extractTextContent(update.content);
      if (!text) return;
      const turn = ensureTurn();
      const lastItem = turn.items.at(-1);
      if (lastItem?.type === "reasoning") lastItem.text = `${String(lastItem.text ?? "")}${text}`;
      else turn.items.push({ type: "reasoning", id: `acp-r-${turn.items.length + 1}`, text });
      return;
    }
    if (kind === "agent_message_chunk") {
      const text = extractTextContent(update.content);
      if (!text) return;
      const turn = ensureTurn();
      const lastItem = turn.items.at(-1);
      if (lastItem?.type === "agentMessage") lastItem.text = `${String(lastItem.text ?? "")}${text}`;
      else turn.items.push({ type: "agentMessage", id: `acp-a-${turn.items.length + 1}`, text, phase: "final_answer" });
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      const turn = ensureTurn();
      const toolCallId = String(update.toolCallId ?? `acp-t-${turn.items.length + 1}`);
      const existing = turn.items.find((entry) => entry.id === toolCallId);
      const mapped = mapAcpToolCallToCodexItem(update, existing);
      if (existing) Object.assign(existing, mapped);
      else turn.items.push(mapped);
    }
  }

  private finishStreamingReasoning(session: BridgeSession, turnId?: string, turn?: BridgeTurn): void {
    if (!session.streamReasoningId) return;
    const id = session.streamReasoningId;
    session.streamReasoningId = undefined;
    const item = turn?.items.find((entry) => entry.id === id);
    if (item) this.emitClient("item/completed", { threadId: session.id, turnId, item });
  }

  private finishStreamingAgent(session: BridgeSession, turnId?: string, turn?: BridgeTurn, finalAnswer = false): void {
    if (!session.streamAgentId) return;
    const id = session.streamAgentId;
    session.streamAgentId = undefined;
    const item = turn?.items.find((entry) => entry.id === id);
    if (item) {
      if (finalAnswer) item.phase = "final_answer";
      this.emitClient("item/completed", { threadId: session.id, turnId, item });
    }
  }

  private async ensureSessionLoaded(sessionId: string): Promise<BridgeSession> {
    await this.ensureAcp();
    let session = this.sessions.get(sessionId);
    if (!session) {
      const listed = await this.requestAcp("session/list", {}, 30000) as { sessions?: Array<Record<string, unknown>> };
      const match = listed.sessions?.find((entry) => entry.sessionId === sessionId);
      if (!match) throw new Error("线程不存在");
      const cwd = typeof match.cwd === "string" ? match.cwd : process.cwd();
      session = this.getOrCreateSession(sessionId, {
        cwd,
        title: typeof match.title === "string" && match.title ? match.title : fallbackSessionTitle(this.provider, sessionId, cwd),
        updatedAt: isoToUnixSeconds(match.updatedAt),
        createdAt: isoToUnixSeconds(match.updatedAt),
      });
    }
    if (!session.loaded) {
      session.loading = true;
      if (this.supportsLoadSession) session.turns = [];
      try {
        const rpcMethod = this.supportsLoadSession ? "session/load" : this.supportsResumeSession ? "session/resume" : null;
        if (rpcMethod) {
          const result = await this.requestAcp(rpcMethod, {
            sessionId: session.id,
            cwd: session.cwd,
            mcpServers: [],
          }, 60000) as Record<string, unknown>;
          this.ingestSessionMetadata(result);
          const models = result.models && typeof result.models === "object" ? result.models as Record<string, unknown> : undefined;
          const modes = result.modes && typeof result.modes === "object" ? result.modes as Record<string, unknown> : undefined;
          const cfg = parseAcpConfigOptions(result.configOptions);
          if (typeof models?.currentModelId === "string") session.model = models.currentModelId;
          else if (cfg.currentModelId) session.model = cfg.currentModelId;
          if (cfg.defaultEffort) session.effort = cfg.defaultEffort;
          if (typeof modes?.currentModeId === "string") {
            session.modeId = modes.currentModeId;
            const mapped = mapAcpModeToSandboxAndApproval(session.modeId);
            session.sandbox = mapped.sandbox;
            session.approvalPolicy = mapped.approvalPolicy;
          }
        }
        session.loaded = true;
      } finally {
        session.loading = false;
      }
    }
    return session;
  }

  private async buildAcpPromptBlocks(input: unknown): Promise<Array<Record<string, unknown>>> {
    const blocks: Array<Record<string, unknown>> = [];
    const items = Array.isArray(input) ? input : [];
    for (const raw of items) {
      if (!raw || typeof raw !== "object") continue;
      const entry = raw as Record<string, unknown>;
      if (entry.type === "text" && typeof entry.text === "string" && entry.text) {
        blocks.push({ type: "text", text: entry.text });
      } else if (entry.type === "localImage" && typeof entry.path === "string") {
        if (this.supportsImages) {
          try {
            const data = (await readFile(entry.path)).toString("base64");
            const ext = path.extname(entry.path).toLowerCase();
            blocks.push({ type: "image", mimeType: IMAGE_MIMES[ext] ?? "image/png", data });
          } catch {
            blocks.push({ type: "text", text: `[无法读取图片附件: ${entry.path}]` });
          }
        } else {
          blocks.push({ type: "text", text: `图片文件路径: ${entry.path}` });
        }
      } else if (entry.type === "localAudio" && typeof entry.path === "string") {
        if (this.supportsAudio) {
          try {
            const data = (await readFile(entry.path)).toString("base64");
            const ext = path.extname(entry.path).toLowerCase();
            blocks.push({ type: "audio", mimeType: AUDIO_MIMES[ext] ?? "audio/mpeg", data });
          } catch {
            blocks.push({ type: "text", text: `[无法读取音频附件: ${entry.path}]` });
          }
        } else {
          blocks.push({ type: "text", text: `音频文件路径: ${entry.path}` });
        }
      } else if (entry.type === "mention" && typeof entry.path === "string") {
        blocks.push({ type: "text", text: `附加文件参考: ${entry.path}` });
      }
    }
    if (!blocks.length) blocks.push({ type: "text", text: "" });
    return blocks;
  }

  async handleClientLine(line: string): Promise<void> {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return;
    }
    if (message.id !== undefined && ("result" in message || "error" in message)) {
      const numericId = typeof message.id === "number" ? message.id : Number(message.id);
      const waiter = this.clientWaiters.get(numericId);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      this.clientWaiters.delete(numericId);
      if (message.error) waiter.reject(new Error(message.error.message ?? "Client rejected request"));
      else waiter.resolve(message.result);
      return;
    }
    if (!message.method) return;
    if (message.id === undefined) return;
    try {
      const result = await this.handleRpc(message.method, message.params ?? {});
      this.options.writeClient({ id: message.id, result: result ?? {} });
    } catch (error) {
      const msg = error instanceof Error ? error.message : `${this.providerLabel} 请求失败`;
      this.options.writeClient({ id: message.id, error: { code: -32000, message: msg } });
    }
  }

  private async handleRpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    await this.loadMeta();

    if (method === "initialize") {
      await this.ensureAcp();
      const slug = this.provider === "dsh" ? "dsh-acp" : "antigravity-acp";
      return {
        userAgent: `${slug}/${this.agentVersion}`,
        version: this.agentVersion,
        agentName: this.agentName,
      };
    }

    if (method === "account/read") {
      await this.ensureAcp();
      return {
        account: { type: this.provider },
        requiresOpenaiAuth: false,
      };
    }

    if (method === "model/list") {
      await this.ensureAcp();
      if (!this.availableModels.length) {
        await this.discoverConfigModels();
      }
      const modalities: Array<"text" | "image" | "audio"> = ["text"];
      if (this.supportsImages) modalities.push("image");
      if (this.supportsAudio) modalities.push("audio");
      const defaultDescription = this.provider === "dsh" ? "DeepSeek Harness 模型" : "Google Antigravity 模型";
      const data = this.availableModels.map((entry, idx) => ({
        id: entry.modelId,
        model: entry.modelId,
        displayName: entry.name,
        description: entry.description ?? defaultDescription,
        isDefault: entry.modelId === this.defaultModelId || (idx === 0 && !this.availableModels.some((m) => m.modelId === this.defaultModelId)),
        inputModalities: modalities,
        supportedReasoningEfforts: this.supportedEfforts,
        ...(this.defaultEffort ? { defaultReasoningEffort: this.defaultEffort } : {}),
        serviceTiers: [],
      }));
      return { data, nextCursor: null };
    }

    if (method === "thread/list") {
      await this.ensureAcp();
      const cwdFilter = typeof params.cwd === "string" && params.cwd ? params.cwd : undefined;
      const result = await this.requestAcp("session/list", cwdFilter ? { cwd: cwdFilter } : {}, 30000) as { sessions?: Array<Record<string, unknown>> };
      const remoteList = Array.isArray(result.sessions) ? result.sessions : [];
      const archivedSet = new Set(this.meta.archived);
      const wantArchived = params.archived === true;
      const search = typeof params.searchTerm === "string" ? params.searchTerm.trim().toLowerCase() : "";
      const seen = new Set<string>();
      const summaries: Array<Record<string, unknown>> = [];
      const baseTime = Math.floor(Date.now() / 1000);

      for (let i = 0; i < remoteList.length; i++) {
        const item = remoteList[i]!;
        const id = typeof item.sessionId === "string" ? item.sessionId : "";
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const cwd = typeof item.cwd === "string" ? item.cwd : process.cwd();
        const session = this.getOrCreateSession(id, {
          cwd,
          title: typeof item.title === "string" && item.title ? item.title : fallbackSessionTitle(this.provider, id, cwd),
          updatedAt: isoToUnixSeconds(item.updatedAt, baseTime - i),
        });
        if (archivedSet.has(id) !== wantArchived) continue;
        const summary = this.sessionSummaryRaw(session, false);
        if (search && !String(summary.name ?? "").toLowerCase().includes(search)) continue;
        summaries.push(summary);
      }

      for (const session of this.sessions.values()) {
        if (seen.has(session.id)) continue;
        if (cwdFilter && session.cwd.toLowerCase() !== cwdFilter.toLowerCase()) continue;
        if (archivedSet.has(session.id) !== wantArchived) continue;
        const summary = this.sessionSummaryRaw(session, false);
        if (search && !String(summary.name ?? "").toLowerCase().includes(search)) continue;
        summaries.push(summary);
      }

      summaries.sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0));
      return { data: summaries, nextCursor: null };
    }

    if (method === "thread/start") {
      await this.ensureAcp();
      const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : process.cwd();
      const requestedModel = typeof params.model === "string" && params.model ? params.model : undefined;
      const sandbox = typeof params.sandbox === "string" ? params.sandbox : "workspace-write";
      const approvalPolicy = typeof params.approvalPolicy === "string" ? params.approvalPolicy : "on-request";
      const result = await this.requestAcp("session/new", { cwd, mcpServers: [] }, 30000) as Record<string, unknown>;
      this.ingestSessionMetadata(result);
      const sessionId = String(result.sessionId ?? "");
      if (!sessionId) throw new Error(`${this.providerLabel} 未返回会话 ID`);

      const models = result.models && typeof result.models === "object" ? result.models as Record<string, unknown> : undefined;
      const parsedCfg = parseAcpConfigOptions(result.configOptions);
      let activeModel = typeof models?.currentModelId === "string"
        ? models.currentModelId
        : parsedCfg.currentModelId ?? this.defaultModelId;
      if (requestedModel && requestedModel !== activeModel) {
        await this.applyModel(sessionId, requestedModel);
        activeModel = requestedModel;
      }
      const modeId = mapPermissionsToAcpMode(sandbox, approvalPolicy);
      if (modeId !== "default") {
        await this.requestAcp("session/set_mode", { sessionId, modeId }, 15000).catch(() => {});
      }

      const session = this.getOrCreateSession(sessionId, {
        cwd,
        title: `新 ${this.providerLabel} 会话`,
        model: activeModel,
        effort: parsedCfg.defaultEffort ?? this.defaultEffort,
        modeId,
        sandbox,
        approvalPolicy,
        loaded: true,
      });
      return {
        thread: this.sessionSummaryRaw(session, true),
        ...this.runtimeSettingsPayload(session),
      };
    }

    if (method === "thread/read") {
      const threadId = String(params.threadId ?? "");
      const includeTurns = params.includeTurns === true;
      if (!includeTurns) {
        const existing = this.sessions.get(threadId);
        if (existing) return { thread: this.sessionSummaryRaw(existing, false) };
        await this.ensureAcp();
        const listed = await this.requestAcp("session/list", {}, 30000) as { sessions?: Array<Record<string, unknown>> };
        const match = listed.sessions?.find((entry) => entry.sessionId === threadId);
        if (!match) throw new Error("线程不存在");
        const cwd = typeof match.cwd === "string" ? match.cwd : process.cwd();
        const session = this.getOrCreateSession(threadId, {
          cwd,
          title: typeof match.title === "string" && match.title ? match.title : fallbackSessionTitle(this.provider, threadId, cwd),
          updatedAt: isoToUnixSeconds(match.updatedAt),
        });
        return { thread: this.sessionSummaryRaw(session, false) };
      }
      const session = await this.ensureSessionLoaded(threadId);
      return { thread: this.sessionSummaryRaw(session, true) };
    }

    if (method === "thread/resume") {
      const threadId = String(params.threadId ?? "");
      const session = await this.ensureSessionLoaded(threadId);
      return {
        thread: this.sessionSummaryRaw(session, params.excludeTurns !== true),
        ...this.runtimeSettingsPayload(session),
      };
    }

    if (method === "thread/settings/update") {
      const threadId = String(params.threadId ?? "");
      const session = await this.ensureSessionLoaded(threadId);
      const rawPerms = typeof params.permissions === "string" ? params.permissions : undefined;
      if (rawPerms === ":workspace") session.sandbox = "workspace-write";
      else if (rawPerms === ":read-only") session.sandbox = "read-only";
      else if (rawPerms === ":danger-full-access") session.sandbox = "danger-full-access";
      if (typeof params.approvalPolicy === "string") session.approvalPolicy = params.approvalPolicy;
      const modeId = mapPermissionsToAcpMode(session.sandbox, session.approvalPolicy);
      if (modeId !== session.modeId) {
        await this.requestAcp("session/set_mode", { sessionId: threadId, modeId }, 15000).catch(() => {});
        session.modeId = modeId;
      }
      this.emitClient("thread/settings/updated", {
        threadId,
        threadSettings: this.runtimeSettingsPayload(session),
      });
      return {};
    }

    if (method === "thread/name/set") {
      const threadId = String(params.threadId ?? "");
      const name = typeof params.name === "string" ? params.name.trim() : "";
      if (!threadId || !name) throw new Error("标题不能为空");
      this.meta.titles[threadId] = name;
      await this.saveMeta();
      const session = this.sessions.get(threadId);
      if (session) session.title = name;
      this.emitClient("thread/name/updated", { threadId, threadName: name });
      return {};
    }

    if (method === "thread/archive") {
      const threadId = String(params.threadId ?? "");
      if (threadId && !this.meta.archived.includes(threadId)) {
        this.meta.archived.push(threadId);
        await this.saveMeta();
      }
      return {};
    }

    if (method === "thread/unarchive") {
      const threadId = String(params.threadId ?? "");
      this.meta.archived = this.meta.archived.filter((id) => id !== threadId);
      await this.saveMeta();
      return {};
    }

    if (method === "thread/fork") {
      if (!this.supportsForkSession) throw new Error(`${this.providerLabel} 当前版本不支持分支复制`);
      const threadId = String(params.threadId ?? "");
      const source = await this.ensureSessionLoaded(threadId);
      const result = await this.requestAcp("session/fork", {
        sessionId: threadId,
        cwd: typeof params.cwd === "string" && params.cwd ? params.cwd : source.cwd,
        mcpServers: [],
      }, 30000) as Record<string, unknown>;
      this.ingestSessionMetadata(result);
      const newId = String(result.sessionId ?? "");
      if (!newId) throw new Error(`${this.providerLabel} 未返回新分支 ID`);
      const forked = this.getOrCreateSession(newId, {
        cwd: source.cwd,
        title: `${source.title} (分支)`,
        model: source.model,
        effort: source.effort,
        modeId: source.modeId,
        sandbox: source.sandbox,
        approvalPolicy: source.approvalPolicy,
        loaded: false,
      });
      return {
        thread: this.sessionSummaryRaw(forked, false),
        ...this.runtimeSettingsPayload(forked),
      };
    }

    if (method === "turn/start") {
      const threadId = String(params.threadId ?? "");
      const session = await this.ensureSessionLoaded(threadId);
      if (session.activeTurnId) throw new Error("当前会话已有正在运行的任务");

      const requestedModel = typeof params.model === "string" && params.model ? params.model : undefined;
      if (requestedModel && requestedModel !== session.model) {
        await this.applyModel(threadId, requestedModel);
        session.model = requestedModel;
      }
      const requestedEffort = typeof params.effort === "string" && params.effort ? params.effort : undefined;
      if (requestedEffort && requestedEffort !== session.effort) {
        await this.applyEffort(threadId, requestedEffort);
        session.effort = requestedEffort;
      }
      const collab = params.collaborationMode && typeof params.collaborationMode === "object"
        ? params.collaborationMode as Record<string, unknown>
        : undefined;
      const collabMode = typeof collab?.mode === "string" ? collab.mode : undefined;
      const targetMode = mapPermissionsToAcpMode(session.sandbox, session.approvalPolicy, collabMode);
      if (targetMode !== session.modeId) {
        await this.requestAcp("session/set_mode", { sessionId: threadId, modeId: targetMode }, 15000).catch(() => {});
        session.modeId = targetMode;
      }

      const turnId = `acp-turn-${randomUUID()}`;
      const promptBlocks = await this.buildAcpPromptBlocks(params.input);
      const userText = promptBlocks
        .filter((block) => block.type === "text" && typeof block.text === "string")
        .map((block) => String(block.text))
        .join("\n");
      const userItem = {
        type: "userMessage",
        id: `acp-user-${randomUUID()}`,
        content: [{ type: "text", text: userText }],
        startedAtMs: Date.now(),
      };
      const turn: BridgeTurn = {
        id: turnId,
        status: "inProgress",
        startedAt: Math.floor(Date.now() / 1000),
        items: [userItem],
      };
      session.turns.push(turn);
      session.activeTurnId = turnId;
      session.updatedAt = turn.startedAt;
      session.streamReasoningId = undefined;
      session.streamAgentId = undefined;
      session.streamToolItems.clear();

      this.emitClient("turn/started", { threadId, turnId, turn: { id: turnId, status: "inProgress" } });
      this.emitClient("item/started", { threadId, turnId, item: userItem });
      this.emitClient("item/completed", { threadId, turnId, item: userItem });

      void this.runAcpPrompt(session, turn, promptBlocks);
      return { turn: { id: turnId, status: "inProgress" } };
    }

    if (method === "turn/interrupt") {
      const threadId = String(params.threadId ?? "");
      this.notifyAcp("session/cancel", { sessionId: threadId });
      return {};
    }

    if (method === "account/rateLimits/read") {
      return { ordinaryUsageAllowed: null, rateLimitsByLimitId: {} };
    }

    if (method === "skills/list") {
      return {
        data: [
          {
            skills: this.availableCommands.map((cmd) => ({
              name: cmd.name,
              description: cmd.description ?? "",
              enabled: true,
            })),
          },
        ],
      };
    }

    if (method === "mcpServerStatus/list") return { data: [], nextCursor: null };
    if (method === "plugin/installed") return { marketplaces: [] };
    if (method === "hooks/list") return { data: [] };

    throw new Error(`${this.providerLabel} 暂不支持操作: ${method}`);
  }

  private async runAcpPrompt(
    session: BridgeSession,
    turn: BridgeTurn,
    promptBlocks: Array<Record<string, unknown>>,
  ): Promise<void> {
    try {
      const result = await this.requestAcp("session/prompt", {
        sessionId: session.id,
        prompt: promptBlocks,
      }, 30 * 60_000) as Record<string, unknown>;
      this.finishStreamingReasoning(session, turn.id, turn);
      this.finishStreamingAgent(session, turn.id, turn, true);
      const stopReason = typeof result?.stopReason === "string" ? result.stopReason : "end_turn";
      const terminal = stopReason === "cancelled" ? "interrupted" : "completed";
      turn.status = terminal;
      session.activeTurnId = undefined;
      session.updatedAt = Math.floor(Date.now() / 1000);
      this.emitClient("turn/completed", {
        threadId: session.id,
        turnId: turn.id,
        turn: { id: turn.id, status: terminal },
      });
    } catch (error) {
      this.finishStreamingReasoning(session, turn.id, turn);
      this.finishStreamingAgent(session, turn.id, turn, false);
      const message = error instanceof Error ? error.message : `${this.providerLabel} 执行失败`;
      turn.status = "failed";
      turn.error = { message };
      session.activeTurnId = undefined;
      session.updatedAt = Math.floor(Date.now() / 1000);
      this.emitClient("turn/completed", {
        threadId: session.id,
        turnId: turn.id,
        turn: { id: turn.id, status: "failed", error: { message } },
      });
    }
  }
}

export function startStdioBridge(argv = process.argv.slice(2)): void {
  const providerIdx = argv.indexOf("--provider");
  const providerArg = providerIdx >= 0 ? argv[providerIdx + 1] : undefined;
  const provider: AcpProvider =
    providerArg === "dsh" || process.env.CODEX_ACP_PROVIDER === "dsh" ? "dsh" : "antigravity";

  const bridge = new AgyAcpBridge({
    provider,
    writeClient(message) {
      process.stdout.write(JSON.stringify(message) + "\n");
    },
  });
  const reader = new CodexJsonlReader((line) => {
    void bridge.handleClientLine(line);
  }, () => {});
  process.stdin.on("data", (chunk: Buffer) => reader.write(chunk));
  const shutdown = () => {
    void bridge.stop().finally(() => process.exit(0));
  };
  process.stdin.once("end", shutdown);
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startStdioBridge();
}
