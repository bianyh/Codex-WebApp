import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { connect, createServer } from "node:tls";

// Pipe names are discoverable. Authenticate both endpoints before sending
// control state, even if a different account can open a handle to the pipe.
export async function runtimePipeName(directory: string, channel: string) {
  const canonical = (await realpath(directory)).toLowerCase();
  const key = createHash("sha256").update(homedir().toLowerCase()).update("\0").update(canonical).digest("hex").slice(0, 32);
  return `\\\\.\\pipe\\codex-console-${key}-${channel}`;
}

// Keep keys under the user's private profile even with a shared runtime dir.
// The singleton runtime replaces each key on startup. Web only reads it.
function keyPath(pipe: string) {
  return path.join(homedir(), ".local", "state", "codex-console", "pipe-keys", path.win32.basename(pipe) + ".key");
}

const options = {
  minVersion: "TLSv1.2", maxVersion: "TLSv1.2", ciphers: "PSK-AES256-GCM-SHA384",
} as const;

export async function createPipeServer(pipe: string, accept: (socket: Socket) => void) {
  const key = randomBytes(32);
  const file = keyPath(pipe);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + "." + randomUUID();
  try {
    await writeFile(temporary, key, { flag: "wx", mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
  return createServer({
    ...options, handshakeTimeout: 5000,
    pskCallback: (_socket, identity) => identity === "codex-web" ? key : null,
  }, accept);
}

export async function connectPipe(pipe: string) {
  const key = await readFile(keyPath(pipe));
  if (key.length !== 32) throw new Error("Missing Windows runtime credentials");
  return connect({
    ...options, path: pipe,
    // The only enabled cipher authenticates with a PSK, without certificates.
    rejectUnauthorized: false,
    pskCallback: () => ({ identity: "codex-web", psk: key }),
  });
}
