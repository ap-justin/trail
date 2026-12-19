import { describe, expect, test } from "vitest";
import { project, projectProduct } from "../db/schema.js";
import { createBot, revokeKey } from "../service/keys.js";
import { setProductOwner } from "../service/product-admin.js";
import { setupTestApp } from "../test-app.js";

// biome-ignore lint/suspicious/noExplicitAny: loose JSON bodies for assertions
type Body = Record<string, any>;

let clockMs = Date.UTC(2026, 11, 17, 16, 0, 0);
const clock = () => clockMs;

const { db, request, signIn, owner, addMember, addProject } = setupTestApp({
  webhooks: {
    now: clock,
    publicUrl: "https://trail.example.com",
  },
});

const ownerCookie = await signIn(owner, { name: "Owner" });
const prodA = addProject("Alpha Product");
const memberCookie = await addMember("helper-member", [prodA.id]);

async function startSignup(name: string, scope?: unknown) {
  const res = await request("POST", "/api/v1/bot-access/requests", {
    key: null,
    json: { name, ...(scope !== undefined ? { scope } : {}) },
  });
  expect(res.status).toBe(201);
  return (await res.json()) as Body;
}

describe("web /api/web/bot-access routes", () => {
  test("requires owner session (401 anonymous, 403 non-owner member, 403 bad origin), all with Cache-Control: no-store", async () => {
    const req = await startSignup("Auth Gate Bot");

    const anonGet = await request(
      "GET",
      `/api/web/bot-access/requests/${req.id}`,
      { key: null },
    );
    expect(anonGet.status).toBe(401);
    expect(anonGet.headers.get("cache-control")).toBe("no-store");

    const memberGet = await request(
      "GET",
      `/api/web/bot-access/requests/${req.id}`,
      { key: null, cookie: memberCookie },
    );
    expect(memberGet.status).toBe(403);
    expect(memberGet.headers.get("cache-control")).toBe("no-store");
    expect(await memberGet.json()).toEqual({
      error: {
        code: "forbidden",
        message: "only the owner may view or decide bot access requests",
      },
    });

    const memberApprove = await request(
      "POST",
      `/api/web/bot-access/requests/${req.id}/approve`,
      {
        key: null,
        cookie: memberCookie,
        json: { userCode: req.userCode },
      },
    );
    expect(memberApprove.status).toBe(403);
    expect(memberApprove.headers.get("cache-control")).toBe("no-store");

    const memberDeny = await request(
      "POST",
      `/api/web/bot-access/requests/${req.id}/deny`,
      { key: null, cookie: memberCookie },
    );
    expect(memberDeny.status).toBe(403);
    expect(memberDeny.headers.get("cache-control")).toBe("no-store");

    const badOrigin = await request(
      "POST",
      `/api/web/bot-access/requests/${req.id}/deny`,
      {
        key: null,
        cookie: ownerCookie,
        origin: "https://evil.example.test",
      },
    );
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.headers.get("cache-control")).toBe("no-store");
  });

  test("owner GET hides userCode/pollTokenHash, approves signup with edited name/scope, rejects unknown fields and collisions (409)", async () => {
    const colliding = createBot(db, "Colliding Bot", {
      title: "Team lead",
      label: "lead-private",
    }).actor;
    const linked = db
      .insert(project)
      .values({
        slug: "owner-view-proj",
        name: "Owner View Project",
        leadId: colliding.id,
        createdBy: colliding.id,
      })
      .returning()
      .get();
    const prodB = addProject("Beta Product");
    setProductOwner(db, prodB.key, colliding.id);
    db.insert(projectProduct)
      .values([
        { projectId: linked.id, productId: prodB.id },
        { projectId: linked.id, productId: prodA.id },
      ])
      .run();
    const created = await startSignup("Colliding Bot", {
      products: [prodA.key],
      actions: ["read", "issues"],
    });

    const getRes = await request(
      "GET",
      `/api/web/bot-access/requests/${created.id}`,
      { key: null, cookie: ownerCookie },
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("cache-control")).toBe("no-store");
    const ownerView = (await getRes.json()) as Body;
    expect(ownerView).toMatchObject({
      id: created.id,
      kind: "signup",
      status: "pending",
      expired: false,
      bot: {
        id: null,
        name: "Colliding Bot",
        keyPrefix: null,
        currentScope: null,
      },
      requestedScope: {
        products: [prodA.key],
        projects: [],
        actions: ["read", "issues"],
      },
      approvedName: null,
      approvedScope: null,
    });
    expect(ownerView.availableProducts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: prodA.key, name: prodA.name }),
      ]),
    );
    expect("userCode" in ownerView).toBe(false);
    expect("pollTokenHash" in ownerView).toBe(false);
    expect(ownerView.availableBots).toContainEqual({
      id: colliding.id,
      name: "Colliding Bot",
      title: "Team lead",
    });

    // No userCode at all -> 422, and the request is still there to decide
    const noCode = await request(
      "POST",
      `/api/web/bot-access/requests/${created.id}/approve`,
      { key: null, cookie: ownerCookie, json: {} },
    );
    expect(noCode.status).toBe(422);
    expect(noCode.headers.get("cache-control")).toBe("no-store");

    // Unknown body field -> 422
    const unknownField = await request(
      "POST",
      `/api/web/bot-access/requests/${created.id}/approve`,
      {
        key: null,
        cookie: ownerCookie,
        json: { userCode: created.userCode, extra: true },
      },
    );
    expect(unknownField.status).toBe(422);
    expect(unknownField.headers.get("cache-control")).toBe("no-store");

    // Duplicate bot name -> 409 so owner can rename right on approval screen
    const conflictRes = await request(
      "POST",
      `/api/web/bot-access/requests/${created.id}/approve`,
      {
        key: null,
        cookie: ownerCookie,
        json: { userCode: created.userCode },
      },
    );
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.headers.get("cache-control")).toBe("no-store");

    // Rename + narrow scope on approval -> 200
    const approvedRes = await request(
      "POST",
      `/api/web/bot-access/requests/${created.id}/approve`,
      {
        key: null,
        cookie: ownerCookie,
        json: {
          userCode: created.userCode,
          name: "Unique Approved Bot",
          scope: {
            inboxOnly: true,
            messaging: { mode: "send", peers: "scoped", bots: [colliding.id] },
          },
        },
      },
    );
    expect(approvedRes.status).toBe(200);
    expect(approvedRes.headers.get("cache-control")).toBe("no-store");
    expect(await approvedRes.json()).toMatchObject({
      status: "approved",
      approvedName: "Unique Approved Bot",
      approvedScope: {
        products: [],
        projects: [],
        actions: [],
        inboxOnly: true,
        messaging: { mode: "send", peers: "scoped", bots: ["Colliding Bot"] },
      },
      availableBots: expect.arrayContaining([
        { id: colliding.id, name: "Colliding Bot", title: "Team lead" },
      ]),
    });

    // Second decision -> 409
    const doubleDeny = await request(
      "POST",
      `/api/web/bot-access/requests/${created.id}/deny`,
      { key: null, cookie: ownerCookie },
    );
    expect(doubleDeny.status).toBe(409);
    expect(doubleDeny.headers.get("cache-control")).toBe("no-store");

    // The owner view's bot leaves and available lists carry their own fields
    const labelledRes = await request("POST", "/api/v1/bot-access/requests", {
      key: null,
      json: {
        name: "Labelled Wire Bot",
        label: "labelled-wire",
        title: "Wire Check",
      },
    });
    expect(labelledRes.status).toBe(201);
    const labelled = (await labelledRes.json()) as Body;
    const labelledGet = await request(
      "GET",
      `/api/web/bot-access/requests/${labelled.id}`,
      { key: null, cookie: ownerCookie },
    );
    expect(labelledGet.status).toBe(200);
    const labelledView = (await labelledGet.json()) as Body;
    expect(labelledView.bot).toEqual({
      id: null,
      name: "Labelled Wire Bot",
      label: "labelled-wire",
      title: "Wire Check",
      keyPrefix: null,
      currentScope: null,
    });
    expect(labelledView.availableProducts).toEqual(
      expect.arrayContaining([
        { key: prodA.key, name: prodA.name, kind: "product", ownerId: null },
        {
          key: prodB.key,
          name: prodB.name,
          kind: "product",
          ownerId: colliding.id,
        },
      ]),
    );
    expect(labelledView.availableProjects).toEqual(
      expect.arrayContaining([
        {
          slug: "owner-view-proj",
          name: "Owner View Project",
          productKeys: [prodA.key, prodB.key].sort(),
        },
      ]),
    );
  });

  test("the fifth wrong userCode auto-denies its request, and wrong codes are rate-limited at 10 failures / 10 min per owner+IP (429 + Retry-After)", async () => {
    const reqA = await startSignup("Rate Target A");
    const reqB = await startSignup("Rate Target B");
    const reqC = await startSignup("Rate Target C");
    const ip = "203.0.113.55";
    const wrongFor = (userCode: string) =>
      userCode === "ZZZZ-9999" ? "YYYY-8888" : "ZZZZ-9999";
    const approveFrom = (req: Body, userCode: string, fromIp = ip) =>
      request("POST", `/api/web/bot-access/requests/${req.id}/approve`, {
        key: null,
        cookie: ownerCookie,
        headers: { "fly-client-ip": fromIp },
        json: { userCode },
      });

    // Five wrong codes on one request: each is the same 422, and the fifth denies it
    for (let i = 0; i < 5; i++) {
      const bad = await approveFrom(reqA, wrongFor(reqA.userCode));
      expect(bad.status, `failure ${i}`).toBe(422);
      expect(bad.headers.get("cache-control")).toBe("no-store");
      expect(((await bad.json()) as Body).error.code).toBe("invalid_user_code");
    }
    const deniedView = await request(
      "GET",
      `/api/web/bot-access/requests/${reqA.id}`,
      { key: null, cookie: ownerCookie },
    );
    expect(await deniedView.json()).toMatchObject({
      status: "denied",
      deniedForWrongCodes: true,
    });
    // The right code now meets an already decided request, not another attempt
    const tooLate = await approveFrom(reqA, reqA.userCode);
    expect(tooLate.status).toBe(409);

    // Five more wrong codes on a second request fill the owner+IP window
    for (let i = 0; i < 5; i++) {
      const bad = await approveFrom(reqB, wrongFor(reqB.userCode));
      expect(bad.status, `second request failure ${i}`).toBe(422);
      expect(((await bad.json()) as Body).error.code).toBe("invalid_user_code");
    }

    // The next attempt from that IP (even with a valid code) hits 429
    const locked = await approveFrom(reqC, reqC.userCode);
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(locked.headers.get("cache-control")).toBe("no-store");

    // Different IP is independent and a valid approval succeeds cleanly
    const otherIpOk = await approveFrom(reqC, reqC.userCode, "203.0.113.56");
    expect(otherIpOk.status).toBe(200);

    // After 10 minutes, window resets and a new request succeeds
    clockMs += 10 * 60_000;
    const freshReq = await startSignup("Fresh After Window");
    const afterWindow = await request(
      "POST",
      `/api/web/bot-access/requests/${freshReq.id}/approve`,
      {
        key: null,
        cookie: ownerCookie,
        headers: { "fly-client-ip": ip },
        json: { userCode: freshReq.userCode },
      },
    );
    expect(afterWindow.status).toBe(200);
  });

  test("a valid approval does not consume wrong-code attempts from the same owner and IP", async () => {
    const ip = "203.0.113.77";
    const wrongFor = (userCode: string) =>
      userCode === "ZZZZ-9999" ? "YYYY-8888" : "ZZZZ-9999";
    const approveFrom = (req: Body, userCode: string) =>
      request("POST", `/api/web/bot-access/requests/${req.id}/approve`, {
        key: null,
        cookie: ownerCookie,
        headers: { "fly-client-ip": ip },
        json: { userCode },
      });

    // Nine failures from this IP: five auto-deny one request, four on another
    const spent = await startSignup("Budget Spent");
    for (let i = 0; i < 5; i++) {
      expect((await approveFrom(spent, wrongFor(spent.userCode))).status).toBe(
        422,
      );
    }
    const almost = await startSignup("Budget Almost");
    for (let i = 0; i < 4; i++) {
      expect(
        (await approveFrom(almost, wrongFor(almost.userCode))).status,
      ).toBe(422);
    }

    // The valid approval in between burns nothing
    expect((await approveFrom(almost, almost.userCode)).status).toBe(200);

    // So one more failure still answers 422 (it is the tenth), not 429
    const last = await startSignup("Budget Last");
    const tenth = await approveFrom(last, wrongFor(last.userCode));
    expect(tenth.status).toBe(422);
    expect(((await tenth.json()) as Body).error.code).toBe("invalid_user_code");

    // And only now is the window full
    expect((await approveFrom(last, last.userCode)).status).toBe(429);
  });

  test("deny, expired (410), missing (404), and scope_edit approval error cases", async () => {
    const missingGet = await request(
      "GET",
      "/api/web/bot-access/requests/missing-id",
      { key: null, cookie: ownerCookie },
    );
    expect(missingGet.status).toBe(404);
    expect(missingGet.headers.get("cache-control")).toBe("no-store");

    const toDeny = await startSignup("Deny Me");
    const denied = await request(
      "POST",
      `/api/web/bot-access/requests/${toDeny.id}/deny`,
      { key: null, cookie: ownerCookie },
    );
    expect(denied.status).toBe(200);
    expect(denied.headers.get("cache-control")).toBe("no-store");
    expect(await denied.json()).toMatchObject({
      status: "denied",
      deniedForWrongCodes: false,
    });

    // Scope edit shows current bot & keyPrefix and returns 409 if key revoked
    const scopedBot = createBot(db, "Scope Edit Owner View", {
      scope: { inboxOnly: true },
    });
    const scopeRes = await request("POST", "/api/v1/bot-access/requests", {
      key: scopedBot.key,
      json: { scope: { products: [prodA.key], actions: ["read"] } },
    });
    expect(scopeRes.status).toBe(201);
    const scopeReq = (await scopeRes.json()) as Body;

    const ownerScopeGet = await request(
      "GET",
      `/api/web/bot-access/requests/${scopeReq.id}`,
      { key: null, cookie: ownerCookie },
    );
    expect(ownerScopeGet.status).toBe(200);
    expect(await ownerScopeGet.json()).toMatchObject({
      kind: "scope_edit",
      bot: {
        id: scopedBot.actor.id,
        name: "Scope Edit Owner View",
        keyPrefix: scopedBot.key.slice(6, 14),
        currentScope: {
          products: [],
          projects: [],
          actions: [],
          inboxOnly: true,
        },
      },
    });

    // Cannot edit name on scope_edit
    const renameScopeEdit = await request(
      "POST",
      `/api/web/bot-access/requests/${scopeReq.id}/approve`,
      {
        key: null,
        cookie: ownerCookie,
        json: { userCode: scopeReq.userCode, name: "New Name" },
      },
    );
    expect(renameScopeEdit.status).toBe(422);

    // Revoking key before approve returns 409
    revokeKey(db, scopedBot.key.slice(6, 14));
    const revokedApprove = await request(
      "POST",
      `/api/web/bot-access/requests/${scopeReq.id}/approve`,
      {
        key: null,
        cookie: ownerCookie,
        json: { userCode: scopeReq.userCode },
      },
    );
    expect(revokedApprove.status).toBe(409);

    // Expired request -> 410 on approve & deny
    const exp = await startSignup("Soon Expired");
    clockMs += 10 * 60_000;
    const expApprove = await request(
      "POST",
      `/api/web/bot-access/requests/${exp.id}/approve`,
      {
        key: null,
        cookie: ownerCookie,
        json: { userCode: exp.userCode },
      },
    );
    expect(expApprove.status).toBe(410);
    expect(expApprove.headers.get("cache-control")).toBe("no-store");

    const expDeny = await request(
      "POST",
      `/api/web/bot-access/requests/${exp.id}/deny`,
      { key: null, cookie: ownerCookie },
    );
    expect(expDeny.status).toBe(410);
    expect(expDeny.headers.get("cache-control")).toBe("no-store");
  });
});
