import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";

/** Under a home strip that shows its first rows: opens the `count` left, or folds them again. */
export function ShowMore({
  count,
  open,
  listId,
  onOpenChange,
}: {
  count: number;
  open: boolean;
  /** The element that holds the rows. */
  listId: string;
  onOpenChange: (open: boolean) => void;
}) {
  const Chevron = open ? ChevronUpIcon : ChevronDownIcon;
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={listId}
      onClick={() => onOpenChange(!open)}
      className="mx-4 inline-flex h-11 items-center gap-1 rounded-sm pr-1 font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring max-lg:focus-visible:-outline-offset-2 lg:mx-2 lg:mt-1 lg:h-7 lg:px-1 lg:focus-visible:outline-offset-2"
    >
      {open ? "Show fewer" : `Show ${count} more`}
      <Chevron aria-hidden="true" className="size-3.5" />
    </button>
  );
}
