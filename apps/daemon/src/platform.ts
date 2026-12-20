import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export const isWindows = process.platform === "win32";

export function defaultShellCommand(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.CODEX_CONSOLE_SHELL) return env.CODEX_CONSOLE_SHELL;
  if (platform === "win32") return "powershell.exe";
  return env.SHELL ?? "/bin/bash";
}

export function defaultLibreOfficeCommand(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.CODEX_CONSOLE_LIBREOFFICE) return env.CODEX_CONSOLE_LIBREOFFICE;
  return platform === "win32" ? "soffice" : "libreoffice";
}

export function shellSpawnArgs(
  shell: string,
  command: string,
): string[] {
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

function resolveNpmCmdShim(cmdPath: string): string | null {
  try {
    const content = readFileSync(cmdPath, "utf8").slice(0, 8192);
    const match = content.match(
      /"%(?:dp0%|~dp0)(?:\\)?([^"\r\n]+?\.(?:m|c)?js)"/i,
    );
    if (!match?.[1]) return null;
    const relative = match[1].replace(/^\\+/, "");
    const candidate = path.resolve(path.dirname(cmdPath), relative);
    return isRegularFile(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function quoteCmdArgument(value: string): string {
  if (!value) return '""';
  const escaped = value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return /[\s"&|<>^()%!]/.test(value) ? `"${escaped}"` : escaped;
}

function findWindowsExecutable(
  command: string,
  env: NodeJS.ProcessEnv,
): string | null {
  const hasPathPart =
    command.includes("\\") || command.includes("/") || /^[A-Za-z]:/.test(command);
  const ext = path.win32.extname(command).toLowerCase();
  const pathExtRaw = env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD";
  const pathExts = pathExtRaw
    .split(";")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.startsWith("."));
  // Prefer native executables over batch shims when searching extensionless names.
  const orderedExts = [
    ...pathExts.filter((e) => e === ".exe" || e === ".com"),
    ...pathExts.filter((e) => e !== ".exe" && e !== ".com"),
  ];

  const probe = (basePath: string): string | null => {
    if (ext) {
      return isRegularFile(basePath) ? basePath : null;
    }
    for (const suffix of orderedExts) {
      const candidate = basePath + suffix;
      if (isRegularFile(candidate)) return candidate;
    }
    return null;
  };

  if (hasPathPart) {
    return probe(command);
  }

  const pathValue = env.PATH ?? env.Path ?? "";
  for (const rawDir of pathValue.split(";")) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    const found = probe(path.join(dir, command));
    if (found) return found;
  }
  return null;
}

export type SpawnSpec = {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
};

export function resolveCommandForSpawn(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): SpawnSpec {
  if (process.platform !== "win32") {
    return { command, args };
  }
  const directExt = path.win32.extname(command).toLowerCase();
  if (
    (directExt === ".js" || directExt === ".mjs" || directExt === ".cjs") &&
    existsSync(command)
  ) {
    return { command: process.execPath, args: [command, ...args] };
  }
  const resolved = findWindowsExecutable(command, env);
  if (!resolved) {
    return { command, args };
  }
  const resolvedExt = path.win32.extname(resolved).toLowerCase();
  if (resolvedExt === ".js" || resolvedExt === ".mjs" || resolvedExt === ".cjs") {
    return { command: process.execPath, args: [resolved, ...args] };
  }
  if (resolvedExt === ".cmd" || resolvedExt === ".bat") {
    const shimTarget = resolveNpmCmdShim(resolved);
    if (shimTarget) {
      return { command: process.execPath, args: [shimTarget, ...args] };
    }
    const line = [quoteCmdArgument(resolved), ...args.map(quoteCmdArgument)].join(" ");
    return {
      command: env.ComSpec ?? env.COMSPEC ?? "cmd.exe",
      args: ["/d", "/s", "/c", `"${line}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command: resolved, args };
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
  try {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.on("error", () => {
      try {
        child.kill();
      } catch {
        /* The process has already exited. */
      }
    });
  } catch {
    try {
      child.kill();
    } catch {
      /* The process has already exited. */
    }
  }
}
