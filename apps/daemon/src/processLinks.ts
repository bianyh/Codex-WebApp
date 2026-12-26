import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { config } from "./config.js";
import type { CodexProfile, ThreadSnapshot } from "./types.js";

const id = z.string().min(1).max(512);
const thread = z.object({ profile: z.enum(["api", "official"]), threadId: id });
const origin = thread.extend({ turnId: id });
const index = thread.extend({ links: z.array(z.tuple([id, origin])) });
type Thread = { profile: CodexProfile; threadId: string };
type Links = Map<string, z.infer<typeof origin>>;

function filename(key: Thread) {
  const name = createHash("sha256").update(key.threadId).digest("hex");
  return path.join(config.dataDir, "process-links", key.profile + "-" + name + ".json");
}

export async function readProcessLinks(key: Thread): Promise<Links> {
  try {
    const value = index.parse(JSON.parse(await readFile(filename(key), "utf8")));
    if (value.threadId !== key.threadId || value.profile !== key.profile) throw new Error("Invalid process index");
    return new Map(value.links);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[history] Could not read local process links");
    return new Map();
  }
}

function mark(snapshot: ThreadSnapshot, links: Links) {
  if (!links.size) return;
  const marked = new Set<string>();
  for (const item of snapshot.items) {
    if (item.kind !== "user" || !item.turnId || !links.has(item.turnId) || marked.has(item.turnId)) continue;
    item.deferredProcess = true;
    item.linkedProcess = true;
    marked.add(item.turnId);
  }
}

export async function attachProcessLinks(snapshot: ThreadSnapshot, profile: CodexProfile) {
  mark(snapshot, await readProcessLinks({ profile, threadId: snapshot.thread.id }));
  return snapshot;
}

// A continuation assigns new turn IDs. Native forks retain their IDs. In both
// cases keep only turns present in the new branch and flatten previous links.
export async function inheritProcessLinks(
  snapshot: ThreadSnapshot, profile: CodexProfile, source: Thread,
  sourceTurns?: ReadonlyMap<string, string>,
) {
  const inherited = await readProcessLinks(source);
  const links: Links = new Map();
  for (const { kind, turnId } of snapshot.items) {
    if (kind !== "user" || !turnId || links.has(turnId)) continue;
    const previous = sourceTurns ? sourceTurns.get(turnId) : turnId;
    if (!previous) continue;
    const ref = inherited.get(previous) ?? (sourceTurns ? { ...source, turnId: previous } : undefined);
    if (ref) links.set(turnId, ref);
  }
  if (!links.size) return snapshot;
  const key = { profile, threadId: snapshot.thread.id };
  const file = filename(key);
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    const data = index.parse({ ...key, links: [...links] });
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(temp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    await rename(temp, file);
    mark(snapshot, links);
  } catch {
    // The fork already exists. Never create another copy on a storage failure.
    console.warn("[history] Could not save local process links");
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
  return snapshot;
}
