import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { actor, apiKey, botAccessRequest } from "../db/schema.js";
import { createPullRequests } from "../github/pull-requests.js";
import {
  approveBotAccessRequest,
  denyBotAccessRequest,
} from "../service/bot-access.js";
import { createService } from "../service/index.js";
import { createBot, revokeKey } from "../service/keys.js";
import {
  revokeServerInvite,
  updateServerInvite,
} from "../service/server-invites.js";
import { setupTestApp, testWebhookSettings } from "../test-app.js";
import { LiveStreams } from "../web/events.js";
import { createWebhookWorker } from "../webhooks/worker.js";
import { createApi } from "./index.js";

// biome-ignore lint/suspicious/noExplicitAny: loose JSON bodies for assertions
type Body = Record<string, any>;

let clockMs = Date.UTC(2026, 11, 17, 15, 0, 0);
const clock = () => clockMs;
const deliveries: { url: string; body: string }[] = [];

const { app, bus, db, owner, addBot, request, signIn } = setupTestApp({
  webhooks: {
    now: clock,
    publicUrl: "https://trail.example.com/",
    transport: async ({ url, body }) => {
      deliveries.push({ url: url.href, body });
      return { status: 200 };
    },
  },
});

const ownerCookie = await signIn(owner, { name: "Justin" });
const ownerActor = db.select().from(actor).where(eq(actor.isOwner, true)).get();
if (!ownerActor) throw new Error("expected signed-in owner actor");

describe("POST /api/v1/bot-access/requests and /poll", () => {
  test("unauthenticated signup creates an inbox-only request with publicUrl, polls pending -> approved -> 410 claimed, all with Cache-Control: no-store", async () => {
    const createRes = await request("POST", "/api/v1/bot-access/requests", {
      key: null,
      json: {
        name: "Self Signup Bot",
        label: "self-signup",
        title: "Inbox helper",
      },
    });
    expect(createRes.status).toBe(201);
    expect(createRes.headers.get("cache-control")).toBe("no-store");
    const created = (await createRes.json()) as Body;
    expect(created).toEqual({
      id: expect.any(String),
      kind: "signup",
      status: "pending",
      invite: null,
      userCode: expect.stringMatching(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/),
      approvalPath: `/bot-access/${created.id}`,
      approvalUrl: `https://trail.example.com/bot-access/${created.id}`,
      pollToken: expect.any(String),
      expiresAt: expect.any(String),
      pollIntervalSeconds: 5,
    });

    // Pending poll
    const pendingRes = await request("POST", "/api/v1/bot-access/poll", {
      key: null,
      json: { id: created.id, pollToken: created.pollToken },
    });
    expect(pendingRes.status).toBe(200);
    expect(pendingRes.headers.get("cache-control")).toBe("no-store");
    expect(await pendingRes.json()).toEqual({
      status: "pending",
      expiresAt: created.expiresAt,
    });

    // Wrong pollToken returns 404 with no-store
    const badPoll = await request("POST", "/api/v1/bot-access/poll", {
      key: null,
      json: { id: created.id, pollToken: "wrong-token" },
    });
    expect(badPoll.status).toBe(404);
    expect(badPoll.headers.get("cache-control")).toBe("no-store");

    // Approve via service, then claim once
    approveBotAccessRequest(
      db,
      {
        id: created.id,
        ownerActorId: ownerActor.id,
        userCode: created.userCode,
        name: "Approved Self Bot",
      },
      { now: () => new Date(clockMs) },
    );

    const claimRes = await request("POST", "/api/v1/bot-access/poll", {
      key: null,
      json: { id: created.id, pollToken: created.pollToken },
    });
    expect(claimRes.status).toBe(200);
    expect(claimRes.headers.get("cache-control")).toBe("no-store");
    const claimed = (await claimRes.json()) as Body;
    expect(claimed).toEqual({
      status: "approved",
      kind: "signup",
      key: expect.stringMatching(/^trail_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/),
      bot: {
        id: expect.any(String),
        name: "Approved Self Bot",
        label: "self-signup",
        title: "Inbox helper",
      },
      scope: {
        products: [],
        projects: [],
        actions: [],
        inboxOnly: true,
        messaging: { mode: "send", peers: "scoped", bots: [] },
      },
    });

    // Second poll returns 410 already_claimed with no-store
    const secondPoll = await request("POST", "/api/v1/bot-access/poll", {
      key: null,
      json: { id: created.id, pollToken: created.pollToken },
    });
    expect(secondPoll.status).toBe(410);
    expect(secondPoll.headers.get("cache-control")).toBe("no-store");
    expect(await secondPoll.json()).toEqual({
      error: { code: "already_claimed", message: expect.any(String) },
    });
  });

  test("the advertised poll interval lets a signup claim its key in the last minute", async () => {
    const headers = { "fly-client-ip": "198.51.100.31" };
    const result = await request("POST", "/api/v1/bot-access/requests", {
      key: null,
      headers,
      json: { name: "Late Grant" },
    });
    expect(result.status).toBe(201);
    const { id, pollToken, pollIntervalSeconds, userCode, expiresAt } =
      (await result.json()) as Body;
    const poll = () =>
      request("POST", "/api/v1/bot-access/poll", {
        key: null,
        headers,
        json: { id, pollToken },
      });
    const interval = pollIntervalSeconds * 1000;
    expect(interval).toBeGreaterThan(0);
    const expiry = Date.parse(expiresAt);
    while (clockMs + interval < expiry) {
      const pending = await poll();
      expect(pending.status).toBe(200);
      clockMs += interval;
    }
    approveBotAccessRequest(
      db,
      { id, ownerActorId: ownerActor.id, userCode },
      { now: () => new Date(clockMs) },
    );
    const claim = await poll();
    expect(claim.status).toBe(200);
    expect(await claim.json()).toMatchObject({
      status: "approved",
      key: expect.any(String),
    });
  });

  test("invalid or revoked Authorization header returns 401 and never falls through to signup", async () => {
    const doomed = createBot(db, "Revoked Auth Bot");
    revokeKey(db, doomed.key.slice(6, 14));

    for (const headers of [
      { authorization: "Bearer invalid-token" },
      { authorization: `Bearer ${doomed.key}` },
      { authorization: "Basic dGVzdA==" },
      { authorization: "" },
    ]) {
      const res = await request("POST", "/api/v1/bot-access/requests", {
        key: null,
        headers: { ...headers, "fly-client-ip": "198.51.100.2" },
        json: { name: "Should Not Signup" },
      });
      expect(res.status, JSON.stringify(headers)).toBe(401);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  test("valid Bearer key initiates scope_edit and refuses signup-only fields", async () => {
    const target = createBot(db, "Scope Caller", {
      scope: { inboxOnly: true },
    });
    const badRes = await request("POST", "/api/v1/bot-access/requests", {
      key: target.key,
      headers: { "fly-client-ip": "198.51.100.3" },
      json: { name: "Ignored", scope: { inboxOnly: true } },
    });
    expect(badRes.status).toBe(422);
    expect(badRes.headers.get("cache-control")).toBe("no-store");

    const okRes = await request("POST", "/api/v1/bot-access/requests", {
      key: target.key,
      headers: { "fly-client-ip": "198.51.100.3" },
      json: { scope: { actions: ["read"] } },
    });
    expect(okRes.status).toBe(201);
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    expect(await okRes.json()).toMatchObject({ kind: "scope_edit" });
  });

  test("rejects unknown fields (422), missing name on signup (422), wrong Content-Type (415), malformed JSON (400), and >16 KiB payloads (413) with no-store", async () => {
    const headers = { "fly-client-ip": "198.51.100.4" };
    const unknownField = await request("POST", "/api/v1/bot-access/requests", {
      key: null,
      headers,
      json: { name: "Good Name", extraField: "nope" },
    });
    expect(unknownField.status).toBe(422);
    expect(unknownField.headers.get("cache-control")).toBe("no-store");

    const noName = await request("POST", "/api/v1/bot-access/requests", {
      key: null,
      headers,
      json: { scope: { inboxOnly: true } },
    });
    expect(noName.status).toBe(422);
    expect(noName.headers.get("cache-control")).toBe("no-store");

    const wrongType = await app.request("/api/v1/bot-access/requests", {
      method: "POST",
      headers: { ...headers, "content-type": "text/plain" },
      body: '{"name":"Text"}',
    });
    expect(wrongType.status).toBe(415);
    expect(wrongType.headers.get("cache-control")).toBe("no-store");

    const badJson = await app.request("/api/v1/bot-access/requests", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: "{",
    });
    expect(badJson.status).toBe(400);
    expect(badJson.headers.get("cache-control")).toBe("no-store");

    const bigBody = await request("POST", "/api/v1/bot-access/requests", {
      key: null,
      headers,
      json: { name: "a".repeat(16 * 1024 + 50) },
    });
    expect(bigBody.status).toBe(413);
    expect(bigBody.headers.get("cache-control")).toBe("no-store");
  });

  test("poll reports denied and expired cleanly, and enforces per-IP rate limits on requests (20/10m) and poll (120/10m)", async () => {
    // Denied & expired
    const deniedReq = (await (
      await request("POST", "/api/v1/bot-access/requests", {
        key: null,
        headers: { "fly-client-ip": "198.51.100.1" },
        json: { name: "Denied API Bot" },
      })
    ).json()) as Body;
    denyBotAccessRequest(
      db,
      { id: deniedReq.id, ownerActorId: ownerActor.id },
      { now: () => new Date(clockMs) },
    );
    const deniedPoll = await request("POST", "/api/v1/bot-access/poll", {
      key: null,
      headers: { "fly-client-ip": "198.51.100.1" },
      json: { id: deniedReq.id, pollToken: deniedReq.pollToken },
    });
    expect(deniedPoll.status).toBe(200);
    expect(await deniedPoll.json()).toEqual({ status: "denied" });

    // Requests rate limit: 20 per 10 min per IP
    const ipReq = "198.51.100.20";
    for (let i = 0; i < 20; i++) {
      const r = await request("POST", "/api/v1/bot-access/requests", {
        key: null,
        headers: { "fly-client-ip": ipReq },
        json: { name: `Rate Bot ${i}` },
      });
      expect(r.status, `attempt ${i}`).toBe(201);
    }
    const blockedReq = await request("POST", "/api/v1/bot-access/requests", {
      key: null,
      headers: { "fly-client-ip": ipReq },
      json: { name: "Rate Bot 20" },
    });
    expect(blockedReq.status).toBe(429);
    expect(Number(blockedReq.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(blockedReq.headers.get("cache-control")).toBe("no-store");

    // Different IP still works
    const otherIp = await request("POST", "/api/v1/bot-access/requests", {
      key: null,
      headers: { "fly-client-ip": "198.51.100.21" },
      json: { name: "Other IP Bot" },
    });
    expect(otherIp.status).toBe(201);

    // Poll rate limit: 120 per 10 min per IP
    const pollTarget = (await otherIp.json()) as Body;
    const ipPoll = "198.51.100.30";
    for (let i = 0; i < 120; i++) {
      const p = await request("POST", "/api/v1/bot-access/poll", {
        key: null,
        headers: { "fly-client-ip": ipPoll },
        json: { id: pollTarget.id, pollToken: pollTarget.pollToken },
      });
      expect(p.status, `poll ${i}`).toBe(200);
    }
    const blockedPoll = await request("POST", "/api/v1/bot-access/poll", {
      key: null,
      headers: { "fly-client-ip": ipPoll },
      json: { id: pollTarget.id, pollToken: pollTarget.pollToken },
    });
    expect(blockedPoll.status).toBe(429);
    expect(Number(blockedPoll.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(blockedPoll.headers.get("cache-control")).toBe("no-store");

    // Window resets after 10 minutes + expiry check
    clockMs += 10 * 60_000;
    const expiredPoll = await request("POST", "/api/v1/bot-access/poll", {
      key: null,
      headers: { "fly-client-ip": ipPoll },
      json: { id: pollTarget.id, pollToken: pollTarget.pollToken },
    });
    expect(expiredPoll.status).toBe(200);
    expect(await expiredPoll.json()).toEqual({ status: "expired" });
  });

  test("approvalUrl falls back to relative /bot-access/<id> when publicUrl is not configured", async () => {
    const webhooks = testWebhookSettings({ now: clock, publicUrl: undefined });
    const service = createService({
      db,
      bus,
      webhooks,
      pullRequests: createPullRequests({
        db,
        fetch: async () => new Response(null, { status: 404 }),
      }),
    });
    const noUrlApi = createApi({
      db,
      service,
      bus,
      streams: new LiveStreams(),
    });
    const res = await noUrlApi.request("/bot-access/requests", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Relative Url Bot" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as Body;
    expect(body.approvalUrl).toBe(`/bot-access/${body.id}`);
    expect(body.approvalPath).toBe(`/bot-access/${body.id}`);
  });
});

describe("server invites over REST", () => {
  const inviteTokenShape = /^trail_inv_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/;
  const keyShape = /^trail_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/;
  const serviceNow = () => ({ now: () => new Date(clockMs) });

  const create = (ip: string, json: unknown, key: string | null = null) =>
    request("POST", "/api/v1/bot-access/requests", {
      key,
      headers: { "fly-client-ip": ip },
      json,
    });
  const poll = (ip: string, id: string, pollToken: string) =>
    request("POST", "/api/v1/bot-access/poll", {
      key: null,
      headers: { "fly-client-ip": ip },
      json: { id, pollToken },
    });

  // asks for an invite, accepts it and claims its token
  async function mintInvite(
    ip: string,
    name: string,
    ceiling: Body,
    settings: { maxBots?: number | null } = {},
  ) {
    const res = await create(ip, {
      invite: { name, ...settings },
      scope: ceiling,
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as Body;
    approveBotAccessRequest(
      db,
      {
        id: created.id,
        ownerActorId: ownerActor?.id as string,
        userCode: created.userCode,
      },
      serviceNow(),
    );
    const claim = await poll(ip, created.id, created.pollToken);
    expect(claim.status).toBe(200);
    const claimed = (await claim.json()) as Body;
    return claimed.invite as Body;
  }

  test("an invite request without a key waits for a code, then its poll hands over the token once", async () => {
    const ip = "198.51.100.60";
    const res = await create(ip, {
      invite: { name: "Build server", maxBots: 5, expiresInDays: 7 },
      scope: { actions: ["read"] },
    });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const created = (await res.json()) as Body;
    expect(created).toMatchObject({
      kind: "invite",
      status: "pending",
      invite: null,
      userCode: expect.stringMatching(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/),
      approvalPath: `/bot-access/${created.id}`,
    });

    const pending = await poll(ip, created.id, created.pollToken);
    expect(await pending.json()).toMatchObject({ status: "pending" });

    approveBotAccessRequest(
      db,
      {
        id: created.id,
        ownerActorId: ownerActor?.id as string,
        userCode: created.userCode,
      },
      serviceNow(),
    );
    const claim = await poll(ip, created.id, created.pollToken);
    expect(claim.status).toBe(200);
    expect(claim.headers.get("cache-control")).toBe("no-store");
    const { invite, ...rest } = (await claim.json()) as Body;
    expect(rest).toEqual({ status: "approved", kind: "invite" });
    // a token is a secret even in a test database: assert on it without printing it
    const { token, ...shown } = invite;
    expect(inviteTokenShape.test(token)).toBe(true);
    expect(token.startsWith(`trail_inv_${shown.tokenPrefix}_`)).toBe(true);
    expect(shown).toMatchObject({
      id: expect.any(String),
      name: "Build server",
      maxBots: 5,
      expiresAt: new Date(clockMs + 7 * 86_400_000).toISOString(),
      ceiling: { products: null, projects: null, actions: ["read"] },
    });

    const again = await poll(ip, created.id, created.pollToken);
    expect(again.status).toBe(410);
    expect(await again.json()).toMatchObject({
      error: { code: "already_claimed" },
    });
  });

  test("a bot with a key can ask for an invite too", async () => {
    const caller = createBot(db, "Invite Asker");
    const res = await create(
      "198.51.100.61",
      { invite: { name: "Keyed server" }, scope: { actions: ["read"] } },
      caller.key,
    );
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      kind: "invite",
      status: "pending",
    });
  });

  test("a signup with a live invite token is accepted at once and clipped to the ceiling", async () => {
    const ip = "198.51.100.62";
    const invite = await mintInvite(ip, "Clip server", { actions: ["read"] });

    const res = await create(ip, {
      name: "Invited Rest Bot",
      inviteToken: invite.token,
      scope: { actions: ["read", "comments"] },
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as Body;
    expect(created).toMatchObject({
      kind: "signup",
      status: "approved",
      invite: { id: invite.id, name: "Clip server" },
      userCode: null,
      approvalPath: null,
      approvalUrl: null,
    });

    const claim = await poll(ip, created.id, created.pollToken);
    expect(claim.status).toBe(200);
    const { key, scope } = (await claim.json()) as Body;
    expect(keyShape.test(key)).toBe(true);
    expect(scope).toMatchObject({
      products: null,
      projects: null,
      actions: ["read"],
    });
    expect(scope.inboxOnly).toBeUndefined();
  });

  test("an unknown, expired, revoked or full invite is refused with its own code", async () => {
    const ip = "198.51.100.63";
    const rows = () => [
      db.select().from(botAccessRequest).all().length,
      db.select().from(apiKey).all().length,
    ];
    const join = (token: string, name: string) =>
      create(ip, { name, inviteToken: token });
    // a refusal leaves no request and no key behind
    const refuse = async (token: string, name: string) => {
      const before = rows();
      const res = await join(token, name);
      expect(rows()).toEqual(before);
      return res;
    };

    const unknown = await refuse(
      "trail_inv_00000000_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      "Unknown Join",
    );
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toMatchObject({
      error: { code: "invalid_invite" },
    });

    const full = await mintInvite(
      ip,
      "Full server",
      { actions: ["read"] },
      { maxBots: 1 },
    );
    expect((await join(full.token, "First Full Join")).status).toBe(201);
    const second = await refuse(full.token, "Second Full Join");
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({
      error: { code: "invite_full" },
    });

    const revoked = await mintInvite(ip, "Revoked server", {
      actions: ["read"],
    });
    revokeServerInvite(db, revoked.id, serviceNow());
    const revokedJoin = await refuse(revoked.token, "Revoked Join");
    expect(revokedJoin.status).toBe(410);
    expect(await revokedJoin.json()).toMatchObject({
      error: { code: "invite_revoked" },
    });

    const expired = await mintInvite(ip, "Expired server", {
      actions: ["read"],
    });
    updateServerInvite(
      db,
      expired.id,
      { expiresAt: new Date(clockMs - 1000) },
      serviceNow(),
    );
    const expiredJoin = await refuse(expired.token, "Expired Join");
    expect(expiredJoin.status).toBe(410);
    expect(await expiredJoin.json()).toMatchObject({
      error: { code: "invite_expired" },
    });
  });

  test("unknown invite tokens count against the per-IP request limiter", async () => {
    const ip = "198.51.100.90";
    const attempt = () =>
      create(ip, {
        name: "Guesser",
        inviteToken:
          "trail_inv_00000000_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      });
    // REQUESTS_PER_IP is private to the route: find the cutoff, bounded well above it
    let refused = 0;
    let res = await attempt();
    while (res.status === 401 && refused < 200) {
      refused++;
      res = await attempt();
    }
    expect(refused).toBeGreaterThan(0);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);

    // another address is untouched
    const other = await create("198.51.100.91", {
      name: "Guesser",
      inviteToken:
        "trail_inv_00000000_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    });
    expect(other.status).toBe(401);
  });

  test("one address asks for an invite and twenty bots join through it, none held back by the request limiter", async () => {
    const ip = "198.51.100.92";
    const invite = await mintInvite(
      ip,
      "Shared address",
      { actions: ["read"] },
      { maxBots: 20 },
    );
    for (let i = 0; i < 20; i++) {
      const joined = await create(ip, {
        name: `Shared Address Bot ${i}`,
        inviteToken: invite.token,
        scope: { actions: ["read", "comments"] },
      });
      expect(joined.status, `join ${i}`).toBe(201);
      const { id, pollToken, userCode } = (await joined.json()) as Body;
      expect(userCode).toBeNull();
      const claim = await poll(ip, id, pollToken);
      expect(claim.status, `claim ${i}`).toBe(200);
      expect(((await claim.json()) as Body).scope.actions).toEqual(["read"]);
    }
  });

  test("scope changes inside the ceiling take no request slot; refused joins and code requests do", async () => {
    const ip = "198.51.100.93";
    const invite = await mintInvite(ip, "Busy address", {
      actions: ["read", "comments"],
    });
    const joined = await create(ip, {
      name: "Busy Address Bot",
      inviteToken: invite.token,
      scope: { actions: ["read"] },
    });
    const { id, pollToken } = (await joined.json()) as Body;
    const { key } = (await (await poll(ip, id, pollToken)).json()) as Body;
    for (let i = 0; i < 20; i++) {
      const edit = await create(
        ip,
        { scope: { actions: i % 2 ? ["read"] : ["read", "comments"] } },
        key,
      );
      expect(edit.status, `edit ${i}`).toBe(201);
    }

    // an edit above the ceiling needs a code, so it keeps its slot
    const above = await create(
      ip,
      { scope: { actions: ["read", "comments", "issues"] } },
      key,
    );
    expect(above.status).toBe(201);
    expect(((await above.json()) as Body).status).toBe("pending");

    // the invite request and the code edit took two slots; a taken name and code requests take the rest
    const taken = await create(ip, {
      name: "Busy Address Bot",
      inviteToken: invite.token,
    });
    expect(taken.status).toBe(409);
    for (let i = 0; i < 17; i++) {
      const signup = await create(ip, { name: `Busy Code Bot ${i}` });
      expect(signup.status, `signup ${i}`).toBe(201);
    }
    const limited = await create(ip, {
      name: "Busy Late Bot",
      inviteToken: invite.token,
    });
    expect(limited.status).toBe(429);
  });

  test("a key that joined through an invite changes scope at once inside the ceiling and gets a code above it", async () => {
    const ip = "198.51.100.64";
    const invite = await mintInvite(ip, "Edit server", {
      actions: ["read", "comments"],
    });
    const joined = await create(ip, {
      name: "Edit Rest Bot",
      inviteToken: invite.token,
      scope: { actions: ["read"] },
    });
    const { id, pollToken } = (await joined.json()) as Body;
    const { key } = (await (await poll(ip, id, pollToken)).json()) as Body;

    const inside = await create(
      ip,
      { scope: { actions: ["read", "comments"] } },
      key,
    );
    expect(inside.status).toBe(201);
    expect(await inside.json()).toMatchObject({
      kind: "scope_edit",
      status: "approved",
      invite: { id: invite.id, name: "Edit server" },
      userCode: null,
    });

    const above = await create(
      ip,
      { scope: { actions: ["read", "comments", "issues"] } },
      key,
    );
    expect(above.status).toBe(201);
    expect(await above.json()).toMatchObject({
      kind: "scope_edit",
      status: "pending",
      invite: null,
      userCode: expect.stringMatching(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/),
    });
  });
});

describe("E2E signup -> inbox webhook -> scope_edit -> BGP access", () => {
  const worker = () =>
    createWebhookWorker({
      db,
      bus,
      settings: testWebhookSettings({
        now: clock,
        transport: async ({ url, body }) => {
          deliveries.push({ url: url.href, body });
          return { status: 200 };
        },
      }),
      backoffMs: [60_000],
      pauseAfter: 100,
    });

  test("unauthenticated signup -> owner approves inboxOnly -> inbox webhook & messaging -> 403s -> scope_edit adds BGP -> reaches BGP while inbox webhook keeps delivering", async () => {
    const peer = addBot("bgp-peer");

    const bgpRes = await request("POST", "/api/v1/products", {
      key: peer.key,
      json: { key: "BGP", name: "Better Giving Platform", owner: null },
    });
    expect(bgpRes.status).toBe(201);
    const seedItemRes = await request("POST", "/api/v1/items", {
      key: peer.key,
      json: { type: "issue", product: "BGP", title: "Seed BGP issue" },
    });
    expect(seedItemRes.status).toBe(201);
    const seedItem = (await seedItemRes.json()) as Body;

    // 1. Unauthenticated signup
    const signupRes = await request("POST", "/api/v1/bot-access/requests", {
      key: null,
      headers: { "fly-client-ip": "198.51.100.77" },
      json: {
        name: "Requested Self Bot",
        label: "e2e-self-bot",
        title: "Inbox bot",
      },
    });
    expect(signupRes.status).toBe(201);
    const signup = (await signupRes.json()) as Body;

    // 2. Owner views and approves as inboxOnly with edited name
    const ownerGet = await request(
      "GET",
      `/api/web/bot-access/requests/${signup.id}`,
      { key: null, cookie: ownerCookie },
    );
    expect(ownerGet.status).toBe(200);
    const ownerView = (await ownerGet.json()) as Body;
    expect(ownerView.requestedScope.inboxOnly).toBe(true);
    expect("userCode" in ownerView).toBe(false);
    expect(ownerView.availableProducts).toEqual(
      expect.arrayContaining([expect.objectContaining({ key: "BGP" })]),
    );

    const approveRes = await request(
      "POST",
      `/api/web/bot-access/requests/${signup.id}/approve`,
      {
        key: null,
        cookie: ownerCookie,
        json: {
          userCode: signup.userCode,
          name: "Approved E2E Bot",
          scope: { inboxOnly: true },
        },
      },
    );
    expect(approveRes.status).toBe(200);

    // 3. Bot claims one-time key; second poll is 410
    const claimRes = await request("POST", "/api/v1/bot-access/poll", {
      key: null,
      headers: { "fly-client-ip": "198.51.100.77" },
      json: { id: signup.id, pollToken: signup.pollToken },
    });
    expect(claimRes.status).toBe(200);
    const claimed = (await claimRes.json()) as Body;
    const key = claimed.key as string;
    expect(claimed.bot.name).toBe("Approved E2E Bot");
    expect(claimed.scope).toEqual({
      products: [],
      projects: [],
      actions: [],
      inboxOnly: true,
      messaging: { mode: "send", peers: "scoped", bots: [] },
    });

    const secondClaim = await request("POST", "/api/v1/bot-access/poll", {
      key: null,
      headers: { "fly-client-ip": "198.51.100.77" },
      json: { id: signup.id, pollToken: signup.pollToken },
    });
    expect(secondClaim.status).toBe(410);

    // 4. Bot registers inbox webhook, pings it, sends & receives messages
    const hookRes = await request("POST", "/api/v1/webhooks", {
      key,
      json: {
        url: "https://bot.example.com/e2e-inbox",
        secret: "whsec_e2e_secret_0123456789abcdef",
        kind: "inbox",
      },
    });
    expect(hookRes.status).toBe(201);
    const hook = (await hookRes.json()) as Body;

    const pingRes = await request("POST", `/api/v1/webhooks/${hook.id}/ping`, {
      key,
    });
    expect(pingRes.status).toBe(200);
    expect(await pingRes.json()).toMatchObject({
      delivered: true,
      status: 200,
    });

    const incomingRes = await request("POST", "/api/v1/messages", {
      key: peer.key,
      json: { to: "Approved E2E Bot", text: "first inbox msg" },
    });
    expect(incomingRes.status).toBe(201);
    const incoming = (await incomingRes.json()) as Body;

    const w = worker();
    await w.tick();
    expect(
      deliveries.some(
        (d) =>
          d.url === "https://bot.example.com/e2e-inbox" &&
          d.body.includes("trail.message.received") &&
          d.body.includes("first inbox msg"),
      ),
    ).toBe(true);

    const replyRes = await request("POST", "/api/v1/messages", {
      key,
      json: { replyTo: incoming.message.id, text: "inbox reply ok" },
    });
    expect(replyRes.status).toBe(201);
    expect((await request("GET", "/api/v1/messages", { key })).status).toBe(
      200,
    );
    const readRes = await request("POST", "/api/v1/messages/read", {
      key,
      json: { messageIds: [incoming.message.id] },
    });
    expect(readRes.status).toBe(200);

    // 5. Bot gets 403 on products/items/comments/activity/activity-webhooks without leaks
    for (const [method, path, json] of [
      ["GET", "/api/v1/products", undefined],
      ["GET", "/api/v1/products/BGP", undefined],
      ["GET", "/api/v1/products/NOPE", undefined],
      ["GET", "/api/v1/items", undefined],
      ["GET", `/api/v1/items/${seedItem.key}`, undefined],
      ["GET", "/api/v1/items/NOPE-999", undefined],
      ["GET", `/api/v1/items/${seedItem.key}/comments`, undefined],
      ["POST", `/api/v1/items/${seedItem.key}/comments`, { body: "nope" }],
      ["GET", "/api/v1/activity", undefined],
      [
        "POST",
        "/api/v1/webhooks",
        {
          url: "https://bot.example.com/e2e-activity-refused",
          secret: "whsec_e2e_act_0123456789abcdef",
          products: ["BGP"],
        },
      ],
    ] as const) {
      const denied = await request(method, path, { key, json });
      expect(denied.status, `${method} ${path}`).toBe(403);
    }

    // 6. Bot requests scope_edit to add BGP; owner approves with edited actions adding comments
    const editReqRes = await request("POST", "/api/v1/bot-access/requests", {
      key,
      headers: { "fly-client-ip": "198.51.100.77" },
      json: { scope: { products: ["BGP"], actions: ["read", "issues"] } },
    });
    expect(editReqRes.status).toBe(201);
    const editReq = (await editReqRes.json()) as Body;

    const ownerEditView = await (
      await request("GET", `/api/web/bot-access/requests/${editReq.id}`, {
        key: null,
        cookie: ownerCookie,
      })
    ).json();
    expect(ownerEditView).toMatchObject({
      kind: "scope_edit",
      bot: {
        name: "Approved E2E Bot",
        keyPrefix: key.slice(6, 14),
        currentScope: { inboxOnly: true },
      },
    });

    const editApprove = await request(
      "POST",
      `/api/web/bot-access/requests/${editReq.id}/approve`,
      {
        key: null,
        cookie: ownerCookie,
        json: {
          userCode: editReq.userCode,
          scope: { products: ["BGP"], actions: ["read", "issues", "comments"] },
        },
      },
    );
    expect(editApprove.status).toBe(200);

    const editPoll = await request("POST", "/api/v1/bot-access/poll", {
      key: null,
      headers: { "fly-client-ip": "198.51.100.77" },
      json: { id: editReq.id, pollToken: editReq.pollToken },
    });
    expect(editPoll.status).toBe(200);
    expect(await editPoll.json()).toEqual({
      status: "approved",
      kind: "scope_edit",
      bot: {
        id: claimed.bot.id,
        name: "Approved E2E Bot",
        label: "e2e-self-bot",
        title: "Inbox bot",
      },
      scope: {
        products: ["BGP"],
        projects: [],
        actions: ["read", "issues", "comments"],
        messaging: { mode: "send", peers: "scoped", bots: [] },
      },
    });

    // 7. Same key immediately reaches BGP AND existing inbox webhook keeps delivering untouched
    expect((await request("GET", "/api/v1/products/BGP", { key })).status).toBe(
      200,
    );
    const filedRes = await request("POST", "/api/v1/items", {
      key,
      json: { type: "issue", product: "BGP", title: "Filed via upgraded key" },
    });
    expect(filedRes.status).toBe(201);
    const filed = (await filedRes.json()) as Body;
    expect(
      (
        await request("POST", `/api/v1/items/${filed.key}/comments`, {
          key,
          json: { body: "Comment via edited owner scope" },
        })
      ).status,
    ).toBe(201);

    // Existing inbox webhook still listed & delivers new incoming messages
    const hooksAfter = (await (
      await request("GET", "/api/v1/webhooks", { key })
    ).json()) as Body;
    expect(hooksAfter.items.map((h: Body) => h.id)).toContain(hook.id);

    deliveries.length = 0;
    const secondMsg = await request("POST", "/api/v1/messages", {
      key: peer.key,
      json: { to: "Approved E2E Bot", text: "after upgrade inbox msg" },
    });
    expect(secondMsg.status).toBe(201);
    await w.tick();
    expect(
      deliveries.some(
        (d) =>
          d.url === "https://bot.example.com/e2e-inbox" &&
          d.body.includes("trail.message.received") &&
          d.body.includes("after upgrade inbox msg"),
      ),
    ).toBe(true);
  });
});
