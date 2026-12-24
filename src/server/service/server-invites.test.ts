import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { BotAccessScopeInput } from "../../shared/schemas.js";
import { type Db, migrate, openDatabase } from "../db/client.js";
import {
  actor,
  apiKey,
  type BotAccessScopeSpec,
  botAccessRequest,
  product,
  project,
  serverInvite,
  webhookSubscription,
} from "../db/schema.js";
import { PNG } from "../test-images.js";
import {
  approveBotAccessRequest,
  clipScope,
  createBotAccessScopeEditRequest,
  createBotAccessSignupRequest,
  createServerInviteRequest,
  getBotAccessRequestForOwner,
  linkKeyInvite,
  pollBotAccessRequest,
} from "./bot-access.js";
import {
  ConflictError,
  GoneError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from "./errors.js";
import {
  authenticateKey,
  createBot,
  createHuman,
  createKey,
  type KeyActor,
  type KeyScopeInput,
  replaceKey,
  revokeKey,
  scopeView,
} from "./keys.js";
import { setActorPhoto } from "./photos.js";
import {
  getServerInvite,
  listServerInvites,
  revokeServerInvite,
  revokeServerInviteKey,
  revokeServerInviteKeys,
  updateServerInvite,
} from "./server-invites.js";

const dir = mkdtempSync(join(tmpdir(), "trail-server-invites-svc-"));
const dbPath = join(dir, "trail.db");
const db = openDatabase(dbPath);
migrate(db);

const DAY = 24 * 60 * 60_000;
const nowMs = Date.UTC(2026, 11, 18, 9, 0, 0);
const now = () => new Date(nowMs);
const options = { now, publicUrl: "https://trail.example.com" };

let ownerId = "";

// a token is a secret even in a throwaway database: assert on it without printing it
const isInviteToken = (token: unknown) =>
  typeof token === "string" &&
  /^trail_inv_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/.test(token);

const caught = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error("expected a throw");
};

const requestCount = () => db.select().from(botAccessRequest).all().length;
const keyCount = () => db.select().from(apiKey).all().length;

beforeAll(() => {
  const owner = createHuman(db, { displayName: "Owner", githubId: 1 });
  db.update(actor).set({ isOwner: true }).where(eq(actor.id, owner.id)).run();
  ownerId = owner.id;
  const seeder = createBot(db, "seeder").actor;
  // scoped messaging names these bots
  createBot(db, "Peer A");
  createBot(db, "Peer B");
  for (const key of ["BGP", "TRL", "OPS"]) {
    db.insert(product)
      .values({ key, name: key, ownerId: seeder.id, createdBy: seeder.id })
      .run();
  }
  for (const slug of ["launch-q4", "launch-q1"]) {
    db.insert(project)
      .values({ slug, name: slug, leadId: seeder.id, createdBy: seeder.id })
      .run();
  }
});

afterAll(() => {
  db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Asks for an invite, approves it with its code and claims it: the invite's id and token. */
function mintInvite(
  scope: BotAccessScopeInput,
  invite: { name?: string; maxBots?: number; expiresInDays?: number } = {},
) {
  const created = createServerInviteRequest(
    db,
    { invite: { name: invite.name ?? "Build server", ...invite }, scope },
    options,
  );
  approveBotAccessRequest(
    db,
    {
      id: created.id,
      ownerActorId: ownerId,
      userCode: created.userCode as string,
    },
    options,
  );
  const polled = pollBotAccessRequest(
    db,
    { id: created.id, pollToken: created.pollToken },
    options,
  );
  if (polled.status !== "approved" || polled.kind !== "invite") {
    throw new Error("expected a claimed invite");
  }
  return { requestId: created.id, ...polled.invite };
}

/** Joins through an invite and claims the key: the bot, its key and its live scope. */
function join_(
  inviteToken: string,
  name: string,
  scope?: BotAccessScopeInput,
  extra: { label?: string } = {},
) {
  const created = createBotAccessSignupRequest(
    db,
    { name, inviteToken, ...extra, ...(scope ? { scope } : {}) },
    options,
  );
  const polled = pollBotAccessRequest(
    db,
    { id: created.id, pollToken: created.pollToken },
    options,
  );
  if (polled.status !== "approved" || polled.kind === "invite" || !polled.key) {
    throw new Error("expected a claimed key");
  }
  const caller = authenticateKey(db, polled.key) as KeyActor;
  return { created, polled, caller };
}

describe("clipScope", () => {
  const msg = (
    mode: "off" | "reply_only" | "send",
    peers: "all" | "scoped",
    bots: string[] = [],
  ) => ({ mode, peers, bots });
  const all = msg("send", "all");
  const unrestricted: BotAccessScopeSpec = {
    products: null,
    projects: null,
    actions: null,
    messaging: all,
  };

  test("an unrestricted ceiling keeps the request", () => {
    const requested: BotAccessScopeSpec = {
      products: ["BGP"],
      projects: ["launch-q4"],
      actions: ["read"],
      messaging: msg("reply_only", "scoped", ["b1"]),
    };
    expect(clipScope(requested, unrestricted)).toEqual(requested);
    expect(clipScope(unrestricted, unrestricted)).toEqual(unrestricted);
  });

  test("a ceiling without messaging limits nothing on messaging", () => {
    const requested: BotAccessScopeSpec = {
      ...unrestricted,
      messaging: msg("send", "scoped", ["b2", "b1"]),
    };
    expect(
      clipScope(requested, { products: null, projects: null, actions: null }),
    ).toEqual({
      ...unrestricted,
      messaging: msg("send", "scoped", ["b1", "b2"]),
    });
  });

  test("an inbox-only ceiling makes any request inbox-only", () => {
    expect(
      clipScope(unrestricted, { inboxOnly: true, messaging: all }),
    ).toEqual({ inboxOnly: true, messaging: all });
  });

  test("an inbox-only request stays inbox-only under any ceiling", () => {
    expect(
      clipScope(
        { inboxOnly: true, messaging: all },
        {
          products: ["TRL"],
          projects: [],
          actions: ["read"],
          messaging: msg("reply_only", "all"),
        },
      ),
    ).toEqual({ inboxOnly: true, messaging: msg("reply_only", "all") });
  });

  test("an unrestricted request under a listed ceiling takes the ceiling's products and projects", () => {
    expect(
      clipScope(unrestricted, {
        products: ["TRL"],
        projects: ["launch-q4"],
        actions: null,
        messaging: all,
      }),
    ).toEqual({
      products: ["TRL"],
      projects: ["launch-q4"],
      actions: null,
      messaging: all,
    });
  });

  test("listed products and projects are intersected; a project counts only by its own slug", () => {
    expect(
      clipScope(
        {
          products: ["BGP", "TRL"],
          projects: ["launch-q1", "launch-q4"],
          actions: null,
          messaging: all,
        },
        {
          products: ["TRL", "OPS"],
          projects: ["launch-q4"],
          actions: null,
          messaging: all,
        },
      ),
    ).toEqual({
      products: ["TRL"],
      projects: ["launch-q4"],
      actions: null,
      messaging: all,
    });
    // a project-only ceiling grants no product, even one the project spans
    expect(
      clipScope(
        { products: ["TRL"], projects: [], actions: null, messaging: all },
        {
          products: [],
          projects: ["launch-q4"],
          actions: null,
          messaging: all,
        },
      ),
    ).toEqual({ inboxOnly: true, messaging: all });
  });

  test("actions: a null ceiling keeps them, a null request takes the ceiling's, else the intersection; none left is inbox-only", () => {
    const ceiling = (actions: BotAccessScopeSpec["actions"]) => ({
      ...unrestricted,
      actions,
    });
    expect(
      clipScope({ ...unrestricted, actions: ["read", "admin"] }, ceiling(null))
        .actions,
    ).toEqual(["read", "admin"]);
    expect(
      clipScope(unrestricted, ceiling(["read", "comments"])).actions,
    ).toEqual(["read", "comments"]);
    expect(
      clipScope(
        { ...unrestricted, actions: ["read", "issues", "admin"] },
        ceiling(["read", "comments", "admin"]),
      ).actions,
    ).toEqual(["read", "admin"]);
    expect(
      clipScope({ ...unrestricted, actions: ["admin"] }, ceiling(["read"])),
    ).toEqual({ inboxOnly: true, messaging: all });
  });

  test("messaging takes the lower mode; a scoped ceiling scopes peers to the bots both allow", () => {
    const withMessaging = (m: ReturnType<typeof msg>): BotAccessScopeSpec => ({
      ...unrestricted,
      messaging: m,
    });
    for (const [a, b, lower] of [
      ["send", "reply_only", "reply_only"],
      ["reply_only", "send", "reply_only"],
      ["off", "send", "off"],
      ["send", "off", "off"],
      ["send", "send", "send"],
    ] as const) {
      expect(
        clipScope(withMessaging(msg(a, "all")), withMessaging(msg(b, "all")))
          .messaging?.mode,
      ).toBe(lower);
    }
    expect(
      clipScope(
        withMessaging(msg("send", "scoped", ["b1", "b3"])),
        withMessaging(msg("send", "all")),
      ).messaging,
    ).toEqual(msg("send", "scoped", ["b1", "b3"]));
    expect(
      clipScope(
        withMessaging(msg("send", "scoped", ["b1", "b3"])),
        withMessaging(msg("send", "scoped", ["b2", "b3"])),
      ).messaging,
    ).toEqual(msg("send", "scoped", ["b3"]));
    // every peer, under a scoped ceiling, is the ceiling's bots
    expect(
      clipScope(
        withMessaging(msg("send", "all")),
        withMessaging(msg("send", "scoped", ["b2"])),
      ).messaging,
    ).toEqual(msg("send", "scoped", ["b2"]));
  });

  test("a request inside the ceiling clips to itself", () => {
    const ceiling: BotAccessScopeSpec = {
      products: ["BGP", "TRL"],
      projects: ["launch-q4"],
      actions: ["read", "issues", "comments"],
      messaging: msg("reply_only", "scoped", ["b1", "b2"]),
    };
    const inside: BotAccessScopeSpec = {
      products: ["TRL"],
      projects: [],
      actions: ["read", "comments"],
      messaging: msg("off", "scoped", ["b2"]),
    };
    expect(clipScope(inside, ceiling)).toEqual(inside);
    expect(clipScope(ceiling, ceiling)).toEqual(ceiling);
  });
});

describe("asking for an invite", () => {
  test("goes through the code flow; the owner can edit it; the poll claims the token once and only its hash is kept", () => {
    const created = createServerInviteRequest(
      db,
      {
        invite: { name: "  CI fleet  ", maxBots: 5 },
        scope: { products: ["trl"], actions: ["read", "issues"] },
      },
      options,
    );
    expect(created).toMatchObject({
      kind: "invite",
      status: "pending",
      invite: null,
      approvalPath: `/bot-access/${created.id}`,
    });
    expect(typeof created.userCode).toBe("string");

    const pending = getBotAccessRequestForOwner(db, created.id, options);
    expect(pending).toMatchObject({
      kind: "invite",
      status: "pending",
      bot: { id: null, name: "CI fleet" },
      invite: null,
      inviteSettings: { name: "CI fleet", maxBots: 5, expiresInDays: 30 },
      requestedScope: {
        products: ["TRL"],
        projects: [],
        actions: ["read", "issues"],
        messaging: { mode: "send", peers: "scoped", bots: [] },
      },
    });

    // not claimable before the owner decides
    expect(
      pollBotAccessRequest(
        db,
        { id: created.id, pollToken: created.pollToken },
        options,
      ),
    ).toEqual({ status: "pending", expiresAt: created.expiresAt });

    const approved = approveBotAccessRequest(
      db,
      {
        id: created.id,
        ownerActorId: ownerId,
        userCode: created.userCode as string,
        scope: { products: ["TRL", "BGP"], actions: ["read"] },
        invite: { name: "CI fleet (prod)", maxBots: null, expiresInDays: 7 },
      },
      options,
    );
    expect(approved).toMatchObject({
      status: "approved",
      approvedName: "CI fleet (prod)",
      inviteSettings: {
        name: "CI fleet (prod)",
        maxBots: null,
        expiresInDays: 7,
      },
      approvedScope: { products: ["BGP", "TRL"], actions: ["read"] },
      invite: null,
    });

    const polled = pollBotAccessRequest(
      db,
      { id: created.id, pollToken: created.pollToken },
      options,
    );
    if (polled.status !== "approved" || polled.kind !== "invite") {
      throw new Error("expected the invite");
    }
    expect("key" in polled).toBe(false);
    expect(isInviteToken(polled.invite.token)).toBe(true);
    expect(polled.invite.token.slice(10, 18)).toBe(polled.invite.tokenPrefix);
    expect({ ...polled.invite, token: "hidden" }).toEqual({
      id: expect.any(String),
      name: "CI fleet (prod)",
      token: "hidden",
      tokenPrefix: expect.stringMatching(/^[0-9a-f]{8}$/),
      expiresAt: new Date(nowMs + 7 * DAY),
      maxBots: null,
      ceiling: {
        products: ["BGP", "TRL"],
        projects: [],
        actions: ["read"],
        messaging: { mode: "send", peers: "scoped", bots: [] },
      },
    });

    const stored = db
      .select()
      .from(serverInvite)
      .where(eq(serverInvite.id, polled.invite.id))
      .get();
    expect(stored?.createdByActorId).toBe(ownerId);
    expect(stored?.tokenPrefix).toBe(polled.invite.tokenPrefix);
    // the claim response is the one place the token appears: the same probe finds it there
    const carriesToken = (value: unknown) => {
      const text = JSON.stringify(value);
      return (
        text.includes(polled.invite.token) ||
        text.includes(polled.invite.token.slice(19))
      );
    };
    expect(carriesToken(polled)).toBe(true);
    expect(carriesToken(stored)).toBe(false);
    expect(
      carriesToken(
        db
          .select()
          .from(botAccessRequest)
          .where(eq(botAccessRequest.id, created.id))
          .all(),
      ),
    ).toBe(false);
    expect(
      carriesToken(getBotAccessRequestForOwner(db, created.id, options)),
    ).toBe(false);
    expect(carriesToken(getServerInvite(db, polled.invite.id, options))).toBe(
      false,
    );
    expect(carriesToken(listServerInvites(db, options))).toBe(false);

    expect(
      caught(() =>
        pollBotAccessRequest(
          db,
          { id: created.id, pollToken: created.pollToken },
          options,
        ),
      ),
    ).toMatchObject({ code: "already_claimed" });

    const claimed = getBotAccessRequestForOwner(db, created.id, options);
    expect(claimed.status).toBe("claimed");
    expect(claimed.invite).toEqual({
      id: polled.invite.id,
      name: "CI fleet (prod)",
    });
  });

  test("invite settings are checked, and only an invite request takes them at approval", () => {
    expect(
      caught(() =>
        createServerInviteRequest(
          db,
          { invite: { name: "x", expiresInDays: 400 }, scope: {} },
          options,
        ),
      ),
    ).toBeInstanceOf(ValidationError);
    expect(
      caught(() =>
        createServerInviteRequest(
          db,
          { invite: { name: "x", maxBots: 0 }, scope: {} },
          options,
        ),
      ),
    ).toBeInstanceOf(ValidationError);
    expect(
      caught(() =>
        createServerInviteRequest(
          db,
          { invite: { name: "x".repeat(81) }, scope: {} },
          options,
        ),
      ),
    ).toBeInstanceOf(ValidationError);

    const signup = createBotAccessSignupRequest(
      db,
      { name: "Plain signup" },
      options,
    );
    expect(
      caught(() =>
        approveBotAccessRequest(
          db,
          {
            id: signup.id,
            ownerActorId: ownerId,
            userCode: signup.userCode as string,
            invite: { maxBots: 3 },
          },
          options,
        ),
      ),
    ).toBeInstanceOf(ValidationError);

    const asked = createServerInviteRequest(
      db,
      { invite: { name: "Named" }, scope: { inboxOnly: true } },
      options,
    );
    expect(
      caught(() =>
        approveBotAccessRequest(
          db,
          {
            id: asked.id,
            ownerActorId: ownerId,
            userCode: asked.userCode as string,
            name: "Other",
          },
          options,
        ),
      ),
    ).toBeInstanceOf(ValidationError);
  });

  test("a ceiling that leaves messaging out gets the signup default, as asked or as the owner edits it", () => {
    const peersOf = (inviteToken: string, name: string) =>
      scopeView(
        join_(inviteToken, name, {
          products: ["TRL"],
          actions: ["read"],
          messaging: { mode: "send", peers: "all" },
        }).caller.scope,
      ).messaging;

    const scoped = mintInvite(
      { products: ["TRL"], actions: ["read"] },
      { name: "Quiet fleet" },
    );
    expect(scoped.ceiling.messaging).toEqual({
      mode: "send",
      peers: "scoped",
      bots: [],
    });
    expect(peersOf(scoped.token, "Quiet bot")).toEqual({
      mode: "send",
      peers: "scoped",
      bots: [],
    });

    const asked = createServerInviteRequest(
      db,
      {
        invite: { name: "Edited fleet" },
        scope: { messaging: { mode: "send", peers: "all" } },
      },
      options,
    );
    const approved = approveBotAccessRequest(
      db,
      {
        id: asked.id,
        ownerActorId: ownerId,
        userCode: asked.userCode as string,
        scope: { products: ["TRL"], actions: ["read"] },
      },
      options,
    );
    expect(approved.approvedScope?.messaging).toEqual({
      mode: "send",
      peers: "scoped",
      bots: [],
    });

    // an unrestricted ceiling sends to every peer, as an unrestricted signup does
    const open = mintInvite({}, { name: "Open fleet" });
    expect(peersOf(open.token, "Open bot")).toEqual({
      mode: "send",
      peers: "all",
      bots: [],
    });
  });

  test("an invite claim lapses with its window, like a signup", () => {
    const created = createServerInviteRequest(
      db,
      { invite: { name: "Slow claimer" }, scope: { inboxOnly: true } },
      options,
    );
    approveBotAccessRequest(
      db,
      {
        id: created.id,
        ownerActorId: ownerId,
        userCode: created.userCode as string,
      },
      options,
    );
    const later = { ...options, now: () => new Date(nowMs + 11 * 60_000) };
    expect(
      pollBotAccessRequest(
        db,
        { id: created.id, pollToken: created.pollToken },
        later,
      ),
    ).toEqual({ status: "expired" });
  });
});

describe("joining with an invite", () => {
  test("twenty bots join through one invite with no code, each key inside the ceiling", () => {
    const invite = mintInvite(
      {
        products: ["TRL", "BGP"],
        projects: ["launch-q4"],
        actions: ["read", "issues", "comments"],
        messaging: { mode: "reply_only", peers: "scoped", bots: ["Peer A"] },
      },
      { name: "Fleet", maxBots: 20 },
    );
    const asks: (BotAccessScopeInput | undefined)[] = [
      undefined,
      {},
      { products: ["TRL"] },
      { products: ["OPS", "BGP"], actions: ["read", "admin"] },
      { projects: ["launch-q4", "launch-q1"], products: [] },
      { actions: ["admin"] },
      { inboxOnly: true },
      {
        messaging: {
          mode: "send",
          peers: "scoped",
          bots: ["Peer A", "Peer B"],
        },
      },
    ];
    const codesBefore = db
      .select({ userCode: botAccessRequest.userCode })
      .from(botAccessRequest)
      .all()
      .filter((r) => r.userCode !== null).length;

    for (let i = 0; i < 20; i++) {
      const { created, caller } = join_(
        invite.token,
        `Fleet bot ${i}`,
        asks[i % asks.length],
      );
      expect(created).toMatchObject({
        kind: "signup",
        status: "approved",
        userCode: null,
        approvalPath: null,
        approvalUrl: null,
        invite: { id: invite.id, name: "Fleet" },
      });
      const view = scopeView(caller.scope);
      if (!view.inboxOnly) {
        expect(["TRL", "BGP"]).toEqual(
          expect.arrayContaining(view.products ?? ["(everything)"]),
        );
        expect(["launch-q4"]).toEqual(
          expect.arrayContaining(view.projects ?? ["(everything)"]),
        );
        expect(["read", "issues", "comments"]).toEqual(
          expect.arrayContaining(view.actions ?? ["(every action)"]),
        );
      }
      expect(view.messaging.mode).not.toBe("send");
      expect(view.messaging.peers).toBe("scoped");
      expect(["Peer A"]).toEqual(expect.arrayContaining(view.messaging.bots));
      const key = db
        .select({ inviteId: apiKey.inviteId })
        .from(apiKey)
        .where(eq(apiKey.id, caller.keyId))
        .get();
      expect(key?.inviteId).toBe(invite.id);
    }

    const codesAfter = db
      .select({ userCode: botAccessRequest.userCode })
      .from(botAccessRequest)
      .all()
      .filter((r) => r.userCode !== null).length;
    expect(codesAfter).toBe(codesBefore);

    // the first ask (none) is the inbox-only default; an unrestricted ask gets the whole ceiling
    const first = listServerInvites(db, options).find(
      (i) => i.id === invite.id,
    );
    expect(first).toMatchObject({ joinedCount: 20, state: "full" });
    expect(first?.bots.find((b) => b.name === "Fleet bot 1")?.scope).toEqual({
      products: ["BGP", "TRL"],
      projects: ["launch-q4"],
      actions: ["read", "issues", "comments"],
      messaging: { mode: "reply_only", peers: "scoped", bots: ["Peer A"] },
    });
    expect(first?.bots.find((b) => b.name === "Fleet bot 0")?.scope).toEqual({
      products: [],
      projects: [],
      actions: [],
      inboxOnly: true,
      messaging: { mode: "reply_only", peers: "scoped", bots: [] },
    });
    // admin alone is outside the ceiling's actions: inbox-only, never unrestricted
    expect(
      first?.bots.find((b) => b.name === "Fleet bot 5")?.scope.inboxOnly,
    ).toBe(true);
  });

  test("the join is recorded like an approval, naming the invite and no person", () => {
    const invite = mintInvite({ products: ["TRL"] }, { name: "Audit" });
    const { created, polled } = join_(invite.token, "Audited bot", {
      products: ["TRL", "BGP"],
    });
    const row = db
      .select()
      .from(botAccessRequest)
      .where(eq(botAccessRequest.id, created.id))
      .get();
    expect(row).toMatchObject({
      kind: "signup",
      status: "claimed",
      userCode: null,
      decidedByActorId: null,
      decidedAt: now(),
      inviteId: invite.id,
      approvedName: "Audited bot",
    });
    expect(polled.status === "approved" && polled.scope.products).toEqual([
      "TRL",
    ]);
    expect(getBotAccessRequestForOwner(db, created.id, options).invite).toEqual(
      { id: invite.id, name: "Audit" },
    );
  });

  test("a name or label already taken, by a bot or by an unclaimed join, is a 409 with no row", () => {
    const invite = mintInvite({ inboxOnly: true }, { name: "Names" });
    const before = requestCount();
    expect(
      caught(() =>
        createBotAccessSignupRequest(
          db,
          { name: "peer a", inviteToken: invite.token },
          options,
        ),
      ),
    ).toBeInstanceOf(ConflictError);

    const first = createBotAccessSignupRequest(
      db,
      { name: "Twin", label: "twin-label", inviteToken: invite.token },
      options,
    );
    expect(requestCount()).toBe(before + 1);
    expect(
      caught(() =>
        createBotAccessSignupRequest(
          db,
          { name: "TWIN", inviteToken: invite.token },
          options,
        ),
      ),
    ).toBeInstanceOf(ConflictError);
    expect(
      caught(() =>
        createBotAccessSignupRequest(
          db,
          { name: "Other", label: "twin-label", inviteToken: invite.token },
          options,
        ),
      ),
    ).toBeInstanceOf(ConflictError);
    expect(requestCount()).toBe(before + 1);

    // a bot that took the name after the join still blocks the claim
    createBot(db, "twin");
    expect(
      caught(() =>
        pollBotAccessRequest(
          db,
          { id: first.id, pollToken: first.pollToken },
          options,
        ),
      ),
    ).toBeInstanceOf(ConflictError);
  });

  test("an unknown, expired, revoked or full invite is refused with no row and no key", () => {
    const invite = mintInvite(
      { products: ["TRL"] },
      { name: "Refusals", maxBots: 1, expiresInDays: 1 },
    );
    const tryJoin = (token: string, at = nowMs) =>
      caught(() =>
        createBotAccessSignupRequest(
          db,
          { name: `Refused ${Math.random()}`, inviteToken: token },
          { ...options, now: () => new Date(at) },
        ),
      );
    const rows = requestCount();
    const keys = keyCount();

    const unknown = tryJoin(`${invite.token.slice(0, -4)}AAAA`);
    expect(unknown).toBeInstanceOf(UnauthorizedError);
    expect(unknown).toMatchObject({ code: "invalid_invite" });
    expect(tryJoin("trail_inv_nothex00_x")).toMatchObject({
      code: "invalid_invite",
    });

    const expired = tryJoin(invite.token, nowMs + DAY);
    expect(expired).toBeInstanceOf(GoneError);
    expect(expired).toMatchObject({ code: "invite_expired" });

    join_(invite.token, "Only one");
    const rowsAfterJoin = requestCount();
    const full = tryJoin(invite.token);
    expect(full).toBeInstanceOf(ConflictError);
    expect(full).toMatchObject({ code: "invite_full" });

    revokeServerInvite(db, invite.id, options);
    const revoked = tryJoin(invite.token);
    expect(revoked).toBeInstanceOf(GoneError);
    expect(revoked).toMatchObject({ code: "invite_revoked" });

    expect(requestCount()).toBe(rowsAfterJoin);
    expect(rowsAfterJoin).toBe(rows + 1);
    expect(keyCount()).toBe(keys + 1);
  });

  test("a join approved before the invite was revoked mints no key", () => {
    const invite = mintInvite({ products: ["TRL"] }, { name: "Late revoke" });
    const created = createBotAccessSignupRequest(
      db,
      { name: "Too late", inviteToken: invite.token },
      options,
    );
    revokeServerInvite(db, invite.id, options);
    const keys = keyCount();
    expect(
      caught(() =>
        pollBotAccessRequest(
          db,
          { id: created.id, pollToken: created.pollToken },
          options,
        ),
      ),
    ).toMatchObject({ code: "invite_revoked" });
    expect(keyCount()).toBe(keys);
  });

  test("a join approved just before the invite expired mints no key once it has", () => {
    const invite = mintInvite(
      { products: ["TRL"] },
      { name: "Late expiry", expiresInDays: 1 },
    );
    const created = createBotAccessSignupRequest(
      db,
      { name: "Just in time", inviteToken: invite.token },
      { ...options, now: () => new Date(nowMs + DAY - 60_000) },
    );
    const keys = keyCount();
    const refused = caught(() =>
      pollBotAccessRequest(
        db,
        { id: created.id, pollToken: created.pollToken },
        { ...options, now: () => new Date(nowMs + DAY + 60_000) },
      ),
    );
    expect(refused).toBeInstanceOf(GoneError);
    expect(refused).toMatchObject({ code: "invite_expired" });
    expect(keyCount()).toBe(keys);
    expect(
      getBotAccessRequestForOwner(db, created.id, options).status,
    ).not.toBe("claimed");
  });

  // sequential on purpose: better-sqlite3 is synchronous, so this proves the count is read from the file (another connection's join counts), not that joins are atomic
  test("maxBots counts joins another connection made to the same file, claimed or in their window, revoked bots included", () => {
    const invite = mintInvite({ inboxOnly: true }, { name: "Cap", maxBots: 2 });
    const { polled } = join_(invite.token, "Cap one");
    // a revoked bot still took its place
    revokeKey(
      db,
      (polled.status === "approved" && polled.key?.slice(6, 14)) || "",
    );

    // a second connection to the same file takes the last place
    const other: Db = openDatabase(dbPath);
    try {
      createBotAccessSignupRequest(
        other,
        { name: "Cap two", inviteToken: invite.token },
        options,
      );
    } finally {
      other.$client.close();
    }
    expect(
      caught(() =>
        createBotAccessSignupRequest(
          db,
          { name: "Cap three", inviteToken: invite.token },
          options,
        ),
      ),
    ).toMatchObject({ code: "invite_full" });

    // the unclaimed join's window closing frees its place
    const later = { ...options, now: () => new Date(nowMs + 11 * 60_000) };
    const third = createBotAccessSignupRequest(
      db,
      { name: "Cap three", inviteToken: invite.token },
      later,
    );
    expect(third.status).toBe("approved");
  });
});

describe("scope edits from a key that joined through an invite", () => {
  const ceiling: BotAccessScopeInput = {
    products: ["TRL", "BGP"],
    actions: ["read", "issues"],
    messaging: { mode: "send", peers: "scoped", bots: ["Peer A"] },
  };

  test("inside the ceiling it takes effect at once, keeping the key's webhooks; the poll confirms it", () => {
    const invite = mintInvite(ceiling, { name: "Edits" });
    const { caller, polled } = join_(invite.token, "Editor", {
      products: ["TRL"],
    });
    if (polled.status !== "approved") throw new Error("expected a key");
    db.insert(webhookSubscription)
      .values({
        actorId: caller.id,
        apiKeyId: caller.keyId,
        kind: "inbox",
        url: "https://hooks.example.com/inbox",
        secretCipher: "sealed",
      })
      .run();

    const edit = createBotAccessScopeEditRequest(
      db,
      caller,
      { scope: { products: ["BGP", "TRL"], actions: ["read"] } },
      options,
    );
    expect(edit).toMatchObject({
      kind: "scope_edit",
      status: "approved",
      userCode: null,
      approvalPath: null,
      approvalUrl: null,
      invite: { id: invite.id, name: "Edits" },
    });
    // the same key, read again: its scope changed in place
    const live = authenticateKey(db, polled.key as string) as KeyActor;
    expect(live.keyId).toBe(caller.keyId);
    expect(scopeView(live.scope)).toMatchObject({
      products: ["BGP", "TRL"],
      actions: ["read"],
    });
    const row = db
      .select()
      .from(botAccessRequest)
      .where(eq(botAccessRequest.id, edit.id))
      .get();
    expect(row).toMatchObject({
      status: "approved",
      decidedByActorId: null,
      inviteId: invite.id,
      userCode: null,
    });
    const view = listServerInvites(db, options)
      .find((i) => i.id === invite.id)
      ?.bots.find((b) => b.actorId === caller.id);
    expect(view?.scope).toMatchObject({
      products: ["BGP", "TRL"],
      actions: ["read"],
    });
    expect(
      db
        .select({ url: webhookSubscription.url })
        .from(webhookSubscription)
        .where(eq(webhookSubscription.apiKeyId, caller.keyId))
        .all(),
    ).toEqual([{ url: "https://hooks.example.com/inbox" }]);

    expect(
      pollBotAccessRequest(
        db,
        { id: edit.id, pollToken: edit.pollToken },
        options,
      ),
    ).toMatchObject({
      status: "approved",
      kind: "scope_edit",
      scope: { products: ["BGP", "TRL"], actions: ["read"] },
    });
  });

  test("above the ceiling, or once the invite is expired or revoked, it waits for the owner's code", () => {
    const invite = mintInvite(ceiling, { name: "Above", expiresInDays: 2 });
    const { caller } = join_(invite.token, "Climber", { products: ["TRL"] });
    const above = (scope: BotAccessScopeInput, at = nowMs) =>
      createBotAccessScopeEditRequest(
        db,
        caller,
        { scope },
        { ...options, now: () => new Date(at) },
      );

    const asks: BotAccessScopeInput[] = [
      { products: ["OPS"] },
      { products: ["TRL"], actions: ["read", "admin"] },
      { products: ["TRL"], actions: null },
      { products: ["TRL"], messaging: { mode: "send", peers: "all" } },
      {
        products: ["TRL"],
        messaging: { peers: "scoped", bots: ["Peer B"] },
      },
      {},
    ];
    for (const scope of asks) {
      const edit = above(scope);
      expect(edit).toMatchObject({ status: "pending", invite: null });
      expect(typeof edit.userCode).toBe("string");
    }
    // inside the ceiling, but the invite has expired
    expect(
      above({ products: ["BGP"], actions: ["read"] }, nowMs + 2 * DAY),
    ).toMatchObject({ status: "pending" });
    revokeServerInvite(db, invite.id, options);
    expect(above({ products: ["BGP"], actions: ["read"] })).toMatchObject({
      status: "pending",
    });
  });

  test("a full invite still lets its bots narrow or widen within the ceiling", () => {
    const invite = mintInvite(ceiling, { name: "Full edits", maxBots: 1 });
    const { caller } = join_(invite.token, "Sole bot", { products: ["TRL"] });
    expect(
      createBotAccessScopeEditRequest(
        db,
        caller,
        { scope: { products: ["BGP"], actions: ["read"] } },
        options,
      ).status,
    ).toBe("approved");
  });

  test("a key without an invite keeps the code flow", () => {
    const { key } = createBot(db, "Plain bot", { scope: { inboxOnly: true } });
    const caller = authenticateKey(db, key) as KeyActor;
    const edit = createBotAccessScopeEditRequest(
      db,
      caller,
      { scope: { inboxOnly: true } },
      options,
    );
    expect(edit).toMatchObject({ status: "pending", invite: null });
    expect(typeof edit.userCode).toBe("string");
    const signup = createBotAccessSignupRequest(
      db,
      { name: "Plain signup bot" },
      options,
    );
    expect(signup).toMatchObject({ status: "pending", invite: null });
    expect(typeof signup.approvalUrl).toBe("string");
  });
});

describe("owner management of invites", () => {
  test("lists invites newest first with their state, joins and bots", () => {
    const older = mintInvite({ products: ["TRL"] }, { name: "Listed older" });
    const invite = mintInvite(
      { products: ["TRL"] },
      { name: "Listed", maxBots: 3, expiresInDays: 10 },
    );
    // explicit creation times, past every invite other tests made
    const newest = new Date(nowMs + 2 * DAY);
    db.update(serverInvite)
      .set({ createdAt: new Date(newest.getTime() - 60_000) })
      .where(eq(serverInvite.id, older.id))
      .run();
    db.update(serverInvite)
      .set({ createdAt: newest })
      .where(eq(serverInvite.id, invite.id))
      .run();
    const { caller } = join_(invite.token, "Listed bot", { products: ["TRL"] });
    const { photoUrl } = setActorPhoto(db, caller.id, PNG);
    const listed = listServerInvites(db, options);
    expect(listed[0]).toEqual({
      id: invite.id,
      name: "Listed",
      tokenPrefix: invite.tokenPrefix,
      ceiling: {
        products: ["TRL"],
        projects: [],
        actions: null,
        messaging: { mode: "send", peers: "scoped", bots: [] },
      },
      maxBots: 3,
      joinedCount: 1,
      expiresAt: new Date(nowMs + 10 * DAY),
      revokedAt: null,
      keysRevokedAt: null,
      createdAt: newest,
      state: "active",
      bots: [
        {
          actorId: caller.id,
          name: "Listed bot",
          title: null,
          photoUrl,
          keyPrefix: expect.stringMatching(/^[0-9a-f]{8}$/),
          joinedAt: now(),
          revokedAt: null,
          scope: {
            products: ["TRL"],
            projects: [],
            actions: null,
            messaging: { mode: "send", peers: "scoped", bots: [] },
          },
        },
      ],
    });
    expect(listed[1]?.id).toBe(older.id);
    expect(JSON.stringify(listed).includes(invite.token)).toBe(false);
    expect(
      listServerInvites(db, {
        ...options,
        now: () => new Date(nowMs + 10 * DAY),
      }).find((i) => i.id === invite.id)?.state,
    ).toBe("expired");
  });

  test("edits expiry and the bot limit; null clears the limit", () => {
    const invite = mintInvite(
      { inboxOnly: true },
      { name: "Edited", maxBots: 1 },
    );
    join_(invite.token, "Edited bot");
    expect(
      listServerInvites(db, options).find((i) => i.id === invite.id)?.state,
    ).toBe("full");
    const until = new Date(nowMs + 3 * DAY);
    const edited = updateServerInvite(
      db,
      invite.id,
      { maxBots: null, expiresAt: until },
      options,
    );
    expect(edited).toMatchObject({
      maxBots: null,
      expiresAt: until,
      state: "active",
    });
    expect(
      updateServerInvite(db, invite.id, { maxBots: 4 }, options),
    ).toMatchObject({ maxBots: 4, expiresAt: until });
    expect(
      caught(() => updateServerInvite(db, invite.id, { maxBots: 0 }, options)),
    ).toBeInstanceOf(ValidationError);
    expect(
      caught(() => updateServerInvite(db, "missing", {}, options)),
    ).toBeInstanceOf(NotFoundError);
  });

  test("a changed expiry may reach the end of the 365th day from now in any zone, and may end the invite now", () => {
    const invite = mintInvite({ inboxOnly: true }, { name: "Capped" });
    const lastDayEnd = new Date(
      nowMs + 365 * DAY + 23 * 60 * 60_000 + 59 * 60_000,
    );
    expect(
      updateServerInvite(db, invite.id, { expiresAt: lastDayEnd }, options),
    ).toMatchObject({ state: "active", expiresAt: lastDayEnd });
    expect(
      caught(() =>
        updateServerInvite(
          db,
          invite.id,
          { expiresAt: new Date(nowMs + 366 * DAY + 1) },
          options,
        ),
      ),
    ).toBeInstanceOf(ValidationError);
    expect(getServerInvite(db, invite.id, options)).toMatchObject({
      expiresAt: lastDayEnd,
    });
    expect(
      updateServerInvite(db, invite.id, { expiresAt: now() }, options),
    ).toMatchObject({ state: "expired" });
  });

  test("revoking is idempotent and keeps the first time", () => {
    const invite = mintInvite({ inboxOnly: true }, { name: "Revoked" });
    const first = revokeServerInvite(db, invite.id, options);
    expect(first).toMatchObject({ state: "revoked", revokedAt: now() });
    const again = revokeServerInvite(db, invite.id, {
      ...options,
      now: () => new Date(nowMs + 5000),
    });
    expect(again.revokedAt).toEqual(now());
  });

  test("revokes every live key that joined through it, or one of them", () => {
    const invite = mintInvite({ products: ["TRL"] }, { name: "Sweep" });
    const one = join_(invite.token, "Sweep one").caller;
    const two = join_(invite.token, "Sweep two").caller;
    const three = join_(invite.token, "Sweep three").caller;
    const prefixOf = (keyId: string) =>
      db
        .select({ prefix: apiKey.prefix })
        .from(apiKey)
        .where(eq(apiKey.id, keyId))
        .get()?.prefix as string;

    // a key from another invite, or none, is not this invite's to revoke
    const elsewhere = mintInvite({ inboxOnly: true }, { name: "Elsewhere" });
    const stranger = join_(elsewhere.token, "Stranger").caller;
    expect(
      caught(() =>
        revokeServerInviteKey(db, invite.id, prefixOf(stranger.keyId), options),
      ),
    ).toBeInstanceOf(NotFoundError);

    const single = revokeServerInviteKey(
      db,
      invite.id,
      prefixOf(one.keyId),
      options,
    );
    expect(single.bots.find((b) => b.actorId === one.id)?.revokedAt).toEqual(
      now(),
    );

    const swept = revokeServerInviteKeys(db, invite.id, options);
    expect(swept.revoked).toBe(2);
    expect(swept.invite.keysRevokedAt).toEqual(now());
    expect(swept.invite.bots.every((b) => b.revokedAt !== null)).toBe(true);
    for (const c of [one, two, three]) {
      const row = db
        .select({ revokedAt: apiKey.revokedAt })
        .from(apiKey)
        .where(eq(apiKey.id, c.keyId))
        .get();
      expect(row?.revokedAt).not.toBeNull();
    }
    // the invite itself still lets bots join until it is revoked
    expect(swept.invite.state).toBe("active");
    const strangerKey = db
      .select({ revokedAt: apiKey.revokedAt })
      .from(apiKey)
      .where(eq(apiKey.id, stranger.keyId))
      .get();
    expect(strangerKey?.revokedAt).toBeNull();
    expect(revokeServerInviteKeys(db, invite.id, options).revoked).toBe(0);
  });
});

const prefixOf = (key: string) => key.slice(6, 14);
const live = (key: string) => authenticateKey(db, key) as KeyActor | null;
const joinedCount = (id: string) =>
  getServerInvite(db, id, options).joinedCount;
/** Joins through an invite: the bot and its key. */
const joinKey = (
  inviteToken: string,
  name: string,
  scope?: BotAccessScopeInput,
) => {
  const { caller, polled } = join_(inviteToken, name, scope);
  return { caller, key: (polled as { key: string }).key };
};

describe("replacing a key", () => {
  const ceiling: BotAccessScopeInput = {
    products: ["TRL", "BGP"],
    projects: ["launch-q4"],
    actions: ["read", "issues"],
    messaging: { mode: "reply_only", peers: "scoped", bots: ["Peer A"] },
  };

  test("the new key has the old one's scope and invite, applies an in-ceiling scope change at once, and falls to revoke-all with the old key", () => {
    const invite = mintInvite(ceiling, { name: "Replace", maxBots: 1 });
    const { caller, key: oldKey } = joinKey(
      invite.token,
      "Replaced bot",
      ceiling,
    );
    const { actor: bot, key } = replaceKey(db, prefixOf(oldKey));
    expect(bot.id).toBe(caller.id);

    const fresh = live(key) as KeyActor;
    expect(live(oldKey)?.keyId).toBe(caller.keyId);
    expect(fresh.keyId).not.toBe(caller.keyId);
    expect(fresh.scope).toEqual(caller.scope);
    expect(joinedCount(invite.id)).toBe(1);

    expect(
      createBotAccessScopeEditRequest(
        db,
        fresh,
        { scope: { products: ["TRL"], actions: ["read"] } },
        options,
      ).status,
    ).toBe("approved");
    expect(scopeView((live(key) as KeyActor).scope).products).toEqual(["TRL"]);

    expect(revokeServerInviteKeys(db, invite.id, options).revoked).toBe(2);
    expect([live(oldKey), live(key)]).toEqual([null, null]);
  });

  test("the invite lists both of the bot's keys together, the newest first", () => {
    const invite = mintInvite(ceiling, { name: "Replace listed" });
    const first = joinKey(invite.token, "Listed one");
    const other = joinKey(invite.token, "Listed two");
    // creation times apart, so the order doesn't rest on one millisecond
    for (const [key, at] of [
      [first.key, 1],
      [other.key, 2],
    ] as const) {
      db.update(apiKey)
        .set({ createdAt: new Date(at) })
        .where(eq(apiKey.prefix, prefixOf(key)))
        .run();
    }
    const { key } = replaceKey(db, prefixOf(first.key));
    expect(
      getServerInvite(db, invite.id, options).bots.map((b) => b.keyPrefix),
    ).toEqual([key, first.key, other.key].map(prefixOf));
  });

  test.each<[string, KeyScopeInput]>([
    ["unrestricted", {}],
    [
      "inbox-only",
      {
        inboxOnly: true,
        messaging: { mode: "send", peers: "scoped", bots: ["Peer B"] },
      },
    ],
    ["project-only", { projects: ["launch-q1"], actions: ["read"] }],
  ])("a key without an invite is replaced too: %s", (name, scope) => {
    const { key } = createBot(db, `Uninvited ${name}`, { scope });
    const next = replaceKey(db, prefixOf(key)).key;
    expect(live(next)?.scope).toEqual(live(key)?.scope);
  });

  test("refuses an unknown or revoked key, and one whose invite is revoked, minting nothing", () => {
    const { key: gone } = createBot(db, "Replace gone");
    revokeKey(db, prefixOf(gone));
    const closed = mintInvite(ceiling, { name: "Replace closed" });
    const held = joinKey(closed.token, "Replace held").key;
    revokeServerInvite(db, closed.id, options);

    const before = keyCount();
    expect(() => replaceKey(db, "00000000")).toThrow(NotFoundError);
    expect(() => replaceKey(db, prefixOf(gone))).toThrow(/only a live key/);
    expect(() => replaceKey(db, prefixOf(held))).toThrow(
      /"Replace closed" .* is revoked/,
    );
    expect(keyCount()).toBe(before);
  });

  test("a key that joined after the invite's keys were revoked is replaced, and one revoked then is not", () => {
    const invite = mintInvite(ceiling, { name: "Replace swept" });
    const swept = joinKey(invite.token, "Replace early").key;
    revokeServerInviteKeys(db, invite.id, options);
    const late = joinKey(invite.token, "Replace late").key;

    expect(() => replaceKey(db, prefixOf(swept))).toThrow(/only a live key/);
    const { key } = replaceKey(db, prefixOf(late));
    expect(revokeServerInviteKeys(db, invite.id, options).revoked).toBe(2);
    expect(live(key)).toBeNull();
  });
});

describe("linking a key to its bot's invite", () => {
  const ceiling: BotAccessScopeInput = {
    products: ["TRL"],
    actions: ["read", "issues"],
    messaging: { mode: "reply_only", peers: "scoped", bots: ["Peer A"] },
  };
  const inside: KeyScopeInput = {
    products: ["TRL"],
    actions: ["read"],
    messaging: { mode: "reply_only", peers: "scoped" },
  };

  test("takes the invite of a revoked older key, so an in-ceiling scope change applies at once and revoke-all reaches it; again is a no-op, and no join is counted", () => {
    const invite = mintInvite(ceiling, { name: "Link" });
    const { caller, key: joined } = joinKey(invite.token, "Linked bot");
    revokeKey(db, prefixOf(joined));
    const { key } = createKey(db, caller.id, inside);
    const link = {
      actorId: caller.id,
      invite: { id: invite.id, name: "Link" },
    };
    expect(linkKeyInvite(db, prefixOf(key))).toEqual({ ...link, linked: true });
    expect(linkKeyInvite(db, prefixOf(key))).toEqual({
      ...link,
      linked: false,
    });
    expect(
      createBotAccessScopeEditRequest(
        db,
        live(key) as KeyActor,
        { scope: { products: ["TRL"], actions: ["read", "issues"] } },
        options,
      ).status,
    ).toBe("approved");
    expect(joinedCount(invite.id)).toBe(1);
    expect(revokeServerInviteKeys(db, invite.id, options).revoked).toBe(1);
    expect(live(key)).toBeNull();
  });

  test("the key the join minted is already linked", () => {
    const invite = mintInvite(ceiling, { name: "Link joined" });
    const { caller, key } = joinKey(invite.token, "Link joined bot");
    expect(linkKeyInvite(db, prefixOf(key))).toEqual({
      actorId: caller.id,
      invite: { id: invite.id, name: "Link joined" },
      linked: false,
    });
  });

  test("the bot's own team doesn't count as beyond the ceiling, but a product it owns or another bot's team does, and asking for the team later still waits for the owner", () => {
    const invite = mintInvite(ceiling, { name: "Link owner" });
    const { caller } = joinKey(invite.token, "Link team bot");
    const other = createBot(db, "Link other team bot").actor;
    for (const [key, kind, bot] of [
      ["LTB", "team", caller.id],
      ["LTP", "product", caller.id],
      ["LTO", "team", other.id],
    ] as const) {
      db.insert(product)
        .values({
          key,
          name: key,
          kind,
          ownerId: bot,
          createdBy: bot,
        })
        .run();
    }
    const make = (...products: string[]) =>
      prefixOf(createKey(db, caller.id, { ...inside, products }).key);
    expect(linkKeyInvite(db, make("TRL", "LTB")).linked).toBe(true);
    const { key } = createKey(db, caller.id, inside);
    linkKeyInvite(db, prefixOf(key));
    expect(
      createBotAccessScopeEditRequest(
        db,
        live(key) as KeyActor,
        { scope: { products: ["TRL", "LTB"], actions: ["read"] } },
        options,
      ).status,
    ).toBe("pending");
    expect(() => linkKeyInvite(db, make("TRL", "LTB", "LTO", "LTP"))).toThrow(
      /allows: products LTO and LTP\./,
    );
  });

  test("with several older keys, the newest one's invite counts; a key holding another is refused", () => {
    const first = mintInvite(ceiling, { name: "Link first" });
    const second = mintInvite(ceiling, { name: "Link second" });
    const { caller } = joinKey(first.token, "Twice invited");
    const holds = (key: string, inviteId: string) =>
      db
        .update(apiKey)
        .set({ inviteId })
        .where(eq(apiKey.prefix, prefixOf(key)))
        .run();
    holds(createKey(db, caller.id, inside).key, second.id);
    const { key } = createKey(db, caller.id, inside);
    // a newer key's invite is not an older key's
    holds(createKey(db, caller.id, inside).key, first.id);
    expect(linkKeyInvite(db, prefixOf(key)).invite.id).toBe(second.id);

    holds(key, first.id);
    expect(() => linkKeyInvite(db, prefixOf(key))).toThrow(
      /already has another invite/,
    );
  });

  test("refuses an unknown or revoked key, one with no older invited key, and a revoked invite", () => {
    const invite = mintInvite(ceiling, { name: "Link closed" });
    const { caller } = joinKey(invite.token, "Link refused");
    const revoked = createKey(db, caller.id, inside).key;
    revokeKey(db, prefixOf(revoked));
    const { key } = createKey(db, caller.id, inside);
    revokeServerInvite(db, invite.id, options);
    const alone = createBot(db, "Link alone").key;

    expect(() => linkKeyInvite(db, "00000000")).toThrow(NotFoundError);
    expect(() => linkKeyInvite(db, prefixOf(revoked))).toThrow(
      /only a live key/,
    );
    expect(() => linkKeyInvite(db, prefixOf(alone))).toThrow(/no older key/);
    expect(() => linkKeyInvite(db, prefixOf(key))).toThrow(
      /"Link closed" .* is revoked/,
    );
    expect(getServerInvite(db, invite.id, options).bots).toHaveLength(1);
  });

  test("refuses a key wider than the ceiling, naming each part that is", () => {
    const invite = mintInvite(ceiling, { name: "Link narrow" });
    const { caller } = joinKey(invite.token, "Link wide");
    const inbox = mintInvite({ inboxOnly: true }, { name: "Link inbox" });
    const { caller: inboxBot } = joinKey(inbox.token, "Link inbox wide");
    const refusal = (bot: string, scope: KeyScopeInput) =>
      (
        caught(() =>
          linkKeyInvite(db, prefixOf(createKey(db, bot, scope).key)),
        ) as Error
      ).message;

    expect(refusal(caller.id, {})).toContain(
      "allows: every product; every action; messaging mode send; messaging any bot.",
    );
    expect(
      refusal(caller.id, {
        products: ["TRL", "OPS"],
        projects: ["launch-q1"],
        actions: ["read", "admin"],
        messaging: {
          mode: "off",
          peers: "scoped",
          bots: ["Peer A", "Peer B"],
        },
      }),
    ).toContain(
      "allows: product OPS; project launch-q1; action admin; messaging bot Peer B.",
    );
    expect(
      refusal(inboxBot.id, {
        products: ["TRL"],
        messaging: { mode: "off", peers: "scoped" },
      }),
    ).toContain(
      "allows: products, projects and actions (the invite is inbox only).",
    );
    expect(getServerInvite(db, invite.id, options).bots).toHaveLength(1);
  });
});
