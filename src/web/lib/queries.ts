import {
  hashKey,
  infiniteQueryOptions,
  MutationCache,
  type Query,
  QueryCache,
  QueryClient,
  type QueryClientConfig,
  type QueryKey,
  queryOptions,
  skipToken,
} from "@tanstack/react-query";
import {
  ApiError,
  api,
  type FeedFilter,
  type ItemQuery,
  type ProjectItemQuery,
} from "@/lib/api";
import type {
  MeView,
  WebItemListView,
  WebProjectItemsView,
  WebProjectView,
} from "@/lib/api-types";

/**
 * A query nothing on screen shows: no observer, or only disabled ones, as a section's list is
 * while its tab hides it. Not Query's `inactive` alone: a `skipToken` query's observers are
 * always disabled, though the page still shows its data.
 */
export const isOffScreen = (query: Query) =>
  query.getObserversCount() === 0 ||
  (!query.isActive() && query.options.queryFn !== skipToken);

export const keys = {
  me: ["me"] as const,
  products: ["products"] as const,
  product: (key: string) => ["product", key] as const,
  productItems: (key: string, { type, status, waitingOn }: ItemQuery) =>
    ["product", key, "items", type, status, waitingOn] as const,
  productNoteCounts: (key: string) => ["product", key, "note-counts"] as const,
  productStatusUpdates: (key: string) =>
    ["product", key, "status-updates"] as const,
  projects: ["projects"] as const,
  project: (slug: string) => ["project", slug] as const,
  projectItems: (
    slug: string,
    { product, type, status, waitingOn }: ProjectItemQuery,
  ) => ["project", slug, "items", product, type, status, waitingOn] as const,
  projectNoteCounts: (slug: string, product: string | null) =>
    ["project", slug, "note-counts", product] as const,
  projectStatusUpdates: (slug: string) =>
    ["project", slug, "status-updates"] as const,
  issue: (key: string) => ["issue", key] as const,
  feed: (filter: FeedFilter) => ["feed", filter] as const,
  workingNow: ["working-now"] as const,
  waitingOnYou: ["waiting-on-you"] as const,
  search: (q: string) => ["search", q] as const,
  botAccess: (id: string) => ["bot-access", id] as const,
  people: ["people"] as const,
  bots: ["bots"] as const,
  bot: (id: string) => ["bot", id] as const,
  serverInvites: ["server-invites"] as const,
  conversations: ["conversations"] as const,
  conversation: (a: string, b: string) => ["conversation", a, b] as const,
};

/**
 * Reads pages in order until one has no `nextCursor` or `max` pages are in; never empty.
 * `onFirstPage` sees the first page as soon as it arrives. Each read gets `signal`, so a
 * read the query abandons stops at the page in flight.
 */
async function readPages<Page extends { nextCursor: string | null }>(
  read: (cursor: string | null, signal: AbortSignal) => Promise<Page>,
  max: number,
  signal: AbortSignal,
  onFirstPage?: (page: Page) => void,
): Promise<Page[]> {
  const pages: Page[] = [];
  let cursor: string | null = null;
  do {
    const page = await read(cursor, signal);
    if (pages.length === 0) onFirstPage?.(page);
    pages.push(page);
    cursor = page.nextCursor;
  } while (cursor !== null && pages.length < max);
  return pages;
}

/** Pages of projects the list reads before it stops: the list screen has no Load more. */
export const PROJECT_PAGES_MAX = 10;

/** Every project the viewer can see, newest first, up to `PROJECT_PAGES_MAX` pages. */
export const projectsQuery = queryOptions({
  queryKey: keys.projects,
  queryFn: async ({ signal }): Promise<WebProjectView[]> =>
    (await readPages(api.projects, PROJECT_PAGES_MAX, signal)).flatMap(
      (p) => p.items,
    ),
});

/** Pages of a product's or project's items the page reads before it stops: neither has Load more. */
export const ITEM_PAGES_MAX = 10;

type ItemCounts = WebItemListView["counts"];
type NoteCounts = ItemCounts["notes"];

const CURRENT_NOTES = {
  type: "note",
  status: "current",
  waitingOn: null,
} as const;

/**
 * Writes a list's counts and, when its current or archived notes or its issues and todos
 * moved, marks the current notes stale, so the Notes section's rows refetch: a note archived
 * or made an issue while another is filed leaves the current count as it was. A change no
 * count shows (a note restored as another is archived, a note retitled) waits for the next
 * notes read. The notes list's own read skips that, as it is the fresh read.
 */
function writeNoteCounts(
  client: QueryClient,
  countsKey: QueryKey,
  notesKey: QueryKey,
  counts: ItemCounts,
  isNotesList: boolean,
) {
  const last = client.getQueryData<ItemCounts>(countsKey);
  client.setQueryData(countsKey, counts);
  if (
    !isNotesList &&
    last !== undefined &&
    (last.notes.current !== counts.notes.current ||
      last.notes.archived !== counts.notes.archived ||
      last.all.all !== counts.all.all)
  ) {
    // a notes read in flight began with this list's, as a focus or reconnect rereads both,
    // so it is kept rather than thrown away for a second one
    void client.invalidateQueries(
      { queryKey: notesKey, exact: true },
      { cancelRefetch: false },
    );
  }
}

const isCurrentNotes = ({ type, status, waitingOn }: ItemQuery) =>
  type === CURRENT_NOTES.type &&
  status === CURRENT_NOTES.status &&
  waitingOn === CURRENT_NOTES.waitingOn;

/**
 * Whether `previous`, the list an observer last showed, is another filter's. One under this
 * list's own key was dropped from the cache, as an access event drops the lists off screen,
 * and may hold a revoked product's rows.
 */
const isAnotherList = (
  queryKey: QueryKey,
  previous: Pick<Query, "queryHash"> | undefined,
) => previous !== undefined && previous.queryHash !== hashKey(queryKey);

/**
 * A product's items under `filters`, every page up to `ITEM_PAGES_MAX`, as one list. A
 * `nextCursor` left set means the cap cut the list short.
 */
export const productItemsQuery = (key: string, filters: ItemQuery) =>
  queryOptions({
    queryKey: keys.productItems(key, filters),
    queryFn: async ({ client, signal }): Promise<WebItemListView> =>
      (
        await readPages(
          (cursor, signal) => api.productItems(key, filters, cursor, signal),
          ITEM_PAGES_MAX,
          signal,
          (page) =>
            writeNoteCounts(
              client,
              keys.productNoteCounts(key),
              keys.productItems(key, CURRENT_NOTES),
              page.counts,
              isCurrentNotes(filters),
            ),
        )
      ).reduce((read, page) => ({
        ...page,
        items: [...read.items, ...page.items],
      })),
    // the same product's last list while the next filter's loads, so tabs and counts stay
    // put: the view filters rows by the active filters, and a product's counts and waitingOn
    // options don't follow type, status or waitingOn
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === key &&
      isAnotherList(keys.productItems(key, filters), previousQuery)
        ? previous
        : undefined,
  });

type ItemGroup = WebProjectItemsView["groups"][number];

/** The next page continues the last group, so a product split across two pages is one group again. */
function joinGroups(read: ItemGroup[], page: ItemGroup[]): ItemGroup[] {
  const last = read.at(-1);
  const [first, ...rest] = page;
  if (!last || !first || last.product.key !== first.product.key) {
    return [...read, ...page];
  }
  return [
    ...read.slice(0, -1),
    { ...first, items: [...last.items, ...first.items] },
    ...rest,
  ];
}

/**
 * A project's item groups under `filters`, every page up to `ITEM_PAGES_MAX`, as one set of
 * groups. A `nextCursor` left set means the cap cut the groups short.
 */
export const projectItemsQuery = (slug: string, filters: ProjectItemQuery) =>
  queryOptions({
    queryKey: keys.projectItems(slug, filters),
    queryFn: async ({ client, signal }): Promise<WebProjectItemsView> =>
      (
        await readPages(
          (cursor, signal) => api.projectItems(slug, filters, cursor, signal),
          ITEM_PAGES_MAX,
          signal,
          (page) =>
            writeNoteCounts(
              client,
              keys.projectNoteCounts(slug, filters.product),
              keys.projectItems(slug, {
                ...CURRENT_NOTES,
                product: filters.product,
              }),
              page.counts,
              isCurrentNotes(filters),
            ),
        )
      ).reduce((read, page) => ({
        ...page,
        groups: joinGroups(read.groups, page.groups),
      })),
    // the same project and product's last list while the next type, status or waitingOn loads,
    // for its counts and waitingOn options, which follow only the product filter; a group's
    // count follows every filter, so the caller shows none of its groups
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === slug &&
      previousQuery.queryKey[3] === filters.product &&
      isAnotherList(keys.projectItems(slug, filters), previousQuery)
        ? previous
        : undefined,
  });

const selectNotes = (counts: ItemCounts) => counts.notes;

/**
 * A product's note counts as the first page of any of its lists last read them, so they
 * arrive before a long list's later pages; never fetched on their own.
 */
export const productNoteCountsQuery = (key: string) =>
  queryOptions<ItemCounts, Error, NoteCounts>({
    queryKey: keys.productNoteCounts(key),
    queryFn: skipToken,
    select: selectNotes,
  });

/** A project's note counts under the product filter, as `productNoteCountsQuery` reads a product's. */
export const projectNoteCountsQuery = (slug: string, product: string | null) =>
  queryOptions<ItemCounts, Error, NoteCounts>({
    queryKey: keys.projectNoteCounts(slug, product),
    queryFn: skipToken,
    select: selectNotes,
  });

/** Bots at work across the viewer's products, for the feed's Working now strip. */
export const workingNowQuery = queryOptions({
  queryKey: keys.workingNow,
  queryFn: api.workingNow,
  // the feed's stream re-reads it as bot work moves; a mount still reads, since no stream
  // ran while the viewer was off the feed
  refetchOnWindowFocus: false,
});

/** The open items in the viewer's products waiting on them, for the feed. */
export const waitingOnYouQuery = queryOptions({
  queryKey: keys.waitingOnYou,
  queryFn: api.waitingOnYou,
  // the feed's stream re-reads it on each `waiting` event, as it does Working now
  refetchOnWindowFocus: false,
});

// "always": a read made offline fails and can be tried again, rather than waiting out of
// sight for the connection; it turns off the reread on reconnect, so that is set back on
const botsNetwork = {
  networkMode: "always",
  refetchOnReconnect: true,
} as const;

/** Every bot with its reach, for the Bots tab and the count on it. */
export const botsQuery = queryOptions({
  queryKey: keys.bots,
  queryFn: api.bots,
  ...botsNetwork,
});

export const botQuery = (id: string) =>
  queryOptions({
    queryKey: keys.bot(id),
    queryFn: () => api.bot(id),
    ...botsNetwork,
  });

const nextCursor = (page: { nextCursor: string | null }) => page.nextCursor;

/**
 * How long messages read stay fresh. A refetch of an infinite query re-reads every loaded
 * page one after another, so without this each window focus costs a request per Load more.
 * No maxPages: it would drop the earliest loaded rows from a list that only pages forward.
 */
export const MESSAGES_STALE_MS = 60_000;

/** Every pair of bots that has exchanged messages, newest first, a page at a time. */
export const conversationsQuery = infiniteQueryOptions({
  queryKey: keys.conversations,
  queryFn: ({ pageParam }) => api.conversations(pageParam),
  initialPageParam: null as string | null,
  getNextPageParam: nextCursor,
  staleTime: MESSAGES_STALE_MS,
});

/** Bots `a` and `b`'s messages, oldest first, a page at a time. */
export const conversationQuery = (a: string, b: string) =>
  infiniteQueryOptions({
    queryKey: keys.conversation(a, b),
    queryFn: ({ pageParam }) => api.conversation(a, b, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: nextCursor,
    staleTime: MESSAGES_STALE_MS,
  });

export const meQuery = queryOptions({
  queryKey: keys.me,
  queryFn: api.me,
  // the session can end in another tab or by the owner removing this person
  refetchOnWindowFocus: "always",
});

export const isMember = (me: MeView) =>
  me.state === "member" || me.state === "owner";

/** A 4xx won't change on a retry: a hidden project stays hidden, a lapsed session stays lapsed. */
const retry = (failures: number, error: Error) =>
  failures < 2 &&
  !(error instanceof ApiError && error.status >= 400 && error.status < 500);

/**
 * The app's cache. A 401 or 403 from any call means the session ended or the person was
 * removed, so `/me` is read again and the signed-in layout follows what it says.
 */
export function createQueryClient(config: QueryClientConfig = {}) {
  const recheckSession = (error: Error) => {
    if (
      error instanceof ApiError &&
      (error.status === 401 || error.status === 403)
    ) {
      void client.invalidateQueries({ queryKey: keys.me });
    }
  };
  // the order each query's read in flight, or last read, was asked in; a read restarted
  // while in flight keeps its first ask's place
  let asks = 0;
  const askedAt = new WeakMap<object, number>();
  const askedAfter = (query: object, earlier: object) =>
    (askedAt.get(query) ?? 0) > (askedAt.get(earlier) ?? 0);
  // the feed, Working now and waiting-on-you never refetch on focus, so when `/me` grants or
  // takes away a project, this re-reads them: the feed's rows and filter options come from
  // `/feed`, and no `work` or `waiting` event follows a membership change. A read asked after
  // this `/me` one already follows the access it reports, as the feed's `access` handler asks
  // for them after it
  let projectsSeen: string | undefined;
  const followProjects = (meRead: object) => {
    const me = client.getQueryData(meQuery.queryKey);
    if (!me || !isMember(me)) return;
    const projects = me.products
      .map((p) => p.key)
      .toSorted()
      .join("\u0000");
    if (projectsSeen !== undefined && projects !== projectsSeen) {
      const askedBeforeMe = (query: Query) => !askedAfter(query, meRead);
      void client.invalidateQueries({
        queryKey: ["feed"],
        predicate: askedBeforeMe,
      });
      void client.invalidateQueries({
        queryKey: keys.workingNow,
        predicate: askedBeforeMe,
      });
      void client.invalidateQueries({
        queryKey: keys.waitingOnYou,
        predicate: askedBeforeMe,
      });
    }
    projectsSeen = projects;
  };
  const queryCache = new QueryCache({
    onError: recheckSession,
    onSuccess: (_data, query) => {
      if (query.queryKey[0] === keys.me[0]) followProjects(query);
    },
  });
  queryCache.subscribe((event) => {
    if (event.type === "updated" && event.action.type === "fetch") {
      askedAt.set(event.query, ++asks);
    }
  });
  const client = new QueryClient({
    ...config,
    queryCache,
    mutationCache: new MutationCache({ onError: recheckSession }),
    defaultOptions: {
      ...config.defaultOptions,
      queries: { retry, ...config.defaultOptions?.queries },
    },
  });
  return client;
}
