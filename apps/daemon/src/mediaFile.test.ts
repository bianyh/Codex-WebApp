import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { fileByteRange, sendFileBytes, videoFormat } from "./mediaFile.js";

describe("video byte ranges", () => {
  it("parses bounded, open-ended and suffix ranges", () => {
    expect(fileByteRange("bytes=2-4", 10)).toEqual({ start: 2, end: 4 });
    expect(fileByteRange("bytes=7-", 10)).toEqual({ start: 7, end: 9 });
    expect(fileByteRange("bytes=-3", 10)).toEqual({ start: 7, end: 9 });
    expect(fileByteRange("bytes=-20", 10)).toEqual({ start: 0, end: 9 });
    expect(fileByteRange("bytes=7-20", 10)).toEqual({ start: 7, end: 9 });
    for (const value of ["bytes=-", "bytes=-0", "bytes=10-", "bytes=4-2", "bytes=1-2,4-5"]) {
      expect(fileByteRange(value, 10)).toBeNull();
    }
    expect(videoFormat("Clip.MKV")?.demuxer).toBe("matroska");
    expect(videoFormat("index.m3u8")).toBeUndefined();
  });

  it("returns the requested bytes and metadata for seeks including HEAD", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "codex-media-test-"));
    const filename = path.join(directory, "example.mp4");
    const server = Fastify();
    try {
      await writeFile(filename, "0123456789");
      server.route({ method: ["GET", "HEAD"], url: "/file", handler: (request, reply) => sendFileBytes(request, reply, filename, "video/mp4", "示例.mp4") });
      const tail = await server.inject({ url: "/file", headers: { range: "bytes=-3" } });
      expect(tail.statusCode).toBe(206);
      expect(tail.headers["content-range"]).toBe("bytes 7-9/10");
      expect(tail.headers["content-type"]).toBe("video/mp4");
      expect(tail.body).toBe("789");
      const head = await server.inject({ method: "HEAD", url: "/file" });
      expect(head.statusCode).toBe(200);
      expect(head.headers["content-length"]).toBe("10");
      expect(head.body).toBe("");
      const invalid = await server.inject({ url: "/file", headers: { range: "bytes=12-" } });
      expect(invalid.statusCode).toBe(416);
      expect(invalid.headers["content-range"]).toBe("bytes */10");
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
