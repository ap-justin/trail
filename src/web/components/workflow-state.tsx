import {
  BanIcon,
  CircleCheckIcon,
  CircleDotIcon,
  CirclePauseIcon,
  CirclePlayIcon,
  HourglassIcon,
  type LucideIcon,
} from "lucide-react";
import { StatusIcon, StatusWord } from "@/components/status";
import type {
  WebItemView,
  WebProjectDetailView,
  WorkflowCountsView,
} from "@/lib/api-types";
import { cn } from "@/lib/utils";

export type WorkflowStep = WebProjectDetailView["workflow"]["steps"][number];

/** Where a step of a project stands. */
export type WorkflowState = WorkflowStep["workflowState"];

/** Those six, plus an item that is no step: in triage or canceled, drawn as its status. */
export type ItemWorkflowState = NonNullable<WebItemView["workflowState"]>;

const states: Record<
  WorkflowState,
  {
    label: string;
    /** After a count in a list: `2 blocked`. */
    word: string;
    count: keyof WorkflowCountsView;
    icon: LucideIcon;
    ink: string;
    bar: string;
  }
> = {
  done: {
    label: "Done",
    word: "done",
    count: "done",
    icon: CircleCheckIcon,
    ink: "text-success",
    bar: "bg-success",
  },
  in_progress: {
    label: "In progress",
    word: "in progress",
    count: "inProgress",
    icon: CircleDotIcon,
    ink: "text-warning",
    bar: "bg-warning",
  },
  waiting_on: {
    label: "Waiting",
    word: "waiting",
    count: "waitingOn",
    icon: HourglassIcon,
    ink: "text-warning",
    // outlined as well as paler, so it holds beside the in progress segment
    bar: "border border-warning bg-warning-muted",
  },
  blocked: {
    label: "Blocked",
    word: "blocked",
    count: "blocked",
    icon: BanIcon,
    ink: "text-destructive",
    bar: "bg-destructive",
  },
  ready: {
    label: "Ready next",
    word: "ready",
    count: "ready",
    icon: CirclePlayIcon,
    ink: "text-foreground",
    bar: "bg-accent",
  },
  parked: {
    label: "Parked",
    word: "parked",
    count: "parked",
    icon: CirclePauseIcon,
    ink: "text-muted-foreground",
    // outlined, so it holds beside the ready segment
    bar: "border border-muted-foreground bg-muted",
  },
};

/** The states with work left, in the order that puts what is stuck first. */
export const unfinishedStates = [
  "waiting_on",
  "blocked",
  "in_progress",
  "ready",
  "parked",
] as const satisfies WorkflowState[];

export type UnfinishedState = (typeof unfinishedStates)[number];

/** The order a bar and its legend run in. */
const barOrder: WorkflowState[] = [
  "done",
  "in_progress",
  "waiting_on",
  "blocked",
  "ready",
  "parked",
];

export const workflowStateLabel = (state: WorkflowState) => states[state].label;

export const workflowStateCount = (
  counts: WorkflowCountsView,
  state: WorkflowState,
) => counts[states[state].count];

/** Every state with a count above zero, in the bar's order. */
export const countedStates = (counts: WorkflowCountsView) =>
  barOrder
    .map((state) => ({
      state,
      count: workflowStateCount(counts, state),
      bar: states[state].bar,
    }))
    .filter((s) => s.count > 0);

export const totalSteps = (counts: WorkflowCountsView) =>
  barOrder.reduce((sum, state) => sum + workflowStateCount(counts, state), 0);

/** Prerequisites in products the viewer can't see: how many, never which. */
export const hiddenItemsText = (count: number) =>
  count === 1
    ? "1 item in a hidden product"
    : `${count} items in hidden products`;

const isStep = (state: ItemWorkflowState): state is WorkflowState =>
  state !== "triage" && state !== "canceled";

/** The state of an item that can be a step; null for one in triage, canceled or a note. */
export const stepStateOf = (
  item: Pick<WebItemView, "workflowState">,
): WorkflowState | null =>
  item.workflowState !== null && isStep(item.workflowState)
    ? item.workflowState
    : null;

/** The state's glyph, decorative beside the word that names it. */
export function WorkflowStateIcon({ state }: { state: ItemWorkflowState }) {
  if (!isStep(state)) return <StatusIcon status={state} />;
  const { icon: Icon, ink } = states[state];
  return <Icon aria-hidden="true" className={cn("size-3.5 shrink-0", ink)} />;
}

/** The state's word in its ink, without the glyph a row draws elsewhere. */
export function WorkflowStateWord({ state }: { state: ItemWorkflowState }) {
  if (!isStep(state)) return <StatusWord status={state} />;
  const { label, ink } = states[state];
  return (
    <span className={cn("text-xs font-medium whitespace-nowrap", ink)}>
      {label}
    </span>
  );
}

/** Glyph and word. */
export function WorkflowStateLabel({
  state,
  className,
}: {
  state: WorkflowState;
  className?: string;
}) {
  const { label, ink } = states[state];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 text-sm whitespace-nowrap",
        ink,
        className,
      )}
    >
      <WorkflowStateIcon state={state} />
      {label}
    </span>
  );
}

/** Live counts in a list: `2 blocked`, each with its glyph, zeros left out, then triage. */
export function WorkflowCounts({
  counts,
  triage,
  className,
}: {
  counts: WorkflowCountsView;
  triage: number;
  className?: string;
}) {
  const total = totalSteps(counts);
  if (total + triage === 0) {
    return (
      <p className={cn("text-xs text-muted-foreground", className)}>
        No items yet
      </p>
    );
  }
  return (
    <ul
      className={cn(
        "flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs whitespace-nowrap",
        className,
      )}
    >
      {total > 0 && counts.done === total && (
        <li className="inline-flex items-center gap-1 font-medium text-success">
          <WorkflowStateIcon state="done" />
          All done
        </li>
      )}
      {unfinishedStates.map((state) => {
        const count = workflowStateCount(counts, state);
        if (count === 0) return null;
        const { word, ink } = states[state];
        return (
          <li
            key={state}
            className={cn("inline-flex items-center gap-1 font-medium", ink)}
          >
            <WorkflowStateIcon state={state} />
            {`${count} ${word}`}
          </li>
        );
      })}
      {triage > 0 && (
        <li className="text-muted-foreground">{`${triage} in triage`}</li>
      )}
    </ul>
  );
}
