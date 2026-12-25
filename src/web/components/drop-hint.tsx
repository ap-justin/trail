import { type RefObject, useEffect, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";

/** The fade out; the fade in is `--duration-menu`. */
const OUT_MS = 80;

/** `on`, and for the fade after it. */
function useLinger(on: boolean): boolean {
  const [shown, setShown] = useState(on);
  if (on && !shown) setShown(true);
  useEffect(() => {
    if (on || !shown) return;
    const timer = setTimeout(() => setShown(false), OUT_MS);
    return () => clearTimeout(timer);
  }, [on, shown]);
  return shown;
}

/** Whether the middle of the box is in the window, followed as the page scrolls. */
function useInView(on: boolean, boxRef: RefObject<HTMLElement | null>) {
  const [inView, setInView] = useState(true);
  useLayoutEffect(() => {
    if (!on) return;
    const look = () => {
      const box = boxRef.current?.getBoundingClientRect();
      if (!box) return;
      const y = (box.top + box.bottom) / 2;
      setInView(y >= 0 && y <= window.innerHeight);
    };
    look();
    window.addEventListener("scroll", look, { passive: true });
    window.addEventListener("resize", look);
    return () => {
      window.removeEventListener("scroll", look);
      window.removeEventListener("resize", look);
    };
  }, [on, boxRef]);
  return inView;
}

/**
 * Says where a dragged file will go: a line inside the edge of the sheet, which takes the
 * drop, and a label on the box, or at the window's foot while the box is out of view.
 * Goes inside the box, which it is centered on.
 */
export function DropHint({
  on,
  boxRef,
  sheet,
}: {
  on: boolean;
  boxRef: RefObject<HTMLElement | null>;
  sheet: () => HTMLElement | null;
}) {
  const shown = useLinger(on);
  const inView = useInView(on, boxRef);
  if (!shown) return null;
  const fade = cn(
    "pointer-events-none duration-(--duration-menu) ease-out fill-mode-forwards",
    on ? "animate-in fade-in-0" : "animate-out fade-out-0 duration-80",
  );
  const edge = sheet();
  return (
    <>
      {edge &&
        createPortal(
          <div
            aria-hidden="true"
            className={cn(
              fade,
              "absolute inset-0 z-20 rounded-[inherit] border-2 border-foreground",
            )}
          />,
          edge,
        )}
      <div
        className={cn(
          fade,
          "z-50 flex items-center justify-center",
          inView ? "absolute inset-0" : "fixed inset-x-0 bottom-20 lg:bottom-6",
        )}
      >
        <p className="flex h-9 items-center rounded-xl bg-primary px-3.5 font-medium text-primary-foreground">
          Drop to add to your comment
        </p>
      </div>
    </>
  );
}
