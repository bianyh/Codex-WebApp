import { describe, expect, it, vi } from "vitest";
import { CodexJsonlReader } from "./codexJsonl.js";

describe("Codex stdio framing", () => {
  it("preserves split UTF-8 characters and handles multiple LF / CRLF messages", () => {
    const receive = vi.fn();
    const failed = vi.fn();
    const reader = new CodexJsonlReader(receive, failed, 50);
    for (const byte of Buffer.from('{"text":"你好 🎨"}\r\n')) reader.write(Buffer.of(byte));
    reader.write(Buffer.from('{"a":1}\n{"b":2}\n'));
    expect(receive.mock.calls.map(([line]) => JSON.parse(line))).toEqual([{text:"你好 🎨"}, {a:1}, {b:2}]);
    expect(failed).not.toHaveBeenCalled();
  });

  it("discards an unterminated frame larger than V8's string limit, then resumes at the next LF", () => {
    const receive = vi.fn();
    const failed = vi.fn();
    const reader = new CodexJsonlReader(receive, failed, 1024);
    reader.write(Buffer.from('{"id":'));
    reader.write(Buffer.from('123,"result":"'));
    const chunk = Buffer.alloc(1024 * 1024, 65);
    for (let i = 0; i < 812; i++) reader.write(chunk);
    expect(receive).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledExactlyOnceWith(123);
    reader.write(Buffer.from('"}\n{"id":124,"result":{}}\n'));
    expect(receive).toHaveBeenCalledExactlyOnceWith('{"id":124,"result":{}}');
  });

  it("bounds bytes even on a single chunk and only associates top-level RPC responses", () => {
    const receive = vi.fn();
    const failed = vi.fn();
    const reader = new CodexJsonlReader(receive, failed, 64);
    const big = "字".repeat(25);
    reader.write(Buffer.from([
      '{"method":"item","params":{"id":8,"result":"' + big + '"}}',
      '{"id":9,"method":"request","params":"' + big + '"}',
      '{"jsonrpc":"2.0","id":10,"error":"' + big + '"}',
      '"'+ "a".repeat(62) + '"',
      ""
    ].join("\n")));
    expect(failed.mock.calls).toEqual([[undefined], [undefined], [10]]);
    expect(receive).toHaveBeenCalledExactlyOnceWith('"'+ "a".repeat(62) + '"');
  });
});
