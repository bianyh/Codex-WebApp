import { mkdir, symlink, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { operateFile, operation, revision, saveText } from "./fileOperations.js";

it("creates, edits, checks conflicts, round-trips ZIPs and verifies delete confirmation", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "web-files-"));
  try {
    const run = (action:string, name:string, extra = {}) => operateFile(operation.parse({ action, parent, name, ...extra }),parent);
    const file = await run("create","笔记.md");
    await expect(run("create","笔记.md")).rejects.toThrow();
    const draft = { path: file.path, content: "# 中文\n", revision: revision(Buffer.alloc(0)) };
    await saveText(draft, () => true);
    await expect(saveText(draft, () => true)).rejects.toThrow("修改");
    await run("compress","笔记.md",{output:"note.zip"});
    const folder = (await run("extract","note.zip",{output:"copy"})).path;
    expect(await readFile(path.join(folder,"笔记.md"),"utf8")).toBe(draft.content);
    await expect(run("extract","note.zip",{output:"copy"})).rejects.toThrow();
    await run("compress","copy",{output:"folder.zip"});
    await run("extract","folder.zip",{output:"round"});
    expect(await readFile(path.join(parent,"round","copy","笔记.md"),"utf8")).toBe(draft.content);
    const meta = {type:"directory",modifiedAt:(await stat(folder)).mtime.toISOString()};
    await expect(run("delete","copy",{...meta,confirm:"wrong"})).rejects.toThrow();
    await run("delete","copy",{...meta,confirm:folder});
    await expect(stat(folder)).rejects.toThrow();
    await writeFile(file.path, "not zip");
    await expect(run("extract","笔记.md",{output:"broken"})).rejects.toThrow();
    await expect(stat(path.join(parent,"broken"))).rejects.toThrow();
    for (const name of ["..",".","a/b","a\\b",""]) expect(operation.safeParse({parent,name,action:"create"}).success).toBe(false);
  } finally { await rm(parent,{recursive:true,force:true}); }
}, 20000);

it("packs multiple roots and moves a selection only after validating every destination", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "batch files "));
  try {
    const run = (action:string, extra = {}) => operateFile(operation.parse({action, parent, name:"一.txt", names:["一.txt","docs"], ...extra}),parent);
    await writeFile(path.join(parent,"一.txt"),"one");
    await mkdir(path.join(parent,"docs"));
    await writeFile(path.join(parent,"docs","a"),"two");
    if (process.platform !== "win32") await symlink(parent,path.join(parent,"docs","loop"));
    const result = await run("compress",{output:"合并.zip"});
    expect(result.skipped).toBe(process.platform === "win32" ? 0 : 1);
    await expect(run("compress",{output:"合并.zip"})).rejects.toThrow();
    await run("extract",{name:"合并.zip",output:"output"});
    expect(await readFile(path.join(parent,"output","一.txt"),"utf8")).toBe("one");
    expect(await readFile(path.join(parent,"output","docs","a"),"utf8")).toBe("two");
    await expect(run("move",{destination:"docs"})).rejects.toThrow();
    await rm(path.join(parent,"output","一.txt"));
    await expect(run("move",{destination:"output"})).rejects.toThrow("已存在");
    await mkdir(path.join(parent,"target"));
    const {path: destination} = await run("move",{destination:"target"});
    const items = await Promise.all(["一.txt","docs"].map(async name => {
      const confirm = path.join(destination,name);
      const info = await stat(confirm);
      return { name,confirm,modifiedAt:info.mtime.toISOString(),type:info.isDirectory() ? "directory" : "file" };
    }));
    const del = (list:typeof items) => run("delete",{parent:destination,...items[0]!,items:list});
    await expect(del([items[0]!,{ ...items[1]!,confirm:"bad"}])).rejects.toThrow();
    expect(await readFile(items[0]!.confirm,"utf8")).toBe("one");
    await del(items);
    await expect(stat(items[0]!.confirm)).rejects.toThrow();
  } finally {await rm(parent,{recursive:true,force:true});}
},20000);
