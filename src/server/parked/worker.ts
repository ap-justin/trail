export const POLL_MS = 30_000;

export type ParkedWorkerOptions = {
  service: {
    parksDue: (now: Date) => string[];
    endPark: (issueId: string, now: Date) => void;
  };
  now?: () => number;
  pollMs?: number;
};

/**
 * Brings parked items back when their time comes. The time is on the item's own
 * row and the write that clears it queues the assignee's notice, so a pass only
 * has to find what is due.
 */
export function createParkedWorker({
  service,
  now = Date.now,
  pollMs = POLL_MS,
}: ParkedWorkerOptions) {
  let stopped = false;
  let pass: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;

  async function drain() {
    const at = new Date(now());
    for (const id of service.parksDue(at)) {
      if (stopped) return;
      try {
        service.endPark(id, at);
      } catch (error) {
        // it stays parked, so the next pass tries it again
        console.error("parked item not brought back", id, error);
      }
      // a macrotask turn between items, so a backlog never starves the event loop
      await new Promise((done) => setImmediate(done));
    }
  }

  /** Brings back every item now due; a call during a pass waits for that one. Never rejects. */
  function tick(): Promise<void> {
    if (stopped) return Promise.resolve();
    pass ??= drain()
      .catch((error) => console.error("parked item pass failed", error))
      .finally(() => {
        pass = null;
      });
    return pass;
  }

  return {
    tick,
    /** Starts polling; the first pass brings back what came due while the server was down. */
    start() {
      if (timer) return;
      timer = setInterval(() => void tick(), pollMs);
      timer.unref();
      void tick();
    },
    /** Stops polling and waits for the pass to end. */
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      await pass;
    },
  };
}
