import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { useId, useState } from "react";
import { ActorAvatar } from "@/components/actor";
import { RowLink } from "@/components/app-link";
import { GroupHeading } from "@/components/item-list";
import { TypeIcon, WaitingAsk } from "@/components/status";
import { KeyText } from "@/components/text";
import type { WebWaitingOnYouView } from "@/lib/api-types";
import { paths } from "@/lib/paths";
import { formatAbsolute, formatWaited, formatWaitedLong } from "@/lib/time";
import { cn } from "@/lib/utils";

/** Rows shown until Show more. */
export const WAITING_ON_YOU_CAP = 5;

type WaitingItem = WebWaitingOnYouView["groups"][number]["items"][number];

const itemsNoun = (count: number) => (count === 1 ? "item" : "items");

/**
 * Keys in `view` that the last view didn't hold: the rows a live re-read brought. None on
 * the first view, nor on one that follows no view (a first answer, or a re-read after an
 * access event dropped the last).
 */
function useArrivedKeys(view: WebWaitingOnYouView | undefined) {
  const [last, setLast] = useState({ view, arrived: new Set<string>() });
  if (last.view === view) return last.arrived;
  const before = new Set(
    last.view?.groups.flatMap((g) => g.items.map((item) => item.key)),
  );
  const arrived = new Set(
    last.view === undefined || view === undefined
      ? []
      : view.groups
          .flatMap((g) => g.items.map((item) => item.key))
          .filter((key) => !before.has(key)),
  );
  setLast({ view, arrived });
  return arrived;
}

/**
 * The top of the home feed: the open items bots are waiting on the viewer for, per product,
 * longest waiting first as the server orders them. Five rows, then Show more. Nothing at
 * all until the view answers, or while nothing waits on the viewer.
 */
export function WaitingOnYou({
  waitingOnYou,
  now,
  className,
}: {
  waitingOnYou: WebWaitingOnYouView | undefined;
  now: Date;
  className?: string;
}) {
  const headingId = useId();
  const listId = useId();
  const [open, setOpen] = useState(false);
  const arrived = useArrivedKeys(waitingOnYou);
  if (!waitingOnYou || waitingOnYou.total === 0) return null;
  const loaded = waitingOnYou.groups.reduce((n, g) => n + g.items.length, 0);
  const hidden = open ? 0 : Math.max(0, loaded - WAITING_ON_YOU_CAP);
  let room = loaded - hidden;
  const groups = waitingOnYou.groups.flatMap((group) => {
    const items = group.items.slice(0, room);
    room -= items.length;
    return items.length > 0 ? [{ ...group, shown: items }] : [];
  });
  const Chevron = open ? ChevronUpIcon : ChevronDownIcon;
  return (
    <section aria-labelledby={headingId} className={className}>
      <h2
        id={headingId}
        className="flex items-center gap-2 px-4 pb-1 text-xs font-medium text-muted-foreground lg:px-3"
      >
        Waiting on you <span className="font-normal">{waitingOnYou.total}</span>
      </h2>
      <div id={listId}>
        {groups.map((group) => (
          <section
            key={group.product.key}
            aria-labelledby={`${headingId}-${group.product.key}`}
          >
            <h3
              id={`${headingId}-${group.product.key}`}
              className="flex items-center px-4 pt-3 pb-0.5 font-normal lg:px-3"
            >
              <GroupHeading
                product={group.product}
                count={group.items.length}
                type={null}
                noun={itemsNoun}
              />
            </h3>
            <ul>
              {group.shown.map((item) => (
                <WaitingRow
                  key={item.key}
                  item={item}
                  fresh={arrived.has(item.key)}
                  now={now}
                />
              ))}
            </ul>
          </section>
        ))}
      </div>
      {loaded > WAITING_ON_YOU_CAP && (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => setOpen(!open)}
          className="mx-4 inline-flex h-11 items-center gap-1 rounded-sm pr-1 font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring max-lg:focus-visible:-outline-offset-2 lg:mx-2 lg:mt-1 lg:h-7 lg:px-1 lg:focus-visible:outline-offset-2"
        >
          {open ? "Show fewer" : `Show ${hidden} more`}
          <Chevron aria-hidden="true" className="size-3.5" />
        </button>
      )}
    </section>
  );
}

function Waited({
  iso,
  now,
  className,
}: {
  iso: string;
  now: Date;
  className: string;
}) {
  return (
    <span
      className={cn(
        "shrink-0 text-xs whitespace-nowrap text-muted-foreground",
        className,
      )}
    >
      waiting{" "}
      <time dateTime={iso} title={formatAbsolute(iso)}>
        <span aria-hidden="true">{formatWaited(iso, now)}</span>
        <span className="sr-only">{formatWaitedLong(iso, now)}</span>
      </time>
    </span>
  );
}

/**
 * The bot that asked, the item's type, key and title, then the ask; how long it has waited
 * at the right. Below lg the title takes its own line under the key, as a feed row's does.
 */
function WaitingRow({
  item,
  fresh,
  now,
}: {
  item: WaitingItem;
  fresh: boolean;
  now: Date;
}) {
  return (
    <li
      data-item-key={item.key}
      className={cn(
        "relative flex items-start gap-2.5 px-4 py-3 hover:bg-muted/50 max-lg:border-b max-lg:border-rule lg:rounded-xl lg:px-3 lg:py-2",
        fresh && "row-fresh",
      )}
    >
      <ActorAvatar actor={item.waitingSetBy} className="mt-px" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-2">
          <TypeIcon type={item.type} />
          <RowLink
            href={paths.issue(item.key)}
            label={`${item.key} ${item.title}`}
          >
            <KeyText>{item.key}</KeyText>
          </RowLink>
          <span aria-hidden="true" className="min-w-0 truncate max-lg:hidden">
            {item.title}
          </span>
          <Waited
            iso={item.waitingSince}
            now={now}
            className="ml-auto lg:hidden"
          />
        </div>
        <div aria-hidden="true" className="truncate lg:hidden">
          {item.title}
        </div>
        <WaitingAsk item={item} className="text-sm" />
      </div>
      <Waited
        iso={item.waitingSince}
        now={now}
        className="w-22 text-right max-lg:hidden"
      />
    </li>
  );
}
