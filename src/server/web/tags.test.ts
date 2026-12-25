import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { product } from "../db/schema.js";
import { createBot, createKey, revokeKey } from "../service/keys.js";
import { atFakeTimeAsync, setupTestApp } from "../test-app.js";
import { type Body, webSeed } from "./test-seed.js";

const { db, request, signIn, owner, addProject, addMember } = setupTestApp();
const ownerCookie = await signIn(owner);
const { get, item, project } = webSeed(request);

let members = 0;
const memberOf = (...ids: string[]) => addMember(`member-${++members}`, ids);

const comment = (key: string, body: string, as?: string) =>
  request("POST", `/api/v1/items/${key}/comments`, { json: { body }, key: as });
const mentions = async (key: string, cookie = ownerCookie) =>
  (await get(`/items/${key}`, cookie)).body.mentions;
const refs = (read: { items: { ref: string; key: string }[] }) =>
  read.items.map(({ ref, key }) => [ref, key]);

const tags = async (key: string, q: string, cookie = ownerCookie) => {
  const { status, body } = await get(
    `/items/${key}/tags/items?q=${encodeURIComponent(q)}`,
    cookie,
  );
  expect(status).toBe(200);
  return body.items.map((i: Body) => i.key) as string[];
};
const tagBots = async (key: string, cookie = ownerCookie) => {
  const { status, body } = await get(`/items/${key}/tags/bots`, cookie);
  expect(status).toBe(200);
  return body.bots.map((b: Body) => b.name) as string[];
};

const importItem = async (sourceKey: string, title: string) => {
  const res = await request("POST", "/api/v1/import", {
    json: {
      externalRef: `import-${sourceKey}`,
      key: `I${sourceKey.replace("-", "")}`,
      name: "Imported",
      issues: [
        {
          externalRef: sourceKey,
          sourceKey,
          title,
          status: "Todo",
          createdAt: "2026-01-02T03:04:05.000Z",
        },
      ],
    },
  });
  expect(res.status).toBe(200);
  return `I${sourceKey.replace("-", "")}-1`;
};

test("an item's page carries what its description and comments name, by the item's key now, before a rename or in its source", async () => {
  const p = addProject("Here");
  const other = addProject("Renamed");
  const named = await item(other.key, "issue", {
    title: "Named",
    status: "in_progress",
  });
  const imported = await importItem("LIN-9", "From before");
  const renamed = await request("PATCH", `/api/v1/products/${other.key}`, {
    json: { key: "NEWKEY" },
  });
  expect(renamed.status).toBe(200);
  const description = `Follows ${named.toLowerCase()} and \`LIN-9\``;
  const page = await item(p.key, "issue", { description });
  const said = `See @lin-9, NEWKEY-1, NOPE-1, NEWKEY-99 and ${page}.`;
  await comment(page, said);

  const { body } = await get(`/items/${page}`, ownerCookie);
  // the texts come back as they were written
  expect(body.description).toBe(description);
  expect(
    body.timeline.flatMap((e: Body) => (e.comment ? e.comment.body : [])),
  ).toEqual([said]);
  const read = body.mentions;
  expect(read.items).toContainEqual({
    ref: named,
    key: "NEWKEY-1",
    title: "Named",
    type: "issue",
    status: "in_progress",
  });
  expect(refs(read).sort()).toEqual(
    [
      [named, "NEWKEY-1"],
      ["LIN-9", imported],
      ["NEWKEY-1", "NEWKEY-1"],
      [page, page],
    ].sort(),
  );
});

test("someone who can't open an item sees no trace of it: on a page, in the reply to their comment, or in the list", async () => {
  const p = addProject("Seen");
  const hidden = addProject("Hidden");
  const member = await memberOf(p.id);
  const secret = await item(hidden.key, "issue", { title: "Secret plan" });
  const secretImport = await importItem("SRC-4", "Secret import");
  const renamed = await request("PATCH", `/api/v1/products/${hidden.key}`, {
    json: { key: "HIDNOW" },
  });
  expect(renamed.status).toBe(200);
  const spellings = [secret, "HIDNOW-1", "src-4", secretImport];
  const text = `Blocked by ${spellings.join(", ")} and @${secret}`;
  const page = await item(p.key, "issue");
  const described = await request("PATCH", `/api/v1/items/${page}`, {
    json: { description: `${text} ${page}` },
  });
  expect(described.status).toBe(200);
  await comment(page, text);
  const raw = async (method: string, path: string, json?: unknown) =>
    (
      await request(method, `/api/web/items/${page}${path}`, {
        key: null,
        cookie: member,
        json,
      })
    ).text();

  // the owner is shown them all, so there is something to hide
  expect(
    refs(await mentions(page))
      .map(([ref]) => ref)
      .sort(),
  ).toEqual([secret, "HIDNOW-1", secretImport, "SRC-4", page].sort());
  const read = await raw("GET", "");
  expect(read).not.toContain("Secret");
  // the page's own key comes back, so the read does list what the member can open
  expect(JSON.parse(read).mentions.bots).toEqual([]);
  expect(refs(JSON.parse(read).mentions)).toEqual([[page, page]]);

  const posted = await raw("POST", "/comments", { body: `${text} ${page}` });
  expect(posted).not.toContain("Secret");
  expect(refs(JSON.parse(posted).mentions)).toEqual([[page, page]]);

  const asked = await request("PATCH", `/api/v1/items/${page}`, {
    json: { waiting_on: `member-${members}`, ask: "Merge it?" },
  });
  expect(asked.status).toBe(200);
  const { waitingSince } = (await asked.json()) as Body;
  const answered = await raw("POST", "/answer", {
    waitingSince,
    body: `${text} ${page}`,
  });
  expect(answered).not.toContain("Secret");
  expect(refs(JSON.parse(answered).mentions)).toEqual([[page, page]]);

  for (const route of ["bots", "items"]) {
    const missing = await get(`/items/NOPE-1/tags/${route}`, member);
    expect(missing.status).toBe(404);
    // one hidden item's former key and another's source key, which find them for the owner
    for (const ref of [secret, "src-4"]) {
      const path = `/items/${ref}/tags/${route}`;
      expect((await get(path, ownerCookie)).status, path).toBe(200);
      const { status, body } = await get(path, member);
      expect(status, path).toBe(404);
      expect(body, path).toEqual({
        error: {
          ...missing.body.error,
          message: missing.body.error.message.replace("NOPE-1", ref),
        },
      });
    }
  }

  for (const typed of [
    ...spellings,
    ...[hidden.key, "HIDNOW", "HIDNOW-", "SRC-"],
    ...["secret", "secret plan", "plan", "import"],
  ]) {
    const q = encodeURIComponent(typed);
    expect(await raw("GET", `/tags/items?q=${q}`), typed).toBe('{"items":[]}');
    expect(await tags(page, typed), typed).not.toEqual([]);
  }
  expect(await tags(page, "", member)).toEqual([]);
  // a word that is a hidden product's key finds titles, as a word that is no key does
  const titled = await item(p.key, "issue", { title: "HIDNOW rollout" });
  expect(await tags(page, "HIDNOW", member)).toEqual([titled]);
});

test("a hidden item's key that is also a visible item's source key names the visible item alone, and the hidden one for who sees it", async () => {
  const p = addProject("Shared");
  const hidden = addProject("Kept");
  const secret = await item(hidden.key, "issue", { title: "Secret plan" });
  const twin = await importItem(secret, "Twin from before");
  const [twinProduct = ""] = twin.split("-");
  const imported = db
    .select({ id: product.id })
    .from(product)
    .where(eq(product.key, twinProduct))
    .get() as { id: string };
  const member = await memberOf(p.id, imported.id);
  const page = await item(p.key, "issue", { description: `Needs ${secret}` });
  const raw = async (method: string, path: string, json?: unknown) =>
    (
      await request(method, `/api/web/items/${page}${path}`, {
        key: null,
        cookie: member,
        json,
      })
    ).text();
  const shown = [
    {
      ref: secret,
      key: twin,
      title: "Twin from before",
      type: "todo",
      status: "open",
    },
  ];

  const read = await raw("GET", "");
  expect(read).not.toContain("Secret");
  expect(JSON.parse(read).mentions.items).toEqual(shown);

  const posted = await raw("POST", "/comments", { body: `See ${secret}` });
  expect(posted).not.toContain("Secret");
  expect(JSON.parse(posted).mentions.items).toEqual(shown);

  const listed = await raw("GET", `/tags/items?q=${secret}`);
  expect(listed).not.toContain("Secret");
  expect(JSON.parse(listed).items.map((i: Body) => i.key)).toEqual([twin]);

  expect((await mentions(page)).items).toMatchObject([
    { ref: secret, key: secret, title: "Secret plan" },
  ]);
});

test("the keys sent for the list start only the items of products the viewer sees, a former key too", async () => {
  const p = addProject("Mine");
  const hidden = addProject("Theirs");
  for (const [from, to] of [
    [p.key, "MINENOW"],
    [hidden.key, "THEIRSNOW"],
  ]) {
    const renamed = await request("PATCH", `/api/v1/products/${from}`, {
      json: { key: to },
    });
    expect(renamed.status).toBe(200);
  }
  const page = await item("MINENOW", "issue");
  const keysFor = async (cookie: string) =>
    (await get(`/items/${page}/tags/bots`, cookie)).body.productKeys;
  expect((await keysFor(await memberOf(p.id))).sort()).toEqual(
    [p.key, "MINENOW"].sort(),
  );
  expect(await keysFor(ownerCookie)).toEqual(
    expect.arrayContaining([p.key, "MINENOW", hidden.key, "THEIRSNOW"]),
  );
});

test("the bots named with an @ come in their own spelling, with their page for the owner alone", async () => {
  const p = addProject("Bots");
  const kit = createBot(db, "Kit").actor;
  createBot(db, "Kit Tran");
  const page = await item(p.key, "issue", { description: "Ask @KIT, a@Kit.x" });
  await comment(page, "and (@kit tran), not Kit");
  expect((await mentions(page)).bots).toEqual([
    { name: "Kit", id: kit.id },
    { name: "Kit Tran", id: expect.any(String) },
  ]);
  expect((await mentions(page, await memberOf(p.id))).bots).toEqual([
    { name: "Kit", id: null },
    { name: "Kit Tran", id: null },
  ]);
});

test("a comment full of keys is resolved whole", async () => {
  const p = addProject("Long");
  const page = await item(p.key, "issue");
  const last = await item(p.key, "issue", { title: "At the end" });
  const keys = Array.from({ length: 6000 }, (_, i) => `ZZ-${i + 1}`);
  await comment(page, `${keys.join(" ")} ${last}`);
  expect(refs(await mentions(page))).toEqual([[last, last]]);
});

test("the bots listed are those whose live keys can read and comment on the item now", async () => {
  const p = addProject("Reach");
  const elsewhere = addProject("Elsewhere");
  const joint = addProject("Joint");
  const page = await item(p.key, "issue");
  const slug = await project("Reach project", [p.key, joint.key], [page]);
  const unlinked = await project("Other project", [p.key]);
  const add = (name: string, scope: Parameters<typeof createBot>[2]) =>
    createBot(db, name, scope);

  add("R product", { scope: { products: [p.key] } });
  add("R project", { scope: { projects: [slug] } });
  add("R implied", { scope: { products: [joint.key] } });
  const split = add("R both keys", {
    scope: { products: [p.key], actions: ["read"] },
  });
  createKey(db, split.actor.id, {
    products: [p.key],
    actions: ["comments"],
  });
  // none of these can
  add("R elsewhere", { scope: { products: [elsewhere.key] } });
  add("R other project", { scope: { projects: [unlinked] } });
  add("R read only", { scope: { products: [p.key], actions: ["read"] } });
  add("R inbox only", { scope: { inboxOnly: true } });
  const revoked = add("R revoked", { scope: { products: [p.key] } });
  revokeKey(db, revoked.key.slice(6, 14));

  const listed = () =>
    tagBots(page).then((names) => names.filter((n) => n.startsWith("R ")));
  expect(await listed()).toEqual([
    "R both keys",
    "R implied",
    "R product",
    "R project",
  ]);
  const left = await request(
    "DELETE",
    `/api/v1/projects/${slug}/items/${page}`,
  );
  expect(left.status).toBeLessThan(300);
  expect(await listed()).toEqual(["R both keys", "R product"]);
});

test("bots come assignee first, then the latest in the item's activity, then by name", async () => {
  const p = addProject("Order");
  const scope = { products: [p.key] };
  const make = (name: string) => createBot(db, name, { scope });
  make("O zoe");
  make("O Ada");
  const early = make("O early");
  const late = make("O late");
  const worker = make("O worker");
  const page = await item(p.key, "issue", { status: "open" });
  await request("PATCH", `/api/v1/items/${page}`, {
    json: { assignee: worker.actor.id },
  });
  await comment(page, "first", early.key);
  await comment(page, "second", late.key);
  const names = await tagBots(page);
  expect(names.filter((n) => n.startsWith("O "))).toEqual([
    "O worker",
    "O late",
    "O early",
    "O Ada",
    "O zoe",
  ]);
});

test("someone invited to a product is listed only the bots they already see in it", async () => {
  const p = addProject("Named");
  const hidden = addProject("Unseen");
  const member = await memberOf(p.id);
  const page = await item(p.key, "issue");
  const other = await item(p.key, "issue");
  const both = { scope: { products: [p.key, hidden.key] } };
  createBot(db, "N silent", both);
  const own = (projectId: string, botId: string) =>
    db
      .update(product)
      .set({ ownerId: botId })
      .where(eq(product.id, projectId))
      .run();
  const assign = async (key: string, botId: string) => {
    const res = await request("PATCH", `/api/v1/items/${key}`, {
      json: { assignee: botId },
    });
    expect(res.status).toBe(200);
  };
  const busy = createBot(db, "N busy elsewhere", both);
  const theirs = await item(hidden.key, "issue", { key: busy.key });
  await assign(theirs, busy.actor.id);
  own(hidden.id, busy.actor.id);
  const assignee = createBot(db, "N assignee", both);
  await assign(other, assignee.actor.id);
  own(p.id, createBot(db, "N owner", both).actor.id);
  const author = createBot(db, "N author", both);
  await comment(other, "hello", author.key);
  const named = (cookie: string) =>
    tagBots(page, cookie).then((names) =>
      names.filter((n) => n.startsWith("N ")),
    );
  expect(await named(member)).toEqual(["N assignee", "N author", "N owner"]);
  expect(await named(ownerCookie)).toEqual([
    "N assignee",
    "N author",
    "N busy elsewhere",
    "N owner",
    "N silent",
  ]);
});

test("items are listed latest first with this product's own ahead, and never the item itself or a hidden one", async () => {
  const p = addProject("Items");
  const q = addProject("More items");
  const hidden = addProject("Out of sight");
  const member = await memberOf(p.id, q.id);
  const file = (product: string, title: string) => () =>
    item(product, "issue", { title });
  const [page, , anchor, oldHere, elsewhere, here, secret] =
    (await atFakeTimeAsync([
      file(p.key, "Low tide page"),
      file(q.key, "Buoy"),
      file(q.key, "Anchor"),
      file(p.key, "The low tide readings"),
      file(q.key, "Low-tide alarm"),
      file(p.key, "Below the tide"),
      file(hidden.key, "Low tide secret"),
    ])) as [string, string, string, string, string, string, string];

  // four of the five the member could be shown
  expect(await tags(page, "", member)).toEqual([
    here,
    oldHere,
    elsewhere,
    anchor,
  ]);
  expect(await tags(page, "LOW", member)).toEqual([oldHere, elsewhere]);
  expect(await tags(page, "low tide ", member)).toEqual([oldHere]);
  expect(await tags(page, "ow", member)).toEqual([]);
  expect(await tags(page, "l*w", member)).toEqual([]);
  expect(await tags(page, "low")).toContain(secret);
  expect(await tags(page, secret, member)).toEqual([]);
  expect(await tags(page, hidden.key, member)).toEqual([]);
});

test("a key lists the exact item first, then the keys starting with it, latest first, at most 8", async () => {
  const p = addProject("Keys");
  const page = await item(p.key, "issue");
  await atFakeTimeAsync(
    Array.from({ length: 21 }, () => () => item(p.key, "issue")),
  );
  const first = `${p.key}-2`;
  const starting = await tags(page, first.toLowerCase());
  expect(starting).toEqual([
    first,
    `${p.key}-22`,
    `${p.key}-21`,
    `${p.key}-20`,
  ]);
  const all = await tags(page, p.key);
  expect(all).toHaveLength(8);
  expect(all).not.toContain(page);

  const renamed = await request("PATCH", `/api/v1/products/${p.key}`, {
    json: { key: "KEYSNOW" },
  });
  expect(renamed.status).toBe(200);
  expect(await tags("KEYSNOW-1", first)).toEqual([
    "KEYSNOW-2",
    "KEYSNOW-22",
    "KEYSNOW-21",
    "KEYSNOW-20",
  ]);
  const imported = await importItem("OLD-77", "By source key");
  expect(await tags("KEYSNOW-1", "old-7")).toEqual([imported]);
});
