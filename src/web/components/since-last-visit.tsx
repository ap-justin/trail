import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { focusIsLost } from "@/components/answer-ask";
import { RowLink } from "@/components/app-link";
import { GroupHeading } from "@/components/item-list";
import { ShowMore } from "@/components/show-more";
import { StatusIcon } from "@/components/status";
import { KeyText } from "@/components/text";
import { Button } from "@/components/ui/button";
import type {
  WebSinceLastVisitView,
  WebWaitingOnYouView,
} from "@/lib/api-types";
import { paths } from "@/lib/paths";
import { formatAbsolute, formatDayTime } from "@/lib/time";
import { isNewAsk, type SinceLastVisit } from "@/lib/use-since-last-visit";

/** Rows shown until Show more. */
export const SINCE_LAST_VISIT_CAP = 5;

const words = { done: "finished", in_progress: "started" } as const;

/**
 * What was finished, then started, since the viewer last marked it seen, and how many new asks
 * wait on them, which Waiting on you lists. Nothing on the page while there is none of these,
 * but for the word a screen reader hears once it is marked.
 * `onSeen` takes the focus the pressed button leaves behind.
 */
export function SinceYourLastVisit({
  sinceLastVisit: { view, markSeen },
  waitingOnYou,
  onSeen,
  now,
  className,
}: {
  sinceLastVisit: SinceLastVisit;
  waitingOnYou: WebWaitingOnYouView | undefined;
  onSeen: () => void;
  now: Date;
  className?: string;
}) {
  const asked =
    waitingOnYou?.groups
      .flatMap((group) => group.items)
      .filter((item) => isNewAsk(view, item.waitingSince)).length ?? 0;
  const news = view && (view.groups.length > 0 || asked > 0) ? view : null;
  const pressed = useRef(false);
  const { pending } = markSeen;
  const refocus = useEffectEvent(() => {
    if (!news && focusIsLost()) onSeen();
  });
  useEffect(() => {
    if (pending || !pressed.current) return;
    pressed.current = false;
    refocus();
  }, [pending]);
  return (
    <>
      <p role="status" className="sr-only">
        {markSeen.done && "Marked as seen"}
      </p>
      {news && (
        <News
          view={news}
          asked={asked}
          markSeen={{
            ...markSeen,
            run: () => {
              pressed.current = true;
              markSeen.run();
            },
          }}
          now={now}
          className={className}
        />
      )}
    </>
  );
}

function News({
  view: { seenAt, finished, started, groups },
  asked,
  markSeen,
  now,
  className,
}: {
  view: WebSinceLastVisitView;
  asked: number;
  markSeen: SinceLastVisit["markSeen"];
  now: Date;
  className?: string;
}) {
  const headingId = useId();
  const listId = useId();
  const [open, setOpen] = useState(false);
  const shownKeys = groups
    .flatMap((group) => group.items)
    .map((item) => item.key);
  const unlisted = finished + started - shownKeys.length;
  const folded = new Set(shownKeys.slice(SINCE_LAST_VISIT_CAP));
  const shown = groups.flatMap((group) => {
    const items = group.items.filter((item) => open || !folded.has(item.key));
    return items.length > 0 ? [{ ...group, items }] : [];
  });
  return (
    <section aria-labelledby={headingId} className={className}>
      <div className="flex items-center gap-3 px-4 lg:px-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 text-muted-foreground">
          <h2
            id={headingId}
            className="text-base font-semibold text-foreground"
          >
            New since{" "}
            <time
              dateTime={seenAt}
              title={formatAbsolute(seenAt)}
              className="font-normal whitespace-nowrap"
            >
              {formatDayTime(seenAt, now)}
            </time>
          </h2>
          <p>
            {[
              finished > 0 && `${finished} finished`,
              started > 0 && `${started} started`,
              asked > 0 && `${asked} waiting on you`,
            ]
              .filter(Boolean)
              .join(", ")}
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          aria-busy={markSeen.pending || undefined}
          aria-disabled={markSeen.pending || undefined}
          onClick={markSeen.run}
        >
          Mark as seen
        </Button>
      </div>
      {markSeen.error && (
        <p role="alert" className="px-4 pt-1 text-xs text-destructive lg:px-3">
          {markSeen.error.message}
        </p>
      )}
      <div id={listId}>
        {shown.map(({ status, product, total, items }) => {
          const groupId = `${headingId}-${status}-${product.key}`;
          return (
            <section key={groupId} aria-labelledby={groupId}>
              <h3
                id={groupId}
                className="flex items-center px-4 pt-3 pb-0.5 font-normal lg:px-3"
              >
                <GroupHeading
                  product={product}
                  count={total}
                  type={null}
                  noun={() => words[status]}
                />
              </h3>
              <ul>
                {items.map((item) => (
                  <li
                    key={item.key}
                    className="relative flex min-h-11 items-center gap-2 px-4 hover:bg-muted/50 lg:min-h-7 lg:rounded-xl lg:px-3"
                  >
                    <StatusIcon status={status} />
                    <RowLink
                      href={paths.issue(item.key)}
                      className="flex min-w-0 items-center gap-2"
                    >
                      <KeyText>{item.key}</KeyText>{" "}
                      <span className="truncate">{item.title}</span>
                    </RowLink>
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
        {open && unlisted > 0 && (
          <p className="px-4 pt-3 text-xs text-muted-foreground lg:px-3">
            {unlisted} more not shown
          </p>
        )}
      </div>
      {folded.size > 0 && (
        <ShowMore
          count={folded.size}
          open={open}
          listId={listId}
          onOpenChange={setOpen}
        />
      )}
    </section>
  );
}
