import { type RefObject, useRef, useState } from "react";
import { nameParts } from "@/lib/comment-files";
import { cn } from "@/lib/utils";

/** A file's name on one line, cut before its extension, which always shows. */
export function FileName({
  name,
  className,
  stemRef,
}: {
  name: string;
  className?: string;
  /** The part that may be cut, for `useCutName`. */
  stemRef?: RefObject<HTMLSpanElement | null>;
}) {
  const { stem, extension } = nameParts(name);
  return (
    <span className={cn("flex min-w-0", className)}>
      {/* a right-to-left name is cut at its own end, on the left */}
      <span ref={stemRef} dir="auto" className="truncate">
        {stem}
      </span>
      <span className="shrink-0">{extension}</span>
    </span>
  );
}

/** The open state of a tooltip with a whole name: it opens only while the name on the page is cut. */
export function useCutName() {
  const stemRef = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const onOpenChange = (next: boolean) => {
    const stem = stemRef.current;
    setOpen(next && stem !== null && stem.scrollWidth > stem.clientWidth);
  };
  return { stemRef, open, onOpenChange };
}
