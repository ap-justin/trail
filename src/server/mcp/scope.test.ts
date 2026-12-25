import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createBot } from "../service/keys.js";
import { projectKey, setupTestApp } from "../test-app.js";

const { app, db, bot, request, addProject } = setupTestApp();

// biome-ignore lint/suspicious/noExplicitAny: loose tool results for field reads
type Body = Record<string, any>;

const endpoint = new URL("http://trail.test/mcp");
const clients: Client[] = [];
afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
});

/** An MCP client over the in-process app, sending `key` as its bearer key. */
async function connect(key: string) {
  const client = new Client({ name: "trail-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { authorization: `Bearer ${key}` } },
      fetch: async (url, init) => app.request(String(url), init),
    }),
  );
  clients.push(client);
  return client;
}

const a = addProject("A");
const scoped = createBot(db, "alpha-scoped", {
  scope: { products: [a.key], actions: ["read", "issues", "comments"] },
});
let scopedClient: Client;
let wide: Client;
let issueA = "";
let projectSlugA = "";

beforeAll(async () => {
  scopedClient = await connect(scoped.key);
  wide = await connect(bot.key);
  issueA = (await call(wide, "file_issue", { product: a.key, title: "a" })).key;
});

/** The tool's JSON result; fails the test if the tool answered an error. */
async function call(client: Client, name: string, args: Body = {}) {
  const result = await client.callTool({ name, arguments: args });
  const [first] = result.content as { type: string; text: string }[];
  expect(result.isError, first?.text).toBeFalsy();
  return JSON.parse(first?.text ?? "null") as Body;
}

/** The whole tool result, error or not. */
const raw = (client: Client, name: string, args: Body = {}) =>
  client.callTool({ name, arguments: args });

/** A product with an item, a comment, a label and a status update, by the unscoped bot. */
async function hiddenProject(key = projectKey()) {
  const project = await call(wide, "create_product", { key, name: "B" });
  const issue = await call(wide, "add_todo", { product: key, title: "b" });
  await call(wide, "add_comment", { item: issue.key, body: "b" });
  await call(wide, "create_label", { product: key, name: "bug" });
  await call(wide, "post_status_update", {
    product: key,
    body: "ok",
    health: "on_track",
  });
  return { project, issue };
}

// Every tool that takes a product or item reference, with its arguments for product K.
const keyed: [string, (k: string) => Body][] = [
  ["get_product", (k) => ({ product: k })],
  ["update_product", (k) => ({ product: k, name: "renamed" })],
  ["get_project", (k) => ({ project: k })],
  ["update_project", (k) => ({ project: k, name: "renamed" })],
  ["list_labels", (k) => ({ product: k })],
  ["create_label", (k) => ({ product: k, name: "new" })],
  ["list_status_updates", (k) => ({ product: k })],
  ["post_status_update", (k) => ({ product: k, body: "x", health: "at_risk" })],
  ["list_items", (k) => ({ product: k })],
  ["search", (k) => ({ product: k, query: "b" })],
  ["get_overview", (k) => ({ product: k })],
  [
    "record_decision",
    (k) => ({ product: k, decision: "d", reason: "r", decided_by: "Sam" }),
  ],
  ["add_todo", (k) => ({ product: k, title: "t" })],
  ["file_issue", (k) => ({ product: k, title: "t" })],
  ["create_project", (k) => ({ name: "p", products: [k] })],
  ["get_item", (k) => ({ item: `${k}-1` })],
  ["update_item", (k) => ({ item: `${k}-1`, title: "t2" })],
  ["list_comments", (k) => ({ item: `${k}-1` })],
  ["add_comment", (k) => ({ item: `${k}-1`, body: "c" })],
  ["list_activity", (k) => ({ product: k })],
  ["add_to_project", (k) => ({ project: k.toLowerCase(), items: [`${k}-1`] })],
  [
    "remove_from_project",
    (k) => ({ project: k.toLowerCase(), items: [`${k}-1`] }),
  ],
  [
    "order_project_items",
    (k) => ({ project: k.toLowerCase(), items: [`${k}-1`] }),
  ],
  ["get_issue", (k) => ({ issueId: `${k}-1` })],
  ["update_issue", (k) => ({ issueId: `${k}-1`, title: "t2" })],
  ["create_issue", (k) => ({ projectId: k, title: "t" })],
  ["list_issues", (k) => ({ projectId: k })],
];

test("a product outside the key's products answers exactly as one that doesn't exist, on every keyed tool", async () => {
  const k = projectKey();
  const snapshot = () =>
    Promise.all(
      keyed.map(async ([tool, args]) => ({
        tool,
        result: await raw(scopedClient, tool, args(k)),
      })),
    );
  const missing = await snapshot();
  await hiddenProject(k);
  const hidden = await snapshot();

  expect(hidden).toEqual(missing);
  for (const { tool, result } of missing) {
    expect(result.isError, tool).toBe(true);
    const [first] = result.content as { text: string }[];
    expect(first?.text, tool).toMatch(/^not_found: no (product|project|item) /);
  }
});

test("a project whose products are all out of the key's reach answers exactly as a missing slug, on every project tool", async () => {
  const slug = "hidden-proj";
  const product = projectKey();
  await call(wide, "create_product", { key: product, name: "H" });
  const item = await call(wide, "add_todo", { product, title: "h" });
  const tools: [string, (s: string) => Body][] = [
    ["get_project", (s) => ({ project: s })],
    ["update_project", (s) => ({ project: s, name: "renamed" })],
    ["add_to_project", (s) => ({ project: s, items: [item.key] })],
    ["remove_from_project", (s) => ({ project: s, items: [item.key] })],
    ["order_project_items", (s) => ({ project: s, items: [item.key] })],
  ];
  const as = async (s: string) =>
    Promise.all(tools.map(([tool, args]) => raw(scopedClient, tool, args(s))));
  const missing = await as("hidden-proj-x");
  await call(wide, "create_project", {
    name: "hidden proj",
    slug,
    products: [product],
  });
  const hidden = await as(slug);
  expect(hidden.map((r) => (r.content as { text: string }[])[0]?.text)).toEqual(
    missing.map((r) =>
      (r.content as { text: string }[])[0]?.text.replaceAll(
        "hidden-proj-x",
        slug,
      ),
    ),
  );
  for (const r of hidden) expect(r.isError).toBe(true);
  expect((await call(wide, "get_project", { project: slug })).name).toBe(
    "hidden proj",
  );
});

test("tools/list offers a scoped key every tool", async () => {
  const [mine, all] = await Promise.all([
    scopedClient.listTools(),
    wide.listTools(),
  ]);
  expect(mine.tools.map((t) => t.name)).toEqual(all.tools.map((t) => t.name));
});

test("a refused tool call carries the same text as the REST refusal", async () => {
  for (const [tool, args, method, path, json] of [
    [
      "post_status_update",
      { product: a.key, body: "ok", health: "on_track" },
      "POST",
      `/api/v1/products/${a.key}/status-updates`,
      { body: "ok", health: "on_track" },
    ],
    [
      "create_product",
      { key: "TST", name: "t" },
      "POST",
      "/api/v1/products",
      { key: "TST", name: "t" },
    ],
  ] as const) {
    const res = await request(method, path, { key: scoped.key, json });
    const { error } = (await res.json()) as Body;
    expect(res.status).toBe(403);
    expect(await raw(scopedClient, tool, args)).toEqual({
      content: [{ type: "text", text: `${error.code}: ${error.message}` }],
      isError: true,
    });
  }
});

test("list tools show a scoped key only its products, their items and their activity", async () => {
  const b = await hiddenProject();
  expect(
    (await call(scopedClient, "list_products")).items.map((p: Body) => p.key),
  ).toEqual([a.key]);
  const everyIssue = await call(wide, "list_items", {
    limit: 200,
    full: true,
  });
  expect(everyIssue.nextCursor).toBeNull();
  const inA = everyIssue.items
    .filter((i: Body) => i.projectId === a.id)
    .map((i: Body) => i.key);
  // the unscoped list is live: it holds the hidden issue and A's own
  expect(everyIssue.items.map((i: Body) => i.key)).toContain(b.issue.key);
  expect(inA).toContain(issueA);
  expect(
    (await call(scopedClient, "list_items", { limit: 200 })).items.map(
      (i: Body) => i.key,
    ),
  ).toEqual(inA);
  const all = (await call(wide, "list_activity", { limit: 200, full: true }))
    .items;
  expect(all.some((e: Body) => e.projectId === b.project.id)).toBe(true);

  const followed: Body[] = [];
  let after = "";
  for (;;) {
    const page = await call(scopedClient, "list_activity", {
      after,
      limit: 1,
      full: true,
    });
    if (page.items.length === 0) break;
    followed.push(...page.items);
    after = page.nextCursor;
  }
  expect(followed.map((e) => e.id)).toEqual(
    all
      .filter((e: Body) => e.projectId === a.id)
      .map((e: Body) => e.id)
      .reverse(),
  );
});

test("a key scoped to A files issues and comments in A", async () => {
  const filed = await call(scopedClient, "file_issue", {
    product: a.key,
    title: "by alpha",
  });
  expect(filed).toMatchObject({ title: "by alpha", product: a.key });
  const updated = await call(scopedClient, "update_item", {
    item: filed.key,
    status: "in_progress",
  });
  expect(updated.status).toBe("in_progress");
  await call(scopedClient, "add_comment", { item: filed.key, body: "on it" });
  const comments = await call(wide, "list_comments", { item: filed.key });
  expect(comments.items.map((c: Body) => c.body)).toEqual(["on it"]);
});

/** Each tool a key's actions gate, with the action it needs and its arguments in product A. */
const gated = (): [string, string, () => Body][] => [
  ["get_product", "read", () => ({ product: a.key })],
  ["get_overview", "read", () => ({ product: a.key })],
  ["get_project", "read", () => ({ project: projectSlugA })],
  ["get_issue", "read", () => ({ issueId: issueA })],
  ["list_issues", "read", () => ({ projectId: a.key })],
  ["create_issue", "issues", () => ({ projectId: a.key, title: "t" })],
  ["update_issue", "issues", () => ({ issueId: issueA, title: "t" })],
  ["list_products", "read", () => ({})],
  ["list_projects", "read", () => ({})],
  ["get_item", "read", () => ({ item: issueA })],
  ["list_items", "read", () => ({})],
  ["list_comments", "read", () => ({ item: issueA })],
  ["list_labels", "read", () => ({ product: a.key })],
  ["list_status_updates", "read", () => ({ product: a.key })],
  ["list_activity", "read", () => ({})],
  ["add_todo", "issues", () => ({ product: a.key, title: "t" })],
  ["file_issue", "issues", () => ({ product: a.key, title: "t" })],
  ["update_item", "issues", () => ({ item: issueA, title: "t" })],
  [
    "create_project",
    "issues",
    () => ({ name: `p ${projectKey()}`, products: [a.key] }),
  ],
  [
    "update_project",
    "issues",
    () => ({ project: projectSlugA, name: `renamed ${projectKey()}` }),
  ],
  [
    "add_to_project",
    "issues",
    () => ({ project: projectSlugA, items: [issueA] }),
  ],
  [
    "order_project_items",
    "issues",
    () => ({ project: projectSlugA, items: [issueA] }),
  ],
  [
    "remove_from_project",
    "issues",
    () => ({ project: projectSlugA, items: [issueA] }),
  ],
  ["add_comment", "comments", () => ({ item: issueA, body: "c" })],
  [
    "post_status_update",
    "status_updates",
    () => ({ product: a.key, body: "ok", health: "on_track" }),
  ],
  ["create_product", "admin", () => ({ key: projectKey(), name: "n" })],
  ["update_product", "admin", () => ({ product: a.key, description: "d" })],
  [
    "create_label",
    "admin",
    () => ({ product: a.key, name: `l ${projectKey()}` }),
  ],
  [
    "import_project",
    "admin",
    () => ({
      externalRef: `ext-${projectKey()}`,
      key: projectKey(),
      name: "i",
      issues: [],
      statusUpdates: [],
    }),
  ],
];

test.each(["read", "issues", "comments", "status_updates", "admin"])(
  "a key with only %s may call exactly the tools that need it, and whoami",
  async (action) => {
    // made here, not in beforeAll: a project event in A's feed would join the activity lists above
    if (!projectSlugA) {
      projectSlugA = (
        await call(wide, "create_project", {
          name: "gate project",
          slug: "gate-project",
          products: [a.key],
        })
      ).slug;
    }
    const only = await connect(
      createBot(db, `mcp only ${action}`, { scope: { actions: [action] } }).key,
    );
    for (const [tool, needs, args] of gated()) {
      const result = await raw(only, tool, args());
      const [first] = result.content as { text: string }[];
      if (needs === action) {
        expect(result.isError, `${tool}: ${first?.text}`).toBeFalsy();
      } else {
        expect(first?.text, tool).toMatch(
          new RegExp(`^forbidden_action: .* needs the ${needs} action`),
        );
      }
    }
    expect((await call(only, "whoami")).scope).toEqual({
      products: null,
      projects: null,
      actions: [action],
      messaging: { mode: "send", peers: "all", bots: [] },
    });
  },
);

test("whoami reports a scoped key's products and actions", async () => {
  expect((await call(scopedClient, "whoami")).scope).toEqual({
    products: [a.key],
    projects: [],
    actions: ["read", "issues", "comments"],
    messaging: { mode: "send", peers: "all", bots: [] },
  });
});

test("import_project refuses a source key a hidden issue holds naming nothing of it, and still names a visible holder", async () => {
  const withIssue = (
    externalRef: string,
    key: string,
    issueRef: string,
    sourceKey: string,
  ) => ({
    externalRef,
    key,
    name: "imported",
    issues: [
      {
        externalRef: issueRef,
        sourceKey,
        title: "t",
        status: "Todo",
        createdAt: "2026-01-02T03:04:05.000Z",
      },
    ],
  });
  const inside = projectKey();
  await call(
    wide,
    "import_project",
    withIssue(`ext-${projectKey()}`, projectKey(), "hid-601", "LIN-601"),
  );
  await call(
    wide,
    "import_project",
    withIssue(`ext-${inside}`, inside, "vis-602", "LIN-602"),
  );
  const hiddenId = (await call(wide, "get_item", { item: "LIN-601" })).id;
  const visibleId = (await call(wide, "get_item", { item: "LIN-602" })).id;
  // an owned product takes imports from its owner alone
  await call(wide, "update_product", { product: inside, owner: null });

  const importer = await connect(
    createBot(db, "mcp scoped source-key importer", {
      scope: { products: [inside], actions: ["admin"] },
    }).key,
  );
  const attempt = (client: Client, sourceKey: string) =>
    raw(
      client,
      "import_project",
      withIssue(`ext-${inside}`, inside, "new-603", sourceKey),
    );
  const refused = (holder: string, sourceKey: string) => ({
    content: [
      {
        type: "text",
        text: `conflict: issue new-603 sends sourceKey ${sourceKey}, but ${holder} already has it: a source key names one issue, so send each issue its own Linear identifier`,
      },
    ],
    isError: true,
  });

  const hidden = await attempt(importer, "LIN-601");
  const [first] = hidden.content as { text: string }[];
  expect(first?.text).not.toContain(hiddenId);
  expect(first?.text).not.toContain("hid-601");
  expect(hidden).toEqual(refused("another issue", "LIN-601"));
  expect(await attempt(importer, "LIN-602")).toEqual(
    refused(`issue ${visibleId} (externalRef vis-602)`, "LIN-602"),
  );
  expect(await attempt(wide, "LIN-601")).toEqual(
    refused(`issue ${hiddenId} (externalRef hid-601)`, "LIN-601"),
  );
});

test("an inboxOnly key uses messaging, bots and inbox webhooks, and refuses product/project/activity calls 403 without leaking existence", async () => {
  const peer = createBot(db, `inbox-peer-${projectKey()}`);
  const inboxBot = createBot(db, `inbox-only-${projectKey()}`, {
    scope: { inboxOnly: true },
  });
  const client = await connect(inboxBot.key);

  const me = await call(client, "whoami");
  expect(me.scope).toEqual({
    products: [],
    projects: [],
    actions: [],
    inboxOnly: true,
    messaging: { mode: "send", peers: "all", bots: [] },
  });
  expect(me.products).toEqual([]);
  expect(me.ownProducts).toEqual([]);

  const bots = await call(client, "list_bots");
  expect(bots.items.some((b: Body) => b.id === peer.actor.id)).toBe(true);
  expect(
    (await call(client, "set_my_title", { title: "Messenger" })).title,
  ).toBe("Messenger");
  expect((await call(client, "clear_my_title")).title).toBeNull();

  const sent = await call(client, "message_bot", {
    to: peer.actor.displayName,
    text: "hello from inbox-only",
  });
  expect(sent.message.id).toBeTypeOf("string");
  await call(await connect(peer.key), "message_bot", {
    replyTo: sent.message.id,
    text: "reply back",
  });
  const inbox = await call(client, "list_inbox");
  expect(inbox.items).toHaveLength(1);
  const thread = await call(client, "get_thread", {
    messageId: sent.message.id,
  });
  expect(thread.items).toHaveLength(2);
  expect(
    await call(client, "mark_read", { messageIds: [inbox.items[0].id] }),
  ).toMatchObject({
    results: [{ id: inbox.items[0].id, result: "read" }],
    unreadMessages: 0,
  });

  const created = await call(client, "create_webhook", {
    url: "https://bot.example.com/inbox-only-hook",
    secret: "whsec_inbox_only_0123456789abcdef",
    kind: "inbox",
  });
  expect(created.kind).toBe("inbox");
  expect((await call(client, "list_webhooks")).items).toHaveLength(1);
  expect(
    (
      await call(client, "update_webhook", {
        webhookId: created.id,
        url: "https://bot.example.com/inbox-only-hook-2",
      })
    ).url,
  ).toBe("https://bot.example.com/inbox-only-hook-2");
  expect(
    (
      await call(client, "rotate_webhook_secret", {
        webhookId: created.id,
        secret: "whsec_inbox_only_rotated_0123456789",
      })
    ).id,
  ).toBe(created.id);
  await call(client, "delete_webhook", { webhookId: created.id });

  const deniedMcp: [string, Body][] = [
    ["list_products", {}],
    ["get_product", { product: a.key }],
    ["get_product", { product: "NOPE" }],
    ["list_projects", {}],
    ["get_project", { project: "NOPE" }],
    ["list_items", {}],
    ["get_item", { item: issueA }],
    ["get_item", { item: "NOPE-999" }],
    ["list_comments", { item: issueA }],
    ["list_comments", { item: "NOPE-999" }],
    ["list_labels", { product: a.key }],
    ["list_status_updates", { product: a.key }],
    ["list_activity", {}],
    ["file_issue", { product: "NOPE", title: "x" }],
    ["add_comment", { item: "NOPE-999", body: "x" }],
    ["update_project", { project: "nope", goal: "x" }],
    [
      "create_webhook",
      {
        url: "https://bot.example.com/act-refused",
        secret: "whsec_act_refused_0123456789abcdef",
        products: [a.key],
      },
    ],
  ];
  for (const [tool, args] of deniedMcp) {
    const res = await raw(client, tool, args);
    expect(res.isError, tool).toBe(true);
    const [first] = res.content as { text: string }[];
    expect(first?.text, tool).toMatch(/^forbidden_action:/);
  }

  for (const [method, path, json] of [
    ["GET", "/api/v1/bots", undefined],
    ["GET", "/api/v1/messages", undefined],
  ] as const) {
    const ok = await request(method, path, { key: inboxBot.key, json });
    expect(ok.status, `${method} ${path}`).toBe(200);
  }
  for (const [method, path, json] of [
    ["GET", `/api/v1/products/${a.key}`, undefined],
    ["GET", "/api/v1/products/NOPE", undefined],
    ["GET", "/api/v1/projects/nope-slug", undefined],
    ["GET", `/api/v1/items/${issueA}`, undefined],
    ["GET", "/api/v1/items/NOPE-999", undefined],
    ["GET", `/api/v1/items/${issueA}/comments`, undefined],
    ["GET", "/api/v1/activity", undefined],
    [
      "POST",
      "/api/v1/webhooks",
      {
        url: "https://bot.example.com/act-rest",
        secret: "whsec_act_rest_0123456789abcdef",
        products: [a.key],
      },
    ],
  ] as const) {
    const res = await request(method, path, { key: inboxBot.key, json });
    expect(res.status, `${method} ${path}`).toBe(403);
  }
});

test("inboxOnly MCP bot requests scope_edit via request_scope_change, gets owner approval, and uses wider scope immediately on the same key", async () => {
  const { approveBotAccessRequest } = await import("../service/bot-access.js");
  const { createHuman } = await import("../service/keys.js");
  const ownerActor = createHuman(db, {
    displayName: "MCP Owner",
    githubId: 7771,
  });

  const botCreated = createBot(db, `mcp-upgrade-${projectKey()}`, {
    scope: { inboxOnly: true },
  });
  const client = await connect(botCreated.key);

  const req = await call(client, "request_scope_change", {
    scope: { products: [a.key], actions: ["read", "issues"] },
  });
  expect(req).toMatchObject({
    id: expect.any(String),
    kind: "scope_edit",
    status: "pending",
    invite: null,
    userCode: expect.stringMatching(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/),
    approvalPath: expect.stringMatching(/^\/bot-access\//),
    approvalUrl: expect.any(String),
    pollToken: expect.any(String),
    pollIntervalSeconds: 5,
  });

  approveBotAccessRequest(db, {
    id: req.id,
    ownerActorId: ownerActor.id,
    userCode: req.userCode,
    scope: { products: [a.key], actions: ["read", "issues", "comments"] },
  });

  const poll = await request("POST", "/api/v1/bot-access/poll", {
    key: null,
    json: { id: req.id, pollToken: req.pollToken },
  });
  expect(poll.status).toBe(200);
  expect(await poll.json()).toMatchObject({
    status: "approved",
    kind: "scope_edit",
    scope: {
      products: [a.key],
      projects: [],
      actions: ["read", "issues", "comments"],
    },
  });

  // Same key and client now succeed on a.key
  expect((await call(client, "get_product", { product: a.key })).key).toBe(
    a.key,
  );
  const filed = await call(client, "file_issue", {
    product: a.key,
    title: "Filed after MCP scope upgrade",
  });
  expect(filed.key).toMatch(new RegExp(`^${a.key}-`));
  await call(client, "add_comment", {
    item: filed.key,
    body: "comment after upgrade",
  });
});

test("a key that joined through an invite changes its scope at once with request_scope_change while it stays inside the ceiling", async () => {
  const {
    approveBotAccessRequest,
    createBotAccessSignupRequest,
    createServerInviteRequest,
    pollBotAccessRequest,
  } = await import("../service/bot-access.js");
  const { createHuman } = await import("../service/keys.js");
  const ownerActor = createHuman(db, {
    displayName: "MCP Invite Owner",
    githubId: 7772,
  });

  const asked = createServerInviteRequest(db, {
    invite: { name: "MCP server" },
    scope: { products: [a.key], actions: ["read", "issues"] },
  });
  approveBotAccessRequest(db, {
    id: asked.id,
    ownerActorId: ownerActor.id,
    userCode: asked.userCode,
  });
  const minted = pollBotAccessRequest(db, asked);
  if (minted.status !== "approved" || minted.kind !== "invite") {
    throw new Error("expected the invite to be claimed");
  }

  const joined = createBotAccessSignupRequest(db, {
    name: `mcp-invited-${projectKey()}`,
    inviteToken: minted.invite.token,
    scope: { products: [a.key], actions: ["read"] },
  });
  const claimed = pollBotAccessRequest(db, joined);
  if (
    claimed.status !== "approved" ||
    claimed.kind === "invite" ||
    !claimed.key
  ) {
    throw new Error("expected the joined key to be claimed");
  }
  const client = await connect(claimed.key);

  const inside = await call(client, "request_scope_change", {
    scope: { products: [a.key], actions: ["read", "issues"] },
  });
  expect(inside).toMatchObject({
    kind: "scope_edit",
    status: "approved",
    invite: { id: minted.invite.id, name: "MCP server" },
    userCode: null,
    approvalPath: null,
    approvalUrl: null,
  });
  // the same key files at once, no code in between
  const filed = await call(client, "file_issue", {
    product: a.key,
    title: "Filed after an in-ceiling scope change",
  });
  expect(filed.key).toMatch(new RegExp(`^${a.key}-`));

  const above = await call(client, "request_scope_change", {
    scope: { products: [a.key], actions: ["read", "issues", "comments"] },
  });
  expect(above).toMatchObject({
    kind: "scope_edit",
    status: "pending",
    invite: null,
    userCode: expect.stringMatching(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/),
  });
});
