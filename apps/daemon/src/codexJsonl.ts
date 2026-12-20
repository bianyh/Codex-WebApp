// Codex sends one JSON object per LF. readline assembles an unbounded JS
// string *before* emitting "line", even for RPCs whose callers timed out.
export const maxFrameBytes = 64 * 1024 * 1024;

export class CodexFrameTooLarge extends Error {
  constructor() {
    super("Codex 返回的单条消息过大，请按页查看执行明细");
  }
}

// Only recognize the numeric response envelope emitted by app-server. Never
// guess an id from a nested field, a server request, or a notification.
function responseId(prefix: string): number | undefined {
  const match = /^\s*\{\s*(?:"jsonrpc"\s*:\s*"2\.0"\s*,\s*)?"id"\s*:\s*(\d+)\s*,\s*"(?:result|error)"\s*:/.exec(prefix);
  return match ? Number(match[1]) : undefined;
}

export class CodexJsonlReader {
  private pending = Buffer.alloc(0);
  private size = 0;
  private skipping = false;

  constructor(
    private readonly onLine: (line: string) => void,
    private readonly onOversize: (id: number | undefined) => void,
    private readonly limit = maxFrameBytes,
  ) {}

  write(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      const lf = chunk.indexOf(10, offset);
      const end = lf < 0 ? chunk.length : lf;
      if (!this.skipping) {
        const length = this.size + end - offset;
        if (length > this.limit) {
          const prefix = this.pending.toString("utf8", 0, Math.min(this.size, 256))
            + chunk.toString("utf8", offset, Math.min(end, offset + 256));
          this.reset();
          this.skipping = lf < 0;
          this.onOversize(responseId(prefix));
        } else if (lf >= 0 && !this.size) {
          if (end > offset) this.onLine(chunk.toString("utf8", offset, end));
        } else {
          if (length > this.pending.length) {
            const buffer = Buffer.allocUnsafe(Math.min(this.limit, Math.max(length, 4096, this.pending.length * 2)));
            this.pending.copy(buffer, 0, 0, this.size);
            this.pending = buffer;
          }
          chunk.copy(this.pending, this.size, offset, end);
          this.size = length;
          if (lf >= 0) {
            const line = this.pending.toString("utf8", 0, this.size);
            this.reset();
            this.onLine(line);
          }
        }
      } else if (lf >= 0) {
        this.skipping = false;
      }
      offset = end + 1;
    }
  }

  private reset(): void {
    this.pending = Buffer.alloc(0);
    this.size = 0;
  }
}
