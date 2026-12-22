import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { type ActorUpdate, applyActorUpdate } from "@/lib/actor-photos";
import { api } from "@/lib/api";
import { feedStreamHeld, useFeedStreamHeld } from "@/lib/feed-stream-holds";
import { isOffScreen, keys } from "@/lib/queries";
import { RECONNECT_MS } from "@/lib/use-live-feed";

const workflowPages = ["project", "projects", "product", "issue"];

/**
 * Keeps every signed-in page's photos and bot titles current, and has the pages that show
 * a workflow read again when an item, other than its comments, or a project's order changes:
 * an `only=actors` `/events` stream. The feed page's own stream carries photos and titles
 * too, and that page shows no workflow, so this one stays closed while a feed page holds it.
 */
export function useActorStream() {
  const queryClient = useQueryClient();
  const feedHeld = useFeedStreamHeld();
  const [attempt, setAttempt] = useState(0);
  // these events are never replayed: whatever changed between a drop and the next open
  // only a read brings back. Cleared by the open that reads it, and by the feed taking over.
  const dropped = useRef(false);
  const everOpened = useRef(false);

  const onActor = useEffectEvent((update: ActorUpdate) =>
    applyActorUpdate(queryClient, update),
  );
  const readEverything = useEffectEvent(() => {
    void queryClient.invalidateQueries();
  });
  // what this person may see changed: `/me`, the pages on screen and Working now (even off the
  // feed) are read again. Pages off screen are dropped, not invalidated, since an invalidated
  // page still paints its stale content, a revoked product's, on return
  const onAccess = useEffectEvent(() => {
    void queryClient.refetchQueries({
      queryKey: keys.workingNow,
      type: "inactive",
    });
    queryClient.removeQueries({
      predicate: (query) =>
        isOffScreen(query) && query.queryKey[0] !== keys.workingNow[0],
    });
    readEverything();
  });
  // the event names no item or project, so every page that shows workflow states is read again.
  // One that lands mid-read drops that read for a new one, as it may predate the change
  const onWorkflow = useEffectEvent(() => {
    void queryClient.invalidateQueries({
      predicate: ({ queryKey: [page] }) =>
        workflowPages.some((shown) => shown === page),
    });
  });
  const recheckSession = useEffectEvent(() => {
    void queryClient.invalidateQueries({ queryKey: keys.me });
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: a retry bumps `attempt` to open a new stream
  useEffect(() => {
    // the live store as well as the render's `feedHeld`: a feed page mounting in this
    // same commit took its hold in an effect after this render
    if (feedHeld || feedStreamHeld()) {
      // the feed's stream covers from here on
      dropped.current = false;
      return;
    }
    const source = new EventSource(api.actorEventsUrl());
    let retry: ReturnType<typeof setTimeout> | undefined;
    source.addEventListener("open", () => {
      if (dropped.current) readEverything();
      // the GitHub photo refresh `/me` starts usually lands before this first open, so its
      // notice reached no stream
      else if (!everOpened.current) recheckSession();
      dropped.current = false;
      everOpened.current = true;
    });
    source.addEventListener("error", () => {
      dropped.current = true;
      recheckSession();
      if (source.readyState === EventSource.CLOSED) {
        retry = setTimeout(() => setAttempt((n) => n + 1), RECONNECT_MS);
      }
    });
    source.addEventListener("actor", (event) => {
      onActor(JSON.parse((event as MessageEvent<string>).data) as ActorUpdate);
    });
    source.addEventListener("access", () => onAccess());
    source.addEventListener("workflow", () => onWorkflow());
    return () => {
      source.close();
      clearTimeout(retry);
    };
  }, [feedHeld, attempt]);
}
