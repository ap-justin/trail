/** The most file bytes `get_file` holds at once, for every POST together: four of the largest images. */
const HELD_MAX_BYTES = 15 * 1024 * 1024;

let held = 0;

/** One POST's share of the file bytes held in memory for answers not yet made. */
export type HeldBytes = {
  /** Reserves `size` bytes before any is read; false when there is no room, or the POST is over. */
  take(size: number): boolean;
  /** Gives back all this POST took, once however often it is called. */
  release(): void;
};

export function holdBytes(): HeldBytes {
  let taken = 0;
  let over = false;
  return {
    take(size) {
      if (over || held + size > HELD_MAX_BYTES) return false;
      held += size;
      taken += size;
      return true;
    },
    release() {
      over = true;
      held -= taken;
      taken = 0;
    },
  };
}
