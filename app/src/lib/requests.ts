// Requests that wait for the reply carrying their id.

export interface Requests<Reply> {
  /** Sends a request under a new id. Rejects when it cannot be sent, or when
   *  the connection drops before the reply. */
  ask(send: (id: string) => boolean, timeout?: number): Promise<Reply>;
  /** Hands a reply to the request it answers. */
  settle(id: string, reply: Reply): void;
  /** Fails every request still waiting: their connection is gone. */
  abandon(): void;
}

export function createRequests<Reply>(): Requests<Reply> {
  const waiting = new Map<string, (reply: Reply | null) => void>();
  let count = 0;
  return {
    ask: (send, timeout = 90_000) =>
      new Promise((resolve, reject) => {
        const id = `r${++count}`;
        const offline = () => reject(new Error("offline"));
        const timer = window.setTimeout(() => {
          waiting.delete(id);
          reject(new Error("request timed out"));
        }, timeout);
        waiting.set(id, (reply) => {
          window.clearTimeout(timer);
          if (reply) resolve(reply);
          else offline();
        });
        if (!send(id)) {
          window.clearTimeout(timer);
          waiting.delete(id);
          offline();
        }
      }),
    settle(id, reply) {
      waiting.get(id)?.(reply);
      waiting.delete(id);
    },
    abandon() {
      for (const settle of waiting.values()) settle(null);
      waiting.clear();
    },
  };
}
