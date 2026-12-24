import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { migrate, openDatabase } from "../db/client.js";
import { actor, botAccessRequest, product, project } from "../db/schema.js";
import { PNG } from "../test-images.js";
import {
  approveBotAccessRequest,
  createBotAccessScopeEditRequest,
  createBotAccessSignupRequest,
  denyBotAccessRequest,
  getBotAccessRequestForOwner,
  pollBotAccessRequest,
} from "./bot-access.js";
import {
  ConflictError,
  GoneError,
  NotFoundError,
  ValidationError,
} from "./errors.js";
import {
  authenticateKey,
  createBot,
  createHuman,
  renameBot,
  revokeKey,
  scopeView,
} from "./keys.js";
import { setActorPhoto } from "./photos.js";

const dir = mkdtempSync(join(tmpdir(), "trail-bot-access-svc-"));
const db = openDatabase(join(dir, "trail.db"));
migrate(db);

let ownerId = "";
let seederId = "";

beforeAll(() => {
  const owner = createHuman(db, { displayName: "Justin", githubId: 1 });
  db.update(actor).set({ isOwner: true }).where(eq(actor.id, owner.id)).run();
  ownerId = owner.id;

  const seeder = createBot(db, "seeder").actor;
  seederId = seeder.id;
  db.insert(product)
    .values({
      key: "BGP",
      name: "Better Giving Platform",
      ownerId: seeder.id,
      createdBy: seeder.id,
    })
    .run();
  db.insert(product)
    .values({
      key: "TRL",
      name: "Trail",
      ownerId: seeder.id,
      createdBy: seeder.id,
    })
    .run();
  db.insert(project)
    .values({
      slug: "launch-q4",
      name: "Launch Q4",
      leadId: seeder.id,
      createdBy: seeder.id,
    })
    .run();
});

afterAll(() => {
  db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("bot-access signup flow", () => {
  test("signup defaults to inboxOnly, never leaks userCode or pollTokenHash to owner, claims one-time key, and returns 410 on second poll", () => {
    let nowMs = Date.UTC(2026, 11, 17, 12, 0, 0);
    const now = () => new Date(nowMs);

    const created = createBotAccessSignupRequest(
      db,
      {
        name: "  New Helper  ",
        label: "new-helper",
        title: "Inbox assistant",
      },
      { now, publicUrl: "https://trail.example.com/" },
    );
    expect(created.kind).toBe("signup");
    expect(created.status).toBe("pending");
    expect(created.invite).toBeNull();
    expect(created.userCode).toMatch(
      /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/,
    );
    expect(created.approvalPath).toBe(`/bot-access/${created.id}`);
    expect(created.approvalUrl).toBe(
      `https://trail.example.com/bot-access/${created.id}`,
    );
    expect(created.pollToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(created.pollIntervalSeconds).toBe(5);
    expect(created.expiresAt.getTime()).toBe(nowMs + 10 * 60_000);

    // Owner view hides userCode & pollTokenHash, shows inboxOnly requested scope and available choices
    const ownerView = getBotAccessRequestForOwner(db, created.id, { now });
    expect(ownerView).toEqual({
      id: created.id,
      kind: "signup",
      status: "pending",
      expired: false,
      deniedForWrongCodes: false,
      expiresAt: created.expiresAt,
      createdAt: expect.any(Date),
      decidedAt: null,
      bot: {
        id: null,
        name: "New Helper",
        label: "new-helper",
        title: "Inbox assistant",
        photoUrl: null,
        keyPrefix: null,
        currentScope: null,
      },
      requestedScope: {
        products: [],
        projects: [],
        actions: [],
        inboxOnly: true,
        messaging: { mode: "send", peers: "scoped", bots: [] },
      },
      approvedName: null,
      approvedScope: null,
      availableProducts: [
        {
          key: "BGP",
          name: "Better Giving Platform",
          kind: "product",
          ownerId: seederId,
        },
        { key: "TRL", name: "Trail", kind: "product", ownerId: seederId },
      ],
      availableProjects: [
        { slug: "launch-q4", name: "Launch Q4", productKeys: [] },
      ],
      availableBots: expect.arrayContaining([
        { id: seederId, name: "seeder", title: null, photoUrl: null },
      ]),
      invite: null,
      inviteSettings: null,
    });
    expect(ownerView.availableBots.some((bot) => bot.id === ownerId)).toBe(
      false,
    );
    expect("userCode" in ownerView).toBe(false);
    expect("pollTokenHash" in ownerView).toBe(false);

    // Pending poll
    expect(
      pollBotAccessRequest(
        db,
        { id: created.id, pollToken: created.pollToken },
        { now },
      ),
    ).toEqual({
      status: "pending",
      expiresAt: created.expiresAt,
    });

    // Wrong pollToken looks identical to missing id (404)
    expect(() =>
      pollBotAccessRequest(
        db,
        { id: created.id, pollToken: "wrong-token" },
        { now },
      ),
    ).toThrow(NotFoundError);
    expect(() =>
      pollBotAccessRequest(
        db,
        { id: "nonexistent", pollToken: created.pollToken },
        { now },
      ),
    ).toThrow(NotFoundError);

    // Approve with lowercase unhyphenated userCode and edited name
    nowMs += 5_000;
    const normalizedInput = created.userCode.replace("-", "").toLowerCase();
    const approvedView = approveBotAccessRequest(
      db,
      {
        id: created.id,
        ownerActorId: ownerId,
        userCode: ` ${normalizedInput.slice(0, 4)} ${normalizedInput.slice(4)} `,
        name: "Renamed Helper",
      },
      { now },
    );
    expect(approvedView.status).toBe("approved");
    expect(approvedView.approvedName).toBe("Renamed Helper");
    expect(approvedView.approvedScope).toEqual({
      products: [],
      projects: [],
      actions: [],
      inboxOnly: true,
      messaging: { mode: "send", peers: "scoped", bots: [] },
    });
    // Raw key is never stored in DB
    const row = db
      .select()
      .from(botAccessRequest)
      .where(eq(botAccessRequest.id, created.id))
      .get();
    expect(row?.actorId).toBeNull();

    // First poll claims and returns one-time key
    nowMs += 1_000;
    const claimed = pollBotAccessRequest(
      db,
      { id: created.id, pollToken: created.pollToken },
      { now },
    );
    expect(claimed).toEqual({
      status: "approved",
      kind: "signup",
      key: expect.stringMatching(/^trail_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/),
      bot: {
        id: expect.any(String),
        name: "Renamed Helper",
        label: "new-helper",
        title: "Inbox assistant",
      },
      scope: {
        products: [],
        projects: [],
        actions: [],
        inboxOnly: true,
        messaging: { mode: "send", peers: "scoped", bots: [] },
      },
    });
    if (
      claimed.status !== "approved" ||
      claimed.kind === "invite" ||
      !claimed.key
    ) {
      throw new Error("expected approved key");
    }
    expect(authenticateKey(db, claimed.key)?.scope).toEqual({
      products: [],
      projects: [],
      actions: [],
      inboxOnly: true,
      messaging: { mode: "send", peers: "scoped", bots: [] },
    });

    // Second poll throws GoneError (already_claimed)
    expect(() =>
      pollBotAccessRequest(
        db,
        { id: created.id, pollToken: created.pollToken },
        { now },
      ),
    ).toThrow(GoneError);
  });

  test("messaging in a requested scope is stored by bot id, survives a rename, and lands on the claimed key; an unrestricted signup messages every bot", () => {
    const nowMs = Date.UTC(2026, 11, 17, 12, 30, 0);
    const now = () => new Date(nowMs);
    const peerOne = createBot(db, "Peer One", { label: "peer-one" }).actor;
    const peerTwo = createBot(db, "Peer Two").actor;
    const peerThree = createBot(db, "Peer Three").actor;

    const created = createBotAccessSignupRequest(
      db,
      {
        name: "Messaging Joiner",
        scope: {
          products: ["BGP"],
          actions: ["read"],
          messaging: {
            mode: "reply_only",
            peers: "scoped",
            // by label, by name in another case, by id, and a repeat of the first by name
            bots: ["peer-one", "PEER TWO", peerThree.id, " peer one "],
          },
        },
      },
      { now },
    );

    // The stored spec carries actor ids; the owner view names them A to Z
    const stored = db
      .select()
      .from(botAccessRequest)
      .where(eq(botAccessRequest.id, created.id))
      .get();
    expect(stored?.requestedScope.messaging).toEqual({
      mode: "reply_only",
      peers: "scoped",
      bots: [peerOne.id, peerTwo.id, peerThree.id],
    });
    expect(
      getBotAccessRequestForOwner(db, created.id, { now }).requestedScope
        .messaging,
    ).toEqual({
      mode: "reply_only",
      peers: "scoped",
      bots: ["Peer One", "Peer Three", "Peer Two"],
    });

    // A rename between request and decision does not strand the request
    renameBot(db, peerTwo.id, "Peer Two Renamed");
    const approvedView = approveBotAccessRequest(
      db,
      { id: created.id, ownerActorId: ownerId, userCode: created.userCode },
      { now },
    );
    expect(approvedView.approvedScope?.messaging).toEqual({
      mode: "reply_only",
      peers: "scoped",
      bots: ["Peer One", "Peer Three", "Peer Two Renamed"],
    });

    const claimed = pollBotAccessRequest(
      db,
      { id: created.id, pollToken: created.pollToken },
      { now },
    );
    if (
      claimed.status !== "approved" ||
      claimed.kind === "invite" ||
      !claimed.key
    ) {
      throw new Error("expected approved key");
    }
    expect(claimed.scope.messaging.bots).toEqual([
      "Peer One",
      "Peer Three",
      "Peer Two Renamed",
    ]);
    const joiner = authenticateKey(db, claimed.key);
    if (!joiner) throw new Error("expected authenticated key");
    expect(scopeView(joiner.scope)).toEqual({
      products: ["BGP"],
      projects: [],
      actions: ["read"],
      messaging: {
        mode: "reply_only",
        peers: "scoped",
        bots: ["Peer One", "Peer Three", "Peer Two Renamed"],
      },
    });

    // A scope edit naming messaging replaces the key's, by the same refs
    const edit = createBotAccessScopeEditRequest(
      db,
      joiner,
      {
        scope: {
          products: ["BGP"],
          actions: ["read"],
          messaging: { mode: "off", peers: "scoped", bots: ["peer-one"] },
        },
      },
      { now },
    );
    approveBotAccessRequest(
      db,
      { id: edit.id, ownerActorId: ownerId, userCode: edit.userCode as string },
      { now },
    );
    const edited = authenticateKey(db, claimed.key);
    if (!edited) throw new Error("expected authenticated key after edit");
    expect(scopeView(edited.scope).messaging).toEqual({
      mode: "off",
      peers: "scoped",
      bots: ["Peer One"],
    });

    const readOnly = createBotAccessSignupRequest(
      db,
      { name: "Read Only Joiner", scope: { actions: ["read"] } },
      { now },
    );
    expect(
      getBotAccessRequestForOwner(db, readOnly.id, { now }).requestedScope,
    ).toEqual({
      products: null,
      projects: null,
      actions: ["read"],
      messaging: { mode: "send", peers: "scoped", bots: [] },
    });

    // An unrestricted signup defaults to messaging every bot
    const open = createBotAccessSignupRequest(
      db,
      { name: "Open Joiner", scope: {} },
      { now },
    );
    expect(
      getBotAccessRequestForOwner(db, open.id, { now }).requestedScope,
    ).toEqual({
      products: null,
      projects: null,
      actions: null,
      messaging: { mode: "send", peers: "all", bots: [] },
    });
    approveBotAccessRequest(
      db,
      { id: open.id, ownerActorId: ownerId, userCode: open.userCode },
      { now },
    );
    const openClaimed = pollBotAccessRequest(
      db,
      { id: open.id, pollToken: open.pollToken },
      { now },
    );
    if (
      openClaimed.status !== "approved" ||
      openClaimed.kind === "invite" ||
      !openClaimed.key
    ) {
      throw new Error("expected approved key");
    }
    const openKey = authenticateKey(db, openClaimed.key);
    if (!openKey) throw new Error("expected authenticated key");
    expect(scopeView(openKey.scope).messaging).toEqual({
      mode: "send",
      peers: "all",
      bots: [],
    });
  });

  test("a scope edit that leaves messaging out keeps its peers by id, across a rename", () => {
    const nowMs = Date.UTC(2026, 11, 17, 12, 45, 0);
    const now = () => new Date(nowMs);
    const peer = createBot(db, "Keep Peer").actor;
    const { key } = createBot(db, "Keep Editor", {
      scope: {
        products: ["BGP"],
        actions: ["read"],
        messaging: { mode: "send", peers: "scoped", bots: ["Keep Peer"] },
      },
    });
    const caller = authenticateKey(db, key);
    if (!caller) throw new Error("expected authenticated key");

    const req = createBotAccessScopeEditRequest(
      db,
      caller,
      { scope: { products: ["BGP", "TRL"], actions: ["read"] } },
      { now },
    );
    const stored = db
      .select()
      .from(botAccessRequest)
      .where(eq(botAccessRequest.id, req.id))
      .get();
    expect(stored?.requestedScope.messaging).toEqual({
      mode: "send",
      peers: "scoped",
      bots: [peer.id],
    });
    expect(
      getBotAccessRequestForOwner(db, req.id, { now }).requestedScope.messaging,
    ).toEqual({ mode: "send", peers: "scoped", bots: ["Keep Peer"] });

    renameBot(db, peer.id, "Keep Peer Renamed");
    const approvedView = approveBotAccessRequest(
      db,
      { id: req.id, ownerActorId: ownerId, userCode: req.userCode as string },
      { now },
    );
    expect(approvedView.approvedScope?.messaging).toEqual({
      mode: "send",
      peers: "scoped",
      bots: ["Keep Peer Renamed"],
    });
    const edited = authenticateKey(db, key);
    if (!edited) throw new Error("expected authenticated key after edit");
    expect(scopeView(edited.scope)).toEqual({
      products: ["BGP", "TRL"],
      projects: [],
      actions: ["read"],
      messaging: {
        mode: "send",
        peers: "scoped",
        bots: ["Keep Peer Renamed"],
      },
    });
  });

  test("scope_edit updates key scope in place on approval, supports owner editing scope, and blocks if key revoked", () => {
    const nowMs = Date.UTC(2026, 11, 17, 13, 0, 0);
    const now = () => new Date(nowMs);
    const { actor: bot, key } = createBot(db, "Scope Upgrade Bot", {
      title: "Upgrader",
      scope: { inboxOnly: true },
    });
    const caller = authenticateKey(db, key);
    if (!caller) throw new Error("expected authenticated key");

    const req = createBotAccessScopeEditRequest(
      db,
      caller,
      { scope: { products: ["bgp"], actions: ["read", "issues"] } },
      { now },
    );
    expect(req.approvalUrl).toBe(`/bot-access/${req.id}`);

    const { photoUrl } = setActorPhoto(db, bot.id, PNG);
    const ownerView = getBotAccessRequestForOwner(db, req.id, { now });
    expect(ownerView.kind).toBe("scope_edit");
    expect(ownerView.bot).toEqual({
      id: bot.id,
      name: "Scope Upgrade Bot",
      label: null,
      title: "Upgrader",
      photoUrl,
      keyPrefix: key.slice(6, 14),
      currentScope: {
        products: [],
        projects: [],
        actions: [],
        inboxOnly: true,
        messaging: { mode: "send", peers: "all", bots: [] },
      },
    });
    expect(ownerView.requestedScope).toEqual({
      products: ["BGP"],
      projects: [],
      actions: ["read", "issues"],
      messaging: { mode: "send", peers: "all", bots: [] },
    });

    const approved = approveBotAccessRequest(
      db,
      {
        id: req.id,
        ownerActorId: ownerId,
        userCode: req.userCode as string,
        scope: {
          products: ["BGP", "TRL"],
          actions: ["read", "issues", "comments"],
        },
      },
      { now },
    );
    expect(approved.approvedScope).toEqual({
      products: ["BGP", "TRL"],
      projects: [],
      actions: ["read", "issues", "comments"],
      messaging: { mode: "send", peers: "all", bots: [] },
    });
    expect(authenticateKey(db, key)?.scope).toMatchObject({
      products: [{ key: "BGP" }, { key: "TRL" }],
      projects: [],
      actions: ["read", "issues", "comments"],
    });

    const polled = pollBotAccessRequest(
      db,
      { id: req.id, pollToken: req.pollToken },
      { now },
    );
    expect(polled).toEqual({
      status: "approved",
      kind: "scope_edit",
      bot: {
        id: bot.id,
        name: "Scope Upgrade Bot",
        label: null,
        title: "Upgrader",
      },
      scope: {
        products: ["BGP", "TRL"],
        projects: [],
        actions: ["read", "issues", "comments"],
        messaging: { mode: "send", peers: "all", bots: [] },
      },
    });
    expect("key" in polled).toBe(false);

    // Revoked key between request creation and approval -> ConflictError 409
    const { key: doomedKey } = createBot(db, "Doomed Scope Edit", {
      scope: { inboxOnly: true },
    });
    const doomedCaller = authenticateKey(db, doomedKey);
    if (!doomedCaller) throw new Error("expected authenticated doomed key");
    const doomedReq = createBotAccessScopeEditRequest(
      db,
      doomedCaller,
      { scope: { products: ["BGP"], actions: ["read"] } },
      { now },
    );
    revokeKey(db, doomedKey.slice(6, 14));
    expect(() =>
      approveBotAccessRequest(
        db,
        {
          id: doomedReq.id,
          ownerActorId: ownerId,
          userCode: doomedReq.userCode as string,
        },
        { now },
      ),
    ).toThrow(ConflictError);
  });

  test("after the window lapses an approved scope edit still claims (it already took effect), an approved signup mints nothing, and the owner view shows a claimed bot", () => {
    let nowMs = Date.UTC(2026, 11, 17, 15, 0, 0);
    const now = () => new Date(nowMs);

    // Claimed signup: the owner view names the bot that was created
    const joined = createBotAccessSignupRequest(
      db,
      { name: "Claimed Viewer", label: "claimed-viewer", title: "Viewer" },
      { now },
    );
    approveBotAccessRequest(
      db,
      { id: joined.id, ownerActorId: ownerId, userCode: joined.userCode },
      { now },
    );
    const joinedClaim = pollBotAccessRequest(
      db,
      { id: joined.id, pollToken: joined.pollToken },
      { now },
    );
    if (joinedClaim.status !== "approved" || joinedClaim.kind === "invite") {
      throw new Error("expected approved claim");
    }
    const claimedView = getBotAccessRequestForOwner(db, joined.id, { now });
    expect(claimedView.status).toBe("claimed");
    expect(claimedView.expired).toBe(false);
    expect(claimedView.bot).toEqual({
      id: joinedClaim.bot.id,
      name: "Claimed Viewer",
      label: "claimed-viewer",
      title: "Viewer",
      photoUrl: null,
      keyPrefix: null,
      currentScope: null,
    });

    // Scope edit decided inside the window, first poll after it lapses
    const { actor: editorBot, key: editorKey } = createBot(
      db,
      "Late Poll Editor",
      { scope: { inboxOnly: true } },
    );
    const editor = authenticateKey(db, editorKey);
    if (!editor) throw new Error("expected authenticated key");
    const editReq = createBotAccessScopeEditRequest(
      db,
      editor,
      { scope: { products: ["TRL"], actions: ["read"] } },
      { now },
    );
    approveBotAccessRequest(
      db,
      {
        id: editReq.id,
        ownerActorId: ownerId,
        userCode: editReq.userCode as string,
      },
      { now },
    );
    nowMs += 11 * 60_000;
    const lateView = getBotAccessRequestForOwner(db, editReq.id, { now });
    expect(lateView.status).toBe("approved");
    expect(lateView.expired).toBe(false);
    expect(
      pollBotAccessRequest(
        db,
        { id: editReq.id, pollToken: editReq.pollToken },
        { now },
      ),
    ).toEqual({
      status: "approved",
      kind: "scope_edit",
      bot: {
        id: editorBot.id,
        name: "Late Poll Editor",
        label: null,
        title: null,
      },
      scope: {
        products: ["TRL"],
        projects: [],
        actions: ["read"],
        messaging: { mode: "send", peers: "all", bots: [] },
      },
    });

    // Signup decided inside the window, first poll after it lapses: no mint
    nowMs = Date.UTC(2026, 11, 17, 16, 0, 0);
    const late = createBotAccessSignupRequest(
      db,
      { name: "Late Poll Joiner" },
      { now },
    );
    approveBotAccessRequest(
      db,
      { id: late.id, ownerActorId: ownerId, userCode: late.userCode },
      { now },
    );
    nowMs += 11 * 60_000;
    const lapsedView = getBotAccessRequestForOwner(db, late.id, { now });
    expect(lapsedView.status).toBe("approved");
    expect(lapsedView.expired).toBe(true);
    expect(
      pollBotAccessRequest(
        db,
        { id: late.id, pollToken: late.pollToken },
        { now },
      ),
    ).toEqual({ status: "expired" });
    expect(
      db
        .select({ id: actor.id })
        .from(actor)
        .where(eq(actor.displayName, "Late Poll Joiner"))
        .all(),
    ).toEqual([]);
  });

  test("handles code collision retry, name/label 409s, wrong userCode, denial, expiry, and invalid scope inputs", () => {
    let nowMs = Date.UTC(2026, 11, 17, 14, 0, 0);
    const now = () => new Date(nowMs);
    createBot(db, "Existing Bot", { label: "taken-label" });

    // User code collision retry while pending
    let calls = 0;
    const seq = ["AAAA-BBBB", "AAAA-BBBB", "CCCC-DDDD"];
    const nextCode = () => seq[calls++] ?? "ZZZZ-9999";
    const first = createBotAccessSignupRequest(
      db,
      { name: "Existing Bot" },
      { now, generateUserCode: nextCode },
    );
    const second = createBotAccessSignupRequest(
      db,
      { name: "Other Bot", label: "taken-label" },
      { now, generateUserCode: nextCode },
    );
    expect(first.userCode).toBe("AAAA-BBBB");
    expect(second.userCode).toBe("CCCC-DDDD");

    // Wrong userCode throws ValidationError with code invalid_user_code
    try {
      approveBotAccessRequest(
        db,
        { id: first.id, ownerActorId: ownerId, userCode: "ZZZZ-9999" },
        { now },
      );
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ValidationError);
      expect((err as ValidationError).code).toBe("invalid_user_code");
    }

    // Duplicate name (case-insensitive) throws 409 ConflictError so owner can rename on approval
    expect(() =>
      approveBotAccessRequest(
        db,
        {
          id: first.id,
          ownerActorId: ownerId,
          userCode: first.userCode,
          name: "existing bot",
        },
        { now },
      ),
    ).toThrow(ConflictError);
    // Duplicate label also throws 409 ConflictError
    expect(() =>
      approveBotAccessRequest(
        db,
        { id: second.id, ownerActorId: ownerId, userCode: second.userCode },
        { now },
      ),
    ).toThrow(ConflictError);

    // Renaming resolves collision cleanly
    const renamed = approveBotAccessRequest(
      db,
      {
        id: first.id,
        ownerActorId: ownerId,
        userCode: first.userCode,
        name: "Brand New Bot",
      },
      { now },
    );
    expect(renamed.approvedName).toBe("Brand New Bot");
    // Already decided -> 409
    expect(() =>
      denyBotAccessRequest(
        db,
        { id: first.id, ownerActorId: ownerId },
        { now },
      ),
    ).toThrow(ConflictError);

    // Deny flow
    const deniedReq = createBotAccessSignupRequest(
      db,
      { name: "Denied Bot" },
      { now },
    );
    const deniedView = denyBotAccessRequest(
      db,
      { id: deniedReq.id, ownerActorId: ownerId },
      { now },
    );
    expect(deniedView.status).toBe("denied");
    expect(
      pollBotAccessRequest(
        db,
        { id: deniedReq.id, pollToken: deniedReq.pollToken },
        { now },
      ),
    ).toEqual({ status: "denied" });

    // Expiry exact boundary (expiresAt <= now)
    const expReq = createBotAccessSignupRequest(
      db,
      { name: "Expiring Bot" },
      { now },
    );
    nowMs += 10 * 60_000;
    expect(getBotAccessRequestForOwner(db, expReq.id, { now }).expired).toBe(
      true,
    );
    expect(
      pollBotAccessRequest(
        db,
        { id: expReq.id, pollToken: expReq.pollToken },
        { now },
      ),
    ).toEqual({ status: "expired" });
    expect(() =>
      approveBotAccessRequest(
        db,
        { id: expReq.id, ownerActorId: ownerId, userCode: expReq.userCode },
        { now },
      ),
    ).toThrow(GoneError);
    expect(() =>
      denyBotAccessRequest(
        db,
        { id: expReq.id, ownerActorId: ownerId },
        { now },
      ),
    ).toThrow(GoneError);

    // Invalid scopes rejected at request time
    for (const scope of [
      { inboxOnly: true, products: ["BGP"] },
      { products: [], projects: [] },
      { products: null, projects: ["launch-q4"] },
      { products: ["NOPE"] },
      { projects: ["no-such-project"] },
    ]) {
      expect(() =>
        createBotAccessSignupRequest(db, { name: "Bad Scope", scope }, { now }),
      ).toThrow(ValidationError);
    }

    // A caller with no key learns only the ref it sent, never what exists
    const refused = (
      scope: { products: string[] } | { projects: string[] },
    ) => {
      try {
        createBotAccessSignupRequest(db, { name: "Bad Scope", scope }, { now });
      } catch (err) {
        return (err as Error).message;
      }
      throw new Error("expected a refusal");
    };
    expect(refused({ products: ["NOPE"] })).toBe(
      "no product NOPE: scope the key to a product that exists",
    );
    expect(refused({ projects: ["no-such-project"] })).toBe(
      "no project no-such-project: scope the key to a project that exists, by slug",
    );
  });

  describe("wrong verification codes", () => {
    const rowOf = (id: string) =>
      db
        .select()
        .from(botAccessRequest)
        .where(eq(botAccessRequest.id, id))
        .get();
    const wrongCodeFor = (userCode: string) =>
      userCode === "ZZZZ-9999" ? "YYYY-8888" : "ZZZZ-9999";
    const approveWith = (
      req: { id: string },
      userCode: string,
      now: () => Date,
    ) =>
      approveBotAccessRequest(
        db,
        { id: req.id, ownerActorId: ownerId, userCode },
        { now },
      );
    const expectInvalidCode = (run: () => unknown) => {
      try {
        run();
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(ValidationError);
        expect((err as ValidationError).code).toBe("invalid_user_code");
        expect((err as Error).message).toBe(
          "verification code does not match the code shown by the bot",
        );
      }
    };

    test("four wrong codes stay pending and counted, then the right code approves; another request counts its own", () => {
      const nowMs = Date.UTC(2026, 11, 17, 18, 0, 0);
      const now = () => new Date(nowMs);
      const req = createBotAccessSignupRequest(
        db,
        { name: "Nearly Locked Bot" },
        { now },
      );
      const other = createBotAccessSignupRequest(
        db,
        { name: "Untouched Count Bot" },
        { now },
      );
      for (let i = 1; i <= 4; i++) {
        expectInvalidCode(() =>
          approveWith(req, wrongCodeFor(req.userCode), now),
        );
        expect(rowOf(req.id)).toMatchObject({
          status: "pending",
          failedCodeAttempts: i,
          decidedAt: null,
          decidedByActorId: null,
        });
      }
      expect(rowOf(other.id)?.failedCodeAttempts).toBe(0);
      expectInvalidCode(() =>
        approveWith(other, wrongCodeFor(other.userCode), now),
      );
      expect(rowOf(other.id)?.failedCodeAttempts).toBe(1);
      expect(rowOf(req.id)?.failedCodeAttempts).toBe(4);

      const approved = approveWith(req, req.userCode, now);
      expect(approved.status).toBe("approved");
      expect(rowOf(req.id)).toMatchObject({
        status: "approved",
        failedCodeAttempts: 4,
        decidedByActorId: ownerId,
      });
    });

    test("the fifth wrong code denies the request as the system, poll reports plain denied, and later codes gain no attempts", () => {
      const nowMs = Date.UTC(2026, 11, 17, 19, 0, 0);
      const now = () => new Date(nowMs);
      const req = createBotAccessSignupRequest(
        db,
        { name: "Locked Out Bot" },
        { now },
      );
      for (let i = 0; i < 5; i++) {
        expectInvalidCode(() =>
          approveWith(req, wrongCodeFor(req.userCode), now),
        );
      }
      const locked = rowOf(req.id);
      expect(locked).toMatchObject({
        status: "denied",
        failedCodeAttempts: 5,
        decidedByActorId: null,
        approvedName: null,
        approvedScope: null,
      });
      expect(locked?.decidedAt?.getTime()).toBe(nowMs);
      expect(getBotAccessRequestForOwner(db, req.id, { now }).status).toBe(
        "denied",
      );
      expect(
        pollBotAccessRequest(
          db,
          { id: req.id, pollToken: req.pollToken },
          { now },
        ),
      ).toEqual({ status: "denied" });

      // Already decided: even the right code is a conflict, and nothing counts
      expect(() => approveWith(req, req.userCode, now)).toThrow(ConflictError);
      expect(() => approveWith(req, wrongCodeFor(req.userCode), now)).toThrow(
        ConflictError,
      );
      expect(rowOf(req.id)?.failedCodeAttempts).toBe(5);
    });

    test("a decided or expired request gains no attempts from wrong codes", () => {
      let nowMs = Date.UTC(2026, 11, 17, 20, 0, 0);
      const now = () => new Date(nowMs);
      const req = createBotAccessSignupRequest(
        db,
        { name: "Decided Clean Bot" },
        { now },
      );
      approveWith(req, req.userCode, now);
      expect(() => approveWith(req, wrongCodeFor(req.userCode), now)).toThrow(
        ConflictError,
      );
      expect(rowOf(req.id)?.failedCodeAttempts).toBe(0);

      const expiring = createBotAccessSignupRequest(
        db,
        { name: "Expired Clean Bot" },
        { now },
      );
      nowMs += 10 * 60_000;
      expect(() =>
        approveWith(expiring, wrongCodeFor(expiring.userCode), now),
      ).toThrow(GoneError);
      expect(rowOf(expiring.id)).toMatchObject({
        status: "pending",
        failedCodeAttempts: 0,
      });
    });
  });
});
