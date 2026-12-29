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
  FolderPlus, FilePlus, MoreHorizontal,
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
  const response = await fetch(url, { credentials: "same-origin", signal });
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
  const response = await fetch(url, { credentials: "include" });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error?.message ?? "请求失败");
  return body.data as T;
}

async function post<T>(url: string, body: unknown): Promise<T> {
  const response = await fetch(url, {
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
  const [menu, setMenu] = useState<FsEntry | null>(null);
  const [action, setAction] = useState<"create" | "folder" | "compress" | "extract" | "delete">();
  const [name, setName] = useState("");
  const [working, setWorking] = useState(false);
  const labels = { create:"新建文件", folder:"新建文件夹", compress:"压缩为 ZIP", extract:"解压到新文件夹", delete:"确认删除" };
  const [listing, setListing] = useState<FsListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const { upload, progress: uploadProgress, active: activeUpload } = useFileUploads();
  const uploading = Boolean(uploadProgress);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const load = async (target?: string) => {
    setAction(undefined); setMenu(null);
    setLoading(true);
    setError("");
    try {
      setListing(
        await get<FsListing>(
          `/api/fs/list?path=${encodeURIComponent(target ?? rootPath ?? "")}`,
        ),
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法读取目录");
    } finally {
      setLoading(false);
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
  const submit = async () => {
    if (!action || !listing || working) return;
    setWorking(true);
    setError("");
    try {
      const parent = listing.path;
      if (action === "folder") await post("/api/fs/directories", { parent, name });
      else await post("/api/fs/operate", {
        parent, action, name: menu?.name ?? name, output: name,
        confirm: menu?.path, modifiedAt: menu?.modifiedAt, type: menu?.type,
      });
      if (name.startsWith(".")) setShowHidden(true);
      await load(parent);
    } catch (e) { setError((e as Error).message); }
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
  const entries = useMemo(
    () =>
      (listing?.entries ?? []).filter((entry) => showHidden || !entry.hidden),
    [listing, showHidden],
  );
  const changedFilePath = (filePath: string) => resolveChangedFile(filePath, rootPath);
  const openChanged = (file: { path: string }) => onOpenFile(fileEntryFromPath(changedFilePath(file.path)));
  return (
    <div className="workspace-files" {...fileDrop.handlers}>
      {fileDrop.dragging && <FileDropHint message={dropBlocked ?? "松开以上传到当前目录"} />}
      <div className="file-toolbar">
        <button
          className="mini-tool"
          disabled={working || !listing?.parent}
          onClick={() => listing?.parent && void load(listing.parent)}
          title="返回上级"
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
          title={labels[a]} aria-label={labels[a]} onClick={() => { setMenu(null); setAction(a); setName(""); setError(""); }}>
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
      {(menu || action) && <div className="file-ops">
        {menu && <strong title={menu.path}>{menu.name}</strong>}
        {!action && menu && <>
          <button onClick={() => {setAction("compress"); setName(menu.name + ".zip");}}>压缩</button>
          {menu.type === "file" && /\.zip$/i.test(menu.name) && <button onClick={() => {
            setAction("extract"); setName(menu.name.slice(0,-4) || "解压文件");
          }}>解压</button>}
          <button className="danger" onClick={() => setAction("delete")}>删除</button>
        </>}
        {action && <form onSubmit={e => { e.preventDefault(); void submit(); }}>
          {action === "delete" ? <p>永久删除{menu?.type === "directory" ? "此文件夹及全部内容" : "此文件"}？此操作无法撤销。</p>
            : <input autoFocus aria-label={labels[action] + "名称"} placeholder={labels[action] + "名称"} value={name}
              onChange={e => setName(e.target.value)} disabled={working}/>}
          <button className={action === "delete" ? "danger" : ""} disabled={working || action !== "delete" && !name.trim()}>
            {working ? "处理中…" : labels[action]}</button>
        </form>}
        <button disabled={working} onClick={() => {setAction(undefined); setMenu(null);setError("");}}>取消</button>
      </div>}
      {uploadProgress && <FileUploadProgress progress={uploadProgress} />}
      {changedFiles?.length ? (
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
      <div className="files-subtitle">
        <span>目录内容</span>
        <label>
          <input
            type="checkbox"
            checked={showHidden}
            onChange={(event) => setShowHidden(event.target.checked)}
          />
          隐藏文件
        </label>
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
            <div key={entry.name} className="file-entry">
              <button
                className="file-entry-main" disabled={working}
                onClick={() =>
                  entry.type === "directory"
                    ? void load(entry.path)
                    : onOpenFile(entry)
                }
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
                onClick={() => { setAction(undefined);setMenu(entry);setName("");setError(""); }}>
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
  const rawUrl = entry.imageData || `/api/fs/raw?path=${encodeURIComponent(entry.path)}`;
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
          {entry.kind === "image" && <img src={rawUrl} alt={entry.name} />}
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
