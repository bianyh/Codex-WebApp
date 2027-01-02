import { deviceUrl } from "./device";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";
import { resolveChangedFile, serverBasename } from "./fileLinks";
import { normalizeMarkdownMath } from "./markdown";
import { FileDropHint, FileUploadProgress, useFileDrop, useFileUploads } from "./fileUpload";
import { VideoPreview } from "./VideoPreview";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Download,
  File,
  FileCode2,
  FileImage,
  FileText,
  Film,
  Folder,
  FolderPlus, FilePlus, MoreHorizontal, FileArchive, FolderInput, Trash2, Search,
  LoaderCircle,
  Music,
  Presentation,
  RefreshCw,
  Copy,
  Upload,
  X,
} from "lucide-react";

const DocumentPreview = lazy(() => import("./DocumentPreview"));

async function requestOfficePdf(url: string, signal: AbortSignal): Promise<ArrayBuffer> {
  const response = await fetch(deviceUrl(url), { credentials: "same-origin", signal });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error?.message || "无法转换预览，请下载原文件查看。");
  }
  return response.arrayBuffer();
}

export type FsEntry = {
  name: string;
  path: string;
  type: "directory" | "file";
  kind:
    | "directory"
    | "text"
    | "markdown"
    | "image"
    | "video"
    | "audio"
    | "pdf"
    | "word"
    | "presentation"
    | "binary";
  pdfPage?: number;
  link?: boolean;
  imageData?: string;
  size: number;
  modifiedAt: string;
  hidden: boolean;
};
type FsListing = {
  path: string;
  root: string;
  parent: string | null;
  entries: FsEntry[];
  truncated: boolean;
};
type TextContent = {
  revision?: string;
  path: string;
  name: string;
  kind: "text" | "markdown";
  size: number;
  modifiedAt: string;
  content: string;
};

function LineNumberedText({ text }: { text: string }) {
  const lines = text.split(/\r?\n/);
  return (
    <div className="text-preview-shell" role="document" aria-label={`文本内容，共 ${lines.length} 行`}>
      <pre className="text-preview-lines" aria-hidden="true">
        {lines.map((_line, index) => (
          <span className="text-preview-line" key={index}>{index + 1}</span>
        ))}
      </pre>
      <pre className="text-preview">
        {lines.map((line, index) => (
          <span className="text-preview-line" key={index}>{line || "\u00a0"}</span>
        ))}
      </pre>
    </div>
  );
}

async function get<T>(url: string): Promise<T> {
  const response = await fetch(deviceUrl(url), { credentials: "include" });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error?.message ?? "请求失败");
  return body.data as T;
}

async function post<T>(url: string, body: unknown): Promise<T> {
  const response = await fetch(deviceUrl(url), {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(value?.error?.message ?? "请求失败");
  return value.data as T;
}

export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();
  if (!copied) throw new Error("当前浏览器不支持复制到剪贴板");
}

function FileIcon({ entry, size = 15 }: { entry: FsEntry; size?: number }) {
  if (entry.type === "directory") return <Folder size={size} />;
  if (entry.kind === "image") return <FileImage size={size} />;
  if (entry.kind === "video") return <Film size={size} />;
  if (entry.kind === "audio") return <Music size={size} />;
  if (entry.kind === "text" || entry.kind === "markdown")
    return <FileCode2 size={size} />;
  if (entry.kind === "pdf" || entry.kind === "word") return <FileText size={size} />;
  if (entry.kind === "presentation") return <Presentation size={size} />;
  return <File size={size} />;
}

function humanSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  if (size < 1024 * 1024 * 1024)
    return `${(size / 1024 / 1024).toFixed(1)} MiB`;
  return `${(size / 1024 / 1024 / 1024).toFixed(1)} GiB`;
}

export function kindFromName(name: string): FsEntry["kind"] {
  const extension = name.includes(".") ? `.${name.split(".").pop()?.toLowerCase()}` : "";
  if ([".md", ".mdx"].includes(extension)) return "markdown";
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".avif"].includes(extension)) return "image";
  if ([".mp4", ".webm", ".mov", ".m4v", ".ogv", ".mkv", ".avi", ".wmv", ".flv", ".mpg", ".mpeg", ".mts", ".m2ts"].includes(extension)) return "video";
  if ([".mp3", ".wav", ".ogg", ".m4a", ".flac"].includes(extension)) return "audio";
  if (extension === ".pdf") return "pdf";
  if (extension === ".doc" || extension === ".docx") return "word";
  if (extension === ".ppt" || extension === ".pptx") return "presentation";
  if ([".zip", ".tar", ".gz", ".7z", ".bin", ".pt", ".pth", ".safetensors"].includes(extension)) return "binary";
  return "text";
}

export function fileEntryFromPath(filePath: string, pdfPage?: number): FsEntry {
  const name = serverBasename(filePath);
  return {
    name,
    path: filePath,
    type: "file",
    kind: kindFromName(name),
    pdfPage,
    size: 0,
    modifiedAt: "",
    hidden: name.startsWith("."),
  };
}

export function WorkspaceFiles({
  rootPath,
  changedFiles,
  onOpenFile,
}: {
  rootPath?: string;
  changedFiles?: Array<{ path: string; status?: string }>;
  onOpenFile: (entry: FsEntry) => void;
}) {
  const [selected, setSelected] = useState(new Set<string>());
  const [query, setQuery] = useState("");
  const [notice, setNotice] = useState("");
  const [archive, setArchive] = useState("");
  const sweep = useRef<{from: number; add: boolean; before: Set<string>} | null>(null);
  const [drag, setDrag] = useState<FsEntry[]>([]);
  const [over, setOver] = useState("");
  useEffect(() => {
    const stop = () => { sweep.current = null; };
    window.addEventListener("mouseup", stop);
    return () => window.removeEventListener("mouseup", stop);
  }, []);
  const anchor = useRef("");
  const loadId = useRef(0);
  const [menu, setMenu] = useState<FsEntry | null>(null);
  const [action, setAction] = useState<"create" | "folder" | "compress" | "extract" | "delete" | "move">();
  const [name, setName] = useState("");
  const [working, setWorking] = useState(false);
  const labels = { move:"确认移动", create:"新建文件", folder:"新建文件夹", compress:"压缩为 ZIP", extract:"解压到新文件夹", delete:"确认删除" };
  const [listing, setListing] = useState<FsListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const { upload, progress: uploadProgress, active: activeUpload } = useFileUploads();
  const uploading = Boolean(uploadProgress);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const load = async (target?: string) => {
    const id = ++loadId.current;
    sweep.current = null;
    setAction(undefined); setMenu(null); setSelected(new Set()); setDrag([]); setOver("");
    anchor.current = "";
    setQuery(""); setNotice(""); setLoading(true); setError("");
    try {
      const data = await get<FsListing>(`/api/fs/list?path=${encodeURIComponent(target ?? rootPath ?? "")}`);
      if (id === loadId.current) setListing(data);
    } catch (reason) {
      if (id === loadId.current) setError(reason instanceof Error ? reason.message : "无法读取目录");
    } finally {
      if (id === loadId.current) setLoading(false);
    }
  };
  useEffect(() => {
    void load(rootPath);
  }, [rootPath]);
  const uploadFiles = async (fileList: FileList | null) => {
    if (!fileList?.length || !listing || loading || activeUpload.current) return;
    const files = Array.from(fileList);
    const directory = listing.path;
    setError("");
    try {
      await upload<FsEntry>(files, (file) =>
        `/api/fs/upload?path=${encodeURIComponent(directory)}&name=${encodeURIComponent(file.name)}`,
      (entry) => setListing((current) => current?.path === directory ? {
        ...current,
        entries: [...current.entries.filter((file) => file.path !== entry.path), entry]
          .sort((left, right) => left.type === right.type ? left.name.localeCompare(right.name) : left.type === "directory" ? -1 : 1),
      } : current));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法上传文件");
    } finally {
      if (uploadInputRef.current) uploadInputRef.current.value = "";
    }
  };
  const entries = useMemo(() => (listing?.entries ?? []).filter(entry =>
    (showHidden || !entry.hidden) && entry.name.toLowerCase().includes(query.trim().toLowerCase())),
    [listing, showHidden, query]);
  const available = entries.filter(entry => !entry.link);
  const chosen = available.filter(entry => selected.has(entry.name));
  const batch = menu ? [menu] : chosen;
  const resetSelection = (items: FsEntry[] = []) => {
    setSelected(new Set(items.map(item => item.name)));
    setAction(undefined); setMenu(null); setError(""); setNotice("");
    anchor.current = items[0]?.name ?? "";
  };
  function toggle(entry: FsEntry, range: boolean) {
    if (entry.link || working) return;
    const next = new Set(selected);
    const start = available.findIndex(item => item.name === anchor.current);
    if (range && start >= 0) {
      const end = available.indexOf(entry);
      for (const item of available.slice(Math.min(start,end), Math.max(start,end)+1)) next.add(item.name);
    } else {
      if (next.has(entry.name)) next.delete(entry.name); else next.add(entry.name);
      anchor.current = entry.name;
    }
    setSelected(next); setAction(undefined); setMenu(null); setError(""); setNotice("");
  }
  function unique(base: string, suffix = "") {
    const taken = new Set(listing?.entries.map(item => item.name.toLowerCase()));
    let value = base + suffix;
    for (let i = 2; taken.has(value.toLowerCase()); i++) value = base + " (" + i + ")" + suffix;
    return value;
  }
  function begin(kind: "compress" | "delete" | "move" | "extract", items: FsEntry[], destination = "") {
    if (!items.length) return;
    resetSelection(items);
    const base = items.length === 1 ? items[0]!.name : "归档";
    setName(kind === "compress" ? unique(base, ".zip") :
      kind === "extract" ? unique(base.slice(0,-4) || "解压文件") : destination);
    setAction(kind);
  }
  const dropTarget = (destination?: string | null) => {
    if (!drag.length || !destination || drag.some(item => item.path === destination)) return {};
    return {
      onDragOver(event: React.DragEvent) {
        event.preventDefault();
        event.dataTransfer.dropEffect = destination === "zip" ? "copy" : "move";
        setOver(destination);
      },
      onDragLeave() { setOver(""); },
      onDrop(event: React.DragEvent) {
        event.preventDefault(); event.stopPropagation();
        if (destination === "zip") begin("compress",drag);
        else begin("move",drag,destination);
        setDrag([]); setOver("");
      },
    };
  };
  const submit = async () => {
    if (!action || !listing || working) return;
    setWorking(true); setError(""); setNotice("");
    const id = loadId.current;
    try {
      const parent = listing.path;
      const output = action === "compress" && !/\.zip$/i.test(name.trim()) ? name.trim() + ".zip" : name.trim();
      const items = batch.map(({name,path,modifiedAt,type}) => ({ name, confirm:path, modifiedAt, type }));
      const result = action === "folder" ? await post<{skipped?:number;path?:string}>("/api/fs/directories", { parent, name:output })
        : await post<{skipped?:number;path?:string}>("/api/fs/operate", action === "create" ? {parent,action,name:output} : {
          parent, action, name: items[0]?.name,
          ...(action === "delete" ? { ...items[0], items } :
            { names: batch.map(item => item.name), ...(action === "move" ? {destination:name} : {output}) }),
        });
      if (id !== loadId.current) return;
      if (output.startsWith(".")) setShowHidden(true);
      const message = action === "delete" ? "已删除 " + items.length + " 项" : action === "move" ?
        "已移动 " + items.length + " 项" : "已创建 " + output;
      await load(parent);
      if (loadId.current !== id + 1) return;
      setArchive(action === "compress" ? result?.path ?? "" : "");
      setNotice(message + (result?.skipped ? "，跳过 " + result.skipped + " 个链接或特殊文件" : ""));
    } catch (e) { if (id === loadId.current) setError((e as Error).message); }
    finally { setWorking(false); }
  };
  const dropBlocked = !listing || loading || working ? "请等待当前目录加载完成" : uploading ? "请等待当前文件上传完成" : undefined;
  const fileDrop = useFileDrop((files) => void uploadFiles(files), setError, dropBlocked);
  const copyAbsolutePath = async (entry: FsEntry) => {
    try {
      await copyText(entry.path);
      setCopiedPath(entry.path);
      window.setTimeout(() => setCopiedPath((current) => current === entry.path ? null : current), 1600);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法复制文件路径");
    }
  };
  const changedFilePath = (filePath: string) => resolveChangedFile(filePath, rootPath);
  const openChanged = (file: { path: string }) => onOpenFile(fileEntryFromPath(changedFilePath(file.path)));
  return (
    <div className="workspace-files" {...fileDrop.handlers}
      onKeyDown={e => {
        if (working || e.target instanceof HTMLInputElement && e.target.type !== "checkbox") return;
        if (e.key === "Escape") resetSelection();
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
          e.preventDefault(); resetSelection(available);
        }
      }}>
      {fileDrop.dragging && <FileDropHint message={dropBlocked ?? "松开以上传到当前目录"} />}
      <div className="file-toolbar">
        <button
          className={"mini-tool" + (over === listing?.parent ? " fs-over" : "")}
          {...dropTarget(listing?.parent)}
          disabled={working || !listing?.parent}
          onClick={() => listing?.parent && void load(listing.parent)}
          title="返回上级" aria-description="可将文件拖到此处移动到上级目录"
        >
          <ArrowLeft size={14} />
        </button>
        <button
          className="file-path-button" disabled={working}
          onClick={() => listing && void load(listing.path)}
          title={listing?.path}
        >
          {listing?.path ?? rootPath ?? "工作区"}
        </button>
        <button
          className="mini-tool"
          onClick={() => void load(listing?.path)}
          title="刷新" disabled={working}
        >
          <RefreshCw className={loading ? "spin" : ""} size={14} />
        </button>
        {(["create", "folder"] as const).map(a => <button key={a} className="mini-tool" disabled={!!dropBlocked}
          title={labels[a]} aria-label={labels[a]} onClick={() => { resetSelection(); setAction(a); setName(""); setError(""); }}>
          {a === "create" ? <FilePlus size={15}/> : <FolderPlus size={15}/>}
        </button>)}
        <input
          ref={uploadInputRef}
          className="file-upload-input"
          type="file"
          multiple
          onChange={(event) => void uploadFiles(event.target.files)}
        />
        <button
          className="mini-tool"
          disabled={Boolean(dropBlocked)}
          onClick={() => uploadInputRef.current?.click()}
          title="点击选择文件，或拖入 Files 面板上传到当前目录"
          aria-label="上传文件到当前目录"
        >
          {uploading ? <LoaderCircle className="spin" size={14} /> : <Upload size={14} />}
        </button>
      </div>
      <div className="fs-filter">
        <Search size={13}/>
        <input type="search" aria-label="筛选当前目录" placeholder="筛选当前目录" value={query} disabled={working}
          onChange={e => { resetSelection(); setQuery(e.target.value); }}/>
        <label><input type="checkbox" checked={showHidden} disabled={working}
          onChange={e => {resetSelection(); setShowHidden(e.target.checked);}}/>隐藏文件</label>
      </div>
      {(menu || action) && <div className="file-ops">
        {batch.length > 0 && <strong title={batch.map(item => item.name).join("、")}>
          {batch.length === 1 ? batch[0]!.name : batch.length + " 项 · " + batch.slice(0,2).map(item => item.name).join("、") + (batch.length > 2 ? "…" : "")}
        </strong>}
        {batch.length > 1 && <details className="fs-review"><summary>查看全部选中项</summary>
          {batch.map(item => <div key={item.name}>{item.name}</div>)}</details>}
        {!action && menu && <>
          <button onClick={() => begin("compress",[menu])}>压缩</button>
          {menu.type === "file" && /\.zip$/i.test(menu.name) && <button onClick={() => begin("extract",[menu])}>解压</button>}
          <button onClick={() => begin("move",[menu])}>移动</button>
          <button className="danger" onClick={() => begin("delete",[menu])}>删除</button>
        </>}
        {action && <form onSubmit={e => { e.preventDefault(); void submit(); }}>
          {action === "delete" ? <p>永久删除{batch.length > 1 ? "选中的 " + batch.length + " 项（含子目录及全部内容）" :
            batch[0]?.type === "directory" ? "此文件夹及全部内容" : "此文件"}？此操作无法撤销。</p>
            : <input autoFocus aria-label={action === "move" ? "目标文件夹" : labels[action] + "名称"}
              placeholder={action === "move" ? "目标文件夹路径" : labels[action] + "名称"} value={name}
              onChange={e => setName(e.target.value)} disabled={working}/>}
          <button className={action === "delete" ? "danger" : ""} disabled={working || action !== "delete" && !name.trim()}>
            {working ? <><LoaderCircle className="spin" size={12}/> 处理中…</> : labels[action]}</button>
        </form>}
        <button disabled={working} onClick={() => { setAction(undefined); setMenu(null); setError(""); }}>取消</button>
      </div>}
      {notice && <div className="fs-notice" role="status"><span>{notice}</span>
        {archive && <a download href={deviceUrl("/api/fs/raw?path=" + encodeURIComponent(archive))}>下载</a>}<button onClick={() => setNotice("")} aria-label="关闭提示"><X size={12}/></button></div>}
      {uploadProgress && <FileUploadProgress progress={uploadProgress} />}
      {!action && !menu && !selected.size && changedFiles?.length ? (
        <div className="changed-files-strip">
          <div className="files-subtitle">本次修改</div>
          {changedFiles.map((file) => (
            <div className="changed-file-row" key={file.path}>
              <button onClick={() => openChanged(file)} title={changedFilePath(file.path)}>
                <FileCode2 size={13} />
                <span>{file.path}</span>
                <small>{file.status ?? "M"}</small>
              </button>
              <button
                className="file-copy-button"
                onClick={() => void copyAbsolutePath(fileEntryFromPath(changedFilePath(file.path)))}
                title={`复制服务器绝对路径：${changedFilePath(file.path)}`}
                aria-label={`复制 ${file.path} 的服务器绝对路径`}
              >
                {copiedPath === changedFilePath(file.path) ? <Check size={13} /> : <Copy size={13} />}
              </button>
            </div>
          ))}
        </div>
      ) : null}
      <div className="fs-batch">
        <label><input type="checkbox" aria-label="全选当前列表" disabled={!!dropBlocked || !available.length}
          checked={!!chosen.length && chosen.length === available.length}
          ref={el => {if (el) el.indeterminate = !!chosen.length && chosen.length < available.length;}}
          onChange={e => resetSelection(e.target.checked ? available : [])}/>
          {chosen.length ? "已选 " + chosen.length : entries.length + " 项"}</label>
        <button {...dropTarget("zip")} disabled={!drag.length && (!chosen.length || !!dropBlocked)}
          className={over === "zip" ? "fs-over" : drag.length ? "fs-ready" : ""} title="点击压缩选中项，或将文件拖到这里" onClick={() => begin("compress",chosen)}>
          <FileArchive size={14}/>压缩</button>
          <button disabled={!chosen.length || !!dropBlocked} onClick={() => begin("move",chosen)}><FolderInput size={14}/>移动</button>
          <button disabled={!chosen.length || !!dropBlocked} aria-label="删除选中项" title="删除选中项"
            onClick={() => begin("delete",chosen)}><Trash2 size={14}/></button>
        {!!chosen.length && <button disabled={working} aria-label="取消选择" onClick={() => resetSelection()}><X size={14}/></button>}
      </div>
      {error && <div className="file-error">{error}</div>}
      <div className="file-entry-list">
        {loading && !listing ? (
          <div className="empty-context">
            <LoaderCircle className="spin" size={15} />
            正在读取目录
          </div>
        ) : (
          entries.map((entry) => (
            <div key={entry.name} className={"file-entry" + (selected.has(entry.name) ? " fs-selected" : "") +
                (over === entry.path ? " fs-over" : "")}
              {...dropTarget(entry.type === "directory" && !entry.link ? entry.path : null)}
              onContextMenu={e => {
                if (entry.link || dropBlocked) return;
                e.preventDefault();
                if (!selected.has(entry.name) || chosen.length < 2) { resetSelection(); setMenu(entry); }
              }}>
              <label className="fs-check" title="拖动连续选择，Shift 连选，Ctrl / ⌘ 多选"
                onMouseDown={e => {
                  if (entry.link || dropBlocked || e.button !== 0) return;
                  sweep.current = {from:available.indexOf(entry),add:!selected.has(entry.name),before:selected};
                }}
                onMouseEnter={e => {
                  if (e.buttons !== 1) { sweep.current = null; return; }
                  const stroke = sweep.current;
                  if (!stroke || entry.link || dropBlocked) return;
                  const end = available.indexOf(entry);
                  const next = new Set(stroke.before);
                  for (const item of available.slice(Math.min(stroke.from,end), Math.max(stroke.from,end)+1)) {
                    if (stroke.add) next.add(item.name); else next.delete(item.name);
                  }
                  setSelected(next); setMenu(null); setAction(undefined);
                }}>
                <input type="checkbox" aria-label={"选择 " + entry.name} disabled={!!dropBlocked || entry.link}
                  checked={selected.has(entry.name)}
                  onChange={e => toggle(entry,(e.nativeEvent as MouseEvent).shiftKey)}/>
              </label>
              <button
                className="file-entry-main" disabled={working || loading}
                draggable={!entry.link && !dropBlocked}
                onDragStart={e => {
                  const group = selected.has(entry.name) ? chosen : [entry];
                  e.dataTransfer.effectAllowed = "copyMove";
                  e.dataTransfer.setData("application/x-codex-files", String(group.length));
                  setDrag(group);
                }}
                onDragEnd={() => { setDrag([]); setOver(""); }}
                onClick={e => {
                  if (e.ctrlKey || e.metaKey || e.shiftKey) toggle(entry, e.shiftKey);
                  else if (entry.type === "directory") void load(entry.path);
                  else onOpenFile(entry);
                }}
                title={entry.path}
              >
                <FileIcon entry={entry} />
                <span>
                  <strong>{entry.name}</strong>
                  <small>
                    {entry.type === "directory"
                      ? "文件夹"
                      : humanSize(entry.size)}
                  </small>
                </span>
                {entry.type === "directory" && <ChevronRight size={13} />}
              </button>
              {entry.type === "file" && (
                <button
                  className="file-copy-button"
                  onClick={() => void copyAbsolutePath(entry)}
                  title={`复制服务器绝对路径：${entry.path}`}
                  aria-label={`复制 ${entry.name} 的服务器绝对路径`}
                >
                  {copiedPath === entry.path ? <Check size={13} /> : <Copy size={13} />}
                </button>
              )}
              {!entry.link && <button className="file-copy-button" disabled={!!dropBlocked}
                title="更多操作" aria-label={"更多操作 " + entry.name}
                onClick={() => { resetSelection();setMenu(entry);setName(""); }}>
                <MoreHorizontal size={16}/>
              </button>}
            </div>
          ))
        )}
        {!loading && !error && entries.length === 0 && (
          <div className="empty-context">此目录为空</div>
        )}
      </div>
      {listing?.truncated && (
        <div className="file-warning">目录项目过多，仅显示前 1000 项</div>
      )}
    </div>
  );
}

export function DirectoryPicker({
  initialPath,
  onSelect,
}: {
  initialPath?: string;
  onSelect: (path: string) => void;
}) {
  const [listing, setListing] = useState<FsListing | null>(null);
  const [manualPath, setManualPath] = useState(initialPath ?? "");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const load = async (target?: string, selectedPath?: string) => {
    setLoading(true);
    setError("");
    try {
      const value = await get<FsListing>(
        `/api/fs/server-directories?path=${encodeURIComponent(target ?? "")}`,
      );
      setListing(value);
      setManualPath(selectedPath ?? value.path);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法读取目录");
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    void load(initialPath);
  }, [initialPath]);
  const createFolder = async () => {
    const name = newFolderName.trim();
    if (!name || !listing || creatingFolder) return;
    setCreatingFolder(true);
    setError("");
    try {
      const created = await post<{ name: string; path: string }>("/api/fs/server-directories", {
        parent: listing.path,
        name,
      });
      setCreating(false);
      setNewFolderName("");
      await load(listing.path, created.path);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法创建文件夹");
    } finally {
      setCreatingFolder(false);
    }
  };
  return (
    <div className="directory-picker">
      <div className="directory-path-row">
        <button
          className="icon-button"
          disabled={!listing?.parent}
          onClick={() => listing?.parent && void load(listing.parent)}
        >
          <ArrowLeft size={17} />
        </button>
        <input
          value={manualPath}
          onChange={(event) => setManualPath(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void load(manualPath);
          }}
        />
        <button
          className="secondary-button"
          onClick={() => void load(manualPath)}
        >
          打开
        </button>
        <button
          className="icon-button"
          disabled={!listing || loading}
          onClick={() => setCreating((value) => !value)}
          title="新建文件夹"
          aria-label="新建文件夹"
        >
          <FolderPlus size={17} />
        </button>
      </div>
      {creating && (
        <form className="directory-create-row" onSubmit={(event) => { event.preventDefault(); void createFolder(); }}>
          <FolderPlus size={16} />
          <input
            autoFocus
            value={newFolderName}
            onChange={(event) => setNewFolderName(event.target.value)}
            placeholder="文件夹名称"
            maxLength={120}
          />
          <button className="mini-tool" type="submit" disabled={!newFolderName.trim() || creatingFolder} title="创建" aria-label="创建文件夹">
            {creatingFolder ? <LoaderCircle className="spin" size={15} /> : <Check size={15} />}
          </button>
          <button className="mini-tool" type="button" onClick={() => { setCreating(false); setNewFolderName(""); }} title="取消" aria-label="取消创建文件夹">
            <X size={15} />
          </button>
        </form>
      )}
      {error && <div className="file-error">{error}</div>}
      <div className="directory-list">
        {loading && (
          <div className="directory-loading">
            <LoaderCircle className="spin" size={16} />
            正在读取
          </div>
        )}
        {!loading &&
          listing?.entries
            .filter((entry) => entry.type === "directory")
            .map((entry) => (
              <button
                key={entry.path}
                onDoubleClick={() => void load(entry.path)}
                onClick={() => setManualPath(entry.path)}
                className={manualPath === entry.path ? "selected" : ""}
              >
                <Folder size={16} />
                <span>{entry.name}</span>
                <ChevronRight size={14} />
              </button>
            ))}
      </div>
      <div className="directory-picker-foot">
        <span>服务器根目录：{listing?.root ?? "--"}</span>
        <button
          className="primary-button"
          disabled={!manualPath}
          onClick={() => onSelect(manualPath)}
        >
          <Check size={15} />
          选择此文件夹
        </button>
      </div>
    </div>
  );
}

export function FilePreview({
  entry,
  onClose,
}: {
  entry: FsEntry;
  onClose: () => void;
}) {
  const [content, setContent] = useState<TextContent | null>(null);
  const [loading, setLoading] = useState(
    entry.kind === "text" || entry.kind === "markdown",
  );
  const [error, setError] = useState("");
  const [copiedPath, setCopiedPath] = useState(false);
  const [officeRequest, setOfficeRequest] = useState<{ url: string; data: Promise<ArrayBuffer> }>();
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const previewImage = useRef<HTMLImageElement>(null);
  const extractText = useRef<(() => Promise<string>) | null>(null);
  const [copyState, setCopyState] = useState("");
  const [copyError, setCopyError] = useState("");
  const copyContents = async () => {
    setCopyError(""); setCopyState("复制中…");
    try {
      const source = draft ?? content?.content;
      if (source !== undefined) await copyText(source);
      else if (entry.kind === "image") {
        if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined")
          throw new Error("复制图片需要支持剪贴板的 HTTPS 浏览器");
        const image = previewImage.current;
        if (!image?.naturalWidth) throw new Error("图片尚未加载完成");
        const canvas = document.createElement("canvas");
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext("2d");
        if (!context) throw new Error("无法复制该图片");
        context.drawImage(image,0,0);
        const png = new Promise<Blob>((resolve,reject)=>canvas.toBlob(
          data=>data ? resolve(data) : reject(new Error("图片转换失败")), "image/png"));
        await navigator.clipboard.write([new ClipboardItem({"image/png":png})]);
      } else {
        if (!extractText.current) throw new Error("文档尚未加载完成");
        const text = extractText.current();
        if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
          const blob = text.then(value => new Blob([value], { type:"text/plain" }));
          await navigator.clipboard.write([new ClipboardItem({"text/plain":blob})]);
        } else await copyText(await text);
      }
      setCopyState("已复制");
      window.setTimeout(() => setCopyState(""), 1600);
    } catch (error) {
      setCopyState("");
      setCopyError(error instanceof Error ? error.message : "复制失败，请检查剪贴板权限");
    }
  };
  const discard = () => draft === undefined || draft === content?.content || window.confirm("放弃尚未保存的修改？");
  const save = async () => {
    if (!content || draft === undefined || saving) return;
    setSaving(true); setError("");
    const text = content.content.includes("\r\n") ? draft.replace(/\r?\n/g, "\r\n") : draft;
    try {
      const updated = await post<Pick<TextContent, "revision" | "size">>("/api/fs/save", {
        path:content.path, revision:content.revision, content:text,
      });
      setContent({ ...content, ...updated, content:text });
      setDraft(undefined);
    } catch (e) { setError((e as Error).message); }
    finally { setSaving(false); }
  };
  const lineCount = (draft ?? content?.content)?.split(/\r?\n/).length;
  const rawUrl = entry.imageData || deviceUrl(`/api/fs/raw?path=${encodeURIComponent(entry.path)}`);
  const office = entry.kind === "word" || entry.kind === "presentation" ? entry.kind : undefined;
  const isDocument = entry.kind === "pdf" || Boolean(office);
  const documentUrl = office ? `/api/fs/${office}-preview?path=${encodeURIComponent(entry.path)}` : rawUrl;
  const officeData = officeRequest?.url === documentUrl ? officeRequest.data : undefined;
  useEffect(() => {
    if (!office) return;
    const controller = new AbortController();
    const data = requestOfficePdf(documentUrl, controller.signal);
    void data.catch(() => {});
    setOfficeRequest({ url: documentUrl, data });
    return () => controller.abort();
  }, [office, documentUrl]);

  useEffect(() => {
    if (entry.kind !== "text" && entry.kind !== "markdown") return;
    setLoading(true);
    get<TextContent>(`/api/fs/content?path=${encodeURIComponent(entry.path)}`)
      .then(data => {
        if (typeof data?.content !== "string" || (data.kind !== "text" && data.kind !== "markdown"))
          throw new Error("服务器未返回可预览的文本");
        setContent(data);
      })
      .catch((reason) =>
        setError(reason instanceof Error ? reason.message : "无法读取文件"),
      )
      .finally(() => setLoading(false));
  }, [entry]);
  return (
    <div className={`preview-overlay${isDocument ? " preview-overlay-document" : ""}`} role="dialog" aria-modal="true">
      <section className="preview-window">
        <header className="preview-header">
          <div className="preview-title">
            <FileIcon entry={entry} size={17} />
            <span>
              <strong>{entry.name}</strong>
              <small>{entry.path}{lineCount ? ` · ${lineCount} 行` : ""}</small>
            </span>
          </div>
          <div className="preview-actions">
            {(content || isDocument || entry.kind === "image") && <button className="edit-command copy-contents" disabled={!!copyState}
              title={draft !== undefined ? "复制当前草稿" : "复制文件内容"} aria-label="复制文件内容"
              onClick={copyContents}>{copyState || (entry.kind === "image" ? "复制图片" : "复制内容")}</button>}
            {content?.revision && (draft === undefined
              ? <button className="edit-command" onClick={() => setDraft(content.content)}>编辑</button>
              : <><button className="edit-command" disabled={saving} onClick={save}>保存</button>
                <button className="edit-command" disabled={saving} onClick={() => {if (discard()) {setDraft(undefined);setError("");}}}>取消</button></>)}
            {!entry.imageData && <button
              className="icon-button"
              onClick={() => void copyText(entry.path).then(() => {
                setCopiedPath(true);
                window.setTimeout(() => setCopiedPath(false), 1600);
              }).catch((reason) => setError(reason instanceof Error ? reason.message : "无法复制文件路径"))}
              title="复制服务器绝对路径"
              aria-label="复制服务器绝对路径"
            >
              {copiedPath ? <Check size={17} /> : <Copy size={17} />}
            </button>}
            <a
              className="icon-button"
              href={rawUrl}
              download={entry.name}
              title="下载"
            >
              <Download size={17} />
            </a>
            <button className="icon-button" disabled={saving} onClick={() => {if (discard()) onClose();}} title="关闭">
              <X size={19} />
            </button>
          </div>
        </header>
        {copyError && <div role="alert" className="file-error">{copyError}</div>}
        {draft !== undefined && error && <div className="file-error">{error}</div>}
        {draft !== undefined ? <textarea className="file-editor" aria-label="编辑文件内容" spellCheck={false}
          autoFocus wrap="off" value={draft} disabled={saving} onChange={e => setDraft(e.target.value)}
          onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key === "s") {e.preventDefault();void save();} }}/>
          : <div className={`preview-body preview-${entry.kind}`}>
          {loading && (
            <div className="preview-loading">
              <LoaderCircle className="spin" size={18} />
              正在读取文件
            </div>
          )}
          {error && <div className="preview-error">{error}</div>}
          {content?.kind === "markdown" && (
            <article className="prose markdown-preview">
              <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]}>
                {normalizeMarkdownMath(content.content)}
              </ReactMarkdown>
            </article>
          )}
          {content?.kind === "text" && (
            <LineNumberedText text={content.content} />
          )}
          {entry.kind === "image" && <img ref={previewImage} src={rawUrl} alt={entry.name} />}
          {entry.kind === "video" && (
            <VideoPreview key={entry.path} path={entry.path} name={entry.name} rawUrl={rawUrl} />
          )}
          {entry.kind === "audio" && (
            <audio src={rawUrl} controls preload="metadata" />
          )}
          {isDocument && (
            <Suspense fallback={<div className="document-preview-pending"><div className="preview-loading" role="status">正在加载文档预览</div></div>}>
              {(!office || officeData) && <DocumentPreview
                url={rawUrl}
                office={office}
                extractText={extractText}
                officeData={officeData}
                initialPage={entry.pdfPage ?? 1}
              />}
            </Suspense>
          )}
          {entry.kind === "binary" && (
            <div className="unsupported-preview">
              <File size={34} />
              <strong>该文件无法在浏览器中预览</strong>
              <span>{humanSize(entry.size)}</span>
              <a className="primary-button" href={rawUrl} download={entry.name}>
                <Download size={15} />
                下载文件
              </a>
            </div>
          )}
        </div>}
      </section>
    </div>
  );
}
