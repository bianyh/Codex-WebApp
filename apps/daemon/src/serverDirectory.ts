import path from "node:path";
import { realpath, stat } from "node:fs/promises";
import { isWindows } from "./platform.js";

export async function resolveServerPath(value: string, baseDirectory: string): Promise<string> {
  const normalized = isWindows && /^[A-Za-z]:$/.test(value.trim()) ? `${value.trim()}\\` : value;
  const candidate = path.isAbsolute(normalized) ? normalized : path.resolve(baseDirectory, normalized);
  return realpath(candidate);
}

export async function resolveServerDirectory(value: string, baseDirectory: string): Promise<string> {
  const resolved = await resolveServerPath(value, baseDirectory);
  if (!(await stat(resolved)).isDirectory()) throw new Error("路径不是文件夹");
  return resolved;
}
