import { WebSocket } from 'ws';

/** ws throws on a longer close reason: the frame holds 125 bytes, two of them the code. */
const MAX_REASON_BYTES = 123;

/** Closes a WebSocket without ever throwing, cutting the reason to what a close frame can hold. */
export function safeClose(websocket: WebSocket, code: number, reason: string) {
  try {
    let text = reason;

    while (Buffer.byteLength(text) > MAX_REASON_BYTES) {
      text = text.slice(0, -1);
    }

    websocket.close(code, text);
  } catch {
    websocket.terminate();
  }
}

/** Terminates a client that has been silent, pongs included, for longer than timeout_ms. */
export function watchLiveness(websocket: WebSocket, ping_interval_ms: number, timeout_ms: number, on_dead: () => void) {
  let last_seen = Date.now();

  const seen = () => { last_seen = Date.now(); };

  websocket.on('pong', seen);
  websocket.on('message', seen);

  const interval_id = setInterval(() => {
    if (websocket.readyState !== WebSocket.OPEN) {
      return;
    }

    if (Date.now() - last_seen > timeout_ms) {
      on_dead();
      websocket.terminate();
      return;
    }

    websocket.ping();
  }, ping_interval_ms);

  websocket.once('close', () => clearInterval(interval_id));
}
