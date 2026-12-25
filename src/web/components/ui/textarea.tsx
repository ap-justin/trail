import { cn } from "cn";
import type * as React from "react";

/** `bare` leaves the border, fill and focus ring to the box around it. */
function Textarea({
  className,
  bare = false,
  ...props
}: React.ComponentProps<"textarea"> & { bare?: boolean }) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content w-full bg-transparent px-2.5 py-2 text-base placeholder:text-muted-foreground md:text-sm",
        bare
          ? "outline-none"
          : "min-h-16 rounded-lg border border-input transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:border-input disabled:bg-muted disabled:text-muted-foreground aria-invalid:border-destructive dark:bg-input/30 dark:disabled:bg-muted dark:aria-invalid:border-destructive/50",
        className,
      )}
      {...props}
    />
  );
}

export { Textarea };
