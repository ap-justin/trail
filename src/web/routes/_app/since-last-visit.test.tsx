import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, test, vi } from "vitest";
import type {
  WebSinceLastVisitView,
  WebWaitingOnYouView,
} from "@/lib/api-types";
import { keys } from "@/lib/queries";
import { WORK_SETTLE_MS } from "@/lib/use-live-feed";
import {
  meView,
  renderApp,
  serveFeed,
  serveSinceLastVisit,
  serveWaitingOnYou,
  signedInAs,
} from "@/test/app";
import { FakeEventSource } from "@/test/event-source";
import {
  allProducts,
  alpha,
  sinceLastVisitView,
  statusEntry,
  trail,
} from "@/test/fixtures";
import { server } from "@/test/server";

type Group = WebSinceLastVisitView["groups"][number];

const jobSearch = { key: "JOB", name: "Job search" };

const group = (
  status: Group["status"],
  product: Group["product"],
  numbers: number[],
  total = numbers.length,
): Group => ({
  status,
  product,
  total,
  items: numbers.map((n) => ({
    key: `${product.key}-${n}`,
    title: `Title ${n}`,
  })),
});

const oneFinished = {
  finished: 1,
  groups: [group("done", trail, [7])],
} satisfies Partial<WebSinceLastVisitView>;

/** The home page with its stream open, once every read has landed. */
async function openHome(
  view: Partial<WebSinceLastVisitView> = {},
  waiting?: WebWaitingOnYouView,
) {
  signedInAs("member");
  serveFeed([statusEntry("e1", new Date().toISOString())]);
  serveSinceLastVisit(view);
  if (waiting) serveWaitingOnYou(waiting);
  const app = renderApp("/");
  await waitFor(() =>
    expect(document.querySelector('[data-entry-id="e1"]')).not.toBeNull(),
  );
  await waitFor(() => expect(app.queryClient.isFetching()).toBe(0));
  FakeEventSource.current.open();
  return { ...app, stream: FakeEventSource.current };
}

/** The server from here on: a mark is recorded and answered with `after`, which later reads give too. */
function serveMark(after: Partial<WebSinceLastVisitView> = {}) {
  const marked: unknown[] = [];
  server.use(
    http.post("/api/web/since-last-visit", async ({ request }) => {
      marked.push(await request.json());
      serveSinceLastVisit(after);
      return HttpResponse.json(sinceLastVisitView(after));
    }),
  );
  return marked;
}

const strip = () => screen.queryByRole("region", { name: /^New since/ });
const openStrip = () => screen.findByRole("region", { name: /^New since/ });
const markButton = () => screen.getByRole("button", { name: "Mark as seen" });
const linkNames = (region: HTMLElement) =>
  within(region)
    .getAllByRole("link")
    .map((link) => link.textContent);

afterEach(() => {
  vi.useRealTimers();
});

describe("new since", () => {
  test("lists what was finished, then what was started, per product with its true count", async () => {
    await openHome({
      finished: 141,
      started: 1,
      groups: [
        group("done", trail, [7, 5], 140),
        group("done", jobSearch, [3]),
        group("in_progress", trail, [9]),
      ],
    });
    const region = await openStrip();
    expect(region).toHaveTextContent("141 finished, 1 started");
    expect(
      within(region)
        .getAllByRole("heading", { level: 3 })
        .map((h) => h.textContent),
    ).toEqual([
      "trail TRL 140 finished",
      "Job search JOB 1 finished",
      "trail TRL 1 started",
    ]);
    expect(linkNames(region)).toEqual([
      "TRL-7 Title 7",
      "TRL-5 Title 5",
      "JOB-3 Title 3",
      "TRL-9 Title 9",
    ]);
    expect(
      within(region).getByRole("link", { name: "TRL-7 Title 7" }),
    ).toHaveAttribute("href", "/products/TRL/7");
  });

  test("nothing finished, started or newly asked leaves no strip, and an item that moves brings it", async () => {
    const { stream } = await openHome();
    expect(strip()).toBeNull();
    serveSinceLastVisit(oneFinished);
    stream.reset();
    expect(await openStrip()).toHaveTextContent("1 finished");
  });

  test("shows five items, and Show more opens the rest", async () => {
    const user = userEvent.setup();
    await openHome({
      finished: 6,
      started: 2,
      groups: [
        group("done", trail, [1, 2, 3, 4, 5, 6]),
        group("in_progress", jobSearch, [1, 2]),
      ],
    });
    const region = await openStrip();
    expect(within(region).getAllByRole("link")).toHaveLength(5);
    expect(within(region).queryByText("Job search")).toBeNull();
    await user.click(
      within(region).getByRole("button", { name: "Show 3 more" }),
    );
    expect(within(region).getAllByRole("link")).toHaveLength(8);
    expect(within(region).getByText("Job search")).toBeInTheDocument();
    expect(region).not.toHaveTextContent("not shown");
  });

  test("the opened list says how many the server left out", async () => {
    const user = userEvent.setup();
    await openHome({
      finished: 46,
      groups: [group("done", trail, [1, 2, 3, 4, 5, 6], 46)],
    });
    const region = await openStrip();
    await user.click(
      within(region).getByRole("button", { name: "Show 1 more" }),
    );
    expect(within(region).getByText("40 more not shown")).toBeInTheDocument();
  });
});

describe("marking it seen", () => {
  test("sends how far the page had read, then the strip goes, focus moves to the filters and it is said", async () => {
    const user = userEvent.setup();
    await openHome({ ...oneFinished, seq: 512 });
    await openStrip();
    const marked = serveMark();
    markButton().focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(strip()).toBeNull());
    expect(marked).toEqual([{ seq: 512 }]);
    await waitFor(() =>
      expect(
        screen.getByRole("group", { name: "Filter the feed" }),
      ).toHaveFocus(),
    );
    expect(
      screen
        .getAllByRole("status")
        .some((status) => status.textContent === "Marked as seen"),
    ).toBe(true);
  });

  test("what landed meanwhile stays, with its button and the focus on it", async () => {
    const user = userEvent.setup();
    await openHome(oneFinished);
    const region = await openStrip();
    serveMark({ finished: 1, groups: [group("done", trail, [8])] });
    await user.click(markButton());
    await waitFor(() => expect(linkNames(region)).toEqual(["TRL-8 Title 8"]));
    // let the effects run: the one that moves the focus must not while the strip stays
    await act(async () => {});
    expect(markButton()).toHaveFocus();
  });

  test("a read already out when it is marked can't put the strip back", async () => {
    const user = userEvent.setup();
    const { queryClient, stream } = await openHome(oneFinished);
    await openStrip();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get("/api/web/since-last-visit", async () => {
        await held;
        return HttpResponse.json(sinceLastVisitView(oneFinished));
      }),
    );
    stream.reset();
    await waitFor(() =>
      expect(queryClient.isFetching({ queryKey: keys.sinceLastVisit })).toBe(1),
    );
    serveMark();
    await user.click(markButton());
    await waitFor(() => expect(strip()).toBeNull());
    release();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(strip()).toBeNull();
  });

  test("a failure is said beside the button, which can be pressed again", async () => {
    const user = userEvent.setup();
    await openHome(oneFinished);
    const region = await openStrip();
    server.use(
      http.post("/api/web/since-last-visit", () => HttpResponse.error()),
    );
    await user.click(markButton());
    expect(await within(region).findByRole("alert")).toHaveTextContent(
      "Couldn't reach trail. Check your connection, then try again.",
    );
    serveMark();
    await user.click(markButton());
    await waitFor(() => expect(strip()).toBeNull());
  });
});

describe("New on what waits on you", () => {
  const ask = (key: string, waitingSince: string) => ({
    key,
    title: `Title of ${key}`,
    type: "todo" as const,
    product: trail,
    waitingOn: "Justin",
    ask: "Pick one",
    waitingSince,
    choices: null,
    waitingSetBy: alpha,
  });
  const waiting: WebWaitingOnYouView = {
    total: 3,
    groups: [
      {
        product: trail,
        items: [
          ask("TRL-1", "2026-11-10T09:00:00.000Z"),
          ask("TRL-3", "2026-11-10T10:00:00.000Z"),
          ask("TRL-2", "2026-11-10T11:00:00.000Z"),
        ],
      },
    ],
  };
  const isNew = (key: string) =>
    within(
      document.querySelector<HTMLElement>(
        `[data-item-key="${key}"]`,
      ) as HTMLElement,
    ).queryByText("New") !== null;

  test("only an ask made after askedAfter carries New, not one made at that exact time, until it is marked seen", async () => {
    const user = userEvent.setup();
    await openHome(
      { ...oneFinished, askedAfter: "2026-11-10T10:00:00.000Z" },
      waiting,
    );
    await openStrip();
    expect(["TRL-1", "TRL-3", "TRL-2"].map(isNew)).toEqual([
      false,
      false,
      true,
    ]);
    serveMark({ askedAfter: "2026-11-10T12:00:00.000Z" });
    await user.click(markButton());
    await waitFor(() => expect(isNew("TRL-2")).toBe(false));
  });

  test("a new ask can be marked seen when nothing was finished or started", async () => {
    const user = userEvent.setup();
    await openHome({ askedAfter: "2026-11-10T10:00:00.000Z" }, waiting);
    expect(await openStrip()).toHaveTextContent("1 waiting on you");
    serveMark({ askedAfter: "2026-11-10T12:00:00.000Z" });
    await user.click(markButton());
    await waitFor(() => expect(strip()).toBeNull());
    expect(isNew("TRL-2")).toBe(false);
  });

  test("every ask is new to a viewer who has marked no event they can see", async () => {
    await openHome({ askedAfter: null }, waiting);
    expect([isNew("TRL-1"), isNew("TRL-2")]).toEqual([true, true]);
  });
});

describe("live", () => {
  test("a new ask moves how far the page has read, so marking it seen covers that ask", async () => {
    const user = userEvent.setup();
    const { stream, queryClient } = await openHome({
      ...oneFinished,
      seq: 512,
    });
    serveSinceLastVisit({ ...oneFinished, finished: 2, seq: 513 });
    // the clock stands still, so a read put off until later never comes
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    stream.waiting(JSON.stringify({ productKey: "TRL" }));
    act(() => vi.advanceTimersByTime(0));
    vi.useRealTimers();
    await waitFor(() => expect(strip()).toHaveTextContent("2 finished"));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const marked = serveMark();
    await user.click(markButton());
    await waitFor(() => expect(marked).toEqual([{ seq: 513 }]));
  });

  test("a progress event reads it again once the run of them settles", async () => {
    const { stream } = await openHome();
    const reads = { count: 0 };
    server.use(
      http.get("/api/web/since-last-visit", () => {
        reads.count += 1;
        return HttpResponse.json(sinceLastVisitView(oneFinished));
      }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    stream.progress("TRL");
    act(() => vi.advanceTimersByTime(WORK_SETTLE_MS / 2));
    stream.progress("TRL");
    act(() => vi.advanceTimersByTime(WORK_SETTLE_MS));
    vi.useRealTimers();
    expect(await openStrip()).toHaveTextContent("1 finished");
    expect(reads.count).toBe(1);
  });

  test("an access event drops it at once, then reads it again", async () => {
    const { stream } = await openHome(oneFinished);
    await openStrip();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get("/api/web/since-last-visit", async () => {
        await held;
        return HttpResponse.json(
          sinceLastVisitView({
            finished: 1,
            groups: [group("done", trail, [8])],
          }),
        );
      }),
    );
    act(() => {
      stream.dispatchEvent(new MessageEvent("access", { data: "{}" }));
    });
    // it may name a revoked product's items until the read answers
    await waitFor(() => expect(strip()).toBeNull());
    release();
    expect(linkNames(await openStrip())).toEqual(["TRL-8 Title 8"]);
  });

  test("/me answering with other products reads it again", async () => {
    const { queryClient } = await openHome();
    serveSinceLastVisit(oneFinished);
    server.use(
      http.get("/api/web/me", () =>
        HttpResponse.json({
          ...meView("member"),
          products: [...allProducts, { key: "ATL", name: "Atlas" }],
        }),
      ),
    );
    await act(() => queryClient.refetchQueries({ queryKey: keys.me }));
    expect(await openStrip()).toHaveTextContent("1 finished");
  });
});
