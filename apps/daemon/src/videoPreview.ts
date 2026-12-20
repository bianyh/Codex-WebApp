import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { videoFormat } from "./mediaFile.js";
import { childSystemEnv, isWindows, resolveCommandForSpawn } from "./platform.js";
import { resolveServerPath } from "./serverDirectory.js";

const execute = promisify(execFile);
const outputLimit = 512 * 1024 * 1024;
const lifetime = 15 * 60_000;

export class VideoPreviewError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export class VideoPreview {
  private readonly cache = new Map<string, { filename: string; timer: NodeJS.Timeout }>();
  private active?: { source: string; output: Promise<string> };
  private readonly controller = new AbortController();

  get busy() { return Boolean(this.active); }

  async prepare(value: string, cwd: string, command: string, create: boolean) {
    const source = await resolveServerPath(value, cwd);
    const format = videoFormat(source);
    if (!format) throw new VideoPreviewError(415, "not_video", "所选文件不是支持的视频格式。");
    const signature = async () => {
      const info = await stat(source, { bigint: true });
      if (!info.isFile()) throw new VideoPreviewError(415, "not_video", "所选路径不是视频文件。");
      await access(source, constants.R_OK);
      return JSON.stringify([source, command, ...[info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String)]);
    };
    const key = await signature();
    const ready = this.cache.get(key);
    if (ready) return ready.filename;
    if (!create) throw new VideoPreviewError(404, "video_preview_missing", "兼容版本尚未生成或已过期。");
    if (this.active?.source === key) return this.active.output;
    if (this.active) throw new VideoPreviewError(429, "video_preview_busy", "正在转换其他视频，请稍后重试。");
    const output = this.convert(source, command, format.demuxer, key, signature).finally(() => { this.active = undefined; });
    this.active = { source: key, output };
    return output;
  }

  private async convert(source: string, command: string, demuxer: string, key: string, signature: () => Promise<string>) {
    const directory = await mkdtemp(path.join(tmpdir(), "codex-video-preview-"));
    const filename = path.join(directory, "preview.mp4");
    let retained = false;
    try {
      const movOptions = demuxer === "mov" ? ["-enable_drefs", "0", "-use_absolute_path", "0"] : [];
      try {
        const env = childSystemEnv(process.env, {
          PATH: process.env.PATH,
          LANG: process.env.LANG ?? "C.UTF-8",
          ...(isWindows ? { TEMP: directory, TMP: directory } : {}),
        });
        const spec = resolveCommandForSpawn(command, ["-hide_banner", "-loglevel", "error", "-nostdin",
          "-protocol_whitelist", "file", "-f", demuxer, ...movOptions, "-threads", "2", "-i", source,
          "-map", "0:V:0", "-map", "0:a:0?", "-map_metadata", "-1", "-map_chapters", "-1", "-filter_threads", "1",
          "-vf", "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
          "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-threads", "2",
          "-c:a", "aac", "-ac", "2", "-movflags", "+faststart", "-fs", String(outputLimit), filename,
        ], env);
        await execute(spec.command, spec.args, { cwd: directory, timeout: 180_000, maxBuffer: 128 * 1024, signal: this.controller.signal, killSignal: "SIGKILL", windowsHide: true, env });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new VideoPreviewError(503, "ffmpeg_unavailable", "服务器未安装 FFmpeg，无法生成兼容版本。");
        throw new VideoPreviewError(422, "video_conversion_failed", "无法生成兼容版本，视频可能损坏、编码不支持或转换超时。");
      }
      const { size } = await stat(filename);
      if (!size || size >= outputLimit) throw new VideoPreviewError(422, "video_preview_size", "兼容版本为空或超过 512 MiB，请下载原视频播放。");
      if (await signature() !== key) throw new VideoPreviewError(409, "video_changed", "视频在转换期间已修改，请重新打开预览。");
      if (this.cache.size >= 2) await this.remove(this.cache.keys().next().value!);
      const timer = setTimeout(() => void this.remove(key).catch(() => {}), lifetime).unref();
      this.cache.set(key, { filename, timer });
      retained = true;
      return filename;
    } finally {
      if (!retained) await rm(directory, { recursive: true, force: true });
    }
  }

  private async remove(key: string) {
    const entry = this.cache.get(key);
    if (!entry) return;
    this.cache.delete(key);
    clearTimeout(entry.timer);
    await rm(path.dirname(entry.filename), { recursive: true, force: true });
  }

  async close() {
    this.controller.abort();
    await this.active?.output.catch(() => {});
    await Promise.allSettled([...this.cache.keys()].map((key) => this.remove(key)));
  }
}
