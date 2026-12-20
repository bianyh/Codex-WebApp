import type { RuntimeState } from "./runtimeLink.js";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdir, realpath, stat } from "node:fs/promises";
import { z } from "zod";
import { config } from "./config.js";
import { CodexProcess, notifyListeners, summaryFromRaw } from "./codex.js";
import type { CodexProfile, DeviceLogin, ProfileStatus, ThreadSnapshot, ThreadSummary, ConsoleEvent } from "./types.js";
import type { ThreadForkInput } from "./threadFork.js";
import { withConversationTranscript, type ContinuationInput } from "./profileContinuation.js";
import { permissionsFromRuntime } from "./permissions.js";
import { isWindows, sameHostPath } from "./platform.js";
import { resolveServerDirectory } from "./serverDirectory.js";

const cursorSchema = z.object({
  api: z.string().nullable(),
  official: z.string().nullable(),
  antigravity: z.string().nullable().optional(),
  dsh: z.string().nullable().optional(),
});
type ProfileCursor = z.infer<typeof cursorSchema>;

function decodeCursor(value?: string): Partial<ProfileCursor> {
  if (!value) return {};
  if (!value.startsWith("profiles:")) return { api: value, official: null, antigravity: null, dsh: null };
  const raw = Buffer.from(value.slice("profiles:".length), "base64url").toString("utf8");
  return cursorSchema.parse(JSON.parse(raw));
}

function acpBridgeLaunch(provider: "antigravity" | "dsh"): { command: string; args: string[] } {
  const selfPath = fileURLToPath(import.meta.url);
  const ext = path.extname(selfPath);
  const bridgePath = path.join(path.dirname(selfPath), `agyBridge${ext}`);
  if (ext === ".ts") {
    const req = createRequire(import.meta.url);
    const tsxUrl = pathToFileURL(req.resolve("tsx")).href;
    return { command: process.execPath, args: ["--import", tsxUrl, bridgePath, "--provider", provider] };
  }
  return { command: process.execPath, args: [bridgePath, "--provider", provider] };
}

export function officialCodexEnvironment(base: NodeJS.ProcessEnv, home: string, proxyUrl: string): NodeJS.ProcessEnv {
  const environment = { ...base };
  for (const name of Object.keys(environment)) {
    if (/^(OPENAI_|CODEX_(?:API_KEY|BASE_URL|SQLITE_HOME|THREAD_ID|SESSION_ID|OFFICIAL_|HOME|AUTH_|LOG_DIR)|CHATGPT_)/i.test(name)) delete environment[name];
  }
  const proxy = proxyUrl.trim();
  // Never inherit bypass rules (including '*') from the API instance.
  const local = "localhost,127.0.0.1,::1";
  return {
    ...environment, CODEX_HOME: path.resolve(home),
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy,
    http_proxy: proxy, https_proxy: proxy, all_proxy: proxy,
    NO_PROXY: local, no_proxy: local,
  };
}

export async function prepareOfficialHome(home: string, apiHome: string, proxy: string): Promise<void> {
  if (!URL.canParse(proxy) || !["http:", "https:"].includes(new URL(proxy).protocol)) {
    throw new Error("请配置官方账号的 HTTP 代理");
  }
  if (!path.isAbsolute(home)) throw new Error("官方 Codex 目录必须使用绝对路径");
  await mkdir(home, { recursive: true, mode: 0o700 });
  const canonical = await realpath(home);
  const info = await stat(canonical);
  const resolvedApiHome = await realpath(apiHome).catch(() => path.resolve(apiHome));
  if (sameHostPath(canonical, resolvedApiHome) || !info.isDirectory() || (!isWindows && (info.mode & 0o077))) {
    throw new Error("官方 Codex 需要独立的私有目录（权限 0700）");
  }
}

export class CodexProfiles {
  readonly api: CodexProcess;
  readonly official: CodexProcess;
  readonly antigravity: CodexProcess;
  readonly dsh: CodexProcess;
  readonly configured: boolean;
  readonly antigravityConfigured: boolean;
  readonly dshConfigured: boolean;
  private readonly owners = new Map<string, CodexProfile>();
  private readonly metadata = new Map<string, Promise<ThreadSummary>>();
  private readonly listeners = new Set<(event: ConsoleEvent) => void>();
  private loginId?: string;
  private startingLogin = false;
  private loginExpiry?: NodeJS.Timeout;

  constructor(processes: { api?: CodexProcess; official?: CodexProcess; antigravity?: CodexProcess; dsh?: CodexProcess; restore?: (profile: CodexProfile, state: RuntimeState) => void } = {}) {
    const { officialCodexHome: home, officialProxyUrl: proxy } = config;
    const apiEnv = { ...process.env };
    delete apiEnv.CODEX_OFFICIAL_PROXY_URL;
    delete apiEnv.CODEX_OFFICIAL_HOME;
    delete apiEnv.CODEX_CONSOLE_RUNTIME_DIR;
    this.configured = Boolean(proxy.trim() || processes.official);
    this.antigravityConfigured = Boolean(processes.antigravity || (!processes.api && !processes.official && !processes.dsh && config.agyEnabled));
    this.dshConfigured = Boolean(processes.dsh || (!processes.api && !processes.official && !processes.antigravity && config.dshEnabled));
    const remote = (profile: CodexProfile) => processes.restore ? {
      remote: profile,
      restored: (state: RuntimeState) => {
        const ids = [...state.loaded, ...state.active.map(([id]) => id), ...state.queues.map(q => q.thread.id), ...state.compacting];
        for (const [, pending] of state.pending) if (pending.threadId) ids.push(pending.threadId);
        for (const id of ids) this.owners.set(id, profile);
        if (profile === "official") {
          this.endLogin();
          if (state.login) {
            this.loginId = state.login.id;
            this.loginExpiry = setTimeout(() => this.endLogin(), Math.max(0, state.login.expires - Date.now()));
            this.loginExpiry.unref();
          }
        }
        processes.restore?.(profile, state);
      },
    } : {};
    this.api = processes.api ?? new CodexProcess({ ...remote("api"), environment: apiEnv });
    this.official = processes.official ?? new CodexProcess({
      ...remote("official"),
      environment: officialCodexEnvironment(apiEnv, home, proxy),
      prepare: () => prepareOfficialHome(home, apiEnv.CODEX_HOME || path.join(os.homedir(), ".codex"), proxy),
      args: ["-c", 'model_provider="openai"', "-c", 'forced_login_method="chatgpt"', "-c", 'cli_auth_credentials_store="file"'],
      quiet: true,
    });
    const agyLaunch = acpBridgeLaunch("antigravity");
    this.antigravity = processes.antigravity ?? new CodexProcess({
      ...remote("antigravity"),
      command: agyLaunch.command,
      args: agyLaunch.args,
      rawArgs: true,
      environment: { ...apiEnv, CODEX_ACP_PROVIDER: "antigravity", CODEX_AGY_COMMAND: config.agyCommand, CODEX_CONSOLE_DATA_DIR: config.dataDir },
      quiet: true,
    });
    const dshLaunch = acpBridgeLaunch("dsh");
    this.dsh = processes.dsh ?? new CodexProcess({
      ...remote("dsh"),
      command: dshLaunch.command,
      args: dshLaunch.args,
      rawArgs: true,
      environment: { ...apiEnv, CODEX_ACP_PROVIDER: "dsh", CODEX_DSH_COMMAND: config.dshCommand, CODEX_CONSOLE_DATA_DIR: config.dataDir },
      quiet: true,
    });
    this.forwardEvents(this.api, "api");
    this.forwardEvents(this.official, "official");
    this.forwardEvents(this.antigravity, "antigravity");
    this.forwardEvents(this.dsh, "dsh");
  }

  get version() { return this.api.version; }
  get capabilities() { return this.api.capabilities; }
  get pids() { return [this.api.pid, this.official.pid, this.antigravity.pid, this.dsh.pid]; }
  get loginPending() { return this.startingLogin || Boolean(this.loginId); }

  private remember(thread: ThreadSummary, profile: CodexProfile): ThreadSummary {
    const known = this.owners.get(thread.id);
    if (!thread.id || (known && known !== profile)) throw new Error("线程归属冲突，请检查两个 Codex 目录");
    this.owners.set(thread.id, profile);
    return { ...thread, profile };
  }

  profileForThread(id: string): CodexProfile {
    const profile = this.owners.get(id);
    if (!profile) throw new Error("请先打开线程");
    return profile;
  }

  forThread(id: string) { return this[this.profileForThread(id)]; }

  private forwardEvents(server: CodexProcess, profile: CodexProfile): void {
    server.onEvent((event) => {
      const { sourceMethod: method, threadId } = event;
      if (profile === "official" && method === "server/exit") this.endLogin();
      // Account RPCs may contain account identifiers, quota information and
      // login errors. Only emit a signal to re-read the filtered account state.
      if (method.startsWith("account/")) {
        if (profile !== "official" || !["account/login/completed", "account/updated"].includes(method)) return;
        const completed = method === "account/login/completed";
        if (completed && event.event.loginId !== this.loginId) return;
        if (completed) this.endLogin();
        event = { ...event, sourceMethod: "profile/changed", event: { failed: completed && event.event.success !== true } };
      }
      if (threadId) {
        const known = this.owners.get(threadId);
        if (known && known !== profile) return;
        this.owners.set(threadId, profile);
      }
      notifyListeners(this.listeners, { ...event, profile });
    });
  }

  onEvent(listener: (event: ConsoleEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start() {
    await Promise.all([
      this.api.start(),
      this.configured ? this.official.start() : undefined,
      this.antigravityConfigured ? this.antigravity.start().catch(() => undefined) : undefined,
      this.dshConfigured ? this.dsh.start().catch(() => undefined) : undefined,
    ]);
  }

  async stop() {
    this.endLogin();
    await Promise.all([this.api.stop(), this.official.stop(), this.antigravity.stop(), this.dsh.stop()]);
  }

  async status(profile: CodexProfile): Promise<ProfileStatus> {
    const unavailable = { available: false, signedIn: false };
    if (profile === "official" && !this.configured) return unavailable;
    if (profile === "antigravity" && !this.antigravityConfigured) return unavailable;
    if (profile === "dsh" && !this.dshConfigured) return unavailable;
    try {
      const result = await this[profile].request("account/read", { refreshToken: false }, 8000) as {
        account?: { type?: string } | null; requiresOpenaiAuth?: boolean;
      };
      const signedIn = profile === "official"
        ? result.account?.type === "chatgpt"
        : profile === "antigravity" || profile === "dsh"
          ? result.account?.type === profile
          : Boolean(result.account || result.requiresOpenaiAuth === false);
      return { available: true, signedIn };
    } catch { return unavailable; }
  }

  private endLogin() {
    clearTimeout(this.loginExpiry);
    this.loginId = undefined;
  }

  async startLogin(): Promise<DeviceLogin> {
    if (!this.configured || this.startingLogin) throw new Error("无法开始登录");
    this.startingLogin = true;
    try {
      const account = await this.status("official");
      if (!account.available || account.signedIn) throw new Error("当前状态不允许登录");
      if (this.loginId) {
        const loginId = this.loginId;
        this.endLogin();
        await this.official.request("account/login/cancel", { loginId }, 5000);
      }
      const data = await this.official.request("account/login/start", { type: "chatgptDeviceCode" }, 30000);
      const login = z.object({
        type: z.literal("chatgptDeviceCode"), verificationUrl: z.string().url(),
        userCode: z.string().min(1).max(64), loginId: z.string().min(1),
      }).parse(data);
      const url = new URL(login.verificationUrl);
      if (url.origin !== "https://auth.openai.com" || url.username || url.password || url.search || url.hash) {
        throw new Error("无效的官方验证地址");
      }
      this.loginId = login.loginId;
      this.loginExpiry = setTimeout(() => this.endLogin(), 15 * 60_000);
      this.loginExpiry.unref();
      return { verificationUrl: url.href, userCode: login.userCode };
    } finally { this.startingLogin = false; }
  }

  async requireLogin(profile: CodexProfile) {
    if (profile === "official" && !(await this.status(profile)).signedIn) {
      throw new Error("请先在设置中登录官方 Codex 账号");
    }
    if (profile === "antigravity" && !(await this.status(profile)).signedIn) {
      throw new Error("Antigravity (agy) 未就绪，请先在终端运行 agy login 登录");
    }
    if (profile === "dsh" && !(await this.status(profile)).signedIn) {
      throw new Error("DeepSeek Harness (dsh) 未就绪，请确认本机已安装并登录 DSH");
    }
  }

  async listThreadPage(input: Parameters<CodexProcess["listThreadPage"]>[0], options: { useStateDbOnly?: boolean } = {}) {
    const cursors = decodeCursor(input.cursor);
    const load = async (profile: CodexProfile) => {
      const cursor = cursors[profile];
      if (
        cursor === null ||
        (profile === "official" && !this.configured) ||
        (profile === "antigravity" && !this.antigravityConfigured) ||
        (profile === "dsh" && !this.dshConfigured)
      ) return null;
      const page = await this[profile].listThreadPage({ ...input, cursor }, options);
      return { threads: page.threads.map((thread) => this.remember(thread, profile)), nextCursor: page.nextCursor };
    };
    const [a, b, c, d] = await Promise.allSettled([load("api"), load("official"), load("antigravity"), load("dsh")]);
    const api = a.status === "fulfilled" ? a.value : null;
    const official = b.status === "fulfilled" ? b.value : null;
    const antigravity = c.status === "fulfilled" ? c.value : null;
    const dsh = d.status === "fulfilled" ? d.value : null;
    if (!api && !official && !antigravity && !dsh) {
      if (a.status === "rejected") throw a.reason;
      if (b.status === "rejected") throw b.reason;
      if (c.status === "rejected") throw c.reason;
      if (d.status === "rejected") throw d.reason;
    }
    const threads = [...api?.threads ?? [], ...official?.threads ?? [], ...antigravity?.threads ?? [], ...dsh?.threads ?? []]
      .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
    const next = {
      api: api?.nextCursor ?? null,
      official: official?.nextCursor ?? null,
      antigravity: antigravity?.nextCursor ?? null,
      dsh: dsh?.nextCursor ?? null,
    };
    const nextCursor = next.api || next.official || next.antigravity || next.dsh
      ? "profiles:" + Buffer.from(JSON.stringify(next)).toString("base64url")
      : null;
    return { threads, nextCursor };
  }

  // History, goal and runtime requests can arrive together before the sidebar
  // index. Discover the owner once with a read-only query, never a resume.
  async readSummary(id: string): Promise<ThreadSummary> {
    const pending = this.metadata.get(id);
    if (pending) return pending;
    const read = async (profile: CodexProfile) => {
      const raw = await this[profile].request("thread/read", { threadId: id, includeTurns: false }) as { thread: unknown };
      const thread = summaryFromRaw(raw.thread);
      if (thread.id !== id) throw new Error("线程不存在");
      return this.remember(thread, profile);
    };
    const known = this.owners.get(id);
    const result = known ? read(known) : (async () => {
      const candidates: CodexProfile[] = ["api"];
      if (this.configured) candidates.push("official");
      if (this.antigravityConfigured) candidates.push("antigravity");
      if (this.dshConfigured) candidates.push("dsh");
      let firstError: unknown;
      for (const candidate of candidates) {
        try {
          return await read(candidate);
        } catch (error) {
          if (firstError === undefined) firstError = error;
          else if (!/not found|no rollout|does not exist|线程不存在/i.test(String(error))) throw error;
        }
      }
      throw firstError;
    })();
    this.metadata.set(id, result);
    try { return await result; } finally { this.metadata.delete(id); }
  }

  async resolve(id: string) {
    if (!this.owners.has(id)) await this.readSummary(id);
    return this.forThread(id);
  }

  private snapshot(value: ThreadSnapshot, profile: CodexProfile) {
    value.thread = this.remember(value.thread, profile);
    return value;
  }

  async readPreview(id: string) {
    const server = await this.resolve(id);
    return this.snapshot(await server.readPreview(id), this.profileForThread(id));
  }

  async readThread(id: string) {
    const server = await this.resolve(id);
    return this.snapshot(await server.readThread(id), this.profileForThread(id));
  }

  async startThread({ profile = "api", ...input }: Parameters<CodexProcess["startThread"]>[0] & { profile?: CodexProfile }) {
    await this.requireLogin(profile);
    return this.snapshot(await this[profile].startThread(input), profile);
  }

  async resumeThread(id: string) {
    const server = await this.resolve(id);
    return this.snapshot(await server.resumeThread(id), this.profileForThread(id));
  }

  async forkThread(id: string, input: ThreadForkInput) {
    const server = await this.resolve(id);
    return this.snapshot(await server.forkThread(id, input), this.profileForThread(id));
  }

  async continueThread(id: string, { profile, model, recentTurns }: ContinuationInput) {
    const source = await this.readSummary(id);
    if (source.profile === "antigravity" || source.profile === "dsh") {
      throw new Error("该引擎会话暂不支持跨账号续聊，请直接新建会话");
    }
    if (source.profile === profile) throw new Error("请选择另一个账号");
    const owner = this.forThread(id);
    if (owner.activeTurnId(id) || owner.getPendingRequests(id).length) throw new Error("请先完成当前任务和待处理请求");
    if (!source.cwd) throw new Error("原会话未提供工作目录");
    const cwd = await resolveServerDirectory(source.cwd, config.codexCwd);
    await this.requireLogin(profile);
    const target = this[profile];
    const turns = await owner.conversationTurns(id, recentTurns);
    if (!turns.length) throw new Error("原会话没有可继续的问答");
    // After a restart thread/read may have no effective settings. Resume without replaying turns.
    let settings = owner.runtimeSettings(id) ?? source.runtimeSettings;
    if (!settings?.sandbox || !settings.approvalPolicy) {
      if (!await owner.tryTakeControl(id)) throw new Error("无法读取原会话权限，请先在其他 Codex 窗口释放会话");
      settings = owner.runtimeSettings(id);
    }
    const { sandbox, approvalPolicy } = permissionsFromRuntime(settings);
    if (!sandbox || !approvalPolicy) throw new Error("无法继承原会话权限，请先在会话权限中确认沙箱和审批策略");
    const result = await withConversationTranscript(config.dataDir, cwd, turns, owner.version, (transcript) =>
      target.forkFromTranscript(transcript, cwd, model, { sandbox, approvalPolicy }));
    if (result.thread.id === id || !result.items.length) throw new Error("目标账号未能恢复问答，原会话仍保留");
    return this.snapshot(result, profile);
  }

  async rollbackLastTurn(id: string) {
    const profile = this.profileForThread(id);
    await this.requireLogin(profile);
    return this.snapshot(await this[profile].rollbackLastTurn(id), profile);
  }

  async respond(threadId: string, requestId: string | number, response: unknown) {
    const server = this.forThread(threadId);
    if (!server.getPendingRequests(threadId).some((entry) => entry.id === requestId)) throw new Error("当前线程没有这项待处理请求");
    await server.respond(requestId, response);
  }
}
