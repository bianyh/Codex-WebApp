import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { runWindowsSmoke } from "./windows-smoke.mjs";

it.skipIf(process.platform !== "win32")("releases a Windows fixture held by a surviving helper and preserves the worker failure", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "job test "));
  try {
    const entry = pathToFileURL(path.join(dir, "worker with spaces.mjs"));
    await writeFile(entry, `
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      const root = process.env.CODEX_SMOKE_ROOT;
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { cwd: root, stdio: "ignore" });
      child.unref();
      writeFileSync(new URL("result.json", import.meta.url), JSON.stringify({ root, pid: child.pid }));
      process.exitCode = 7;
    `);
    expect(await runWindowsSmoke(entry.href)).toBe(7);
    const { root, pid } = JSON.parse(await readFile(path.join(dir, "result.json"), "utf8"));
    expect(pid).toBeGreaterThan(0);
    await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
