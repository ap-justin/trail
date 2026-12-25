import {
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  XIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react";
import {
  type KeyboardEvent,
  type RefObject,
  type TouchEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import type { CommentImage } from "@/components/comment-files";
import { FileName } from "@/components/file-name";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "@/components/ui/dialog";
import { sizeText } from "@/lib/comment-files";
import { FROM_LG, useMedia, usePageZoomed } from "@/lib/use-media";
import { cn } from "@/lib/utils";

/** How far a finger goes sideways, in CSS pixels, before it turns to the next image. */
const SWIPE = 48;
/** A pinch makes an image up to this many times its first size, or its own size when that is larger. */
const PINCH_MOST = 3;

/** An aria-disabled button here is a muted glyph, with no box around it. */
const bare =
  "aria-disabled:border-transparent aria-disabled:bg-transparent [&_svg]:size-4";

/** Below lg: the size an image starts at, the whole of it, or where a pinch left it. */
type Zoom = "fill" | "whole" | number;

type Scales = {
  /** The whole image, never enlarged past its own size. */
  whole: number;
  /** Below lg: a wide image as high as the space, a tall one as wide as it; the rest pans. */
  fill: number;
};

function scalesOf(
  { width, height }: { width: number; height: number },
  space: { width: number; height: number },
): Scales {
  const across = space.width / width;
  const down = space.height / height;
  return {
    whole: Math.min(1, across, down),
    fill: Math.min(1, width >= height ? down : across),
  };
}

/** The size of the element `ref` is given to, measured before it is painted. */
function useSpace() {
  const ref = useRef<HTMLDivElement>(null);
  const [space, setSpace] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () =>
      setSpace({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, space] as const;
}

const middle = ([a, b]: [Touch, Touch]) => ({
  x: (a.clientX + b.clientX) / 2,
  y: (a.clientY + b.clientY) / 2,
  apart: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
});

const twoOf = (touches: TouchList) =>
  touches.length === 2 ? ([touches[0], touches[1]] as [Touch, Touch]) : null;

/** While `on`, two fingers on `ref` size the image between its whole and its largest, about the point between them. */
function usePinch(
  on: boolean,
  ref: RefObject<HTMLDivElement | null>,
  scale: number,
  { least, most }: { least: number; most: number },
  onScale: (scale: number) => void,
) {
  const started = useRef<{ apart: number; scale: number } | null>(null);
  const start = useEffectEvent((touches: TouchList) => {
    const two = twoOf(touches);
    started.current = two && { apart: middle(two).apart, scale };
  });
  const move = useEffectEvent((event: globalThis.TouchEvent) => {
    const two = twoOf(event.touches);
    const area = ref.current;
    const image = area?.querySelector("img");
    if (!two || !started.current || !area || !image) return;
    // or the page itself would zoom
    event.preventDefault();
    const { x, y, apart } = middle(two);
    const next = Math.min(
      most,
      Math.max(least, (started.current.scale * apart) / started.current.apart),
    );
    const before = image.getBoundingClientRect();
    const across = (x - before.left) / before.width;
    const down = (y - before.top) / before.height;
    flushSync(() => onScale(next));
    const after = image.getBoundingClientRect();
    area.scrollLeft += after.left + across * after.width - x;
    area.scrollTop += after.top + down * after.height - y;
  });
  useEffect(() => {
    const area = ref.current;
    if (!on || !area) return;
    const ending = new AbortController();
    const { signal } = ending;
    const onTouches = (event: globalThis.TouchEvent) => start(event.touches);
    area.addEventListener("touchstart", onTouches, { signal, passive: true });
    area.addEventListener("touchend", onTouches, { signal });
    // React's own touchmove listeners are passive, which can't hold the page still
    area.addEventListener("touchmove", move, { signal, passive: false });
    return () => {
      ending.abort();
      started.current = null;
    };
  }, [on, ref]);
}

/** One image and the room it has; keyed by the file, so one that failed to load doesn't leave the next failed. */
function Stage({
  file,
  fromLg,
  zoom,
  onZoom,
  onZoomable,
  onStep,
  onRetry,
}: {
  file: CommentImage;
  fromLg: boolean;
  zoom: Zoom;
  onZoom: (zoom: Zoom) => void;
  /** Whether the whole image and the size it starts at differ. */
  onZoomable: (zoomable: boolean) => void;
  onStep: (by: -1 | 1) => void;
  onRetry: () => void;
}) {
  const [spaceRef, space] = useSpace();
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);

  const scales = scalesOf(file, space);
  const { whole, fill } = scales;
  const scale = fromLg ? whole : typeof zoom === "number" ? zoom : scales[zoom];
  const zoomable = !fromLg && !failed && fill > whole * 1.01;
  const tellZoomable = useEffectEvent(onZoomable);
  useLayoutEffect(() => tellZoomable(zoomable), [zoomable]);
  // below lg a pinch is ours, so it doesn't zoom the page with its bars, unless the page is
  // zoomed already: then only the browser's own brings the bars back into view. From lg
  // nothing else enlarges the image, so the pinch is the browser's
  const pageZoomed = usePageZoomed();
  const pinchIsOurs = !fromLg && !pageZoomed;
  usePinch(
    pinchIsOurs,
    spaceRef,
    scale,
    { least: whole, most: Math.max(1, fill * PINCH_MOST) },
    (next) => onZoom(next > whole * 1.01 ? next : "whole"),
  );

  const swipe = useRef<{
    x: number;
    y: number;
    canPrevious: boolean;
    canNext: boolean;
  } | null>(null);
  const onTouchStart = ({ touches, currentTarget: area }: TouchEvent) => {
    const touch = touches[0];
    swipe.current =
      pinchIsOurs && touch && touches.length === 1
        ? {
            x: touch.clientX,
            y: touch.clientY,
            // panning comes first: only a side with no more of the image turns the page
            canPrevious: area.scrollLeft <= 1,
            canNext: area.scrollLeft + area.clientWidth >= area.scrollWidth - 1,
          }
        : null;
  };
  const onTouchEnd = ({ changedTouches }: TouchEvent) => {
    const from = swipe.current;
    const touch = changedTouches[0];
    swipe.current = null;
    if (!from || !touch) return;
    const across = touch.clientX - from.x;
    if (Math.abs(across) < SWIPE) return;
    if (Math.abs(across) < 2 * Math.abs(touch.clientY - from.y)) return;
    if (across > 0 ? from.canPrevious : from.canNext) {
      onStep(across > 0 ? -1 : 1);
    }
  };

  return (
    <div className="min-h-0 flex-1 lg:px-5 lg:pb-5">
      <div
        ref={spaceRef}
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
        className={cn(
          "flex size-full overscroll-contain max-lg:overflow-auto",
          pinchIsOurs && "touch-pan-x touch-pan-y",
        )}
      >
        {failed ? (
          <div className="m-auto flex flex-col items-center gap-3">
            <p role="alert">Couldn't load this image</p>
            <Button
              variant="outline"
              onClick={() => {
                setFailed(false);
                setAttempt(attempt + 1);
                onRetry();
              }}
            >
              Try again
            </Button>
          </div>
        ) : (
          <img
            // a new element asks for the image again
            key={attempt}
            src={file.url}
            alt={file.name}
            onError={() => setFailed(true)}
            // held before the image arrives, so nothing moves when it does
            style={{ width: file.width * scale, height: file.height * scale }}
            className="m-auto max-w-none shrink-0 lg:rounded-md lg:ring-1 lg:ring-border"
          />
        )}
      </div>
    </div>
  );
}

/**
 * The images of one comment, large, one at a time: a dialog from lg, the whole screen
 * below. Closing gives focus back to `returnFocus` of the image last shown.
 */
export function ImageViewer({
  imagesWith,
  shownId,
  onShow,
  returnFocus,
}: {
  /** The images of the comment this file is on, in order; none when it is on none. */
  imagesWith: (fileId: string) => readonly CommentImage[];
  /** null: closed */
  shownId: string | null;
  onShow: (fileId: string | null) => void;
  returnFocus: (fileId: string) => HTMLElement | null;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const fromLg = useMedia(FROM_LG);
  const [zoomable, setZoomable] = useState(false);
  const [zoom, setZoom] = useState<Zoom>("fill");
  // while it closes there is no shown id, and the last image stays up
  const [lastId, setLastId] = useState(shownId);
  if (shownId !== null && shownId !== lastId) {
    setLastId(shownId);
    setZoom("fill");
  }
  if (lastId === null) return null;
  const images = imagesWith(lastId);
  const at = images.findIndex(({ id }) => id === lastId);
  const file = images[at];
  if (!file) return null;

  const step = (by: -1 | 1) => {
    const next = images[at + by];
    if (next) onShow(next.id);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const by =
      event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : null;
    if (!by || event.altKey || event.ctrlKey || event.metaKey) return;
    // or the image would pan too
    event.preventDefault();
    step(by);
  };
  const steps = images.length > 1 && (
    <div className="flex shrink-0 items-center gap-3.5 max-lg:h-14 max-lg:justify-center">
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Previous image"
        aria-disabled={at === 0 || undefined}
        onClick={() => step(-1)}
        className={bare}
      >
        <ChevronLeftIcon aria-hidden="true" />
      </Button>
      <span className="whitespace-nowrap text-muted-foreground">
        {at + 1} of {images.length}
      </span>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Next image"
        aria-disabled={at === images.length - 1 || undefined}
        onClick={() => step(1)}
        className={bare}
      >
        <ChevronRightIcon aria-hidden="true" />
      </Button>
    </div>
  );
  const size = sizeText(file.size);

  return (
    <Dialog
      open={shownId !== null}
      onOpenChange={(open) => {
        if (!open) onShow(null);
      }}
    >
      <DialogContent
        showCloseButton={false}
        initialFocus={closeRef}
        finalFocus={() => returnFocus(file.id) ?? true}
        onKeyDown={onKeyDown}
        className="flex max-w-none translate-none flex-col gap-0 p-0 ring-0 sm:max-w-none max-lg:inset-0 max-lg:h-dvh max-lg:rounded-none lg:inset-6 lg:w-auto lg:rounded-2xl"
      >
        <div className="flex h-14 shrink-0 items-center pr-0.5 pl-4 lg:h-12 lg:gap-3.5 lg:pr-3.5 lg:pl-5">
          <div className="flex min-w-0 flex-1 flex-col lg:flex-row lg:items-center lg:gap-2.5">
            <DialogTitle className="min-w-0 text-sm leading-tight font-medium">
              <FileName name={file.name} />
            </DialogTitle>
            <span className="shrink-0 text-xs text-muted-foreground">
              {size}
            </span>
          </div>
          {fromLg && steps}
          <div className="flex items-center justify-end lg:flex-1 lg:gap-3">
            {zoomable && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={
                  zoom === "whole" ? "Zoom in" : "Show the whole image"
                }
                onClick={() => setZoom(zoom === "whole" ? "fill" : "whole")}
                className={bare}
              >
                {zoom === "whole" ? (
                  <ZoomInIcon aria-hidden="true" />
                ) : (
                  <ZoomOutIcon aria-hidden="true" />
                )}
              </Button>
            )}
            <a
              href={file.url}
              download={file.name}
              aria-label={`Download ${file.name}, ${size}`}
              className={cn(
                buttonVariants({ variant: "ghost", size: "icon-sm" }),
                bare,
              )}
            >
              <DownloadIcon aria-hidden="true" />
            </a>
            <DialogClose
              render={
                <Button
                  ref={closeRef}
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Close"
                  className={bare}
                />
              }
            >
              <XIcon aria-hidden="true" />
            </DialogClose>
          </div>
        </div>
        <Stage
          key={file.id}
          file={file}
          fromLg={fromLg}
          zoom={zoom}
          onZoom={setZoom}
          onZoomable={setZoomable}
          onStep={step}
          // the button that had focus is gone
          onRetry={() => closeRef.current?.focus()}
        />
        {!fromLg && steps}
        <p role="status" className="sr-only">
          {images.length > 1 && `${file.name}, ${at + 1} of ${images.length}`}
        </p>
      </DialogContent>
    </Dialog>
  );
}
