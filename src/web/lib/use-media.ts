import { useCallback, useSyncExternalStore } from "react";

/** Whether the media query matches, followed as it changes. */
export function useMedia(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", onChange);
      return () => list.removeEventListener("change", onChange);
    },
    [query],
  );
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
  );
}

const onViewport = (onChange: () => void) => {
  window.visualViewport?.addEventListener("resize", onChange);
  return () => window.visualViewport?.removeEventListener("resize", onChange);
};

/** Whether the browser's own zoom, by a pinch, is on; followed as it changes. */
export const usePageZoomed = () =>
  useSyncExternalStore(
    onViewport,
    () => (window.visualViewport?.scale ?? 1) > 1.01,
  );

/** Tailwind's `lg`. */
export const FROM_LG = "(min-width: 64rem)";
export const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";
