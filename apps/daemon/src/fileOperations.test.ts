import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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
