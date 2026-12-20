import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { lstat, realpath, unlink } from "node:fs/promises";
import { CodexProfiles } from "./codexProfiles.js";
import { serveProfile } from "./runtimeHost.js";
import { runtimeDir, socketPath } from "./runtimeLink.js";

process.umask(0o077);
const profiles = new CodexProfiles();
const names = profiles.configured ? ["api", "official"] as const : ["api"] as const;
await socketPath("api", true);

// Linux abstract sockets are released by the kernel even on SIGKILL. This
// lock carries no traffic. Only its owner may remove stale filesystem sockets.
const lock = createServer(socket => socket.destroy());
if (process.platform === "linux") {
  const key = createHash("sha256").update(await realpath(runtimeDir)).digest("hex");
  lock.listen("\0codex-console-" + key);
  try { await once(lock, "listening"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") process.exit(0);
    throw error;
  }
  for (const name of names) {
    const file = await socketPath(name);
    const entry = await lstat(file).catch(() => undefined);
    if (entry?.isSocket() && entry.uid === process.getuid?.()) await unlink(file);
  }
}

const close: Array<() => void> = [];
for (const name of names) close.push(await serveProfile(name, profiles[name]));
console.log("Codex runtime listening on private local sockets");
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  for (const shutdown of close) shutdown();
  await profiles.stop();
  lock.close();
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
