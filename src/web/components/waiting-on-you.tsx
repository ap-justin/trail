import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { ActorAvatar } from "@/components/actor";
import { AnswerAsk, AnswerNotice, focusIsLost } from "@/components/answer-ask";
import { RowLink } from "@/components/app-link";
import { GroupHeading } from "@/components/item-list";
import { TypeIcon, WaitingAsk } from "@/components/status";
import { KeyText } from "@/components/text";
import type { WebWaitingOnYouView } from "@/lib/api-types";
import { paths } from "@/lib/paths";
import { formatAbsolute, formatWaited, formatWaitedLong } from "@/lib/time";
import {
  type Answers,
  noticesOf,
  outcomeOf,
  type SentAnswer,
} from "@/lib/use-answer-ask";
import { cn } from "@/lib/utils";

/** Rows shown until Show more, besides any further down that is being answered. */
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
 * all until the view loads, or while nothing waits on the viewer, but for the word on an
 * answer just sent.
 */
export function WaitingOnYou({
  waitingOnYou,
  answers,
  now,
  className,
}: {
  waitingOnYou: WebWaitingOnYouView | undefined;
  answers: Answers;
  now: Date;
  className?: string;
}) {
  const headingId = useId();
  const listId = useId();
  const [open, setOpen] = useState(false);
  const arrived = useArrivedKeys(waitingOnYou);
  const sectionRef = useRef<HTMLElement>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const { settled } = answers;
  const view = waitingOnYou ?? { total: 0, groups: [] };
  const items = view.groups.flatMap((g) => g.items);
  const keys = items.map((item) => item.key);
  const notices = noticesOf(
    answers,
    (key) =>
      waitingOnYou &&
      (items.find((item) => item.key === key)?.waitingSince ?? null),
  );
  const settledKey = settled?.sent.key;
  const leftBehind =
    waitingOnYou !== undefined &&
    settledKey !== undefined &&
    !keys.includes(settledKey) &&
    notices.some((notice) => notice.sent.key === settledKey);

  // each answer's nearest rows, as they were when it was sent: the stream's own re-read can
  // take the row away before the response comes back
  const neighbours = useRef(new Map<string, string[]>());
  const send = (sent: SentAnswer) => {
    const at = keys.indexOf(sent.key);
    neighbours.current.set(sent.key, [
      ...keys.slice(at + 1),
      ...keys.slice(0, at).reverse(),
    ]);
    answers.send(sent);
  };
  // rows whose box was closed since the list last folded: folding one at once would take away
  // the button just pressed, and focus with it
  const [justClosed, setJustClosed] = useState<ReadonlySet<string>>(new Set());
  const onDraft: Answers["onDraft"] = (ask, change) => {
    if (change.open === false && !open)
      setJustClosed((current) => new Set(current).add(ask.key));
    answers.onDraft(ask, change);
  };
  useEffect(() => {
    if (!settled || !leftBehind) return;
    const near = neighbours.current.get(settled.sent.key);
    neighbours.current.delete(settled.sent.key);
    if (!near || !focusIsLost()) return;
    const next =
      settled.result === "posted" &&
      near
        .map((key) =>
          sectionRef.current?.querySelector<HTMLElement>(
            `[data-item-key="${key}"]`,
          ),
        )
        .find((row) => row);
    (next || noticeRef.current)?.focus();
  }, [settled, leftBehind]);

  // the row focus is in, which React leaves set when the row goes: it fires no blur for what
  // it removes
  const focusedKey = useRef<string>(undefined);
  useEffect(() => {
    const key = focusedKey.current;
    if (!key || keys.includes(key)) return;
    if (!notices.some((notice) => notice.sent.key === key)) return;
    focusedKey.current = undefined;
    if (focusIsLost()) noticeRef.current?.focus();
  });

  if (view.total === 0 && notices.length === 0) return null;
  const beingAnswered = (item: WaitingItem) => {
    const draft = answers.drafts.get(item.key);
    return draft?.open || draft?.body || outcomeOf(answers, item);
  };
  const folded = new Set(
    items
      .slice(WAITING_ON_YOU_CAP)
      .filter((item) => !beingAnswered(item) && !justClosed.has(item.key))
      .map((item) => item.key),
  );
  const groups = view.groups.flatMap((group) => {
    const shown = group.items.filter((item) => open || !folded.has(item.key));
    return shown.length > 0 ? [{ ...group, shown }] : [];
  });
  const Chevron = open ? ChevronUpIcon : ChevronDownIcon;
  return (
    <section
      ref={sectionRef}
      aria-labelledby={view.total > 0 ? headingId : undefined}
      onFocus={({ target }) => {
        focusedKey.current =
          target.closest<HTMLElement>("[data-item-key]")?.dataset.itemKey;
      }}
      onBlur={({ target }) => {
        // still the active element when it is the window that lost focus
        if (document.activeElement !== target) focusedKey.current = undefined;
      }}
      className={className}
    >
      {view.total > 0 && (
        <h2
          id={headingId}
          className="flex items-center gap-2 px-4 pb-1 text-xs font-medium text-muted-foreground lg:px-3"
        >
          Waiting on you <span className="font-normal">{view.total}</span>
        </h2>
      )}
      <AnswerNotice
        ref={noticeRef}
        notices={notices}
        className="mx-3 my-1 lg:mx-2"
      />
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
                  answers={{ ...answers, send, onDraft }}
                  fresh={arrived.has(item.key)}
                  now={now}
                />
              ))}
            </ul>
          </section>
        ))}
      </div>
      {folded.size > 0 && (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => {
            setOpen(!open);
            setJustClosed(new Set());
          }}
          className="mx-4 inline-flex h-11 items-center gap-1 rounded-sm pr-1 font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring max-lg:focus-visible:-outline-offset-2 lg:mx-2 lg:mt-1 lg:h-7 lg:px-1 lg:focus-visible:outline-offset-2"
        >
          {open ? "Show fewer" : `Show ${folded.size} more`}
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
 * The bot that asked, the item's type, key and title, then the ask and the controls that
 * answer it; how long it has waited at the right. Below lg the title takes its own line
 * under the key, as a feed row's does.
 */
function WaitingRow({
  item,
  answers,
  fresh,
  now,
}: {
  item: WaitingItem;
  answers: Answers;
  fresh: boolean;
  now: Date;
}) {
  const askId = useId();
  return (
    <li
      data-item-key={item.key}
      // where focus goes when the row before it is answered
      tabIndex={-1}
      className={cn(
        "relative flex items-start gap-2.5 px-4 py-3 hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring max-lg:border-b max-lg:border-rule lg:rounded-xl lg:px-3 lg:py-2",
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
        {/* in full: it is answered from here */}
        <WaitingAsk
          id={askId}
          item={item}
          className="line-clamp-none text-sm"
        />
        {/* above the link stretched over the row */}
        <AnswerAsk
          item={item}
          askId={askId}
          answers={answers}
          className="relative mt-1.5"
        />
      </div>
      <Waited
        iso={item.waitingSince}
        now={now}
        className="w-22 text-right max-lg:hidden"
      />
    </li>
  );
}
