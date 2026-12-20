import os from "node:os";
import path from "node:path";
import { defaultLibreOfficeCommand, defaultShellCommand, hasCommandInPath } from "./platform.js";

function resolveAgyEnabled(command: string): boolean {
  const flag = process.env.CODEX_AGY_ENABLED?.trim().toLowerCase();
  if (flag === "0" || flag === "false" || flag === "no" || flag === "off") return false;
  if (flag === "1" || flag === "true" || flag === "yes" || flag === "on") return true;
  if (process.env.CODEX_AGY_COMMAND?.trim()) return true;
  if (process.env.VITEST) return false;
  return hasCommandInPath(command);
}

const agyCommand = process.env.CODEX_AGY_COMMAND ?? "agy";

export const config = {
  host: process.env.CODEX_CONSOLE_HOST ?? "127.0.0.1",
  port: Number(process.env.CODEX_CONSOLE_PORT ?? 8787),
  origin: process.env.CODEX_CONSOLE_ORIGIN ?? "",
  dataDir: process.env.CODEX_CONSOLE_DATA_DIR ?? path.join(os.homedir(), ".local", "state", "codex-console"),
  codexCommand: process.env.CODEX_COMMAND ?? "codex",
  agyCommand,
  agyEnabled: resolveAgyEnabled(agyCommand),
  officialCodexHome: process.env.CODEX_OFFICIAL_HOME ?? path.join(process.env.CODEX_CONSOLE_DATA_DIR ?? path.join(os.homedir(), ".local", "state", "codex-console"), "profiles", "official", "codex-home"),
  officialProxyUrl: process.env.CODEX_OFFICIAL_PROXY_URL ?? "",
  shellCommand: defaultShellCommand(),
  libreOfficeCommand: defaultLibreOfficeCommand(),
  ffmpegCommand: process.env.CODEX_CONSOLE_FFMPEG ?? "ffmpeg",
  codexCwd: process.env.CODEX_CWD ?? process.cwd(),
  sessionDays: Number(process.env.CODEX_CONSOLE_SESSION_DAYS ?? 7),
};

export function allowedOrigin(requestOrigin?: string): boolean {
  if (!requestOrigin) return false;
  if (config.origin) return requestOrigin === config.origin;
  return requestOrigin.startsWith("http://127.0.0.1:") || requestOrigin.startsWith("http://localhost:") || requestOrigin.startsWith("http://192.168.") || requestOrigin.startsWith("http://10.") || requestOrigin.startsWith("https://");
}
