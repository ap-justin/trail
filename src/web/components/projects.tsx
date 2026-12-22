import { FolderIcon } from "lucide-react";
import { Fragment } from "react";
import { ActorAvatar } from "@/components/actor";
import { RowLink } from "@/components/app-link";
import { StackedBar } from "@/components/progress";
import { EmptyState, ListSkeleton, ProjectsError } from "@/components/states";
import { Age, TargetDate } from "@/components/status-updates";
import { KeyPill } from "@/components/text";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { WorkflowCounts } from "@/components/workflow-state";
import type { WebProjectView } from "@/lib/api-types";
import { paths } from "@/lib/paths";
import { useMinuteClock } from "@/lib/use-minute-clock";
import { cn } from "@/lib/utils";

export type ProjectsViewProps = {
  status: "loading" | "error" | "ready";
  /** The projects drawing from a product the viewer can see, newest first. */
  projects: WebProjectView[];
  onRetry: () => void;
  /** The clock relative times are read against; ticks each minute when omitted. */
  now?: Date;
};

const KEYS_SHOWN = 3;

/** The viewer's products in the project, each key a pill, then how many more. */
function ProductKeys({ project }: { project: WebProjectView }) {
  const more = project.products.slice(KEYS_SHOWN);
  return (
    <span className="flex flex-wrap items-center gap-1">
      {project.products.slice(0, KEYS_SHOWN).map((product) => (
        <Fragment key={product.key}>
          <KeyPill>{product.key}</KeyPill>{" "}
        </Fragment>
      ))}
      {more.length > 0 && (
        <span
          title={more.map((product) => product.key).join(", ")}
          className="text-xs text-muted-foreground"
        >
          {`+${more.length}`}
          <span className="sr-only"> more</span>
        </span>
      )}
    </span>
  );
}

function ProjectName({ project }: { project: WebProjectView }) {
  return (
    <RowLink
      href={paths.project(project.slug)}
      className="block min-w-0 truncate font-semibold"
    >
      {project.name}
    </RowLink>
  );
}

// 16px between columns, 12px at the row's ends
const head = "h-10 px-2 first:pl-3 last:pr-3";
const cell = "px-2 first:pl-3 last:pr-3";

function ProjectsTable({
  projects,
  now,
}: {
  projects: WebProjectView[];
  now: Date;
}) {
  return (
    <Table className="table-fixed max-xl:hidden">
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead className={cn(head, "w-72.5")}>Project</TableHead>
          <TableHead className={cn(head, "w-36.5")}>Products</TableHead>
          <TableHead className={cn(head, "w-22")}>Lead</TableHead>
          <TableHead className={cn(head, "w-24.5")}>Target</TableHead>
          <TableHead className={head}>Workflow</TableHead>
          <TableHead className={cn(head, "w-32")}>Progress</TableHead>
          <TableHead className={cn(head, "w-17.5 text-right")}>
            Updated
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {projects.map((project) => (
          <TableRow
            key={project.slug}
            data-project-slug={project.slug}
            className="relative h-17"
          >
            <TableCell className={cell}>
              <ProjectName project={project} />
              <p className="truncate text-muted-foreground">{project.goal}</p>
            </TableCell>
            <TableCell className={cn(cell, "whitespace-normal")}>
              <ProductKeys project={project} />
            </TableCell>
            <TableCell className={cell}>
              <span className="flex min-w-0 items-center gap-1.5">
                <ActorAvatar actor={project.lead} size="xs" />
                <span className="truncate">{project.lead.name}</span>
              </span>
            </TableCell>
            {/* a date in another year carries it and is wider than its column: the year wraps under */}
            <TableCell className={cn(cell, "whitespace-normal")}>
              {project.targetDate ? (
                <TargetDate date={project.targetDate} now={now} />
              ) : (
                <span className="text-muted-foreground">None</span>
              )}
            </TableCell>
            <TableCell className={cn(cell, "whitespace-normal")}>
              <WorkflowCounts
                counts={project.workflowCounts}
                triage={project.triageCount}
              />
            </TableCell>
            <TableCell className={cell}>
              {project.itemsInScope > 0 && (
                <>
                  <p>{`${project.itemsDone} of ${project.itemsInScope}`}</p>
                  <StackedBar
                    counts={project.workflowCounts}
                    className="mt-1.5 h-1.5"
                  />
                </>
              )}
            </TableCell>
            <TableCell className={cn(cell, "text-right text-muted-foreground")}>
              <Age iso={project.updatedAt} now={now} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function ProjectCards({
  projects,
  now,
}: {
  projects: WebProjectView[];
  now: Date;
}) {
  return (
    <ul className="xl:hidden">
      {projects.map((project) => (
        <li
          key={project.slug}
          data-project-slug={project.slug}
          className="relative flex flex-col gap-2 border-b border-rule px-4 py-3.5"
        >
          <div className="flex flex-col gap-0.5">
            <div className="flex items-start justify-between gap-2">
              <ProjectName project={project} />
              <span className="shrink-0 text-xs leading-5 text-muted-foreground">
                <Age iso={project.updatedAt} now={now} />
              </span>
            </div>
            <p className="text-muted-foreground">{project.goal}</p>
          </div>
          <WorkflowCounts
            counts={project.workflowCounts}
            triage={project.triageCount}
            className="gap-x-3 gap-y-1.25"
          />
          {project.itemsInScope > 0 && (
            <div className="flex flex-col gap-1.5">
              <StackedBar counts={project.workflowCounts} className="h-1.5" />
              <p className="text-xs text-muted-foreground">
                {`${project.itemsDone} of ${project.itemsInScope} items done`}
              </p>
            </div>
          )}
          <p className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
            <ProductKeys project={project} />{" "}
            <span>
              <span className="sr-only">Lead </span>
              {project.lead.name}
            </span>{" "}
            {project.targetDate && (
              <span>
                Target <TargetDate date={project.targetDate} now={now} />
              </span>
            )}
          </p>
        </li>
      ))}
    </ul>
  );
}

/**
 * The projects the viewer can see a product of: a table at 1280px and up, a card each
 * below, where the Workflow column would have no room. Progress counts the viewer's products only.
 */
export function ProjectsView(props: ProjectsViewProps) {
  const now = useMinuteClock(props.now);
  if (props.status === "loading")
    return <ListSkeleton className="px-4 lg:px-6" />;
  if (props.status === "error")
    return <ProjectsError onRetry={props.onRetry} />;
  if (props.projects.length === 0) {
    return (
      <EmptyState
        icon={FolderIcon}
        title="No projects yet"
        description="Projects that bots create show up here."
      />
    );
  }
  return (
    <div className="flex flex-col max-lg:pt-3 lg:px-6 lg:py-2">
      <ProjectsTable projects={props.projects} now={now} />
      <ProjectCards projects={props.projects} now={now} />
    </div>
  );
}
