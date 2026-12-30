import { PackageIcon, WorkflowIcon } from "lucide-react";
import { type ReactNode, useId, useRef } from "react";
import { ActorAvatar, BotTitle } from "@/components/actor";
import { AppLink, textLinkFocus, textLinkTap } from "@/components/app-link";
import { BurnUp } from "@/components/burn-up";
import { ProductSelect, WaitingOnSelect } from "@/components/filter-select";
import {
  byNeed,
  FilterEmpty,
  ItemFilterBar,
  type ItemFilters,
  type ItemGroup,
  ItemRows,
  ItemTable,
  matchesFilters,
  showAllFilters,
  statusTabValue,
} from "@/components/item-list";
import { type NotesRead, NotesSection } from "@/components/notes";
import { ByProduct, ProgressSummary } from "@/components/progress";
import {
  type ProjectPageView,
  ProjectViewToggle,
  ProjectWorkflow,
  StepFilterControls,
  type StepFilters,
} from "@/components/project-workflow";
import {
  EmptyState,
  ErrorState,
  ItemListError,
  ListSkeleton,
} from "@/components/states";
import {
  AsideHeading,
  PastStatusUpdates,
  TargetDate,
} from "@/components/status-updates";
import { KeyPill } from "@/components/text";
import { buttonVariants } from "@/components/ui/button";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import type { UnfinishedState } from "@/components/workflow-state";
import type {
  WebItemCountsView,
  WebProjectDetailView,
  WebProjectItemsView,
  WebStatusUpdatePageView,
  WebWaitingOnOptionView,
} from "@/lib/api-types";
import { statusFilterOf } from "@/lib/item-status";
import type { Loadable } from "@/lib/loadable";
import { paths } from "@/lib/paths";
import { useMinuteClock } from "@/lib/use-minute-clock";
import { cn } from "@/lib/utils";

/** The type toggle and status tab, plus one product's key or null for all. */
export type ProjectItemFilters = ItemFilters & { product: string | null };

export const NO_PROJECT_FILTERS: ProjectItemFilters = {
  type: null,
  status: null,
  product: null,
};

export type ProjectViewProps = {
  project: Loadable<WebProjectDetailView>;
  /** The steps by stage, or the project's items as a filtered list. */
  view: ProjectPageView;
  onViewChange: (view: ProjectPageView) => void;
  /** The Workflow view's state filter; its product filter is `filters.product`. */
  stepState: UnfinishedState | null;
  onStepFiltersChange: (filters: StepFilters) => void;
  /** The groups under `filters`; `counts` follow the product filter alone. */
  items: Loadable<WebProjectItemsView>;
  /**
   * The tab counts under the product filter, held while the next tab's list loads; null
   * before any. A ready `items` draws its own.
   */
  counts: WebItemCountsView | null;
  /** The current notes under the product filter, for the Notes section under the list. */
  notes: Loadable<NotesRead>;
  /** The last note counts under the product filter, held while the next list loads; null before any. */
  noteCounts: WebItemCountsView["notes"] | null;
  /** Newest first. */
  statusUpdates: Loadable<WebStatusUpdatePageView>;
  filters: ProjectItemFilters;
  onFiltersChange: (filters: ProjectItemFilters) => void;
  /** The waiting-on filter: a person's name as the URL has it, or null for anyone. */
  waitingOn: string | null;
  /** Whom the project's items wait on, for the filter's menu; null while the list loads. */
  waitingOnOptions: WebWaitingOnOptionView[] | null;
  onWaitingOnChange: (name: string | null) => void;
  onRetryProject: () => void;
  onRetryItems: () => void;
  onRetryNotes: () => void;
  onRetryStatusUpdates: () => void;
  /** Under the list. */
  footer?: ReactNode;
  /** The clock relative times are read against; ticks each minute when omitted. */
  now?: Date;
};

/**
 * The shell heading on a project page: `Projects / Human UI launch` at 1440; below, the
 * Projects link over the name at 20px.
 */
export function ProjectHeading({ project }: { project: { name: string } }) {
  return (
    <span className="flex min-w-0 items-center gap-2 max-lg:flex-col max-lg:items-start max-lg:gap-1.5">
      <span className="flex items-center gap-2 text-sm font-normal text-muted-foreground">
        <AppLink
          href={paths.projects}
          className={cn(textLinkFocus, textLinkTap, "hover:text-foreground")}
        >
          Projects
        </AppLink>
        <span aria-hidden="true" className="max-lg:hidden">
          /
        </span>
      </span>
      <span className="max-lg:text-xl max-lg:leading-tight max-lg:font-semibold lg:truncate">
        {project.name}
      </span>
    </span>
  );
}

const HIDDEN_FROM_FIGURES =
  "The numbers and graphs here cover only the products you can see.";

/**
 * Lead, Target and Products as a ledger. `aside` (1280px and up): a 68px label column, the
 * lead's title under the name, each product's name and key. `inline` (below): Lead alone in
 * a 36px row on an 80px column, the title in line. With items in scope the target is the
 * progress summary's; with none it is a row here, and `inline` adds the products' keys,
 * which no step or group names.
 */
function ProjectDetails({
  project,
  layout,
  now,
}: {
  project: WebProjectDetailView;
  layout: "aside" | "inline";
  now: Date;
}) {
  const aside = layout === "aside";
  const label = "text-muted-foreground";
  const unstarted = project.progress.itemsInScope === 0;
  return (
    <dl
      className={cn(
        "grid gap-x-2",
        aside
          ? "grid-cols-[--spacing(17)_minmax(0,1fr)] items-start gap-y-2.5 pt-2.5"
          : "auto-rows-[minmax(--spacing(9),auto)] grid-cols-[--spacing(20)_minmax(0,1fr)] items-center",
      )}
    >
      <dt className={label}>Lead</dt>
      <dd className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <ActorAvatar actor={project.lead} size="xs" />
        <span className="min-w-0 truncate">{project.lead.name}</span>{" "}
        <span className={cn(aside && "order-last w-full pl-6.5")}>
          <BotTitle actor={project.lead} />
        </span>
      </dd>
      {unstarted && project.targetDate && (
        <>
          <dt className={label}>Target</dt>
          <dd>
            <TargetDate date={project.targetDate} now={now} />
          </dd>
        </>
      )}
      {aside && (
        <>
          <dt className={label}>Products</dt>
          <dd className="flex flex-col gap-1.5">
            {project.products.map((product) => (
              <span
                key={product.key}
                className="flex min-w-0 items-center gap-2"
              >
                <span className="truncate">{product.name}</span>{" "}
                <KeyPill>{product.key}</KeyPill>
              </span>
            ))}
          </dd>
        </>
      )}
      {!aside && unstarted && (
        <>
          <dt className={label}>Products</dt>
          <dd className="flex flex-wrap items-center gap-2">
            {project.products.map((product) => (
              <KeyPill key={product.key}>{product.key}</KeyPill>
            ))}
          </dd>
        </>
      )}
    </dl>
  );
}

/** The groups' rows under the filters; a group left with none is not drawn. */
function visibleGroups(
  items: WebProjectItemsView,
  filters: ProjectItemFilters,
): ItemGroup[] {
  return items.groups
    .filter((g) => !filters.product || g.product.key === filters.product)
    .map((g) => ({
      ...g,
      items: byNeed(g.items.filter((item) => matchesFilters(item, filters))),
    }))
    .filter((g) => g.items.length > 0);
}

function ItemsBody({
  items,
  filters,
  onFiltersChange,
  waitingOn,
  onWaitingOnChange,
  onRetryItems,
  focusList,
  now,
}: {
  items: Loadable<WebProjectItemsView>;
  filters: ProjectItemFilters;
  onFiltersChange: (filters: ProjectItemFilters) => void;
  waitingOn: string | null;
  onWaitingOnChange: (name: string | null) => void;
  onRetryItems: () => void;
  /** The Show all and Try again buttons unmount as the list reloads; focus waits on the list. */
  focusList: () => void;
  now: Date;
}) {
  if (items.status === "loading")
    return <ListSkeleton className="px-4 lg:px-2" />;
  if (items.status === "error")
    return (
      <ItemListError
        onRetry={() => {
          focusList();
          onRetryItems();
        }}
      />
    );
  const groups = visibleGroups(items.data, filters);
  // no filter to clear: the project's only items are its notes, under the list
  const unfiltered =
    !filters.type && !filters.status && !filters.product && waitingOn === null;
  if (groups.length === 0 && unfiltered) return <NoWork />;
  if (groups.length === 0) {
    return (
      <FilterEmpty
        filters={filters}
        waitingOn={waitingOn}
        onShowAll={() => {
          focusList();
          // the name first: under it alone, the tabs' counts say what else is there
          if (waitingOn !== null) onWaitingOnChange(null);
          else onFiltersChange(showAllFilters(filters, NO_PROJECT_FILTERS));
        }}
      />
    );
  }
  return (
    <>
      <ItemTable groups={groups} type={filters.type} labels={false} now={now} />
      <ItemRows groups={groups} type={filters.type} now={now} />
    </>
  );
}

function NoItems() {
  return (
    <EmptyState
      icon={PackageIcon}
      title="No items in this project yet"
      description="Bots add issues and todos to a project. They show up here, grouped by product."
    />
  );
}

function NoWork() {
  return (
    <EmptyState
      icon={PackageIcon}
      title="No issues or todos in this project yet"
      description="They show up here, grouped by product, once bots add them."
    />
  );
}

/** No steps yet: what waits in triage, one press away in the list, or the list itself. */
function NoSteps({ project }: { project: WebProjectDetailView }) {
  const triage = project.progress.itemsTriage;
  const list = `${paths.project(project.slug)}?view=list`;
  return (
    <EmptyState
      icon={WorkflowIcon}
      title="No workflow steps yet"
      description={
        triage > 0
          ? "Items appear here as steps once a bot accepts them from triage."
          : "Items appear here as steps once bots add them to this project."
      }
      action={
        <AppLink
          // with nothing in scope, every open item is one in triage
          href={triage > 0 ? `${list}&status=open` : list}
          className={cn(
            buttonVariants({ variant: "outline", size: "sm" }),
            "max-lg:px-3.5",
          )}
        >
          {triage > 0 ? `View ${triage} in triage` : "View list"}
        </AppLink>
      }
    />
  );
}

/** Progress over time beside By product on a wide column (a 520px chart, By product in the rest); stacked on a narrow one. */
function ProgressCharts({
  project,
  now,
}: {
  project: WebProjectDetailView;
  now: Date;
}) {
  return (
    <div className="@container px-4 pt-2 pb-4 lg:px-2">
      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 @3xl:grid-cols-[--spacing(130)_minmax(0,1fr)]">
        <BurnUp history={project.history} now={now} />
        <ByProduct products={project.progress.byProduct} />
      </div>
    </div>
  );
}

/** The project's items grouped by product under their filters, its charts over them and its notes under them. */
function ProjectList(props: ProjectBodyProps) {
  const { project, items, filters, onFiltersChange, now } = props;
  const listRef = useRef<HTMLDivElement>(null);
  // no items at all leaves nothing to filter; none under a product filter is a filter
  // result, and notes alone keep the filters that list them
  const empty =
    items.status === "ready" &&
    items.data.counts.all.all === 0 &&
    items.data.counts.notes.current + items.data.counts.notes.archived === 0 &&
    filters.product === null;
  const counts = items.status === "ready" ? items.data.counts : props.counts;
  const productSelect = (fieldLabel?: string) => (
    <ProductSelect
      products={project.products}
      fieldLabel={fieldLabel}
      value={filters.product}
      onChange={(product) => onFiltersChange({ ...filters, product })}
    />
  );
  // with nobody waited on there is nothing to pick
  const waitingFilter =
    props.waitingOn !== null || (props.waitingOnOptions?.length ?? 0) > 0;
  const waitingSelect = (fieldLabel?: string) => (
    <WaitingOnSelect
      options={props.waitingOnOptions ?? []}
      value={props.waitingOn}
      onChange={props.onWaitingOnChange}
      fieldLabel={fieldLabel}
    />
  );

  return (
    <>
      {project.progress.itemsInScope > 0 && (
        <ProgressCharts project={project} now={now} />
      )}
      {empty ? (
        <NoItems />
      ) : (
        <Tabs
          value={statusTabValue(filters)}
          onValueChange={(value) => {
            const status = statusFilterOf(String(value));
            if (status !== filters.status)
              onFiltersChange({ ...filters, status });
          }}
          className="gap-1"
        >
          <ItemFilterBar
            filters={filters}
            // they count every item, not those waiting on the name
            counts={props.waitingOn === null ? counts : null}
            onFiltersChange={(next) => onFiltersChange({ ...filters, ...next })}
            select={
              <>
                {productSelect()}
                {waitingFilter && waitingSelect()}
              </>
            }
            sheet={{
              select: (
                <>
                  {productSelect("Product")}
                  {waitingFilter && waitingSelect("Waiting on")}
                </>
              ),
              activeCount: [filters.product, props.waitingOn].filter(
                (filter) => filter !== null,
              ).length,
            }}
          />
          {/* one panel, keyed to whichever tab is current, so the list is that tab's panel */}
          <TabsContent
            ref={listRef}
            value={statusTabValue(filters)}
            tabIndex={-1}
            className="outline-none"
          >
            <ItemsBody
              items={items}
              filters={filters}
              onFiltersChange={onFiltersChange}
              waitingOn={props.waitingOn}
              onWaitingOnChange={props.onWaitingOnChange}
              onRetryItems={props.onRetryItems}
              focusList={() => listRef.current?.focus()}
              now={now}
            />
          </TabsContent>
        </Tabs>
      )}
      {props.footer}
      {/* notes never wait, so a waiting-on filter has none to show */}
      {filters.type !== "note" && props.waitingOn === null && (
        <NotesSection
          notes={props.notes}
          counts={props.noteCounts}
          // a project's notes run A to Z by product, newest first within one
          order={filters.product === null ? "first" : "newest"}
          onShowArchived={() => {
            listRef.current?.focus();
            onFiltersChange({ ...filters, type: "note", status: "archived" });
          }}
          onRetry={props.onRetryNotes}
          now={now}
          className="mt-6"
        />
      )}
    </>
  );
}

type ProjectBodyProps = Omit<ProjectViewProps, "project" | "onRetryProject"> & {
  project: WebProjectDetailView;
  now: Date;
};

function ProjectBody(props: ProjectBodyProps) {
  const { project, view, filters, now } = props;
  const detailsHeading = useId();
  const { steps, counts } = project.workflow;
  const inScope = project.progress.itemsInScope;
  // with every step done there is no state left to filter to
  const stepFilters = {
    state: counts.done < inScope ? props.stepState : null,
    product: filters.product,
  };
  return (
    <div className="flex flex-col lg:gap-9 xl:flex-row lg:px-6 lg:pt-6 lg:pb-7">
      <div className="@container flex min-w-0 flex-1 flex-col">
        <div className="flex flex-col px-4 pt-2 lg:px-2 lg:pt-0">
          <p className="text-xs text-muted-foreground max-lg:sr-only">Goal</p>
          <p className="max-w-160 max-lg:text-muted-foreground">
            {project.goal}
          </p>
          {inScope > 0 && (
            <ProgressSummary
              progress={project.progress}
              counts={counts}
              note={project.hiddenProducts ? HIDDEN_FROM_FIGURES : null}
              now={now}
              className="mt-4 lg:mt-4.5"
            />
          )}
          {inScope === 0 && project.hiddenProducts && (
            <p className="mt-2 text-xs text-muted-foreground">
              Items from products you can't see are not shown.
            </p>
          )}
          <div className="mt-3 xl:hidden">
            <ProjectDetails project={project} layout="inline" now={now} />
          </div>
        </div>
        {/* the list keeps the way back to the workflow, even with no steps in it */}
        {(inScope > 0 || view === "list") && (
          <div className="flex flex-wrap items-center gap-2.5 px-4 pt-4 pb-2 lg:px-2 lg:pt-6">
            <ProjectViewToggle view={view} onViewChange={props.onViewChange} />
            {view === "workflow" && (
              <StepFilterControls
                steps={steps}
                products={project.products}
                filters={stepFilters}
                onFiltersChange={props.onStepFiltersChange}
              />
            )}
          </div>
        )}
        {view === "list" ? (
          <ProjectList {...props} />
        ) : inScope === 0 ? (
          <NoSteps project={project} />
        ) : (
          <ProjectWorkflow
            steps={steps}
            filters={stepFilters}
            onClearFilters={() =>
              props.onStepFiltersChange({ state: null, product: null })
            }
            className="px-4 pt-4 lg:px-0"
          />
        )}
      </div>
      <aside className="flex flex-col gap-6 max-lg:pt-5 max-lg:pb-6 lg:max-xl:px-2 xl:w-67 xl:shrink-0">
        <section aria-labelledby={detailsHeading} className="max-xl:hidden">
          <AsideHeading id={detailsHeading}>Details</AsideHeading>
          <ProjectDetails project={project} layout="aside" now={now} />
        </section>
        <PastStatusUpdates
          updates={props.statusUpdates}
          onRetry={props.onRetryStatusUpdates}
        />
      </aside>
    </div>
  );
}

/**
 * A project: its goal and progress, then its steps by stage or its items as a list grouped
 * by product, beside Details and the past status updates. Below 1280px the steps or list
 * need the width: Details sits above them and the status updates under them. Only the
 * viewer's products ever show; when the project has others, one line says the figures cover
 * only those, never which are missing.
 */
export function ProjectView({
  project,
  onRetryProject,
  now: fixedNow,
  ...props
}: ProjectViewProps) {
  const now = useMinuteClock(fixedNow);
  if (project.status === "loading")
    return <ListSkeleton className="px-4 lg:px-8 lg:pt-6" />;
  if (project.status === "error") {
    return (
      <ErrorState
        title="Couldn't load this project"
        description="Check your connection, then try again."
        onRetry={onRetryProject}
      />
    );
  }
  return <ProjectBody {...props} project={project.data} now={now} />;
}
