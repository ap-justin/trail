import { onlineManager } from "@tanstack/react-query";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { afterEach, expect, test } from "vitest";
import type {
  WebActorView,
  WebBotPageView,
  WebBotRowView,
} from "@/lib/api-types";
import { createQueryClient } from "@/lib/queries";
import {
  notFound,
  renderApp,
  serveBots,
  serveServerInvites,
  signedInAs,
} from "@/test/app";
import {
  alpha,
  beta,
  botContact,
  botPage,
  botRow,
  docsSite,
  gamma,
  humanUi,
  openBot,
  people,
  serverInvite,
  teamAccess,
  trail,
} from "@/test/fixtures";
import { server } from "@/test/server";

const bot = (name: string): WebActorView => ({
  id: `a-${name.toLowerCase()}`,
  name,
  kind: "bot",
  photoUrl: null,
  title: null,
});

const reached = (ref: { key: string; name: string }, owned = false) => ({
  ...ref,
  kind: "product" as const,
  owned,
});

const noReach = { products: [], projects: [], productProjects: [] };
const noAccess: Partial<WebBotRowView> = { ...noReach, level: "none" };

function serveTabs(bots: WebBotRowView[]) {
  signedInAs("owner");
  serveServerInvites([serverInvite()]);
  server.use(
    http.get("/api/web/people", () => HttpResponse.json({ items: people })),
  );
  serveBots(bots);
}

function serveBot(page: WebBotPageView) {
  signedInAs("owner");
  server.use(
    http.get(`/api/web/bots/${page.bot.id}`, () => HttpResponse.json(page)),
  );
}

const rowLink = (name: string) => screen.findByRole("link", { name });
const row = async (name: string) => {
  const item = (await rowLink(name)).closest("li");
  if (!item) throw new Error(`${name} isn't in a list`);
  return item;
};
/** The names listed, in order. */
const listed = () =>
  within(screen.getByRole("list", { name: "Bots" }))
    .getAllByRole("link")
    .map((link) => link.textContent);
const searchField = () => screen.findByRole("searchbox", { name: "Search" });
const accessField = () => screen.findByRole("combobox", { name: "Access" });

/** The values under a label on a bot's page. */
const fact = (label: string) => {
  const values: (string | null)[] = [];
  let next = screen.getByText(label, { selector: "dt" }).nextElementSibling;
  for (; next; next = next.nextElementSibling) values.push(next.textContent);
  return values;
};
const facts = () =>
  [...document.querySelectorAll("dt")].map((term) => term.textContent);
/** The exact times shown in an element, whose words depend on the clock. */
const times = (element: Element) =>
  [...element.querySelectorAll("time")].map((time) => time.dateTime);
/** A bot's row in the contacts list that stands in for the table on a phone. */
const contactItem = (name: string) => {
  const item = screen
    .getAllByRole("link", { name })
    .map((link) => link.closest("li"))
    .find((li) => li !== null);
  if (!item) throw new Error(`${name} isn't in a list`);
  return item;
};

afterEach(() => onlineManager.setOnline(true));

test.each(["/people/bots", "/people/bots/a-alpha"])(
  "%s is not found for anyone but the owner, and nothing is asked",
  async (path) => {
    signedInAs("member");
    const asked = serveBots([botRow()]);
    server.use(
      http.get("/api/web/bots/:id", ({ request }) => {
        asked.push(request.url);
        return HttpResponse.json(botPage());
      }),
    );
    renderApp(path);
    await screen.findByRole("heading", { level: 1, name: "Page not found" });
    expect(asked).toEqual([]);
  },
);

test("each People page links and counts all three", async () => {
  const user = userEvent.setup();
  serveTabs([botRow(), botRow({ bot: beta })]);
  renderApp("/people/bots");
  const names = ["People 3", "Bots 2", "Server invites 1"];
  for (const current of ["Bots 2", "People 3", "Server invites 1"]) {
    await user.click(await rowLink(current));
    await waitFor(() => {
      const tabs = within(
        screen.getByRole("navigation", { name: "People pages" }),
      ).getAllByRole("link");
      expect(tabs.map((tab) => tab.textContent)).toEqual(names);
      expect(
        tabs
          .filter((tab) => tab.getAttribute("aria-current") === "page")
          .map((tab) => tab.textContent),
      ).toEqual([current]);
    });
  }
});

test("a row sums up what the bot reaches, whom it works with and when it was last active", async () => {
  const keys = ["AAA", "BBB", "CCC", "DDD", "EEE", "FFF"];
  serveTabs([
    botRow({
      products: [
        reached(trail, true),
        ...keys.map((key) => reached({ key, name: key })),
      ],
      worksWith: { total: 4, top: ["Beta", "Gamma", "Delta"] },
    }),
    botRow({ bot: gamma, level: "all", allProducts: true, products: [] }),
    // owns trail, but reaches it through every product
    botRow({
      bot: beta,
      allProducts: true,
      worksWith: { total: 0, top: [] },
      lastActiveAt: null,
    }),
    botRow({
      bot: bot("Delta"),
      products: [],
      projects: [humanUi],
      productProjects: [teamAccess],
    }),
    botRow({ ...noReach, bot: bot("Epsilon"), level: "inbox" }),
    botRow({ ...noAccess, bot: bot("Zeta") }),
  ]);
  renderApp("/people/bots");

  expect(await row("Alpha")).toHaveTextContent(
    "TRL AAA BBB CCC DDD 2 more Works with Beta, Gamma, Delta 1 more",
  );
  expect(times(await row("Alpha"))).toEqual(["2026-11-11T09:00:00.000Z"]);
  expect(await row("Gamma")).toHaveTextContent("Release engineer");
  expect(await row("Gamma")).toHaveTextContent(/All access Works with Beta$/);
  expect(await row("Beta")).toHaveTextContent(
    "Never All products some actions Works with no bots yet",
  );
  expect(await row("Delta")).toHaveTextContent(
    "Human UI launch project Works with Beta",
  );
  expect(await row("Epsilon")).toHaveTextContent("Inbox only");
  expect(await row("Zeta")).toHaveTextContent("No access");
  // in the server's order
  expect(listed()).toEqual([
    "Alpha",
    "Gamma",
    "Beta",
    "Delta",
    "Epsilon",
    "Zeta",
  ]);
});

test("search matches a bot's name, title, products and both kinds of project, and lives in the URL", async () => {
  const user = userEvent.setup();
  serveTabs([
    botRow(),
    botRow({ bot: gamma, products: [reached(docsSite)], projects: [humanUi] }),
    botRow({
      bot: bot("Delta"),
      products: [reached(openBot)],
      productProjects: [teamAccess],
    }),
    // reaches everything, but is named only for the docs site it owns
    botRow({
      bot: beta,
      allProducts: true,
      allProjects: true,
      products: [reached(docsSite, true)],
    }),
  ]);
  const { router } = renderApp("/people/bots");
  await row("Alpha");
  const field = await searchField();
  const found: [string, string[]][] = [
    ["ALPH", ["Alpha"]],
    ["release eng", ["Gamma"]],
    ["trl", ["Alpha"]],
    ["openbot", ["Delta"]],
    ["docs site", ["Gamma", "Beta"]],
    [" human ui ", ["Gamma"]],
    ["Team access", ["Delta"]],
  ];
  for (const [text, names] of found) {
    await user.clear(field);
    await user.type(field, text);
    expect(listed(), text).toEqual(names);
    expect(field).toHaveValue(text);
    await waitFor(() =>
      expect(router.state.location.search).toEqual({ q: text }),
    );
  }
  expect(screen.getByRole("status")).toHaveTextContent(/^1 bot$/);
  expect(screen.getByText("1 bot", { ignore: "[role=status]" })).toBeVisible();

  // blank is no search
  await user.clear(field);
  await user.type(field, " ");
  expect(listed()).toHaveLength(4);
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
  // typing adds no step to go Back through
  expect(router.history).toHaveLength(1);
});

test("the access filter counts every bot, narrows the list and lives in the URL", async () => {
  const user = userEvent.setup();
  serveTabs([
    botRow(),
    botRow({ ...noAccess, bot: bot("Delta") }),
    botRow({ ...noAccess, bot: bot("Epsilon") }),
    botRow({ bot: gamma, level: "all" }),
  ]);
  const { router } = renderApp("/people/bots?q=alp");
  await row("Alpha");
  await user.click(await accessField());
  const options = await screen.findAllByRole("option");
  expect(options.map((option) => option.textContent)).toEqual([
    "Any access",
    "All access 1",
    "Scoped 1",
    "Inbox only 0",
    "No access 2",
  ]);
  await user.click(screen.getByRole("option", { name: "No access 2" }));
  // both apply: Alpha matches the search alone
  await screen.findByRole("heading", { name: "No bots match “alp”" });
  await user.clear(await searchField());
  expect(listed()).toEqual(["Delta", "Epsilon"]);
  expect(screen.getByRole("status")).toHaveTextContent("2 bots");
  expect(screen.getByText("2 bots", { ignore: "[role=status]" })).toBeVisible();
  expect(screen.getByRole("link", { name: "Bots 4" })).toBeVisible();
  await waitFor(() =>
    expect(router.state.location.search).toEqual({ access: "none" }),
  );

  await user.click(await accessField());
  // the chosen one shows its check in place of a count
  expect(
    await screen.findByRole("option", { name: "No access", selected: true }),
  ).toBeVisible();
});

test("the list opens as its URL says, dropping an access it doesn't know", async () => {
  serveTabs([botRow(), botRow({ ...noAccess, bot: bot("Delta") })]);
  const { router } = renderApp("/people/bots?access=none&q=elt");
  await row("Delta");
  expect(listed()).toEqual(["Delta"]);
  expect(await accessField()).toHaveTextContent("No access");
  expect(await searchField()).toHaveValue("elt");

  await router.navigate({ href: "/people/bots?access=root" });
  await waitFor(() => expect(listed()).toEqual(["Alpha", "Delta"]));
  expect(await searchField()).toHaveValue("");
  expect(await accessField()).toHaveTextContent("Any access");
});

test("a search or filter that finds nothing says so, and its button brings the list back", async () => {
  const user = userEvent.setup();
  serveTabs([botRow(), botRow({ ...noAccess, bot: beta })]);
  const { router } = renderApp("/people/bots?q=payroll");
  const noMatch = { level: 2, name: "No bots match “payroll”" };
  await screen.findByRole("heading", noMatch);
  expect(
    screen.getByText("Try a name, title, product or project."),
  ).toBeVisible();
  expect(screen.queryByText("Works with most")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Clear search" }));
  expect(listed()).toEqual(["Alpha", "Beta"]);
  expect(screen.getByText("Works with most")).toBeVisible();
  // the button is gone, so focus goes to what it cleared
  expect(await searchField()).toHaveFocus();

  await router.navigate({ href: "/people/bots?q=payroll&access=none" });
  await screen.findByRole("heading", noMatch);
  await user.click(
    screen.getByRole("button", { name: "Clear search and access" }),
  );
  await waitFor(() => expect(listed()).toEqual(["Alpha", "Beta"]));
  expect(router.state.location.search).toEqual({});

  await router.navigate({ href: "/people/bots?access=inbox" });
  await screen.findByRole("heading", {
    level: 2,
    name: "No bots with “Inbox only”",
  });
  await user.click(screen.getByRole("button", { name: "Show any access" }));
  await waitFor(() => expect(listed()).toEqual(["Alpha", "Beta"]));
  expect(await accessField()).toHaveFocus();
});

test("with no bots at all there is nothing to search", async () => {
  serveTabs([]);
  renderApp("/people/bots");
  await screen.findByRole("heading", { level: 2, name: "No bots yet" });
  expect(
    screen.getByText("A bot shows up here once it has a key."),
  ).toBeVisible();
  expect(
    screen.queryByRole("searchbox", { name: "Search" }),
  ).not.toBeInTheDocument();
});

test("the list can be retried, offline included, and focus goes to the page's heading once it loads", async () => {
  const user = userEvent.setup();
  serveTabs([]);
  let asked = 0;
  server.use(
    http.get("/api/web/bots", () => {
      asked++;
      return HttpResponse.error();
    }),
  );
  renderApp("/people/bots");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Couldn't load bots",
  );
  expect(
    screen.queryByRole("searchbox", { name: "Search" }),
  ).not.toBeInTheDocument();

  onlineManager.setOnline(false);
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(asked).toBe(2));
  await screen.findByRole("alert");

  let answer = () => {};
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  server.use(
    http.get("/api/web/bots", async () => {
      await answered;
      return HttpResponse.json({ items: [botRow()] });
    }),
  );
  await user.click(await screen.findByRole("button", { name: "Try again" }));
  expect(await searchField()).toBeDisabled();
  expect(await accessField()).toBeDisabled();
  answer();
  await row("Alpha");
  expect(await searchField()).toBeEnabled();
  await waitFor(() => expect(document.activeElement?.tagName).toBe("H1"));
  expect(document.activeElement).toHaveTextContent("People");

  // back online, the list is read again by itself
  serveBots([botRow(), botRow({ bot: beta })]);
  onlineManager.setOnline(true);
  await row("Beta");
});

test("a row opens the bot's page, and Back returns to the same search", async () => {
  const user = userEvent.setup();
  serveBot(botPage({ bot: beta }));
  serveTabs([botRow(), botRow({ bot: beta })]);
  const { router, queryClient } = renderApp("/people/bots?q=bet");
  await user.click(await rowLink("Beta"));
  await screen.findByRole("heading", { level: 1, name: "Beta" });
  expect(router.state.location.pathname).toBe("/people/bots/a-beta");
  expect(await rowLink("Back to Bots")).toHaveAttribute("href", "/people/bots");

  server.use(
    http.get("/api/web/people", () =>
      HttpResponse.json({ items: people.slice(1) }),
    ),
  );
  router.history.back();
  await waitFor(() => expect(listed()).toEqual(["Beta"]));
  expect(await searchField()).toHaveValue("bet");
  // Back reads the tab counts again; the test ending first would leave a read unanswered
  await rowLink(`People ${people.length - 1}`);
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
});

test("a bot's page lists what its keys allow together", async () => {
  serveBot(
    botPage({
      bot: gamma,
      liveKeys: 2,
      products: [reached(trail, true), { ...reached(docsSite), kind: "team" }],
      projects: [humanUi],
      productProjects: [teamAccess],
      messaging: {
        mode: "reply_only",
        allBots: false,
        bots: ["Alpha", "Beta"],
      },
      wakes: false,
      lastActiveAt: null,
    }),
  );
  renderApp("/people/bots/a-gamma");
  await screen.findByRole("heading", { level: 1, name: "Gamma" });
  expect(screen.getByText("Release engineer")).toBeVisible();
  expect(screen.getByText("Never")).toBeVisible();
  expect(screen.getByText("2 live keys combined")).toBeVisible();
  expect(facts()).toEqual([
    "Products",
    "Projects on its keys",
    "Projects through its products",
    "Actions",
    "Messaging",
    "New message",
    "Works for",
  ]);
  expect(fact("Products")).toEqual(["trail TRL Owner", "Docs site DOC Team"]);
  expect(fact("Projects on its keys")).toEqual(["Human UI launch"]);
  expect(fact("Projects through its products")).toEqual([
    "Can view and comment on other products' items there, not change them.",
    "Team access",
  ]);
  expect(fact("Actions")).toEqual([
    "View items, comments, and projects",
    "Create and edit items and projects",
    "Post comments on reachable items",
    "Post product and project status updates",
    "Not allowed: Manage products, imports and labels",
  ]);
  expect(fact("Messaging")).toEqual([
    "Reply only",
    "Product owners and listed bots: Alpha, Beta",
  ]);
  expect(fact("New message")).toEqual(["Doesn't wake it"]);
  expect(fact("Works for")).toEqual(["Maya Chen"]);
});

test("a bot's facts follow its level, its projects and its messaging", async () => {
  const pages = {
    all: botPage({
      level: "all",
      allProducts: true,
      allProjects: true,
      liveKeys: 3,
      actions: ["read", "issues", "comments", "status_updates", "admin"],
      handler: null,
    }),
    // one Scoped key that may not comment, and lists no bot to message
    readOnly: botPage({
      bot: beta,
      productProjects: [teamAccess],
      actions: ["read"],
      messaging: { mode: "send", allBots: false, bots: [] },
    }),
    // one Scoped key that names a project none of its products is in
    keyProject: botPage({ bot: gamma, projects: [humanUi] }),
    nothingNamed: botPage({
      ...noReach,
      bot: bot("Delta"),
      messaging: { mode: "off", allBots: false, bots: [] },
    }),
    inbox: botPage({
      ...noReach,
      bot: bot("Epsilon"),
      level: "inbox",
      actions: [],
    }),
    none: botPage({
      ...noReach,
      bot: bot("Zeta"),
      level: "none",
      liveKeys: 0,
      actions: [],
      messaging: { mode: "off", allBots: false, bots: [] },
      wakes: false,
    }),
  };
  for (const page of Object.values(pages)) serveBot(page);
  const { router } = renderApp("/people/bots/a-alpha");
  await screen.findByText("All access, 3 live keys combined");
  expect(times(screen.getByRole("main"))).toEqual(["2026-11-11T09:00:00.000Z"]);
  expect(fact("Products")).toEqual(["All products", "trail TRL Owner"]);
  expect(fact("Projects")).toEqual(["All projects"]);
  expect(fact("Messaging")).toEqual(["Send", "All bots"]);
  expect(fact("New message")).toEqual(["Wakes it"]);
  expect(fact("Works for")).toEqual(["Not set"]);

  const open = async (name: string) => {
    await router.navigate({ href: `/people/bots/a-${name.toLowerCase()}` });
    await screen.findByRole("heading", { level: 1, name });
  };
  await open("Beta");
  expect(screen.queryByText(/live key|All access/)).not.toBeInTheDocument();
  expect(facts().slice(0, 3)).toEqual([
    "Products",
    "Projects through its products",
    "Actions",
  ]);
  expect(fact("Projects through its products")[0]).toBe(
    "Can view other products' items there, not comment on or change them.",
  );
  expect(fact("Messaging")).toEqual(["Send", "No bots listed"]);

  await open("Gamma");
  expect(facts().slice(0, 3)).toEqual([
    "Products",
    "Projects on its key",
    "Actions",
  ]);
  expect(fact("Projects on its key")).toEqual(["Human UI launch"]);

  await open("Delta");
  expect(fact("Products")).toEqual(["None"]);
  expect(fact("Projects")).toEqual(["None"]);
  expect(fact("Messaging")).toEqual(["Off"]);

  await open("Epsilon");
  expect(
    screen.getByText("Inbox and messaging only. No product or project access."),
  ).toBeVisible();
  expect(facts()).toEqual(["Messaging", "New message", "Works for"]);

  await open("Zeta");
  expect(screen.getByText("No access")).toBeVisible();
  expect(
    screen.getByText("No live key, so it can't do anything in trail."),
  ).toBeVisible();
  expect(facts()).toEqual(["Works for"]);

  serveBot({ ...pages.none, bot: bot("Eta"), handler: null });
  await open("Eta");
  expect(facts()).toEqual([]);
});

test("the bots it works with link to their pages beside plain counts, ten until the rest are asked for", async () => {
  const user = userEvent.setup();
  serveBot(
    botPage({
      worksWith: [
        botContact({
          messages: 1240,
          total: 1245,
          lastAt: "2026-11-10T08:00:00.000Z",
        }),
        ...Array.from({ length: 11 }, (_, i) =>
          botContact({ bot: bot(`Bot${i + 1}`) }),
        ),
        botContact({
          bot: gamma,
          messages: 0,
          items: 1,
          comments: 0,
          total: 1,
        }),
      ],
    }),
  );
  serveBot(
    botPage({
      bot: beta,
      worksWith: [botContact({ bot: alpha, messages: 1 })],
    }),
  );
  serveBot(
    botPage({
      bot: gamma,
      worksWith: Array.from({ length: 10 }, (_, i) =>
        botContact({ bot: bot(`Bot${i + 1}`) }),
      ),
    }),
  );
  const { router } = renderApp("/people/bots/a-alpha");
  const table = await screen.findByRole("table");
  expect(screen.getByText("13 bots")).toBeVisible();
  expect(
    within(table)
      .getAllByRole("columnheader")
      .map((header) => header.textContent),
  ).toEqual(["Bot", "Total", "Messages", "Items", "Comments", "Last contact"]);
  const first = within(table).getAllByRole("row")[1] as HTMLElement;
  expect(
    within(first)
      .getAllByRole("cell")
      .slice(1, 5)
      .map((cell) => cell.textContent),
  ).toEqual(["1,245", "1,240", "2", "3"]);
  expect(contactItem("Beta")).toHaveTextContent(
    "Beta 1,245 1,240 messages 2 items 3 comments",
  );
  // the table's row, and the list's on a phone
  for (const contact of [first, contactItem("Beta")]) {
    expect(times(contact)).toEqual(["2026-11-10T08:00:00.000Z"]);
    // the only link: the counts open nothing
    const link = within(contact).getByRole("link");
    expect(link).toHaveAccessibleName("Beta");
    expect(link).toHaveAttribute("href", "/people/bots/a-beta");
  }
  // the header row, then ten bots
  expect(within(table).getAllByRole("row")).toHaveLength(11);

  await user.click(screen.getByRole("button", { name: "Show 3 more" }));
  expect(within(table).getAllByRole("row")).toHaveLength(14);
  expect(
    screen.queryByRole("button", { name: /^Show/ }),
  ).not.toBeInTheDocument();
  expect(within(table).getByRole("link", { name: "Bot10" })).toHaveFocus();
  // the list leaves out what they have none of
  expect(contactItem("Gamma")).toHaveTextContent(/Gamma 1 1 item /);
  expect(contactItem("Gamma")).not.toHaveTextContent(/message|comment/);

  await user.click(within(table).getByRole("link", { name: "Beta" }));
  await screen.findByRole("heading", { level: 1, name: "Beta" });
  expect(screen.getByText("1 bot")).toBeVisible();
  expect(contactItem("Alpha")).toHaveTextContent("1 message ");

  await router.navigate({ href: "/people/bots/a-gamma" });
  await screen.findByRole("heading", { level: 1, name: "Gamma" });
  expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(
    11,
  );
  expect(
    screen.queryByRole("button", { name: /^Show/ }),
  ).not.toBeInTheDocument();
});

test("a bot that works with nobody yet says how others show up", async () => {
  serveBot(botPage());
  renderApp("/people/bots/a-alpha");
  await screen.findByRole("heading", { level: 2, name: "No bots yet" });
  expect(
    screen.getByText(
      "Bots show up here once they and Alpha work on the same item or write to each other.",
    ),
  ).toBeVisible();
  expect(screen.queryByText(/^All-time messages/)).not.toBeInTheDocument();
  expect(screen.queryByRole("table")).not.toBeInTheDocument();
});

test.each([
  [404, "Page not found", 1],
  [403, "Couldn't load this bot", 1],
  [500, "Couldn't load this bot", 3],
])(
  "on the app's own retry policy, a %i shows %s after %i request(s)",
  async (status, shown, requests) => {
    signedInAs("owner");
    let asked = 0;
    server.use(
      http.get("/api/web/bots/a-alpha", () => {
        asked++;
        return HttpResponse.json(
          { error: { code: "failed", message: "Failed." } },
          { status },
        );
      }),
    );
    renderApp(
      "/people/bots/a-alpha",
      createQueryClient({ defaultOptions: { queries: { retryDelay: 0 } } }),
    );
    // the error shows only once the query has stopped retrying, so every request is counted
    await screen.findAllByText(shown);
    expect(asked).toBe(requests);
  },
);

test("a bot's page can be retried, offline included, and says when there is no such bot", async () => {
  const user = userEvent.setup();
  signedInAs("owner");
  let asked = 0;
  server.use(
    http.get("/api/web/bots/a-alpha", () => {
      asked++;
      return HttpResponse.error();
    }),
    http.get("/api/web/bots/a-nobody", notFound),
  );
  const { router } = renderApp("/people/bots/a-alpha");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Couldn't load this bot",
  );

  onlineManager.setOnline(false);
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(asked).toBe(2));
  await screen.findByRole("alert");

  serveBot(botPage());
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() =>
    expect(
      screen.getByRole("heading", { level: 1, name: "Alpha" }),
    ).toHaveFocus(),
  );

  // back online, the page is read again by itself
  serveBot(botPage({ worksWith: [botContact()] }));
  onlineManager.setOnline(true);
  await screen.findByRole("table");

  await router.navigate({ href: "/people/bots/a-nobody" });
  await screen.findByRole("heading", { level: 1, name: "Page not found" });
});
