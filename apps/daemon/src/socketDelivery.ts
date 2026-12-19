import { WebSocket } from "ws";

// Serialize at most once, and only when there is a subscriber. Neither a bad
// payload nor one broken connection should abort the caller's turn operation.
export function sendToSockets(sockets: Iterable<WebSocket>, payload: object, accepts?: (socket: WebSocket) => boolean): void {
  let encoded: string | undefined;
  for (const socket of sockets) {
    if (socket.readyState !== WebSocket.OPEN || (accepts && !accepts(socket))) continue;
    if (encoded === undefined) {
      try { encoded = JSON.stringify(payload); }
      catch {
        console.warn("[ws] Skipped an unserializable message");
        return;
      }
    }
    try {
      socket.send(encoded);
    } catch {
      console.warn("[ws] Could not send message to one client");
    }
  }
}
