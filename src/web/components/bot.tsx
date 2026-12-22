import { CheckIcon, XIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { ActorAvatar } from "@/components/actor";
import {
  AppLink,
  RowLink,
  textLinkFocus,
  textLinkTap,
} from "@/components/app-link";
import { modes, peers } from "@/components/bot-access-messaging";
import { actionKeys, actions, levels } from "@/components/bot-access-scope";
import { RowTime } from "@/components/feed";
import { byId } from "@/components/messages";
import {
  EmptyState,
  ErrorState,
  LoadingRegion,
  NotFoundPanel,
  SkeletonBlock,
} from "@/components/states";
import { KeyPill, TeamBadge } from "@/components/text";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type {
  WebActorView,
  WebBotContactView,
  WebBotPageView,
} from "@/lib/api-types";
import { counted } from "@/lib/counted";
import type { Loadable } from "@/lib/loadable";
import { paths } from "@/lib/paths";
import { formatAbsolute } from "@/lib/time";
import { useMinuteClock } from "@/lib/use-minute-clock";
import { useRetry } from "@/lib/use-retry";
import { cn } from "@/lib/utils";

/**
 * The shell heading on a bot's page, as `headingKind="breadcrumb"` (the page has its own
 * h1): `People / Bots / Alpha` at 1440, the name alone below, where the shell's `back`
 * leads to the list. Until the bot has loaded, `People / Bots` at every width.
 */
export function BotBreadcrumb({ name }: { name?: string }) {
  const link = cn(textLinkFocus, textLinkTap, "hover:text-foreground");
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span
        className={cn(
          "flex items-center gap-2 font-normal text-muted-foreground",
          name && "max-lg:hidden",
        )}
      >
        <AppLink href={paths.people} className={link}>
          People
        </AppLink>
        <span aria-hidden="true">/</span>
        <AppLink href={paths.bots} className={link}>
          Bots
        </AppLink>
        {name && <span aria-hidden="true">/</span>}
      </span>
      {name && <span className="truncate">{name}</span>}
    </span>
  );
}

function BotHeader({
  bot,
  lastActiveAt,
}: Pick<WebBotPageView, "bot" | "lastActiveAt">) {
  return (
    <header className="flex items-start gap-3">
      <ActorAvatar actor={bot} size="lg" loading="eager" />
      <div className="min-w-0">
        <h1
          // takes focus after Try again
          tabIndex={-1}
          className={cn(
            textLinkFocus,
            "text-lg leading-tight font-semibold wrap-anywhere lg:text-xl",
          )}
        >
          {bot.name}
        </h1>
        {bot.title && (
          <p className="text-xs wrap-anywhere text-muted-foreground">
            {bot.title}
          </p>
        )}
        <p className="mt-0.5 flex flex-wrap gap-x-2 text-xs">
          <span className="text-muted-foreground">Last change or message</span>{" "}
          {lastActiveAt ? (
            <time dateTime={lastActiveAt}>{formatAbsolute(lastActiveAt)}</time>
          ) : (
            <span>Never</span>
          )}
        </p>
      </div>
    </header>
  );
}

function SectionHeading({
  id,
  children,
  note,
}: {
  id: string;
  children: string;
  note?: string;
}) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-2">
      <h2 id={id} className="text-base font-semibold">
        {children}
      </h2>
      {note && <span className="text-muted-foreground">{note}</span>}
    </div>
  );
}

const factGrid = "grid grid-cols-2 content-start gap-x-5 gap-y-5";
const factColumns =
  "lg:grid-cols-[--spacing(60)_--spacing(76)_minmax(0,1fr)] lg:gap-x-10";

function Fact({
  term,
  wide,
  children,
}: {
  term: string;
  /** Takes both columns below lg. */
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={cn("min-w-0", wide && "max-lg:col-span-2")}>
      <dt className="mb-1.5 text-xs text-muted-foreground">{term}</dt>
      {children}
    </div>
  );
}

function Value({ muted, children }: { muted?: boolean; children: ReactNode }) {
  return (
    <dd
      className={cn(
        "flex min-h-6.5 flex-wrap items-center gap-x-2 wrap-anywhere lg:min-h-6",
        muted && "text-muted-foreground",
      )}
    >
      {children}
    </dd>
  );
}

function ProductsFact({
  products,
  allProducts,
  wide,
}: Pick<WebBotPageView, "products" | "allProducts"> & { wide: boolean }) {
  return (
    <Fact term="Products" wide={wide}>
      {allProducts && <Value>All products</Value>}
      {products.map((product) => (
        <Value key={product.key}>
          <span className="min-w-0">{product.name}</span>{" "}
          <KeyPill>{product.key}</KeyPill>
          {product.kind === "team" && (
            <>
              {" "}
              <TeamBadge />
            </>
          )}
          {product.owned && (
            <>
              {" "}
              <span className="text-xs text-muted-foreground">Owner</span>
            </>
          )}
        </Value>
      ))}
      {!allProducts && products.length === 0 && <Value muted>None</Value>}
    </Fact>
  );
}

function ProjectFacts({ page }: { page: WebBotPageView }) {
  const { allProjects, projects, productProjects } = page;
  if (allProjects || projects.length + productProjects.length === 0)
    return (
      <Fact term="Projects">
        <Value muted={!allProjects}>
          {allProjects ? "All projects" : "None"}
        </Value>
      </Fact>
    );
  return (
    <>
      {projects.length > 0 && (
        <Fact
          term={
            page.liveKeys > 1 ? "Projects on its keys" : "Projects on its key"
          }
        >
          {projects.map((project) => (
            <Value key={project.slug}>{project.name}</Value>
          ))}
        </Fact>
      )}
      {productProjects.length > 0 && (
        <Fact term="Projects through its products" wide>
          <dd className="-mt-0.5 mb-1.5 text-xs text-muted-foreground">
            {page.actions.includes("comments")
              ? "Can view and comment on other products' items there, not change them."
              : "Can view other products' items there, not comment on or change them."}
          </dd>
          {productProjects.map((project) => (
            <Value key={project.slug}>{project.name}</Value>
          ))}
        </Fact>
      )}
    </>
  );
}

function ActionsFact({ allowed }: { allowed: WebBotPageView["actions"] }) {
  return (
    <Fact term="Actions">
      {actionKeys.map((action) => {
        const can = allowed.includes(action);
        const Mark = can ? CheckIcon : XIcon;
        return (
          <dd
            key={action}
            className={cn(
              "flex min-h-6.5 items-center gap-2 lg:min-h-6",
              !can && "text-muted-foreground",
            )}
          >
            <Mark aria-hidden="true" className="size-3.5 shrink-0" />
            <span>
              {!can && <span className="sr-only">Not allowed: </span>}
              {actions[action]}
            </span>
          </dd>
        );
      })}
    </Fact>
  );
}

function MessagingFacts({
  messaging: { mode, allBots, bots },
  wakes,
}: Pick<WebBotPageView, "messaging" | "wakes">) {
  return (
    <>
      <Fact term="Messaging">
        <Value>
          {mode !== "off" && allBots
            ? `${modes[mode]} · ${peers.all}`
            : modes[mode]}
        </Value>
        {mode !== "off" && !allBots && (
          <Value muted>
            {bots.length > 0
              ? `${peers.scoped}: ${bots.join(", ")}`
              : "No bots listed"}
          </Value>
        )}
      </Fact>
      <Fact term="New message">
        <Value>{wakes ? "Wakes it" : "Doesn't wake it"}</Value>
      </Fact>
    </>
  );
}

function HandlerFact({ handler }: Pick<WebBotPageView, "handler">) {
  return (
    <Fact term="Works for" wide>
      <Value muted={!handler}>{handler ?? "Not set"}</Value>
    </Fact>
  );
}

/** Everything a bot's live keys allow together, read only. */
function CanDo({ page }: { page: WebBotPageView }) {
  const { level, liveKeys, handler } = page;
  const headingId = useId();
  const note = [
    level === "all" && levels.all,
    liveKeys > 1 && `${liveKeys} live keys combined`,
  ]
    .filter(Boolean)
    .join(", ");
  const messaging = (
    <>
      <MessagingFacts messaging={page.messaging} wakes={page.wakes} />
      <HandlerFact handler={handler} />
    </>
  );
  return (
    <section aria-labelledby={headingId} className="mt-8 lg:mt-9">
      <SectionHeading id={headingId} note={note}>
        Can do
      </SectionHeading>
      {level === "none" && (
        <>
          <p className="mt-3.5">No access</p>
          <p className="mt-0.5 text-muted-foreground">
            No live key, so it can't do anything in trail.
          </p>
          {handler && (
            <dl className="mt-5">
              <HandlerFact handler={handler} />
            </dl>
          )}
        </>
      )}
      {level === "inbox" && (
        <>
          <p className="mt-3.5">
            Inbox and messaging only. No product or project access.
          </p>
          <dl className={cn(factGrid, factColumns, "mt-5")}>{messaging}</dl>
        </>
      )}
      {(level === "all" || level === "scoped") && (
        <div className={cn("mt-3.5 grid gap-y-5 lg:mt-4", factColumns)}>
          <dl className={cn(factGrid, "lg:grid-cols-1")}>
            <ProductsFact
              products={page.products}
              allProducts={page.allProducts}
              wide={!page.allProjects && page.projects.length === 0}
            />
            <ProjectFacts page={page} />
          </dl>
          <dl>
            <ActionsFact allowed={page.actions} />
          </dl>
          <dl className={cn(factGrid, "lg:grid-cols-1")}>{messaging}</dl>
        </div>
      )}
    </section>
  );
}

const FIRST_ROWS = 10;

const count = (n: number) => n.toLocaleString("en-US");

function MessagesLink({
  bot,
  contact,
  className,
  children,
}: {
  bot: WebActorView;
  contact: WebBotContactView;
  className?: string;
  children: string;
}) {
  return (
    <AppLink
      href={paths.conversation(...byId(bot.id, contact.bot.id))}
      aria-label={`${counted(contact.messages, "message")} between ${bot.name} and ${contact.bot.name}`}
      // over the row's own link
      className={cn(
        textLinkFocus,
        "relative text-foreground underline decoration-muted-foreground underline-offset-3",
        className,
      )}
    >
      {children}
    </AppLink>
  );
}

function CountCell({ n, children }: { n: number; children?: ReactNode }) {
  return (
    <TableCell className={cn(cell, "text-right")}>
      {n === 0 ? (
        <span className="text-muted-foreground">0</span>
      ) : (
        (children ?? count(n))
      )}
    </TableCell>
  );
}

const head = "h-8 px-0 pr-6 last:pr-0";
const cell = "px-0 pr-6 last:pr-0";

type ContactsProps = {
  bot: WebActorView;
  contacts: WebBotContactView[];
  now: Date;
};

function ContactsTable({ bot, contacts, now }: ContactsProps) {
  return (
    <Table className="w-auto">
      <TableHeader className="[&_tr]:border-b">
        <TableRow className="border-border">
          <TableHead className={head}>Bot</TableHead>
          {["Total", "Messages", "Items", "Comments", "Last contact"].map(
            (label) => (
              <TableHead key={label} className={cn(head, "text-right")}>
                {label}
              </TableHead>
            ),
          )}
        </TableRow>
      </TableHeader>
      <TableBody>
        {contacts.map((contact) => (
          <TableRow key={contact.bot.id} className="relative h-11">
            <TableCell className={cn(cell, "whitespace-normal")}>
              <div className="flex items-center gap-2.5">
                <ActorAvatar actor={contact.bot} size="md" />
                <RowLink
                  href={paths.bot(contact.bot.id)}
                  className="max-w-48 font-medium wrap-anywhere"
                >
                  {contact.bot.name}
                </RowLink>
              </div>
            </TableCell>
            <TableCell className={cn(cell, "text-right font-medium")}>
              {count(contact.total)}
            </TableCell>
            <CountCell n={contact.messages}>
              <MessagesLink bot={bot} contact={contact}>
                {count(contact.messages)}
              </MessagesLink>
            </CountCell>
            <CountCell n={contact.items} />
            <CountCell n={contact.comments} />
            <TableCell
              className={cn(cell, "text-right text-xs text-muted-foreground")}
            >
              <RowTime iso={contact.lastAt} now={now} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function ContactsList({ bot, contacts, now }: ContactsProps) {
  return (
    <>
      <div className="flex h-8 items-center justify-between border-b text-xs text-muted-foreground">
        <span>Bot</span>
        <span>Total, last contact</span>
      </div>
      <ul>
        {contacts.map((contact) => (
          <li
            key={contact.bot.id}
            className="relative flex gap-2.5 border-b border-rule py-3 last:border-b-0"
          >
            <ActorAvatar actor={contact.bot} size="md" />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <div className="flex items-baseline justify-between gap-3">
                <RowLink
                  href={paths.bot(contact.bot.id)}
                  className="min-w-0 font-medium wrap-anywhere"
                >
                  {contact.bot.name}
                </RowLink>{" "}
                <span className="font-medium">{count(contact.total)}</span>
              </div>{" "}
              <div className="flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
                {contact.messages > 0 && (
                  // the tap area reaches past the line without making it taller
                  <MessagesLink
                    bot={bot}
                    contact={contact}
                    className={cn(textLinkTap, "-my-3.5")}
                  >
                    {counted(contact.messages, "message")}
                  </MessagesLink>
                )}{" "}
                {contact.items > 0 && (
                  <span>{counted(contact.items, "item")}</span>
                )}{" "}
                {contact.comments > 0 && (
                  <span>{counted(contact.comments, "comment")}</span>
                )}{" "}
                <span className="ml-auto">
                  <RowTime iso={contact.lastAt} now={now} />
                </span>
              </div>
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

/**
 * The bots this one has the most contact with, in the order given: ten, then the rest
 * once asked for. A table at 1440, a list below.
 */
function WorksWith({
  bot,
  contacts,
}: {
  bot: WebActorView;
  contacts: WebBotContactView[];
}) {
  const headingId = useId();
  const now = useMinuteClock(undefined);
  const [all, setAll] = useState(false);
  const lists = useRef<HTMLDivElement>(null);
  const more = contacts.length - FIRST_ROWS;

  // Show more goes once pressed, so focus moves to the first bot it brought. The table or
  // the list is hidden at each width, and `focus()` skips a hidden link.
  useEffect(() => {
    if (!all) return;
    const nth = `:nth-child(${FIRST_ROWS + 1}) a`;
    const links = lists.current?.querySelectorAll<HTMLElement>(
      `tbody tr${nth}, li${nth}`,
    );
    for (const link of links ?? []) {
      link.focus();
      if (document.activeElement === link) return;
    }
  }, [all]);

  if (contacts.length === 0)
    return (
      <section aria-labelledby={headingId} className="mt-11">
        <SectionHeading id={headingId}>Works with</SectionHeading>
        <EmptyState
          title="No bots yet"
          description={`Bots show up here once they and ${bot.name} work on the same item or write to each other.`}
        />
      </section>
    );

  const shown = {
    bot,
    now,
    contacts: all ? contacts : contacts.slice(0, FIRST_ROWS),
  };
  return (
    <section aria-labelledby={headingId} className="mt-11">
      <SectionHeading id={headingId} note={counted(contacts.length, "bot")}>
        Works with
      </SectionHeading>
      <p className="mt-1 mb-2 max-w-146 text-xs text-muted-foreground lg:mb-3">
        All-time messages, items created for each other, and comments on each
        other's items. Bots with only unanswered messages aren't listed.
      </p>
      {/* as wide as the table, so the button centres on it */}
      <div ref={lists} className="lg:w-fit lg:max-w-full">
        <div className="max-lg:hidden">
          <ContactsTable {...shown} />
        </div>
        <div className="lg:hidden">
          <ContactsList {...shown} />
        </div>
        {more > 0 && !all && (
          <div className="flex justify-center pt-4">
            <Button variant="outline" size="sm" onClick={() => setAll(true)}>
              Show {more} more
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}

function BotSkeleton() {
  return (
    <LoadingRegion className="flex flex-col gap-9">
      <div className="flex items-center gap-3">
        <SkeletonBlock className="size-9" />
        <SkeletonBlock className="h-4 w-40" />
      </div>
      <div className={cn("grid gap-y-5", factColumns)}>
        {[0, 1, 2].map((column) => (
          <div
            key={column}
            className={cn("flex flex-col gap-3", column > 0 && "max-lg:hidden")}
          >
            <SkeletonBlock className="w-20" />
            <SkeletonBlock className="w-4/5" />
            <SkeletonBlock className="w-3/5" />
          </div>
        ))}
      </div>
      <div className="flex flex-col gap-4">
        {[0, 1, 2, 3].map((row) => (
          <SkeletonBlock key={row} className="w-full lg:w-3/5" />
        ))}
      </div>
    </LoadingRegion>
  );
}

/**
 * One bot's page: when it was last active, what it can do, then the bots it works with.
 * `not_found` is a missing bot.
 */
export function BotView({
  status,
  bot: page,
  onRetry,
}: {
  status: Loadable<unknown>["status"] | "not_found";
  /** Here once `status` is ready. */
  bot: WebBotPageView | undefined;
  onRetry: () => void;
}) {
  const retry = useRetry(status, onRetry);
  if (status === "not_found") return <NotFoundPanel />;
  return (
    <div className="w-full px-4 pt-5 pb-6 lg:p-6">
      <div className="mx-auto max-w-220">
        {status === "loading" && <BotSkeleton />}
        {status === "error" && (
          <ErrorState
            title="Couldn't load this bot"
            description="Check your connection, then try again."
            onRetry={retry}
          />
        )}
        {page && (
          <>
            <BotHeader bot={page.bot} lastActiveAt={page.lastActiveAt} />
            <CanDo page={page} />
            <WorksWith bot={page.bot} contacts={page.worksWith} />
          </>
        )}
      </div>
    </div>
  );
}
