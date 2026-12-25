import type { Db } from "../db/client.js";
import { deleteFile, takeFileToDelete } from "../service/files.js";
import type { FileStore } from "./store.js";

export const POLL_MS = 60_000;

export type FileWorkerOptions = {
  db: Db;
  store: FileStore;
  now?: () => number;
  pollMs?: number;
};

/**
 * Deletes files that were never posted, and what failed uploads left behind.
 * The time is on the file's own row, which goes only after its bytes have, so
 * a restart or a failed delete loses track of nothing.
 */
export function createFileWorker({
  db,
  store,
  now = Date.now,
  pollMs = POLL_MS,
}: FileWorkerOptions) {
  const stopping = new AbortController();
  let pass: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;

  async function drain() {
    const at = now();
    while (!stopping.signal.aborted) {
      const id = takeFileToDelete(db, at);
      if (id === null) return;
      // a failure ends the pass: storage is likely down for the rest too, and
      // this file now waits its turn behind them
      await deleteFile(db, store, id, stopping.signal);
    }
  }

  /** Deletes every file now due; a call during a pass waits for that one. Never rejects. */
  function tick(): Promise<void> {
    if (stopping.signal.aborted) return Promise.resolve();
    pass ??= drain()
      .catch((error) => {
        if (!stopping.signal.aborted) {
          console.error("unposted file not deleted, trying again later", error);
        }
      })
      .finally(() => {
        pass = null;
      });
    return pass;
  }

  return {
    tick,
    /** Starts polling; the first pass deletes what came due while the server was down. */
    start() {
      if (timer) return;
      timer = setInterval(() => void tick(), pollMs);
      timer.unref();
      void tick();
    },
    /** Stops polling, gives up a delete under way and waits for the pass to end. */
    async stop() {
      stopping.abort();
      if (timer) clearInterval(timer);
      await pass;
    },
  };
}
