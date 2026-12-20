import { spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
export { resolveCommandForSpawn } from "./spawnCommand.mjs";

export const isWindows = process.platform === "win32";

export function defaultShellCommand(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.CODEX_CONSOLE_SHELL !== undefined) return env.CODEX_CONSOLE_SHELL;
  if (platform === "win32") return "powershell.exe";
  return env.SHELL ?? "/bin/bash";
}

export function defaultLibreOfficeCommand(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.CODEX_CONSOLE_LIBREOFFICE !== undefined) return env.CODEX_CONSOLE_LIBREOFFICE;
  return platform === "win32" ? "soffice" : "libreoffice";
}

export function shellSpawnArgs(
  shell: string,
  command: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== "win32") return ["-c", command];
  const name = path.win32.basename(shell).toLowerCase();
  if (name === "cmd" || name === "cmd.exe") {
    return ["/d", "/s", "/c", command];
  }
  if (
    name === "powershell" ||
    name === "powershell.exe" ||
    name === "pwsh" ||
    name === "pwsh.exe"
  ) {
    const utf8Setup =
      "[Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " +
      "$OutputEncoding = [System.Text.Encoding]::UTF8; ";
    return ["-NoLogo", "-NoProfile", "-Command", utf8Setup + command];
  }
  return ["-c", command];
}

export function sameHostPath(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

export function childSystemEnv(
  base: NodeJS.ProcessEnv,
  overrides: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  if (platform === "win32") {
    for (const key of [
      "SystemRoot",
      "WINDIR",
      "PATHEXT",
      "COMSPEC",
      "APPDATA",
      "LOCALAPPDATA",
      "USERPROFILE",
      "TEMP",
      "TMP",
    ]) {
      const value = base[key] ?? base[key.toUpperCase()];
      if (value !== undefined) env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function isRegularFile(filename: string): boolean {
  try {
    return statSync(filename).isFile();
  } catch {
    return false;
  }
}

export function hasCommandInPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!command.trim()) return false;
  if (platform === "win32") {
    const hasPathPart = command.includes("\\") || command.includes("/") || /^[A-Za-z]:/.test(command);
    const ext = path.win32.extname(command).toLowerCase();
    const pathExts = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
      .split(";")
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item.startsWith("."));
    const probe = (basePath: string) =>
      ext ? isRegularFile(basePath) : pathExts.some((suffix) => isRegularFile(basePath + suffix));
    if (hasPathPart) return probe(command);
    const pathEnv = env.Path ?? env.PATH ?? "";
    for (const rawDir of pathEnv.split(";")) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
      if (dir && probe(path.win32.join(dir, command))) return true;
    }
    return false;
  }
  if (command.includes("/")) return isRegularFile(command);
  const pathEnv = env.PATH ?? "";
  for (const dir of pathEnv.split(":")) {
    if (dir && isRegularFile(path.posix.join(dir, command))) return true;
  }
  return false;
}

export function terminateProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
): void {
  if (!child.pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        /* The process has already exited. */
      }
    }
    return;
  }
  const fallback = () => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill(); } catch { /* Already exited. */ }
    }
  };
  if (!process.env.SystemRoot) return fallback();
  try {
    const taskkill = path.join(process.env.SystemRoot, "System32", "taskkill.exe");
    const killer = spawn(taskkill, ["/pid", String(child.pid), "/t", "/f"], {
      stdio: "ignore", windowsHide: true,
    });
    killer.once("exit", (code) => { if (code) fallback(); });
    killer.once("error", fallback);
  } catch { fallback(); }
}
