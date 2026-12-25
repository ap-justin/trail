import { useEffect, useEffectEvent, useState } from "react";
import type { AddedFile } from "@/lib/comment-files";

/** A drag over the page says so again well within this; past it, the drag has left. */
const GONE_MS = 100;

const carriesFiles = (event: DragEvent) =>
  event.dataTransfer?.types.includes("Files") ?? false;

/** A dragged image of a page brings its address; files from the system don't. */
const carriesLink = (event: DragEvent) =>
  event.dataTransfer?.types.includes("text/uri-list") ?? false;

/** The files of a drop, a folder marked as one. Read during the event: the browser empties it after. */
function droppedFiles(transfer: DataTransfer): AddedFile[] {
  return [...transfer.items].flatMap((item) => {
    if (item.kind !== "file") return [];
    const file = item.getAsFile();
    if (!file) return [];
    return { file, isFolder: item.webkitGetAsEntry?.()?.isDirectory ?? false };
  });
}

/**
 * Whether files are being dragged over the window, handing over those dropped inside
 * `zone`. While `on`, a drop of files anywhere never opens one in the tab, also while
 * `accepting` is false; dragged text and links are left alone. An image dragged from this
 * page counts as files to the browser, and is refused.
 */
export function useFileDrop({
  on,
  accepting,
  zone,
  onDrop,
}: {
  on: boolean;
  accepting: boolean;
  zone: () => HTMLElement | null;
  onDrop: (files: AddedFile[]) => void;
}): boolean {
  const [dragging, setDragging] = useState(false);
  // a dialog over the page covers the box the files would go to
  const canTake = useEffectEvent(
    () => accepting && !document.querySelector('[role="dialog"]'),
  );
  const take = useEffectEvent((event: DragEvent) => {
    const inZone =
      event.target instanceof Node && zone()?.contains(event.target);
    if (!canTake() || !inZone || !event.dataTransfer) return;
    const files = droppedFiles(event.dataTransfer);
    if (files.length > 0) onDrop(files);
  });

  useEffect(() => {
    if (!on) return;
    const ending = new AbortController();
    const { signal } = ending;
    let leaving: ReturnType<typeof setTimeout> | undefined;
    // dragstart fires only for a drag that begins on this page
    let beganHere = false;
    const isOwn = (event: DragEvent) => beganHere && carriesLink(event);
    const hide = () => {
      clearTimeout(leaving);
      setDragging(false);
    };
    const end = () => {
      beganHere = false;
      hide();
    };
    window.addEventListener(
      "dragstart",
      () => {
        beganHere = true;
      },
      { signal },
    );
    // dragover repeats for as long as the drag is over the page, so it alone says the drag
    // is on: counting enters and leaves of child elements flickers
    window.addEventListener(
      "dragover",
      (event) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        clearTimeout(leaving);
        const taking = canTake() && !isOwn(event);
        if (event.dataTransfer) {
          event.dataTransfer.dropEffect = taking ? "copy" : "none";
        }
        setDragging(taking);
      },
      { signal },
    );
    window.addEventListener(
      "dragleave",
      (event) => {
        // no element entered: the drag left the window, or Escape ended it. Not every
        // browser names the element entered, so the next dragover takes this back
        if (event.relatedTarget) return;
        clearTimeout(leaving);
        // a drag that began here can come back, so it isn't over yet
        leaving = setTimeout(hide, GONE_MS);
      },
      { signal },
    );
    window.addEventListener("dragend", end, { signal });
    // no pointer moves during a drag: one that does says its end was never told
    window.addEventListener("pointermove", end, { signal });
    window.addEventListener(
      "drop",
      (event) => {
        const own = isOwn(event);
        end();
        if (!carriesFiles(event)) return;
        event.preventDefault();
        if (!own) take(event);
      },
      { signal },
    );
    return () => {
      ending.abort();
      end();
    };
  }, [on]);

  return dragging && accepting;
}
