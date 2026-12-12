// One WebSocket connection carrying text frames. In the Tauri shell the
// socket lives in Rust (the WebSocket plugin), so it does not depend on what
// each platform's WebView allows; in a browser, during development, it is
// the page's own.

export interface Socket {
  send(text: string): void;
  close(): void;
}

export interface SocketEvents {
  onText(text: string): void;
  /** Called once, when the connection ends for any reason but `close()`. */
  onClose(): void;
}

export const inTauri = "__TAURI_INTERNALS__" in window;

/** Resolves once the connection is open; rejects when it cannot be opened. */
export function openSocket(url: string, events: SocketEvents): Promise<Socket> {
  return inTauri ? openTauriSocket(url, events) : openBrowserSocket(url, events);
}

function openBrowserSocket(url: string, events: SocketEvents): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let open = false;
    ws.onopen = () => {
      open = true;
      resolve({
        send: (text) => ws.send(text),
        close: () => {
          ws.onclose = null;
          ws.close();
        },
      });
    };
    ws.onmessage = (event) => {
      if (typeof event.data === "string") events.onText(event.data);
    };
    ws.onclose = () => (open ? events.onClose() : reject(new Error("cannot connect")));
  });
}

async function openTauriSocket(url: string, events: SocketEvents): Promise<Socket> {
  const { default: TauriSocket } = await import("@tauri-apps/plugin-websocket");
  const ws = await TauriSocket.connect(url);
  let ended = false;
  const end = (notify: boolean) => {
    if (ended) return;
    ended = true;
    unlisten();
    ws.disconnect().catch(() => {});
    if (notify) events.onClose();
  };
  const unlisten = ws.addListener((message) => {
    if (message.type === "Text") events.onText(message.data);
    else if (message.type === "Close") end(true);
  });
  return {
    send: (text) => {
      ws.send(text).catch(() => end(true));
    },
    close: () => end(false),
  };
}
