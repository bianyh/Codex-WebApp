import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultLibreOfficeCommand, defaultShellCommand, hasCommandInPath, isWindows } from "./platform.js";

function resolveOptionalProviderEnabled(flagValue: string | undefined, explicitCommand: string | undefined, command: string): boolean {
  const flag = flagValue?.trim().toLowerCase();
  if (flag === "0" || flag === "false" || flag === "no" || flag === "off") return false;
  if (flag === "1" || flag === "true" || flag === "yes" || flag === "on") return true;
  if (explicitCommand?.trim()) return true;
  if (process.env.VITEST) return false;
  return hasCommandInPath(command);
}

function resolveDshCommand(): string {
  if (process.env.CODEX_DSH_COMMAND?.trim()) return process.env.CODEX_DSH_COMMAND.trim();
  if (hasCommandInPath("dsh")) return "dsh";
  if (isWindows) {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    const desktopCmd = path.join(localAppData, "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd");
    if (existsSync(desktopCmd)) return desktopCmd;
  }
  return "dsh";
}

const agyCommand = process.env.CODEX_AGY_COMMAND ?? "agy";
const dshCommand = resolveDshCommand();

export const config = {
  host: process.env.CODEX_CONSOLE_HOST ?? "127.0.0.1",
  port: Number(process.env.CODEX_CONSOLE_PORT ?? 8787),
  origin: process.env.CODEX_CONSOLE_ORIGIN ?? "",
  dataDir: process.env.CODEX_CONSOLE_DATA_DIR ?? path.join(os.homedir(), ".local", "state", "codex-console"),
  codexCommand: process.env.CODEX_COMMAND ?? "codex",
  agyCommand,
  agyEnabled: resolveOptionalProviderEnabled(process.env.CODEX_AGY_ENABLED, process.env.CODEX_AGY_COMMAND, agyCommand),
  dshCommand,
  dshEnabled: resolveOptionalProviderEnabled(process.env.CODEX_DSH_ENABLED, process.env.CODEX_DSH_COMMAND, dshCommand),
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
