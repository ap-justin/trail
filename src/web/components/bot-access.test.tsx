import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { BotAccessView } from "@/components/bot-access";
import type {
  BotAccessOwnerRequestView,
  BotAccessScopeView,
} from "@/lib/api-types";
import { photoUrlFor } from "@/test/fixtures";

function setup(
  scope: Partial<BotAccessScopeView> = {},
  changes: Partial<BotAccessOwnerRequestView> = {},
) {
  const request: BotAccessOwnerRequestView = {
    id: "request",
    kind: "signup",
    status: "pending",
    expired: false,
    deniedForWrongCodes: false,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 600000).toISOString(),
    decidedAt: null,
    bot: {
      name: "Sample",
      id: null,
      label: "agent",
      title: null,
      photoUrl: null,
      keyPrefix: null,
      currentScope: null,
    },
    requestedScope: {
      products: ["A"],
      projects: ["launch"],
      actions: ["read"],
      messaging: { mode: "send", peers: "scoped", bots: ["Helper"] },
      ...scope,
    },
    approvedName: null,
    approvedScope: null,
    availableProducts: [
      { key: "A", kind: "product", name: "Pages", ownerId: "alpha" },
      { key: "B", kind: "team", name: "Support", ownerId: "beta" },
    ],
    availableProjects: [
      { slug: "launch", name: "Launch", productKeys: ["A", "B"] },
    ],
    availableBots: [
      { id: "alpha", name: "Ada", title: null, photoUrl: null },
      { id: "beta", name: "Max", title: null, photoUrl: null },
      { id: "extra", name: "Helper", title: null, photoUrl: null },
      { id: "other", name: "Pat", title: "Designer", photoUrl: null },
    ],
    invite: null,
    inviteSettings: null,
    ...changes,
  };
  const onApprove = vi.fn();
  render(
    <BotAccessView
      request={request}
      onApprove={onApprove}
      ownerName="Owner"
      onDeny={vi.fn()}
      pending={null}
      error={null}
      onClearError={vi.fn()}
    />,
  );
  const user = userEvent.setup();
  return {
    user,
    onApprove,
    press: (name: string) => user.click(screen.getByRole("button", { name })),
    code: () =>
      user.type(screen.getByLabelText("Verification code"), "abcd efgh"),
  };
}

test("a project adds its owners once and losing the project leaves only directly granted owners", async () => {
  const { user, code, press, onApprove } = setup({
    messaging: { mode: "send", peers: "scoped", bots: ["Ada"] },
  });
  const owners = within(screen.getByRole("region", { name: "Product owners" }));
  expect(owners.getAllByText("Ada")).toHaveLength(1);
  expect(owners.getByText("Max")).toBeVisible();
  await user.click(screen.getByRole("checkbox", { name: /Launch/ }));
  expect(owners.queryByText("Max")).toBeNull();
  expect(owners.getByText("Ada")).toBeVisible();
  await press("Remove Ada");
  expect(owners.getByText("Ada")).toBeVisible();
  await press("Add bot");
  const search = await screen.findByRole("combobox", { name: "Search bots" });
  await user.type(search, "no-match");
  expect(await screen.findByText("No matching bots")).toBeVisible();
  await user.keyboard("{Escape}");
  expect(screen.getByRole("button", { name: "Add bot" })).toHaveFocus();
  await press("Add bot");
  await user.type(await screen.findByRole("combobox"), "Designer");
  await user.keyboard("{Enter}");
  expect(
    await screen.findByRole("button", { name: "Remove Pat" }),
  ).toBeVisible();
  await code();
  await press("Approve signup");
  expect(onApprove).toHaveBeenCalledWith({
    userCode: "ABCD-EFGH",
    name: "Sample",
    scope: {
      products: ["A"],
      projects: [],
      actions: ["read"],
      messaging: { mode: "send", peers: "scoped", bots: ["other"] },
    },
  });
});

test("a bot with a photo shows it, and one without shows its initial", () => {
  const photoUrl = photoUrlFor("alpha", "3f");
  setup(
    {},
    {
      kind: "scope_edit",
      bot: {
        id: "alpha",
        name: "Ada",
        title: null,
        photoUrl,
        label: null,
        keyPrefix: "abc",
        currentScope: {
          products: ["A"],
          projects: [],
          actions: ["read"],
          messaging: { mode: "send", peers: "scoped", bots: [] },
        },
      },
      availableBots: [
        { id: "beta", name: "Max", title: null, photoUrl: null },
        { id: "extra", name: "Helper", title: null, photoUrl },
      ],
    },
  );
  const heading = screen.getByRole("heading", {
    name: "Update permissions for Ada",
  });
  expect(
    heading.closest("header")?.querySelector("[data-actor-kind] img"),
  ).toHaveAttribute("src", photoUrl);
  const avatarIn = (region: string, name: string) =>
    within(screen.getByRole("region", { name: region })).getByRole("img", {
      name: `${name}, bot`,
    });
  const helper = avatarIn("Added bots", "Helper");
  expect(helper.querySelector("img")).toHaveAttribute("src", photoUrl);
  const max = avatarIn("Product owners", "Max");
  expect(max.querySelector("img")).toBeNull();
  expect(max).toHaveTextContent("M");
});

test("losing an explicit grant does not mark the same product owner as removed", () => {
  setup(
    {
      projects: [],
      messaging: { mode: "send", peers: "scoped", bots: ["Pat"] },
    },
    {
      kind: "scope_edit",
      bot: {
        name: "Max",
        id: "beta",
        label: null,
        keyPrefix: "abc",
        title: null,
        photoUrl: null,
        currentScope: {
          products: ["A"],
          projects: [],
          actions: ["read"],
          messaging: { mode: "send", peers: "scoped", bots: ["Ada"] },
        },
      },
    },
  );
  const comparison = within(
    screen.getByRole("region", { name: "Requested access" }),
  );
  expect(comparison.getAllByText("Ada")).toHaveLength(2);
  expect(comparison.getByLabelText("Removed").parentElement).toHaveTextContent(
    "Ada",
  );
  expect(comparison.getByLabelText("Added").parentElement).toHaveTextContent(
    "Pat",
  );
  expect(comparison.getByText("Send")).toBeVisible();
});

test("an empty selection cannot turn into an unrestricted key", async () => {
  const { user, code, press, onApprove } = setup({ projects: [] });
  await press("Approve signup");
  expect(screen.getByLabelText("Verification code")).toHaveFocus();
  await code();
  await user.click(screen.getByRole("checkbox", { name: /Pages/ }));
  await user.click(screen.getByRole("checkbox", { name: /^read/ }));
  await press("Approve signup");
  expect(
    screen.getByText("pick at least one product or project"),
  ).toBeVisible();
  expect(screen.getByText("pick at least one action")).toBeVisible();
  expect(onApprove).not.toHaveBeenCalled();
  await press("Inbox only");
  await press("Off");
  await press("All bots");
  await press("Approve signup");
  expect(onApprove).toHaveBeenCalledWith(
    expect.objectContaining({
      scope: {
        inboxOnly: true,
        messaging: { mode: "off", peers: "all", bots: [] },
      },
    }),
  );
});

test("a signup says which bots it asked to message, product owners first", () => {
  setup();
  expect(screen.getByText(/^Messaging requested/)).toHaveTextContent(
    /^Messaging requested Send Ada, Max, Helper$/,
  );
});

test("a signup that asked for no messaging says Off and names no bots", () => {
  setup({ messaging: { mode: "off", peers: "all", bots: [] } });
  expect(screen.getByText(/^Messaging requested/)).toHaveTextContent(
    /^Messaging requested Off$/,
  );
});

test("an approved signup says who approved it and when", () => {
  setup(
    {},
    {
      status: "claimed",
      approvedName: "Sample",
      approvedScope: {
        products: ["A"],
        projects: [],
        actions: ["read"],
        messaging: { mode: "send", peers: "scoped", bots: [] },
      },
      decidedAt: new Date(2025, 11, 2, 9, 41).toISOString(),
    },
  );
  expect(screen.getByText(/^Approved by/)).toHaveTextContent(
    /^Approved by Owner Dec 2, 2025$/,
  );
});

test("limiting actions only keeps unrestricted products and projects when messaging changes", async () => {
  const { press, code, onApprove } = setup({ products: null, projects: null });
  await press("Reply only");
  await code();
  await press("Approve signup");
  expect(onApprove).toHaveBeenCalledWith(
    expect.objectContaining({
      scope: {
        products: null,
        projects: null,
        actions: ["read"],
        messaging: { mode: "reply_only", peers: "scoped", bots: ["extra"] },
      },
    }),
  );
});

test("all access clears tracker limits and preserves the messaging list", async () => {
  const { press, code, onApprove } = setup({});
  await press("All access");
  await code();
  await press("Approve signup");
  expect(onApprove).toHaveBeenCalledWith(
    expect.objectContaining({
      scope: {
        products: null,
        projects: null,
        actions: null,
        messaging: { mode: "send", peers: "scoped", bots: ["extra"] },
      },
    }),
  );
});

test("a pending decision closes exactly when the link expires", () => {
  vi.useFakeTimers();
  try {
    setup({}, { expiresAt: new Date(Date.now() + 2500).toISOString() });
    expect(screen.getByRole("button", { name: "Deny" })).toBeVisible();
    act(() => vi.advanceTimersByTime(2500));
    expect(
      screen.getByRole("heading", { name: "This approval link has expired" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Deny" })).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("narrowing an unrestricted request to Scoped requires explicit choices", async () => {
  const { press, code, onApprove } = setup({
    products: null,
    projects: null,
    actions: null,
  });
  await code();
  await press("Scoped");
  await press("Approve signup");
  expect(
    screen.getByRole("group", { name: "Products and projects" }),
  ).toHaveFocus();
  expect(onApprove).not.toHaveBeenCalled();
});

test("an edit can remove tracker access while retaining explicit messaging grants and identity", async () => {
  const { press, code, onApprove } = setup(
    {},
    {
      kind: "scope_edit",
      bot: {
        id: "beta",
        name: "Max",
        title: null,
        photoUrl: null,
        label: "agent",
        keyPrefix: "abc",
        currentScope: {
          products: ["A", "B"],
          projects: [],
          actions: ["read"],
          messaging: { mode: "send", peers: "all", bots: [] },
        },
      },
    },
  );
  expect(screen.queryByLabelText("Bot display name")).toBeNull();
  expect(
    within(screen.getByRole("region", { name: "Product owners" })).queryByText(
      "Max",
    ),
  ).toBeNull();
  await press("Inbox only");
  await press("All bots");
  await press("Product owners and listed bots");
  await code();
  await press("Update permissions");
  expect(onApprove).toHaveBeenCalledWith({
    userCode: "ABCD-EFGH",
    scope: {
      inboxOnly: true,
      messaging: { mode: "send", peers: "scoped", bots: ["extra"] },
    },
  });
});
