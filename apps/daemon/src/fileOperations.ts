import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, constants, link, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile, chmod } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { resolveServerDirectory } from "./serverDirectory.js";

const name = z.string().min(1).max(255).refine(n => n !== "." && n !== ".." && !/[\\/\x00-\x1f]/.test(n)
  && (process.platform !== "win32" || !/[:*?"<>|]|[. ]$/.test(n)), "名称无效");
const base = z.object({ parent: z.string().min(1), name });
const selection = z.array(name).min(1).max(1000);
const confirmation = z.object({ name, confirm: z.string().min(1), modifiedAt: z.string(), type: z.enum(["file","directory"]) });
export const operation = z.discriminatedUnion("action", [
  base.extend({ action: z.literal("create") }),
  base.merge(confirmation).extend({ action: z.literal("delete"), items: z.array(confirmation).min(1).max(1000).optional() }),
  base.extend({ action: z.literal("move"), names: selection, destination: z.string().min(1) }),
  base.extend({ action: z.literal("compress"), output: name, names: selection.optional() }),
  base.extend({ action: z.literal("extract"), output: name }),
]);
export const edit = z.object({ path: z.string().min(1), revision: z.string().length(64), content: z.string() });
export const revision = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

// Stream ZIPs in a separate process. No shell, archive paths or symlinks are trusted.
const zipWorker = String.raw`
import sys, os, zipfile, shutil, stat, pathlib, json
mode, src, dst = sys.argv[1:]
if mode == 'compress':
    skipped=0
    with zipfile.ZipFile(dst,'w',zipfile.ZIP_DEFLATED,compresslevel=4,strict_timestamps=False) as z:
        def add(p, name):
            global skipped
            info=os.lstat(p)
            m=info.st_mode
            if stat.S_ISLNK(m) or getattr(info,'st_file_attributes',0) & 1024 or not (stat.S_ISDIR(m) or stat.S_ISREG(m)):
                skipped+=1
                return
            # Already compressed media can be very large; avoid recompressing it.
            stored = os.path.splitext(p)[1].lower() in ('.zip','.gz','.7z','.rar','.png','.jpg','.jpeg','.webp','.mp4','.mkv','.mp3','.mov','.pptx','.docx','.xlsx')
            z.write(p,name,compress_type=zipfile.ZIP_STORED if stored else zipfile.ZIP_DEFLATED)
            if stat.S_ISDIR(m):
                with os.scandir(p) as entries:
                    for e in entries:
                        add(e.path,name+'/'+e.name)
        for name in json.load(sys.stdin):
            add(os.path.join(src,name),name)
    print(skipped)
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
  const names = input.action === "delete" ? (input.items ?? [input]).map(item => item.name)
    : input.action === "extract" ? [input.name] : input.names ?? [input.name];
  if (names[0] !== input.name || new Set(names).size !== names.length) throw new Error("选择列表无效");
  const targets = await Promise.all(names.map(async (entry, i) => {
    const source = path.join(parent, entry);
    const info = await lstat(source);
    if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory()) || await realpath(source) !== source)
      throw new Error("不支持链接或特殊文件：" + entry);
    if (input.action === "delete") {
      const item = input.items?.[i] ?? input;
      if (item.confirm !== source || info.mtime.toISOString() !== item.modifiedAt || info.isDirectory() !== (item.type === "directory"))
        throw new Error("目标已改变，请刷新后重新确认");
    }
    if (input.action === "extract" && !info.isFile()) throw new Error("请选择 ZIP 文件");
    return { source, info };
  }));
  if (input.action === "delete") {
    let removed = 0;
    try {
      for (const { source, info } of targets) {
        await rm(source, { recursive: info.isDirectory() });
        removed++;
      }
    } catch (e) { throw new Error("已删除 " + removed + " 项，请刷新目录。" + (e as Error).message); }
    return { path: parent };
  }
  if (input.action === "move") {
    const folder = await resolveServerDirectory(input.destination, parent);
    const device = (await stat(folder)).dev;
    if (folder === parent) throw new Error("已在此目录");
    for (const { source, info } of targets) {
      const relative = path.relative(source, folder);
      if (!relative || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative)))
        throw new Error("不能将文件夹移动到自身或其子目录");
      if (info.dev !== device) throw new Error("暂不支持跨磁盘移动");
      await lstat(path.join(folder, path.basename(source))).then(() => {
        throw new Error("目标已存在：" + path.basename(source));
      }, error => { if (error.code !== "ENOENT") throw error; });
    }
    // Never replace a destination created after the preflight check.
    if (process.platform === "win32") {
      // Windows os.rename refuses existing paths. Use one interpreter for the whole selection.
      const worker = promisify(execFile)("python", ["-I", "-X", "utf8", "-c", `
import os, sys, json
for name in json.load(sys.stdin):
    os.rename(os.path.join(sys.argv[1],name),os.path.join(sys.argv[2],name))
`, parent, folder], { windowsHide:true });
      worker.child.stdin?.on("error", () => {}).end(JSON.stringify(names));
      await worker.catch(() => { throw new Error("移动未全部完成，请刷新目录并检查目标权限和 Python 3"); });
    } else {
      let count = 0;
      try {
        for (const { source } of targets) {
          const to = path.join(folder, path.basename(source));
          await promisify(execFile)("mv", ["-nT","--",source,to]);
          await lstat(source).then(() => { throw new Error("目标已存在"); },
            error => { if (error.code !== "ENOENT") throw error; });
          count++;
        }
      } catch (e) { throw new Error("已移动 " + count + " 项，请刷新目录。" + (e as Error).message); }
    }
    return { path: folder };
  }
  const dest = path.join(parent, input.output);
  const tmp = input.action === "compress" ? path.join(parent, ".codex-zip-" + randomUUID()) : dest;
  if (input.action === "compress") {
    if (!dest.toLowerCase().endsWith(".zip")) throw new Error("压缩文件名应以 .zip 结尾");
    await lstat(dest).then(() => { throw new Error("同名文件或目录已存在"); },
      error => { if (error.code !== "ENOENT") throw error; });
    await writeFile(tmp, "", { flag: "wx", mode: 0o600 });
  } else {
    await mkdir(dest, { mode: 0o700 });
  }
  try {
    const worker = promisify(execFile)(process.platform === "win32" ? "python" : "python3",
      ["-I", "-X", "utf8", "-c", zipWorker, input.action, input.action === "compress" ? parent : target, tmp], { windowsHide: true });
    worker.child.stdin?.on("error", () => {}).end(JSON.stringify(names));
    const { stdout } = await worker;
    if (input.action === "compress") {
      await link(tmp, dest);
      await rm(tmp);
    }
    return { path: dest, skipped: Number(stdout.trim()) || 0 };
  } catch (e) {
    await rm(tmp, { recursive: true, force: true });
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw e;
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
