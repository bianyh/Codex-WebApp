import { createHash } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import path from "node:path";
import { CodexJsonlReader, maxFrameBytes } from "./codexJsonl.js";
import { config } from "./config.js";
import { isWindows } from "./platform.js";
import type { AdapterCapabilities, CodexProfile, PendingRequest, QueueEntry, RuntimeSettings, ThreadSummary } from "./types.js";

export type RuntimeQueue = { thread: ThreadSummary; entries: QueueEntry[] };
export type RuntimeState = {
  version: string;
  revision?: string;
  capabilities: AdapterCapabilities;
  pid?: number;
  active: [string, string][];
  loaded: string[];
  settings: [string, RuntimeSettings][];
  pending: [string | number, { threadId?: string; request: PendingRequest }][];
  queues: RuntimeQueue[];
  compacting: string[];
  login?: { id: string; expires: number };
};

export const runtimeDir = process.env.CODEX_CONSOLE_RUNTIME_DIR || path.join(config.dataDir, "runtime");

export async function runtimePipeName(channel: string): Promise<string> {
  const canonical = (await realpath(runtimeDir)).toLowerCase();
  const key = createHash("sha256").update(canonical).digest("hex").slice(0, 32);
  return `\\\\.\\pipe\\codex-console-${key}-${channel}`;
}

export async function socketPath(profile: CodexProfile, create = false) {
  if (create) await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  const dir = await lstat(runtimeDir);
  if (isWindows) {
    if (!dir.isDirectory()) {
      throw new Error("Codex runtime directory must be a directory");
    }
    return runtimePipeName(profile);
  }
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077)) {
    throw new Error("Codex runtime directory must be private and owned by the current user");
  }
  const filename = path.join(runtimeDir, profile + ".sock");
  if (Buffer.byteLength(filename) > 103) throw new Error("CODEX_CONSOLE_RUNTIME_DIR path is too long");
  return filename;
}

// Never block the Codex reader on a stalled or dead Web process. A new
// connection gets a fresh control-state snapshot, not a replay of old writes.
export function sendFrame(socket: Socket, payload: object): boolean {
  if (socket.destroyed || !socket.writable) return false;
  try {
    const line = JSON.stringify(payload);
    if (Buffer.byteLength(line) > maxFrameBytes) return false;
    if (socket.writableLength > maxFrameBytes) { socket.destroy(); return false; }
    socket.write(line + "\n");
    return true;
  } catch { return false; }
}

export async function connectRuntime(profile: CodexProfile, callbacks: {
  restore: (state: RuntimeState) => void;
  receive: (line: string) => void;
  disconnect: () => void;
}): Promise<Socket> {
  const filename = await socketPath(profile);
  if (!isWindows) {
    const file = await lstat(filename);
    if (!file.isSocket() || file.uid !== process.getuid?.() || (file.mode & 0o077)) throw new Error("Invalid runtime socket");
  }
  return new Promise((resolve, reject) => {
    const socket = createConnection(filename);
    const timer = setTimeout(() => socket.destroy(new Error("Codex runtime handshake timed out")), 20000);
    let ready = false;
    const reader = new CodexJsonlReader((line) => {
      if (socket.destroyed) return;
      if (ready) { callbacks.receive(line); return; }
      try {
        const hello = JSON.parse(line);
        if (hello.protocol !== 1 || hello.profile !== profile) throw new Error("Invalid runtime handshake");
        callbacks.restore(hello.state);
        clearTimeout(timer);
        ready = true;
        resolve(socket);
      } catch { socket.destroy(new Error("Codex runtime handshake failed")); }
    }, () => socket.destroy());
    socket.on("data", (chunk: Buffer) => reader.write(chunk));
    socket.on("error", (error) => { if (!ready) reject(error); });
    socket.on("close", () => {
      clearTimeout(timer);
      if (ready) callbacks.disconnect();
      else reject(new Error("Codex runtime is unavailable"));
    });
  });
}

// Standalone npm/tsx runs start a detached companion. Under systemd only the
// separate runtime unit may start it: never fall back to the Web cgroup.
export async function launchStandaloneRuntime() {
  if (process.env.CODEX_CONSOLE_RUNTIME_DIR) return;
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const dev = import.meta.url.endsWith(".ts");
  const entry = fileURLToPath(new URL(dev ? "./runtime.ts" : "./runtime.js", import.meta.url));
  const child = spawn(process.execPath, [...dev ? ["--import", "tsx"] : [], entry], {
    detached: true, stdio: "ignore", windowsHide: true,
  });
  child.on("error", () => console.warn("Unable to start the standalone Codex runtime"));
  child.unref();
}
