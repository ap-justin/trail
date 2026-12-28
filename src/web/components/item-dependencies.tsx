import { LockIcon } from "lucide-react";
import { type ReactNode, useId } from "react";
import { RowLink } from "@/components/app-link";
import { StatusIcon, StatusWord } from "@/components/status";
import { KeyText } from "@/components/text";
import {
  hiddenItemsText,
  WorkflowStateIcon,
  WorkflowStateWord,
} from "@/components/workflow-state";
import type { WebItemView } from "@/lib/api-types";
import { paths } from "@/lib/paths";
import { cn } from "@/lib/utils";

type Dependency = WebItemView["blocks"][number];

function Group({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <h3 id={id} className="text-xs font-medium text-muted-foreground">
        {label}
      </h3>
      <ul>{children}</ul>
    </section>
  );
}

const row = "py-2.5 lg:py-1.5";

/** One item: its key before the title from lg, on a line of its own under it below. */
function DependencyRow({
  item,
  icon,
  word,
  titleClassName,
}: {
  item: Dependency;
  icon: ReactNode;
  word: ReactNode;
  titleClassName?: string;
}) {
  return (
    <li
      className={cn(
        row,
        "relative grid grid-cols-[--spacing(3.5)_minmax(0,1fr)_auto] items-start gap-x-2 gap-y-1 lg:grid-cols-[--spacing(3.5)_minmax(--spacing(14.5),auto)_minmax(0,1fr)_auto] lg:-mx-2 lg:gap-x-2.5 lg:rounded-md lg:px-2 lg:hover:bg-muted/50",
      )}
    >
      <span className="flex h-lh items-center">{icon}</span>
      <RowLink
        href={paths.issue(item.key)}
        label={`${item.key} ${item.title}`}
        className={cn(
          "min-w-0 wrap-anywhere lg:col-start-3 lg:row-start-1",
          titleClassName,
        )}
      >
        {item.title}
      </RowLink>{" "}
      <span className="flex h-lh items-center lg:col-start-4 lg:row-start-1">
        {word}
      </span>{" "}
      <span className="col-start-2 flex h-lh items-center lg:row-start-1">
        <KeyText className="font-normal">{item.key}</KeyText>
      </span>
    </li>
  );
}

/** An item this one depends on, by its status: what it needs is for that to be done. */
function PrerequisiteRow({
  item,
  titleClassName,
}: {
  item: Dependency;
  titleClassName: string;
}) {
  return (
    <DependencyRow
      item={item}
      icon={<StatusIcon status={item.status} />}
      word={<StatusWord status={item.status} />}
      titleClassName={titleClassName}
    />
  );
}

/**
 * What the item waits for and what waits for it: the prerequisites blocking it, those that
 * are not, and the items it unlocks. A finished or canceled item is blocked by nothing, so
 * all its prerequisites come under After. Nothing at all without a dependency.
 */
export function ItemDependencies({
  item,
  className,
}: {
  item: WebItemView;
  className?: string;
}) {
  const headingId = useId();
  const { dependsOn, blocks, hiddenBlockers } = item;
  if (dependsOn.length + blocks.length + hiddenBlockers === 0) return null;
  const ended = item.status === "done" || item.status === "canceled";
  const blockedBy = ended ? [] : item.blockedBy;
  const hidden = ended ? 0 : hiddenBlockers;
  const blockerKeys = new Set(blockedBy.map((blocker) => blocker.key));
  const after = dependsOn.filter((other) => !blockerKeys.has(other.key));
  if (blockedBy.length + hidden + after.length + blocks.length === 0)
    return null;
  return (
    <section aria-labelledby={headingId} className={className}>
      <h2 id={headingId} className="mb-1.5 text-base font-semibold">
        Dependencies
      </h2>
      <div className="flex flex-col gap-6 lg:gap-3.5">
        {blockedBy.length + hidden > 0 && (
          <Group label="Blocked by">
            {blockedBy.map((blocker) => (
              <PrerequisiteRow
                key={blocker.key}
                item={blocker}
                titleClassName="font-medium"
              />
            ))}
            {hidden > 0 && (
              <li
                className={cn(
                  row,
                  "flex items-center gap-2 text-muted-foreground lg:gap-2.5",
                )}
              >
                <LockIcon aria-hidden="true" className="size-3.5 shrink-0" />
                {hiddenItemsText(hidden)}
              </li>
            )}
          </Group>
        )}
        {after.length > 0 && (
          <Group label="After">
            {after.map((other) => (
              <PrerequisiteRow
                key={other.key}
                item={other}
                titleClassName="text-muted-foreground"
              />
            ))}
          </Group>
        )}
        {blocks.length > 0 && (
          <Group label="Unlocks">
            {blocks.map((other) => (
              <DependencyRow
                key={other.key}
                item={other}
                icon={<WorkflowStateIcon state={other.workflowState} />}
                word={<WorkflowStateWord state={other.workflowState} />}
              />
            ))}
          </Group>
        )}
      </div>
    </section>
  );
}
