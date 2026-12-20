import { readFileSync, statSync } from "node:fs";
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
    if (statSync(cmdPath).size > 8192) return null;
    const content = readFileSync(cmdPath, "utf8");
    const match = content.match(/"%(?:dp0%|~dp0)(?:\\)?([^"\r\n]+?\.(?:m|c)?js)"/i);
    if (!match?.[1]) return null;
    const relative = match[1].replace(/^\\+/, "");
    const candidate = path.resolve(path.dirname(cmdPath), relative);
    return isRegularFile(candidate) ? candidate : null;
  } catch {
    return null;
  }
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
  if (hasPathPart) return probe(path.resolve(command));
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const rawDir of pathValue.split(";")) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!path.isAbsolute(dir)) continue;
    const found = probe(path.join(dir, command));
    if (found) return found;
  }
  return null;
}

// Used by both the compiled daemon and scripts that run before the build.
/**
 * @param {string} command
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 */
export function resolveCommandForSpawn(command, args, env = process.env) {
  if (process.platform !== "win32") return { command, args };
  // Resolve against the configured PATH, never the selected project directory.
  const resolved = findWindowsExecutable(command, env);
  if (!resolved) throw Object.assign(new Error("Windows executable not found: " + command), { code: "ENOENT" });
  const resolvedExt = path.win32.extname(resolved).toLowerCase();
  if (resolvedExt === ".js" || resolvedExt === ".mjs" || resolvedExt === ".cjs") {
    return { command: process.execPath, args: [resolved, ...args] };
  }
  if (resolvedExt === ".cmd" || resolvedExt === ".bat") {
    const shimTarget = resolveNpmCmdShim(resolved);
    if (shimTarget) return { command: process.execPath, args: [shimTarget, ...args] };
    // Batch expansion can reinterpret filenames and quoted Codex settings.
    throw new Error("Use a native executable or an npm JavaScript shim: " + command);
  }
  return { command: resolved, args };
}
