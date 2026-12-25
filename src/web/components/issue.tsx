import {
  ChevronDownIcon,
  ChevronUpIcon,
  CirclePauseIcon,
  FolderIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
  HourglassIcon,
} from "lucide-react";
import {
  type FormEvent,
  Fragment,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ActorAvatar, ActorName, BotTitle } from "@/components/actor";
import { AnswerAsk, AnswerNotice, focusIsLost } from "@/components/answer-ask";
import { AppLink, textLinkFocus, textLinkTap } from "@/components/app-link";
import { CommentFiles, isImage } from "@/components/comment-files";
import { ImageViewer } from "@/components/image-viewer";
import { ItemDependencies } from "@/components/item-dependencies";
import { LinkedText } from "@/components/linked-text";
import { Markdown } from "@/components/markdown";
import { IssueError, IssueSkeleton, NotFoundPanel } from "@/components/states";
import {
  changedStatusLabel,
  PriorityLabel,
  priorityLabel,
  StatusIcon,
  StatusLabel,
  TypeIcon,
  typeLabel,
  waitingOnOf,
} from "@/components/status";
import { TagField } from "@/components/tag-field";
import { KeyPill, KeyText, LabelChip } from "@/components/text";
import { Button } from "@/components/ui/button";
import { stepStateOf, WorkflowStateLabel } from "@/components/workflow-state";
import type {
  EntryView,
  WebActorView,
  WebItemType,
  WebItemView,
} from "@/lib/api-types";
import type { Loadable } from "@/lib/loadable";
import { paths } from "@/lib/paths";
import {
  dayKey,
  formatAbsolute,
  formatDay,
  formatUntil,
  formatWaitedLong,
} from "@/lib/time";
import { type Answers, noticesOf } from "@/lib/use-answer-ask";
import { useMinuteClock } from "@/lib/use-minute-clock";
import { cn } from "@/lib/utils";

export type IssueViewProps = {
  /** The key from the URL, named in the error copy before the item has loaded. */
  issueKey: string;
  /** Not found covers a missing item and one in a product the viewer can't see. */
  issue: Loadable<WebItemView> | { status: "not_found" };
  /** Who a comment will be credited to. */
  viewer: { name: string };
  onRetry: () => void;
  /** Post a comment; the box clears once `commentPending` falls with no `commentError`. */
  onComment: (body: string) => void;
  commentPending: boolean;
  /** Why the last comment didn't post, under the box; null when it did. */
  commentError: ReactNode;
  /** The viewer's answers, when the item waits on them. */
  answers: Answers;
  /** The image of a comment shown large, by its file's id; null for none. */
  shownImageId: string | null;
  onShowImage: (fileId: string | null) => void;
};

/**
 * The shell heading on an item page, as `headingKind="breadcrumb"` (the title is the h1):
 * `Products / trail / TRL-14` from xl, `trail / TRL-14` at lg, the key below. In a
 * narrow bar column the product name truncates and the key never does.
 */
export function IssueBreadcrumb({
  issueKey,
  product,
}: {
  issueKey: string;
  /** Absent until the item has loaded. */
  product?: { key: string; name: string };
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className="flex min-w-0 items-center gap-2 font-normal text-muted-foreground max-lg:hidden">
        <AppLink
          href={paths.products}
          className={cn(textLinkFocus, "hover:text-foreground max-xl:hidden")}
        >
          Products
        </AppLink>
        <span aria-hidden="true" className="max-xl:hidden">
          /
        </span>
        {product && (
          <>
            <AppLink
              href={paths.product(product.key)}
              className={cn(
                textLinkFocus,
                "min-w-0 truncate hover:text-foreground",
              )}
            >
              {product.name}
            </AppLink>
            <span aria-hidden="true">/</span>
          </>
        )}
      </span>
      <KeyText className="shrink-0 text-sm text-foreground">{issueKey}</KeyText>
    </span>
  );
}

function Creator({ actor }: { actor: WebActorView }) {
  return (
    <>
      <ActorAvatar actor={actor} size="xs" className="lg:size-5" />
      <ActorName
        actor={actor}
        nameClassName="font-medium text-foreground"
        titleClassName="hidden"
      />{" "}
    </>
  );
}

const strong = (text: string) => (
  <span className="wrap-anywhere font-medium text-foreground">{text}</span>
);

/** The type the item was created as, which its current type loses once retyped. */
function createdAs(issue: WebItemView): WebItemType {
  const created = issue.timeline.find((e) => e.kind === "item_created");
  return created?.kind === "item_created" ? created.createdAs : issue.type;
}

/** Issue, Todo or Note as its grey glyph and word: a fact about the item, never a chip. */
function ItemType({ type }: { type: WebItemType }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <TypeIcon type={type} decorative />
      {typeLabel(type)}
    </span>
  );
}

const createdBy: Record<WebItemType, string> = {
  issue: "filed by",
  todo: "planned by",
  note: "written by",
};

/**
 * At lg the title, then one byline: type, key, who filed it, for whom, and when. Below
 * lg the byline dissolves into the header's flex row so type and key lead above the
 * title, with the workflow state at their right, or the status without one, and the
 * rest follows under it.
 */
function Header({ issue }: { issue: WebItemView }) {
  const lead = "max-lg:order-1";
  const rest = "max-lg:order-3";
  const state = stepStateOf(issue);
  const filedFor =
    issue.type === "issue" && issue.filedFor?.name !== issue.creator.name
      ? issue.filedFor
      : null;
  return (
    <header className="flex flex-wrap items-center gap-x-1.5 gap-y-2 px-4 pt-4 pb-3 text-muted-foreground lg:flex-col lg:flex-nowrap lg:items-stretch lg:gap-2 lg:p-0">
      <h1 className="basis-full text-xl leading-tight font-semibold text-foreground max-lg:order-2">
        {issue.title}
      </h1>
      <p className="max-lg:contents lg:flex lg:flex-wrap lg:items-center lg:gap-x-2 lg:gap-y-1">
        <span className={lead}>
          <ItemType type={issue.type} />
        </span>
        <KeyText className={lead}>{issue.key}</KeyText>
        <span className={rest}>{createdBy[createdAs(issue)]}</span>
        <span className={cn("flex items-center gap-1.5", rest)}>
          <Creator actor={issue.creator} />
        </span>
        {filedFor && <span className={rest}>for {strong(filedFor.name)}</span>}
        <time dateTime={issue.createdAt} className={rest}>
          on {formatDay(new Date(issue.createdAt), new Date())}
        </time>
        {issue.sourceAuthor && (
          <span className={cn("text-2xs", rest)}>
            originally by {issue.sourceAuthor}
          </span>
        )}
      </p>
      {state === null ? (
        <StatusLabel
          status={issue.status}
          className="ml-auto text-sm lg:hidden max-lg:order-1"
        />
      ) : (
        <WorkflowStateLabel
          state={state}
          className="ml-auto lg:hidden max-lg:order-1"
        />
      )}
    </header>
  );
}

/** The ask the item waits on, and what became of the viewer's answer to it. */
function WaitingCallout({
  issue,
  answers,
}: {
  issue: WebItemView;
  answers: Answers;
}) {
  // a posted answer takes the callout with it; its outcome stays where the callout was
  const notices = noticesOf(answers, () =>
    issue.waitingOnYou ? issue.waitingSince : null,
  );
  const said = notices.length > 0;
  const noticeRef = useRef<HTMLDivElement>(null);
  // whether focus is in the callout, which React leaves true when the ask goes: it fires no
  // blur for what it removes
  const heldFocus = useRef(false);
  useEffect(() => {
    if (!said || issue.waitingOnYou) return;
    if (heldFocus.current && focusIsLost()) noticeRef.current?.focus();
    heldFocus.current = false;
  }, [said, issue.waitingOnYou]);
  return (
    <>
      <WaitingAskCallout
        issue={issue}
        answers={answers}
        heldFocus={heldFocus}
      />
      {(issue.waitingOnYou || said) && (
        <AnswerNotice
          ref={noticeRef}
          notices={notices}
          className="mx-3 mt-1.5 max-lg:mb-2 lg:-mx-1 lg:mt-4"
        />
      )}
    </>
  );
}

/**
 * Whom the item waits on, under the title: the full ask, then the bot that asked, when,
 * and how long ago. Nothing while it waits on nobody, as a note always does.
 */
function WaitingAskCallout({
  issue,
  answers,
  heldFocus,
}: {
  issue: WebItemView;
  answers: Answers;
  heldFocus: RefObject<boolean>;
}) {
  const now = useMinuteClock(undefined);
  const nameId = useId();
  const askId = useId();
  const name = waitingOnOf(issue);
  const { key, ask, choices, waitingSince, waitingSetBy } = issue;
  if (name === null || !ask || !waitingSince || !waitingSetBy) return null;
  return (
    <section
      aria-labelledby={nameId}
      onFocus={() => {
        heldFocus.current = true;
      }}
      onBlur={({ target }) => {
        // still the active element when it is the window that lost focus
        if (document.activeElement !== target) heldFocus.current = false;
      }}
      className="mx-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 rounded-xl bg-warning-muted px-3 py-2.5 lg:mx-0 lg:mt-4"
    >
      <span className="row-span-3 flex h-lh items-center self-start">
        <HourglassIcon aria-hidden="true" className="size-4 text-warning" />
      </span>
      <p id={nameId} className="font-medium break-words">
        Waiting on {name}
      </p>
      <p id={askId} className="break-words">
        {ask}
      </p>
      <p className="mt-1 flex gap-x-1.5 text-xs text-muted-foreground">
        <span className="flex h-lh shrink-0 items-center">
          <ActorAvatar actor={waitingSetBy} size="xs" />
        </span>
        <span className="min-w-0 wrap-anywhere">
          Asked by {waitingSetBy.name} ·{" "}
          <time dateTime={waitingSince}>{formatAbsolute(waitingSince)}</time> ·
          waiting {formatWaitedLong(waitingSince, now)}
        </span>
      </p>
      {issue.waitingOnYou && (
        <AnswerAsk
          item={{ key, waitingSince, choices }}
          askId={askId}
          answers={answers}
          className="col-start-2 mt-1.5"
        />
      )}
    </section>
  );
}

/**
 * How a finished item ended, in the waiting callout's place: a wait ends with
 * the item, so the page never shows both.
 */
function Result({ issue }: { issue: WebItemView }) {
  const labelId = useId();
  if (issue.result === null) return null;
  return (
    <section
      aria-labelledby={labelId}
      className="mx-4 rounded-xl bg-muted px-3 py-2.5 lg:mx-0 lg:mt-4"
    >
      {/* no heading: the description's own would nest under it */}
      <p id={labelId} className="mb-0.5 font-medium">
        {issue.status === "canceled" ? "Why it was canceled" : "Result"}
      </p>
      <p className="wrap-anywhere whitespace-pre-wrap">
        <LinkedText>{issue.result}</LinkedText>
      </p>
    </section>
  );
}

/**
 * When a parked item comes back, under the title: the time, the full reason, then the bot
 * that parked it. It stays while the item also waits on someone, below that ask.
 */
function ParkedCallout({ issue }: { issue: WebItemView }) {
  const untilId = useId();
  const { parkedUntil, parkedReason, parkedBy } = issue;
  if (!parkedUntil || !parkedReason || !parkedBy) return null;
  return (
    <section
      aria-labelledby={untilId}
      className={cn(
        "mx-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 rounded-xl bg-muted px-3 py-2.5 lg:mx-0 lg:mt-4",
        // apart from the waiting callout above it
        issue.waitingOn !== null && "mt-2",
      )}
    >
      <span className="row-span-3 flex h-lh items-center self-start">
        <CirclePauseIcon
          aria-hidden="true"
          className="size-4 text-muted-foreground"
        />
      </span>
      <p id={untilId} className="font-medium break-words">
        Parked until{" "}
        <time dateTime={parkedUntil}>
          {formatUntil(parkedUntil, new Date())}
        </time>
      </p>
      <p className="break-words">{parkedReason}</p>
      <p className="mt-1 flex gap-x-1.5 text-xs text-muted-foreground">
        <span className="flex h-lh shrink-0 items-center">
          <ActorAvatar actor={parkedBy} size="xs" />
        </span>
        <span className="min-w-0 wrap-anywhere">Parked by {parkedBy.name}</span>
      </p>
    </section>
  );
}

/**
 * One label and its value; on the 1440 rail a row, in the 375 grid a cell pair.
 * `itemClassName` lands on both cells, `valueClassName` on the value alone: grid
 * placement, which the `contents` wrapper can't carry.
 */
function Property({
  label,
  children,
  className,
  itemClassName,
  valueClassName,
}: {
  label: string;
  children: ReactNode;
  className?: string;
  itemClassName?: string;
  valueClassName?: string;
}) {
  return (
    <div className={cn("contents", className)}>
      <dt className={cn("text-muted-foreground", itemClassName)}>{label}</dt>
      <dd
        className={cn(
          "flex min-w-0 flex-wrap items-center gap-1 lg:gap-2",
          itemClassName,
          valueClassName,
        )}
      >
        {children}
      </dd>
    </div>
  );
}

const none = <span className="text-muted-foreground">None</span>;

// an issue waits in triage for an owner; a todo always has its planning bot
const noAssignee: Record<Exclude<WebItemType, "note">, ReactNode> = {
  issue: <span className="text-muted-foreground">Unassigned</span>,
  todo: none,
};

/**
 * Read-only on purpose: people never change status, priority, labels, assignee or
 * estimate, so nothing here is a control, has a hover state or carries a chevron. A note
 * is never assigned, prioritised or estimated, so it has no Assignee, Priority or Estimate row.
 * Below lg every property is a full 44px row; Type and Workflow sit in the header there
 * and Created drops, so Status leads. Without a workflow state the header carries Status
 * instead, so Priority leads (Labels on a note). Waiting on follows Workflow, or Status
 * without one, at lg and Priority below, while the item waits on someone.
 */
function Properties({ issue }: { issue: WebItemView }) {
  const headingId = useId();
  const waitingOn = waitingOnOf(issue);
  const state = stepStateOf(issue);
  return (
    <section aria-labelledby={headingId} className="max-lg:px-4 max-lg:py-3.5">
      <h2 id={headingId} className="mb-1 font-medium lg:mb-3">
        Properties
      </h2>
      <dl className="grid auto-rows-[minmax(--spacing(11),auto)] grid-cols-[--spacing(24)_minmax(0,1fr)] items-center gap-x-2 lg:auto-rows-auto lg:grid-cols-[--spacing(21)_minmax(0,1fr)] lg:gap-y-2">
        <Property label="Type" className="max-lg:hidden">
          <ItemType type={issue.type} />
        </Property>
        {/* below lg the key's line carries the workflow state, or the status without one */}
        <Property
          label="Status"
          className={cn(state === null && "max-lg:hidden")}
        >
          <StatusLabel status={issue.status} className="text-sm" />
        </Property>
        {state !== null && (
          <Property label="Workflow" className="max-lg:hidden">
            <WorkflowStateLabel state={state} />
          </Property>
        )}
        {waitingOn !== null && (
          <Property label="Waiting on" className="max-lg:hidden">
            <span className="min-w-0 break-words">{waitingOn}</span>
          </Property>
        )}
        {issue.type !== "note" && (
          <>
            <Property label="Priority">
              <PriorityLabel priority={issue.priority} className="text-sm" />
            </Property>
            {waitingOn !== null && (
              <Property label="Waiting on" className="lg:hidden">
                <span className="min-w-0 break-words">{waitingOn}</span>
              </Property>
            )}
            <Property label="Estimate">
              {issue.estimate === null ? none : `${issue.estimate} h`}
            </Property>
          </>
        )}
        {/* at lg the label stays on the name's row, above the title's */}
        {issue.type !== "note" && (
          <Property label="Assignee" itemClassName="lg:self-start">
            {issue.assignee ? (
              // at lg a grid with the title on a second row, indented past the avatar;
              // below, one line that wraps the title under a long name
              <span className="flex min-w-0 items-center gap-2 lg:grid lg:grid-cols-[auto_minmax(0,1fr)] lg:justify-items-start lg:gap-x-2 lg:gap-y-1">
                <ActorAvatar
                  actor={issue.assignee}
                  size="xs"
                  className="lg:size-5"
                />
                <ActorName
                  actor={issue.assignee}
                  className="lg:contents"
                  // start-aligned, a nowrap name is as wide as its text: capped to its track
                  nameClassName="max-w-full"
                  titleClassName="lg:col-start-2 lg:row-start-2"
                />
              </span>
            ) : (
              noAssignee[issue.type]
            )}
          </Property>
        )}
        <Property label="Labels">
          {issue.labels.length === 0
            ? none
            : issue.labels.map((label) => (
                <LabelChip key={label} name={label} />
              ))}
        </Property>
        <Property label="Product">
          <AppLink
            href={paths.product(issue.product.key)}
            className={cn(
              textLinkFocus,
              textLinkTap,
              "flex min-w-0 items-center gap-2 hover:underline",
            )}
          >
            <span className="truncate">{issue.product.name}</span>{" "}
            <KeyPill>{issue.product.key}</KeyPill>
          </AppLink>
        </Property>
        <Property label="Projects" itemClassName="lg:self-start">
          {issue.projects.length === 0 ? (
            none
          ) : (
            <ul className="flex min-w-0 flex-col lg:gap-1">
              {issue.projects.map((project) => (
                <li key={project.slug} className="flex">
                  <AppLink
                    href={paths.project(project.slug)}
                    className={cn(
                      textLinkFocus,
                      textLinkTap,
                      "flex min-w-0 items-start gap-2 max-lg:items-start max-lg:py-3 hover:underline",
                    )}
                  >
                    <span className="flex h-lh shrink-0 items-center">
                      <FolderIcon
                        aria-hidden="true"
                        className="size-3.5 text-muted-foreground"
                      />
                    </span>
                    <span className="min-w-0 wrap-anywhere">
                      {project.name}
                    </span>
                  </AppLink>
                </li>
              ))}
            </ul>
          )}
        </Property>
        <Property label="Created" className="max-lg:hidden">
          {formatAbsolute(issue.createdAt)}
        </Property>
        <Property label="Updated">{formatAbsolute(issue.updatedAt)}</Property>
      </dl>
    </section>
  );
}

/**
 * Items as links, each its status and type glyphs, key and title: the items a note is about, or the
 * notes about this item, with `children` under them. Nothing when there are no items and no `children`.
 * With `currentNotes` every row is a current note under its heading, so the status glyph goes and the
 * note glyph stays unnamed: each link is its key and title.
 */
function ItemRefs({
  heading,
  items,
  currentNotes = false,
  children,
}: {
  heading: string;
  items: WebItemView["about"];
  currentNotes?: boolean;
  children?: ReactNode;
}) {
  const headingId = useId();
  if (items.length === 0 && children === undefined) return null;
  return (
    <section
      aria-labelledby={headingId}
      className="max-lg:px-4 max-lg:py-3.5 lg:mt-7"
    >
      <h2 id={headingId} className="mb-1.5 font-medium lg:mb-2">
        {heading}
      </h2>
      {items.length > 0 && (
        <ul>
          {items.map((item) => (
            <li key={item.key}>
              <AppLink
                href={paths.issue(item.key)}
                className="group flex min-h-11 items-center gap-2 rounded-md py-1.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring lg:min-h-0"
              >
                {/* named by its glyphs and words: "In progress Issue TRL-14 Team access" */}
                {!currentNotes && (
                  <>
                    <StatusIcon status={item.status} label />{" "}
                  </>
                )}
                <TypeIcon type={item.type} decorative={currentNotes} />{" "}
                <KeyText className="shrink-0">{item.key}</KeyText>{" "}
                <span className="min-w-0 truncate group-hover:underline">
                  {item.title}
                </span>
              </AppLink>
            </li>
          ))}
        </ul>
      )}
      {children}
    </section>
  );
}

/**
 * The notes about an item: the current ones the read carries (newest first, capped), then
 * what the list leaves out as one plain sentence. The web list has no about filter, so the
 * counts link nowhere, and a sentence keeps them from reading as the product page's button.
 */
function NotesAbout({ item }: { item: WebItemView }) {
  const { current, archived } = item.notesCount;
  if (current + archived === 0) return null;
  const left = notesLeftOut(current, current - item.notes.length, archived);
  return (
    <ItemRefs heading="Notes" items={item.notes} currentNotes>
      {left && <p className="py-1.5 text-muted-foreground">{left}</p>}
    </ItemRefs>
  );
}

const notesWord = (n: number) => (n === 1 ? "note" : "notes");

/** "No current notes, 2 archived." · "3 more current notes, 1 archived." · "1 archived note." */
function notesLeftOut(current: number, unlisted: number, archived: number) {
  const lead =
    current === 0
      ? "No current notes"
      : unlisted > 0
        ? `${unlisted} more current ${notesWord(unlisted)}`
        : null;
  if (archived === 0) return lead && `${lead}.`;
  return lead
    ? `${lead}, ${archived} archived.`
    : `${archived} archived ${notesWord(archived)}.`;
}

const webScheme = /^https?:\/\//i;

type ItemLink = WebItemView["links"][number];
type PullRequestState = NonNullable<ItemLink["pr"]>["state"] | "unknown";

// the server's matcher in src/server/github/pull-requests.ts, kept apart so no server code ships
const pullRequestUrl =
  /^https:\/\/github\.com\/[a-z0-9-]+\/(?!\.+\/)[a-z0-9._-]+\/pull\/[1-9]\d*(?:[/?#].*)?$/is;

/** A pull request link's state; null for any other link. */
function pullRequestState(link: ItemLink): PullRequestState | null {
  if (link.pr) return link.pr.state;
  // null: trail has not read it yet; absent on a pull request url: the server sent none
  if (link.pr === null || pullRequestUrl.test(link.url)) return "unknown";
  return null;
}

/** Glyph and word share one ink, so the state never rests on colour alone. */
const pullRequestStates: Record<
  PullRequestState,
  { Glyph: typeof GitPullRequestIcon; word: string; ink: string }
> = {
  open: {
    Glyph: GitPullRequestIcon,
    word: "Open",
    ink: "font-medium text-foreground",
  },
  draft: {
    Glyph: GitPullRequestDraftIcon,
    word: "Draft",
    ink: "font-medium text-muted-foreground",
  },
  merged: {
    Glyph: GitMergeIcon,
    word: "Merged",
    ink: "font-medium text-success",
  },
  closed: {
    Glyph: GitPullRequestClosedIcon,
    word: "Closed",
    ink: "font-medium text-destructive",
  },
  unknown: {
    Glyph: GitPullRequestIcon,
    word: "State unknown",
    ink: "text-muted-foreground",
  },
};

/**
 * A pull request link: the state line, the title (wrapping), the URL. The `{" "}`s render
 * nothing between flex items but keep the words apart in the link's accessible name.
 */
function PullRequestBody({
  link,
  state,
}: {
  link: ItemLink;
  state: PullRequestState;
}) {
  const { Glyph, word, ink } = pullRequestStates[state];
  return (
    <>
      <Glyph aria-hidden="true" className={cn("size-4 shrink-0", ink)} />
      <span className="flex min-w-0 flex-col">
        <span className={cn("text-xs leading-4", ink)}>
          <span className="sr-only">Pull request</span> {word}
        </span>{" "}
        <span className="mt-px group-hover:underline">{link.title}</span>{" "}
        <KeyText className="truncate">
          {link.url.replace(webScheme, "")}
        </KeyText>
      </span>
    </>
  );
}

function Links({ links }: { links: WebItemView["links"] }) {
  const headingId = useId();
  if (links.length === 0) return null;
  return (
    <section
      aria-labelledby={headingId}
      className="max-lg:px-4 max-lg:py-3.5 lg:mt-7"
    >
      <h2 id={headingId} className="mb-1.5 font-medium lg:mb-2">
        Links
      </h2>
      <ul>
        {links.map((link) => {
          const web = webScheme.test(link.url);
          const state = pullRequestState(link);
          const body = state ? (
            <PullRequestBody link={link} state={state} />
          ) : (
            <>
              <GitPullRequestIcon
                aria-hidden="true"
                className="size-4 shrink-0 text-muted-foreground"
              />
              <span className="flex min-w-0 flex-col">
                <span className="truncate group-hover:underline">
                  {link.title}
                </span>
                <KeyText className="truncate">
                  {link.url.replace(webScheme, "")}
                </KeyText>
              </span>
            </>
          );
          // a pull request's glyph sits on its 16px state line, above the title and URL
          const row = state
            ? "grid grid-cols-[--spacing(4)_minmax(0,1fr)] gap-x-2 py-1.5 max-lg:min-h-11"
            : "flex min-h-11 items-center gap-2 py-1.5 lg:min-h-0";
          return (
            <li key={link.url}>
              {web ? (
                <a
                  href={link.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={cn(
                    row,
                    "group rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                  )}
                >
                  {body}
                </a>
              ) : (
                <span className={row}>{body}</span>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

const createdPhrase: Record<WebItemType, string> = {
  issue: "filed this issue",
  todo: "planned this todo",
  note: "wrote this note",
};

const countOfItems = (n: number) => `${n} ${n === 1 ? "item" : "items"}`;

/** The entry counts other products' items and never names them. */
function othersClause({ from, to }: { from: number; to: number }) {
  if (from === to) return null;
  if (from === 0) return `added ${countOfItems(to)} in other products`;
  if (to === 0) return `removed ${countOfItems(from)} in other products`;
  return `went from ${from} to ${countOfItems(to)} in other products`;
}

/**
 * "changed what this note is about: added ATL-3, ATL-5; removed ATL-1". Each word run and
 * key carries its own comma or semicolon, so a wrap never parts them.
 */
function aboutPhrase(entry: Extract<EntryView, { kind: "about_changed" }>) {
  const others = othersClause(entry.others);
  const clauses = [
    ...(entry.added.length > 0 ? [{ words: "added", keys: entry.added }] : []),
    ...(entry.removed.length > 0
      ? [{ words: "removed", keys: entry.removed }]
      : []),
    ...(others === null ? [] : [{ words: others, keys: [] }]),
  ];
  return (
    <>
      changed what this note is about{clauses.length > 0 && ":"}{" "}
      {clauses.map(({ words, keys }, c) => {
        const end = c < clauses.length - 1 && ";";
        return [
          <span key={words}>
            {words}
            {keys.length === 0 && end}{" "}
          </span>,
          ...keys.map((key, k) => (
            <span key={key}>
              <KeyText className="text-foreground">{key}</KeyText>
              {k < keys.length - 1 ? "," : end}{" "}
            </span>
          )),
        ];
      })}
    </>
  );
}

const labelChips = (names: string[]) =>
  names.map((name) => (
    <Fragment key={name}>
      <LabelChip name={name} className="align-bottom" />{" "}
    </Fragment>
  ));

/**
 * A change in words, to run on as text. `current` is the ask in force: the callout shows its
 * words, so only the other asks quote theirs.
 */
function changePhrase(
  entry: EntryView,
  current: EntryView | undefined,
): ReactNode {
  switch (entry.kind) {
    case "item_created":
      return createdPhrase[entry.createdAs];
    case "status_changed":
      return (
        <>
          changed status from {strong(changedStatusLabel(entry.from))} to{" "}
          <StatusLabel
            status={entry.to}
            namesTriage
            className="align-bottom text-sm font-medium"
          />
        </>
      );
    case "type_changed":
      return (
        <>
          changed type from {strong(typeLabel(entry.from))} to{" "}
          {strong(typeLabel(entry.to))}
        </>
      );
    case "added_to_project":
      return <>added this to project {strong(entry.project.name)}</>;
    case "removed_from_project":
      return <>removed this from project {strong(entry.project.name)}</>;
    case "priority_changed":
      return <>set priority to {strong(priorityLabel(entry.to))}</>;
    case "labels_changed":
      return (
        <>
          {entry.added.length > 0 && "added labels "}
          {labelChips(entry.added)}
          {entry.removed.length > 0 && "removed labels "}
          {labelChips(entry.removed)}
        </>
      );
    case "link_added":
      return <>added a link {strong(entry.link.title)}</>;
    case "about_changed":
      return aboutPhrase(entry);
    case "assignee_changed":
      return entry.to ? (
        <>
          assigned this to{" "}
          <ActorAvatar
            actor={entry.to}
            size="xs"
            className="inline-grid align-bottom lg:size-5"
          />{" "}
          {strong(entry.to.name)}
        </>
      ) : (
        `unassigned this ${entry.item.type}`
      );
    case "estimate_changed":
      return entry.to === null ? (
        "cleared the estimate"
      ) : (
        <>set the estimate to {strong(`${entry.to} h`)}</>
      );
    case "asked":
      return (
        <>
          asked {strong(entry.waitingOn)}
          {entry !== current && (
            <>
              : “<span>{entry.ask}</span>”
            </>
          )}
        </>
      );
    case "ask_cleared":
      return <>cleared the ask to {strong(entry.waitingOn)}</>;
    // product- and project-level kinds and comments never render as a change line
    case "comment":
    case "product_status_update":
    case "product_created":
    case "team_created":
    case "product_imported":
    case "project_status_update":
    case "project_created":
    case "project_updated":
      return null;
    default:
      // typechecks only while every known kind has a case; at runtime, a kind the server added later lands here
      entry satisfies never;
      return null;
  }
}

/**
 * How many whole lines tall `ref`'s element renders, in its own line height; null until
 * measured. Re-measured whenever the element resizes (a narrower column, a font landing).
 */
function useRenderedLines(ref: RefObject<HTMLElement | null>): number | null {
  const [lines, setLines] = useState<number | null>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => {
      const lineHeight = Number.parseFloat(
        getComputedStyle(element).lineHeight,
      );
      // half a pixel absorbs subpixel rounding, so exactly n lines never reads as n - 1
      const height = element.getBoundingClientRect().height + 0.5;
      setLines(Math.floor(height / lineHeight));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return lines;
}

/** Past this many lines a comment collapses to 4 (`max-h-[4lh]`), so a collapse hides 2 or more. */
const fullLines = 5;

type CommentEntry = Extract<EntryView, { kind: "comment" }>;

/** What a text on the item's page can name, for `Markdown`. */
const tagsOf = (item: WebItemView) => ({
  mentions: item.mentions,
  ownKey: item.key,
});

function Comment({
  entry,
  tags,
  onShowImage,
}: {
  entry: CommentEntry;
  tags: ReturnType<typeof tagsOf>;
  onShowImage: (fileId: string) => void;
}) {
  const { body, files = [] } = entry.comment;
  const hasText = body.trim() !== "";
  const bodyId = useId();
  const contentRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const lines = useRenderedLines(contentRef);
  const [open, setOpen] = useState(false);
  // focus moving into a collapsed body with no press behind it opens it: Tab onto a link the clamp
  // hides. Chrome and Firefox focus a link on mousedown (on touch, the compat mousedown after
  // pointerup, so pointer events can't tell), so a focus whose target holds the pressed node came
  // from a press and opens nothing. A node, not a flag: a text drag released outside the body never
  // sends the mouseup that clears it
  const pressed = useRef<EventTarget | null>(null);
  // coming back to the window (from the tab a link opened) re-focuses the element that had focus,
  // which is no Tab either; the element that lost focus along with the window is remembered so its
  // focus on return opens nothing
  const leftWithWindow = useRef<EventTarget | null>(null);
  // the document listener that ends the remembering; one at a time, and gone with the comment
  const windowReturn = useRef<AbortController | null>(null);
  useEffect(() => () => windowReturn.current?.abort(), []);
  // the body shrinks above the button on Show less; where scroll anchoring doesn't hold it,
  // the button would end up above the viewport with focus still on it
  const wasOpen = useRef(open);
  useLayoutEffect(() => {
    if (wasOpen.current && !open) {
      buttonRef.current?.scrollIntoView({ block: "nearest" });
    }
    wasOpen.current = open;
  }, [open]);
  const long = lines !== null && lines > fullLines;
  const action = open ? "Show less" : "Show more";
  const Chevron = open ? ChevronUpIcon : ChevronDownIcon;
  const text = (
    <>
      {/* collapsed, 4 lines with the last one fading out (no motion: the height swaps instantly) */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: not a control; it opens the body when focus moves in without a press (Tab onto a link the clamp hides), and its mouse and blur handlers only note which node was pressed or left with the window so a clicked link stays put */}
      <div
        id={bodyId}
        className={cn(
          long &&
            !open &&
            // hidden, not clip: find-in-page scrolls a hidden box to show a match; a clip box can't scroll
            "max-h-[4lh] overflow-hidden mask-b-from-[calc(100%-1lh)]",
        )}
        onMouseDown={(e) => {
          pressed.current = e.target;
        }}
        onMouseUp={() => {
          pressed.current = null;
        }}
        onBlur={(e) => {
          if (document.hasFocus()) {
            leftWithWindow.current = null;
            return;
          }
          const left = e.target;
          leftWithWindow.current = left;
          // only the first focus after the window comes back can be the return; focus landing
          // anywhere else (a click elsewhere, Tab in from the address bar) ends the remembering,
          // so a later Tab onto this element opens. Capture runs before React's root listener
          windowReturn.current?.abort();
          windowReturn.current = new AbortController();
          document.addEventListener(
            "focusin",
            (next) => {
              if (next.target !== left) leftWithWindow.current = null;
            },
            {
              capture: true,
              once: true,
              signal: windowReturn.current.signal,
            },
          );
        }}
        onFocus={(e) => {
          const returning = leftWithWindow.current === e.target;
          leftWithWindow.current = null;
          if (returning || !long) return;
          const target = pressed.current;
          if (target instanceof Node && e.target.contains(target)) {
            return;
          }
          setOpen(true);
        }}
      >
        {/* measured unclamped, so opening and closing never changes the count */}
        <div ref={contentRef}>
          <Markdown tags={tags}>{body}</Markdown>
        </div>
      </div>
      {long && (
        <button
          ref={buttonRef}
          type="button"
          aria-expanded={open}
          aria-controls={bodyId}
          aria-label={`${action} of the comment by ${entry.actor.name}`}
          onClick={() => setOpen(!open)}
          // below lg the margins cancel the height the 44px target adds to the 28px one
          className="-ml-1 flex h-11 w-fit items-center gap-1 rounded-sm px-1 font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring max-lg:-mt-1.5 max-lg:-mb-3 max-lg:focus-visible:-outline-offset-2 lg:mt-0.5 lg:h-7 lg:focus-visible:outline-offset-2"
        >
          {action}
          <Chevron aria-hidden="true" className="size-3.5" />
        </button>
      )}
    </>
  );
  return (
    <>
      {hasText && text}
      {/* outside the fold: always there to see, and no part of the line count */}
      {files.length > 0 && (
        <CommentFiles
          files={files}
          onOpen={onShowImage}
          className={cn(
            hasText
              ? "mt-2.5"
              : // 8px under the name or the time, less what the entry itself leaves there
                files.some(isImage) && "mt-2 @xl:mt-1",
          )}
        />
      )}
    </>
  );
}

/**
 * The entry that set the item's ask in force, whose words the callout already shows: the
 * last wait entry, when it asked what the item asks now.
 */
function currentAskEntry(item: WebItemView): EntryView | undefined {
  const last = item.timeline.findLast(
    (e) => e.kind === "asked" || e.kind === "ask_cleared",
  );
  return last?.kind === "asked" &&
    waitingOnOf(item) === last.waitingOn &&
    item.ask === last.ask
    ? last
    : undefined;
}

/** One `<li>` of the timeline: what one author did in one minute, with at most one comment. */
type EntryGroup = {
  parts: [EntryView, ...EntryView[]];
  /** Whether it opens with the author's avatar and name, or carries on from the group above. */
  named: boolean;
};

const originalAuthor = (entry: EntryView) =>
  entry.kind === "comment" ? entry.comment.sourceAuthor : null;

/**
 * Entries in the order given. One joins the entry before it when the author, the "originally
 * by" name, the viewer's calendar day and the minute shown are the same and it brings no
 * second comment. The name comes back when any of the first three changes.
 */
function groupEntries(entries: EntryView[]): EntryGroup[] {
  const groups: EntryGroup[] = [];
  let before: EntryView | undefined;
  for (const entry of entries) {
    const sameRun =
      before !== undefined &&
      before.actor.id === entry.actor.id &&
      originalAuthor(before) === originalAuthor(entry) &&
      dayKey(before.createdAt) === dayKey(entry.createdAt);
    const group = groups.at(-1);
    if (
      group &&
      before &&
      sameRun &&
      formatAbsolute(before.createdAt) === formatAbsolute(entry.createdAt) &&
      !(entry.kind === "comment" && group.parts.some(isComment))
    ) {
      group.parts.push(entry);
    } else {
      groups.push({ parts: [entry], named: !sameRun });
    }
    before = entry;
  }
  return groups;
}

const isComment = (entry: EntryView): entry is CommentEntry =>
  entry.kind === "comment";

/**
 * One group. In a wide column the time sits left of the avatar and marks where the entry
 * starts, and a change that opens a named group shares the name's line; in a narrow one the
 * time comes under the name, with a change running on after it.
 */
function EntryGroupItem({
  group,
  current,
  tags,
  onShowImage,
  className,
}: {
  group: EntryGroup;
  current: EntryView | undefined;
  tags: ReturnType<typeof tagsOf>;
  onShowImage: (fileId: string) => void;
  className?: string;
}) {
  const { parts, named } = group;
  const [first] = parts;
  const source = originalAuthor(first);
  const alone = parts.length === 1;
  const opensWithComment = isComment(first);
  return (
    <li
      data-entry-id={alone ? first.id : undefined}
      className={cn(
        "flow-root @xl:grid @xl:grid-cols-[--spacing(21)_--spacing(5)_fit-content(60%)_minmax(0,1fr)] @xl:gap-x-2",
        className,
      )}
    >
      {named ? (
        <div className="flex items-start gap-2 leading-5 @xl:col-[2/4] @xl:row-start-1">
          <ActorAvatar
            actor={first.actor}
            size="xs"
            className="mt-px @xl:mt-0 @xl:size-5"
          />
          <p className="min-w-0 wrap-anywhere">
            {/* the gap trails each piece, so one that wraps starts flush with the name */}
            <span className="mr-1 font-medium last:mr-0">
              {first.actor.name}
            </span>{" "}
            <BotTitle actor={first.actor} wraps className="mr-1 last:mr-0" />
            {source && (
              <>
                {" "}
                <span className="text-2xs text-muted-foreground">
                  originally by {source}
                </span>
              </>
            )}
          </p>
        </div>
      ) : (
        <span className="sr-only">
          {first.actor.name}
          {source && ` originally by ${source}`}
        </span>
      )}{" "}
      <time
        dateTime={first.createdAt}
        className={cn(
          "block text-xs leading-[1lh] whitespace-nowrap text-muted-foreground @xl:col-start-1 @xl:row-start-1 @xl:mt-0",
          named && "mt-0.5 @xl:leading-5",
          !opensWithComment && "float-left mr-2 @xl:mr-0",
        )}
      >
        {formatAbsolute(first.createdAt)}
      </time>{" "}
      {parts.map((entry, i) => {
        const besideName = i === 0 && named && !isComment(entry);
        const place = cn(
          besideName
            ? "mt-0.5 @xl:col-start-4 @xl:row-start-1 @xl:mt-0 @xl:leading-5"
            : "mt-1 @xl:col-[3/-1]",
          i === 0 && !besideName && (named ? "mt-0.5 @xl:mt-1" : "@xl:mt-0"),
          i === 0 && !named && !opensWithComment && "mt-0",
          // under a Show more, whose own box already adds space
          i > 0 && "lg:[:has(>button:last-child)+&]:mt-0.5",
        );
        const id = alone ? undefined : entry.id;
        return isComment(entry) ? (
          <div key={entry.id} data-entry-id={id} className={place}>
            <Comment entry={entry} tags={tags} onShowImage={onShowImage} />
          </div>
        ) : (
          <p
            key={entry.id}
            data-entry-id={id}
            className={cn("wrap-anywhere text-muted-foreground", place)}
          >
            {changePhrase(entry, current)}
          </p>
        );
      })}
    </li>
  );
}

/** Oldest first, in the order the server sent. Space alone marks where an entry ends. */
function Timeline({
  item,
  shownImageId,
  onShowImage,
}: { item: WebItemView } & Pick<
  IssueViewProps,
  "shownImageId" | "onShowImage"
>) {
  const listRef = useRef<HTMLOListElement>(null);
  const current = currentAskEntry(item);
  const groups = groupEntries(
    // a kind this page has no words for shows nothing, not a bare time
    item.timeline.filter(
      (entry) => isComment(entry) || changePhrase(entry, current) !== null,
    ),
  );
  return (
    <>
      <ol ref={listRef}>
        {groups.map((group, i) => {
          const above = groups[i - 1];
          const onlyChanges =
            !group.parts.some(isComment) && !above?.parts.some(isComment);
          return (
            <EntryGroupItem
              key={group.parts[0].id}
              group={group}
              current={current}
              tags={tagsOf(item)}
              onShowImage={onShowImage}
              className={above && (onlyChanges ? "mt-3" : "mt-6")}
            />
          );
        })}
      </ol>
      <ImageViewer
        shownId={shownImageId}
        onShow={onShowImage}
        imagesWith={(fileId) =>
          item.timeline
            .flatMap((entry) =>
              isComment(entry) ? [entry.comment.files ?? []] : [],
            )
            .find((files) => files.some(({ id }) => id === fileId))
            ?.filter(isImage) ?? []
        }
        returnFocus={(fileId) =>
          [
            ...(listRef.current?.querySelectorAll<HTMLElement>(
              "[data-file-id]",
            ) ?? []),
          ].find((element) => element.dataset.fileId === fileId) ?? null
        }
      />
    </>
  );
}

function CommentBox({
  itemKey,
  viewer,
  onComment,
  pending,
  error,
}: {
  itemKey: string;
  viewer: { name: string };
  onComment: (body: string) => void;
  pending: boolean;
  error: ReactNode;
}) {
  const [body, setBody] = useState("");
  const [wasPending, setWasPending] = useState(pending);
  if (pending !== wasPending) {
    setWasPending(pending);
    // the comment landed: it is in the timeline now, so the box starts over
    if (!pending && !error) setBody("");
  }
  const fieldId = useId();
  const errorId = useId();
  const reasonId = useId();
  const empty = body.trim() === "";

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (empty || pending) return;
    onComment(body.trim());
  };

  return (
    <form onSubmit={submit} className="mt-10 flex flex-col">
      <label htmlFor={fieldId} className="mb-1.5 font-medium">
        Comment
      </label>
      <TagField
        itemKey={itemKey}
        id={fieldId}
        value={body}
        onValueChange={setBody}
        aria-describedby={errorId}
        aria-invalid={error ? true : undefined}
        className="min-h-21 resize-none text-sm"
      />
      <p id={errorId} role="status" className="mt-1 text-xs text-destructive">
        {error}
      </p>
      {/* below lg the reason runs on in the same sentence and the button takes its own row */}
      <div className="mt-1 text-muted-foreground lg:flex lg:flex-wrap lg:items-center lg:gap-x-2.5 lg:gap-y-2">
        <p className="min-w-0 flex-1 max-lg:inline">
          Commenting as {strong(viewer.name)}. Markdown works.
        </p>{" "}
        {empty && (
          <p id={reasonId} className="max-lg:inline lg:text-xs">
            Write something to post it
          </p>
        )}
        {/* aria-disabled, not disabled: the button keeps focus and its reason stays announced */}
        <Button
          type="submit"
          aria-disabled={empty || undefined}
          aria-describedby={empty ? reasonId : undefined}
          aria-busy={pending || undefined}
          className="max-lg:mt-3 max-lg:flex max-lg:w-full"
        >
          {pending ? "Commenting…" : "Comment"}
        </Button>
      </div>
    </form>
  );
}

/**
 * An item (issue, todo or note) as people see it: everything read-only except the comment box
 * at the end of the timeline. At 1440 a main column beside a 280px rail of Properties, Links, About
 * and Notes; below, one column in the order title, waiting callout or result, description,
 * properties, links, about, notes, activity, comment box.
 */
export function IssueView(props: IssueViewProps) {
  const { issue } = props;
  const activityId = useId();
  if (issue.status === "loading")
    return <IssueSkeleton className="px-4 py-4 lg:px-8 lg:py-6" />;
  if (issue.status === "not_found") return <NotFoundPanel />;
  if (issue.status === "error") {
    return <IssueError issueKey={props.issueKey} onRetry={props.onRetry} />;
  }
  const data = issue.data;
  return (
    <div className="flex flex-col lg:grid lg:grid-cols-[minmax(0,--spacing(190))_--spacing(70)] lg:grid-rows-[auto_auto_auto_auto_auto_auto_1fr] lg:gap-x-12 lg:px-8 lg:py-6">
      <Header issue={data} />
      <WaitingCallout issue={data} answers={props.answers} />
      <Result issue={data} />
      <ParkedCallout issue={data} />
      {data.description.trim() !== "" && (
        <Markdown tags={tagsOf(data)} className="px-4 py-3.5 lg:mt-4 lg:p-0">
          {data.description}
        </Markdown>
      )}
      <ItemDependencies item={data} className="px-4 py-3.5 lg:mt-5.5 lg:p-0" />
      <aside className="lg:col-start-2 lg:row-span-7 lg:row-start-1">
        <Properties issue={data} />
        <Links links={data.links} />
        <ItemRefs heading="About" items={data.about} />
        <NotesAbout item={data} />
      </aside>
      <section
        aria-labelledby={activityId}
        className="px-4 py-3.5 lg:mt-5.5 lg:p-0"
      >
        <h2 id={activityId} className="mb-2.5 font-medium">
          Activity
        </h2>
        {/* its own column's width, not the viewport's: at 1024 the rail leaves it about 390px */}
        <div className="@container">
          <Timeline
            item={data}
            shownImageId={props.shownImageId}
            onShowImage={props.onShowImage}
          />
        </div>
        <CommentBox
          itemKey={data.key}
          viewer={props.viewer}
          onComment={props.onComment}
          pending={props.commentPending}
          error={props.commentError}
        />
      </section>
    </div>
  );
}
