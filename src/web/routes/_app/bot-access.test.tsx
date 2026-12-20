import { act, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { expect, test, vi } from "vitest";
import type { BotAccessOwnerRequestView } from "@/lib/api-types";
import { keys } from "@/lib/queries";
import { notFound, renderApp, signedInAs } from "@/test/app";
import { server } from "@/test/server";

const path = "/bot-access/request-one";

test("sign-in preserves the approval link and a member never fetches the request", async () => {
  signedInAs("anonymous");
  const { router, queryClient } = renderApp(path);
  await screen.findByRole("heading", { name: "Sign in to trail" });
  expect(router.state.location.search).toMatchObject({ redirect: path });
  signedInAs("member");
  await act(async () => {
    await queryClient.invalidateQueries({ queryKey: keys.me });
  });
  // The MSW harness fails on any request for owner details.
  await screen.findByRole("heading", { name: "Owner access required" });
  expect(router.state.location.pathname).toBe(path);
});

const endpoint = "/api/web/bot-access/requests/request-one";

test("an owner can retry a failed load and sees an expired link for a missing request", async () => {
  signedInAs("owner");
  server.use(
    http.get(endpoint, () => HttpResponse.error(), { once: true }),
    http.get(endpoint, notFound),
  );
  renderApp(path);
  await userEvent.click(
    await screen.findByRole("button", { name: "Try again" }),
  );
  await screen.findByRole("heading", {
    name: "This approval link has expired",
  });
  expect(screen.queryByRole("button", { name: "Deny" })).toBeNull();
});

function signup(): BotAccessOwnerRequestView {
  return {
    id: "request-one",
    kind: "signup",
    status: "pending",
    expired: false,
    deniedForWrongCodes: false,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 600000).toISOString(),
    decidedAt: null,
    bot: {
      id: null,
      name: "Pip",
      title: null,
      label: "pip",
      keyPrefix: null,
      currentScope: null,
    },
    requestedScope: {
      inboxOnly: true,
      products: [],
      projects: [],
      actions: [],
      messaging: { mode: "send", peers: "scoped", bots: [] },
    },
    approvedName: null,
    approvedScope: null,
    availableBots: [],
    availableProducts: [],
    availableProjects: [],
  };
}

test("only the edited signup is approved and the response replaces the form", async () => {
  signedInAs("owner");
  const view = signup();
  const writes: unknown[] = [];
  server.use(
    http.get(endpoint, () => HttpResponse.json(view)),
    http.post(`${endpoint}/approve`, async ({ request }) => {
      writes.push(await request.json());
      return HttpResponse.json({
        ...view,
        status: "approved",
        approvedName: "Pip BG",
        approvedScope: view.requestedScope,
        decidedAt: new Date().toISOString(),
      });
    }),
  );
  renderApp(`${path}?code=AAAA-BBBB`);
  const code = await screen.findByLabelText("Verification code");
  expect(code).toHaveValue("");
  await userEvent.type(code, "ABCD-EFGH");
  await userEvent.type(screen.getByLabelText("Bot display name"), " BG");
  await userEvent.dblClick(
    screen.getByRole("button", { name: "Approve signup" }),
  );
  await screen.findByRole("heading", { name: "Access approved for Pip BG" });
  expect(writes).toEqual([
    {
      name: "Pip BG",
      userCode: "ABCD-EFGH",
      scope: {
        inboxOnly: true,
        messaging: { mode: "send", peers: "scoped", bots: [] },
      },
    },
  ]);
  expect(screen.queryByLabelText("Verification code")).toBeNull();
});

test("a late decision leaves a reopened request able to show its status", async () => {
  signedInAs("owner");
  const view = signup();
  const decided = { ...view, status: "denied" };
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  const post = deferred();
  const reopened = deferred();
  const read = deferred();
  server.use(
    http.get(endpoint, () => HttpResponse.json(view), { once: true }),
    http.get(endpoint, async () => {
      reopened.resolve();
      await read.promise;
      return HttpResponse.json(decided);
    }),
    http.post(`${endpoint}/deny`, async () => {
      await post.promise;
      return HttpResponse.json(decided);
    }),
    http.get("/api/web/bot-access/requests/request-two", () =>
      HttpResponse.json({
        ...view,
        id: "request-two",
        bot: { ...view.bot, name: "Sage" },
      }),
    ),
  );
  const { router, queryClient } = renderApp(path);
  await userEvent.click(await screen.findByRole("button", { name: "Deny" }));
  const visit = (id: string) =>
    act(async () => {
      await router.navigate({ to: "/bot-access/$id", params: { id } });
    });
  await visit("request-two");
  await screen.findByDisplayValue("Sage");
  await vi.waitFor(() =>
    expect(queryClient.getQueryState(keys.botAccess(view.id))).toBeUndefined(),
  );
  await visit(view.id);
  await reopened.promise;
  await act(async () => {
    post.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    read.resolve();
  });
  await screen.findByRole("heading", { name: /request denied/i });
});

test.each(["pending", "denied"])(
  "a failed code recheck hides the decision until the server confirms %s",
  async (status) => {
    signedInAs("owner");
    const view = signup();
    server.use(
      http.get(endpoint, () => HttpResponse.json(view), { once: true }),
      http.get(endpoint, () => HttpResponse.error(), { once: true }),
      http.get(endpoint, () =>
        HttpResponse.json({
          ...view,
          status,
          deniedForWrongCodes: status === "denied",
        }),
      ),
      http.post(`${endpoint}/approve`, () =>
        HttpResponse.json(
          { error: { code: "invalid_user_code", message: "Wrong code" } },
          { status: 422 },
        ),
      ),
    );
    renderApp(path);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Bot display name"), " 2");
    await user.type(
      await screen.findByLabelText("Verification code"),
      "ABCD-EFGH",
    );
    await user.click(screen.getByRole("button", { name: "Approve signup" }));
    const retry = await screen.findByRole("button", { name: "Try again" });
    expect(screen.queryByRole("button", { name: "Approve signup" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Deny" })).toBeNull();
    await user.click(retry);
    if (status === "pending") {
      await screen.findByText(/code does not match/i);
      expect(screen.getByLabelText("Bot display name")).toHaveValue("Pip 2");
      expect(screen.getByLabelText("Verification code")).toHaveFocus();
      return;
    }
    await screen.findByRole("heading", {
      name: "Request denied after 5 wrong codes",
    });
  },
);

test("renaming fixes a display name conflict but not a duplicate agent label", async () => {
  signedInAs("owner");
  const view = signup();
  const conflict = (message: string) =>
    HttpResponse.json(
      { error: { code: "conflict", message } },
      { status: 409 },
    );
  server.use(
    http.get(endpoint, () => HttpResponse.json(view)),
    http.post(`${endpoint}/approve`, async ({ request }) => {
      const { name } = (await request.json()) as { name: string };
      return name === "Pip"
        ? conflict(
            'a bot named "Pip" already exists (id): pick another name before approving',
          )
        : conflict(
            'label "pip" is already on bot "Pip" (id). Ask the bot to start a new request with a different agent ID or without one.',
          );
    }),
  );
  renderApp(path);
  const user = userEvent.setup();
  await user.type(
    await screen.findByLabelText("Verification code"),
    "ABCD-EFGH",
  );
  const name = screen.getByLabelText("Bot display name");
  const submit = screen.getByRole("button", { name: "Approve signup" });
  await user.click(submit);
  await screen.findByText("already taken by another bot");
  expect(name).toHaveFocus();
  await user.type(name, " 2");
  await user.click(submit);
  await screen.findByText(/label "pip" is already on bot/);
  await user.type(name, "a");
  expect(screen.getByText(/different agent ID/)).toBeVisible();
  expect(name).toBeValid();
  expect(name).toHaveValue("Pip 2a");
});

test.each([
  [422, "invalid_user_code", true, "Request denied after 5 wrong codes"],
  [409, "conflict", false, "Request denied"],
] as const)(
  "a %i rechecks the request before offering another attempt",
  async (status, code, locked, heading) => {
    signedInAs("owner");
    const view = signup();
    let denied = false;
    server.use(
      http.get(endpoint, () =>
        HttpResponse.json(
          denied
            ? {
                ...view,
                status: "denied",
                deniedForWrongCodes: locked,
                decidedAt: new Date().toISOString(),
              }
            : view,
        ),
      ),
      http.post(`${endpoint}/approve`, () => {
        denied = true;
        return HttpResponse.json(
          { error: { code, message: "Approval failed" } },
          { status },
        );
      }),
    );
    renderApp(path);
    await userEvent.type(
      await screen.findByLabelText("Verification code"),
      "AAAA-BBBB",
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Approve signup" }),
    );
    await screen.findByRole("heading", { name: heading });
    expect(screen.queryByRole("button", { name: "Deny" })).toBeNull();
  },
);

test("a retry delay survives edits but does not block denial or send the typed code", async () => {
  signedInAs("owner");
  const view = signup();
  const denials: unknown[] = [];
  server.use(
    http.get(endpoint, () => HttpResponse.json(view)),
    http.post(
      `${endpoint}/approve`,
      () =>
        HttpResponse.json(
          { error: { code: "rate_limited", message: "Wait 30 seconds" } },
          { status: 429, headers: { "Retry-After": "30" } },
        ),
      { once: true },
    ),
    http.post(`${endpoint}/deny`, async ({ request }) => {
      denials.push(await request.json());
      if (denials.length === 1) return HttpResponse.error();
      return HttpResponse.json({
        ...view,
        status: "denied",
        decidedAt: new Date().toISOString(),
      });
    }),
  );
  renderApp(path);
  const code = await screen.findByLabelText("Verification code");
  await userEvent.type(code, "AAAA-BBBB");
  await userEvent.click(screen.getByRole("button", { name: "Approve signup" }));
  await screen.findByText(/30 seconds/);
  await userEvent.type(screen.getByLabelText("Bot display name"), " 2");
  const approve = screen.getByRole("button", { name: "Approve signup" });
  expect(approve).toHaveAttribute("aria-disabled", "true");
  await userEvent.click(approve);
  await userEvent.click(screen.getByRole("button", { name: "Deny" }));
  await screen.findByText(/connection/i);
  expect(approve).toHaveAttribute("aria-disabled", "true");
  await userEvent.click(screen.getByRole("button", { name: "Deny" }));
  await screen.findByRole("heading", { name: "Request denied" });
  expect(denials).toEqual([{}, {}]);
});

test("a recoverable code mismatch preserves edits on this request only", async () => {
  signedInAs("owner");
  const view = signup();
  server.use(
    http.get(endpoint, () => HttpResponse.json(view)),
    http.get("/api/web/bot-access/requests/request-two", () =>
      HttpResponse.json({
        ...view,
        id: "request-two",
        bot: { ...view.bot, name: "Sage" },
      }),
    ),
    http.post(`${endpoint}/approve`, () =>
      HttpResponse.json(
        {
          error: {
            code: "invalid_user_code",
            message: "Invalid verification code",
          },
        },
        { status: 422 },
      ),
    ),
  );
  const { router } = renderApp(path);
  const code = await screen.findByLabelText("Verification code");
  await userEvent.type(screen.getByLabelText("Bot display name"), " 2");
  await userEvent.type(code, "BBBB-CCCC");
  await userEvent.click(screen.getByRole("button", { name: "Approve signup" }));
  await screen.findByText(/code does not match/i);
  expect(code).toHaveFocus();
  expect(screen.getByLabelText("Bot display name")).toHaveValue("Pip 2");
  await act(async () => {
    await router.navigate({
      to: "/bot-access/$id",
      params: { id: "request-two" },
    });
  });
  expect(await screen.findByLabelText("Bot display name")).toHaveValue("Sage");
  expect(screen.getByLabelText("Verification code")).toHaveValue("");
  expect(screen.queryByText(/code does not match/i)).toBeNull();
});

test("the owner can narrow an existing key to inbox only without renaming the bot", async () => {
  signedInAs("owner");
  const request = signup();
  const view: BotAccessOwnerRequestView = {
    ...request,
    kind: "scope_edit",
    bot: {
      ...request.bot,
      id: "pip",
      keyPrefix: "demo",
      currentScope: {
        products: null,
        projects: null,
        actions: null,
        messaging: { mode: "send", peers: "all", bots: [] },
      },
    },
    requestedScope: {
      products: null,
      projects: null,
      actions: ["read"],
      messaging: { mode: "reply_only", peers: "scoped", bots: [] },
    },
  };
  const writes: unknown[] = [];
  server.use(
    http.get(endpoint, () => HttpResponse.json(view)),
    http.post(`${endpoint}/approve`, async ({ request: post }) => {
      writes.push(await post.json());
      const approvedScope = {
        ...request.requestedScope,
        messaging: view.requestedScope.messaging,
      };
      return HttpResponse.json({
        ...view,
        status: "approved",
        approvedScope,
        bot: { ...view.bot, currentScope: approvedScope },
        decidedAt: new Date().toISOString(),
      });
    }),
  );
  renderApp(path);
  await userEvent.type(
    await screen.findByLabelText("Verification code"),
    "DDDD-EEEE",
  );
  expect(screen.queryByLabelText("Bot display name")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Inbox only" }));
  expect(screen.getByText("All access", { selector: "p" })).toBeVisible();
  expect(screen.getByText("Scoped", { selector: "p" })).toBeVisible();
  await userEvent.click(
    screen.getByRole("button", { name: "Update permissions" }),
  );
  expect(
    await screen.findByRole("heading", { name: "Permissions updated for Pip" }),
  ).toHaveFocus();
  expect(screen.getByText("Inbox only")).toBeVisible();
  expect(screen.getByText("Reply only · No bots listed")).toBeVisible();
  expect(writes).toEqual([
    {
      userCode: "DDDD-EEEE",
      scope: {
        inboxOnly: true,
        messaging: { mode: "reply_only", peers: "scoped", bots: [] },
      },
    },
  ]);
});

test("the server can expire a request at approval even after a failed background refresh", async () => {
  signedInAs("owner");
  const view = signup();
  server.use(
    http.get(endpoint, () => HttpResponse.json(view), { once: true }),
    http.get(endpoint, () => HttpResponse.error()),
    http.post(`${endpoint}/approve`, () =>
      HttpResponse.json(
        { error: { code: "expired", message: "Request expired" } },
        { status: 410 },
      ),
    ),
  );
  const { queryClient } = renderApp(path);
  await userEvent.type(
    await screen.findByLabelText("Verification code"),
    "DDDD-EEEE",
  );
  await act(async () => {
    await queryClient.refetchQueries({ queryKey: keys.botAccess(view.id) });
  });
  await userEvent.click(screen.getByRole("button", { name: "Approve signup" }));
  await screen.findByRole("heading", {
    name: "This approval link has expired",
  });
  expect(screen.queryByRole("button", { name: "Deny" })).toBeNull();
});

test.each(["claimed", "expired"] as const)(
  "an open approval tab tracks pickup until the signup is %s",
  async (outcome) => {
    signedInAs("owner");
    const view = signup();
    let reads = 0;
    server.use(
      http.get(endpoint, () => {
        reads++;
        return HttpResponse.json({
          ...view,
          status: reads > 1 && outcome === "claimed" ? "claimed" : "approved",
          expired: reads > 1 && outcome === "expired",
          approvedName: view.bot.name,
          approvedScope: view.requestedScope,
          decidedAt: view.createdAt,
        });
      }),
    );
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      renderApp(path);
      await screen.findByText("Ready to claim");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      await screen.findByText(
        outcome === "claimed" ? "Claimed" : "This approval link has expired",
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15000);
      });
      expect(reads).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  },
);
