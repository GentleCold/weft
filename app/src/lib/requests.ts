// Requests that wait for the reply carrying their id.

export interface Requests<Reply> {
  /** Rejects on inactivity or disconnect. A queued upload starts its
   *  inactivity timer with progress() just before the first write. */
  ask(send: (id: string) => boolean, timeout?: number | "queued", signal?: AbortSignal): Promise<Reply>;
  /** An authenticated part of a reply arrived. False for an expired request. */
  progress(id: string): boolean;
  settle(id: string, reply: Reply): void;
  reject(id: string, reason: string): void;
  abandon(): void;
}

export function createRequests<Reply>(drop?: (id: string, expired: boolean) => void): Requests<Reply> {
  const waiting = new Map<string, { renew(): void; finish(reply?: Reply, problem?: string): void }>();
  let count = 0;
  return {
    ask: (send, timeout = 90_000, signal) =>
      new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        const id = `r${++count}`;
        let timer: number;
        const abort = () => finish(undefined, "request cancelled");
        const finish = (reply?: Reply, problem = "offline") => {
          window.clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          waiting.delete(id);
          drop?.(id, reply === undefined && problem !== "offline");
          if (reply !== undefined) resolve(reply);
          else reject(new Error(problem));
        };
        const renew = () => {
          window.clearTimeout(timer);
          timer = window.setTimeout(() => finish(undefined, "request timed out"), timeout === "queued" ? 90_000 : timeout);
        };
        signal?.addEventListener("abort", abort);
        waiting.set(id, { finish, renew });
        if (timeout !== "queued") renew();
        try {
          if (!send(id)) finish();
        } catch {
          finish();
        }
      }),
    progress(id) {
      const request = waiting.get(id);
      request?.renew();
      return !!request;
    },
    settle(id, reply) {
      waiting.get(id)?.finish(reply);
    },
    reject(id, reason) {
      waiting.get(id)?.finish(undefined, reason);
    },
    abandon() {
      for (const request of waiting.values()) request.finish();
    },
  };
}
