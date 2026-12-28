import {
  FolderIcon,
  PackageIcon,
  SearchIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { AppLink } from "@/components/app-link";
import { EmptyState, SkeletonBlock } from "@/components/states";
import {
  type IssueStatus,
  type ItemType,
  ParkedMark,
  StatusIcon,
  statusLabel,
  TypeIcon,
  typeLabel,
  WaitingAsk,
  WaitingMark,
  waitingOnOf,
} from "@/components/status";
import { KeyPill, KeyText } from "@/components/text";
import type { SearchView } from "@/lib/api-types";
import { paths } from "@/lib/paths";
import { formatUntil } from "@/lib/time";

export type SearchResultsProps = {
  /** What the search box holds now. */
  query: string;
  /** The query `results` and `status` answer; while it trails `query` the panel shows loading. */
  answeredQuery: string;
  /** Visible products, projects and items matching `answeredQuery`; null before the first answer. */
  results: SearchView | null;
  status: "loading" | "error" | "ready";
};

// the popover surface, as the stock menus draw it; it scrolls inside whatever height
// the caller's flex-column slot allows
const panel =
  "flex min-h-0 flex-col overflow-y-auto overscroll-contain rounded-xl bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10";

const row =
  "flex h-8 items-center gap-2 rounded-md px-2 hover:bg-accent focus-visible:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring max-lg:h-11";

// a row that grows past one line, its glyphs on the first
const itemRow =
  "flex min-h-8 items-start gap-2 rounded-md px-2 py-1.5 hover:bg-accent focus-visible:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring max-lg:min-h-11 max-lg:py-3";

/**
 * The search box's results, drawn in the shell's `searchResults` slot at both widths:
 * one list of products (package glyph), projects (folder glyph), then items (status
 * glyph and type glyph, as list rows draw them), each a link reachable by Tab from the
 * box. Following one ends the search: the shell clears the box, so there is no callback
 * here.
 */
export function SearchResults({
  query,
  answeredQuery,
  results,
  status,
}: SearchResultsProps) {
  const shown =
    query.trim() !== answeredQuery.trim()
      ? "loading"
      : status === "ready"
        ? results
        : status;
  return (
    <div className={panel}>
      {/* one region across every state, so each change of outcome is announced */}
      <p role="status" className="sr-only">
        {announcement(shown)}
      </p>
      {shown === "loading" || shown === "error" || shown === null ? (
        <SearchResultsPlaceholder
          status={shown === "error" ? "error" : "loading"}
        />
      ) : (
        <SearchResultsBody results={shown} />
      )}
    </div>
  );
}

type Results = NonNullable<SearchResultsProps["results"]>;

/**
 * How an item's link begins, the type its glyph shows only by sight: `Issue`, `Todo`,
 * `Note`, or `Archived note` once a note is archived.
 */
const typeName = (type: ItemType, status: IssueStatus) =>
  type === "note" && status === "archived"
    ? `${statusLabel(status)} note`
    : typeLabel(type);

function announcement(shown: Results | "loading" | "error" | null): string {
  if (shown === "loading" || shown === null) return "Loading";
  if (shown === "error") return "Couldn't search";
  const count =
    shown.products.length + shown.projects.length + shown.items.length;
  if (count === 0) return "No results";
  return count === 1 ? "1 result" : `${count} results`;
}

function SearchResultsPlaceholder({ status }: { status: "loading" | "error" }) {
  if (status === "error") {
    return (
      <EmptyState
        icon={TriangleAlertIcon}
        title="Couldn't search"
        description="Check your connection, then try again."
        className="py-4"
      />
    );
  }
  return (
    <div className="flex flex-col gap-2.5 p-2">
      <SkeletonBlock className="w-3/5" />
      <SkeletonBlock className="w-4/5" />
      <SkeletonBlock className="w-2/5" />
    </div>
  );
}

function SearchResultsBody({ results }: { results: Results }) {
  if (
    results.products.length === 0 &&
    results.projects.length === 0 &&
    results.items.length === 0
  ) {
    return (
      <EmptyState
        icon={SearchIcon}
        title="No results"
        description="Try another word."
        className="py-4"
      />
    );
  }
  return (
    <ul aria-label="Search results">
      {results.products.map((product) => (
        <li key={product.key}>
          <AppLink
            href={paths.product(product.key)}
            // spans with no space between would be read as one word: "trailTRL"
            aria-label={`${product.name} ${product.key}`}
            className={row}
          >
            <PackageIcon
              aria-hidden="true"
              className="size-3.5 shrink-0 text-muted-foreground"
            />
            <span className="truncate">{product.name}</span>
            <KeyPill>{product.key}</KeyPill>
          </AppLink>
        </li>
      ))}
      {results.projects.map((project) => (
        <li key={project.slug}>
          <AppLink href={paths.project(project.slug)} className={row}>
            <FolderIcon
              aria-hidden="true"
              className="size-3.5 shrink-0 text-muted-foreground"
            />
            <span className="truncate">{project.name}</span>
          </AppLink>
        </li>
      ))}
      {results.items.map((issue) => (
        <li key={issue.key}>
          <AppLink
            href={paths.issue(issue.key)}
            aria-label={itemName(issue)}
            className={itemRow}
          >
            <span className="flex h-lh items-center gap-2">
              <StatusIcon status={issue.status} />
              <TypeIcon type={issue.type} decorative />
            </span>
            <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
              <span className="flex max-w-full items-baseline gap-2">
                <KeyText>{issue.key}</KeyText>
                <span className="min-w-0 wrap-anywhere">{issue.title}</span>
                {issue.sourceKey && (
                  <KeyText className="font-normal">{issue.sourceKey}</KeyText>
                )}
              </span>
              <WaitingMark item={issue} />
              <ParkedMark item={issue} />
              <WaitingAsk item={issue} />
            </span>
          </AppLink>
        </li>
      ))}
    </ul>
  );
}

/** The row's name: type, key, title and old key, then whom it waits on and the ask, or until when it is parked. */
function itemName(issue: SearchView["items"][number]): string {
  const name = [
    typeName(issue.type, issue.status),
    issue.key,
    issue.title,
    issue.sourceKey,
  ]
    .filter(Boolean)
    .join(" ");
  const waitingOn = waitingOnOf(issue);
  if (waitingOn === null) {
    return issue.parkedUntil === null
      ? name
      : `${name}, parked until ${formatUntil(issue.parkedUntil, new Date())}`;
  }
  return issue.ask
    ? `${name}, waiting on ${waitingOn}: ${issue.ask}`
    : `${name}, waiting on ${waitingOn}`;
}
