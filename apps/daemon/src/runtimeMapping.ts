import type { RuntimeSettings, TimelineItem, TokenUsage, StatusSection, Quota } from "./types.js";

export const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const str = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
const num = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const rows = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.map(record) : [];

export function timestampToIso(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const milliseconds = typeof value === "number" && value < 10_000_000_000 ? value * 1000 : value;
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** New items carry milliseconds; legacy producers use createdAt/timestamp. */
export function itemStartedAtFromRaw(raw: unknown): string | undefined {
  const value = record(raw);
  if (typeof value.startedAtMs === "number" && Number.isFinite(value.startedAtMs)) {
    const date = new Date(value.startedAtMs);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return timestampToIso(value.createdAt) ?? timestampToIso(value.timestamp);
}

export function hiddenAgentMessageNotice(raw: unknown): string | undefined {
  const item = record(raw);
  if (item.type !== "agentMessage") return undefined;
  const mode = record(record(item.moderation).display).mode;
  return mode === "hide" || mode === "block" ? "Codex 未公开显示这条回复。" : undefined;
}

export function runtimeSettingsFromRaw(raw: unknown): RuntimeSettings {
  const value = record(raw);
  const mode = record(value.collaborationMode).mode;
  const sandbox = record(value.sandboxPolicy ?? value.sandbox).type;
  return {
    model: str(value.model), modelProvider: str(value.modelProvider), effort: str(value.effort ?? value.reasoningEffort),
    serviceTier: str(value.serviceTier) ?? (value.serviceTier === null ? "default" : undefined),
    mode: mode === "plan" || mode === "default" ? mode : undefined,
    approvalPolicy: str(value.approvalPolicy) ?? str(record(value.approvalPolicy).type), sandbox: str(sandbox),
  };
}

export function mapTokenUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const usage = record(raw);
  const breakdown = (raw: unknown) => {
    const value = record(raw);
    return { input: num(value.inputTokens ?? value.input), output: num(value.outputTokens ?? value.output), total: num(value.totalTokens ?? value.total),
      ...(num(value.cachedInputTokens) !== undefined ? { cachedInput: num(value.cachedInputTokens) } : {}),
      ...(num(value.reasoningOutputTokens) !== undefined ? { reasoningOutput: num(value.reasoningOutputTokens) } : {}) };
  };
  return { ...breakdown(usage.total && typeof usage.total === "object" ? usage.total : usage),
    ...(Object.keys(record(usage.last)).length ? { last: breakdown(usage.last) } : {}),
    ...(num(usage.modelContextWindow) ? { modelContextWindow: num(usage.modelContextWindow) } : {}) };
}

function safeLink(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  try { const parsed = new URL(url); return ["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password ? parsed.href : undefined; } catch { return undefined; }
}

const imagePrefixes = ["png", "jpeg", "webp", "gif"].map((type) => `data:image/${type};base64,`);

// A saved local image is already served by the authenticated file endpoint.
// Avoid keeping a second multi-MiB copy in snapshots and WebSocket messages.
export function inlineImageResult(value: Record<string, unknown>): string | undefined {
  const path = str(value.savedPath ?? value.path);
  if (path && (path.startsWith("/") && !path.startsWith("//") || /^[A-Za-z]:[\\/]/.test(path)) && !path.includes("\0")) return undefined;
  const result = str(value.result);
  return result && result.length < 16 * 1024 * 1024 ? result : undefined;
}

function inlineImageData(result: string | undefined): string | undefined {
  if (!result) return undefined;
  const prefix = imagePrefixes.find((candidate) => result.startsWith(candidate));
  const start = prefix?.length ?? 0;
  const length = result.length - start;
  if (length < (prefix ? 2 : 80) || length % 4 === 1) return undefined;
  const padding = result.endsWith("==") ? 2 : result.endsWith("=") ? 1 : 0;
  if (padding && length % 4 !== 0) return undefined;
  // Repeated regexp groups can exhaust V8's stack on large image results.
  // Scan once with constant stack space, without copying or decoding the data.
  for (let i = start; i < result.length - padding; i++) {
    const c = result.charCodeAt(i);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47) continue;
    return undefined;
  }
  return prefix ? result : `data:image/png;base64,${result}`;
}

/** Only presentation fields cross the browser boundary; never forward raw arguments/config. */
export function structuredItem(raw: unknown): Partial<TimelineItem> | null {
  const value = record(raw);
  const durationMs = num(value.durationMs);
  if (value.type === "collabAgentToolCall" || value.type === "subAgentActivity") {
    const states = record(value.agentsStates);
    const ids = new Set([...(Array.isArray(value.receiverThreadIds) ? value.receiverThreadIds : []),
      value.agentThreadId, ...Object.keys(states)].filter((id): id is string => typeof id === "string" && !!id));
    const activity = value.type === "subAgentActivity" ? str(value.kind) : undefined;
    const status = activity === "started" || activity === "interacted" ? "running" : activity;
    return { kind: "agents", title: str(value.tool ?? value.kind) ?? "子智能体", text: str(value.prompt), status: status ?? str(value.status),
      agentThreads: [...ids].map(id => ({
        id, name: str(value.agentPath), status: str(record(states[id]).status) ?? status,
        message: str(record(states[id]).message), model: str(value.model), effort: str(value.reasoningEffort),
      })) };
  }
  if (value.type === "webSearch") {
    const action = record(value.action);
    const candidates = [...rows(value.results), ...(action.url ? [{ url: action.url }] : [])];
    return { kind: "search", title: "网络搜索", text: str(value.query ?? action.query ?? action.pattern), links: candidates.flatMap((result) => {
      const url = safeLink(result.url ?? result.link); return url ? [{ url, title: str(result.title) ?? url, snippet: str(result.snippet ?? result.description) }] : [];
    }) };
  }
  if (value.type === "imageView" || value.type === "imageGeneration") {
    const imageData = inlineImageData(inlineImageResult(value));
    return { kind: "image", title: value.type === "imageView" ? "查看图片" : "生成图片", path: str(value.savedPath ?? value.path), imageData,
      status: str(value.status), text: str(value.revisedPrompt) ?? str(record(value.failure).message) };
  }
  if (value.type === "enteredReviewMode" || value.type === "exitedReviewMode") return { kind: "review", title: value.type === "enteredReviewMode" ? "开始审查" : "审查结果", text: str(value.review) };
  if (value.type === "sleep") return { kind: "sleep", title: "等待", durationMs, text: durationMs === undefined ? undefined : `等待 ${(durationMs / 1000).toLocaleString()} 秒` };
  if (value.type === "contextCompaction") return { kind: "compaction", title: "上下文压缩", text: "Codex 正在整理上下文", status: str(value.status) };
  if (value.type === "hookPrompt") return { kind: "mcp", title: "Hook 上下文", text: rows(value.fragments).map((part) => str(part.text) ?? "").join("\n") };
  return null;
}

export function inventoryFromRaw(kind: "mcp" | "skills" | "plugins" | "hooks", raw: unknown): StatusSection {
  const value = record(raw);
  const groups = rows(value.data);
  let entries: StatusSection["entries"];
  if (kind === "mcp") entries = groups.map((server) => ({ id: String(server.name ?? ""), name: String(server.name ?? "MCP"), status: str(server.runtimeStatus) ?? str(server.authStatus), toolCount: Object.keys(record(server.tools)).length, ...(server.toolsError ? { description: "工具发现失败；请在本机检查 Codex 配置" } : {}) }));
  else if (kind === "plugins") entries = rows(value.marketplaces).flatMap((market) => rows(market.plugins).filter((plugin) => plugin.installed === true).map((plugin) => ({ id: String(plugin.id ?? ""), name: String(plugin.name ?? plugin.id ?? "Plugin"), status: plugin.enabled === true ? "enabled" : "disabled" })));
  else entries = groups.flatMap((group) => rows(group[kind]).map((entry) => ({ id: String(entry.path ?? entry.key ?? entry.name ?? ""), name: String(entry.name ?? entry.eventName ?? entry.key ?? kind), status: entry.enabled === false ? "disabled" : str(entry.trustStatus) ?? "enabled", path: str(entry.path ?? entry.sourcePath), description: kind === "skills" ? str(entry.shortDescription ?? entry.description) : str(entry.handlerType) })));
  // Errors may contain credentials/command lines; present only a count, not raw payloads.
  const problems = groups.reduce((count, group) => count + rows(group.errors).length + (Array.isArray(group.warnings) ? group.warnings.length : 0), 0) + rows(value.marketplaceLoadErrors).length;
  return { available: true, entries, error: problems ? `${problems} 项加载警告或错误；请在本机检查 Codex 配置` : undefined };
}

export function quotasFromRaw(raw: unknown): { available: boolean; ordinaryUsageAllowed?: boolean | null; entries: Quota[] } {
  const value = record(raw);
  const buckets = Object.values(record(value.rateLimitsByLimitId));
  if (!buckets.length && value.rateLimits) buckets.push(value.rateLimits);
  const window = (raw: unknown) => { const value = record(raw); const usedPercent = num(value.usedPercent); return usedPercent === undefined ? undefined : { usedPercent, windowDurationMins: num(value.windowDurationMins), resetsAt: num(value.resetsAt) }; };
  return { available: true, ordinaryUsageAllowed: typeof value.ordinaryUsageAllowed === "boolean" ? value.ordinaryUsageAllowed : null,
    entries: buckets.map((raw, index) => { const bucket = record(raw); return { id: str(bucket.limitId) ?? String(index), name: str(bucket.limitName ?? bucket.limitId) ?? "Codex", planType: str(bucket.planType), reached: str(bucket.rateLimitReachedType), primary: window(bucket.primary), secondary: window(bucket.secondary) }; }) };
}

export function userAttachments(content: unknown): Pick<TimelineItem, "attachments"> {
  const attachments: NonNullable<TimelineItem["attachments"]> = [];
  if (Array.isArray(content)) for (const value of content) {
    const entry = record(value);
    if (entry.type === "image") {
      const data = typeof entry.url === "string" && entry.url.length < 16 * 1024 * 1024 ? inlineImageData(entry.url) : undefined;
      if (data) attachments.push({ name: "图片", kind: "image", path: "", data });
      continue;
    }
    if (!["localImage", "localAudio", "mention"].includes(String(entry.type)) || typeof entry.path !== "string"
      || !/^(?:\/|[a-z]:[\\/])/i.test(entry.path)) continue;
    const name = str(entry.name) || entry.path.split(/[\\/]/).pop()?.replace(/^[a-f0-9-]{36}--/, "") || "附件";
    attachments.push({ path: entry.path, name, kind: entry.type === "localImage" ? "image" : entry.type === "localAudio" ? "audio" : "file" });
  }
  return attachments.length ? { attachments } : {};
}
