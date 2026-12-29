import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, constants, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile, chmod } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { resolveServerDirectory } from "./serverDirectory.js";

const name = z.string().min(1).max(255).refine(n => n !== "." && n !== ".." && !/[\\/\x00-\x1f]/.test(n)
  && (process.platform !== "win32" || !/[:*?"<>|]|[. ]$/.test(n)), "名称无效");
const base = z.object({ parent: z.string().min(1), name });
export const operation = z.discriminatedUnion("action", [
  base.extend({ action: z.literal("create") }),
  base.extend({ action: z.literal("delete"), confirm: z.string().min(1), modifiedAt: z.string(), type: z.enum(["file","directory"]) }),
  base.extend({ action: z.enum(["compress","extract"]), output: name }),
]);
export const edit = z.object({ path: z.string().min(1), revision: z.string().length(64), content: z.string() });
export const revision = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

// Stream ZIPs in a separate process. No shell, archive paths or symlinks are trusted.
const zipWorker = String.raw`
import sys, os, zipfile, shutil, stat, pathlib
mode, src, dst = sys.argv[1:]
if mode == 'compress':
    with zipfile.ZipFile(dst,'w',zipfile.ZIP_DEFLATED,compresslevel=4,strict_timestamps=False) as z:
        def add(p, name):
            m=os.lstat(p).st_mode
            if stat.S_ISLNK(m) or not (stat.S_ISDIR(m) or stat.S_ISREG(m)):
                raise ValueError("不支持符号链接或特殊文件: "+name)
            z.write(p,name)
            if stat.S_ISDIR(m):
                with os.scandir(p) as entries:
                    for e in entries:
                        add(e.path,name+'/'+e.name)
        add(src,os.path.basename(src))
else:
    with zipfile.ZipFile(src) as z:
        if len(z.filelist)>100000 or sum(e.file_size for e in z.filelist)>min(16*1024**3,shutil.disk_usage(dst).free):
            raise ValueError("压缩包过大或空间不足")
        for e in z.infolist():
            parts=e.filename.rstrip('/').split('/')
            if (any(not p or p in ('.','..') or ':' in p or '\\' in p or (os.name=='nt' and (p.endswith((' ','.')) or pathlib.PureWindowsPath(p).is_reserved())) for p in parts)
                or stat.S_ISLNK(e.external_attr>>16)):
                raise ValueError("压缩包包含不安全的路径或链接")
            out=os.path.join(dst,*parts)
            if os.path.commonpath([os.path.realpath(out),dst])!=dst:
                raise ValueError("无效解压路径")
            if e.is_dir():
                os.makedirs(out,exist_ok=True)
            else:
                os.makedirs(os.path.dirname(out),exist_ok=True)
                with z.open(e) as f, open(out,'xb') as o:
                    shutil.copyfileobj(f,o,1024*1024)
`;

export async function operateFile(input: z.infer<typeof operation>, cwd: string) {
  const parent = await resolveServerDirectory(input.parent, cwd);
  const target = path.join(parent, input.name);
  if (input.action === "create") {
    await writeFile(target, "", { flag: "wx", mode: 0o600 });
    return { path: target };
  }
  const info = await lstat(target);
  if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory()) || await realpath(target) !== target)
    throw new Error("不支持链接或特殊文件");
  if (input.action === "delete") {
    if (input.confirm !== target || info.mtime.toISOString() !== input.modifiedAt || info.isDirectory() !== (input.type === "directory"))
      throw new Error("目标已改变，请刷新后重新确认");
    await rm(target, { recursive: info.isDirectory() });
    return { path: target };
  }
  const dest = path.join(parent, input.output);
  if (input.action === "compress") {
    if (!dest.toLowerCase().endsWith(".zip")) throw new Error("压缩文件名应以 .zip 结尾");
    await writeFile(dest, "", { flag: "wx", mode: 0o600 });
  } else {
    if (!info.isFile()) throw new Error("请选择 ZIP 文件");
    await mkdir(dest, { mode: 0o700 });
  }
  try {
    await promisify(execFile)(process.platform === "win32" ? "python" : "python3",
      ["-I", "-X", "utf8", "-c", zipWorker, input.action, target, dest], { windowsHide: true });
    return { path: dest };
  } catch (e) {
    await rm(dest, { recursive: true, force: true });
    const message = (e as { stderr?: string }).stderr?.trim().split("\n").at(-1);
    throw new Error(message || "ZIP 操作失败，请检查 Python 3 是否可用");
  }
}

const editing = new Set<string>();
export async function saveText(input: z.infer<typeof edit>, isText: (p: string) => boolean) {
  const target = await realpath(input.path);
  const limit = 5 * 1024 * 1024;
  if (!isText(target) || input.content.includes("\0") || Buffer.byteLength(input.content) > limit)
    throw new Error("仅支持 5 MiB 以内的 UTF-8 文本");
  if (editing.has(target)) throw new Error("文件正在保存，请稍后重试");
  editing.add(target);
  const tmp = path.join(path.dirname(target), ".codex-edit-" + randomUUID());
  try {
    await access(target, constants.W_OK);
    const info = await stat(target);
    if (!info.isFile() || info.size > limit) throw new Error("不是可编辑的文本文件");
    const bytes = Buffer.from(input.content);
    await writeFile(tmp, bytes, { flag:"wx", mode:0o600 });
    const current = await readFile(target);
    if (revision(current) !== input.revision) throw new Error("服务器文件已被修改，请复制草稿后重新打开文件");
    if (current.includes(0) || !Buffer.from(current.toString()).equals(current)) throw new Error("文件不是 UTF-8 文本");
    await chmod(tmp, info.mode & 0o777);
    await rename(tmp, target);
    return { revision: revision(bytes), size: bytes.length };
  } finally {
    editing.delete(target);
    await rm(tmp, { force:true });
  }
}
