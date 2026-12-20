import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  childSystemEnv,
  defaultLibreOfficeCommand,
  defaultShellCommand,
  isWindows,
  resolveCommandForSpawn,
  sameHostPath,
  shellSpawnArgs,
} from "./platform.js";

describe("platform helpers", () => {
  it("selects platform-appropriate shell and LibreOffice defaults", () => {
    expect(defaultShellCommand({}, "linux")).toBe("/bin/bash");
    expect(defaultShellCommand({ SHELL: "/bin/zsh" }, "darwin")).toBe("/bin/zsh");
    expect(defaultShellCommand({}, "win32")).toBe("powershell.exe");
    expect(defaultShellCommand({ CODEX_CONSOLE_SHELL: "pwsh.exe" }, "win32")).toBe("pwsh.exe");
    expect(defaultLibreOfficeCommand({}, "linux")).toBe("libreoffice");
    expect(defaultLibreOfficeCommand({}, "win32")).toBe("soffice");
    expect(defaultLibreOfficeCommand({ CODEX_CONSOLE_LIBREOFFICE: "C:\\LO\\soffice.exe" }, "win32")).toBe("C:\\LO\\soffice.exe");
  });

  it("builds shell invocation arguments per shell family", () => {
    expect(shellSpawnArgs("/opt/pwsh", "echo hi", "linux")).toEqual(["-c", "echo hi"]);
    expect(shellSpawnArgs("/bin/bash", "echo hi")).toEqual(["-c", "echo hi"]);
    expect(shellSpawnArgs("C:\\Program Files\\Git\\bin\\bash.exe", "echo hi")).toEqual(["-c", "echo hi"]);
    expect(shellSpawnArgs("cmd.exe", "echo hi", "win32")).toEqual(["/d", "/s", "/c", "echo hi"]);
    const psArgs = shellSpawnArgs("powershell.exe", "Write-Output hi", "win32");
    expect(psArgs.slice(0, 3)).toEqual(["-NoLogo", "-NoProfile", "-Command"]);
    expect(psArgs[3]).toContain("UTF8");
    expect(psArgs[3]).toContain("Write-Output hi");
  });

  it("compares paths case-insensitively on Windows only", () => {
    expect(sameHostPath("C:\\Users\\Demo", "c:\\users\\demo", "win32")).toBe(true);
    expect(sameHostPath("/home/Demo", "/home/demo", "linux")).toBe(false);
  });

  it("preserves required Windows system variables in minimal child environments", () => {
    const winEnv = childSystemEnv(
      { SystemRoot: "C:\\Windows", PATHEXT: ".EXE;.CMD", SECRET_TOKEN: "hidden" },
      { PATH: "C:\\bin", TEMP: "C:\\tmp" },
      "win32",
    );
    expect(winEnv).toMatchObject({ SystemRoot: "C:\\Windows", PATHEXT: ".EXE;.CMD", PATH: "C:\\bin", TEMP: "C:\\tmp" });
    expect(winEnv.SECRET_TOKEN).toBeUndefined();

    const linuxEnv = childSystemEnv(
      { SystemRoot: "ignored", SECRET_TOKEN: "hidden" },
      { PATH: "/usr/bin", LANG: "C.UTF-8" },
      "linux",
    );
    expect(linuxEnv).toEqual({ PATH: "/usr/bin", LANG: "C.UTF-8" });
  });

  it.skipIf(!isWindows)("resolves npm .cmd shims and .mjs fixtures directly to node on Windows", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-platform-"));
    try {
      const binDir = path.join(root, "node_modules", "@openai", "codex", "bin");
      await mkdir(binDir, { recursive: true });
      const scriptPath = path.join(binDir, "codex.js");
      await writeFile(scriptPath, "console.log('ok');\n");
      const cmdPath = path.join(root, "codex.cmd");
      await writeFile(
        cmdPath,
        '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
      );
      // Extensionless POSIX shim next to .cmd should not shadow codex.cmd on Windows.
      await writeFile(path.join(root, "codex"), "#!/bin/sh\necho posix\n");

      const fromPath = resolveCommandForSpawn("codex", ["app-server", "--listen", "stdio://"], {
        ...process.env,
        PATH: root,
      });
      expect(fromPath).toEqual({
        command: process.execPath,
        args: [scriptPath, "app-server", "--listen", "stdio://"],
      });

      await writeFile(cmdPath, "@echo off\r\ncustom.exe %*\r\n");
      expect(() => resolveCommandForSpawn(cmdPath, ["a&b"])).toThrow("native executable");
      const fromMjs = resolveCommandForSpawn(scriptPath, ["--version"]);
      expect(fromMjs).toEqual({
        command: process.execPath,
        args: [scriptPath, "--version"],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
