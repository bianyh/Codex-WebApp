import { WebSocket } from "ws";
import { expect, it, vi } from "vitest";
import { sendToSockets } from "./socketDelivery.js";

it("isolates serialization and send failures without delivering to other subscribers", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const client = () => ({ readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebSocket);
    const broken = client(), other = client(), healthy = client();
    vi.mocked(broken.send).mockImplementation(() => { throw new Error("private"); });
    const sockets = [broken, other, healthy];
    const payload = { toJSON: vi.fn(() => ({ type: "turn" })) };
    sendToSockets(sockets, payload, () => false);
    expect(payload.toJSON).not.toHaveBeenCalled();
    sendToSockets(sockets, { invalid: 1n });
    sendToSockets(sockets, payload, (socket) => socket !== other);
    expect(payload.toJSON).toHaveBeenCalledTimes(1);
    expect(other.send).not.toHaveBeenCalled();
    expect(healthy.send).toHaveBeenCalledExactlyOnceWith('{"type":"turn"}');
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
  } finally { warn.mockRestore(); }
});
