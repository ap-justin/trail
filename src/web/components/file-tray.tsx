import { FileIcon, RotateCwIcon, XIcon } from "lucide-react";
import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { focusIsLost } from "@/components/answer-ask";
import { FileName, useCutName } from "@/components/file-name";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  isMoving,
  sizeText,
  type TrayRow,
  tooManyText,
} from "@/lib/comment-files";
import { cn } from "@/lib/utils";

/** What the server shows as an image; its own reading of the bytes decides once the file is there. */
const pictured = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

/** One picture at a time: a phone's photo takes some 50 MB while it is open. */
let drawing: Promise<unknown> = Promise.resolve();

/**
 * Draws the file's picture on the canvas, cut to a square from its top left. Decoded here
 * and never given an address, so the page's image rule stays at the server's own images.
 */
async function drawPreview(file: File, canvas: HTMLCanvasElement) {
  const picture = await createImageBitmap(file);
  const side = Math.round(canvas.clientWidth * window.devicePixelRatio);
  canvas.width = side;
  canvas.height = side;
  const scale = side / Math.min(picture.width, picture.height);
  const pen = canvas.getContext("2d");
  if (pen) {
    pen.imageSmoothingQuality = "high";
    pen.drawImage(picture, 0, 0, picture.width * scale, picture.height * scale);
  }
  picture.close();
}

function Thumbnail({ row }: { row: TrayRow }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [drawn, setDrawn] = useState(false);
  const file = "file" in row && pictured.has(row.file.type) ? row.file : null;
  useEffect(() => {
    if (!file) return;
    let gone = false;
    drawing = drawing.then(async () => {
      if (gone || !canvasRef.current) return;
      try {
        await drawPreview(file, canvasRef.current);
        if (!gone) setDrawn(true);
      } catch {
        // not the picture its name says: the file's glyph stays
      }
    });
    return () => {
      gone = true;
    };
  }, [file]);
  const isPicture =
    drawn &&
    !(row.kind === "ready" && row.uploaded.type === "application/octet-stream");
  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative grid size-10 shrink-0 place-items-center overflow-hidden rounded-md text-muted-foreground",
        isPicture && "ring-1 ring-border",
      )}
    >
      {!isPicture && <FileIcon className="size-3.5" />}
      {file && (
        <canvas
          ref={canvasRef}
          className={cn(
            "absolute inset-0 size-full",
            !isPicture && "opacity-0",
          )}
        />
      )}
    </span>
  );
}

function Detail({ row }: { row: TrayRow }) {
  if (!("size" in row) || row.kind === "failed") {
    return (
      <span className="text-xs wrap-anywhere text-destructive">
        {row.kind === "refused"
          ? row.reason
          : row.kind === "too_many"
            ? tooManyText(row.names)
            : "Upload failed"}
      </span>
    );
  }
  const sent = row.kind === "uploading" ? row.sent : 0;
  return (
    <>
      <span className="text-xs text-muted-foreground">
        {sizeText(row.size)}
      </span>
      {isMoving(row) && (
        <span
          role="progressbar"
          aria-label={`Uploading ${row.name}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(sent * 100)}
          className="mt-0.5 h-0.5 bg-input"
        >
          <span
            className="block h-full bg-foreground transition-[width] duration-(--duration-fast) ease-linear motion-reduce:transition-none"
            style={{ width: `${sent * 100}%` }}
          />
        </span>
      )}
    </>
  );
}

function Row({
  row,
  waiting,
  onRemove,
  onRetry,
}: {
  row: TrayRow;
  waiting: boolean;
  onRemove: () => void;
  onRetry: () => void;
}) {
  const { stemRef, ...tooltip } = useCutName();
  const name = row.kind === "too_many" ? "the files not added" : row.name;
  const removeRef = useRef<HTMLButtonElement>(null);
  const glyph = "text-muted-foreground hover:text-foreground";
  return (
    <li className="flex min-h-11 animate-in items-center gap-2 fade-in-0 duration-(--duration-menu) ease-out motion-reduce:animate-none lg:min-h-10">
      <Thumbnail row={row} />
      <span className="flex min-w-0 flex-1 flex-col">
        {row.kind !== "too_many" && (
          <Tooltip {...tooltip}>
            <TooltipTrigger
              render={<span />}
              className="flex w-fit max-w-full min-w-0"
            >
              <FileName name={row.name} stemRef={stemRef} />
            </TooltipTrigger>
            <TooltipContent align="start">{row.name}</TooltipContent>
          </Tooltip>
        )}
        <Detail row={row} />
      </span>
      {/* the glyphs end at the row's edge; what makes them easy to press runs past it */}
      <span className="-mx-3.75 flex min-w-11 shrink-0 justify-end lg:-mx-1.75 lg:min-w-7">
        {row.kind === "failed" && !waiting && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Retry ${name}`}
            className={glyph}
            onClick={() => {
              // this button goes away with the failure
              removeRef.current?.focus();
              onRetry();
            }}
          >
            <RotateCwIcon aria-hidden="true" className="size-3.5" />
          </Button>
        )}
        {(!waiting || isMoving(row)) && (
          <Button
            ref={removeRef}
            variant="ghost"
            size="icon-sm"
            data-remove={row.id}
            aria-label={`Remove ${name}`}
            className={glyph}
            onClick={onRemove}
            onFocus={() => tooltip.onOpenChange(true)}
            onBlur={() => tooltip.onOpenChange(false)}
          >
            <XIcon aria-hidden="true" className="size-3.5" />
          </Button>
        )}
      </span>
    </li>
  );
}

/** The files being added to a comment, under its field. */
export function FileTray({
  rows,
  waiting,
  onRemove,
  onRetry,
  fieldRef,
}: {
  rows: readonly TrayRow[];
  /** Comment was pressed: only what is still uploading can be taken out. */
  waiting: boolean;
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
  /** Where focus goes once no row is left to take it, or the button that had it goes away. */
  fieldRef: RefObject<HTMLElement | null>;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  // whether focus is in the list, which React leaves true when a button goes: it fires no
  // blur for what it removes
  const heldFocus = useRef(false);
  useLayoutEffect(() => {
    if (!heldFocus.current || !focusIsLost()) return;
    heldFocus.current = false;
    fieldRef.current?.focus({ preventScroll: true });
  });
  if (rows.length === 0) return null;

  const remove = (id: string) => {
    const buttons = [
      ...(listRef.current?.querySelectorAll<HTMLElement>("[data-remove]") ??
        []),
    ];
    const at = buttons.findIndex((button) => button.dataset.remove === id);
    (buttons[at + 1] ?? buttons[at - 1] ?? fieldRef.current)?.focus();
    onRemove(id);
  };

  return (
    <ul
      ref={listRef}
      aria-label="Files to post"
      onFocus={() => {
        heldFocus.current = true;
      }}
      onBlur={({ target }) => {
        // still the active element when it is the window that lost focus
        if (document.activeElement !== target) heldFocus.current = false;
      }}
      className="mt-3 mb-1.5 flex flex-col gap-2 lg:max-w-100"
    >
      {rows.map((row) => (
        <Row
          key={row.id}
          row={row}
          waiting={waiting}
          onRemove={() => remove(row.id)}
          onRetry={() => onRetry(row.id)}
        />
      ))}
    </ul>
  );
}
