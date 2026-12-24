import {
  ArchiveIcon,
  BookmarkIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDotIcon,
  CircleIcon,
  CirclePauseIcon,
  CircleXIcon,
  HourglassIcon,
  InboxIcon,
  ListTodoIcon,
  type LucideIcon,
  MinusIcon,
  SignalHighIcon,
  SignalLowIcon,
  SignalMediumIcon,
  StickyNoteIcon,
} from "lucide-react";
import type {
  WebItemRowView,
  WebItemType,
  WebProductView,
} from "@/lib/api-types";
import { formatUntil } from "@/lib/time";
import { cn } from "@/lib/utils";

export type IssueStatus = WebItemRowView["status"];
export type { WebItemType as ItemType };

const types: Record<WebItemType, { label: string; icon: LucideIcon }> = {
  issue: { label: "Issue", icon: InboxIcon },
  todo: { label: "Todo", icon: ListTodoIcon },
  note: { label: "Note", icon: StickyNoteIcon },
};

export function typeLabel(type: WebItemType): string {
  return types[type].label;
}

/**
 * Issue, Todo or Note as one grey glyph, an image named for the type; `decorative` where
 * the type is said in words beside it.
 */
export function TypeIcon({
  type,
  decorative = false,
  className,
}: {
  type: WebItemType;
  decorative?: boolean;
  className?: string;
}) {
  const { icon: Icon, label } = types[type];
  return (
    <Icon
      {...(decorative
        ? { "aria-hidden": true }
        : { role: "img", "aria-label": label })}
      data-item-type={type}
      className={cn("size-3.5 shrink-0 text-muted-foreground", className)}
    />
  );
}

export type ProjectHealth = NonNullable<WebProductView["health"]>;

const statuses: Record<
  IssueStatus,
  { label: string; icon: LucideIcon; ink: string }
> = {
  // triage is drawn as Open, with no marker of its own
  triage: { label: "Open", icon: CircleIcon, ink: "text-muted-foreground" },
  open: { label: "Open", icon: CircleIcon, ink: "text-muted-foreground" },
  in_progress: {
    label: "In progress",
    icon: CircleDotIcon,
    ink: "text-warning",
  },
  done: { label: "Done", icon: CircleCheckIcon, ink: "text-success" },
  canceled: {
    label: "Canceled",
    icon: CircleXIcon,
    ink: "text-muted-foreground",
  },
  // a note's two states
  current: {
    label: "Current",
    icon: BookmarkIcon,
    ink: "text-muted-foreground",
  },
  archived: {
    label: "Archived",
    icon: ArchiveIcon,
    ink: "text-muted-foreground",
  },
};

export function statusLabel(status: IssueStatus): string {
  return statuses[status].label;
}

/** The word for one side of a status change, which names triage outright. */
export function changedStatusLabel(status: IssueStatus): string {
  return status === "triage" ? "Triage" : statusLabel(status);
}

/**
 * The status glyph alone. With `label` it is an image named for the status (an
 * icon-only column); without, it is decorative beside a word that names it.
 */
export function StatusIcon({
  status,
  label = false,
  className,
}: {
  status: IssueStatus;
  label?: boolean;
  className?: string;
}) {
  const { icon: Icon, ink, label: name } = statuses[status];
  return (
    <Icon
      className={cn("size-3.5 shrink-0", ink, className)}
      {...(label
        ? { role: "img", "aria-label": name }
        : { "aria-hidden": true })}
    />
  );
}

/** The word in the status's ink, without the glyph a row draws elsewhere. */
export function StatusWord({ status }: { status: IssueStatus }) {
  return (
    <span
      className={cn(
        "text-xs font-medium whitespace-nowrap",
        statuses[status].ink,
      )}
    >
      {statusLabel(status)}
    </span>
  );
}

/**
 * Glyph plus word, in the status's ink. Never wraps. With `namesTriage` (a status
 * change) triage reads Triage beside the Open glyph.
 */
export function StatusLabel({
  status,
  namesTriage = false,
  className,
}: {
  status: IssueStatus;
  namesTriage?: boolean;
  className?: string;
}) {
  const { ink } = statuses[status];
  const label = namesTriage ? changedStatusLabel(status) : statusLabel(status);
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 text-xs whitespace-nowrap",
        ink,
        className,
      )}
    >
      <StatusIcon status={status} />
      {label}
    </span>
  );
}

const healths: Record<ProjectHealth, { label: string; ink: string }> = {
  on_track: { label: "On track", ink: "text-success" },
  at_risk: { label: "At risk", ink: "text-warning" },
  off_track: { label: "Off track", ink: "text-destructive" },
};

/** A dot plus the health word. */
export function HealthPill({
  health,
  className,
}: {
  health: ProjectHealth;
  className?: string;
}) {
  const { ink, label } = healths[health];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.25 text-xs font-medium whitespace-nowrap",
        ink,
        className,
      )}
    >
      <span aria-hidden="true" className="size-1.75 rounded-full bg-current" />
      {label}
    </span>
  );
}

type Priority = { label: string; icon: LucideIcon; muted: boolean };

const NONE: Priority = { label: "None", icon: MinusIcon, muted: true };
const priorities: Priority[] = [
  NONE,
  { label: "Urgent", icon: CircleAlertIcon, muted: false },
  { label: "High", icon: SignalHighIcon, muted: false },
  { label: "Medium", icon: SignalMediumIcon, muted: false },
  { label: "Low", icon: SignalLowIcon, muted: true },
];

// 0 to 4 by the schema; the index type still admits a miss
const priorityOf = (priority: number) => priorities[priority] ?? NONE;

export function priorityLabel(priority: number): string {
  return priorityOf(priority).label;
}

/**
 * Icon plus word; `iconOnly` (the 375 list) keeps the word as the icon's accessible
 * name. None (0) draws a dash, never a signal glyph.
 */
export function PriorityLabel({
  priority,
  iconOnly = false,
  className,
}: {
  priority: number;
  iconOnly?: boolean;
  className?: string;
}) {
  const { icon: Icon, label, muted } = priorityOf(priority);
  const ink = muted && "text-muted-foreground";
  if (iconOnly) {
    return (
      <Icon
        role="img"
        aria-label={label}
        className={cn("size-3.5 shrink-0", ink, className)}
      />
    );
  }
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.25 text-xs whitespace-nowrap",
        ink,
        className,
      )}
    >
      <Icon aria-hidden="true" className="size-3.5 shrink-0" />
      {label}
    </span>
  );
}

type Waitable = { type: WebItemType; waitingOn: string | null };

/** Whom the item waits on; null when nobody, and always on a note. */
export function waitingOnOf(item: Waitable): string | null {
  return item.type === "note" ? null : item.waitingOn;
}

/**
 * "Waiting on Justin" on a warm pill: the words are its name, the hourglass is decoration.
 * Never wraps; a long name truncates. Not a status. Nothing while the item waits on nobody.
 */
export function WaitingMark({
  item,
  className,
}: {
  item: Waitable;
  className?: string;
}) {
  const name = waitingOnOf(item);
  if (name === null) return null;
  return (
    <span
      data-waiting-mark
      className={cn(
        "inline-flex h-5 max-w-full min-w-0 items-center gap-1 rounded-sm bg-warning-muted px-1.5 text-2xs font-medium whitespace-nowrap text-foreground",
        className,
      )}
    >
      <HourglassIcon
        aria-hidden="true"
        className="size-3 shrink-0 text-warning"
      />
      <span className="shrink-0">Waiting on</span>{" "}
      <span className="min-w-0 truncate">{name}</span>
    </span>
  );
}

/**
 * "Parked until Dec 26, 09:00" on a grey pill. Nothing on an item that isn't parked, or
 * while it waits on someone, whose marker comes first. `short` is "Parked" alone, for a
 * narrow row that says until when in its name.
 */
export function ParkedMark({
  item,
  short = false,
  className,
}: {
  item: Waitable & { parkedUntil: string | null };
  short?: boolean;
  className?: string;
}) {
  if (item.parkedUntil === null || waitingOnOf(item) !== null) return null;
  return (
    <span
      className={cn(
        "inline-flex h-5 max-w-full min-w-0 items-center gap-1 rounded-sm bg-muted px-1.5 text-2xs font-medium whitespace-nowrap text-foreground",
        className,
      )}
    >
      <CirclePauseIcon
        aria-hidden="true"
        className="size-3 shrink-0 text-muted-foreground"
      />
      <span className="min-w-0 truncate">
        {short
          ? "Parked"
          : `Parked until ${formatUntil(item.parkedUntil, new Date())}`}
      </span>
    </span>
  );
}

/** Whether the item waits on someone and says what for: when `WaitingAsk` renders. */
export function hasAsk<T extends Waitable & { ask: string | null }>(
  item: T,
): item is T & { ask: string } {
  return waitingOnOf(item) !== null && !!item.ask;
}

/** What the item waits for, clamped to two lines; nothing while it waits on nobody. */
export function WaitingAsk({
  item,
  id,
  className,
}: {
  item: Waitable & { ask: string | null };
  id?: string;
  className?: string;
}) {
  if (!hasAsk(item)) return null;
  return (
    <p
      id={id}
      className={cn(
        "line-clamp-2 text-xs break-words text-muted-foreground",
        className,
      )}
    >
      {item.ask}
    </p>
  );
}
