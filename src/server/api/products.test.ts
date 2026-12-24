import { describe, expect, test } from "vitest";
import { createBot, createKey } from "../service/keys.js";
import { atFakeTimeAsync, projectKey, setupTestApp } from "../test-app.js";

const { app, db, bot, addBot, request } = setupTestApp();

const isoTimestamp = expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/);

test("POST /products creates a product as the calling bot and returns 201", async () => {
  const res = await request("POST", "/api/v1/products", {
    json: { key: "TRL", name: "trail", description: "issue tracker" },
  });
  expect(res.status).toBe(201);
  expect(await res.json()).toEqual({
    id: expect.any(String),
    key: "TRL",
    name: "trail",
    kind: "product",
    description: "issue tracker",
    repoUrl: null,
    owner: { id: bot.actor.id, name: "tester", kind: "bot" },
    externalRef: null,
    createdBy: bot.actor.id,
    createdAt: isoTimestamp,
    updatedAt: isoTimestamp,
  });
});

async function createProduct(name: string) {
  const res = await request("POST", "/api/v1/products", {
    json: { key: projectKey(), name },
  });
  return (await res.json()) as { id: string; key: string; name: string };
}

test("GET /products/:id returns the project; an unknown id is a 404", async () => {
  const { id } = await createProduct("get-me");
  const res = await request("GET", `/api/v1/products/${id}`);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ id, name: "get-me" });

  const missing = await request("GET", "/api/v1/products/nope");
  expect(missing.status).toBe(404);
  expect(await missing.json()).toEqual({
    error: {
      code: "not_found",
      message:
        "no product nope: pass the key (like TRL) of a product this key reaches; list_products (GET /api/v1/products) lists them",
    },
  });
});

test("PATCH /products/:id changes only the fields sent", async () => {
  const { id } = await createProduct("before");
  const res = await request("PATCH", `/api/v1/products/${id}`, {
    json: { description: "now described" },
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    id,
    name: "before",
    description: "now described",
  });

  const missing = await request("PATCH", "/api/v1/products/nope", {
    json: { name: "x" },
  });
  expect(missing.status).toBe(404);
});

const validationFailed = (message: unknown) => ({
  error: { code: "validation_failed", message },
});

test.each([
  ["a missing required field", {}, /^name: /],
  ["a field of the wrong type", { name: 7 }, /^name: /],
  ["an empty name", { name: "" }, /^name: /],
  ["a field the schema does not know", { name: "x", nmae: "y" }, /nmae/],
])(
  "POST /products with %s is a 422 naming the field",
  async (_, json, message) => {
    const res = await request("POST", "/api/v1/products", { json });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual(
      validationFailed(expect.stringMatching(message)),
    );
  },
);

test("a blank name the service rejects is a 422 in the same shape", async () => {
  const res = await request("POST", "/api/v1/products", {
    json: { key: projectKey(), name: "   " },
  });
  expect(res.status).toBe(422);
  expect(await res.json()).toEqual(validationFailed("name must not be empty"));
});

test("a write with no body is a 422", async () => {
  const res = await request("POST", "/api/v1/products");
  expect(res.status).toBe(422);
  expect(await res.json()).toEqual(validationFailed(expect.any(String)));
});

test("a body sent without a JSON Content-Type is a 415, not an empty patch", async () => {
  const { id } = await createProduct("typed");
  const res = await app.request(`/api/v1/products/${id}`, {
    method: "PATCH",
    headers: {
      authorization: `Bearer ${bot.key}`,
      "content-type": "text/plain",
    },
    body: JSON.stringify({ name: "renamed" }),
  });
  expect(res.status).toBe(415);
  expect(await res.json()).toEqual({
    error: { code: "unsupported_media_type", message: expect.any(String) },
  });
  const after = await request("GET", `/api/v1/products/${id}`);
  expect(await after.json()).toMatchObject({ name: "typed" });
});

test("malformed JSON is a 400 in the shared shape", async () => {
  const res = await app.request("/api/v1/products", {
    method: "POST",
    headers: {
      authorization: `Bearer ${bot.key}`,
      "content-type": "application/json",
    },
    body: "{not json",
  });
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({
    error: { code: "bad_request", message: expect.any(String) },
  });
});

test.each([
  [
    "cursor=garbage",
    "cursor is invalid: pass a nextCursor exactly as the previous page returned it, or leave cursor out for the first page",
  ],
  ["limit=0", expect.stringMatching(/^limit: /)],
  ["limit=201", expect.stringMatching(/^limit: /)],
  ["limit=two", expect.stringMatching(/^limit: /)],
])("GET /products?%s is a 422", async (query, message) => {
  const res = await request("GET", `/api/v1/products?${query}`);
  expect(res.status).toBe(422);
  expect(await res.json()).toEqual(validationFailed(message));
});

test("GET /products pages newest first through nextCursor", async () => {
  await atFakeTimeAsync(
    ["page-a", "page-b", "page-c"].map((name) => () => createProduct(name)),
  );
  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const query: string = cursor ? `&cursor=${cursor}` : "";
    const res = await request("GET", `/api/v1/products?limit=2${query}`);
    expect(res.status).toBe(200);
    const page = (await res.json()) as {
      items: { name: string }[];
      nextCursor: string | null;
    };
    expect(page.items.length).toBeLessThanOrEqual(2);
    seen.push(...page.items.map((p) => p.name));
    cursor = page.nextCursor;
    pages++;
  } while (cursor !== null);
  expect(pages).toBe(Math.ceil(seen.length / 2));
  expect(new Set(seen).size).toBe(seen.length);
  // earlier tests' products were written at real time, after these fake-stamped ones
  expect(seen.filter((n) => n.startsWith("page-"))).toEqual([
    "page-c",
    "page-b",
    "page-a",
  ]);
});

test("GET /products accepts the limit bounds 1 and 200", async () => {
  await createProduct("bounds");
  for (const limit of [1, 200]) {
    const res = await request("GET", `/api/v1/products?limit=${limit}`);
    expect(res.status).toBe(200);
    const page = (await res.json()) as { items: unknown[] };
    expect(page.items.length).toBeGreaterThanOrEqual(1);
    expect(page.items.length).toBeLessThanOrEqual(limit);
  }
});

test("PATCH /products/:key handing over or clearing the owner by an admin key that isn't the owner is a 403 naming the owner and the operator command", async () => {
  const product = await createProduct("owned elsewhere");
  const outsider = addBot("owner grabber");
  for (const owner of ["owner grabber", null]) {
    const res = await request("PATCH", `/api/v1/products/${product.key}`, {
      json: { owner },
      key: outsider.key,
    });
    expect(res.status, String(owner)).toBe(403);
    expect(await res.json()).toEqual({
      error: {
        code: "forbidden",
        message: `${product.key} is owned by tester: only tester may hand it to another bot or clear its owner over the API. The operator reassigns it with \`trail products set-owner ${product.key} <bot>\``,
      },
    });
  }
  const after = await request("GET", `/api/v1/products/${product.key}`);
  expect(((await after.json()) as { owner: { id: string } }).owner.id).toBe(
    bot.actor.id,
  );
  // its other fields stay open to any admin key
  const renamed = await request("PATCH", `/api/v1/products/${product.key}`, {
    json: { name: "renamed by another admin" },
    key: outsider.key,
  });
  expect(renamed.status).toBe(200);
});

test("the owner hands a product to another bot or clears its owner, and a product with no owner may be claimed", async () => {
  const product = await createProduct("handed over");
  const heir = addBot("product heir");
  const handed = await request("PATCH", `/api/v1/products/${product.key}`, {
    json: { owner: "product heir" },
  });
  expect(handed.status).toBe(200);
  expect(await handed.json()).toMatchObject({
    owner: { id: heir.actor.id, name: "product heir" },
  });
  const cleared = await request("PATCH", `/api/v1/products/${product.key}`, {
    json: { owner: null },
    key: heir.key,
  });
  expect(await cleared.json()).toMatchObject({ owner: null });
  const claimed = await request("PATCH", `/api/v1/products/${product.key}`, {
    json: { owner: "tester" },
  });
  expect(claimed.status).toBe(200);
  expect(await claimed.json()).toMatchObject({
    owner: { id: bot.actor.id },
  });
});

const patchOf = (key: string, json: unknown, apiKey: string) =>
  request("PATCH", `/api/v1/products/${key}`, { json, key: apiKey });
const stored = async (key: string) =>
  (await request("GET", `/api/v1/products/${key}`)).json();

test("PATCH /products/:key by the owner without admin saves name, description and repoUrl, and with owner, kind or key saves nothing", async () => {
  const product = await createProduct("own to edit");
  const worker = createKey(db, bot.actor.id, { actions: ["read", "issues"] });
  const allowed = {
    name: "edited by its owner",
    description: "what it is for",
    repoUrl: "https://github.com/example/edited",
  };
  const saved = await patchOf(product.key, allowed, worker.key);
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject(allowed);

  const before = await stored(product.key);
  for (const json of [
    { kind: "team" },
    { owner: null },
    { key: projectKey() },
    { name: "half saved", kind: "team" },
    { repoUrl: null, owner: null },
  ]) {
    const refused = await patchOf(product.key, json, worker.key);
    expect(refused.status, JSON.stringify(json)).toBe(403);
    expect(await refused.json()).toMatchObject({
      error: {
        code: "forbidden_action",
        message: expect.stringContaining("needs the admin action"),
      },
    });
  }
  expect(await stored(product.key)).toEqual(before);
});

test("PATCH /products/:key without admin by a bot that isn't the owner is a 403 naming the owner and the admin route, saving nothing", async () => {
  const product = await createProduct("not yours to edit");
  const other = createBot(db, "passing editor", {
    scope: { actions: ["read", "issues"] },
  });
  const before = await stored(product.key);
  const refused = await patchOf(product.key, { name: "taken" }, other.key);
  expect(refused.status).toBe(403);
  const { error } = (await refused.json()) as {
    error: { code: string; message: string };
  };
  expect(error.code).toBe("forbidden_action");
  expect(error.message).toMatch(/only tester, its owner/);
  expect(error.message).toMatch(/admin action/);

  await patchOf(product.key, { owner: null }, bot.key);
  const ownerless = await patchOf(product.key, { name: "taken" }, other.key);
  expect(ownerless.status).toBe(403);
  expect(await ownerless.json()).toMatchObject({
    error: {
      code: "forbidden_action",
      message: expect.stringMatching(/has no owner.*admin action/),
    },
  });
  expect(await stored(product.key)).toMatchObject({
    name: (before as { name: string }).name,
  });
});

test("PATCH /products/:key by the owner still needs the issues action and a key that reaches the product", async () => {
  const product = await createProduct("owner on a narrow key");
  const elsewhere = await createProduct("where the key reaches");
  const reader = createKey(db, bot.actor.id, { actions: ["read"] });
  const lacking = await patchOf(product.key, { name: "x" }, reader.key);
  expect(lacking.status).toBe(403);
  expect(await lacking.json()).toMatchObject({
    error: {
      code: "forbidden_action",
      message: expect.stringContaining("needs the issues action"),
    },
  });
  const narrow = createKey(db, bot.actor.id, {
    products: [elsewhere.key],
    actions: ["read", "issues"],
  });
  expect((await patchOf(product.key, { name: "x" }, narrow.key)).status).toBe(
    404,
  );
  expect(await stored(product.key)).toMatchObject({
    name: "owner on a narrow key",
  });
});

describe("PATCH /products/:key with a new key", () => {
  // biome-ignore lint/suspicious/noExplicitAny: loose response bodies for field reads
  type Body = any;
  /** A request that must succeed, and its body. */
  async function ok(
    method: "GET" | "POST" | "PATCH",
    path: string,
    json?: unknown,
  ): Promise<Body> {
    const res = await request(method, `/api/v1${path}`, { json });
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBeLessThan(300);
    return body;
  }
  const refusal = async (path: string, json: unknown, key = bot.key) => {
    const res = await request("POST", `/api/v1${path}`, { json, key });
    return { status: res.status, body: (await res.json()) as Body };
  };
  const rename = (from: string, to: string) =>
    ok("PATCH", `/products/${from}`, { key: to });
  const file = (product: string, title: string) =>
    ok("POST", "/items", { type: "issue", product, title });

  test("the product and its items answer to both keys, and always show the new one", async () => {
    const { id, key: old } = await createProduct("renamed");
    const item = await file(old, "filed before");
    const next = projectKey();
    expect(await rename(old, next.toLowerCase())).toMatchObject({
      id,
      key: next,
    });

    for (const key of [old, old.toLowerCase(), next]) {
      expect(await ok("GET", `/products/${key}`)).toMatchObject({
        id,
        key: next,
      });
      expect(await ok("GET", `/items/${key}-1`)).toMatchObject({
        id: item.id,
        key: `${next}-1`,
      });
      const listed = await ok("GET", `/items?product=${key}`);
      expect(listed.items.map((i: Body) => i.key)).toEqual([`${next}-1`]);
      const found = await ok("GET", `/items?q=${key}-1`);
      expect(found.items.map((i: Body) => i.id)).toEqual([item.id]);
    }

    // writes that name the old keys land on the same product and item
    expect((await file(old, "filed after")).key).toBe(`${next}-2`);
    await ok("POST", `/items/${old}-1/comments`, { body: "still here" });
    await ok("POST", "/items", {
      type: "note",
      product: next,
      title: "about the first",
      about: [`${old}-1`],
    });
    const read = await ok("GET", `/items/${next}-1`);
    expect(read.notes.map((n: Body) => n.title)).toEqual(["about the first"]);
  });

  test("is recorded with the key before and after; the key it has already records nothing", async () => {
    const { key: old } = await createProduct("recorded");
    const next = projectKey();
    await rename(old, next);
    await rename(next, next.toLowerCase());
    const { items } = await ok("GET", `/activity?product=${old}`);
    expect(
      items
        .filter((e: Body) => e.action === "product.updated")
        .map((e: Body) => e.payload),
    ).toEqual([{ key: { from: old, to: next } }]);
  });

  test("every key it had keeps working, and it can take one back", async () => {
    const { id, key: first } = await createProduct("renamed twice");
    const [second, third] = [projectKey(), projectKey()];
    await rename(first, second);
    await rename(second, third);
    await rename(third, first);
    for (const key of [first, second, third]) {
      expect(await ok("GET", `/products/${key}`)).toMatchObject({
        id,
        key: first,
      });
    }
  });

  test("a key a product had is taken for a product, a team, an import, another rename and a project's slug", async () => {
    const { key: old } = await createProduct("holds two keys");
    const other = await createProduct("wants one");
    await rename(old, projectKey());

    const taken = await patchOf(other.key, { key: old }, bot.key);
    expect(taken.status).toBe(409);
    expect(await taken.json()).toMatchObject({ error: { code: "conflict" } });
    const newcomer = createBot(db, "team seeker", {
      scope: { actions: ["read", "issues"] },
    });
    for (const [path, json, key] of [
      ["/products", { key: old, name: "again" }, bot.key],
      ["/teams", { key: old, name: "again" }, newcomer.key],
      [
        "/import",
        { externalRef: "taken-1", key: old, name: "again", issues: [] },
        bot.key,
      ],
      [
        "/projects",
        { name: "x", slug: old.toLowerCase(), products: [other.key] },
        bot.key,
      ],
    ] as const) {
      const { status, body } = await refusal(path, json, key);
      expect([path, status, body.error.code]).toEqual([path, 409, "conflict"]);
    }
    // a slug made from a name steps around it, as it does around a key in use
    const derived = await ok("POST", "/projects", {
      name: old,
      products: [other.key],
    });
    expect(derived.slug).not.toBe(old.toLowerCase());
  });

  test("can't be a key in use or a project's slug, and a refused one saves nothing", async () => {
    const product = await createProduct("stays put");
    const other = await createProduct("in the way");
    const slug = projectKey().toLowerCase();
    await ok("POST", "/projects", { name: "x", slug, products: [other.key] });
    for (const key of [other.key, slug]) {
      const res = await patchOf(product.key, { key, name: "moved" }, bot.key);
      expect(res.status, key).toBe(409);
    }
    expect(
      (await patchOf(product.key, { key: "TOO-LONG-KEY" }, bot.key)).status,
    ).toBe(422);
    expect(await stored(product.key)).toMatchObject({ name: "stays put" });
  });

  test("a limited key learns nothing of what holds the key it asks for", async () => {
    const seen = await createProduct("seen");
    const { key: old } = await createProduct("hidden");
    const now = projectKey();
    await rename(old, now);
    const slug = projectKey().toLowerCase();
    await ok("POST", "/projects", { name: "x", slug, products: [now] });
    const limited = createBot(db, "limited renamer", {
      scope: { products: [seen.key], actions: ["read", "admin"] },
    });
    for (const key of [now, old, slug]) {
      const res = await patchOf(seen.key, { key }, limited.key);
      expect([res.status, ((await res.json()) as Body).error.message]).toEqual([
        409,
        "that key is not available: choose another key",
      ]);
    }
    const next = projectKey();
    for (const key of [next, seen.key]) {
      const res = await patchOf(seen.key, { key }, limited.key);
      expect(res.status, key).toBe(200);
    }
  });

  test("a hidden product's old key answers as a key that never was", async () => {
    const seen = await createProduct("seen");
    const { key: old } = await createProduct("hidden");
    await file(old, "secret");
    await rename(old, projectKey());
    const outsider = createBot(db, "outside the rename", {
      scope: { products: [seen.key] },
    });
    const never = projectKey();
    const answers = (key: string) =>
      Promise.all(
        [
          ["GET", `/products/${key}`],
          ["GET", `/items/${key}-1`],
          ["GET", `/items?product=${key}`],
          ["GET", `/items?q=${key}`],
          ["GET", `/activity?product=${key}`],
          ["PATCH", `/products/${key}`, { key: projectKey() }],
          [
            "POST",
            "/items",
            {
              type: "issue",
              product: seen.key,
              title: "t",
              dependsOn: [`${key}-1`],
            },
          ],
        ].map(async ([method, path, json]) => {
          const res = await request(
            method as "GET" | "POST" | "PATCH",
            `/api/v1${path}`,
            { json, key: outsider.key },
          );
          return [path, res.status, await res.text()]
            .join(" ")
            .replaceAll(key, "KEY");
        }),
      );
    expect(await answers(old)).toEqual(await answers(never));
  });
});
