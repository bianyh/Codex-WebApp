import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { lstat, realpath, unlink } from "node:fs/promises";
import { CodexProfiles } from "./codexProfiles.js";
import { isWindows } from "./platform.js";
import { serveProfile } from "./runtimeHost.js";
import { runtimeDir, socketPath } from "./runtimeLink.js";

if (!isWindows) process.umask(0o077);
const profiles = new CodexProfiles();
const names: Array<"api" | "official" | "antigravity" | "dsh"> = ["api"];
if (profiles.configured) names.push("official");
if (profiles.antigravityConfigured) names.push("antigravity");
if (profiles.dshConfigured) names.push("dsh");
await socketPath("api", true);

// Linux abstract sockets and Windows named pipes are released by the kernel
// even on SIGKILL / forced termination. This lock carries no traffic.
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
} else if (isWindows) {
  const { runtimePipeName } = await import("./windowsPipe.js");
  lock.listen(await runtimePipeName(runtimeDir, "lock"));
  try { await once(lock, "listening"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") process.exit(0);
    throw error;
  }
}

const close: Array<() => void> = [];
for (const name of names) close.push(await serveProfile(name, profiles[name]));
console.log(isWindows ? "Codex runtime listening on private local named pipes" : "Codex runtime listening on private local sockets");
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
