import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import { useEffect, useRef } from "react";

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** The file of a comment's image shown large over the item. */
    imageId?: string;
  }
}

/**
 * Which image of the item's comments is shown large. It is a step in the browser's
 * history, so Back closes it and stays on the item.
 */
export function useShownImage() {
  const router = useRouter();
  const navigate = useNavigate();
  const shownId = useRouterState({
    select: (s) => s.location.state.imageId ?? null,
  });
  // going back takes a moment, and a second Escape within it would leave the item
  const closing = useRef(false);
  useEffect(() => {
    if (shownId === null) closing.current = false;
  }, [shownId]);

  const show = (imageId: string | null) => {
    if (imageId === null) {
      if (shownId === null || closing.current) return;
      closing.current = true;
      router.history.back({ ignoreBlocker: true });
      return;
    }
    void navigate({
      to: ".",
      search: true,
      hash: true,
      state: { imageId },
      // the next image takes the place of the last, so one Back is enough
      replace: shownId !== null,
      resetScroll: false,
      ignoreBlocker: true,
    });
  };
  return { shownId, show };
}
