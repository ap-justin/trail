import {
  ChevronDownIcon,
  ChevronRightIcon,
  ListIcon,
  SearchIcon,
  WorkflowIcon,
} from "lucide-react";
import { type ReactNode, useId, useRef, useState } from "react";
import { ActorAvatar } from "@/components/actor";
import { AppLink, RowLink } from "@/components/app-link";
import { FilterSelect, ProductSelect } from "@/components/filter-select";
import { EmptyState } from "@/components/states";
import { KeyText } from "@/components/text";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  hiddenItemsText,
  totalSteps,
  type UnfinishedState,
  unfinishedStates,
  type WorkflowState,
  WorkflowStateIcon,
  WorkflowStateWord,
  type WorkflowStep,
  workflowStateCount,
  workflowStateLabel,
} from "@/components/workflow-state";
import type { WebProductRefView, WorkflowCountsView } from "@/lib/api-types";
import { paths } from "@/lib/paths";
import { formatUntil } from "@/lib/time";
import { cn } from "@/lib/utils";

export type ProjectPageView = "workflow" | "list";

export type StepFilters = {
  state: UnfinishedState | null;
  /** A product key. */
  product: string | null;
};

const stepsDone = (count: number) =>
  count === 1 ? "1 step done" : `${count} steps done`;

const countsOf = (steps: WorkflowStep[]): WorkflowCountsView => {
  const of = (state: WorkflowState) =>
    steps.filter((step) => step.workflowState === state).length;
  return {
    done: of("done"),
    inProgress: of("in_progress"),
    ready: of("ready"),
    blocked: of("blocked"),
    parked: of("parked"),
    waitingOn: of("waiting_on"),
  };
};

/** Workflow or List. Both segments are the full width below lg. */
export function ProjectViewToggle({
  view,
  onViewChange,
}: {
  view: ProjectPageView;
  onViewChange: (view: ProjectPageView) => void;
}) {
  return (
    <ToggleGroup
      variant="segmented"
      size="sm"
      aria-label="View"
      value={[view]}
      // pressing the pressed segment empties the group: one view is always on
      onValueChange={(next) => {
        const [chosen] = next;
        if (chosen) onViewChange(chosen as ProjectPageView);
      }}
      className="max-lg:w-full"
    >
      <ToggleGroupItem
        value="workflow"
        className="gap-1.5 max-lg:flex-1 max-lg:text-sm"
      >
        <WorkflowIcon aria-hidden="true" />
        Workflow
      </ToggleGroupItem>
      <ToggleGroupItem
        value="list"
        className="gap-1.5 max-lg:flex-1 max-lg:text-sm"
      >
        <ListIcon aria-hidden="true" />
        List
      </ToggleGroupItem>
    </ToggleGroup>
  );
}

/**
 * The steps' state and product filters: segments and a chip from lg, two equal selects
 * below, and the state's select in a column too narrow for its segments. The counts
 * follow the product filter. The states go once every step is done, and the products
 * when the project draws from one.
 */
export function StepFilterControls({
  steps,
  products,
  filters,
  onFiltersChange,
}: {
  steps: WorkflowStep[];
  products: WebProductRefView[];
  filters: StepFilters;
  onFiltersChange: (filters: StepFilters) => void;
}) {
  const counts = countsOf(
    filters.product
      ? steps.filter((step) => step.product === filters.product)
      : steps,
  );
  const total = totalSteps(counts);
  // done steps fold in their stages, so no filter lists them; the state in force stays
  // listed at zero, so the control still reads as set
  const states = unfinishedStates.filter(
    (state) => workflowStateCount(counts, state) > 0 || state === filters.state,
  );
  const setState = (state: UnfinishedState | null) =>
    onFiltersChange({ ...filters, state });
  return (
    <>
      {states.length > 0 && (
        <>
          <ToggleGroup
            variant="segmented"
            size="sm"
            aria-label="Filter by state"
            value={[filters.state ?? "all"]}
            onValueChange={(next) => {
              const [chosen] = next;
              if (chosen)
                setState(chosen === "all" ? null : (chosen as UnfinishedState));
            }}
            className="max-lg:hidden @max-lg:hidden @2xl:ml-auto"
          >
            <ToggleGroupItem value="all">{`All ${total}`}</ToggleGroupItem>
            {states.map((state) => (
              <ToggleGroupItem key={state} value={state}>
                {`${workflowStateLabel(state)} ${workflowStateCount(counts, state)}`}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <FilterSelect
            label="Filter by state"
            allLabel="All states"
            options={states.map((state) => ({
              value: state,
              label: workflowStateLabel(state),
              after: (
                <>
                  {" "}
                  <span className="ml-auto text-2xs text-muted-foreground">
                    {workflowStateCount(counts, state)}
                  </span>
                </>
              ),
            }))}
            value={filters.state}
            onChange={setState}
            className="min-w-0 flex-1 lg:@lg:hidden"
          />
        </>
      )}
      {products.length > 1 && (
        <ProductSelect
          products={products}
          icon={null}
          value={filters.product}
          onChange={(product) => onFiltersChange({ ...filters, product })}
          className={cn(
            "max-lg:min-w-0 max-lg:flex-1 lg:text-xs",
            states.length === 0 && "@2xl:ml-auto",
          )}
        />
      )}
    </>
  );
}

/** What a step waits on a person for: the one filled block among the rows. */
function WaitingAsk({ step }: { step: WorkflowStep }) {
  return (
    <div className="max-w-150 rounded-md bg-warning-muted px-2.5 py-1.75 text-xs wrap-anywhere">
      <p className="font-medium">{`Waiting on ${step.waitingOn}`}</p>
      {step.ask && <p className="mt-0.5 leading-normal">{step.ask}</p>}
    </div>
  );
}

/** When a parked step comes back, and why it can't go on before. */
function ParkedUntil({ step }: { step: WorkflowStep }) {
  if (step.parkedUntil === null) return null;
  return (
    <p className="max-w-150 text-xs leading-normal wrap-anywhere text-muted-foreground">
      <span className="font-medium text-foreground">
        {`Parked until ${formatUntil(step.parkedUntil, new Date())}`}
      </span>
      : {step.parkedReason}
    </p>
  );
}

/** The unfinished items a step waits for, each a link, then how many the viewer can't see. */
function Blockers({ step }: { step: WorkflowStep }) {
  const { blockedBy, hiddenBlockers } = step;
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-1.5 gap-y-1.25 text-xs text-muted-foreground max-lg:gap-y-0",
        // the links' tap height reaches over the lines above and below
        blockedBy.length > 0 && "max-lg:-mt-2",
        hiddenBlockers === 0 && "max-lg:-mb-2",
      )}
    >
      <span className="font-medium text-destructive">Blocked by</span>{" "}
      {blockedBy.map((blocker) => (
        <span
          key={blocker.key}
          className="flex max-w-full min-w-0 flex-wrap items-center gap-x-1.5"
        >
          {/* the link is 44px tall below lg around a chip the text's own size */}
          <AppLink
            href={paths.issue(blocker.key)}
            aria-label={`${blocker.key} ${blocker.title}`}
            className="group/blocker relative flex max-w-full min-w-0 items-center rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-lg:min-h-11 max-lg:min-w-11"
          >
            <span className="flex min-w-0 items-baseline gap-1 rounded-sm bg-muted px-1.5 py-0.5 text-2xs ring-1 ring-border ring-inset group-hover/blocker:bg-accent">
              <span className="shrink-0 font-mono text-foreground">
                {blocker.key}
              </span>
              <span className="max-w-60 truncate max-lg:hidden">
                {blocker.title}
              </span>
            </span>
          </AppLink>{" "}
          {/* an item in triage is no step yet, so `inProject` is false even in this project */}
          {blocker.status === "triage" ? (
            <span>in triage</span>
          ) : (
            !blocker.inProject && <span>outside this project</span>
          )}
        </span>
      ))}{" "}
      {hiddenBlockers > 0 && (
        <span>
          {blockedBy.length > 0 && "and "}
          {hiddenItemsText(hiddenBlockers)}
        </span>
      )}
    </div>
  );
}

// the first line's cells: as tall as one line of the title, so each centers on it
const lineCell = "flex h-lh min-w-0 items-center";

/**
 * One step. On a wide column a seven-part line, with the callout, blockers and order under
 * the title; on a narrow one the title and state, then those, then the key, owner and
 * estimate as one muted line.
 */
function StepRow({ step }: { step: WorkflowStep }) {
  const done = step.status === "done";
  const waiting = step.workflowState === "waiting_on" && step.waitingOn;
  const parked = step.parkedUntil !== null;
  const blocked = !done && step.blockedBy.length + step.hiddenBlockers > 0;
  const blockerKeys = new Set(step.blockedBy.map((b) => b.key));
  const after = step.dependsOn.filter((key) => !blockerKeys.has(key));
  return (
    <li className="relative grid grid-cols-[--spacing(3.5)_minmax(0,1fr)_auto] items-start gap-x-2 gap-y-1.25 border-b border-rule py-3 last:border-b-0 lg:px-2 lg:hover:bg-muted/50 lg:@2xl:grid-cols-[--spacing(5)_--spacing(4)_--spacing(19)_minmax(0,1fr)_--spacing(23)_--spacing(20)_--spacing(9.5)] lg:@2xl:gap-x-2.5 lg:@2xl:gap-y-1 lg:@2xl:py-2.25">
      <span className={cn(lineCell, "hidden lg:@2xl:flex")}>
        <span className="sr-only">Step </span>
        <KeyText>{step.step}</KeyText>
      </span>
      <span className={lineCell}>
        <WorkflowStateIcon state={step.workflowState} />
      </span>
      <RowLink
        href={paths.issue(step.key)}
        label={`${step.key} ${step.title}`}
        className={cn(
          "min-w-0 wrap-anywhere lg:@2xl:col-start-4 lg:@2xl:row-start-1",
          !done && "font-medium",
        )}
      >
        {step.title}
      </RowLink>
      <span className={cn(lineCell, "lg:@2xl:col-start-5 lg:@2xl:row-start-1")}>
        <WorkflowStateWord state={step.workflowState} />
      </span>
      {(waiting || parked || blocked) && (
        <div className="col-span-2 col-start-2 flex min-w-0 flex-col gap-1.25 lg:@2xl:col-span-1 lg:@2xl:col-start-4 lg:@2xl:gap-1">
          {waiting && <WaitingAsk step={step} />}
          {parked && <ParkedUntil step={step} />}
          {blocked && <Blockers step={step} />}
        </div>
      )}
      <div className="col-span-2 col-start-2 flex min-w-0 flex-wrap gap-x-2 gap-y-1 text-muted-foreground lg:@2xl:contents">
        <span
          className={cn(lineCell, "lg:@2xl:col-start-3 lg:@2xl:row-start-1")}
        >
          <KeyText className="font-normal">{step.key}</KeyText>
        </span>{" "}
        {step.assignee && (
          <span
            className={cn(
              lineCell,
              "gap-1.5 text-foreground max-lg:text-muted-foreground lg:@2xl:col-start-6 lg:@2xl:row-start-1",
            )}
          >
            <ActorAvatar
              actor={step.assignee}
              size="xs"
              className="hidden lg:@2xl:grid"
            />{" "}
            <span className="min-w-0 truncate text-xs">
              {step.assignee.name}
            </span>
          </span>
        )}{" "}
        {step.estimate !== null && (
          <span
            className={cn(
              lineCell,
              "lg:@2xl:col-start-7 lg:@2xl:row-start-1 lg:@2xl:justify-end",
            )}
          >
            <span className="text-xs">{`${step.estimate} h`}</span>
          </span>
        )}{" "}
        {after.length + step.blocks.length > 0 && (
          <div className="contents text-xs lg:@2xl:col-start-4 lg:@2xl:flex lg:@2xl:flex-wrap lg:@2xl:gap-x-2.5 lg:@2xl:gap-y-1">
            {after.length > 0 && (
              <span className="flex min-h-lh items-center text-xs max-lg:hidden">
                {`After ${after.join(", ")}`}
              </span>
            )}{" "}
            {step.blocks.length > 0 && (
              <span className="flex min-h-lh items-center text-xs">
                {`Unlocks ${step.blocks.join(", ")}`}
              </span>
            )}
          </div>
        )}
      </div>
    </li>
  );
}

function StepRows({
  steps,
  className,
}: {
  steps: WorkflowStep[];
  className?: string;
}) {
  return (
    <ul className={className}>
      {steps.map((step) => (
        <StepRow key={step.key} step={step} />
      ))}
    </ul>
  );
}

function Fold({
  open,
  onToggle,
  children,
  className,
}: {
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
  className?: string;
}) {
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className={cn(
        "group/fold flex items-center rounded-md text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-lg:min-h-11 lg:px-2",
        className,
      )}
    >
      {children}
      <Chevron aria-hidden="true" className="ml-1.5 size-3" />
    </button>
  );
}

/** Finished stages next to each other, folded to one line that opens their rows. */
function FinishedStages({
  first,
  last,
  steps,
}: {
  first: number;
  last: number;
  steps: WorkflowStep[];
}) {
  const [open, setOpen] = useState(false);
  return (
    <section>
      <h2>
        <Fold
          open={open}
          onToggle={() => setOpen(!open)}
          className="lg:min-h-6"
        >
          <span className="flex items-baseline gap-2.5">
            <span className="text-sm font-semibold text-foreground">
              {first === last ? `Stage ${first}` : `Stages ${first} to ${last}`}
            </span>{" "}
            <span className="font-normal">{stepsDone(steps.length)}</span>
          </span>
        </Fold>
      </h2>
      {open && <StepRows steps={steps} />}
    </section>
  );
}

/** A stage with its rows shown; `foldDone` folds its done steps under the others. */
function OpenStage({
  stage,
  size,
  steps,
  foldDone,
}: {
  stage: number;
  /** Every step in the stage, whatever the filters leave of them. */
  size: number;
  steps: WorkflowStep[];
  foldDone: boolean;
}) {
  const headingId = useId();
  const [open, setOpen] = useState(false);
  const done = foldDone ? steps.filter((step) => step.status === "done") : [];
  const listed = foldDone
    ? steps.filter((step) => step.status !== "done")
    : steps;
  return (
    <section aria-labelledby={headingId}>
      <div className="flex items-baseline gap-2.5 pb-1.5 lg:px-2">
        <h2 id={headingId} className="font-semibold">
          {`Stage ${stage}`}
        </h2>{" "}
        <span className="text-xs text-muted-foreground">
          {size === 1 ? "1 step" : `${size} parallel steps`}
        </span>
      </div>
      {listed.length > 0 && (
        <StepRows
          steps={listed}
          className={cn(done.length > 0 && "border-b border-rule")}
        />
      )}
      {done.length > 0 && (
        <>
          <Fold open={open} onToggle={() => setOpen(!open)} className="lg:py-2">
            {stepsDone(done.length)}
          </Fold>
          {open && <StepRows steps={done} />}
        </>
      )}
    </section>
  );
}

type Stage = {
  stage: number;
  steps: WorkflowStep[];
  finished: boolean;
};

/** The steps by stage, in the server's order. */
function stagesOf(steps: WorkflowStep[]): Stage[] {
  const stages = new Map<number, WorkflowStep[]>();
  for (const step of steps) {
    const stage = stages.get(step.stage);
    if (stage) stage.push(step);
    else stages.set(step.stage, [step]);
  }
  return [...stages].map(([stage, inStage]) => ({
    stage,
    steps: inStage,
    finished: inStage.every((step) => step.status === "done"),
  }));
}

/**
 * The project's steps by stage under the filters. While any step is unfinished, finished
 * stages fold, neighbors into one line, and an open stage folds its done steps. A state
 * filter lists its matches alone; with every step done nothing folds.
 */
export function ProjectWorkflow({
  steps,
  filters,
  onClearFilters,
  className,
}: {
  steps: WorkflowStep[];
  filters: StepFilters;
  onClearFilters: () => void;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const folds =
    filters.state === null && steps.some((step) => step.status !== "done");
  const sections: ReactNode[] = [];
  let run: Stage[] = [];
  const endRun = () => {
    const [first] = run;
    const last = run.at(-1);
    if (first && last) {
      sections.push(
        <FinishedStages
          key={first.stage}
          first={first.stage}
          last={last.stage}
          steps={run.flatMap((stage) => stage.steps)}
        />,
      );
    }
    run = [];
  };
  for (const stage of stagesOf(steps)) {
    const shown = stage.steps.filter(
      (step) =>
        (!filters.product || step.product === filters.product) &&
        (!filters.state || step.workflowState === filters.state),
    );
    if (shown.length === 0) {
      // an open stage a filter empties still parts the finished ones around it
      if (!stage.finished) endRun();
      continue;
    }
    if (folds && stage.finished) {
      run.push({ ...stage, steps: shown });
      continue;
    }
    endRun();
    sections.push(
      <OpenStage
        key={stage.stage}
        stage={stage.stage}
        size={stage.steps.length}
        steps={shown}
        foldDone={folds}
      />,
    );
  }
  endRun();
  return (
    // focusable from script: Clear filters unmounts as the steps come back
    <div
      ref={ref}
      tabIndex={-1}
      className={cn("flex flex-col gap-6 outline-none", className)}
    >
      {sections.length > 0 ? (
        sections
      ) : (
        <EmptyState
          icon={SearchIcon}
          title="Nothing matches these filters"
          description="Try other filters, or clear them to see every step."
          action={
            <Button
              variant="outline"
              size="sm"
              className="max-lg:px-3.5"
              onClick={() => {
                ref.current?.focus();
                onClearFilters();
              }}
            >
              Clear filters
            </Button>
          }
        />
      )}
    </div>
  );
}
