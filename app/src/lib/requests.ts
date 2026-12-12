// Requests that wait for the reply carrying their id.

export interface Requests<Reply> {
  /** Sends a request under a new id. Rejects when it cannot be sent, or when
   *  the connection drops before the reply. */
  ask(send: (id: string) => boolean): Promise<Reply>;
  /** Hands a reply to the request it answers. */
  settle(id: string, reply: Reply): void;
  /** Fails every request still waiting: their connection is gone. */
  abandon(): void;
}

export function createRequests<Reply>(): Requests<Reply> {
  const waiting = new Map<string, (reply: Reply | null) => void>();
  let count = 0;
  return {
    ask: (send) =>
      new Promise((resolve, reject) => {
        const id = `r${++count}`;
        const offline = () => reject(new Error("offline"));
        waiting.set(id, (reply) => (reply ? resolve(reply) : offline()));
        if (!send(id)) {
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
