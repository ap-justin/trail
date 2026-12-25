/** Long enough apart that a backlog, as at the first start, never wakes every bot at once. */
const POLL_MS = 10 * 60_000;

export type QuietWorkerOptions = {
  service: { nudgeQuiet: (now: Date) => void };
};

/**
 * Reminds bots of their work in progress that has gone quiet, one bot a pass. When
 * an item goes quiet and when its bot was last told are both read from the
 * database, so a restart neither loses a reminder nor repeats one.
 */
export function createQuietWorker({ service }: QuietWorkerOptions) {
  let timer: NodeJS.Timeout | undefined;

  /** Reminds the next bot, if any. Never throws. */
  function tick() {
    try {
      service.nudgeQuiet(new Date());
    } catch (error) {
      // nothing was saved, so the next pass tries again
      console.error("quiet item pass failed", error);
    }
  }

  return {
    tick,
    /** Starts polling; the first pass runs at once, for what went quiet while the server was down. */
    start() {
      if (timer) return;
      timer = setInterval(tick, POLL_MS);
      timer.unref();
      tick();
    },
    stop() {
      clearInterval(timer);
    },
  };
}
