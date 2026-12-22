import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { render } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import type {
  EntryView,
  FeedView,
  MeView,
  ServerInviteView,
  WebBotListView,
  WebBotRowView,
  WebWaitingOnYouView,
  WebWorkingNowView,
} from "@/lib/api-types";
import { createQueryClient } from "@/lib/queries";
import { createAppRouter } from "@/router";
import { allProducts, alpha, maya, trail } from "@/test/fixtures";
import { server } from "@/test/server";

/** The whole app at `path`, on a fresh cache that never retries unless the test brings its own. */
export function renderApp(
  path: string,
  queryClient = createQueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) {
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    queryClient,
  });
  render(<RouterProvider router={router} />);
  return { router, queryClient };
}

export const ownerName = "Jordan Smith";

export function meView(state: MeView["state"]): MeView {
  switch (state) {
    case "anonymous":
      return {
        state,
        login: null,
        email: null,
        actor: null,
        products: [],
        ownerName,
        emailSignIn: true,
        previewSignIn: false,
      };
    case "not_invited":
      return {
        state,
        login: "stranger",
        email: null,
        actor: null,
        products: [],
        ownerName,
        emailSignIn: true,
        previewSignIn: false,
      };
    default:
      return {
        state,
        login: "mayachen",
        email: null,
        actor: maya,
        products: allProducts,
        ownerName,
        emailSignIn: true,
        previewSignIn: false,
      };
  }
}

/**
 * Answers `/me` with `state`, the feed's Working now and waiting-on-you reads with
 * nothing, and the People tabs' bot and server invite counts with none; `server.use` it again to
 * change who is signed in.
 */
export function signedInAs(state: MeView["state"]) {
  serveInProgress();
  serveWaitingOnYou();
  serveBots();
  serveServerInvites();
  server.use(http.get("/api/web/me", () => HttpResponse.json(meView(state))));
}

/** Answers the owner's bot list with `items`, none by default, recording each request's URL. */
export function serveBots(items: WebBotRowView[] = []) {
  const asked: string[] = [];
  server.use(
    http.get("/api/web/bots", ({ request }) => {
      asked.push(request.url);
      return HttpResponse.json({ items } satisfies WebBotListView);
    }),
  );
  return asked;
}

/** Answers the owner's server invite list with `invites`, none by default. */
export function serveServerInvites(invites: ServerInviteView[] = []) {
  server.use(
    http.get("/api/web/bot-access/invites", () =>
      HttpResponse.json({ invites }),
    ),
  );
}

export const notFound = () =>
  HttpResponse.json(
    { error: { code: "not_found", message: "Not found" } },
    { status: 404 },
  );

export function feedPage(items: EntryView[]): FeedView {
  return {
    items,
    nextCursor: null,
    filters: { actors: [alpha], products: [trail], projects: [] },
  };
}

/** Answers the feed's Working now read with `entries`, the bots at work. */
export function serveInProgress(entries: WebWorkingNowView["entries"] = []) {
  server.use(
    http.get("/api/web/working-now", () =>
      HttpResponse.json({
        total: entries.length,
        entries,
      } satisfies WebWorkingNowView),
    ),
  );
}

/** Answers /waiting-on-you with `view`, nothing waiting by default. */
export function serveWaitingOnYou(
  view: WebWaitingOnYouView = { total: 0, groups: [] },
) {
  server.use(
    http.get("/api/web/waiting-on-you", () => HttpResponse.json(view)),
  );
}

/** Answers /feed with `items`, recording each request's query. */
export function serveFeed(items: EntryView[] = []) {
  const asked: URLSearchParams[] = [];
  server.use(
    http.get("/api/web/feed", ({ request }) => {
      asked.push(new URL(request.url).searchParams);
      return HttpResponse.json(feedPage(items));
    }),
  );
  return asked;
}
