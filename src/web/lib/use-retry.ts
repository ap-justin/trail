import { useEffect, useRef } from "react";

/** Focuses the page's `h1`. The shell renders one per width and hides the other, which `focus()` skips. */
function focusPageHeading() {
  for (const heading of document.querySelectorAll("h1")) {
    heading.focus();
    if (document.activeElement === heading) return;
  }
}

/**
 * Wraps a failed page's Try again: the button goes as the page reloads, so focus moves to
 * the page's `h1` once it loads. Another failure ends the wait, so a later reload in the
 * background doesn't take focus.
 */
export function useRetry(
  status: "loading" | "error" | "ready" | "not_found",
  onRetry: () => void,
) {
  const retrying = useRef(false);
  useEffect(() => {
    if (status === "loading") return;
    if (status === "ready" && retrying.current) focusPageHeading();
    retrying.current = false;
  }, [status]);
  return () => {
    retrying.current = true;
    onRetry();
  };
}
