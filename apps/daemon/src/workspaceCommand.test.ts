import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { defaultShellCommand, isWindows } from "./platform.js";
import { runWorkspaceCommand, validateShellCommand } from "./workspaceCommand.js";

describe("workspace shell commands", () => {
  it("validates empty, oversized, and null-containing commands", () => {
    expect(() => validateShellCommand("  ")).toThrow("命令不能为空");
    expect(() => validateShellCommand("x".repeat(16_001))).toThrow("16000");
    expect(() => validateShellCommand("printf '\0'")).toThrow("空字符");
  });

  it("runs arbitrary shell syntax in the selected directory", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "codex-console-shell-"));
    try {
      const result = isWindows
        ? await runWorkspaceCommand({
          command: "[System.IO.File]::WriteAllText('result.txt', ('hello').ToUpper()); Write-Host -NoNewline (Get-Content -Raw 'result.txt')",
          cwd,
          shell: defaultShellCommand(),
        })
        : await runWorkspaceCommand({
          command: "printf 'hello' | tr a-z A-Z > result.txt && cat result.txt",
          cwd,
          shell: "/bin/bash",
        });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("HELLO");
      expect((await readFile(path.join(cwd, "result.txt"), "utf8")).trim()).toBe("HELLO");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it.skipIf(!isWindows)("keeps cmd.exe quotes and shell operators intact", async () => {
    const result = await runWorkspaceCommand({ shell: "cmd.exe", cwd: os.tmpdir(), command: 'echo "a b" && echo ok' });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('"a b"');
    expect(result.stdout).toContain("ok");
  });

  it("stops a running process group through AbortSignal", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "codex-console-shell-"));
    try {
      const controller = new AbortController();
      const running = runWorkspaceCommand({
        command: isWindows ? "Start-Sleep -Seconds 30" : "sleep 30",
        cwd,
        shell: isWindows ? defaultShellCommand() : "/bin/bash",
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), isWindows ? 200 : 50);
      const result = await running;
      expect(result.aborted).toBe(true);
      expect(result.exitCode).not.toBe(0);
      expect(result.durationMs).toBeLessThan(5000);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
