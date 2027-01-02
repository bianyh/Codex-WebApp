import { deviceUrl, deviceRoot, deviceKey } from "./device";
import { ComposerGrip } from "./ComposerGrip";
import { useTaskNotifications } from "./TaskNotifications";
import type { TaskStopped } from "../../daemon/src/types";
import { effectiveSettings } from "./turnSettings";
import { SideChat } from "./SideChat";
import { TaskControls, taskHeld } from "./TaskControls";
import { Subagents } from "./Subagents";
import { MessageNavigation, useMessageNavigation } from "./MessageNavigation";
import { hasLongBody, isFinalAgentMessage, PAGE_SIZE, pageAround, recentReplyStart, replyPreview } from "./replyPreview";
import { ReplyCopy } from "./ReplyCopy";
import { AdvancedSearch } from "./AdvancedSearch";
import { preferredAccount, defaultsKey, loadDefaults } from "./ThreadDefaults";
import React, {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  useTransition,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import ReactMarkdown, { defaultUrlTransform, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import {
  SlidersHorizontal,
  Activity,
  Bot,
  Archive,
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  ChevronLeft,
  ChevronRight,
  ChevronsDownUp,
  CircleAlert,
  Code2,
  Copy,
  Cpu,
  File as FileIcon,
  FileCode2,
  Folder,
  GitBranch,
  ListChecks,
  LoaderCircle,
  LogOut,
  Moon,
  Menu,
  MessageSquare,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  PanelRightClose,
  Paperclip,
  Pin,
  Pause,
  PencilLine,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Settings,
  ShieldAlert,
  Square,
  Sun,
  Target,
  Terminal,
  X,
  Zap,
} from "lucide-react";
import type {
  Item,
  GoalState,
  ModelOption,
  RequestItem,
  Snapshot,
  ThemeMode,
  Thread,
  TimelineEvent,
  UploadAttachment,
  ExecutionSettings,
  RuntimeSettings,
  QueueEntry,
} from "./types";
import { FilePreview, WorkspaceFiles, fileEntryFromPath, type FsEntry } from "./WorkspaceFiles";
import { FileDropHint, FileUploadProgress, useFileDrop, useFileUploads } from "./fileUpload";
import { resolveLocalFileHref, serverBasename } from "./fileLinks";
import { normalizeBareMermaid, normalizeMarkdownMath } from "./markdown";
import { MermaidBlock, MermaidTheme } from "./MermaidBlock";
import { createOptimisticUserItem, mergeTimelineItem, textFromRawItem } from "./messageState";
import { formatMessageTimestamp } from "./messageTime";
import { useProfiles } from "./OfficialAccount";
import { ContinueDialog } from "./ContinueDialog";
import type { ContinuationInput } from "../../daemon/src/profileContinuation";
import { NewThreadDialog } from "./NewThreadDialog";
import { SettingsDialog } from "./SettingsDialog";
import { useWallpaper } from "./Wallpaper";
import { CommandPanel } from "./CommandPanel";
import { createCommandId } from "./commandId";
import { ErrorBoundary } from "./ErrorBoundary";
import { SidebarLayout } from "./SidebarLayout";
import { changeStatusFromRaw, planFromRaw, tokenUsageFromRaw } from "./protocolMapping";
import { responseForRequest } from "./requestResponse";
import { GoalPanel, type GoalControls } from "./GoalPanel";
import { goalStatusLabels } from "./goalState";
import { useGoal } from "./useGoal";
import { QueuePanel, RuntimeStatusPanel, UsagePanel } from "./RuntimePanels";
import { ExecutionSettingsMenu } from "./ExecutionSettingsMenu";
import { useThreadEntryScroll } from "./useThreadEntryScroll";
import { StructuredItem } from "./StructuredItem";
import { ThreadActions } from "./ThreadActions";
import { ThreadPermissionsDialog } from "./ThreadPermissions";
import { permissionsFromRuntime } from "../../daemon/src/permissions";
import { CopyButton } from "./CopyButton";
import { BranchDialog } from "./BranchDialog";
import type { ThreadForkInput } from "../../daemon/src/threadFork";
import { userAttachments, itemStartedAtFromRaw, runtimeSettingsFromRaw, structuredItem } from "../../daemon/src/runtimeMapping";
import "./styles.css";
import "katex/dist/katex.min.css";

const initialTheme = (): ThemeMode => {
  const saved = localStorage.getItem("codex-console-theme");
  if (saved === "light" || saved === "dark") return saved;
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
};

const storedThreadModels = (): Record<string, string> => {
  try {
    const value = JSON.parse(localStorage.getItem(deviceKey("codex-console-thread-models")) ?? "{}");
    return value && typeof value === "object" ? value as Record<string, string> : {};
  } catch {
    return {};
  }
};

const storedBoolean = (key: string): boolean => localStorage.getItem(key) === "true";
const selectedThreadKey = deviceKey("codex-console-selected-thread");

function storedSelectedThreadId(): string | null {
  // A reload should restore this tab even if another tab switched conversations.
  const target = deviceRoot && new URLSearchParams(location.search).get("thread");
  if (target && target.length <= 512) return target;
  const value = sessionStorage.getItem(selectedThreadKey) ?? localStorage.getItem(selectedThreadKey);
  return value && value.length <= 512 ? value : null;
}

class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

const api = async <T,>(url: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(deviceUrl(url), {
    credentials: "include",
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    ...init,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(body?.error?.message ?? "请求失败", response.status);
  return body?.data as T;
};

function filesFromClipboard(data: DataTransfer): File[] {
  const files = Array.from(data.files);
  const keys = new Set(files.map((file) => `${file.name}\0${file.size}\0${file.type}\0${file.lastModified}`));
  for (const item of Array.from(data.items)) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (!file) continue;
    const key = `${file.name}\0${file.size}\0${file.type}\0${file.lastModified}`;
    if (!keys.has(key)) {
      keys.add(key);
      files.push(file);
    }
  }
  return files;
}

function textFromMarkdownNode(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textFromMarkdownNode).join("");
  if (React.isValidElement(node)) {
    const props = node.props as { children?: React.ReactNode };
    return textFromMarkdownNode(props.children);
  }
  return "";
}

function markdownCodeText(children: React.ReactNode): string {
  // react-markdown includes one delimiter newline in fenced blocks; it is not
  // part of the text the user sees and should not be copied.
  return textFromMarkdownNode(children).replace(/\r\n/g, "\n").replace(/\n$/, "");
}

function CopyableMarkdownBlock({ children, node, ...props }: React.HTMLAttributes<HTMLPreElement> & ExtraProps) {
  const text = markdownCodeText(children);
  const code = node?.children[0];
  const language = code?.type === "element" && code.tagName === "code" ? code.properties.className : undefined;
  if (Array.isArray(language) && language.some((name) => String(name).toLowerCase() === "language-mermaid")) {
    return <MermaidBlock source={text} copyButton={<CopyButton text={text} label=" Mermaid 源码" />} />;
  }
  return (
    <div className="prose-code-block">
      <div className="prose-code-toolbar">
        <span>代码</span>
        <CopyButton text={text} />
      </div>
      <pre {...props}>{children}</pre>
    </div>
  );
}

const MessageMarkdown = memo(function MessageMarkdown({ text, cwd, onOpenFile }: { text: string; cwd?: string; onOpenFile?: (entry: FsEntry) => void }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkMath]}
      rehypePlugins={[rehypeKatex]}
      urlTransform={(url, key) => (key === "src" || (key === "href" && onOpenFile)) && resolveLocalFileHref(url, cwd) ? url : defaultUrlTransform(url)}
      components={{
        pre: CopyableMarkdownBlock,
        img: ({ src, alt, title, node: _node, ...props }) => {
          const target = resolveLocalFileHref(src, cwd);
          if (!target) return <img {...props} src={src} alt={alt ?? ""} title={title} loading="lazy" />;
          return (
            <img
              {...props}
              className={`markdown-image${onOpenFile ? " previewable" : ""}`}
              src={deviceUrl(`/api/fs/raw?path=${encodeURIComponent(target.path)}`)}
              alt={alt ?? ""}
              title={title ?? alt}
              loading="lazy"
              onClick={onOpenFile ? () => onOpenFile(fileEntryFromPath(target.path)) : undefined}
            />
          );
        },
        a: ({ href, children, node: _node, ...props }) => {
          const target = resolveLocalFileHref(href, cwd);
          if (target && onOpenFile) {
            return (
              <a
                {...props}
                href={href}
                title={`预览文件：${target.path}`}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onOpenFile(fileEntryFromPath(target.path, target.pdfPage));
                }}
              >
                {children}
              </a>
            );
          }
          return <a {...props} href={href} target={href?.startsWith("#") ? undefined : "_blank"} rel={href?.startsWith("#") ? undefined : "noreferrer"}>{children}</a>;
        },
      }}
    >
      {normalizeMarkdownMath(normalizeBareMermaid(text))}
    </ReactMarkdown>
  );
});

type TimelineSegment =
  | { kind: "user" | "final" | "system"; items: Item[] }
  | { kind: "process"; items: Item[] };

const AUTO_EXPAND_PROCESS_LIMIT = 360;

function codexErrorText(params: Record<string, unknown>): string {
  const value = params.error;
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
  if (typeof params.message === "string" && params.message.trim()) return params.message.trim();
  if (typeof params.additionalDetails === "string" && params.additionalDetails.trim()) return params.additionalDetails.trim();
  return "Codex 执行失败，未返回详细错误信息";
}

function segmentTimeline(items: Item[]): TimelineSegment[] {
  const segments: TimelineSegment[] = [];
  for (const item of items) {
    const kind: TimelineSegment["kind"] = item.kind === "user"
      ? "user"
      : item.kind === "system"
        ? "system"
      : isFinalAgentMessage(item)
        ? "final"
        : "process";
    const previous = segments[segments.length - 1];
    if (previous?.kind === kind) previous.items.push(item);
    else segments.push({ kind, items: [item] } as TimelineSegment);
  }
  return segments;
}

function Login({ onLogin }: { onLogin: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ password }),
      });
      onLogin();
    } catch (e) {
      setError(e instanceof Error ? e.message : "登录失败");
    } finally {
      setBusy(false);
    }
  };
  return (
    <main className="login-page">
      <div className="login-orbit" />
      <section className="login-panel">
        <div className="brand-mark">
          <Code2 size={20} />
        </div>
        <p className="eyebrow">LOCAL CONTROL PLANE</p>
        <h1>Codex Console</h1>
        <p className="login-copy">
          在本机继续你的 Codex 会话。对话、代码和凭据都留在这台机器上。
        </p>
        <form onSubmit={submit} className="login-form">
          <label htmlFor="password">登录密码</label>
          <input
            id="password"
            type="password"
            autoFocus
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="输入控制台密码"
            autoComplete="current-password"
          />
          <button className="primary-button wide" disabled={busy || !password}>
            {busy ? (
              <LoaderCircle className="spin" size={17} />
            ) : (
              <Zap size={17} />
            )}
            登录
          </button>
          {error && (
            <p className="form-error">
              <CircleAlert size={15} />
              {error}
            </p>
          )}
        </form>
        <p className="login-footnote">
          首次使用请在本机运行 <code>npm run start -- password set</code>
        </p>
      </section>
    </main>
  );
}

function StatusPill({ status }: { status: Thread["status"] }) {
  const map: Record<string, [string, string]> = {
    running: ["运行中", "running"],
    waiting_approval: ["等待审批", "waiting"],
    waiting_input: ["等待输入", "waiting"],
    completed: ["已完成", "done"],
    failed: ["失败", "failed"],
    interrupted: ["已中断", "muted"],
    idle: ["待命", "muted"],
    unknown: ["未知", "muted"],
  };
  const [label, cls] = (map[status] ?? map.unknown)!;
  return (
    <span className={`status-pill ${cls}`}>
      <span className="status-dot" />
      {label}
    </span>
  );
}

function isTurnActiveStatus(status: Thread["status"] | undefined): boolean {
  return status === "running" || status === "waiting_approval" || status === "waiting_input";
}

function itemTimestamp(item: Item): string {
  return formatMessageTimestamp(item.createdAt);
}

function ThreadDrawer({
  pinned, onPin,
  threads,
  selected,
  onSelect,
  onCreate,
  onSettings,
  onAdvanced,
  onCollapse,
  open,
  onClose,
  query,
  onQuery,
  archived,
  onArchived,
  nextCursor,
  onMore,
  onRefresh,
}: {
  pinned: string[]; onPin: (id: string, value: boolean) => void;
  threads: Thread[];
  selected: string | null;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onSettings: () => void;
  onAdvanced: () => void;
  onCollapse: () => void;
  open: boolean;
  onClose: () => void;
  query: string;
  onQuery: (query: string) => void;
  archived: boolean;
  onArchived: (value: boolean) => void;
  nextCursor: string | null;
  onMore: () => void;
  onRefresh: () => void;
}) {
  const order = new Map(pinned.map((id, i) => [id, i]));
  const filtered = archived || !pinned.length ? threads : [...threads].sort((a,b) =>
    (order.get(a.id) ?? pinned.length) - (order.get(b.id) ?? pinned.length));
  return (
    <aside id="thread-sidebar" className={`drawer ${open ? "open" : ""}`}>
      <div className="drawer-top">
        <div className="brand">
          <div className="brand-mark small">
            <Code2 size={16} />
          </div>
          <span>Codex Console</span>
        </div>
        <div className="drawer-head-actions">
          <button className="icon-button desktop-only" onClick={onCollapse} aria-label="收起线程侧栏" title="收起线程侧栏"><PanelLeftClose size={18} /></button>
          <button className="icon-button mobile-only" onClick={onClose} aria-label="关闭侧栏"><X size={18} /></button>
        </div>
      </div>
      <button className="new-thread-button" onClick={onCreate}>
        <Plus size={17} />
        新建线程
      </button>
      <div className="search-box">
        <Search size={15} />
        <input
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          placeholder="搜索线程"
        />
        <button className="icon-button" onClick={onAdvanced} title="高级搜索" aria-label="高级搜索"><SlidersHorizontal size={16}/></button>
      </div>
      <div className="drawer-section-label">
        <span>{archived ? "归档线程" : "最近线程"}</span>
        <span className="count">{filtered.length}</span>
        <button className="icon-button" onClick={onRefresh} aria-label="刷新线程索引" title="后台刷新线程索引，不影响当前对话"><RefreshCw size={14} /></button>
      </div>
      <div className="thread-list">
        {filtered.map((thread) => (
          <div key={thread.id} className="thread-line">
          <button
            className={`thread-row ${selected === thread.id ? "selected" : ""}`}
            onClick={() => {
              onSelect(thread.id);
              onClose();
            }}
          >
            <MessageSquare size={15} />
            <span className="thread-row-copy">
              <strong>{thread.title || "未命名线程"}</strong>
              <small><span className={`profile-indicator ${thread.profile === "official" ? "official" : "api"}`}>{thread.profile === "official" ? "官方" : "API"}</span>{thread.cwd ? serverBasename(thread.cwd) : "本机工作区"}</small>
            </span>
            <StatusPill status={thread.status} />
          </button>
          {!archived && <button className="pin-thread" aria-pressed={order.has(thread.id)}
            title={order.has(thread.id) ? "取消置顶" : "置顶"}
            aria-label={order.has(thread.id) ? "取消置顶" : "置顶"} aria-description={thread.title}
            onClick={() => onPin(thread.id, !order.has(thread.id))}>
            {order.has(thread.id) ? <Pin size={14} fill="currentColor"/> : <Pin size={14}/>}
          </button>}
          </div>
        ))}
        {filtered.length === 0 && (
          <div className="empty-small">没有匹配的线程</div>
        )}
        {nextCursor && <button className="drawer-action" onClick={onMore}>加载更多线程</button>}
      </div>
      <div className="drawer-bottom">
        <button className="drawer-action" onClick={() => onArchived(!archived)}>
          <Archive size={16} />
          {archived ? "返回最近线程" : "归档"}
        </button>
        <button className="drawer-action" onClick={onSettings}>
          <Settings size={16} />
          设置
        </button>
      </div>
    </aside>
  );
}

// Excerpts and detached clipboard content must not start image downloads,
// Mermaid layout, or offer a copy button for an incomplete code block.
const StaticMarkdown = memo(function StaticMarkdown({ text, preview }: { text: string; preview?: boolean }) {
  return <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]}
    components={{
      img: ({ alt }) => <span>{alt || "[图片]"}</span>,
      // Keyboard focus must not enter a link hidden below the fade.
      ...(preview ? { a: ({ children }: React.PropsWithChildren) => <span>{children}</span> } : {}),
    }}>
    {normalizeMarkdownMath(normalizeBareMermaid(text))}
  </ReactMarkdown>;
});

type ToggleReply = (id: string, button: HTMLButtonElement) => void;
type TimelineItemProps = { isTask?: boolean; folded?: boolean; onToggleReply?: ToggleReply; item: Item; cwd?: string; isLastUser?: boolean; editable?: boolean; editUnavailableReason?: string; onEdit?: (item: Item) => void; onOpenFile?: (entry: FsEntry) => void; onBranch?: (item: Item) => void; branchDisabledReason?: string };

const TimelineItem = memo(function TimelineItem(props: TimelineItemProps) {
  return <ErrorBoundary resetKey={props.item} fallback={<div className="timeline-card">这条消息无法显示</div>}>
    <TimelineItemContent {...props} />
  </ErrorBoundary>;
});

function TimelineItemContent({ isTask, folded, onToggleReply, item, cwd, isLastUser = false, editable = false, editUnavailableReason, onEdit, onOpenFile, onBranch, branchDisabledReason }: TimelineItemProps) {
  const replyBody = useRef<HTMLDivElement>(null);
  const branchButton = onBranch && !item.queueId && !item.id.startsWith("local-user-") && <button type="button" className="message-branch-button" disabled={Boolean(branchDisabledReason) || !item.turnId} onClick={() => onBranch(item)} title={branchDisabledReason ?? (!item.turnId ? "请刷新对话以读取分支位置" : "从这轮对话创建新分支")} aria-label="从这里创建分支"><GitBranch size={14} /></button>;
  if (["agents", "search", "image", "review", "sleep", "compaction"].includes(item.kind)) return <StructuredItem item={item} cwd={cwd} onOpenFile={onOpenFile} />;
  if (item.kind === "user")
    return (
      <article className="message user-message" data-user-message="true" data-item-id={item.id}>
        <div className="avatar user-avatar">{isTask ? <Bot size={15} /> : "你"}</div>
        <div className="message-body">
          <div className="message-meta">
            {isTask ? "任务" : "你"} <span>{itemTimestamp(item)}</span>
            {item.queueId && <span className="queued-message-label">待执行指令</span>}
            {isLastUser && (
              <button className="message-edit-button" disabled={!editable} onClick={() => onEdit?.(item)} title={editable ? "编辑并重新发送最近消息" : editUnavailableReason} aria-label="编辑并重新发送最近消息">
                <PencilLine size={14} />
              </button>
            )}
            {branchButton}
          </div>
          {!!item.attachments?.length && <div className="sent-files">
            {item.attachments.map((a, i) => {
              const entry = { ...fileEntryFromPath(a.path), name: a.name, kind: a.kind === "file" ? fileEntryFromPath(a.path).kind : a.kind, imageData: a.data };
              return <button key={i} title={a.name} onClick={() => onOpenFile?.(entry)}>
                {a.kind === "image" ? <img loading="lazy" src={a.data || deviceUrl("/api/fs/raw?path=" + encodeURIComponent(a.path))} alt={a.name}/> : <FileIcon size={16}/>}
                <span>{a.name}</span>
              </button>;
            })}
          </div>}
          <div className="prose">
            <MessageMarkdown text={item.text ?? ""} cwd={cwd} onOpenFile={onOpenFile} />
          </div>
        </div>
      </article>
    );
  if (item.kind === "agent")
    return (
      <article className={`message agent-message ${isFinalAgentMessage(item) ? "final-agent-message" : "process-agent-message"}`} data-item-id={item.id}>
        <div className="avatar agent-avatar">
          <Code2 size={16} />
        </div>
        <div className="message-body">
          <div className="message-meta">
            Codex{" "}
            <span>{itemTimestamp(item)} · {isFinalAgentMessage(item) ? "最终回复" : item.status === "inProgress" ? "正在生成" : "执行过程"}</span>
            {item.text && <ReplyCopy text={item.text} prose={replyBody} fullContent={folded ? <StaticMarkdown text={item.text} /> : undefined} />}
            {isFinalAgentMessage(item) && branchButton}
          </div>
          <div className={folded ? "prose reply-preview" : "prose"} ref={replyBody}>
            {folded ? <StaticMarkdown preview text={replyPreview(item.text ?? "")} />
              : <MessageMarkdown text={item.text ?? ""} cwd={cwd} onOpenFile={onOpenFile} />}
          </div>
          {folded !== undefined && <button type="button" className="reply-fold-toggle" aria-expanded={!folded}
            onClick={event => onToggleReply?.(item.id, event.currentTarget)}>
            {folded ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
            {folded ? "查看全部" : "收起回复"}
          </button>}
        </div>
      </article>
    );
  if (item.kind === "system")
    return (
      <article className="timeline-error-card">
        <div className="timeline-error-icon"><CircleAlert size={16} /></div>
        <div className="timeline-error-copy">
          <div className="timeline-error-title">{item.title ?? "Codex 错误"}</div>
          <div className="prose"><MessageMarkdown text={item.text ?? ""} cwd={cwd} onOpenFile={onOpenFile} /></div>
        </div>
      </article>
    );
  if (item.kind === "reasoning")
    return (
      <details className="timeline-card reasoning-card">
        <summary>
          <Activity size={15} />
          <span>Reasoning</span>
          <ChevronDown size={15} className="chevron" />
        </summary>
        <div className="card-content muted-prose">
          <MessageMarkdown text={item.text ?? ""} cwd={cwd} onOpenFile={onOpenFile} />
        </div>
      </details>
    );
  if (item.kind === "command")
    return (
      <details className="timeline-card command-card">
        <summary>
          <Terminal size={15} />
          <span>{item.title ?? "Command"}</span>
          <span className="card-status">{item.status ?? "completed"}</span>
          <ChevronDown size={15} className="chevron" />
        </summary>
        {item.command && (
          <pre className="command-line">
            <code>{item.command}</code>
            <button
              className="mini-icon"
              aria-label="复制命令"
              onClick={() => navigator.clipboard?.writeText(item.command ?? "")}
            >
              <Copy size={13} />
            </button>
          </pre>
        )}
        {item.output && <pre className="command-output">{item.output}</pre>}
        {(item.exitCode !== undefined || item.durationMs !== undefined) && <div className="tool-metadata">{item.exitCode !== undefined ? `退出码 ${item.exitCode}` : ""} {item.durationMs !== undefined ? `耗时 ${(item.durationMs / 1000).toFixed(2)} 秒` : ""}</div>}
      </details>
    );
  if (item.kind === "file_change")
    return (
      <details className="timeline-card file-card">
        <summary>
          <FileCode2 size={15} />
          <span>{item.path ?? "文件修改"}</span>
          <span className="card-status">{item.status ?? "modified"}</span>
          <ChevronDown size={15} className="chevron" />
        </summary>
        {item.diff && <pre className="diff-preview">{item.diff}</pre>}
      </details>
    );
  if (item.kind === "plan")
    return (
      <details className="timeline-card plan-card">
        <summary>
          <ListChecks size={15} />
          <span>Plan</span>
          <ChevronDown size={15} className="chevron" />
        </summary>
        <div className="card-content"><MessageMarkdown text={item.text ?? ""} cwd={cwd} onOpenFile={onOpenFile} /></div>
      </details>
    );
  return (
    <details className="timeline-card">
      <summary>
        <Zap size={15} />
        <span>{item.title ?? "事件"}</span>
        <span className="card-status">{item.status}</span>
        <ChevronDown size={15} className="chevron" />
      </summary>
      <div className="card-content"><MessageMarkdown text={item.text ?? ""} cwd={cwd} onOpenFile={onOpenFile} /></div>
      {item.durationMs !== undefined && <div className="tool-metadata">耗时 {(item.durationMs / 1000).toFixed(2)} 秒</div>}
    </details>
  );
}

const ProcessGroup = memo(function ProcessGroup({
  items,
  cwd,
  open,
  onToggle,
  onOpenFile,
}: {
  items: Item[];
  cwd?: string;
  open: boolean;
  onToggle: () => void;
  onOpenFile?: (entry: FsEntry) => void;
}) {
  return (
    <section className={`process-group ${open ? "expanded" : "collapsed"}`}>
      <button
        className="process-group-toggle"
        type="button"
        aria-expanded={open}
        onClick={onToggle}
      >
        <Activity size={15} />
        <span>{open ? "收起执行过程" : "展开执行过程"}</span>
        <small>{items.length} 项</small>
        <ChevronsDownUp size={15} className="process-group-icon" />
      </button>
      {open && (
        <div className="process-group-items">
          {items.map((item) => (
            <TimelineItem key={item.id} item={item} cwd={cwd} onOpenFile={onOpenFile} />
          ))}
        </div>
      )}
    </section>
  );
});

function DeferredProcess({ parentThreadId, threadId, turnId, linked, olderCursor, recentState, visibleIds, cwd, onOpenFile }: {
  parentThreadId?: string; threadId: string; turnId: string; linked?: boolean; olderCursor?: string; recentState?: Item["recentProcessState"];
  visibleIds: Set<string>; cwd?: string; onOpenFile?: (entry: FsEntry) => void;
}) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Item[]>([]);
  const [cursor, setCursor] = useState<string | null>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function load() {
    if (busy || cursor === null) return;
    setBusy(true);
    setFailed(false);
    try {
      const path = parentThreadId
        ? "/api/threads/" + encodeURIComponent(parentThreadId) + "/subagents/" + encodeURIComponent(threadId) + "?turnId=" + encodeURIComponent(turnId)
        : "/api/threads/" + encodeURIComponent(threadId) + "/process/" + encodeURIComponent(turnId) + "?direction=older";
      const from = cursor ?? olderCursor;
      const query = from ? "&cursor=" + encodeURIComponent(from) : "";
      const page = await api<{ items: Item[]; nextCursor: string | null }>(path + query);
      if (!Array.isArray(page.items)) throw new Error();
      setItems(old => [...page.items, ...old]);
      setCursor(page.nextCursor);
    } catch { setFailed(true); } finally { setBusy(false); }
  }
  if (recentState === "loading") return <div role="status" className="process-group">正在读取最新执行记录…</div>;
  const details = items.filter(item => !visibleIds.has(item.id));
  return <section className="process-group">
    <button type="button" className="process-group-toggle" aria-expanded={open} onClick={() => {
      if (!open && cursor === undefined) void load();
      setOpen(!open);
    }}><Activity size={15}/>{open ? "收起" : recentState === "failed" && !items.length ? "重新读取最新" : "展开"}{olderCursor ? "更早的执行过程" : "执行过程"}<ChevronsDownUp className="process-group-icon" size={15}/></button>
    {open && <div className="process-group-items">
      {linked && <small className="muted">{failed ? "原会话的执行记录暂时不可用" : "来自原会话 · 仅供查看，不加入当前模型上下文"}</small>}
      {busy ? <p>正在读取执行明细…</p> : failed ? <button className="secondary-button" onClick={load}>读取失败，重试</button>
        : cursor ? <button className="secondary-button" onClick={load}>加载更多执行明细</button>
        : !items.length && <p>本轮没有可展示的执行明细</p>}
      {details.map(item => <TimelineItem key={item.id} item={item} cwd={cwd} onOpenFile={onOpenFile}/>)}
    </div>}
  </section>;
}

const TimelineSegments = memo(function TimelineSegments({
  replyFolds, onToggleReply,
  parentThreadId, threadId,
  items,
  cwd,
  isRunning,
  processExpanded,
  onToggleProcess,
  lastUserItem,
  canEditLastMessage,
  editUnavailableReason,
  onEdit,
  onOpenFile,
  onBranch,
  branchDisabledReason,
}: {
  replyFolds: Map<string, boolean>;
  onToggleReply: ToggleReply;
  parentThreadId?: string;
  threadId: string;
  items: Item[];
  cwd?: string;
  isRunning: boolean;
  processExpanded: boolean;
  onToggleProcess: () => void;
  lastUserItem?: Item;
  canEditLastMessage: boolean;
  editUnavailableReason: string;
  onEdit?: (item: Item) => void;
  onOpenFile?: (entry: FsEntry) => void;
  onBranch?: (item: Item) => void;
  branchDisabledReason?: string;
}) {
  const segments = useMemo(() => segmentTimeline(items), [items]);
  const visibleIds = useMemo(() => new Set(items.map(item => item.id)), [items]);
  return (
    <>
      {segments.flatMap((segment) => {
        if (segment.kind === "process") {
          return <ProcessGroup key={`process-${segment.items[0]!.id}`} items={segment.items} cwd={cwd} open={processExpanded} onToggle={onToggleProcess} onOpenFile={onOpenFile} />;
        }
        return segment.items.flatMap((item) => [
          <TimelineItem
            key={item.id}
            item={item}
            cwd={cwd}
            folded={replyFolds.get(item.id)}
            onToggleReply={onToggleReply}
            isTask={Boolean(parentThreadId)}
            isLastUser={Boolean(onEdit) && item.id === lastUserItem?.id}
            editable={item.id === lastUserItem?.id && !isRunning && canEditLastMessage}
            editUnavailableReason={isRunning ? "请先中止当前运行" : editUnavailableReason}
            onEdit={onEdit}
            onOpenFile={onOpenFile}
            onBranch={onBranch}
            branchDisabledReason={branchDisabledReason}
          />,
          item.deferredProcess && item.turnId && <DeferredProcess key={threadId + ":" + item.turnId + ":" + (item.deferredProcessCursor ?? "")}
            parentThreadId={parentThreadId} threadId={threadId} turnId={item.turnId} linked={item.linkedProcess} olderCursor={item.deferredProcessCursor} recentState={item.recentProcessState}
            visibleIds={visibleIds} cwd={cwd} onOpenFile={onOpenFile} />
        ]);
      })}
    </>
  );
});

type TimelineProps = Omit<React.ComponentProps<typeof TimelineSegments>,
  "lastUserItem" | "processExpanded" | "onToggleProcess" | "replyFolds" | "onToggleReply"> & {
  summary: boolean;
  paginated: boolean;
  followSend?: React.RefObject<(() => void) | null>;
};

// Mounted with the thread id as key. Navigation, folding and scroll events stay
// local to the timeline and never re-render the composer or the two sidebars.
const ConversationTimeline = memo(function ConversationTimeline({ items, summary, paginated, followSend, ...props }: TimelineProps) {
  const container = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  // Do not fold the third most recent answer out from under a reader when
  // another turn completes. Catch up with the cutoff on return to the tail.
  const recentStart = useMemo(() => recentReplyStart(items), [items]);
  const [readingCutoff, setReadingCutoff] = useState<number | null>(null);
  const following = readingCutoff === null;
  const foldBefore = Math.min(readingCutoff ?? recentStart, recentStart);
  const [page, setPage] = useState(() => pageAround(items.length, items.length));
  // Reconnecting can replace a large live snapshot with a much shorter summary.
  // Bound growth during live tasks, retaining the current page while reading.
  const limit = page.start + 2 * PAGE_SIZE;
  if (page.start > Math.max(0, items.length - PAGE_SIZE) || (page.end !== undefined && page.end >= items.length)) {
    setPage(pageAround(items.length, items.length));
  } else if (page.end === undefined && limit < items.length) {
    setPage(following ? pageAround(items.length, items.length) : { start: page.start, end: limit });
  }
  const end = page.end ?? items.length;
  const start = page.start;
  const hasLater = end < items.length;
  const visible = useMemo(() => items.slice(start, end), [items, start, end]);
  const navigation = useMessageNavigation(container, items, start);
  const update = navigation.update;
  const cancelEntry = useThreadEntryScroll(container, content, update);

  const processKey = deviceKey("process-expanded:" + props.threadId);
  const [processSetting, setProcessSetting] = useState(() => sessionStorage.getItem(processKey));
  const processExpanded = processSetting === null
    ? (props.isRunning || Boolean(props.parentThreadId)) && (paginated || items.length <= AUTO_EXPAND_PROCESS_LIMIT)
    : processSetting === "true";
  const toggleProcess = useCallback(() => {
    sessionStorage.setItem(processKey, String(!processExpanded));
    setProcessSetting(String(!processExpanded));
  }, [processKey, processExpanded]);

  const [display, setDisplay] = useState({ expandAll: false, exceptions: new Set<string>() });
  const [pending, transition] = useTransition();
  const replyFolds = useMemo(() => {
    const folds = new Map<string, boolean>();
    for (let i = 0; i < visible.length && start + i < foldBefore; i++) {
      const item = visible[i]!;
      if (isFinalAgentMessage(item) && hasLongBody(item.text ?? "")) {
        const folded = display.exceptions.has(item.id) ? display.expandAll : !display.expandAll;
        folds.set(item.id, folded);
      }
    }
    return folds;
  }, [visible, start, foldBefore, display]);
  const expanded = !Array.from(replyFolds.values()).some(Boolean);
  const anchor = useRef<{ node: HTMLElement; top: number } | null>(null);
  const rememberPosition = useCallback((node?: HTMLElement | null) => {
    const viewport = container.current;
    if (!viewport) return;
    const top = viewport.getBoundingClientRect().top;
    const current = node ?? Array.from(content.current!.children).find((el): el is HTMLElement =>
      el instanceof HTMLElement && !el.matches(".load-earlier-button") && el.getBoundingClientRect().bottom > top);
    if (current) anchor.current = { node: current, top: current.getBoundingClientRect().top - top };
  }, []);
  const toggleReply = useCallback<ToggleReply>((id, button) => {
    rememberPosition(button.closest("article"));
    setDisplay(old => {
      const exceptions = new Set(old.exceptions);
      if (exceptions.has(id)) exceptions.delete(id);
      else exceptions.add(id);
      return { ...old, exceptions };
    });
  }, [rememberPosition]);

  useLayoutEffect(() => {
    const viewport = container.current!;
    const saved = anchor.current;
    anchor.current = null;
    if (saved?.node.isConnected) {
      const rect = saved.node.getBoundingClientRect();
      // If the reader was deep inside a reply that just collapsed, show its heading.
      const top = saved.top + rect.height < 40 ? 18 : saved.top;
      viewport.scrollTop += rect.top - viewport.getBoundingClientRect().top - top;
    }
  }, [display, page]);

  const syncScroll = useCallback(() => {
    const viewport = container.current;
    if (!viewport) return;
    const atEnd = !hasLater && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 80;
    setReadingCutoff(old => atEnd ? null : old ?? recentStart);
    update();
  }, [hasLater, update, recentStart]);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(syncScroll);
    observer.observe(container.current!);
    observer.observe(content.current!);
    syncScroll();
    return () => observer.disconnect();
  }, [syncScroll, start, end]);

  const scrollToEnd = useCallback(() => {
    requestAnimationFrame(() => {
      const el = container.current;
      if (el) el.scrollTo({ top: el.scrollHeight, behavior: hasLater ? "instant" : "smooth" });
    });
  }, [hasLater]);
  React.useImperativeHandle(followSend, () => () => { if (following) scrollToEnd(); }, [following, scrollToEnd]);

  const jump = (index: number) => {
    cancelEntry();
    const position = navigation.request(index);
    if (position === undefined) return;
    if (position < start || (hasLater && position >= end - 8)) setPage(pageAround(position, items.length));
  };
  const changePage = (direction: -1 | 1) => {
    cancelEntry();
    rememberPosition();
    // Overlap one page so the visible messages remain anchored during a prepend.
    const first = direction < 0 ? Math.max(0, start - PAGE_SIZE) : Math.max(start, end - PAGE_SIZE);
    const last = direction < 0 ? Math.min(end, start + PAGE_SIZE) : Math.min(items.length, end + PAGE_SIZE);
    setPage({ start: first, end: last < items.length ? last : undefined });
  };
  return <>
    <div className="timeline" ref={container} tabIndex={0} onScroll={syncScroll}>
      <div className="timeline-content" ref={content}>
        {summary && <div className="timeline-error-card" role="status">
          <CircleAlert size={16} />
          <div className="prose">Codex 暂未返回完整历史。已显示用户消息和最终回复；部分历史执行明细暂不可用。</div>
        </div>}
        {start > 0 && <button className="load-earlier-button" onClick={() => changePage(-1)}>
          <ArrowUp size={14} />加载更早消息<small>还剩 {start} 条</small>
        </button>}
        <TimelineSegments {...props} items={visible} lastUserItem={navigation.lastPosition === undefined ? undefined : items[navigation.lastPosition]}
          processExpanded={processExpanded} onToggleProcess={toggleProcess}
          replyFolds={replyFolds} onToggleReply={toggleReply} />
        {hasLater && <button className="load-earlier-button" onClick={() => changePage(1)}>
          <ArrowDown size={14} />加载后续消息<small>还剩 {items.length - end} 条</small>
        </button>}
        {!items.length && <div className="empty-thread">
          <div className="empty-icon"><Code2 size={22} /></div>
          <h3>开始一个新的 Codex 任务</h3><p>描述你想完成的工作，Codex 会在本机项目中执行。</p>
        </div>}
      </div>
    </div>
    {(navigation.count > 0 || replyFolds.size > 0) && <MessageNavigation {...navigation} jump={jump}
      replies={!replyFolds.size ? undefined : { expanded, pending, toggle: () => {
        cancelEntry();
        rememberPosition();
        transition(() => setDisplay({ expandAll: !expanded, exceptions: new Set() }));
      } }} />}
    {!following && <button className="jump-button" onClick={() => {
      cancelEntry();
      if (hasLater) setPage(pageAround(items.length, items.length));
      scrollToEnd();
    }}><ArrowDown size={15} />回到最新</button>}
  </>;
});

function ApprovalBar({
  request,
  onRespond,
}: {
  request: RequestItem;
  onRespond: (request: RequestItem, decision: string) => void;
}) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [freeText, setFreeText] = useState("");
  if (request.kind === "user_input" && request.questions?.length) {
    return (
      <section className="approval-bar question-bar">
        <div className="approval-icon">
          <MessageSquare size={18} />
        </div>
        <div className="approval-copy">
          <strong>{request.title}</strong>
          {request.questions.map((question) => (
            <div className="question-block" key={question.id}>
              <p>{question.question}</p>
              {question.options?.length ? (
                <div className="question-options">
                  {question.options.map((option) => (
                    <button
                      className={
                        answers[question.id] === option.label ? "selected" : ""
                      }
                      key={option.label}
                      onClick={() =>
                        setAnswers((current) => ({
                          ...current,
                          [question.id]: option.label,
                        }))
                      }
                    >
                      {answers[question.id] === option.label && (
                        <Check size={13} />
                      )}
                      {option.label}
                    </button>
                  ))}
                </div>
              ) : (
                <input
                  className="question-input"
                  type={question.isSecret ? "password" : "text"}
                  value={answers[question.id] ?? ""}
                  onChange={(event) =>
                    setAnswers((current) => ({
                      ...current,
                      [question.id]: event.target.value,
                    }))
                  }
                  placeholder="输入你的回答"
                />
              )}
            </div>
          ))}
          {request.questions.length > 1 && (
            <input
              className="question-input"
              value={freeText}
              onChange={(event) => setFreeText(event.target.value)}
              placeholder="补充说明（可选）"
            />
          )}
        </div>
        <div className="approval-actions">
          <button
            className="secondary-button"
            onClick={() => onRespond(request, "skip")}
          >
            <X size={15} />
            跳过
          </button>
          <button
            className="primary-button"
            onClick={() =>
              onRespond(
                { ...request, detail: JSON.stringify({ answers, freeText }) },
                "answer",
              )
            }
          >
            <Check size={15} />
            提交
          </button>
        </div>
      </section>
    );
  }
  if (request.kind === "tool_call") {
    return (
      <section className="approval-bar">
        <div className="approval-icon"><Zap size={18} /></div>
        <div className="approval-copy">
          <strong>{request.title}</strong>
          <p>{request.detail ?? request.tool ?? "未配置的动态工具"}</p>
          {request.arguments !== undefined && <pre className="request-arguments">{JSON.stringify(request.arguments, null, 2)}</pre>}
          <small>此控制台未注册该动态工具。忽略后 Codex 会继续处理当前消息。</small>
        </div>
        <div className="approval-actions">
          <button className="secondary-button" onClick={() => onRespond(request, "unsupported")}>
            <X size={15} />
            忽略并继续
          </button>
        </div>
      </section>
    );
  }
  if (request.kind === "elicitation") {
    return (
      <section className="approval-bar">
        <div className="approval-copy">
          <strong>{request.title}</strong><p>{request.detail}</p>
          {request.url ? <a href={request.url} target="_blank" rel="noreferrer">打开授权页面</a> : <>
            <pre className="request-arguments">{JSON.stringify(request.requestedSchema, null, 2)}</pre>
            <textarea aria-label="MCP 表单 JSON" value={freeText} onChange={(event) => setFreeText(event.target.value)} placeholder="输入符合上方 Schema 的 JSON" />
          </>}
        </div>
        <div className="approval-actions">
          <button className="secondary-button" onClick={() => onRespond(request, "decline")}>拒绝</button>
          <button className="primary-button" onClick={() => onRespond({ ...request, detail: request.url ? "null" : freeText || "{}" }, "accept")}>提交</button>
        </div>
      </section>
    );
  }
  return (
    <section className="approval-bar">
      <div className="approval-icon">
        <ShieldAlert size={18} />
      </div>
      <div className="approval-copy">
        <strong>{request.title}</strong>
        <p>{request.detail ?? "Codex 正在等待你的确认"}</p>
        {request.command && <code>{request.command}</code>}
        {request.cwd && <small>{request.cwd}</small>}
        {request.permissions && <pre className="request-arguments">{JSON.stringify(request.permissions, null, 2)}</pre>}
      </div>
      <div className="approval-actions">
        <button
          className="secondary-button"
          onClick={() => onRespond(request, "decline")}
        >
          <X size={15} />
          拒绝
        </button>
        <button
          className="primary-button"
          onClick={() => onRespond(request, "accept")}
        >
          <Check size={15} />
          允许
        </button>
      </div>
    </section>
  );
}

function ContextPanel({
  snapshot,
  goalControls,
  tab,
  setTab,
  onOpenFile,
  onClose,
  onCollapse,
  queue,
  onQueueUpdate,
  taskControls,
  sideChat,
  active,
}: {
  snapshot: Snapshot | null;
  goalControls: GoalControls;
  tab: string;
  setTab: (tab: string) => void;
  onOpenFile: (entry: FsEntry) => void;
  onClose?: () => void;
  onCollapse?: () => void;
  queue: QueueEntry[];
  onQueueUpdate: (queue: QueueEntry[]) => void;
  taskControls: React.ReactNode;
  sideChat: React.ReactNode;
  active: boolean;
}) {
  return (
    <aside className="context-panel">
      <div className="context-head">
        <div>
          <span className="eyebrow">INSPECT</span>
          <h3>线程上下文</h3>
        </div>
        <div className="context-head-actions">
          {onCollapse && <button className="icon-button desktop-only" onClick={onCollapse} aria-label="收起上下文侧栏" title="收起上下文侧栏"><PanelRightClose size={18} /></button>}
          {onClose && <button className="icon-button mobile-only" onClick={onClose} aria-label="关闭上下文"><X size={18} /></button>}
        </div>
      </div>
      <div className="context-tabs">
        {([
          ["task", "任务", SlidersHorizontal],
          ["ask", "旁问", MessageSquare],
          ["queue", "队列", ListChecks],
          ["goal", "Goal", Target],
          ["plan", "Plan", ListChecks],
          ["diff", "Diff", GitBranch],
          ["files", "Files", Folder],
          ["terminal", "命令", Terminal],
          ["usage", "Usage", Activity],
          ["status", "状态", Cpu],
        ] as const).map(([key, label, Icon]) => (
          <button
            key={String(key)}
            className={tab === key ? "active" : ""}
            onClick={() => setTab(String(key))}
          >
            <Icon size={14} />
            {label as string}
            {key === "queue" && queue.length > 0 && <span aria-hidden="true" className="tab-count">{queue.length}</span>}
          </button>
        ))}
      </div>
      <div
        className={`context-content ${tab === "files" ? "files-context" : ""} ${tab === "terminal" ? "terminal-context" : ""}`}
      >
        <div hidden={tab !== "task"}>{taskControls || <div className="empty-context">请打开未归档的会话</div>}</div>
        {sideChat}
        {tab === "goal" && <GoalPanel threadId={snapshot?.thread.id} controls={goalControls} />}
        {tab === "plan" && (
          <div className="context-block">
            <div className="context-title">
              <ListChecks size={15} />
              执行计划
            </div>
            {snapshot?.plan?.length ? (
              snapshot.plan.map((step, i) => (
                <div className="plan-step" key={i}>
                  <span
                    className={
                      step.completed ? "step-check completed" : "step-check"
                    }
                  >
                    {step.completed && <Check size={11} />}
                  </span>
                  <span>{step.text}</span>
                </div>
              ))
            ) : (
              <div className="empty-context">Codex 尚未生成计划</div>
            )}
          </div>
        )}
        {tab === "diff" && (
          <div className="context-block">
            <div className="context-title">
              <GitBranch size={15} />
              最新 Diff
            </div>
            {snapshot?.diff ? (
              <pre className="context-diff">{snapshot.diff}</pre>
            ) : (
              <div className="empty-context">暂无 Diff</div>
            )}
          </div>
        )}
        {tab === "files" && (
          <WorkspaceFiles
            rootPath={snapshot?.thread.cwd}
            changedFiles={snapshot?.changedFiles}
            onOpenFile={onOpenFile}
          />
        )}
        {tab === "usage" && <UsagePanel snapshot={snapshot} queueLength={queue.length} api={api} />}
        {tab === "queue" && <QueuePanel threadId={snapshot?.thread.id} queue={queue} api={api} onUpdate={onQueueUpdate} />}
        {tab === "status" && active && <RuntimeStatusPanel key={snapshot?.thread.id} official={snapshot?.thread.profile === "official"} threadId={snapshot?.thread.id} api={api} />}
        <div className={`command-panel-host ${tab === "terminal" ? "active" : ""}`}>
          <CommandPanel cwd={snapshot?.thread.cwd} />
        </div>
      </div>
    </aside>
  );
}

// Only the composer subscribes to keystrokes. Send and fork read the latest
// draft synchronously, even before React has committed the next render.
function createDraft() {
  let text = "";
  const listeners = new Set<() => void>();
  return {
    read: () => text,
    hasText: () => /\S/.test(text),
    set(value: string) {
      if (value === text) return;
      text = value;
      listeners.forEach(listener => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

type Draft = ReturnType<typeof createDraft>;

function SendButton({ draft, hasAttachments, disabled, onSend }: {
  draft: Draft; hasAttachments: boolean; disabled: boolean; onSend: () => void;
}) {
  const hasText = useSyncExternalStore(draft.subscribe, draft.hasText);
  return <button className="send-button" disabled={disabled || (!hasText && !hasAttachments)}
    onClick={onSend} aria-label="发送"><Send size={16} /></button>;
}

function App() {
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const wallpaper = useWallpaper(authenticated === true);
  const [threads, setThreads] = useState<Thread[]>([]);
  const paginatedThreadList = useRef(false);
  const [advanced, setAdvanced] = useState(false);
  const [pinned, setPinned] = useState<string[]>([]);
  const [threadQuery, setThreadQuery] = useState("");
  const [archivedThreads, setArchivedThreads] = useState(false);
  const [threadCursor, setThreadCursor] = useState<string | null>(null);
  const threadListGeneration = useRef(0);
  // Restore the last conversation before the thread index request finishes.
  // This lets the main timeline hydrate in parallel with the sidebar instead
  // of leaving the whole page blank while Codex scans its history.
  const [selected, setSelected] = useState<string | null>(storedSelectedThreadId);
  const restoredThreadId = useRef(selected);
  const unavailableThreadIds = useRef(new Set<string>());
  const [selectedArchived, setSelectedArchived] = useState(false);
  const goalControls = useGoal(selected, authenticated, api);
  const goalControlsRef = useRef(goalControls);
  goalControlsRef.current = goalControls;
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [desktopLayout, setDesktopLayout] = useState(() => window.matchMedia("(min-width: 1121px)").matches);
  const [contextTab, setContextTab] = useState("task");
  const [leftSidebarCollapsed, setLeftSidebarCollapsed] = useState(() => storedBoolean("codex-console-left-sidebar-collapsed"));
  const [rightSidebarCollapsed, setRightSidebarCollapsed] = useState(() => storedBoolean("codex-console-right-sidebar-collapsed"));
  const [connection, setConnection] = useState("connecting");
  const [composerDraft] = useState(createDraft);
  const [resumingStopped, setResumingStopped] = useState(false);
  const setInput = composerDraft.set;
  const composerInitialized = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [requests, setRequests] = useState<RequestItem[]>([]);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [editingLastMessage, setEditingLastMessage] = useState<{ itemId: string; originalText: string } | null>(null);
  const [newThreadOpen, setNewThreadOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [previewEntry, setPreviewEntry] = useState<FsEntry | null>(null);
  const [queuedTurns, setQueuedTurns] = useState<QueueEntry[]>([]);
  const [executionSettings, setExecutionSettings] = useState<Record<string, ExecutionSettings>>(() => {
    try { const value = JSON.parse(localStorage.getItem(deviceKey("codex-console-execution-settings")) ?? "{}"); return value && typeof value === "object" && !Array.isArray(value) ? value : {}; } catch { return {}; }
  });
  const [threadActionsOpen, setThreadActionsOpen] = useState(false);
  const [permissionsFor, setPermissionsFor] = useState<string | null>(null);
  const [continueFrom, setContinueFrom] = useState<string | null>(null);
  const [branchTarget, setBranchTarget] = useState<{ threadId: string; item: Item; prompt: string } | null>(null);
  const branchDraftRef = useRef<{ threadId: string; text: string; keepAttachments?: boolean } | null>(null);
  const [theme, setTheme] = useState<ThemeMode>(initialTheme);
  const [models, setModels] = useState<ModelOption[]>([]);
  const profiles = useProfiles(authenticated, api);
  const { refresh: refreshProfiles } = profiles;
  const [officialModels, setOfficialModels] = useState<ModelOption[]>([]);
  const [threadDefaults, setThreadDefaults] = useState(loadDefaults);
  const [defaultModel, setDefaultModel] = useState(() => localStorage.getItem(deviceKey("codex-console-default-model")) ?? "");
  const [threadModels, setThreadModels] = useState<Record<string, string>>(storedThreadModels);
  const [attachments, setAttachments] = useState<UploadAttachment[]>([]);
  const { upload: uploadAttachments, progress: uploadProgress, active: activeUpload, cancel: cancelAttachmentUpload } = useFileUploads();
  const uploading = Boolean(uploadProgress);
  useEffect(() => cancelAttachmentUpload, [selected, cancelAttachmentUpload]);
  const wsRef = useRef<WebSocket | null>(null);
  const subscribedThreadRef = useRef<string | null>(null);
  const readyThreadRef = useRef<string | null>(null);
  const selectedThreadRef = useRef(selected);
  selectedThreadRef.current = selected;
  const reloadThreadsRef = useRef<() => Promise<void>>(async () => {});
  const threadListFilterRef = useRef({ archived: archivedThreads });
  threadListFilterRef.current = { archived: archivedThreads };
  const applyEventRef = useRef<(event: TimelineEvent) => void>(() => {});
  const pendingSendRef = useRef<{ threadId: string; text: string; editing: typeof editingLastMessage } | null>(null);
  const followSend = useRef<() => void>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  // Leave keystrokes and IME composition to the browser. Only external edits
  // (retry, thread switch, send) need to write back into the native control.
  useLayoutEffect(() => composerDraft.subscribe(() => {
    const field = composerRef.current;
    if (field && field.value !== composerDraft.read()) field.value = composerDraft.read();
  }), [composerDraft]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const attachmentsRef = useRef<UploadAttachment[]>([]);
  const hadStoredDefaultModel = useRef(localStorage.getItem(deviceKey("codex-console-default-model")) !== null);
  const freshThreadRef = useRef<string | null>(null);
  const currentThread = snapshot?.thread.id === selected
    ? snapshot.thread
    : threads.find((thread) => thread.id === selected);
  const currentTitle = currentThread ? currentThread.title?.trim() || "未命名线程" : undefined;
  const notifications = useTaskNotifications(authenticated === true, id => {
    if (id !== selected && (composerDraft.read() || attachments.length || activeUpload.current || editingLastMessage)) return false;
    setSettingsOpen(false);
    setContextOpen(false);
    setDrawerOpen(false);
    setArchivedThreads(false);
    setSelectedArchived(false);
    setSelected(id);
    return true;
  });
  const receiveNotification = notifications.receive;
  const selectedProfile = currentThread?.profile ?? threads.find((thread) => thread.id === selected)?.profile ?? "api";
  const activeModels = selectedProfile === "official" ? officialModels : models;
  const selectedModel = selected ? threadModels[selected] ?? (selectedProfile === "official" ? "" : defaultModel) : defaultModel;
  const turnIsActive = isTurnActiveStatus(snapshot?.thread.status);
  const clearAttachments = useCallback(() => {
    setAttachments((items) => {
      for (const item of items) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      return [];
    });
  }, []);
  const updateQueue = useCallback((queue: QueueEntry[]) => {
    setQueuedTurns(queue);
    setSnapshot((current) => current ? { ...current, items: current.items.flatMap((item) => {
      if (!item.queueId) return [item];
      const entry = queue.find((entry) => entry.id === item.queueId);
      return entry ? [{ ...item, text: entry.text || item.text }] : [];
    }) } : current);
  }, []);
  const appendTimelineError = useCallback((message: string, turnId?: string, markFailed = true) => {
    setError(message);
    setSnapshot((current) => {
      if (!current) return current;
      const existing = current.items.some((item) => item.kind === "system" && item.text === message);
      const items = existing
        ? current.items
        : [...current.items, { id: `codex-error-${turnId ?? createCommandId()}`, kind: "system" as const, createdAt: new Date().toISOString(), title: "Codex 错误", text: message, status: "failed" }];
      const thread = markFailed
        ? { ...current.thread, status: "failed" as const, activeTurnId: undefined, canInterrupt: false, activitySource: undefined }
        : current.thread;
      return { ...current, items, thread };
    });
  }, []);
  const beginEditLastMessage = useCallback((item: Item) => {
    if (isTurnActiveStatus(snapshot?.thread.status)) {
      setError("请先中止当前运行，再编辑最近消息");
      return;
    }
    const text = item.text ?? "";
    clearAttachments();
    setEditingLastMessage({ itemId: item.id, originalText: text });
    setInput(text);
    composerRef.current?.focus();
    composerRef.current?.setSelectionRange(text.length, text.length);
  }, [snapshot?.thread.status, clearAttachments]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("codex-console-theme", theme);
  }, [theme]);
  useEffect(() => {
    localStorage.setItem(deviceKey("codex-console-default-model"), defaultModel);
  }, [defaultModel]);
  useEffect(() => {
    localStorage.setItem(deviceKey("codex-console-thread-models"), JSON.stringify(threadModels));
  }, [threadModels]);
  useEffect(() => {
    localStorage.setItem("codex-console-left-sidebar-collapsed", String(leftSidebarCollapsed));
  }, [leftSidebarCollapsed]);
  useEffect(() => {
    localStorage.setItem("codex-console-right-sidebar-collapsed", String(rightSidebarCollapsed));
  }, [rightSidebarCollapsed]);
  useEffect(() => {
    document.title = authenticated && currentTitle ? `codex-${currentTitle}` : "Codex Console";
  }, [authenticated, currentTitle]);
  useEffect(() => {
    for (const storage of [sessionStorage, localStorage]) {
      if (selected && !selectedArchived) storage.setItem(selectedThreadKey, selected);
      else storage.removeItem(selectedThreadKey);
    }
  }, [selected, selectedArchived]);
  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);
  useEffect(() => () => {
    for (const attachment of attachmentsRef.current) {
      if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
    }
  }, []);

  const loadThreads = useCallback(async (cursor?: string, background = false) => {
    const generation = ++threadListGeneration.current;
    const params = new URLSearchParams({ page: "true", archived: String(archivedThreads), search: threadQuery });
    if (cursor) params.set("cursor", cursor);
    const response = await api<Thread[] | { threads: Thread[]; pinned?: string[]; nextCursor: string | null }>(`/api/threads?${params}`);
    if (generation !== threadListGeneration.current) return;
    if (!Array.isArray(response) && response.pinned) setPinned(response.pinned);
    const value = (Array.isArray(response) ? response : response.threads).filter((thread) => !unavailableThreadIds.current.has(thread.id));
    const preserveTail = background && paginatedThreadList.current;
    const recentFirst = (a: Thread, b: Thread) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
    setThreads((previous) => cursor
      ? [...previous, ...value.filter((entry) => !previous.some((thread) => thread.id === entry.id))].sort(recentFirst)
      : preserveTail ? [...value, ...previous.filter((thread) => !value.some((entry) => entry.id === thread.id))] : value);
    if (!preserveTail) setThreadCursor(Array.isArray(response) ? null : response.nextCursor);
    if (cursor) paginatedThreadList.current = true;
    else if (!background) paginatedThreadList.current = false;
    if (!selectedThreadRef.current && value[0] && !archivedThreads) setSelected(value[0].id);
  }, [threadQuery, archivedThreads]);
  reloadThreadsRef.current = () => loadThreads(undefined, true);
  useEffect(() => {
    api<{ authenticated: boolean }>("/api/auth/me")
      .then(() => setAuthenticated(true))
      .catch(() => setAuthenticated(false));
  }, []);
  useEffect(() => {
    if (!authenticated) return;
    const timer = setTimeout(() => { void loadThreads().catch((e) => setError(e.message)); }, threadQuery ? 200 : 0);
    return () => { clearTimeout(timer); threadListGeneration.current += 1; };
  }, [authenticated, loadThreads]);
  useEffect(() => {
    // If the saved thread was removed, reset it so the first available recent
    // thread can be selected once the sidebar request has returned. Keeping
    // this recovery here also avoids a permanent blank state after a deleted
    // or expired Codex session.
    if (selected || archivedThreads) return;
    const fallback = threads.find((thread) => !unavailableThreadIds.current.has(thread.id));
    if (fallback) setSelected(fallback.id);
  }, [archivedThreads, selected, threads]);
  useEffect(() => { localStorage.setItem(deviceKey("codex-console-execution-settings"), JSON.stringify(executionSettings)); }, [executionSettings]);
  useEffect(() => { const media = window.matchMedia("(min-width: 1121px)"); const change = () => setDesktopLayout(media.matches); media.addEventListener("change", change); return () => media.removeEventListener("change", change); }, []);
  useEffect(() => {
    const open = (event: Event) => { const id = (event as CustomEvent<unknown>).detail; if (typeof id === "string") { setArchivedThreads(false); setSelected(id); } };
    window.addEventListener("codex-open-thread", open); return () => window.removeEventListener("codex-open-thread", open);
  }, []);
  useEffect(() => {
    if (!authenticated) return;
    api<ModelOption[]>("/api/models")
      .then((value) => {
        setModels(value);
        if (!hadStoredDefaultModel.current) {
          const defaultEntry = value.find((entry) => (entry.profile ?? "api") === "api" && entry.isDefault);
          if (defaultEntry) setDefaultModel(defaultEntry.model);
        }
      })
      .catch(() => setError("无法读取 API 模型列表"));
  }, [authenticated]);
  useEffect(() => {
    if (settingsOpen || newThreadOpen || continueFrom) void refreshProfiles();
  }, [settingsOpen, newThreadOpen, continueFrom, refreshProfiles]);
  useEffect(() => {
    if (!authenticated || !profiles.status?.official.signedIn) {
      setOfficialModels([]);
      return;
    }
    let canceled = false;
    void api<ModelOption[]>("/api/models?profile=official").then((value) => {
      if (!canceled) setOfficialModels(value.map((entry) => ({ ...entry, profile: "official" })));
    }).catch(() => { if (!canceled) setError("无法读取官方模型列表，仍可使用 Codex 默认模型"); });
    return () => { canceled = true; };
  }, [authenticated, profiles.status?.official.signedIn]);
  const addCustomModel = async (model: string, displayName?: string) => {
    const entry = await api<ModelOption>("/api/models/custom", {
      method: "POST",
      body: JSON.stringify({ model, displayName }),
    });
    setModels((current) => current.some((item) => item.model === entry.model) ? current : [...current, entry]);
  };
  const deleteCustomModel = async (model: string) => {
    await api<null>("/api/models/custom", {
      method: "DELETE",
      body: JSON.stringify({ model }),
    });
    setModels((current) => current.filter((entry) => !(entry.isCustom && entry.model === model)));
    setDefaultModel((current) => current === model ? "" : current);
    setThreadModels((current) => Object.fromEntries(Object.entries(current).filter(([, value]) => value !== model)));
  };
  const subscribe = useCallback((threadId: string) => {
    const current = wsRef.current;
    if (current?.readyState === WebSocket.OPEN && subscribedThreadRef.current !== threadId) {
      current.send(JSON.stringify({ type: "subscribe_thread", threadId }));
      subscribedThreadRef.current = threadId;
    }
  }, []);
  useEffect(() => {
    if (!authenticated) return;
    let closed = false;
    const connect = () => {
      const protocol = location.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(`${protocol}//${location.host}${deviceRoot}/ws`);
      wsRef.current = socket;
      subscribedThreadRef.current = null;
      socket.onopen = () => {
        if (closed) return;
        setConnection("live");
        if (selectedThreadRef.current && readyThreadRef.current === selectedThreadRef.current) subscribe(selectedThreadRef.current);
      };
      socket.onclose = () => {
        if (closed) return;
        setConnection("offline");
        setTimeout(connect, 1800);
      };
      socket.onerror = () => setConnection("offline");
      socket.onmessage = (message) => {
        const selected = selectedThreadRef.current;
        let event: Record<string, unknown>;
        try { event = JSON.parse(message.data) as Record<string, unknown>; }
        catch { setError("收到无效的服务器消息，请重新连接"); return; }
        if (!event || typeof event !== "object") return;
        if (event.type === "task_stopped" && !closed) {
          receiveNotification.current(event as TaskStopped);
        } else if (event.type === "thread_snapshot") {
          const data = event.snapshot as Snapshot;
          if (!data?.thread || !Array.isArray(data.items)) { setError("线程数据格式无效，请重新加载"); return; }
          if (event.replacesThreadId === selected) {
            freshThreadRef.current = data.thread.id;
            readyThreadRef.current = data.thread.id;
            selectedThreadRef.current = data.thread.id;
            subscribedThreadRef.current = data.thread.id;
            if (pendingSendRef.current) pendingSendRef.current = { ...pendingSendRef.current, threadId: data.thread.id, editing: null };
            setThreads((items) => [data.thread, ...items.filter((thread) => thread.id !== data.thread.id)]);
            setThreadModels((models) => models[selected!] ? { ...models, [data.thread.id]: models[selected!]! } : models);
            setSelected(data.thread.id);
            setError("旧格式线程不支持原地回退，已创建截至上一轮的重发分支；原线程保持不变。");
          } else if (data.thread.id !== selected) return;
          setSnapshot(data);
          if (data.goalState) goalControlsRef.current.receiveState(data.goalState, data.thread.id);
          setActiveTurnId(data.thread.activeTurnId ?? null);
          setRequests(data.pendingRequests ?? []);
          setConnection("live");
        } else if (event.type === "thread_index_updated") {
          if (event.archived === threadListFilterRef.current.archived) {
            void reloadThreadsRef.current().catch((reason) => setError(reason.message));
          }
        } else if (event.type === "goal_state") {
          if (typeof event.threadId === "string" && event.state && typeof event.state === "object") goalControlsRef.current.receiveState(event.state as GoalState, event.threadId);
        } else if (event.type === "thread_activity") {
          const activity = event.activity as { threadId: string; status: Thread["status"]; activeTurnId?: string; canInterrupt?: boolean; activitySource?: Thread["activitySource"] };
          setThreads((items) => items.map((thread) => thread.id === activity.threadId ? { ...thread, ...activity } : thread));
          if (activity.threadId === selected) {
            setActiveTurnId(activity.activeTurnId ?? null);
            setSnapshot((current) => current ? { ...current, thread: { ...current.thread, ...activity } } : current);
          }
        } else if (event.type === "turn_reload_required" && event.threadId === selected) {
          setSnapshot(current => current && current.thread.id === event.threadId ? { ...current, needsSwitchReload: true } : current);
        } else if (event.type === "turn_control" && event.threadId === selected) {
          setSnapshot(current => current && current.thread.id === event.threadId
            ? { ...current, control: event.control as Snapshot["control"] } : current);
        } else if (event.type === "turn_queued") {
          if (event.threadId === selected && typeof event.queuedId === "string" && typeof event.text === "string") {
            setQueuedTurns((items) => items.some((item) => item.id === event.queuedId) ? items : [...items, { id: event.queuedId as string, text: event.text as string, attachments: [] }]);
            setSnapshot((current) => {
              if (!current) return current;
              const pending = current.items.find((item) => item.kind === "user" && item.id.startsWith("local-user-") && !item.queueId && (!event.text || item.text === event.text));
              return pending ? { ...current, items: current.items.map((item) => item.id === pending.id ? { ...item, queueId: event.queuedId as string } : item) } : current;
            });
            pendingSendRef.current = null;
          }
        } else if (event.type === "turn_dequeued") {
          if (event.threadId === selected && typeof event.queuedId === "string") {
              setQueuedTurns((items) => items.filter((item) => item.id !== event.queuedId));
              setSnapshot((current) => current ? { ...current, items: current.items.map((item) => item.queueId === event.queuedId ? { ...item, queueId: undefined } : item) } : current);
            }
        } else if (event.type === "turn_queue_state") {
          if (event.threadId === selected && Array.isArray(event.queue)) {
            updateQueue(
              event.queue.filter(
                (item): item is QueueEntry =>
                  Boolean(item) &&
                  typeof item === "object" &&
                  typeof (item as Record<string, unknown>).id === "string" &&
                  typeof (item as Record<string, unknown>).text === "string",
              ),
            );
          }
        } else if (event.type === "interrupt_requested") {
          if (event.threadId === selected) setError("已向当前 Codex 窗口发送中止请求");
        } else if (event.type === "server_request") {
          if (typeof event.threadId === "string" && event.threadId !== selected) return;
          const request = event.request as RequestItem;
          if (!request || request.id === undefined) return;
          setRequests((items) =>
            items.some((item) => item.id === request.id)
              ? items
              : [...items, request],
          );
        } else if (event.type === "thread_event") {
          const threadId =
            typeof event.threadId === "string" ? event.threadId : undefined;
          const inner = event.event as TimelineEvent;
          if ((threadId && threadId !== selected) || typeof inner?.method !== "string") return;
          try { applyEventRef.current(inner); }
          catch { setError("无法显示一条会话事件，后续消息仍会继续接收"); }
        } else if (event.type === "profile_changed") {
          void refreshProfiles(event.failed === true);
        } else if (event.type === "server_unavailable") {
          setConnection("offline");
          setError("Codex 服务正在重连，请稍后重试");
        } else if (event.type === "error") {
          const message = String(
            (event.error as Record<string, unknown>)?.message ?? "操作失败",
          );
          if (!event.threadId || event.threadId === selected) {
            appendTimelineError(message, typeof event.turnId === "string" ? event.turnId : undefined);
            const pending = pendingSendRef.current;
            if (pending?.threadId === selected) {
              setInput(pending.text);
              setEditingLastMessage(event.error && (event.error as Record<string, unknown>).code === "retry_failed" ? null : pending.editing);
              pendingSendRef.current = null;
            }
          } else {
            setError(message);
          }
        }
      };
    };
    connect();
    return () => {
      closed = true;
      wsRef.current?.close();
    };
  }, [authenticated, subscribe, appendTimelineError, updateQueue, refreshProfiles, receiveNotification]);
  const applyEvent = (event: TimelineEvent) => {
    if (event.method === "thread/goal/updated" || event.method === "thread/goal/cleared") {
      if (selectedThreadRef.current) goalControlsRef.current.receiveEvent(event, selectedThreadRef.current);
      return;
    }
    const params = event.params ?? {};
    if (event.method === "thread/name/updated" && typeof params.threadName === "string") {
      setThreads((threads) => threads.map((thread) => thread.id === selectedThreadRef.current ? { ...thread, title: params.threadName as string } : thread));
      setSnapshot((current) => current ? { ...current, thread: { ...current.thread, title: params.threadName as string } } : current);
      return;
    }
    if (event.method === "thread/settings/updated") {
      setSnapshot((current) => current ? { ...current, thread: { ...current.thread, runtimeSettings: runtimeSettingsFromRaw(params.threadSettings) } } : current);
      return;
    }
    if (event.method === "model/rerouted") {
      setSnapshot((current) => current ? { ...current, thread: { ...current.thread, runtimeSettings: { ...current.thread.runtimeSettings, model: typeof params.toModel === "string" ? params.toModel : undefined, reroutedFrom: typeof params.fromModel === "string" ? params.fromModel : undefined, rerouteReason: typeof params.reason === "string" ? params.reason : undefined } } } : current);
      return;
    }
    if (event.method === "thread/compacted") { setSnapshot((current) => current ? { ...current, compaction: "completed" } : current); return; }
    const eventCreatedAt = itemStartedAtFromRaw(params) ?? event.receivedAt ?? new Date().toISOString();
    const turnObject =
      params.turn && typeof params.turn === "object"
        ? (params.turn as Record<string, unknown>)
        : undefined;
    const eventTurnId = typeof params.turnId === "string"
      ? params.turnId
      : typeof turnObject?.id === "string"
        ? turnObject.id
        : undefined;
    if (event.method === "error" || event.method === "thread/realtime/error") {
      const message = codexErrorText(params);
      const willRetry = params.willRetry === true;
      appendTimelineError(message, eventTurnId, !willRetry);
      setActiveTurnId((current) => willRetry ? current : eventTurnId && current && eventTurnId !== current ? current : null);
      return;
    }
    if (event.method === "serverRequest/resolved") {
      const requestId = params.requestId;
      if (typeof requestId === "string" || typeof requestId === "number") {
        setRequests((items) => items.filter((item) => item.id !== requestId));
      }
      return;
    }
    if (event.method === "configWarning" || event.method === "deprecationNotice") {
      setError(typeof params.message === "string" ? params.message : "Codex 报告了配置或兼容性警告");
      return;
    }
    if (event.method === "server/exit") {
      setConnection("offline");
      appendTimelineError("Codex app-server 已退出，请重新连接或重试发送");
      setActiveTurnId(null);
      return;
    }
    if (event.method === "turn/started")
      { setActiveTurnId(eventTurnId ?? null); pendingSendRef.current = null; }
    if (event.method === "turn/completed" || event.method === "turn/interrupted" || event.method === "turn/interrupt")
      setActiveTurnId((current) => eventTurnId && current && eventTurnId !== current ? current : null);
    if (event.method === "turn/completed") {
      setRequests([]);
      const terminalStatus = typeof turnObject?.status === "string" ? turnObject.status : "completed";
      if (terminalStatus === "failed" || terminalStatus === "systemError") {
        appendTimelineError(codexErrorText({ error: turnObject?.error }), eventTurnId);
      }
    }
    const update = (current: Snapshot): Snapshot => {
      const currentTurnId = current.thread.activeTurnId ?? activeTurnId ?? undefined;
      const isTerminalTurnEvent = event.method === "turn/completed" || event.method === "turn/interrupted" || event.method === "turn/interrupt";
      // Ignore a late completion for an older turn so it cannot make a newer
      // queued turn appear idle.
      if (isTerminalTurnEvent && eventTurnId && currentTurnId && eventTurnId !== currentTurnId) return current;
      let items = [...current.items];
      let changedFiles = [...(current.changedFiles ?? [])];
      let diff = current.diff;
      let plan = current.plan;
      let tokenUsage = current.tokenUsage;
      const itemId = String(
        params.itemId ?? params.id ?? `event-${Date.now()}`,
      );
      if (event.method === "item/agentMessage/delta") {
        const index = items.findIndex((item) => item.id === itemId);
        if (index >= 0)
          items[index] = {
            ...items[index]!,
            text: `${items[index]!.text ?? ""}${String(params.delta ?? params.text ?? "")}`,
          };
        else
          items.push({
            id: itemId,
            kind: "agent",
            turnId: eventTurnId ?? currentTurnId,
            createdAt: eventCreatedAt,
            text: String(params.delta ?? params.text ?? ""),
          });
      } else if (
        event.method === "item/reasoning/summaryTextDelta" ||
        event.method === "item/reasoning/textDelta"
      ) {
        const index = items.findIndex((item) => item.id === itemId);
        if (index >= 0)
          items[index] = {
            ...items[index]!,
            text: `${items[index]!.text ?? ""}${String(params.delta ?? params.text ?? "")}`,
          };
        else
          items.push({
            id: itemId,
            kind: "reasoning",
            createdAt: eventCreatedAt,
            title: "Reasoning",
            text: String(params.delta ?? params.text ?? ""),
          });
      } else if (event.method === "item/plan/delta") {
        const index = items.findIndex((item) => item.id === itemId);
        if (index >= 0) items[index] = { ...items[index]!, text: `${items[index]!.text ?? ""}${String(params.delta ?? "")}` };
        else items.push({ id: itemId, kind: "plan", createdAt: eventCreatedAt, title: "Plan", status: "inProgress", text: String(params.delta ?? "") });
      } else if (event.method === "item/commandExecution/outputDelta" || event.method === "command/exec/outputDelta") {
        const index = items.findIndex((item) => item.id === itemId);
        if (index >= 0)
          items[index] = {
            ...items[index]!,
            output: `${items[index]!.output ?? ""}${String(params.delta ?? params.output ?? "")}`,
          };
        else
          items.push({
            id: itemId,
            kind: "command",
            createdAt: eventCreatedAt,
            title: "Command",
            status: "inProgress",
            output: String(params.delta ?? params.output ?? ""),
          });
      } else if (event.method === "item/fileChange/outputDelta") {
        const index = items.findIndex((item) => item.id === itemId);
        if (index >= 0)
          items[index] = {
            ...items[index]!,
            diff: `${items[index]!.diff ?? ""}${String(params.delta ?? "")}`,
          };
        else
          items.push({
            id: itemId,
            kind: "file_change",
            createdAt: eventCreatedAt,
            title: "File change",
            status: "inProgress",
            diff: String(params.delta ?? ""),
          });
      } else if (
        (event.method === "item/started" || event.method === "item/completed") &&
        params.item &&
        typeof params.item === "object"
      ) {
        const raw = params.item as Record<string, unknown>;
        const rawType = String(raw.type ?? "unknown");
        const changes = Array.isArray(raw.changes)
          ? raw.changes.filter(
              (change): change is Record<string, unknown> =>
                Boolean(change) && typeof change === "object",
            )
          : [];
        const summary = Array.isArray(raw.summary)
          ? raw.summary.filter((value) => typeof value === "string").join("\n")
          : "";
        const mapped: Item = {
          id: String(raw.id ?? itemId),
          turnId: eventTurnId ?? currentTurnId,
          createdAt: itemStartedAtFromRaw(raw) ?? items.find((item) => item.id === String(raw.id ?? itemId))?.createdAt ?? eventCreatedAt,
          kind: rawType === "agentMessage"
            ? "agent"
            : rawType === "reasoning"
              ? "reasoning"
              : rawType === "commandExecution"
                ? "command"
                : rawType === "fileChange"
                  ? "file_change"
                  : rawType === "plan"
                    ? "plan"
                    : rawType.toLowerCase().includes("mcp") || rawType === "dynamicToolCall" || rawType === "functionCallOutput"
                      ? "mcp"
                      : rawType === "userMessage"
                        ? "user"
                        : "unknown",
          title: rawType === "commandExecution" ? "Command" : rawType === "fileChange" ? `${changes.length || 1} file change${changes.length === 1 ? "" : "s"}` : rawType === "reasoning" ? "Reasoning" : typeof raw.tool === "string" ? raw.tool : typeof raw.name === "string" ? raw.name : rawType,
          ...(rawType === "userMessage" ? userAttachments(raw.content) : {}),
          text: (textFromRawItem(raw) ?? summary) || undefined,
          command: typeof raw.command === "string" ? raw.command : undefined,
          output:
            typeof raw.aggregatedOutput === "string"
              ? raw.aggregatedOutput
              : undefined,
          path: typeof changes[0]?.path === "string" ? changes[0].path : undefined,
          diff: changes.map((change) => typeof change.diff === "string" ? change.diff : "").filter(Boolean).join("\n") || undefined,
          status: typeof raw.phase === "string"
            ? raw.phase
            : typeof raw.status === "string"
              ? raw.status
              : event.method === "item/started"
                ? "inProgress"
                : undefined,
        };
        Object.assign(mapped, structuredItem(raw) ?? {});
        if (typeof raw.path === "string" || typeof raw.savedPath === "string") mapped.path = String(raw.savedPath ?? raw.path);
        if (typeof raw.durationMs === "number") mapped.durationMs = raw.durationMs;
        if (typeof raw.exitCode === "number") mapped.exitCode = raw.exitCode;
        if (mapped.kind === "compaction") { mapped.status = event.method === "item/completed" ? "completed" : "inProgress"; mapped.text = event.method === "item/completed" ? "上下文压缩完成" : "正在压缩上下文"; }
        const mergedItems = mergeTimelineItem(items, mapped);
        items = mergedItems;
        for (const change of changes) {
          if (typeof change.path !== "string") continue;
          const existing = changedFiles.find((file) => file.path === change.path);
          const status = changeStatusFromRaw(change.kind) ?? mapped.status;
          if (existing) existing.status = status;
          else changedFiles.push({ path: change.path, status });
        }
        if (mapped.diff) diff = mapped.diff;
      } else if (event.method === "turn/diff/updated") {
        if (typeof params.diff === "string") diff = params.diff;
      } else if (event.method === "turn/plan/updated") {
        plan = planFromRaw(params.plan);
      } else if (event.method === "thread/tokenUsage/updated") {
        const usage = params.tokenUsage;
        tokenUsage = tokenUsageFromRaw(usage) ?? tokenUsage;
      }
      const thread = { ...current.thread };
      if (event.method === "thread/status/changed") {
        const rawStatusObject = params.status && typeof params.status === "object" ? params.status as Record<string, unknown> : undefined;
        const activeFlags = Array.isArray(rawStatusObject?.activeFlags) ? rawStatusObject.activeFlags : [];
        const rawStatus = typeof params.status === "string" ? params.status : rawStatusObject ? String(rawStatusObject.type ?? "") : "";
        const statusWithFlags = rawStatus === "active" && activeFlags.includes("waitingOnApproval") ? "waiting_approval" : rawStatus === "active" && activeFlags.includes("waitingOnUserInput") ? "waiting_input" : rawStatus;
        const nextStatus = statusWithFlags === "active" ? "running" : statusWithFlags === "idle" || statusWithFlags === "notLoaded" ? "idle" : statusWithFlags.includes("approval") ? "waiting_approval" : statusWithFlags.includes("userInput") ? "waiting_input" : statusWithFlags === "systemError" ? "failed" : statusWithFlags ? statusWithFlags as Thread["status"] : thread.status;
        // app-server emits idle immediately before turn/completed. Keep the
        // active state until that terminal event arrives.
        if (!(nextStatus === "idle" && currentTurnId)) thread.status = nextStatus;
      }
      if (event.method === "turn/started") {
        thread.status = "running";
        thread.activeTurnId = eventTurnId;
        thread.canInterrupt = true;
        thread.activitySource = "console";
      }
      if (event.method === "turn/completed") {
        const terminalStatus = typeof turnObject?.status === "string" ? turnObject.status : "completed";
        thread.status = terminalStatus === "interrupted" ? "interrupted" : terminalStatus === "failed" || terminalStatus === "systemError" ? "failed" : "completed";
        thread.activeTurnId = undefined;
        thread.canInterrupt = false;
        thread.activitySource = undefined;
        const finalAgent = [...items].reverse().find((item) => item.kind === "agent");
        if (terminalStatus === "completed" && finalAgent && (!finalAgent.status || finalAgent.status === "inProgress")) {
          items = items.map((item) => item.id === finalAgent.id ? { ...item, status: "final_answer" } : item);
        }
      }
      if (event.method === "turn/interrupted" || event.method === "turn/interrupt") {
        thread.status = "interrupted";
        thread.activeTurnId = undefined;
        thread.canInterrupt = false;
        thread.activitySource = undefined;
      }
      const compaction = (event.method === "item/started" || event.method === "item/completed") && (params.item as { type?: string } | undefined)?.type === "contextCompaction" ? (event.method === "item/completed" ? "completed" : "running") : event.method === "turn/completed" && current.compaction === "running" ? (thread.status === "completed" ? "completed" : "failed") : current.compaction;
      const lastTurn = isTerminalTurnEvent || event.method === "turn/started"
        ? { lastTurnId: eventTurnId ?? currentTurnId, lastTurnStatus: thread.status } : {};
      return { ...current, ...lastTurn, thread, items, changedFiles, diff, plan, tokenUsage, compaction };
    };
    // React may run an updater after the WebSocket callback has returned.
    setSnapshot((current) => {
      if (!current) return current;
      try { return update(current); }
      catch {
        const raw = params.item as { id?: unknown } | undefined;
        const id = typeof raw?.id === "string" ? raw.id : `unreadable-${eventCreatedAt}`;
        const fallback: Item = { id, kind: "unknown", turnId: eventTurnId, createdAt: eventCreatedAt, title: "这条消息无法显示" };
        return { ...current, items: mergeTimelineItem(current.items, fallback) };
      }
    });
  };
  applyEventRef.current = applyEvent;
  useEffect(() => {
    readyThreadRef.current = null;
    if (!selected || !authenticated) return;
    setEditingLastMessage(null);
    const draft = branchDraftRef.current?.threadId === selected ? branchDraftRef.current : null;
    // The composer can receive keystrokes before the first thread list returns.
    // Only reset an existing draft on a subsequent switch or an explicit fork.
    if (composerInitialized.current || draft) setInput(draft?.text ?? "");
    composerInitialized.current = true;
    branchDraftRef.current = null;
    if (!draft?.keepAttachments) clearAttachments();
    setQueuedTurns([]);
    if (freshThreadRef.current === selected) {
      freshThreadRef.current = null;
      readyThreadRef.current = selected;
      subscribe(selected);
      return;
    }
    setSnapshot(null);
    let cancelled = false;
    api<Snapshot>(`/api/threads/${encodeURIComponent(selected)}`)
      .then((value) => {
        if (cancelled || selectedThreadRef.current !== selected) return;
        if (value?.thread?.id !== selected || !Array.isArray(value.items)) throw new Error("线程数据格式无效，请重新加载");
        readyThreadRef.current = selected;
        setSnapshot(value);
        setRequests(value.pendingRequests ?? []);
        subscribe(selected);
      })
      .catch((e) => {
        if (cancelled) return;
        if (e instanceof ApiError && e.status === 404 && restoredThreadId.current === selected) {
          unavailableThreadIds.current.add(selected);
          restoredThreadId.current = null;
          selectedThreadRef.current = null;
          setSelected(null);
        }
        setError(e.message);
      });
    return () => { cancelled = true; };
  }, [selected, authenticated, subscribe, clearAttachments]);
  useEffect(() => {
    setBranchTarget((current) => current?.threadId === selected ? current : null);
    setContinueFrom((id) => id === selected ? id : null);
    setPermissionsFor((id) => id === selected ? id : null);
  }, [selected]);
  const removeAttachment = (id: string) => {
    setAttachments((items) => {
      const removed = items.find((item) => item.id === id);
      if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
      return items.filter((item) => item.id !== id);
    });
  };
  const uploadFiles = async (fileList: FileList | readonly File[] | null) => {
    if (!fileList?.length || activeUpload.current) return;
    if (editingLastMessage) {
      setError("编辑并重新发送最近消息时暂不支持添加附件");
      return;
    }
    const files = Array.from(fileList);
    if (files.length + attachments.length > 8) {
      setError("每条消息最多添加 8 个附件");
      return;
    }
    const threadId = selectedThreadRef.current;
    setError("");
    try {
      await uploadAttachments<UploadAttachment>(files, (file) =>
        `/api/uploads?name=${encodeURIComponent(file.name)}&mime=${encodeURIComponent(file.type || "application/octet-stream")}`,
      (attachment, file) => {
        if (selectedThreadRef.current !== threadId) return;
        const item = {
          ...attachment,
          previewUrl: attachment.kind === "image" ? URL.createObjectURL(file) : undefined,
        };
        setAttachments((items) => [...items, item]);
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "附件上传失败");
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };
  const attachmentDropBlocked = uploading ? "请等待当前附件上传完成"
    : editingLastMessage ? "编辑并重新发送最近消息时暂不支持添加附件"
    : attachments.length >= 8 ? "每条消息最多添加 8 个附件"
    : undefined;
  const attachmentDrop = useFileDrop((files) => void uploadFiles(files), setError, attachmentDropBlocked);
  const held = taskHeld(snapshot?.control);
  const send = async (enqueue = false) => {
    if (resumingStopped) return;
    const text = composerDraft.read().trim();
    if (enqueue && !text && !attachments.length) {
      composerRef.current?.focus();
      setError("请先输入要在当前任务完成后执行的指令");
      return;
    }
    if (
      (!text && attachments.length === 0) ||
      activeUpload.current ||
      !selected ||
      snapshot?.thread.id !== selected ||
      !wsRef.current ||
      wsRef.current.readyState !== WebSocket.OPEN
    )
      return;
    if (!enqueue && isTurnActiveStatus(snapshot?.thread.status) && snapshot?.thread.activitySource !== "external" && !activeTurnId) {
      setError("当前 Turn 尚未报告 ID，请稍候再试");
      return;
    }
    if (editingLastMessage && isTurnActiveStatus(snapshot?.thread.status)) {
      setError("请先中止当前运行，再编辑并重新发送最近消息");
      return;
    }
    setBusy(true);
    setError("");
    pendingSendRef.current = { threadId: selected, text, editing: editingLastMessage };
    setInput("");
    const outgoingAttachments = attachments.map(({ previewUrl: _previewUrl, ...attachment }) => attachment);
    const actionType = editingLastMessage
      ? "retry_last_turn"
      : enqueue || held ? "queue_turn"
      : isTurnActiveStatus(snapshot?.thread.status)
        ? snapshot?.thread.status !== "running" || snapshot?.thread.activitySource === "external"
          ? "queue_turn"
          : "steer_turn"
        : "start_turn";
    if (actionType === "retry_last_turn" && editingLastMessage) {
      setSnapshot((current) => {
        if (!current) return current;
        return {
          ...current,
          items: current.items.map((item) =>
            item.id === editingLastMessage.itemId
              ? { ...item, text }
              : item,
          ),
        };
      });
    } else {
      const optimisticItem = createOptimisticUserItem(text);
      optimisticItem.attachments = outgoingAttachments;
      setSnapshot((current) => current
        ? { ...current, items: [...current.items, optimisticItem] }
        : current);
      followSend.current?.();
    }
    wsRef.current.send(JSON.stringify({
      type: actionType,
      threadId: selected,
      turnId: activeTurnId,
      text,
      attachments: outgoingAttachments,
      model: selectedModel || undefined,
      ...(executionSettings[selected] ?? {}),
    }));
    clearAttachments();
    setEditingLastMessage(null);
    setBusy(false);
  };
  const createThread = async (options: {
    effort?: string;
    cwd: string;
    model?: string;
    sandbox?: string;
    approvalPolicy?: string;
    profile?: "api" | "official";
  }) => {
    const value = await api<Snapshot>("/api/threads", {
      method: "POST",
      body: JSON.stringify(options),
    });
    setArchivedThreads(false);
    setSelectedArchived(false);
    if (!value?.thread?.id || !Array.isArray(value.items)) throw new Error("未收到新线程信息");
    setExecutionSettings(items => ({ ...items, [value.thread.id]: { effort: options.effort } }));
    setThreadModels((items) => ({ ...items, [value.thread.id]: options.model ?? "" }));
    setRequests(value.pendingRequests ?? []);
    setActiveTurnId(value.thread.activeTurnId ?? null);
    freshThreadRef.current = value.thread.id;
    setSnapshot(value);
    setThreads((items) => [value.thread, ...items]);
    setSelected(value.thread.id);
    setDrawerOpen(false);
    setNewThreadOpen(false);
  };
  const openFork = (fork: Snapshot, sourceId: string, draft = "", continuation?: ContinuationInput) => {
    setThreads((current) => [fork.thread, ...current.filter((thread) => thread.id !== fork.thread.id)]);
    setThreadModels((current) => ({ ...current, [fork.thread.id]: continuation ? continuation.model ?? "" :
      current[sourceId] ?? (fork.thread.profile === "official" ? "" : defaultModel) }));
    if (!continuation) setExecutionSettings((current) => current[sourceId] ? { ...current, [fork.thread.id]: { ...current[sourceId] } } : current);
    // A slow fork request must not pull the user back from another conversation.
    if (selectedThreadRef.current !== sourceId) return;
    freshThreadRef.current = fork.thread.id;
    branchDraftRef.current = { threadId: fork.thread.id, text: draft, keepAttachments: Boolean(continuation) };
    selectedThreadRef.current = fork.thread.id;
    pendingSendRef.current = null;
    setArchivedThreads(false); setSelectedArchived(false);
    setRequests(fork.pendingRequests ?? []); setActiveTurnId(fork.thread.activeTurnId ?? null);
    setSnapshot(fork); setSelected(fork.thread.id);
    setError("");
  };
  const beginBranch = useCallback((item: Item) => {
    const current = snapshotRef.current;
    if (!current || !item.turnId) return;
    const prompt = current.items.find((candidate) => candidate.turnId === item.turnId && candidate.kind === "user")?.text ?? "";
    setBranchTarget({ threadId: current.thread.id, item, prompt });
  }, []);
  const respond = async (request: RequestItem, decision: string) => {
    let response: Record<string, unknown>;
    try { response = responseForRequest(request, decision); }
    catch { setError("请输入有效的 JSON 回答"); return; }
    if (wsRef.current?.readyState !== WebSocket.OPEN) { setError("连接已断开，请稍后重试"); return; }
    wsRef.current?.send(
      JSON.stringify({
        type: "respond_request",
        threadId: selected,
        requestId: request.id,
        response,
      }),
    );
    setRequests((items) => items.filter((item) => item.id !== request.id));
  };
  const interrupt = () => {
    if (!selected || !isTurnActiveStatus(snapshot?.thread.status)) {
      return;
    }
    wsRef.current?.send(
      JSON.stringify({
        type: "interrupt_turn",
        threadId: selected,
        turnId: activeTurnId ?? "",
      }),
    );
  };
  const managed = snapshot?.thread.activitySource !== "external";
  const currentSettings = effectiveSettings(snapshot);
  const taskCommand = async (body: object, live = false) => {
    if (!selected || snapshot?.thread.id !== selected) throw new Error("请先打开会话");
    const control = await api<Snapshot["control"]>("/api/threads/" + encodeURIComponent(selected) + (live ? "/turn-settings" : "/control"), {
      method: live ? "PATCH" : "POST", body: JSON.stringify(body),
    });
    setSnapshot(current => current?.thread.id === selected && current.control === snapshot.control
      ? { ...current, control: control ?? undefined } : current);
  };
  const stoppedTurn = snapshot && snapshot.thread.id === selected && !selectedArchived && managed &&
    !turnIsActive && !editingLastMessage && snapshot.compaction !== "running" && !requests.length &&
    snapshot.lastTurnStatus === "interrupted" && (!snapshot.control || snapshot.control.phase === "idle" ||
      (snapshot.control.phase === "blocked" && snapshot.control.turnId === snapshot.lastTurnId))
    ? snapshot.lastTurnId : undefined;
  const resumeStopped = async () => {
    if (!stoppedTurn || resumingStopped) return;
    setResumingStopped(true);
    setError("");
    try { await taskCommand({ action: "continue", turnId: stoppedTurn }); }
    catch (e) {
      if (selectedThreadRef.current === selected) setError(e instanceof Error ? e.message : "继续执行失败");
    } finally { setResumingStopped(false); }
  };
  const taskControls = snapshot && selected === snapshot.thread.id && !selectedArchived &&
    <TaskControls key={selected} snapshot={snapshot} running={turnIsActive} models={activeModels}
      onContinueStopped={stoppedTurn ? resumeStopped : undefined} resumingStopped={resumingStopped}
      draft={composerDraft} hasAttachments={!!attachments.length}
      activeId={activeTurnId ?? undefined} queued={queuedTurns.length} showQueue={() => setContextTab("queue")}
      onQueue={snapshot.thread.status === "running" && !editingLastMessage && !uploading ? () => void send(true) : undefined}
      enqueue={async text => {
        const queue = await api<QueueEntry[]>("/api/threads/" + encodeURIComponent(selected) + "/queue", {
          method: "POST", body: JSON.stringify({ text, model: selectedModel || undefined, ...executionSettings[selected] }),
        });
        if (selectedThreadRef.current === selected) setQueuedTurns(current => current === queuedTurns ? queue : current);
      }}
      reload={async () => {
        await api("/api/threads/" + encodeURIComponent(selected) + "/reload-switching", { method: "POST", body: "{}" });
      }}
      command={taskCommand} />;
  const sideChat = snapshot && selected === snapshot.thread.id &&
    <SideChat key={selected} active={contextTab === "ask" && (desktopLayout ? !rightSidebarCollapsed : contextOpen)}
      threadId={selected} disabled={!managed || selectedArchived} api={api}
      render={text => <MermaidTheme value={theme}><MessageMarkdown text={text} cwd={snapshot.thread.cwd} onOpenFile={setPreviewEntry} /></MermaidTheme>} />;
  if (authenticated === null)
    return (
      <div className="loading-screen">
        <LoaderCircle className="spin" size={22} />
      </div>
    );
  if (!authenticated) return <Login onLogin={() => setAuthenticated(true)} />;
  const continueBlocked = selectedArchived ? "请先恢复归档线程" :
    turnIsActive || snapshot?.compaction === "running" || queuedTurns.length || requests.length
      ? "请先结束当前任务并处理排队指令和待处理请求" :
    editingLastMessage || uploading || busy ? "请先完成消息编辑、发送或上传" : undefined;
  const currentModelLabel =
    activeModels.find((entry) => entry.model === selectedModel)?.displayName ??
    (selectedModel || currentThread?.model || "Codex");
  const openGoalPanel = () => {
    setContextTab("goal");
    if (window.matchMedia("(min-width: 1121px)").matches) setRightSidebarCollapsed(false);
    else setContextOpen(true);
  };
  return (
    <SidebarLayout leftCollapsed={leftSidebarCollapsed} rightCollapsed={rightSidebarCollapsed}>
      {wallpaper.background}
      {advanced && <AdvancedSearch api={api} initial={threadQuery} archived={archivedThreads} threads={threads}
        official={!!profiles.status?.official.proxyConfigured} planner={preferredAccount(threadDefaults.account, profiles.status)}
        close={() => setAdvanced(false)} open={(hit, archived) => {
          setAdvanced(false);
          setDrawerOpen(false);
          setThreadQuery("");
          setArchivedThreads(archived);
          setSelectedArchived(archived);
          setSelected(hit.id);
        }}/>}
      <ThreadDrawer
        pinned={pinned} onPin={(id, value) => {
          void api<string[]>("/api/threads/" + encodeURIComponent(id) + "/pin", {
            method: "POST", body: JSON.stringify({ pinned: value }),
          }).then(setPinned).catch(e => setError(e.message));
        }}
        onAdvanced={() => setAdvanced(true)}
        threads={threads}
        selected={selected}
        onSelect={(id) => { setSelectedArchived(archivedThreads); setSelected(id); }}
        onCreate={() => setNewThreadOpen(true)}
        onSettings={() => { setSettingsOpen(true); setDrawerOpen(false); }}
        onCollapse={() => setLeftSidebarCollapsed(true)}
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        query={threadQuery}
        onQuery={setThreadQuery}
        archived={archivedThreads}
        onArchived={setArchivedThreads}
        nextCursor={threadCursor}
        onMore={() => { if (threadCursor) void loadThreads(threadCursor).catch((reason) => setError(reason.message)); }}
        onRefresh={() => {
          void api("/api/threads/refresh", { method: "POST", body: JSON.stringify({ archived: archivedThreads }) })
            .then(() => loadThreads()).catch((reason) => setError(reason.message));
        }}
      />
      <main className="main-column">
        <header className="topbar">
          {leftSidebarCollapsed && <button className="icon-button desktop-only" onClick={() => setLeftSidebarCollapsed(false)} aria-label="打开线程侧栏" title="打开线程侧栏"><PanelLeftOpen size={19} /></button>}
          <button
            className="icon-button mobile-only"
            onClick={() => setDrawerOpen(true)}
            aria-label="打开线程列表"
          >
            <Menu size={20} />
          </button>
          <div className="topbar-title">
            <span className="eyebrow">WORKSPACE</span>
            <h2>{currentTitle ?? "选择一个线程"}</h2>
          </div>
          <div className="topbar-actions">
            <button className="icon-button" disabled={!snapshot} onClick={() => setThreadActionsOpen(true)} aria-label="线程操作" title="查看对话 ID、权限、重命名、分支和归档"><MoreHorizontal size={18} /></button>
            <button className="icon-button" disabled={!selected} onClick={openGoalPanel} aria-label="打开目标控制" title="目标模式"><Target size={18} /></button>
            <span className={`connection-label ${connection}`}>
              <span className="connection-dot" />
              {connection === "live"
                ? "已连接"
                : connection === "offline"
                  ? "重连中"
                  : "连接中"}
            </span>
            <button
              className="icon-button"
              onClick={() => setTheme((value) => value === "dark" ? "light" : "dark")}
              aria-label={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
              title={theme === "dark" ? "浅色主题" : "深色主题"}
            >
              {theme === "dark" ? <Sun size={18} /> : <Moon size={18} />}
            </button>
            <button
              className="icon-button"
              onClick={() => {
                if (window.matchMedia("(min-width: 1121px)").matches) setRightSidebarCollapsed((value) => !value);
                else setContextOpen(true);
              }}
              aria-label="切换上下文侧栏"
              title="切换上下文侧栏"
            >
              <PanelRight size={18} />
            </button>
            <button className="icon-button" onClick={() => setSettingsOpen(true)} aria-label="打开设置">
              <Settings size={18} />
            </button>
          </div>
        </header>
        <div className="thread-meta">
          <StatusPill status={currentThread?.status ?? "unknown"} />
          {currentThread && <button className={`profile-pill ${currentThread.profile === "official" ? "official" : "api"}`}
            disabled={!snapshot} title="切换账号续聊" aria-label={`切换账号续聊，当前为${currentThread.profile === "official" ? "官方账号" : "API 账号"}`}
            onClick={() => setContinueFrom(currentThread.id)}>
            {currentThread.profile === "official" ? "官方账号" : "API 账号"}<ArrowRightLeft size={12} />
          </button>}
          {snapshot && <Subagents key={snapshot.thread.id} threadId={snapshot.thread.id}
            items={snapshot.items} api={api} active={turnIsActive}
            renderText={text => <MessageMarkdown text={text} cwd={snapshot.thread.cwd} />}
            renderTimeline={(view, onOpenFile) => <MermaidTheme value={theme}>
              <ConversationTimeline key={view.id} items={view.items!} threadId={view.id}
                parentThreadId={snapshot.thread.id} cwd={view.cwd ?? snapshot.thread.cwd}
                summary={false} paginated={Boolean(view.paginated)} isRunning={view.status === "running"}
                canEditLastMessage={false} editUnavailableReason="" onOpenFile={onOpenFile} />
            </MermaidTheme>} />}
          <span className="meta-divider" />
          <span title="Codex 当前运行模型">{currentSettings.model ?? currentModelLabel}</span>
          {currentSettings.effort && <span>{currentSettings.effort}</span>}
          {snapshot?.thread.runtimeSettings?.mode && <span>{snapshot.thread.runtimeSettings.mode}</span>}
          <span className="meta-divider" />
          <span className="cwd-label">
            <Folder size={13} />
            {currentThread?.cwd ?? "本机工作区"}
          </span>
          <button
            className="meta-settings"
            onClick={() => {
              setContextTab("files");
              setContextOpen(true);
            }}
          >
            <Folder size={14} />
            文件
          </button>
        </div>
        {goalControls.state?.goal && <button className="goal-summary" onClick={openGoalPanel} aria-label="查看当前目标">
          <Target size={15} /><span className={`goal-status ${goalControls.state.goal.status}`}>{goalStatusLabels[goalControls.state.goal.status]}</span><span className="goal-summary-objective">{goalControls.state.goal.objective}</span>
        </button>}
        {!snapshot ? <div className="timeline"><div className="loading-state">
          <LoaderCircle className="spin" size={19} />正在加载线程
        </div></div> : <MermaidTheme value={theme}>
          <ConversationTimeline key={snapshot.thread.id} followSend={followSend}
            items={snapshot.items} threadId={snapshot.thread.id} cwd={snapshot.thread.cwd}
            summary={snapshot.historyDetail === "summary"} paginated={snapshot.thread.historyMode === "paginated"}
            isRunning={turnIsActive} canEditLastMessage={snapshot.thread.canRetry === true}
            editUnavailableReason="该线程仍被另一个 Codex 窗口占用，请关闭原窗口或从本控制台打开后再编辑"
            onEdit={beginEditLastMessage} onOpenFile={setPreviewEntry} onBranch={beginBranch}
            branchDisabledReason={turnIsActive || snapshot.compaction === "running" || queuedTurns.length ? "请先结束当前任务并处理排队指令，再创建分支" : selectedArchived ? "请先恢复归档线程" : undefined}
          />
        </MermaidTheme>}
        <div className="composer-wrap">
          {requests[0] && (
            <ApprovalBar key={requests[0].id} request={requests[0]} onRespond={respond} />
          )}
          <div className="composer" {...attachmentDrop.handlers}>
            <ComposerGrip draft={composerDraft} thread={selected} />
            {attachmentDrop.dragging && <FileDropHint message={attachmentDropBlocked ?? "松开以上传为对话附件"} />}
            {editingLastMessage && (
              <div className="composer-edit-banner">
                <RotateCcw size={14} />
                <span>正在编辑最近一次消息。发送后会回退最后一个 Turn 并重新执行。</span>
                <button onClick={() => { setEditingLastMessage(null); setInput(""); }} aria-label="取消编辑"><X size={14} /></button>
              </div>
            )}
            {attachments.length > 0 && (
              <div className="attachment-strip" aria-label="已添加附件">
                {attachments.map((attachment) => (
                  <div className={`attachment-chip ${attachment.kind}`} key={attachment.id}>
                    {attachment.previewUrl ? (
                      <img src={attachment.previewUrl} alt="" />
                    ) : (
                      <span className="attachment-icon"><FileIcon size={16} /></span>
                    )}
                    <span className="attachment-copy">
                      <strong>{attachment.name}</strong>
                      <small>{attachment.size < 1024 * 1024 ? `${Math.ceil(attachment.size / 1024)} KiB` : `${(attachment.size / 1024 / 1024).toFixed(1)} MiB`}</small>
                    </span>
                    <button onClick={() => removeAttachment(attachment.id)} aria-label={`移除 ${attachment.name}`} title="移除附件"><X size={14} /></button>
                  </div>
                ))}
              </div>
            )}
            {uploadProgress && <FileUploadProgress progress={uploadProgress} />}
            <textarea
              ref={composerRef}
              defaultValue={composerDraft.read()}
              onChange={event => setInput(event.currentTarget.value)}
              onPaste={(event) => {
                const files = filesFromClipboard(event.clipboardData);
                if (files.length === 0) return;
                event.preventDefault();
                void uploadFiles(files);
              }}
              onKeyDown={(e) => {
                if (!e.nativeEvent.isComposing && e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void send();
                }
              }}
              placeholder={
                editingLastMessage
                  ? "编辑最近一次消息并重新发送…"
                  : held ? "输入后续指令，发送后加入队列…"
                  : snapshot?.thread.status === "running" && snapshot.thread.activitySource === "external"
                    ? "另一个 Codex 窗口正在运行，发送后会自动排队…"
                    : isTurnActiveStatus(snapshot?.thread.status)
                    ? "追加指令，即时引导当前任务…"
                  : "描述你想让 Codex 完成的工作…"
              }
              rows={1}
            />
            <div className="composer-toolbar">
              <div className="composer-hints">
                <input
                  ref={fileInputRef}
                  className="attachment-input"
                  type="file"
                  multiple
                  onChange={(event) => void uploadFiles(event.target.files)}
                />
                <button
                  className="tool-button"
                  aria-label="添加图片或文件"
                  title="点击选择图片或文件，或拖入输入框"
                  disabled={Boolean(attachmentDropBlocked)}
                  onClick={() => fileInputRef.current?.click()}
                >
                  {uploading ? <LoaderCircle className="spin" size={15} /> : <Paperclip size={16} />}
                </button>
                <label className="composer-model-select" title="为下一条消息选择模型">
                  <Cpu size={14} />
                  <select
                    aria-label="消息模型"
                    value={selectedModel}
                    disabled={Boolean(editingLastMessage)}
                    onChange={(event) => {
                      if (!selected) return;
                      setThreadModels((current) => ({ ...current, [selected]: event.target.value }));
                      setExecutionSettings((current) => ({ ...current, [selected]: {} }));
                    }}
                  >
                    <option value="">Codex 默认</option>
                    {activeModels.map((model) => <option key={model.id} value={model.model}>{model.displayName}</option>)}
                  </select>
                </label>
                <ExecutionSettingsMenu
                  threadId={selected}
                  runtime={snapshot?.thread.runtimeSettings}
                  onPermissions={() => setPermissionsFor(selected)}
                  models={activeModels}
                  model={selectedModel || snapshot?.thread.runtimeSettings?.model || snapshot?.thread.model || ""}
                  value={selected ? executionSettings[selected] ?? {} : {}}
                  disabled={!selected || Boolean(editingLastMessage)}
                  onChange={(value) => { if (selected) setExecutionSettings((current) => ({ ...current, [selected]: value })); }}
                />
                <span className="composer-shortcut">⌘ Enter 发送</span>
              </div>
              <div className="composer-actions">
                {isTurnActiveStatus(snapshot?.thread.status) && (
                  <button
                    className="stop-button"
                    onClick={interrupt}
                    aria-label="停止当前任务"
                    title={snapshot?.thread.activitySource === "external" ? "中止外部 Codex 任务；对应 Codex 进程可能退出" : "中止本轮，稍后可继续执行"}
                  >
                    <Square size={15} fill="currentColor" />
                  </button>
                )}
                {stoppedTurn && <button type="button" className="resume-button" disabled={resumingStopped}
                  aria-label="继续已中止的任务" title="继续执行上次中止的任务，保留输入框草稿" onClick={resumeStopped}>
                  {resumingStopped ? <LoaderCircle className="spin" size={15}/> : <Play size={15} fill="currentColor"/>}
                </button>}
                <SendButton draft={composerDraft} hasAttachments={attachments.length > 0}
                  disabled={busy || resumingStopped || uploading || !selected || snapshot?.thread.id !== selected} onSend={() => void send()} />
              </div>
            </div>
          </div>
        </div>
      </main>
      <div className={`context-mobile ${contextOpen ? "open" : ""}`}>
        <ContextPanel
          snapshot={snapshot}
          goalControls={goalControls}
          queue={queuedTurns}
          onQueueUpdate={updateQueue}
          taskControls={!desktopLayout && taskControls} sideChat={!desktopLayout && sideChat}
          active={!desktopLayout && contextOpen}
          tab={contextTab}
          setTab={setContextTab}
          onOpenFile={setPreviewEntry}
          onClose={() => setContextOpen(false)}
        />
      </div>
      <aside id="context-sidebar" className="context-desktop">
        <ContextPanel
          snapshot={snapshot}
          goalControls={goalControls}
          queue={queuedTurns}
          onQueueUpdate={updateQueue}
          taskControls={desktopLayout && taskControls} sideChat={desktopLayout && sideChat}
          active={desktopLayout && !rightSidebarCollapsed}
          tab={contextTab}
          setTab={setContextTab}
          onOpenFile={setPreviewEntry}
          onCollapse={() => setRightSidebarCollapsed(true)}
        />
      </aside>
      {continueFrom && snapshot?.thread.id === continueFrom && <ContinueDialog key={continueFrom}
        thread={snapshot.thread} profiles={profiles} models={selectedProfile === "api" ? officialModels : models}
        blocked={continueBlocked} onClose={() => setContinueFrom(null)} onContinue={async (options) => {
          const fork = await api<Snapshot>(`/api/threads/${encodeURIComponent(continueFrom)}/continue`, {
            method: "POST", body: JSON.stringify(options),
          });
          if (!fork?.thread?.id || fork.thread.id === continueFrom || fork.thread.profile !== options.profile || !Array.isArray(fork.items)) {
            throw new Error("未收到目标账号的会话，请刷新列表检查");
          }
          openFork(fork, continueFrom, composerDraft.read(), options);
        }} />}
      {permissionsFor && snapshot?.thread.id === permissionsFor && <ThreadPermissionsDialog key={permissionsFor}
        thread={snapshot.thread} queued={queuedTurns.length}
        blocked={selectedArchived ? "请先恢复归档线程" : snapshot.compaction === "running" ? "请等待上下文压缩结束" :
          requests.length ? "请先处理当前审批或输入请求" : turnIsActive && snapshot.thread.activitySource === "external" ?
            "当前会话正在其他 Codex 窗口中执行，请等待该任务结束" : undefined}
        onClose={() => setPermissionsFor(null)}
        onSave={async (update) => {
          const settings = await api<RuntimeSettings>(`/api/threads/${encodeURIComponent(permissionsFor)}/permissions`, {
            method: "PATCH", body: JSON.stringify(update),
          });
          const actual = permissionsFromRuntime(settings);
          if ((update.sandbox && update.sandbox !== actual.sandbox) ||
              (update.approvalPolicy && update.approvalPolicy !== actual.approvalPolicy)) {
            throw new Error("Codex 没有确认所选权限，请刷新后检查");
          }
          setSnapshot((current) => current?.thread.id === permissionsFor
            ? { ...current, thread: { ...current.thread, runtimeSettings: settings } } : current);
        }}
      />}
      {threadActionsOpen && snapshot && <ThreadActions thread={snapshot.thread} archived={selectedArchived}
        onPermissions={() => { setThreadActionsOpen(false); setPermissionsFor(snapshot.thread.id); }}
        onContinue={() => { setThreadActionsOpen(false); setContinueFrom(snapshot.thread.id); }}
        onClose={() => setThreadActionsOpen(false)} onAction={async (action, name) => {
        const id = snapshot.thread.id;
        if (action === "fork") { const fork = await api<Snapshot>(`/api/threads/${encodeURIComponent(id)}/fork`, { method: "POST", body: "{}" }); openFork(fork, id); }
        else { await api(`/api/threads/${encodeURIComponent(id)}/${action}`, { method: action === "name" ? "PATCH" : "POST", body: JSON.stringify(action === "name" ? { name } : {}) }); if (action === "archive") { setSelected(null); setSnapshot(null); setThreads((threads) => threads.filter((thread) => thread.id !== id)); } if (action === "unarchive") { setArchivedThreads(false); setSelectedArchived(false); } if (action === "name") setSnapshot((current) => current?.thread.id === id ? { ...current, thread: { ...current.thread, title: name! } } : current); }
        await loadThreads();
      }} />}
      {branchTarget && <BranchDialog key={`${branchTarget.threadId}:${branchTarget.item.id}`} item={branchTarget.item} onClose={() => setBranchTarget(null)} onCreate={async (boundary: ThreadForkInput) => {
        const fork = await api<Snapshot>(`/api/threads/${encodeURIComponent(branchTarget.threadId)}/fork`, { method: "POST", body: JSON.stringify(boundary) });
        openFork(fork, branchTarget.threadId, boundary.beforeTurnId ? branchTarget.prompt : "");
      }} />}
      {newThreadOpen && (
        <NewThreadDialog
          defaults={threadDefaults}
          initialPath={currentThread?.cwd}
          models={[...models, ...officialModels]}
          defaultModel={defaultModel}
          profiles={profiles}
          onClose={() => setNewThreadOpen(false)}
          onCreate={createThread}
        />
      )}
      {settingsOpen && (
        <SettingsDialog
          defaults={threadDefaults}
          onDefaults={value => { setThreadDefaults(value); localStorage.setItem(defaultsKey, JSON.stringify(value)); }}
          skinControls={wallpaper.controls}
          notificationControls={notifications.settings}
          theme={theme}
          profiles={profiles}
          models={models}
          defaultModel={defaultModel}
          onThemeChange={setTheme}
          onDefaultModelChange={setDefaultModel}
          onAddCustomModel={addCustomModel}
          onDeleteCustomModel={deleteCustomModel}
          onClose={() => setSettingsOpen(false)}
        />
      )}
      {previewEntry && (
        <FilePreview
          key={`${previewEntry.path}:${previewEntry.pdfPage ?? ""}`}
          entry={previewEntry}
          onClose={() => setPreviewEntry(null)}
        />
      )}
      {notifications.banner}
      {error && (
        <div className="toast-error">
          <CircleAlert size={16} />
          {error}
          <button onClick={() => setError("")} aria-label="关闭错误">
            <X size={15} />
          </button>
        </div>
      )}
      <button
        className="logout-float"
        onClick={async () => {
          await api("/api/auth/logout", { method: "POST" });
          setInput("");
          composerInitialized.current = false;
          setAuthenticated(false);
        }}
        aria-label="退出登录"
      >
        <LogOut size={15} />
      </button>
    </SidebarLayout>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary><App /></ErrorBoundary>
  </React.StrictMode>,
);

if (!deviceRoot && "serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js");
  });
}
