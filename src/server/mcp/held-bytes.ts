/** The most file bytes `get_file` holds at once, for every POST together: four of the largest images. */
const HELD_MAX_BYTES = 15 * 1024 * 1024;
/** The longest one POST may hold any, or callers that never read their answers would keep them all. */
export const HELD_MAX_MS = 2 * 60 * 1000;

let held = 0;

/** One POST's share of the file bytes held in memory, until its answer has left. */
export type HeldBytes = {
  /** Reserves `size` bytes before any is read; false when there is no room, or the POST is over. */
  take(size: number): boolean;
  /** Gives back all this POST took, once however often it is called. */
  release(): void;
  /** Aborts at the release, so nothing goes on reading what is no longer counted. */
  signal: AbortSignal;
};

/** `tooLong` is called once this POST has held bytes for `HELD_MAX_MS`, and should end it. */
export function holdBytes(tooLong: () => void): HeldBytes {
  let taken = 0;
  let timer: NodeJS.Timeout | undefined;
  const over = new AbortController();
  return {
    signal: over.signal,
    take(size) {
      if (over.signal.aborted || held + size > HELD_MAX_BYTES) return false;
      held += size;
      taken += size;
      timer ??= setTimeout(tooLong, HELD_MAX_MS);
      return true;
    },
    release() {
      clearTimeout(timer);
      held -= taken;
      taken = 0;
      over.abort();
    },
  };
}
