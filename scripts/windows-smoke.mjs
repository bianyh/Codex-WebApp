import { spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// Keep the cleanup owner outside the job and delete only its own fixture.
export async function runWindowsSmoke(entryUrl) {
  if (process.platform !== "win32") throw new Error("Windows only");
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "codex-console-smoke-")));
  try {
    const shell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const result = spawnSync(shell, [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", path.join(import.meta.dirname, "windows-smoke-job.ps1"), process.execPath, entryUrl,
    ], {
      cwd: path.resolve(import.meta.dirname, ".."), windowsHide: true, stdio: "inherit",
      env: { ...process.env, CODEX_SMOKE_ROOT: root },
    });
    if (result.error) throw result.error;
    return result.status ?? 1;
  } finally {
    // Windows can release file handles asynchronously after job termination.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}
