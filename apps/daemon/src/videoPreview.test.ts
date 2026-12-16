import { execFileSync } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { VideoPreview } from "./videoPreview.js";

const canEncode = (() => {
  try { return /\blibx264\b/.test(execFileSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8", timeout: 3000 })); }
  catch { return false; }
})();

it("rejects unsupported files, uncached reads and missing FFmpeg", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-video-test-"));
  const preview = new VideoPreview();
  try {
    await writeFile(path.join(directory, "example.m3u8"), "");
    await writeFile(path.join(directory, "example.avi"), "");
    await expect(preview.prepare("example.m3u8", directory, "ffmpeg", true)).rejects.toMatchObject({ status: 415 });
    await expect(preview.prepare("example.avi", directory, "ffmpeg", false)).rejects.toMatchObject({ status: 404 });
    await expect(preview.prepare("example.avi", directory, path.join(directory, "missing"), true)).rejects.toMatchObject({ status: 503 });
    expect(preview.busy).toBe(false);
  } finally {
    await preview.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it.skipIf(!canEncode)("converts an AVI to reusable MP4 with audio and removes the temporary result on close", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "codex-video-fixture-"));
  const preview = new VideoPreview();
  let prepared: string | undefined;
  try {
    const source = path.join(directory, "示例.avi");
    execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "color=blue:s=160x90:r=12", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "2", "-c:v", "mpeg4", "-c:a", "pcm_s16le", source], { timeout: 8000 });
    const [first, second] = await Promise.all([preview.prepare(source, directory, "ffmpeg", true), preview.prepare(source, directory, "ffmpeg", true)]);
    prepared = first;
    expect(second).toBe(first);
    expect(await preview.prepare(source, directory, "ffmpeg", false)).toBe(first);
    expect((await stat(first)).size).toBeGreaterThan(0);
    execFileSync("ffmpeg", ["-loglevel", "error", "-i", first, "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-"], { timeout: 8000 });
    await writeFile(source, "replaced");
    await expect(preview.prepare(source, directory, "ffmpeg", false)).rejects.toMatchObject({ status: 404 });
  } finally {
    await preview.close();
    await rm(directory, { recursive: true, force: true });
  }
  if (prepared) await expect(stat(prepared)).rejects.toMatchObject({ code: "ENOENT" });
}, 20_000);
