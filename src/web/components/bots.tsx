import { SearchIcon } from "lucide-react";
import { type ReactNode, useId, useRef } from "react";
import { ActorAvatar, actorNameGroup, BotTitle } from "@/components/actor";
import { RowLink } from "@/components/app-link";
import { levels } from "@/components/bot-access-scope";
import { RowTime } from "@/components/feed";
import { FilterSelect } from "@/components/filter-select";
import {
  EmptyState,
  ErrorState,
  ListSkeleton,
  panelAction,
} from "@/components/states";
import { KeyPill } from "@/components/text";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { WebBotLevel, WebBotRowView } from "@/lib/api-types";
import { matchesBot } from "@/lib/bot-search";
import type { Loadable } from "@/lib/loadable";
import { paths } from "@/lib/paths";
import { useMinuteClock } from "@/lib/use-minute-clock";
import { useRetry } from "@/lib/use-retry";
import { cn } from "@/lib/utils";

const accessOptions: { value: WebBotLevel; label: string }[] = [
  { value: "all", label: levels.all },
  { value: "scoped", label: levels.scoped },
  { value: "inbox", label: levels.inbox },
  { value: "none", label: "No access" },
];

/** "1 bot", "15 bots". */
export const botCount = (n: number) => `${n} bot${n === 1 ? "" : "s"}`;

// sized to their content; what the column has left over stays at its right
const tracks =
  "lg:grid lg:grid-cols-[--spacing(7)_--spacing(32)_--spacing(42)_--spacing(40)_--spacing(36)] lg:gap-x-5";

const PILLS = 5;

/** What a bot reaches, in one cell: its level, or the products and projects its keys name. */
export function BotAccessCell({
  row,
}: {
  row: Pick<WebBotRowView, "level" | "allProducts" | "products" | "projects">;
}) {
  if (row.level === "none")
    return <span className="text-muted-foreground">No access</span>;
  if (row.level !== "scoped") return <span>{levels[row.level]}</span>;
  if (row.allProducts)
    return (
      <span className="flex flex-wrap gap-x-2">
        <span>All products</span>{" "}
        <span className="text-muted-foreground">some actions</span>
      </span>
    );
  const more = row.products.length - PILLS;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 lg:gap-y-0.5">
      {row.products.length > 0 && (
        <span className="flex flex-wrap items-center gap-x-1 gap-y-0.5 lg:w-full">
          {row.products.slice(0, PILLS).map((product) => (
            // the space keeps the keys apart in copied text; flex draws none
            <span key={product.key} className="flex">
              <KeyPill>{product.key}</KeyPill>{" "}
            </span>
          ))}
          {more > 0 && (
            <span className="ml-1 text-muted-foreground">{more} more</span>
          )}
        </span>
      )}{" "}
      {row.projects.map((project) => (
        <span key={project.slug} className="min-w-0 wrap-anywhere">
          {project.name} <span className="text-muted-foreground">
            project
          </span>{" "}
        </span>
      ))}
    </span>
  );
}

function WorksWithCell({ worksWith }: Pick<WebBotRowView, "worksWith">) {
  const { total, top } = worksWith;
  const more = total - top.length;
  return (
    <span className="min-w-0 text-xs lg:text-sm">
      <span className="text-muted-foreground lg:sr-only">Works with </span>
      {top.length === 0 && (
        <span className="text-muted-foreground lg:inline-block lg:first-letter:uppercase">
          no bots yet
        </span>
      )}
      {top.map((name, i) => {
        const last = i === top.length - 1;
        return (
          <span key={name}>
            {/* whole until it alone is wider than the column */}
            <span
              className={cn(
                "inline-block max-w-full wrap-anywhere",
                last && more > 0 && "mr-1",
              )}
            >
              {name}
              {!last && ","}
            </span>
            {!last && " "}
          </span>
        );
      })}
      {more > 0 && (
        <>
          {" "}
          <span className="inline-block text-muted-foreground">
            {more} more
          </span>
        </>
      )}
    </span>
  );
}

function BotRow({ row, now }: { row: WebBotRowView; now: Date }) {
  const { bot } = row;
  return (
    <li
      className={cn(
        "relative isolate mx-4 flex gap-2.5 border-b border-rule py-3 last:border-b-0",
        "before:absolute before:inset-y-0 before:-inset-x-4 before:-z-10 hover:before:bg-muted lg:before:-inset-x-3",
        "lg:mx-0 lg:min-h-13 lg:items-center lg:py-1.25",
        tracks,
      )}
    >
      <ActorAvatar actor={bot} size="md" />
      <div className="flex min-w-0 flex-1 flex-col gap-1 lg:contents">
        <div className="flex items-baseline justify-between gap-3 lg:contents">
          <span
            className={cn(
              actorNameGroup,
              "items-baseline gap-x-2 lg:-ml-2.5 lg:max-w-none lg:flex-col lg:items-start lg:gap-0",
            )}
          >
            <RowLink
              href={paths.bot(bot.id)}
              className="max-w-full min-w-0 font-medium wrap-anywhere"
            >
              {bot.name}
            </RowLink>{" "}
            <BotTitle actor={bot} className="lg:max-w-full" />
          </span>{" "}
          <span className="shrink-0 text-xs whitespace-nowrap text-muted-foreground lg:order-1">
            {row.lastActiveAt ? (
              <RowTime iso={row.lastActiveAt} now={now} />
            ) : (
              "Never"
            )}
          </span>
        </div>{" "}
        <BotAccessCell row={row} /> <WorksWithCell worksWith={row.worksWith} />
      </div>
    </li>
  );
}

function ClearButton({
  onClick,
  children,
}: {
  onClick: () => void;
  children: string;
}) {
  return (
    <Button
      variant="outline"
      size="sm"
      className={panelAction}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

/**
 * The Bots tab: every bot, what it reaches, whom it works with and when it was last active,
 * each row a link to the bot's page. The search and the access filter narrow the rows in the
 * order given; the caller holds both.
 */
export function BotsView({
  tabs,
  status,
  bots,
  query,
  access,
  onQueryChange,
  onAccessChange,
  onClear,
  onRetry,
}: {
  tabs: ReactNode;
  status: Loadable<unknown>["status"];
  bots: WebBotRowView[];
  /** As typed. */
  query: string;
  /** Null for any. */
  access: WebBotLevel | null;
  onQueryChange: (query: string) => void;
  onAccessChange: (access: WebBotLevel | null) => void;
  /** Clears the search and the access filter together. */
  onClear: () => void;
  onRetry: () => void;
}) {
  const now = useMinuteClock(undefined);
  const searchId = useId();
  const controls = useRef<HTMLDivElement>(null);
  const retry = useRetry(status, onRetry);

  const loading = status === "loading";
  const wanted = query.trim();
  const rows = bots.filter(
    (row) =>
      (!access || row.level === access) && (!wanted || matchesBot(row, wanted)),
  );
  const narrowed = wanted !== "" || access !== null;
  const accessLabel = accessOptions.find((o) => o.value === access)?.label;

  // the empty state's button goes once pressed, so focus moves to the control it cleared
  const clearAndFocus = (clear: () => void, control: string) => {
    clear();
    controls.current?.querySelector<HTMLElement>(control)?.focus();
  };

  return (
    <div className="w-full pt-3 lg:px-6 lg:py-6">
      <div className="mx-auto flex max-w-220 flex-col">
        {tabs}
        {status === "error" && (
          <ErrorState
            title="Couldn't load bots"
            description="Check your connection, then try again."
            onRetry={retry}
          />
        )}
        {status === "ready" && bots.length === 0 && (
          <EmptyState
            title="No bots yet"
            description="A bot shows up here once it has a key."
          />
        )}
        {(loading || bots.length > 0) && (
          <div ref={controls} className="mt-5 flex gap-3 px-4 lg:mt-6 lg:px-0">
            <div className="flex min-w-0 flex-1 flex-col gap-1.5 lg:w-80 lg:flex-none">
              <label htmlFor={searchId} className="w-fit font-medium">
                Search
              </label>
              <div className="relative">
                <SearchIcon
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 left-2.5 my-auto size-4 text-muted-foreground"
                />
                <Input
                  id={searchId}
                  type="search"
                  placeholder="Name or product"
                  value={query}
                  onChange={(event) => onQueryChange(event.target.value)}
                  disabled={loading}
                  className="pl-8"
                />
              </div>
            </div>
            <div className="w-35 shrink-0 lg:w-42">
              <FilterSelect
                label="Filter by access"
                fieldLabel="Access"
                allLabel="Any access"
                options={accessOptions.map((option) => ({
                  ...option,
                  after: option.value !== access && (
                    <>
                      {" "}
                      <span className="ml-auto text-2xs text-muted-foreground">
                        {
                          bots.filter((row) => row.level === option.value)
                            .length
                        }
                      </span>
                    </>
                  ),
                }))}
                value={access}
                onChange={(value) => onAccessChange(value)}
                disabled={loading}
              />
            </div>
          </div>
        )}
        {loading && <ListSkeleton className="px-4 lg:px-0" />}
        {status === "ready" && bots.length > 0 && (
          <>
            <p role="status" className="sr-only">
              {narrowed && botCount(rows.length)}
            </p>
            {rows.length > 0 ? (
              <>
                <div
                  className={cn(
                    "mx-4 mt-3 flex h-8 items-center justify-between border-b text-xs text-muted-foreground lg:mx-0 lg:mt-5 lg:justify-start",
                    tracks,
                  )}
                >
                  {narrowed ? (
                    <span aria-hidden="true" className="lg:col-span-2">
                      {botCount(rows.length)}
                    </span>
                  ) : (
                    <span className="lg:col-span-2">Bot</span>
                  )}
                  <span className="max-lg:hidden">Access</span>
                  <span className="max-lg:hidden">Works with most</span>
                  <span>Last change or message</span>
                </div>
                <ul aria-label="Bots">
                  {rows.map((row) => (
                    <BotRow key={row.bot.id} row={row} now={now} />
                  ))}
                </ul>
              </>
            ) : wanted ? (
              <EmptyState
                title={`No bots match “${wanted}”`}
                description="Try a name, title, product or project."
                action={
                  <ClearButton
                    onClick={() =>
                      clearAndFocus(
                        access ? onClear : () => onQueryChange(""),
                        "input[type=search]",
                      )
                    }
                  >
                    {access ? "Clear search and access" : "Clear search"}
                  </ClearButton>
                }
              />
            ) : (
              <EmptyState
                title={`No bots with “${accessLabel}”`}
                action={
                  <ClearButton
                    onClick={() =>
                      clearAndFocus(
                        () => onAccessChange(null),
                        "[role=combobox]",
                      )
                    }
                  >
                    Show any access
                  </ClearButton>
                }
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}
