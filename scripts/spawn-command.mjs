import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

function isRegularFile(filename) {
  try {
    return statSync(filename).isFile();
  } catch {
    return false;
  }
}

function resolveNpmCmdShim(cmdPath) {
  try {
    const content = readFileSync(cmdPath, "utf8").slice(0, 8192);
    const match = content.match(/"%(?:dp0%|~dp0)(?:\\)?([^"\r\n]+?\.(?:m|c)?js)"/i);
    if (!match?.[1]) return null;
    const relative = match[1].replace(/^\\+/, "");
    const candidate = path.resolve(path.dirname(cmdPath), relative);
    return isRegularFile(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function quoteCmdArgument(value) {
  if (!value) return '""';
  const escaped = value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return /[\s"&|<>^()%!]/.test(value) ? `"${escaped}"` : escaped;
}

function findWindowsExecutable(command, env) {
  const hasPathPart =
    command.includes("\\") || command.includes("/") || /^[A-Za-z]:/.test(command);
  const ext = path.win32.extname(command).toLowerCase();
  const pathExts = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.startsWith("."));
  const orderedExts = [
    ...pathExts.filter((e) => e === ".exe" || e === ".com"),
    ...pathExts.filter((e) => e !== ".exe" && e !== ".com"),
  ];
  const probe = (basePath) => {
    if (ext) return isRegularFile(basePath) ? basePath : null;
    for (const suffix of orderedExts) {
      if (isRegularFile(basePath + suffix)) return basePath + suffix;
    }
    return null;
  };
  if (hasPathPart) return probe(command);
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const rawDir of pathValue.split(";")) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    const found = probe(path.join(dir, command));
    if (found) return found;
  }
  return null;
}

export function resolveCommandForSpawn(command, args, env = process.env) {
  if (process.platform !== "win32") return { command, args };
  const directExt = path.win32.extname(command).toLowerCase();
  if ((directExt === ".js" || directExt === ".mjs" || directExt === ".cjs") && existsSync(command)) {
    return { command: process.execPath, args: [command, ...args] };
  }
  const resolved = findWindowsExecutable(command, env);
  if (!resolved) return { command, args };
  const resolvedExt = path.win32.extname(resolved).toLowerCase();
  if (resolvedExt === ".js" || resolvedExt === ".mjs" || resolvedExt === ".cjs") {
    return { command: process.execPath, args: [resolved, ...args] };
  }
  if (resolvedExt === ".cmd" || resolvedExt === ".bat") {
    const shimTarget = resolveNpmCmdShim(resolved);
    if (shimTarget) return { command: process.execPath, args: [shimTarget, ...args] };
    const line = [quoteCmdArgument(resolved), ...args.map(quoteCmdArgument)].join(" ");
    return {
      command: env.ComSpec ?? env.COMSPEC ?? "cmd.exe",
      args: ["/d", "/s", "/c", `"${line}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command: resolved, args };
}
