import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useEffectEvent, useReducer, useRef, useState } from "react";
import {
  type ActorUpdate,
  applyActorUpdate,
  withActorUpdate,
} from "@/lib/actor-photos";
import { api, type FeedFilter, isNotFound } from "@/lib/api";
import type { EntryView, FeedView } from "@/lib/api-types";
import { holdFeedStream } from "@/lib/feed-stream-holds";
import { statusOf } from "@/lib/loadable";
import { isOffScreen, keys } from "@/lib/queries";

/** How long a row that arrived over the stream keeps its highlight. */
export const FRESH_MS = 2000;
/** The wait before opening a new stream once the browser has given up on one. */
export const RECONNECT_MS = 5000;
/**
 * How long Working now waits after a `work` event, and since-last-visit after a `progress` one,
 * before reading again, restarted by each one up to `WORK_WAIT_MAX_MS`: a claim
 * or a short run of quick writes is one read, made after the last of them landed.
 */
export const WORK_SETTLE_MS = 1000;
/**
 * The longest either waits from the first event its last read didn't cover, so a product
 * writing more often than the settle still has its strips read.
 */
export const WORK_WAIT_MAX_MS = 3000;

/** A read that waits for a run of events to settle, by the two limits above. */
function settledRead(read: () => void) {
  let settling: ReturnType<typeof setTimeout> | undefined;
  // set by the first event since the last read
  let due: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    clearTimeout(settling);
    clearTimeout(due);
    due = undefined;
  };
  const now = () => {
    cancel();
    read();
  };
  return {
    now,
    cancel,
    soon: () => {
      clearTimeout(settling);
      settling = setTimeout(now, WORK_SETTLE_MS);
      due ??= setTimeout(now, WORK_WAIT_MAX_MS);
    },
  };
}

/**
 * The feed filter values found naming something the viewer can no longer see. The filter
 * may have moved on while the check ran, so a caller clears only a filter still at its value.
 */
export type FilterGone = { actor?: string; product?: string; project?: string };

export type LiveConnection = "connecting" | "open" | "reconnecting";

type Arrivals = {
  /** The rows of the last `/feed` read that are on screen; null until the first read. */
  page: EntryView[] | null;
  /** Shown from the stream, newest first. */
  shown: EntryView[];
  /** Held while the viewer is scrolled away, newest first. */
  pending: EntryView[];
};

type ArrivalAction =
  | { type: "received"; entry: EntryView; hold: boolean }
  | { type: "read"; items: EntryView[]; hold: boolean }
  | { type: "show_pending" }
  | { type: "actor"; update: ActorUpdate }
  | { type: "clear" };

const noArrivals: Arrivals = { page: null, shown: [], pending: [] };

// a refetch after a gap brings rows newer than ones the stream already delivered;
// stable, so equal timestamps keep the order they came in
const newestFirst = (entries: EntryView[]) =>
  entries.toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

const idsOf = (...lists: EntryView[][]) =>
  new Set(lists.flat().map((e) => e.id));

function arrivals(state: Arrivals, action: ArrivalAction): Arrivals {
  switch (action.type) {
    case "received":
      return action.hold
        ? { ...state, pending: [action.entry, ...state.pending] }
        : { ...state, shown: [action.entry, ...state.shown] };
    case "read": {
      if (state.page === null || !action.hold) {
        return { ...state, page: action.items };
      }
      // a read while scrolled away holds what it brings, as the stream's rows are held
      const onScreen = idsOf(state.page, state.shown);
      const heldIds = idsOf(state.pending);
      const newcomers = action.items.filter(
        (e) => !onScreen.has(e.id) && !heldIds.has(e.id),
      );
      for (const e of newcomers) heldIds.add(e.id);
      return {
        ...state,
        page: action.items.filter((e) => !heldIds.has(e.id)),
        pending: newestFirst([...state.pending, ...newcomers]),
      };
    }
    case "show_pending":
      return {
        ...state,
        shown: [...state.pending, ...state.shown],
        pending: [],
      };
    case "actor":
      return withActorUpdate(state, action.update);
    case "clear":
      return noArrivals;
  }
}

/**
 * The feed under `filter`: the newest page from `/feed`, with entries from the
 * `/events` stream merged on top. The stream reopens when the filter changes.
 * `onFilterGone` runs when the filtered product or project turns out to be hidden or missing,
 * or the filtered bot is no longer among the feed's options, with the value that was.
 */
export function useLiveFeed(
  filter: FeedFilter,
  { onFilterGone }: { onFilterGone: (gone: FilterGone) => void },
) {
  const { actor, product, project, type } = filter;
  // rebuilt from the parts, so the effects below depend on values, not the caller's object
  const current = { actor, product, project, type };
  const queryClient = useQueryClient();
  const feed = useQuery({
    queryKey: keys.feed(current),
    queryFn: () => api.feed(current),
    // the stream keeps it current; a focus refetch would only repeat it
    refetchOnWindowFocus: false,
    // the filter options stay while another filter's page loads
    placeholderData: keepPreviousData,
  });

  const [state, dispatch] = useReducer(arrivals, noArrivals);
  const [freshIds, setFreshIds] = useState<ReadonlySet<string>>(new Set());
  const [connection, setConnection] = useState<LiveConnection>("connecting");
  const [attempt, setAttempt] = useState(0);
  const [atTop, setAtTop] = useState(true);
  // the gone-check running for this filter (`readFeedGone`); while it runs, a failed read shows
  // as loading, since a 404 is the filter on its way out and Retry would only 404 again
  const [goneCheck, setGoneCheck] = useState<{ filterKey: string } | null>(
    null,
  );
  // the last options `/feed` gave, so the chips still name the applied filter while a reset
  // read is out
  const [lastFilters, setLastFilters] = useState<FeedView["filters"] | null>(
    null,
  );
  const received = useRef(new Set<string>());
  // set by the first open under this filter; any later open follows a gap
  const opened = useRef(false);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  // per hook, not per stream: a filter change mid-wait still owes each strip its read
  const [workingNow] = useState(() =>
    settledRead(
      () => void queryClient.invalidateQueries({ queryKey: keys.workingNow }),
    ),
  );
  const [sinceLastVisit] = useState(() =>
    settledRead(
      () =>
        void queryClient.invalidateQueries({ queryKey: keys.sinceLastVisit }),
    ),
  );
  // once anything is held, later entries wait behind it so the order holds
  const hold = !atTop || state.pending.length > 0;

  const filterKey = `${actor}\u0000${product}\u0000${project}\u0000${type}`;
  const [shownFor, setShownFor] = useState(filterKey);
  const filterChanged = shownFor !== filterKey;
  if (filterChanged) {
    setShownFor(filterKey);
    dispatch({ type: "clear" });
    setFreshIds(new Set());
    setConnection("connecting");
    setAttempt(0);
    setGoneCheck(null);
    received.current = new Set();
    opened.current = false;
  }

  const loading = feed.isPending || feed.isPlaceholderData;
  const read = loading ? null : (feed.data?.items ?? null);
  const [readSeen, setReadSeen] = useState(read);
  // no page yet but a read already: Query had this feed cached, so `readSeen` started equal to it
  if (read && (filterChanged || read !== readSeen || state.page === null)) {
    setReadSeen(read);
    dispatch({ type: "read", items: read, hold });
  }

  const later = (ms: number, run: () => void) => {
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      run();
    }, ms);
    timers.current.add(timer);
  };

  if (feed.data && feed.data.filters !== lastFilters) {
    setLastFilters(feed.data.filters);
  }

  const readIds = idsOf(read ?? []);

  const onEntry = useEffectEvent((entry: EntryView) => {
    if (received.current.has(entry.id) || readIds.has(entry.id)) return;
    received.current.add(entry.id);
    dispatch({ type: "received", entry, hold });
    setFreshIds((ids) => new Set(ids).add(entry.id));
    later(FRESH_MS, () =>
      setFreshIds((ids) => {
        const next = new Set(ids);
        next.delete(entry.id);
        return next;
      }),
    );
  });

  /** Whether `/feed` under `filter` answers 404; read into the cache, so a filter left standing has its page. */
  const feedGone = async (filter: FeedFilter) => {
    try {
      await queryClient.fetchQuery({
        queryKey: keys.feed(filter),
        queryFn: () => api.feed(filter),
      });
      return false;
    } catch (error) {
      return error instanceof Error && isNotFound(error);
    }
  };

  const refetch = useEffectEvent(() => {
    void queryClient.invalidateQueries({ queryKey: keys.feed(current) });
  });
  const readWaitingOnYou = useEffectEvent(() => {
    void queryClient.invalidateQueries({ queryKey: keys.waitingOnYou });
  });
  const readStrips = useEffectEvent(() => {
    workingNow.now();
    sinceLastVisit.now();
    readWaitingOnYou();
  });
  const readEverything = useEffectEvent(() => {
    void queryClient.invalidateQueries();
  });
  // what this person may see changed, from `/me`'s products to the strips and the feed, read
  // again; these reads also serve one still settling after an event. Every page off screen is
  // dropped, so none can paint a revoked product's content on return: an invalidate only marks
  // those stale. The feed and the strips on screen start over too, the feed's rows and the
  // stream's alike, since any of them may be from a revoked product; a 404 on the read again is
  // a filter on one, cleared as on a close
  const onAccess = useEffectEvent((live: () => boolean) => {
    workingNow.cancel();
    sinceLastVisit.cancel();
    dispatch({ type: "clear" });
    setFreshIds(new Set());
    received.current = new Set();
    queryClient.removeQueries({ predicate: isOffScreen });
    // `/me` asked first, so the cache counts the feed and strip reads below as already
    // following the access it reports, and doesn't read them a second time
    void queryClient.invalidateQueries({ queryKey: keys.me });
    void queryClient.resetQueries({
      queryKey: keys.feed(current),
      exact: true,
    });
    void queryClient.resetQueries({ queryKey: keys.workingNow, exact: true });
    void queryClient.resetQueries({ queryKey: keys.waitingOnYou, exact: true });
    void queryClient.resetQueries({
      queryKey: keys.sinceLastVisit,
      exact: true,
    });
    // everything else, `/me` left in flight: a restart would ask it again
    void queryClient.invalidateQueries({
      predicate: (query) => query.queryKey[0] !== keys.me[0],
    });
    void readFeedGone(live);
  });
  const onActor = useEffectEvent((update: ActorUpdate) => {
    dispatch({ type: "actor", update });
    applyActorUpdate(queryClient, update);
  });
  const recheckSession = useEffectEvent(() => {
    void queryClient.invalidateQueries({ queryKey: keys.me });
  });
  // whether /feed under this filter now 404s, meaning a filtered product or project this person
  // lost: asked after the server closes the stream on a 4xx, since EventSource never exposes the
  // status, and after an access event on a stream left open.
  // `live` turns false once the stream is torn down: a check answering after the viewer left
  // the feed, or moved its filter, must not pull them back
  const readFeedGone = useEffectEvent(async (live: () => boolean) => {
    const check = { filterKey };
    setGoneCheck(check);
    // a filter found gone keeps the check until the filter moves, so no error paints first
    const settle = () => setGoneCheck((c) => (c === check ? null : c));
    if (!(await feedGone(current)) || !live()) return settle();
    // with both set, the 404 doesn't say which: each alone answers for itself
    if (product !== null && project !== null) {
      const [productGone, projectGone] = await Promise.all([
        feedGone({ actor, product, project: null, type }),
        feedGone({ actor, product: null, project, type }),
      ]);
      if ((productGone || projectGone) && live()) {
        onFilterGone({
          ...(productGone && { product }),
          ...(projectGone && { project }),
        });
      } else settle();
    } else if (product !== null || project !== null) {
      onFilterGone({
        product: product ?? undefined,
        project: project ?? undefined,
      });
    } else settle();
  });

  useEffect(() => {
    const source = new EventSource(
      api.eventsUrl({ actor, product, project, type }),
    );
    let retry: ReturnType<typeof setTimeout> | undefined;
    let live = true;
    source.addEventListener("open", () => {
      setConnection("open");
      // a new stream starts from now: read what the gap missed, photos and titles included,
      // since `actor` events are never replayed
      if (opened.current) readEverything();
      else if (attempt > 0) {
        refetch();
        readStrips();
      }
      opened.current = true;
    });
    source.addEventListener("error", () => {
      setConnection("reconnecting");
      // a stream that ends can mean the session did, or this person was removed
      recheckSession();
      if (source.readyState === EventSource.CLOSED) {
        void readFeedGone(() => live);
        retry = setTimeout(() => setAttempt((n) => n + 1), RECONNECT_MS);
      }
    });
    source.addEventListener("message", (event) => {
      onEntry(JSON.parse(event.data) as EntryView);
    });
    source.addEventListener("actor", (event) => {
      onActor(JSON.parse((event as MessageEvent<string>).data) as ActorUpdate);
    });
    // bot work started or stopped in a visible product, whatever this stream's filter
    source.addEventListener("work", workingNow.soon);
    // an item reached or left in progress or done in a visible product, whatever this stream's filter
    source.addEventListener("progress", sinceLastVisit.soon);
    // a wait set, changed or cleared in a visible product, whatever this stream's filter
    source.addEventListener("waiting", () => {
      readWaitingOnYou();
      // the ask alone may bring up Mark as seen, which covers only what was read: no wait here
      sinceLastVisit.now();
    });
    source.addEventListener("access", () => onAccess(() => live));
    // the server fell too far behind to replay what this stream missed
    source.addEventListener("reset", () => {
      refetch();
      readStrips();
      recheckSession();
    });
    return () => {
      live = false;
      source.close();
      clearTimeout(retry);
    };
  }, [actor, product, project, type, attempt, workingNow, sinceLastVisit]);

  // the options list every bot acting in a visible product, whatever the filter
  const actorOptions =
    feed.isSuccess && !loading ? feed.data.filters.actors : null;
  const goneActor =
    actor !== null &&
    actorOptions !== null &&
    !actorOptions.some((a) => a.id === actor)
      ? actor
      : null;
  const actorGone = useEffectEvent((gone: string) =>
    onFilterGone({ actor: gone }),
  );
  useEffect(() => {
    if (goneActor !== null) actorGone(goneActor);
  }, [goneActor]);

  // the shell's own stream stays closed while this one carries the actor changes
  useEffect(() => holdFeedStream(), []);

  useEffect(() => {
    const scheduled = timers.current;
    return () => {
      for (const timer of scheduled) clearTimeout(timer);
      workingNow.cancel();
      sinceLastVisit.cancel();
    };
  }, [workingNow, sinceLastVisit]);

  const shownIds = new Set(state.shown.map((e) => e.id));
  const settled = statusOf(feed);
  const filterLeaving =
    settled === "error" && goneCheck?.filterKey === filterKey;
  // only the applied values: the rest may name a product just taken away
  const appliedOptions = lastFilters && {
    actors: lastFilters.actors.filter((a) => a.id === actor),
    products: lastFilters.products.filter((p) => p.key === product),
    projects: lastFilters.projects.filter((p) => p.slug === project),
  };

  return {
    status: loading || filterLeaving ? "loading" : settled,
    entries: newestFirst([
      ...state.shown,
      ...(state.page ?? []).filter((e) => !shownIds.has(e.id)),
    ]),
    freshIds,
    connection,
    pendingCount: state.pending.length,
    showPending: () => dispatch({ type: "show_pending" }),
    setAtTop,
    filters: feed.data?.filters ??
      appliedOptions ?? { actors: [], products: [], projects: [] },
    retry: () => void feed.refetch(),
  };
}
