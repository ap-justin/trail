import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { migrate, openDatabase } from "../db/client.js";
import {
  actor,
  apiKey,
  apiKeyMessagePeer,
  apiKeyProduct,
  apiKeyProject,
  product,
  project,
  projectProduct,
  webhookSubscription,
} from "../db/schema.js";
import { ConflictError, NotFoundError, ValidationError } from "./errors.js";
import {
  authenticateKey,
  canRead,
  clearHandlersOfInvite,
  createBot,
  createHuman,
  createKey,
  editKeyScope,
  listKeys,
  liveKeyScope,
  replaceKeyScope,
  resolveKey,
  revokeKey,
  scopedMessagePeerIds,
} from "./keys.js";

/** Every key's messaging scope until a test names another. */
const messagingAll = { mode: "send", peers: "all", bots: [] };

const dir = mkdtempSync(join(tmpdir(), "trail-keys-"));
const db = openDatabase(join(dir, "trail.db"));
migrate(db);
afterAll(() => {
  db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a new bot's key resolves to that bot", () => {
  const { actor, key } = createBot(db, "builder");
  expect(actor).toMatchObject({ kind: "bot", displayName: "builder" });
  expect(key).toMatch(/^trail_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
  expect(resolveKey(db, key)).toEqual(actor);
});

test("only the prefix and the sha256 of the full key are stored", () => {
  const { actor, key } = createBot(db, "stored");
  const rows = db.select().from(apiKey).all();
  const row = rows.find((r) => r.actorId === actor.id);
  expect(row?.prefix).toBe(key.slice(6, 14));
  expect(row?.hash).toBe(createHash("sha256").update(key).digest("hex"));
  const secret = key.slice(15);
  expect(JSON.stringify(rows)).not.toContain(secret);
});

test("an unknown or malformed key resolves to null", () => {
  const { key } = createBot(db, "other");
  const unknownPrefix = `trail_00000000_${key.slice(15)}`;
  const wrongSecret = `${key.slice(0, 15)}${"A".repeat(43)}`;
  for (const token of [unknownPrefix, wrongSecret, "", "trail_x", `${key}x`]) {
    expect(resolveKey(db, token)).toBeNull();
  }
});

test("a revoked key stops resolving, and revoking again is a no-op", () => {
  const { key, actor } = createBot(db, "revoked");
  const prefix = key.slice(6, 14);
  expect(resolveKey(db, key)).toEqual(actor);
  const first = revokeKey(db, prefix);
  expect(resolveKey(db, key)).toBeNull();
  const again = revokeKey(db, prefix);
  expect(again.revokedAt).toEqual(first.revokedAt);
});

test("revoking one bot's key leaves another bot's key resolving", () => {
  const keep = createBot(db, "keeper");
  const lose = createBot(db, "loser");
  expect(resolveKey(db, lose.key)).toEqual(lose.actor);
  revokeKey(db, lose.key.slice(6, 14));
  expect(resolveKey(db, lose.key)).toBeNull();
  expect(resolveKey(db, keep.key)).toEqual(keep.actor);
});

describe("the webhooks a revoke stops", () => {
  const prefixOf = (key: string) => key.slice(6, 14);
  let hooks = 0;
  /** A webhook row of `actorId`'s, recorded to `apiKeyId` or to none. */
  const webhook = (
    actorId: string,
    apiKeyId: string | null,
    kind: "activity" | "inbox" = "activity",
    /** an explicit id or age, to pin the order a revoke lists webhooks in */
    extra: { id?: string; createdAt?: Date } = {},
  ) => {
    const url = `https://bot.example.com/stopped/${++hooks}?token=s3cret`;
    const { id } = db
      .insert(webhookSubscription)
      .values({
        actorId,
        url,
        kind,
        secretCipher: "sealed",
        apiKeyId,
        ...extra,
      })
      .returning({ id: webhookSubscription.id })
      .get();
    return { id, kind, url };
  };
  const keyIdOf = (key: string) =>
    db
      .select({ id: apiKey.id })
      .from(apiKey)
      .where(eq(apiKey.prefix, prefixOf(key)))
      .get()?.id as string;
  // webhooks made in one millisecond tie on age: compare in id order
  const byId = (hooks: { id: string }[]) =>
    hooks.toSorted((a, b) => a.id.localeCompare(b.id));
  const stoppedBy = (key: string) => byId(revokeKey(db, prefixOf(key)).stopped);

  test("revoking a key lists the webhooks it recorded", () => {
    const { actor, key } = createBot(db, "stops-recorded");
    createKey(db, actor.id);
    const activity = webhook(actor.id, keyIdOf(key));
    const inbox = webhook(actor.id, keyIdOf(key), "inbox");
    expect(stoppedBy(key)).toEqual(byId([activity, inbox]));
  });

  test("revoking one of two live keys lists only that key's webhooks, not those recording no key", () => {
    const { actor, key } = createBot(db, "stops-one-of-two");
    const other = createKey(db, actor.id).key;
    const own = webhook(actor.id, keyIdOf(key));
    webhook(actor.id, keyIdOf(other));
    webhook(actor.id, null);
    webhook(actor.id, null, "inbox");
    expect(stoppedBy(key)).toEqual([own]);
  });

  test("revoking a bot's last live key lists its webhooks recording no key, and not another bot's", () => {
    const { actor, key } = createBot(db, "stops-last");
    const activity = webhook(actor.id, null);
    const inbox = webhook(actor.id, null, "inbox");
    const neighbour = createBot(db, "stops-last-neighbour");
    webhook(neighbour.actor.id, null);
    webhook(neighbour.actor.id, null, "inbox");
    expect(stoppedBy(key)).toEqual(byId([activity, inbox]));
  });

  test("revoking leaves activity webhooks recording no key stopped when no live key left has the read action, and not another bot's", () => {
    const { actor, key } = createBot(db, "stops-unread");
    createKey(db, actor.id, { actions: ["issues"] });
    const activity = webhook(actor.id, null);
    webhook(actor.id, null, "inbox");
    const neighbour = createBot(db, "stops-unread-neighbour");
    webhook(neighbour.actor.id, null);
    expect(stoppedBy(key)).toEqual([activity]);
  });

  test("a live key with the read action beside one without keeps the webhooks recording no key sending; with none that reads, the activity ones stop", () => {
    const { actor, key } = createBot(db, "stops-mixed");
    createKey(db, actor.id, { actions: ["issues"] });
    const reader = createKey(db, actor.id, { actions: ["read"] }).key;
    const activity = webhook(actor.id, null);
    webhook(actor.id, null, "inbox");
    const withReader = revokeKey(db, prefixOf(key));
    expect(withReader.stopped).toEqual([]);
    expect(withReader).toMatchObject({
      liveKeysLeft: true,
      liveKeyCanRead: true,
    });
    const withoutReader = revokeKey(db, prefixOf(reader));
    expect(withoutReader.stopped).toEqual([activity]);
    expect(withoutReader).toMatchObject({
      liveKeysLeft: true,
      liveKeyCanRead: false,
    });
  });

  test("a revoke lists the webhooks oldest first, whatever their ids and the order they were inserted in", () => {
    const { actor, key } = createBot(db, "stops-ordered");
    const at = (year: number) => new Date(Date.UTC(year, 0, 1));
    // the oldest has the largest id and the newest the smallest; one records the key, two record none
    const newest = webhook(actor.id, null, "activity", {
      id: "ordered-a",
      createdAt: at(2022),
    });
    const oldest = webhook(actor.id, keyIdOf(key), "inbox", {
      id: "ordered-z",
      createdAt: at(2020),
    });
    const middle = webhook(actor.id, null, "activity", {
      id: "ordered-m",
      createdAt: at(2021),
    });
    expect(revokeKey(db, prefixOf(key)).stopped).toEqual([
      oldest,
      middle,
      newest,
    ]);
  });

  test("a revoke returns the revoked key's scope, the bot's label and whether a live key, and one that reads, is left", () => {
    // reuses BTA: a new product here would join the product list a later refusal test asserts
    const bot = createBot(db, "revoke-reports", {
      label: "revoke-reports",
      scope: { products: ["BTA"], actions: ["issues", "read"] },
    });
    const unread = createKey(db, bot.actor.id, { actions: ["issues"] }).key;
    expect(revokeKey(db, prefixOf(bot.key))).toMatchObject({
      label: "revoke-reports",
      scope: { products: ["BTA"], projects: [], actions: ["read", "issues"] },
      liveKeysLeft: true,
      liveKeyCanRead: false,
    });
    expect(revokeKey(db, prefixOf(unread))).toMatchObject({
      scope: { products: null, projects: null, actions: ["issues"] },
      liveKeysLeft: false,
      liveKeyCanRead: false,
    });
    const unlabelled = createBot(db, "revoke-reports-unlabelled");
    createKey(db, unlabelled.actor.id);
    expect(revokeKey(db, prefixOf(unlabelled.key))).toMatchObject({
      label: null,
      scope: { products: null, projects: null, actions: null },
      liveKeysLeft: true,
      liveKeyCanRead: true,
    });
  });

  test("a revoke that stops nothing, or of a revoked key, lists nothing", () => {
    const { actor, key } = createBot(db, "stops-nothing");
    const other = createKey(db, actor.id).key;
    webhook(actor.id, keyIdOf(other));
    webhook(actor.id, null);
    expect(stoppedBy(key)).toEqual([]);
    webhook(actor.id, keyIdOf(key));
    expect(stoppedBy(key)).toEqual([]);
  });
});

test("revoking an unknown prefix is a NotFoundError", () => {
  expect(() => revokeKey(db, "ffffffff")).toThrow(NotFoundError);
});

test("a bot needs a display name", () => {
  expect(() => createBot(db, "  ")).toThrow(ValidationError);
});

test("a human can be created with a GitHub id and has no key", () => {
  const human = createHuman(db, { displayName: "Pat", githubId: 42 });
  expect(human).toMatchObject({ kind: "human", githubId: 42 });
  const keys = db.select().from(apiKey).all();
  expect(keys.some((r) => r.actorId === human.id)).toBe(false);
});

describe("a key's scope", () => {
  const owner = createBot(db, "scope owner").actor;
  const addProject = (key: string) =>
    db
      .insert(product)
      .values({ key, name: key, createdBy: owner.id })
      .returning()
      .get();
  const bta = addProject("BTA");
  const ops = addProject("OPS");

  test("a key minted without a scope reaches every project with every action", () => {
    const { key } = createBot(db, "unscoped");
    expect(authenticateKey(db, key)?.scope).toEqual({
      products: null,
      projects: [],
      actions: null,
      messaging: messagingAll,
    });
  });

  test("createBot stores the projects by id and the actions, both read back on the key", () => {
    const { actor, key } = createBot(db, "gamma-scoped", {
      scope: { products: ["bta", "OPS"], actions: ["comments", "read"] },
    });
    expect(authenticateKey(db, key)).toEqual({
      ...actor,
      keyId: expect.any(String),
      scope: {
        products: [
          { id: bta.id, key: "BTA" },
          { id: ops.id, key: "OPS" },
        ],
        projects: [],
        actions: ["read", "comments"],
        messaging: messagingAll,
      },
    });
  });

  test("createKey mints a scoped key beside the bot's unscoped one", () => {
    const { actor, key: wide } = createBot(db, "two keys");
    const { key: narrow } = createKey(db, actor.id, { actions: ["issues"] });
    expect(authenticateKey(db, narrow)?.scope).toEqual({
      products: null,
      projects: [],
      actions: ["issues"],
      messaging: messagingAll,
    });
    expect(authenticateKey(db, wide)?.scope).toEqual({
      products: null,
      projects: [],
      actions: null,
      messaging: messagingAll,
    });
  });

  test("repeated project keys and actions are stored once", () => {
    const { key } = createBot(db, "repeats", {
      scope: { products: ["BTA", "bta", "Bta"], actions: ["read", "read"] },
    });
    expect(authenticateKey(db, key)?.scope).toEqual({
      products: [{ id: bta.id, key: "BTA" }],
      projects: [],
      actions: ["read"],
      messaging: messagingAll,
    });
  });

  test("an unknown project key is refused by name, and no bot is created", () => {
    expect(() =>
      createBot(db, "refused bot", {
        scope: { products: ["BTA", "NOPE", "zz"] },
      }),
    ).toThrow(
      new ValidationError(
        "no product NOPE, ZZ: scope the key to products that exist, which are BTA, OPS",
      ),
    );
    // listKeys joins api_key, so an orphaned bot row is only visible on actor
    expect(
      db
        .select()
        .from(actor)
        .all()
        .some((a) => a.displayName === "refused bot"),
    ).toBe(false);
  });

  test("an unknown action is refused, listing the five", () => {
    expect(() =>
      createKey(db, owner.id, { actions: ["read", "write"] }),
    ).toThrow(
      new ValidationError(
        'unknown action "write": a key\'s actions are read, issues, comments, status_updates and admin',
      ),
    );
  });

  test.each([
    [
      "products",
      { products: [] },
      "products must name at least one product: leave it out for a key that reaches every product",
    ],
    [
      "actions",
      { actions: [] },
      "actions must name at least one action: leave it out for a key with every action",
    ],
  ])("an empty %s list is refused", (_, scope, message) => {
    expect(() => createKey(db, owner.id, scope)).toThrow(
      new ValidationError(message),
    );
  });

  test("listKeys shows each key's scope by project key", () => {
    const { actor } = createBot(db, "listed scope", {
      scope: { products: ["OPS", "BTA"], actions: ["admin"] },
    });
    const listed = listKeys(db).filter((k) => k.actorId === actor.id);
    expect(listed.map((k) => k.scope)).toEqual([
      {
        products: ["BTA", "OPS"],
        projects: [],
        actions: ["admin"],
        messaging: messagingAll,
      },
    ]);
    const unscoped = listKeys(db).find((k) => k.actorId === owner.id);
    expect(unscoped?.scope).toEqual({
      products: null,
      projects: null,
      actions: null,
      messaging: messagingAll,
    });
  });
});

describe("a key scoped to projects", () => {
  const lead = createBot(db, "project lead").actor;
  const addProduct = (key: string) =>
    db
      .insert(product)
      .values({ key, name: key, createdBy: lead.id })
      .returning()
      .get();
  const addGroup = (slug: string) =>
    db
      .insert(project)
      .values({ slug, name: slug, leadId: lead.id, createdBy: lead.id })
      .returning()
      .get();
  // in beforeAll, so the products listed by the describe above stay its own
  let atl: typeof product.$inferSelect;
  let recon: typeof project.$inferSelect;
  let survey: typeof project.$inferSelect;
  beforeAll(() => {
    atl = addProduct("ATL");
    recon = addGroup("recon");
    survey = addGroup("survey");
  });

  test("a key minted with projects only reaches no product of its own, and its projects by id and slug", () => {
    const { key } = createBot(db, "alpha", { scope: { projects: ["recon"] } });
    expect(authenticateKey(db, key)?.scope).toEqual({
      products: [],
      projects: [{ id: recon.id, slug: "recon" }],
      actions: null,
      messaging: messagingAll,
    });
  });

  test("a key with products and projects reaches both, and lists them by key and slug", () => {
    const { actor, key } = createBot(db, "beta", {
      scope: { products: ["atl"], projects: ["survey", "recon", "recon"] },
    });
    expect(authenticateKey(db, key)?.scope).toEqual({
      products: [{ id: atl.id, key: "ATL" }],
      projects: [
        { id: recon.id, slug: "recon" },
        { id: survey.id, slug: "survey" },
      ],
      actions: null,
      messaging: messagingAll,
    });
    expect(
      listKeys(db)
        .filter((k) => k.actorId === actor.id)
        .map((k) => k.scope),
    ).toEqual([
      {
        products: ["ATL"],
        projects: ["recon", "survey"],
        actions: null,
        messaging: messagingAll,
      },
    ]);
  });

  test("a project-only key lists products as an empty list, never null", () => {
    const { actor } = createBot(db, "gamma", {
      scope: { projects: ["recon"] },
    });
    expect(
      listKeys(db)
        .filter((k) => k.actorId === actor.id)
        .map((k) => k.scope),
    ).toEqual([
      {
        products: [],
        projects: ["recon"],
        actions: null,
        messaging: messagingAll,
      },
    ]);
  });

  test("an unknown slug is refused naming the projects that exist, and no bot is created", () => {
    expect(() =>
      createBot(db, "delta", { scope: { projects: ["recon", "nope"] } }),
    ).toThrow(
      new ValidationError(
        "no project nope: scope the key to projects that exist, by slug, which are recon, survey",
      ),
    );
    expect(
      db
        .select()
        .from(actor)
        .all()
        .some((a) => a.displayName === "delta"),
    ).toBe(false);
  });

  test("an empty projects list is refused", () => {
    expect(() => createKey(db, lead.id, { projects: [] })).toThrow(
      new ValidationError(
        "projects must name at least one project: leave it out for a key that isn't limited to projects",
      ),
    );
  });
});

describe("editKeyScope", () => {
  const owner = createBot(db, "edit owner").actor;
  // BTA is the first describe's, recon the second's
  let recon: typeof project.$inferSelect;
  beforeAll(() => {
    recon = db
      .select()
      .from(project)
      .all()
      .find((p) => p.slug === "recon") as typeof project.$inferSelect;
  });
  const prefixOf = (key: string) => key.slice(6, 14);
  const keyWith = (scope: Parameters<typeof createKey>[2]) =>
    createKey(db, owner.id, scope).key;

  test("adds a project and a product to a restricted key in one write, and returns the new scope", () => {
    const key = keyWith({ products: ["ATL"] });
    expect(
      editKeyScope(db, prefixOf(key), {
        addProjects: ["recon"],
        addProducts: ["bta"],
      }),
    ).toEqual({
      products: ["ATL", "BTA"],
      projects: ["recon"],
      actions: null,
      messaging: messagingAll,
    });
    expect(authenticateKey(db, key)?.scope.projects).toEqual([
      { id: recon.id, slug: "recon" },
    ]);
  });

  test("removes a product, leaving the key on its project", () => {
    const key = keyWith({ products: ["BTA"], projects: ["recon"] });
    expect(
      editKeyScope(db, prefixOf(key), { removeProducts: ["bta"] }),
    ).toEqual({
      products: [],
      projects: ["recon"],
      actions: null,
      messaging: messagingAll,
    });
    expect(authenticateKey(db, key)?.scope).toMatchObject({
      products: [],
      projects: [{ id: recon.id, slug: "recon" }],
    });
  });

  test("removes a project, leaving the key on its product", () => {
    const key = keyWith({ products: ["BTA"], projects: ["recon"] });
    expect(
      editKeyScope(db, prefixOf(key), { removeProjects: ["recon"] }),
    ).toEqual({
      products: ["BTA"],
      projects: [],
      actions: null,
      messaging: messagingAll,
    });
  });

  test("refuses to remove the last of a restricted key's reach, which would widen it to everything", () => {
    const key = keyWith({ projects: ["recon"], actions: ["read"] });
    expect(() =>
      editKeyScope(db, prefixOf(key), { removeProjects: ["recon"] }),
    ).toThrow(
      new ValidationError(
        "that edit leaves the key with no product and no project, and a key with neither reaches everything: add a product or project in the same edit, or revoke the key with `trail key revoke " +
          prefixOf(key) +
          "`",
      ),
    );
    expect(authenticateKey(db, key)?.scope.projects).toEqual([
      { id: recon.id, slug: "recon" },
    ]);
  });

  test("refuses to remove the last product of a products-only key, and the key keeps it", () => {
    const key = keyWith({ products: ["BTA"] });
    expect(() =>
      editKeyScope(db, prefixOf(key), { removeProducts: ["bta"] }),
    ).toThrow(/^that edit leaves the key with no product and no project/);
    expect(authenticateKey(db, key)?.scope.products?.map((p) => p.key)).toEqual(
      ["BTA"],
    );
  });

  test("an edit refused for its empty result removes nothing it asked to", () => {
    const key = keyWith({ products: ["BTA"], projects: ["recon"] });
    expect(() =>
      editKeyScope(db, prefixOf(key), {
        removeProducts: ["BTA"],
        removeProjects: ["recon"],
      }),
    ).toThrow(/^that edit leaves the key with no product and no project/);
    expect(authenticateKey(db, key)?.scope).toMatchObject({
      products: [{ key: "BTA" }],
      projects: [{ slug: "recon" }],
    });
  });

  test("an edit with a valid add and an unknown slug adds nothing", () => {
    const key = keyWith({ products: ["BTA"] });
    expect(() =>
      editKeyScope(db, prefixOf(key), {
        addProducts: ["ATL"],
        addProjects: ["nope"],
      }),
    ).toThrow(/^no project nope/);
    const scope = authenticateKey(db, key)?.scope;
    expect(scope?.products?.map((p) => p.key)).toEqual(["BTA"]);
    expect(scope?.projects).toEqual([]);
  });

  test("refuses to add to an unrestricted key, which already reaches everything", () => {
    const key = keyWith({});
    expect(() =>
      editKeyScope(db, prefixOf(key), { addProjects: ["recon"] }),
    ).toThrow(
      new ValidationError(
        "this key is unrestricted and already reaches every product and project, so adding to it changes nothing: mint a key limited to what it should reach with `trail key create`, and revoke this one",
      ),
    );
    expect(authenticateKey(db, key)?.scope).toEqual({
      products: null,
      projects: [],
      actions: null,
      messaging: messagingAll,
    });
  });

  test("adding what the key has and removing what it hasn't change nothing and return the scope", () => {
    const key = keyWith({ products: ["BTA"], projects: ["recon"] });
    expect(
      editKeyScope(db, prefixOf(key), {
        addProjects: ["recon"],
        removeProducts: ["ATL"],
        removeProjects: ["survey"],
      }),
    ).toEqual({
      products: ["BTA"],
      projects: ["recon"],
      actions: null,
      messaging: messagingAll,
    });
    const open = keyWith({});
    expect(
      editKeyScope(db, prefixOf(open), { removeProjects: ["recon"] }),
    ).toEqual({
      products: null,
      projects: null,
      actions: null,
      messaging: messagingAll,
    });
  });

  test("refuses an unknown slug or product key to add, naming those that exist", () => {
    const key = keyWith({ products: ["BTA"] });
    expect(() =>
      editKeyScope(db, prefixOf(key), { addProjects: ["nope"] }),
    ).toThrow(/^no project nope: scope the key to projects that exist/);
    expect(() =>
      editKeyScope(db, prefixOf(key), { addProducts: ["NOPE"] }),
    ).toThrow(/^no product NOPE: scope the key to products that exist/);
  });

  test("an unknown or revoked prefix is a NotFoundError", () => {
    expect(() =>
      editKeyScope(db, "00000000", { addProjects: ["recon"] }),
    ).toThrow(NotFoundError);
    const key = keyWith({ products: ["BTA"] });
    revokeKey(db, prefixOf(key));
    expect(() =>
      editKeyScope(db, prefixOf(key), { addProjects: ["recon"] }),
    ).toThrow(NotFoundError);
  });
});

describe("clearHandlersOfInvite", () => {
  const person = (values: Partial<typeof actor.$inferInsert>) =>
    db
      .insert(actor)
      .values({ kind: "human", displayName: "handler", ...values })
      .returning()
      .get();
  const botOf = (handlerId: string) => {
    const { actor: bot } = createBot(db, `handled by ${handlerId}`);
    db.update(actor).set({ handlerId }).where(eq(actor.id, bot.id)).run();
    return bot.id;
  };
  const handlerOfBot = (id: string) =>
    db.select().from(actor).where(eq(actor.id, id)).get()?.handlerId;
  const clear = (removed: { githubId: number | null; email: string | null }) =>
    db.transaction((tx) => clearHandlersOfInvite(tx, removed));

  test("a removed GitHub invite clears the bots of the account that claimed it, and only those", () => {
    const gone = person({ githubId: 41001, githubLogin: "gone-gh" });
    const other = person({ githubId: 41002, githubLogin: "other-gh" });
    const goneBot = botOf(gone.id);
    const otherBot = botOf(other.id);
    clear({ githubId: 41001, email: null });
    expect(handlerOfBot(goneBot)).toBeNull();
    expect(handlerOfBot(otherBot)).toBe(other.id);
  });

  test("a removed email invite clears the bots of that address's person", () => {
    const gone = person({ email: "gone.handler@example.com" });
    const other = person({ email: "other.handler@example.com" });
    const goneBot = botOf(gone.id);
    const otherBot = botOf(other.id);
    clear({ githubId: null, email: "gone.handler@example.com" });
    expect(handlerOfBot(goneBot)).toBeNull();
    expect(handlerOfBot(otherBot)).toBe(other.id);
  });

  test("the owner stays a handler when the invite for their GitHub account is removed", () => {
    const owner = person({
      githubId: 41003,
      githubLogin: "owner-gh",
      isOwner: true,
    });
    const member = person({ githubId: 41005, githubLogin: "member-gh" });
    const ownerBot = botOf(owner.id);
    const memberBot = botOf(member.id);
    clear({ githubId: 41003, email: null });
    expect(handlerOfBot(ownerBot)).toBe(owner.id);
    clear({ githubId: 41005, email: null });
    expect(handlerOfBot(memberBot)).toBeNull();
  });

  test("an invite with neither a GitHub id nor an address clears nothing", () => {
    const kept = person({ githubId: 41004, githubLogin: "kept-gh" });
    const keptBot = botOf(kept.id);
    clear({ githubId: null, email: null });
    expect(handlerOfBot(keptBot)).toBe(kept.id);
    // the same bot is cleared once the invite names the person
    clear({ githubId: 41004, email: null });
    expect(handlerOfBot(keptBot)).toBeNull();
  });
});

describe("inboxOnly keys and createBot title", () => {
  const owner = createBot(db, "inbox owner").actor;

  beforeAll(() => {
    db.insert(product)
      .values({
        key: "IBX",
        name: "Inbox Test Product",
        ownerId: owner.id,
        createdBy: owner.id,
      })
      .onConflictDoNothing()
      .run();
    db.insert(project)
      .values({
        slug: "inbox-proj",
        name: "Inbox Proj",
        leadId: owner.id,
        createdBy: owner.id,
      })
      .onConflictDoNothing()
      .run();
  });

  test("createBot stores optional title and validates it via validBotTitle", () => {
    const { actor: bot } = createBot(db, "titled bot", {
      title: "  Release   helper ",
    });
    expect(bot.title).toBe("Release   helper");
    expect(() => createBot(db, "bad title bot", { title: "   " })).toThrow(
      ValidationError,
    );
  });

  test("createBot with inboxOnly stores inboxOnly=true, actions=null, zero grants, and resolves empty inbox-only scope", () => {
    const { actor: bot, key } = createBot(db, "inbox-only bot", {
      scope: { inboxOnly: true, products: [], projects: [], actions: [] },
    });
    const row = db
      .select()
      .from(apiKey)
      .where(eq(apiKey.actorId, bot.id))
      .get();
    if (!row) throw new Error("expected api key row");
    expect(row.inboxOnly).toBe(true);
    expect(row.actions).toBeNull();
    expect(
      db
        .select()
        .from(apiKeyProduct)
        .where(eq(apiKeyProduct.apiKeyId, row.id))
        .all(),
    ).toEqual([]);
    expect(
      db
        .select()
        .from(apiKeyProject)
        .where(eq(apiKeyProject.apiKeyId, row.id))
        .all(),
    ).toEqual([]);

    expect(authenticateKey(db, key)?.scope).toEqual({
      products: [],
      projects: [],
      actions: [],
      inboxOnly: true,
      messaging: messagingAll,
    });
    expect(liveKeyScope(db, row.id)).toEqual({
      actions: [],
      products: [],
      projects: [],
      inboxOnly: true,
      messaging: messagingAll,
    });
    expect(listKeys(db).find((k) => k.prefix === row.prefix)?.scope).toEqual({
      products: [],
      projects: [],
      actions: [],
      inboxOnly: true,
      messaging: messagingAll,
    });
    expect(canRead({ actions: null, inboxOnly: true })).toBe(false);
    expect(() =>
      editKeyScope(db, row.prefix, { addProducts: ["IBX"] }),
    ).toThrow(ValidationError);
    expect(revokeKey(db, row.prefix)).toMatchObject({
      scope: { products: [], projects: [], actions: [], inboxOnly: true },
      liveKeyCanRead: false,
    });
  });

  test("inboxOnly rejects non-empty products, projects, or actions", () => {
    expect(() =>
      createBot(db, "bad inbox 1", {
        scope: { inboxOnly: true, products: ["IBX"] },
      }),
    ).toThrow(ValidationError);
    expect(() =>
      createBot(db, "bad inbox 2", {
        scope: { inboxOnly: true, projects: ["inbox-proj"] },
      }),
    ).toThrow(ValidationError);
    expect(() =>
      createBot(db, "bad inbox 3", {
        scope: { inboxOnly: true, actions: ["read"] },
      }),
    ).toThrow(ValidationError);
  });

  test("revokeKey does not count an inboxOnly sibling key as liveKeyCanRead", () => {
    const { actor: bot, key: wider } = createBot(db, "sibling-check", {
      scope: { products: ["IBX"] },
    });
    createKey(db, bot.id, { inboxOnly: true });
    const widerPrefix = wider.slice(6, 14);
    expect(revokeKey(db, widerPrefix)).toMatchObject({
      liveKeysLeft: true,
      liveKeyCanRead: false,
    });
  });

  test("replaceKeyScope transitions between inboxOnly, scoped, and unrestricted while keeping key and webhooks intact", () => {
    const { actor: bot, key } = createBot(db, "replaceable-bot", {
      scope: { inboxOnly: true },
    });
    const keyRow = db
      .select()
      .from(apiKey)
      .where(eq(apiKey.actorId, bot.id))
      .get();
    if (!keyRow) throw new Error("expected key row");
    const hook = db
      .insert(webhookSubscription)
      .values({
        actorId: bot.id,
        apiKeyId: keyRow.id,
        kind: "inbox",
        url: "https://example.com/inbox-keep",
        secretCipher: "sealed",
      })
      .returning()
      .get();

    // inboxOnly -> product + actions
    expect(
      replaceKeyScope(db, keyRow.id, {
        products: ["IBX"],
        actions: ["read", "issues", "comments"],
      }),
    ).toEqual({
      products: ["IBX"],
      projects: [],
      actions: ["read", "issues", "comments"],
      messaging: messagingAll,
    });
    expect(authenticateKey(db, key)?.scope).toMatchObject({
      products: [{ key: "IBX" }],
      projects: [],
      actions: ["read", "issues", "comments"],
    });

    // product + actions -> project-only
    expect(
      replaceKeyScope(db, keyRow.id, { projects: ["inbox-proj"] }),
    ).toEqual({
      products: [],
      projects: ["inbox-proj"],
      actions: null,
      messaging: messagingAll,
    });

    // project-only -> unrestricted
    expect(replaceKeyScope(db, keyRow.id, {})).toEqual({
      products: null,
      projects: null,
      actions: null,
      messaging: messagingAll,
    });

    // unrestricted -> inboxOnly
    expect(replaceKeyScope(db, keyRow.id, { inboxOnly: true })).toEqual({
      products: [],
      projects: [],
      actions: [],
      inboxOnly: true,
      messaging: messagingAll,
    });
    expect(
      db
        .select()
        .from(apiKeyProduct)
        .where(eq(apiKeyProduct.apiKeyId, keyRow.id))
        .all(),
    ).toEqual([]);

    // Same key string & inbox webhook preserved untouched
    const updatedRow = db
      .select()
      .from(apiKey)
      .where(eq(apiKey.id, keyRow.id))
      .get();
    expect(updatedRow?.prefix).toBe(keyRow.prefix);
    expect(updatedRow?.hash).toBe(keyRow.hash);
    expect(
      db
        .select()
        .from(webhookSubscription)
        .where(eq(webhookSubscription.id, hook.id))
        .get()?.apiKeyId,
    ).toBe(keyRow.id);
  });

  test("replaceKeyScope rejects missing keys (NotFoundError), revoked keys (ConflictError), and invalid scopes atomically", () => {
    expect(() => replaceKeyScope(db, "missing-key-id", {})).toThrow(
      NotFoundError,
    );

    const { actor: bot, key } = createBot(db, "revoked-replace-bot", {
      scope: { inboxOnly: true },
    });
    const keyRow = db
      .select()
      .from(apiKey)
      .where(eq(apiKey.actorId, bot.id))
      .get();
    if (!keyRow) throw new Error("expected key row for revoke check");

    expect(() =>
      replaceKeyScope(db, keyRow.id, {
        inboxOnly: true,
        products: ["IBX"],
      }),
    ).toThrow(ValidationError);
    expect(authenticateKey(db, key)?.scope).toMatchObject({ inboxOnly: true });

    revokeKey(db, keyRow.prefix);
    expect(() => replaceKeyScope(db, keyRow.id, { products: ["IBX"] })).toThrow(
      ConflictError,
    );
  });
});

describe("messaging scope", () => {
  const peer = createBot(db, "msg peer").actor;
  const productOwner = createBot(db, "msg owner").actor;
  const person = createHuman(db, { displayName: "msg person" });
  // in beforeAll, so the products and projects listed by the describes above stay their own
  beforeAll(() => {
    const owned = db
      .insert(product)
      .values({
        key: "MSG",
        name: "MSG",
        ownerId: productOwner.id,
        createdBy: productOwner.id,
      })
      .returning()
      .get();
    const group = db
      .insert(project)
      .values({
        slug: "msg-proj",
        name: "msg-proj",
        leadId: productOwner.id,
        createdBy: productOwner.id,
      })
      .returning()
      .get();
    db.insert(projectProduct)
      .values({ projectId: group.id, productId: owned.id })
      .run();
  });
  const keyRowOf = (actorId: string) => {
    const row = db
      .select()
      .from(apiKey)
      .where(eq(apiKey.actorId, actorId))
      .get();
    if (!row) throw new Error("expected api key row");
    return row;
  };

  test("a key minted with messaging reads it back by id and name, and by name in the view", () => {
    const { actor: bot, key } = createBot(db, "msg scoped bot", {
      scope: {
        products: ["MSG"],
        messaging: { mode: "reply_only", peers: "scoped", bots: ["msg peer"] },
      },
    });
    expect(authenticateKey(db, key)?.scope.messaging).toEqual({
      mode: "reply_only",
      peers: "scoped",
      bots: [{ id: peer.id, name: "msg peer" }],
    });
    expect(
      listKeys(db).find((k) => k.actorId === bot.id)?.scope.messaging,
    ).toEqual({ mode: "reply_only", peers: "scoped", bots: ["msg peer"] });
    expect(
      db
        .select()
        .from(apiKeyMessagePeer)
        .where(eq(apiKeyMessagePeer.apiKeyId, keyRowOf(bot.id).id))
        .all(),
    ).toMatchObject([{ botId: peer.id }]);
  });

  test("messaging bots resolve by label, id and name in any case, and a ref matching two bots is refused", () => {
    const labelled = createBot(db, "Labelled Peer", {
      label: "labelled-peer",
    }).actor;
    const minted = createKey(db, peer.id, {
      messaging: {
        peers: "scoped",
        bots: ["labelled-peer", peer.id, "MSG OWNER"],
      },
    });
    expect(authenticateKey(db, minted.key)?.scope.messaging?.bots).toEqual([
      { id: labelled.id, name: "Labelled Peer" },
      { id: productOwner.id, name: "msg owner" },
      { id: peer.id, name: "msg peer" },
    ]);

    createBot(db, "Shared Ref");
    createBot(db, "Shared Ref Holder", { label: "Shared Ref" });
    expect(() =>
      createKey(db, peer.id, { messaging: { bots: ["Shared Ref"] } }),
    ).toThrow(/matches more than one bot/);
  });

  test("an unknown mode, peers or bot, and a person, are refused", () => {
    expect(() => createKey(db, peer.id, { messaging: { mode: "dm" } })).toThrow(
      /unknown messaging mode "dm"/,
    );
    expect(() =>
      createKey(db, peer.id, { messaging: { peers: "none" } }),
    ).toThrow(/unknown messaging peers "none"/);
    expect(() =>
      createKey(db, peer.id, { messaging: { bots: ["no such bot"] } }),
    ).toThrow(/no bot no such bot for messaging bots/);
    expect(() =>
      createKey(db, peer.id, { messaging: { bots: [person.id] } }),
    ).toThrow(/which is a person/);
  });

  test("replaceKeyScope replaces messaging when named and keeps it when left out", () => {
    const { actor: bot, key } = createBot(db, "msg replace bot", {
      scope: {
        products: ["MSG"],
        messaging: { mode: "off", peers: "scoped", bots: ["msg peer"] },
      },
    });
    const row = keyRowOf(bot.id);
    expect(
      replaceKeyScope(db, row.id, { products: ["MSG"] }).messaging,
    ).toEqual({ mode: "off", peers: "scoped", bots: ["msg peer"] });
    expect(
      replaceKeyScope(db, row.id, {
        products: ["MSG"],
        messaging: { mode: "send", peers: "all", bots: [] },
      }).messaging,
    ).toEqual(messagingAll);
    expect(authenticateKey(db, key)?.scope.messaging).toEqual(messagingAll);
    expect(
      db
        .select()
        .from(apiKeyMessagePeer)
        .where(eq(apiKeyMessagePeer.apiKeyId, row.id))
        .all(),
    ).toEqual([]);
  });

  test("scoped peers are the reached product and project owners plus the allowlist; all is null", () => {
    const { key } = createBot(db, "msg peers bot", {
      scope: {
        projects: ["msg-proj"],
        messaging: { peers: "scoped", bots: ["msg peer"] },
      },
    });
    const scope = authenticateKey(db, key)?.scope;
    if (!scope) throw new Error("expected authenticated scope");
    expect(scopedMessagePeerIds(db, scope)).toEqual(
      new Set([productOwner.id, peer.id]),
    );
    expect(
      scopedMessagePeerIds(db, {
        ...scope,
        messaging: { mode: "send", peers: "all", bots: [] },
      }),
    ).toBeNull();
  });
});
