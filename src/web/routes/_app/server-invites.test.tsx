import { screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { expect, test } from "vitest";
import type { ServerInviteView } from "@/lib/api-types";
import { formatDay, localYmd } from "@/lib/time";
import { renderApp, serveServerInvites, signedInAs } from "@/test/app";
import { people, photoUrlFor, serverInvite } from "@/test/fixtures";
import { server } from "@/test/server";

const path = "/people/invites";
const base = "/api/web/bot-access/invites/invite-one";
const DAY = 86_400_000;
// a 5xx shows this, never the server's bare "internal server error"
const serverFault = "Something went wrong on our side. Try again.";

/** Serves the list from `invites`, which each write changes, recording each write's path and body. */
function serveInvites(invites: ServerInviteView[]) {
  let list = structuredClone(invites);
  const writes: { path: string; body: unknown }[] = [];
  const change = (patch: Partial<ServerInviteView>) => {
    list = list.map((i) => (i.id === "invite-one" ? { ...i, ...patch } : i));
    return list.find((i) => i.id === "invite-one");
  };
  const record = async (request: Request) => {
    const text = await request.text();
    writes.push({
      path: new URL(request.url).pathname.replace(`${base}`, "") || "/",
      body: text ? JSON.parse(text) : null,
    });
  };
  server.use(
    http.get("/api/web/people", () => HttpResponse.json({ items: people })),
    http.get("/api/web/bot-access/invites", () =>
      HttpResponse.json({ invites: list }),
    ),
    http.patch(base, async ({ request }) => {
      await record(request);
      const body = writes.at(-1)?.body as Partial<ServerInviteView>;
      return HttpResponse.json(change(body));
    }),
    http.post(`${base}/revoke`, async ({ request }) => {
      await record(request);
      return HttpResponse.json(
        change({ state: "revoked", revokedAt: new Date().toISOString() }),
      );
    }),
    http.post(`${base}/revoke-keys`, async ({ request }) => {
      await record(request);
      const at = new Date().toISOString();
      const bots = list[0]?.bots.map((b) => ({
        ...b,
        revokedAt: b.revokedAt ?? at,
      }));
      return HttpResponse.json({
        revoked: 2,
        invite: change({ bots, keysRevokedAt: at }),
      });
    }),
    http.post(`${base}/keys/:prefix/revoke`, async ({ request, params }) => {
      await record(request);
      const at = new Date().toISOString();
      const bots = list[0]?.bots.map((b) =>
        b.keyPrefix === params.prefix ? { ...b, revokedAt: at } : b,
      );
      return HttpResponse.json(change({ bots }));
    }),
  );
  return writes;
}

const card = (name = "Better Giving server") =>
  screen.findByRole("region", { name });

test("the list shows each invite's state, bots and expiry, with both tabs counted", async () => {
  signedInAs("owner");
  const now = Date.now();
  serveInvites([
    serverInvite(),
    serverInvite({
      id: "invite-two",
      name: "Staging server",
      tokenPrefix: "9f8e7d6c",
      maxBots: null,
      joinedCount: 0,
      bots: [],
      state: "expired",
      createdAt: new Date(now - 10 * DAY).toISOString(),
      expiresAt: new Date(now - 3 * DAY).toISOString(),
    }),
  ]);
  renderApp(path);
  const active = await card();
  expect(within(active).getByText("Active")).toBeVisible();
  expect(within(active).getByText("3 of 10")).toBeVisible();
  expect(within(active).getByText("in 10 days")).toBeVisible();
  expect(within(active).getByText("trail_inv_0a1b2c3d")).toBeVisible();
  expect(
    within(active).getByRole("button", { name: "Revoke key for Hazel" }),
  ).toBeVisible();
  expect(
    within(active).queryByRole("button", { name: "Revoke key for Iris" }),
  ).toBeNull();
  expect(within(active).getByText(/^Revoked /)).toBeVisible();
  const avatar = (name: string) =>
    within(active).getByRole("img", { name: `${name}, bot` });
  expect(avatar("Hazel").querySelector("img")).toHaveAttribute(
    "src",
    photoUrlFor("hazel", "aa"),
  );
  expect(avatar("Ada").querySelector("img")).toBeNull();
  expect(avatar("Ada")).toHaveTextContent("A");

  const expired = await card("Staging server");
  expect(within(expired).getByText("Expired")).toBeVisible();
  expect(within(expired).getByText("0")).toBeVisible();
  expect(within(expired).getByText("No limit")).toBeVisible();
  expect(within(expired).getByText("after 7 days")).toBeVisible();
  expect(
    within(expired).getByText("No bots joined through this invite."),
  ).toBeVisible();
  expect(
    within(expired).queryByRole("button", { name: "Revoke all keys" }),
  ).toBeNull();

  const tab = await screen.findByRole("link", { name: "Server invites 2" });
  expect(tab).toHaveAttribute("aria-current", "page");
  expect(
    await screen.findByRole("link", { name: `People ${people.length}` }),
  ).toHaveAttribute("href", "/people");
});

test("a scoped ceiling reads Scoped then its reach, then its actions and messaging, and a bot's scope has no prefix", async () => {
  signedInAs("owner");
  serveInvites([
    serverInvite(),
    serverInvite({
      id: "invite-two",
      name: "Inbox server",
      tokenPrefix: "9f8e7d6c",
      ceiling: {
        inboxOnly: true,
        products: [],
        projects: [],
        actions: [],
        messaging: { mode: "send", peers: "all", bots: [] },
      },
      bots: [],
      joinedCount: 0,
    }),
    serverInvite({
      id: "invite-three",
      name: "Quiet server",
      tokenPrefix: "5c4b3a29",
      ceiling: {
        products: ["TRL"],
        projects: [],
        actions: ["read"],
        messaging: { mode: "off", peers: "all", bots: [] },
      },
      bots: [],
      joinedCount: 0,
    }),
  ]);
  renderApp(path);
  const scoped = await card();
  const ceiling = within(scoped).getByText("Ceiling").nextElementSibling;
  const [reach, detail] = [...(ceiling?.children ?? [])];
  expect(reach).toHaveTextContent(/^Scoped TRL, KRU$/);
  expect(detail).toHaveTextContent(/^read, comments Messaging Reply only$/);

  const hazel = within(scoped).getByText("Hazel").closest("li");
  if (!hazel) throw new Error("Hazel's row is missing");
  const actions = within(hazel).getByText("read, comments");
  expect(actions.parentElement).toHaveTextContent(/^TRL, KRUread, comments$/);
  expect(within(hazel).getByText("TRL, KRU")).toBeVisible();

  const inbox = await card("Inbox server");
  const inboxCeiling = within(inbox).getByText("Ceiling").nextElementSibling;
  expect(inboxCeiling?.children[0]).toHaveTextContent(/^Inbox only$/);
  expect(inboxCeiling?.children[1]).toHaveTextContent(
    /^Messaging Send All bots$/,
  );

  const quiet = await card("Quiet server");
  const quietCeiling = within(quiet).getByText("Ceiling").nextElementSibling;
  expect(quietCeiling?.children[1]).toHaveTextContent(/^read No messaging$/);
});

test("with no invites the page explains how one is made and the tab has no count", async () => {
  signedInAs("owner");
  serveInvites([]);
  renderApp(path);
  expect(
    await screen.findByRole("heading", { name: "No server invites yet" }),
  ).toBeVisible();
  expect(
    screen.getByRole("link", { name: "Server invites", current: "page" }),
  ).toBeVisible();
});

test("People links to the invites tab with its count", async () => {
  signedInAs("owner");
  serveInvites([serverInvite()]);
  renderApp("/people");
  expect(
    await screen.findByRole("link", { name: "Server invites 1" }),
  ).toHaveAttribute("href", path);
});

test("editing saves the end of the chosen day and the bot limit, then closes", async () => {
  signedInAs("owner");
  const writes = serveInvites([serverInvite()]);
  renderApp(path);
  const user = userEvent.setup();
  const invite = await card();
  await user.click(within(invite).getByRole("button", { name: "Edit" }));
  expect(within(invite).queryByRole("button", { name: "Edit" })).toBeNull();
  expect(
    within(invite).queryByRole("button", { name: "Revoke invite" }),
  ).toBeNull();
  const maxBots = within(invite).getByRole("spinbutton", { name: "Max bots" });
  expect(maxBots).toHaveFocus();
  expect(maxBots).toHaveValue(10);
  await user.clear(maxBots);
  const day = localYmd(new Date(Date.now() + 40 * DAY));
  const date = within(invite).getByLabelText("Expires on");
  await user.clear(date);
  await user.type(date, day);
  await user.click(within(invite).getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(within(invite).queryByLabelText("Expires on")).toBeNull(),
  );
  expect(writes).toHaveLength(1);
  const body = writes[0]?.body as { expiresAt: string; maxBots: null };
  expect(body.maxBots).toBeNull();
  expect(body.expiresAt).toMatch(
    new RegExp(`^${day}T23:59:59\\.999[+-]\\d{2}:\\d{2}$`),
  );
  const [y = 0, m = 1, d = 1] = day.split("-").map(Number);
  expect(Date.parse(body.expiresAt)).toBe(
    new Date(y, m - 1, d, 23, 59, 59, 999).getTime(),
  );
  expect(within(invite).getByText("No limit")).toBeVisible();
  expect(within(invite).getByRole("button", { name: "Edit" })).toBeVisible();
});

const lastDay = new Date();
lastDay.setDate(lastDay.getDate() + 365);
lastDay.setHours(23, 59, 59, 999);

test.each([
  ["expired", new Date(Date.now() - 3 * DAY).toISOString()],
  ["a year out", lastDay.toISOString()],
] as const)(
  "changing only Max bots on an invite %s keeps its expiry",
  async (state, expiresAt) => {
    signedInAs("owner");
    const writes = serveInvites([
      serverInvite({
        state: state === "expired" ? "expired" : "active",
        expiresAt,
      }),
    ]);
    renderApp(path);
    const user = userEvent.setup();
    const invite = await card();
    await user.click(within(invite).getByRole("button", { name: "Edit" }));
    const maxBots = within(invite).getByRole("spinbutton", {
      name: "Max bots",
    });
    await user.clear(maxBots);
    await user.type(maxBots, "12");
    await user.click(within(invite).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(within(invite).queryByLabelText("Expires on")).toBeNull(),
    );
    expect(writes).toEqual([{ path: "/", body: { maxBots: 12 } }]);
  },
);

test.each([
  [
    "Max bots",
    "maxBots must be a whole number of at least 1, or null for no limit",
  ],
  ["Expires on", "expiresAt must be at most 365 days from now"],
])(
  "a rejected edit shows its reason under %s and stays open",
  async (field, message) => {
    signedInAs("owner");
    serveInvites([serverInvite()]);
    server.use(
      http.patch(base, () =>
        HttpResponse.json(
          { error: { code: "validation_error", message } },
          { status: 422 },
        ),
      ),
    );
    renderApp(path);
    const user = userEvent.setup();
    const invite = await card();
    await user.click(within(invite).getByRole("button", { name: "Edit" }));
    await user.click(within(invite).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(within(invite).getByLabelText(field)).toHaveAccessibleDescription(
        expect.stringContaining(message),
      ),
    );
    await waitFor(() =>
      expect(within(invite).getByLabelText(field)).toHaveFocus(),
    );
    expect(within(invite).getByRole("button", { name: "Save" })).toBeVisible();
  },
);

test("editing keeps the ceiling and token in view, with the fields in place of bots and expiry", async () => {
  signedInAs("owner");
  serveInvites([serverInvite()]);
  renderApp(path);
  const user = userEvent.setup();
  const invite = await card();
  await user.click(within(invite).getByRole("button", { name: "Edit" }));
  expect(
    within(invite).getByText("Ceiling").nextElementSibling,
  ).toHaveTextContent("Scoped TRL, KRU");
  expect(within(invite).getByText("trail_inv_0a1b2c3d")).toBeVisible();
  expect(within(invite).queryByText("3 of 10")).toBeNull();
  expect(within(invite).queryByText("in 10 days")).toBeNull();
});

test("two bad values each show their reason, and focus goes to the first", async () => {
  signedInAs("owner");
  const writes = serveInvites([serverInvite()]);
  renderApp(path);
  const user = userEvent.setup();
  const invite = await card();
  await user.click(within(invite).getByRole("button", { name: "Edit" }));
  const maxBots = within(invite).getByLabelText("Max bots");
  const date = within(invite).getByLabelText("Expires on");
  await user.clear(maxBots);
  await user.type(maxBots, "0");
  await user.clear(date);
  await user.click(within(invite).getByRole("button", { name: "Save" }));
  expect(maxBots).toHaveAccessibleDescription(
    expect.stringContaining(
      "Enter a whole number of at least 1, or leave it empty.",
    ),
  );
  expect(date).toHaveAccessibleDescription(
    expect.stringContaining("Pick a date."),
  );
  await waitFor(() => expect(maxBots).toHaveFocus());
  expect(writes).toEqual([]);
});

test("a save shows it is running, and one that fails keeps the typed values and says why", async () => {
  signedInAs("owner");
  serveInvites([serverInvite()]);
  let answer = () => {};
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  server.use(
    http.patch(base, async () => {
      await held;
      return HttpResponse.json(
        { error: { code: "internal", message: "internal server error" } },
        { status: 500 },
      );
    }),
  );
  renderApp(path);
  const user = userEvent.setup();
  const invite = await card();
  await user.click(within(invite).getByRole("button", { name: "Edit" }));
  const maxBots = within(invite).getByLabelText("Max bots");
  await user.clear(maxBots);
  await user.type(maxBots, "12");
  // a screen reader misses a message whose region appears with it
  const message = within(within(invite).getByRole("form")).getByRole("status");
  expect(message).toBeEmptyDOMElement();
  await user.click(within(invite).getByRole("button", { name: "Save" }));
  expect(
    await within(invite).findByRole("button", { name: "Saving…" }),
  ).toHaveAttribute("aria-disabled", "true");
  answer();
  await waitFor(() => expect(message).toHaveTextContent(serverFault));
  expect(within(invite).getByRole("button", { name: "Save" })).toBeVisible();
  expect(maxBots).toHaveValue(12);
  expect(maxBots).not.toBeInvalid();
  expect(within(invite).getByLabelText("Expires on")).not.toBeInvalid();
});

test.each([
  [
    "Save",
    (user: UserEvent, invite: HTMLElement) =>
      user.click(within(invite).getByRole("button", { name: "Save" })),
  ],
  [
    "Cancel",
    (user: UserEvent, invite: HTMLElement) =>
      user.click(within(invite).getByRole("button", { name: "Cancel" })),
  ],
  ["Escape", (user: UserEvent) => user.keyboard("{Escape}")],
] as const)(
  "%s closes the edit and puts focus back on Edit",
  async (_, leave) => {
    signedInAs("owner");
    serveInvites([serverInvite()]);
    renderApp(path);
    const user = userEvent.setup();
    const invite = await card();
    await user.click(within(invite).getByRole("button", { name: "Edit" }));
    await leave(user, invite);
    await waitFor(() =>
      expect(
        within(invite).getByRole("button", { name: "Edit" }),
      ).toHaveFocus(),
    );
    expect(within(invite).queryByLabelText("Max bots")).toBeNull();
  },
);

test("a save that lands after Cancel leaves an edit opened since alone", async () => {
  signedInAs("owner");
  serveInvites([serverInvite()]);
  let answer = () => {};
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  server.use(
    http.patch(base, async () => {
      await held;
      return HttpResponse.json(serverInvite({ joinedCount: 4 }));
    }),
  );
  renderApp(path);
  const user = userEvent.setup();
  const invite = await card();
  await user.click(within(invite).getByRole("button", { name: "Edit" }));
  await user.click(within(invite).getByRole("button", { name: "Save" }));
  await user.click(within(invite).getByRole("button", { name: "Cancel" }));
  await user.click(within(invite).getByRole("button", { name: "Edit" }));
  const maxBots = within(invite).getByLabelText("Max bots");
  await user.clear(maxBots);
  await user.type(maxBots, "25");
  answer();
  // the new count shows the save has landed
  expect(await within(invite).findByText(/^4 joined/)).toBeVisible();
  expect(maxBots).toBeVisible();
  expect(maxBots).toHaveValue(25);
  expect(maxBots).toHaveFocus();
});

test("revoking the invite asks first, with Cancel focused, then posts revoke", async () => {
  signedInAs("owner");
  const writes = serveInvites([serverInvite()]);
  renderApp(path);
  const user = userEvent.setup();
  const invite = await card();
  await user.click(
    within(invite).getByRole("button", { name: "Revoke invite" }),
  );
  const dialog = await screen.findByRole("alertdialog", {
    name: "Revoke the Better Giving server invite?",
  });
  expect(dialog).toHaveAccessibleDescription(
    expect.stringContaining("Hazel and Ada keep their keys."),
  );
  await waitFor(() =>
    expect(
      within(dialog).getByRole("button", { name: "Cancel" }),
    ).toHaveFocus(),
  );
  // the spec names only Cancel and the action: no close (X) button
  expect(
    within(dialog)
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["Cancel", "Revoke invite"]);
  await user.click(
    within(dialog).getByRole("button", { name: "Revoke invite" }),
  );
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(writes.map((w) => w.path)).toEqual(["/revoke"]);
  expect(writes[0]?.body).toBeNull();
  expect(within(invite).getByText("Revoked")).toBeVisible();
});

test.each([
  ["Revoke invite", "Revoke invite"],
  ["Revoke all keys", "Revoke 2 keys"],
])(
  "after %s succeeds and its button is gone, focus stays in the invite's card",
  async (opener, action) => {
    signedInAs("owner");
    serveInvites([serverInvite()]);
    renderApp(path);
    const user = userEvent.setup();
    const invite = await card();
    await user.click(within(invite).getByRole("button", { name: opener }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: action }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(within(invite).queryByRole("button", { name: opener })).toBeNull();
    await waitFor(() =>
      expect(invite).toContainElement(document.activeElement as HTMLElement),
    );
  },
);

test("a failed revoke's error is gone after Cancel and a reopen, and Cancel returns focus to the button", async () => {
  signedInAs("owner");
  serveInvites([serverInvite()]);
  server.use(
    http.post(`${base}/revoke`, () =>
      HttpResponse.json(
        { error: { code: "internal", message: "internal server error" } },
        { status: 500 },
      ),
    ),
  );
  renderApp(path);
  const user = userEvent.setup();
  const invite = await card();
  const opener = within(invite).getByRole("button", { name: "Revoke invite" });
  await user.click(opener);
  let dialog = await screen.findByRole("alertdialog");
  await user.click(
    within(dialog).getByRole("button", { name: "Revoke invite" }),
  );
  expect(await within(dialog).findByText(serverFault)).toBeVisible();
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  await waitFor(() => expect(opener).toHaveFocus());
  await user.click(opener);
  dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).queryByText(serverFault)).toBeNull();
});

test.each([
  ["also revoked", true, ["/revoke-keys", "/revoke"]],
  ["kept", false, ["/revoke-keys"]],
] as const)(
  "revoking all keys with the invite %s posts in order",
  async (_, alsoInvite, paths) => {
    signedInAs("owner");
    const writes = serveInvites([serverInvite()]);
    renderApp(path);
    const user = userEvent.setup();
    const invite = await card();
    await user.click(
      within(invite).getByRole("button", { name: "Revoke all keys" }),
    );
    const dialog = await screen.findByRole("alertdialog", {
      name: "Revoke 2 keys from Better Giving server?",
    });
    expect(dialog).toHaveAccessibleDescription(
      "Hazel and Ada lose access right away. Iris’s key is already revoked.",
    );
    await waitFor(() =>
      expect(
        within(dialog).getByRole("button", { name: "Cancel" }),
      ).toHaveFocus(),
    );
    expect(within(dialog).queryByRole("button", { name: "Close" })).toBeNull();
    const checkbox = within(dialog).getByRole("checkbox", {
      name: /Also revoke the invite/,
    });
    expect(checkbox).toBeChecked();
    if (!alsoInvite) await user.click(checkbox);
    await user.click(
      within(dialog).getByRole("button", { name: "Revoke 2 keys" }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(writes.map((w) => w.path)).toEqual(paths);
    expect(writes.every((w) => w.body === null)).toBe(true);
    expect(
      within(invite).queryByRole("button", { name: /^Revoke key for/ }),
    ).toBeNull();
  },
);

test("the revoke-all-keys dialog keeps naming the keys while the invite revoke runs and after it fails", async () => {
  signedInAs("owner");
  const writes = serveInvites([serverInvite()]);
  let release!: () => void;
  const held = new Promise<void>((done) => {
    release = done;
  });
  server.use(
    http.post(`${base}/revoke`, async () => {
      writes.push({ path: "/revoke", body: null });
      await held;
      return HttpResponse.json(
        { error: { code: "internal", message: "internal server error" } },
        { status: 500 },
      );
    }),
  );
  renderApp(path);
  const user = userEvent.setup();
  const invite = await card();
  await user.click(
    within(invite).getByRole("button", { name: "Revoke all keys" }),
  );
  const title = "Revoke 2 keys from Better Giving server?";
  const description =
    "Hazel and Ada lose access right away. Iris’s key is already revoked.";
  const dialog = await screen.findByRole("alertdialog", { name: title });
  await user.click(
    within(dialog).getByRole("button", { name: "Revoke 2 keys" }),
  );
  // the keys are revoked in the list behind the dialog before the invite revoke answers
  await waitFor(() =>
    expect(writes.map((w) => w.path)).toEqual(["/revoke-keys", "/revoke"]),
  );
  await waitFor(() =>
    expect(
      within(invite).queryByRole("button", {
        name: "Revoke key for Hazel",
        hidden: true,
      }),
    ).toBeNull(),
  );
  expect(dialog).toHaveAccessibleName(title);
  expect(dialog).toHaveAccessibleDescription(description);
  release();
  expect(await within(dialog).findByText(serverFault)).toBeVisible();
  expect(dialog).toHaveAccessibleName(title);
  expect(dialog).toHaveAccessibleDescription(description);
});

test("revoking one key shows it revoked at once and takes it back when trail refuses", async () => {
  signedInAs("owner");
  serveInvites([serverInvite()]);
  let release!: () => void;
  const held = new Promise<void>((done) => {
    release = done;
  });
  server.use(
    http.post(`${base}/keys/1111aaaa/revoke`, async () => {
      await held;
      return HttpResponse.json(
        { error: { code: "internal", message: "internal server error" } },
        { status: 500 },
      );
    }),
  );
  renderApp(path);
  const user = userEvent.setup();
  const invite = await card();
  await user.click(
    within(invite).getByRole("button", { name: "Revoke key for Hazel" }),
  );
  const today = formatDay(new Date(), new Date());
  expect(await within(invite).findByText(`Revoked ${today}`)).toBeVisible();
  expect(
    within(invite).queryByRole("button", { name: "Revoke key for Hazel" }),
  ).toBeNull();
  release();
  expect(
    await within(invite).findByRole("button", { name: "Revoke key for Hazel" }),
  ).toBeVisible();
  expect(within(invite).queryByText(`Revoked ${today}`)).toBeNull();
  expect(
    within(invite).getByText(`Key not revoked. ${serverFault}`),
  ).toBeVisible();
});

test("a bot with a replaced key has a row and a named button per key, and the dialog names it once", async () => {
  signedInAs("owner");
  const invite = serverInvite();
  const [hazel, ...others] = invite.bots;
  if (!hazel) throw new Error("the fixture has bots");
  const writes = serveInvites([
    {
      ...invite,
      bots: [{ ...hazel, keyPrefix: "9999ffff" }, hazel, ...others],
    },
  ]);
  renderApp(path);
  const user = userEvent.setup();
  const region = await card();

  await user.click(
    within(region).getByRole("button", {
      name: "Revoke key trail_1111aaaa for Hazel",
    }),
  );
  await waitFor(() =>
    expect(writes.map((w) => w.path)).toEqual(["/keys/1111aaaa/revoke"]),
  );
  // the replacement stays, now the bot's only live key
  expect(
    await within(region).findByRole("button", { name: "Revoke key for Hazel" }),
  ).toBeVisible();

  // Hazel loses access now: that an older key is revoked already is no news
  await user.click(
    within(region).getByRole("button", { name: "Revoke all keys" }),
  );
  expect(
    await screen.findByRole("alertdialog", {
      name: "Revoke 2 keys from Better Giving server?",
    }),
  ).toHaveAccessibleDescription(
    "Hazel and Ada lose access right away. Iris’s key is already revoked.",
  );
});

test("a refused key revoke shows trail's own reason", async () => {
  signedInAs("owner");
  serveInvites([serverInvite()]);
  server.use(
    http.post(`${base}/keys/1111aaaa/revoke`, () =>
      HttpResponse.json(
        { error: { code: "not_found", message: "key not found" } },
        { status: 404 },
      ),
    ),
  );
  renderApp(path);
  const user = userEvent.setup();
  const invite = await card();
  await user.click(
    within(invite).getByRole("button", { name: "Revoke key for Hazel" }),
  );
  expect(
    await within(invite).findByText("Key not revoked. key not found"),
  ).toBeVisible();
});

test("after one key's revoke succeeds, focus stays on that key's row", async () => {
  signedInAs("owner");
  const writes = serveInvites([serverInvite()]);
  renderApp(path);
  const user = userEvent.setup();
  const invite = await card();
  await user.click(
    within(invite).getByRole("button", { name: "Revoke key for Hazel" }),
  );
  await waitFor(() =>
    expect(writes.map((w) => w.path)).toEqual(["/keys/1111aaaa/revoke"]),
  );
  // the optimistic row took the focused button away
  expect(
    within(invite).queryByRole("button", { name: "Revoke key for Hazel" }),
  ).toBeNull();
  await waitFor(() =>
    expect(invite).toContainElement(document.activeElement as HTMLElement),
  );
  expect(document.activeElement?.tagName).toBe("LI");
  expect(document.activeElement).toHaveTextContent("Hazel");
});

test.each([
  ["active", ["Edit", "Revoke invite"]],
  ["full", ["Edit", "Revoke invite"]],
  ["expired", ["Edit"]],
  ["revoked", []],
] as const)("an %s invite offers %j", async (state, actions) => {
  signedInAs("owner");
  serveServerInvites([serverInvite({ state })]);
  server.use(
    http.get("/api/web/people", () => HttpResponse.json({ items: people })),
  );
  renderApp(path);
  const invite = await card();
  for (const name of ["Edit", "Revoke invite"])
    expect(within(invite).queryByRole("button", { name }) !== null, name).toBe(
      (actions as readonly string[]).includes(name),
    );
});
