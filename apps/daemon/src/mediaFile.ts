import { open } from "node:fs/promises";
import type { FastifyReply, FastifyRequest } from "fastify";

const formats: Record<string, { mime: string; demuxer: string }> = {
  ".mp4": { mime: "video/mp4", demuxer: "mov" },
  ".m4v": { mime: "video/mp4", demuxer: "mov" },
  ".mov": { mime: "video/quicktime", demuxer: "mov" },
  ".webm": { mime: "video/webm", demuxer: "matroska" },
  ".mkv": { mime: "video/x-matroska", demuxer: "matroska" },
  ".ogv": { mime: "video/ogg", demuxer: "ogg" },
  ".avi": { mime: "video/x-msvideo", demuxer: "avi" },
  ".wmv": { mime: "video/x-ms-wmv", demuxer: "asf" },
  ".flv": { mime: "video/x-flv", demuxer: "flv" },
  ".mpg": { mime: "video/mpeg", demuxer: "mpeg" },
  ".mpeg": { mime: "video/mpeg", demuxer: "mpeg" },
  ".mts": { mime: "video/mp2t", demuxer: "mpegts" },
  ".m2ts": { mime: "video/mp2t", demuxer: "mpegts" },
};

export function videoFormat(filename: string) {
  return formats[/\.[^./\\]+$/.exec(filename)?.[0]?.toLowerCase() ?? ""];
}

export function fileByteRange(value: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || size === 0 || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    return Number.isSafeInteger(suffix) && suffix > 0 ? { start: Math.max(0, size - suffix), end: size - 1 } : null;
  }
  const start = Number(match[1]);
  const last = match[2] ? Number(match[2]) : size - 1;
  return Number.isSafeInteger(start) && Number.isSafeInteger(last) && start < size && last >= start
    ? { start, end: Math.min(last, size - 1) }
    : null;
}

export async function sendFileBytes(request: FastifyRequest, reply: FastifyReply, filename: string, mime: string, name: string) {
  const handle = await open(filename, "r");
  let streaming = false;
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) throw new Error("路径不是文件");
    const { size } = metadata;
    const range = request.headers.range;
    const bounds = range ? fileByteRange(range, size) : null;
    reply.header("Accept-Ranges", "bytes").header("Cache-Control", "private, no-store");
    if (range && !bounds) return reply.code(416).header("Content-Range", `bytes */${size}`).send();
    reply.type(mime).header("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(name)}`);
    reply.header("Content-Length", String(bounds ? bounds.end - bounds.start + 1 : size));
    if (bounds) reply.code(206).header("Content-Range", `bytes ${bounds.start}-${bounds.end}/${size}`);
    if (request.method === "HEAD") return reply.send();
    const stream = handle.createReadStream(bounds ?? {});
    streaming = true;
    reply.send(stream);
    return reply;
  } finally {
    if (!streaming) await handle.close();
  }
}
