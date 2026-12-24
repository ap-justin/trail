import { type QueryClient, QueryObserver } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, test, vi } from "vitest";
import { keys, waitingOnYouQuery } from "@/lib/queries";
import { RECONNECT_MS, WORK_SETTLE_MS } from "@/lib/use-live-feed";
import {
  meView,
  renderApp,
  serveFeed,
  serveWaitingOnYou,
  signedInAs,
} from "@/test/app";
import { FakeEventSource } from "@/test/event-source";
import { allProducts, alpha, statusEntry, trail } from "@/test/fixtures";
import { server } from "@/test/server";

/** Counts /waiting-on-you reads from here on. */
function countReads() {
  const reads = { count: 0 };
  server.use(
    http.get("/api/web/waiting-on-you", () => {
      reads.count += 1;
      return HttpResponse.json({ total: 0, groups: [] });
    }),
  );
  return reads;
}

/**
 * The feed at `/` with its stream open and waiting-on-you on screen, as the home page
 * mounts it; reads are counted once the first has settled.
 */
async function openFeed() {
  signedInAs("member");
  serveFeed([statusEntry("e1", new Date().toISOString())]);
  const { queryClient } = renderApp("/");
  watch(queryClient);
  await waitFor(() =>
    expect(document.querySelector('[data-entry-id="e1"]')).not.toBeNull(),
  );
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  const reads = countReads();
  FakeEventSource.current.open();
  return { queryClient, stream: FakeEventSource.current, reads };
}

let unwatch = () => {};
const watch = (queryClient: QueryClient) => {
  unwatch = new QueryObserver(queryClient, waitingOnYouQuery).subscribe(
    () => {},
  );
};

afterEach(() => {
  unwatch();
  vi.useRealTimers();
});

describe("waiting on you, live", () => {
  test("a waiting event reads it again", async () => {
    const { stream, reads } = await openFeed();
    stream.waiting(JSON.stringify({ productKey: "TRL" }));
    await waitFor(() => expect(reads.count).toBe(1));
  });

  test("a work event alone doesn't, even once the read it does cause has landed", async () => {
    const { queryClient, stream, reads } = await openFeed();
    // a work event's own read is Working now's, one settle later: the window a
    // wrongly wired waiting-on-you read would also fire in
    const workingNow = { count: 0 };
    server.use(
      http.get("/api/web/working-now", () => {
        workingNow.count += 1;
        return HttpResponse.json({ total: 0, entries: [] });
      }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    stream.work(JSON.stringify({ productKey: "TRL" }));
    // twice the settle: a waiting read debounced longer than a work one would still be pending at one
    act(() => vi.advanceTimersByTime(2 * WORK_SETTLE_MS));
    // restoring real timers drops what is queued, so nothing may be left to drop
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    await waitFor(() => expect(workingNow.count).toBe(1));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(reads.count).toBe(0);
  });

  test("a reset reads it again, since waiting events are never replayed", async () => {
    const { stream, reads } = await openFeed();
    stream.reset();
    await waitFor(() => expect(reads.count).toBe(1));
  });

  test("an access event drops what it showed at once, then reads it again", async () => {
    const { queryClient, stream } = await openFeed();
    expect(queryClient.getQueryData(keys.waitingOnYou)).toBeDefined();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reads = { count: 0 };
    server.use(
      http.get("/api/web/waiting-on-you", async () => {
        reads.count += 1;
        await held;
        return HttpResponse.json({ total: 0, groups: [] });
      }),
    );
    act(() => {
      stream.dispatchEvent(new MessageEvent("access", { data: "{}" }));
    });
    // it may list a revoked product's items until the read answers
    expect(queryClient.getQueryData(keys.waitingOnYou)).toBeUndefined();
    await waitFor(() => expect(reads.count).toBe(1));
    release();
    await waitFor(() =>
      expect(queryClient.getQueryData(keys.waitingOnYou)).toBeDefined(),
    );
  });

  test("/me answering with other products reads it again", async () => {
    const { queryClient, reads } = await openFeed();
    server.use(
      http.get("/api/web/me", () =>
        HttpResponse.json({
          ...meView("member"),
          products: [...allProducts, { key: "ATL", name: "Atlas" }],
        }),
      ),
    );
    await act(() => queryClient.refetchQueries({ queryKey: keys.me }));
    await waitFor(() => expect(reads.count).toBe(1));
  });

  test("a first stream that closes before opening reads it again on the retry", async () => {
    signedInAs("member");
    serveFeed([statusEntry("e1", new Date().toISOString())]);
    const { queryClient } = renderApp("/");
    watch(queryClient);
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const reads = countReads();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    FakeEventSource.current.fail({ closed: true });
    act(() => vi.advanceTimersByTime(RECONNECT_MS));
    vi.useRealTimers();
    FakeEventSource.current.open();
    await waitFor(() => expect(reads.count).toBe(1));
  });
});

test("the home page shows what waits on the viewer above the feed", async () => {
  signedInAs("member");
  serveWaitingOnYou({
    total: 1,
    groups: [
      {
        product: trail,
        items: [
          {
            key: "TRL-67",
            title: "Rotate the bot keys",
            type: "todo",
            product: trail,
            waitingOn: "Maya",
            ask: "Say go once the key is in.",
            waitingSince: new Date().toISOString(),
            choices: null,
            waitingSetBy: alpha,
          },
        ],
      },
    ],
  });
  serveFeed([statusEntry("e1", new Date().toISOString())]);
  renderApp("/");
  const section = await screen.findByRole("region", {
    name: /^Waiting on you/,
  });
  expect(
    within(section).getByRole("link", { name: "TRL-67 Rotate the bot keys" }),
  ).toBeInTheDocument();
});
