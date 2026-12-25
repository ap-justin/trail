import { DownloadIcon } from "lucide-react";
import { type ReactEventHandler, useRef, useState } from "react";
import { FileName, useCutName } from "@/components/file-name";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { CommentFileView } from "@/lib/api-types";
import { sizeText } from "@/lib/comment-files";
import { imageBox } from "@/lib/comment-image-size";
import { REDUCED_MOTION, useMedia } from "@/lib/use-media";
import { cn } from "@/lib/utils";

export type CommentImage = CommentFileView & { width: number; height: number };

/** Only what the server read as one of its image types is ever shown; all else downloads. */
export const isImage = (file: CommentFileView): file is CommentImage =>
  file.type !== "application/octet-stream" &&
  file.width !== null &&
  file.height !== null;

function FileRow({ file }: { file: CommentFileView }) {
  const size = sizeText(file.size);
  const { stemRef, ...tooltip } = useCutName();
  return (
    <Tooltip {...tooltip}>
      <TooltipTrigger
        render={
          <a
            href={file.url}
            download={file.name}
            aria-label={`Download ${file.name}, ${size}`}
            data-file-id={file.id}
          />
        }
        className="group/file flex h-11 max-w-full min-w-0 items-center gap-2 rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring lg:h-7"
      >
        <DownloadIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground"
        />
        <FileName
          name={file.name}
          stemRef={stemRef}
          className="font-medium underline-offset-3 group-hover/file:underline"
        />
        <span className="shrink-0 text-xs text-muted-foreground">{size}</span>
      </TooltipTrigger>
      <TooltipContent align="start">{file.name}</TooltipContent>
    </Tooltip>
  );
}

function ImageButton({
  file,
  alone,
  onOpen,
  onError,
}: {
  file: CommentImage;
  alone: boolean;
  onOpen: () => void;
  onError: () => void;
}) {
  const { width, height, crop, space } = imageBox(file, { alone });
  const isStill = useMedia(REDUCED_MOTION) && file.type === "image/gif";
  const tiny = space.width > width || space.height > height;
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      data-file-id={file.id}
      onClick={onOpen}
      // known before the image loads, so nothing moves when it does
      style={{
        width: space.width,
        aspectRatio: `${space.width} / ${space.height}`,
      }}
      className="relative grid max-w-full place-items-center overflow-hidden rounded-md ring-1 ring-border transition-shadow hover:ring-foreground/30 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      <Picture
        file={file}
        isStill={isStill}
        onError={onError}
        style={tiny ? { width, height } : undefined}
        className={cn(
          "object-cover",
          !tiny && "absolute inset-0 size-full",
          crop === "top" && "object-top",
        )}
      />
    </button>
  );
}

function Picture({
  file,
  isStill,
  className,
  ...props
}: {
  file: CommentImage;
  /** Its first frame alone, for a person who asked for less motion. */
  isStill: boolean;
  className: string;
  style?: { width: number; height: number };
  onError: () => void;
}) {
  const frameRef = useRef<HTMLCanvasElement>(null);
  // a canvas takes the first frame of an animation, whichever one is on screen
  const drawFrame: ReactEventHandler<HTMLImageElement> = (event) => {
    const frame = frameRef.current;
    if (!frame) return;
    frame.width = file.width;
    frame.height = file.height;
    frame.getContext("2d")?.drawImage(event.currentTarget, 0, 0);
  };
  const image = (
    <img
      {...props}
      src={file.url}
      alt={file.name}
      loading="lazy"
      decoding="async"
      onLoad={isStill ? drawFrame : undefined}
      className={cn(className, isStill && "opacity-0")}
    />
  );
  if (!isStill) return image;
  return (
    <>
      {image}
      <canvas
        ref={frameRef}
        style={props.style}
        className={cn(className, props.style && "absolute")}
      />
    </>
  );
}

/**
 * What was posted with a comment: its images, each opening larger, then its other files,
 * each a row that downloads. An image that doesn't load, gone or no longer the reader's
 * to see, turns into a row.
 */
export function CommentFiles({
  files,
  onOpen,
  className,
}: {
  files: readonly CommentFileView[];
  /** Opens the image with this id larger. */
  onOpen: (fileId: string) => void;
  className?: string;
}) {
  const [broken, setBroken] = useState<ReadonlySet<string>>(new Set());
  const images = files.filter(isImage).filter(({ id }) => !broken.has(id));
  const rows = files.filter((file) => !images.some(({ id }) => id === file.id));
  return (
    <ul
      aria-label="Files"
      className={cn("flex flex-wrap items-start gap-2", className)}
    >
      {images.map((file) => (
        <li key={file.id} className="max-w-full">
          <ImageButton
            file={file}
            alone={files.length === 1}
            onOpen={() => onOpen(file.id)}
            onError={() => setBroken((ids) => new Set(ids).add(file.id))}
          />
        </li>
      ))}
      {rows.map((file, i) => (
        <li
          key={file.id}
          // the rows touch: their height is their space
          className={cn("flex min-w-0 basis-full", i > 0 && "-mt-2")}
        >
          <FileRow file={file} />
        </li>
      ))}
    </ul>
  );
}
