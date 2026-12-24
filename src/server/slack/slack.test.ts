import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { MAX_BODY_BYTES } from "../api/routes.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/auth.js";
import { migrate, openDatabase } from "../db/client.js";
import { createEventBus } from "../events/bus.js";
import { deriveUnsubscribeKey } from "../issue-end-mail/unsubscribe.js";
import { createService } from "../service/index.js";
import { createBot } from "../service/keys.js";
import {
  setupTestApp,
  testAuthConfig,
  testPullRequests,
  testWebhooks,
} from "../test-app.js";
import { LiveStreams } from "../web/events.js";
import { createSlackClient } from "./client.js";
import { createSlackAutoLink } from "./index.js";

const SIGNING_SECRET = "test-slack-signing-secret";
const USER_TOKEN = "xoxp-test-user-token";
const PUBLIC_URL = "https://trail.example";
const NOW_MS = 1_760_000_000_000;
const NOW_SEC = String(Math.floor(NOW_MS / 1000));

const unconfigured = setupTestApp();

function signBody(
  body: string,
  timestamp = NOW_SEC,
  secret = SIGNING_SECRET,
): Record<string, string> {
  const sig = `v0=${createHmac("sha256", secret)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex")}`;
  return {
    "content-type": "application/json",
    "x-slack-request-timestamp": timestamp,
    "x-slack-signature": sig,
  };
}

type RecordedCall = {
  method: string;
  auth: string | null;
  body: Record<string, unknown> | null;
};

function makeFixture({
  products = ["APP", "OPS"],
  ownerUserId = "U_OWNER",
  authTestResponder,
  updateResponder,
  signal,
}: {
  products?: readonly string[] | null;
  ownerUserId?: string;
  authTestResponder?: (init?: RequestInit) => Promise<Response> | Response;
  updateResponder?: (
    body: Record<string, unknown>,
    init?: RequestInit,
  ) => Promise<Response> | Response;
  signal?: AbortSignal;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "trail-slack-"));
  const db = openDatabase(join(dir, "trail.db"));
  migrate(db);
  onTestFinished(() => {
    db.$client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const bus = createEventBus();
  const pullRequests = testPullRequests(db);
  const service = createService({
    db,
    bus,
    webhooks: testWebhooks,
    pullRequests,
  });
  const bot = createBot(db, "seeder");
  const appProduct = service.createProduct(bot.actor, {
    key: "APP",
    name: "Main App",
  });
  const appItem = service.createIssue(bot.actor, {
    product: appProduct.key,
    title: "Fix receipt link",
  });
  const privateProduct = service.createProduct(bot.actor, {
    key: "PRV",
    name: "Private Product",
  });
  const privateItem = service.createIssue(bot.actor, {
    product: privateProduct.key,
    title: "Private task",
  });

  const calls: RecordedCall[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const method = req.url.replace("https://slack.com/api/", "");
    const text = await req.text();
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    calls.push({
      method,
      auth: req.headers.get("authorization"),
      body,
    });
    if (method === "auth.test") {
      return (
        (await authTestResponder?.(init)) ??
        Response.json({ ok: true, user_id: ownerUserId })
      );
    }
    if (method === "chat.update") {
      return (
        (await updateResponder?.(body ?? {}, init)) ??
        Response.json({ ok: true })
      );
    }
    throw new Error(`unexpected Slack API call: ${req.url}`);
  };

  const slack = createSlackAutoLink({
    db,
    signingSecret: SIGNING_SECRET,
    userToken: USER_TOKEN,
    publicUrl: PUBLIC_URL,
    products,
    fetch: fakeFetch,
    now: () => NOW_MS,
    signal,
  });

  const auth = createAuth({ db, config: testAuthConfig, bus });
  const app = createApp({
    db,
    bus,
    auth,
    streams: new LiveStreams(),
    webhooks: testWebhooks,
    pullRequests,
    unsubscribeKey: deriveUnsubscribeKey(testAuthConfig.BETTER_AUTH_SECRET),
    slack,
  });

  const postEvent = (payload: unknown, headers?: Record<string, string>) => {
    const body =
      typeof payload === "string" ? payload : JSON.stringify(payload);
    return app.request("/api/slack/events", {
      method: "POST",
      headers: headers ?? signBody(body),
      body,
    });
  };

  return {
    app,
    rename: (from: string, to: string) =>
      service.updateProduct(bot.actor, from, { key: to }),
    slack,
    calls,
    appKey: appItem.key,
    privateKey: privateItem.key,
    postEvent,
  };
}

test("POST /api/slack/events returns 404 when Slack is unconfigured", async () => {
  const res = await unconfigured.app.request("/api/slack/events", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "url_verification", challenge: "abc" }),
  });
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({
    error: { code: "not_found", message: "no route POST /api/slack/events" },
  });
});

test("rejects missing, invalid, malformed, non-numeric, and stale Slack signatures with 401 (including url_verification)", async () => {
  const { postEvent } = makeFixture();
  const body = JSON.stringify({ type: "url_verification", challenge: "ch_1" });

  const missing = await postEvent(body, { "content-type": "application/json" });
  expect(missing.status).toBe(401);

  const wrongSecret = await postEvent(
    body,
    signBody(body, NOW_SEC, "wrong-secret"),
  );
  expect(wrongSecret.status).toBe(401);

  const truncated = await postEvent(body, {
    "content-type": "application/json",
    "x-slack-request-timestamp": NOW_SEC,
    "x-slack-signature": "v0=short",
  });
  expect(truncated.status).toBe(401);

  const wrongPrefix = await postEvent(body, {
    "content-type": "application/json",
    "x-slack-request-timestamp": NOW_SEC,
    "x-slack-signature": `v1=${"0".repeat(64)}`,
  });
  expect(wrongPrefix.status).toBe(401);

  const nonNumeric = await postEvent(body, signBody(body, "not-a-timestamp"));
  expect(nonNumeric.status).toBe(401);

  const stalePast = await postEvent(
    body,
    signBody(body, String(Math.floor(NOW_MS / 1000) - 301)),
  );
  expect(stalePast.status).toBe(401);

  const staleFuture = await postEvent(
    body,
    signBody(body, String(Math.floor(NOW_MS / 1000) + 301)),
  );
  expect(staleFuture.status).toBe(401);
});

test("rejects payloads exceeding MAX_BODY_BYTES with 413", async () => {
  const { postEvent } = makeFixture();
  const huge = "a".repeat(MAX_BODY_BYTES + 1);
  const res = await postEvent(huge, {
    "content-type": "application/json",
    "x-slack-request-timestamp": NOW_SEC,
    "x-slack-signature": `v0=${"0".repeat(64)}`,
  });
  expect(res.status).toBe(413);
  expect(await res.json()).toEqual({
    error: {
      code: "payload_too_large",
      message: `request body exceeds ${MAX_BODY_BYTES} bytes`,
    },
  });
});

test("rejects malformed JSON, non-object JSON, and invalid url_verification payloads with 400", async () => {
  const { postEvent } = makeFixture();

  const badJson = await postEvent("{not-json");
  expect(badJson.status).toBe(400);
  expect(await badJson.json()).toEqual({
    error: { code: "bad_request", message: "invalid JSON body" },
  });

  for (const nonObject of ["[]", "null", "42"]) {
    const res = await postEvent(nonObject);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: {
        code: "bad_request",
        message: "Slack payload must be a JSON object",
      },
    });
  }

  const missingChallenge = await postEvent({ type: "url_verification" });
  expect(missingChallenge.status).toBe(400);
  expect(await missingChallenge.json()).toEqual({
    error: {
      code: "bad_request",
      message: "missing url_verification challenge",
    },
  });
});

test("responds to signed url_verification with the challenge", async () => {
  const { postEvent } = makeFixture();
  const res = await postEvent({
    type: "url_verification",
    challenge: "challenge-xyz",
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ challenge: "challenge-xyz" });
});

test("auto-links allowed existing keys in place, respects SLACK_PRODUCTS, and caches auth.test", async () => {
  const { postEvent, slack, calls, appKey, privateKey } = makeFixture({
    products: ["APP"],
  });

  const res1 = await postEvent({
    type: "event_callback",
    event_id: "Ev01",
    event: {
      type: "message",
      channel: "C123",
      ts: "1760000000.000100",
      user: "U_OWNER",
      text: `Check ${appKey}, ${privateKey}, and APP-999`,
    },
  });
  expect(res1.status).toBe(200);
  await slack.flush();

  expect(calls).toEqual([
    { method: "auth.test", auth: `Bearer ${USER_TOKEN}`, body: null },
    {
      method: "chat.update",
      auth: `Bearer ${USER_TOKEN}`,
      body: {
        channel: "C123",
        ts: "1760000000.000100",
        text: `Check <${PUBLIC_URL}/issues/${appKey}|${appKey}>, ${privateKey}, and APP-999`,
        parse: "none",
      },
    },
  ]);

  // Second message reuses cached owner user ID without calling auth.test again
  const res2 = await postEvent({
    type: "event_callback",
    event_id: "Ev02",
    event: {
      type: "message",
      subtype: "thread_broadcast",
      channel: "C123",
      ts: "1760000001.000200",
      user: "U_OWNER",
      text: `Broadcast ${appKey}`,
    },
  });
  expect(res2.status).toBe(200);
  await slack.flush();

  expect(calls).toHaveLength(3);
  expect(calls[2]).toEqual({
    method: "chat.update",
    auth: `Bearer ${USER_TOKEN}`,
    body: {
      channel: "C123",
      ts: "1760000001.000200",
      text: `Broadcast <${PUBLIC_URL}/issues/${appKey}|${appKey}>`,
      parse: "none",
      reply_broadcast: true,
    },
  });
});

test("links the keys an item had before a rename, whichever of them SLACK_PRODUCTS names", async () => {
  const { postEvent, slack, calls, rename } = makeFixture({
    products: ["APP"],
  });
  rename("APP", "NEW");
  await postEvent({
    type: "event_callback",
    event_id: "EvRenamed",
    event: {
      type: "message",
      channel: "C123",
      ts: "1760000000.000100",
      user: "U_OWNER",
      text: "Was APP-1, now NEW-1",
    },
  });
  await slack.flush();
  expect(calls.at(-1)?.body).toMatchObject({
    text: `Was <${PUBLIC_URL}/issues/APP-1|APP-1>, now <${PUBLIC_URL}/issues/NEW-1|NEW-1>`,
  });
});

test("coalesces concurrent auth.test lookups into one Slack API call", async () => {
  let releaseAuth: (() => void) | undefined;
  const authGate = new Promise<void>((resolve) => {
    releaseAuth = resolve;
  });

  const { postEvent, slack, calls, appKey } = makeFixture({
    products: ["APP"],
    authTestResponder: async () => {
      await authGate;
      return Response.json({ ok: true, user_id: "U_OWNER" });
    },
  });

  const [r1, r2] = await Promise.all([
    postEvent({
      type: "event_callback",
      event_id: "Ev_conc_1",
      event: {
        type: "message",
        channel: "C1",
        ts: "10.1",
        user: "U_OWNER",
        text: `One ${appKey}`,
      },
    }),
    postEvent({
      type: "event_callback",
      event_id: "Ev_conc_2",
      event: {
        type: "message",
        channel: "C1",
        ts: "10.2",
        user: "U_OWNER",
        text: `Two ${appKey}`,
      },
    }),
  ]);
  expect(r1.status).toBe(200);
  expect(r2.status).toBe(200);

  releaseAuth?.();
  await slack.flush();

  expect(calls.filter((c) => c.method === "auth.test")).toHaveLength(1);
  expect(calls.filter((c) => c.method === "chat.update")).toHaveLength(2);
});

test("allows all products when SLACK_PRODUCTS is unset (null)", async () => {
  const { postEvent, slack, calls, privateKey } = makeFixture({
    products: null,
  });
  const res = await postEvent({
    type: "event_callback",
    event_id: "Ev_all",
    event: {
      type: "message",
      channel: "C123",
      ts: "1760000000.000300",
      user: "U_OWNER",
      text: `Working on ${privateKey}`,
    },
  });
  expect(res.status).toBe(200);
  await slack.flush();

  expect(calls[1]?.body).toEqual({
    channel: "C123",
    ts: "1760000000.000300",
    text: `Working on <${PUBLIC_URL}/issues/${privateKey}|${privateKey}>`,
    parse: "none",
  });
});

test("ignores non-existent keys, code spans, already-linked keys, edits, bot messages, and other users", async () => {
  const { postEvent, slack, calls, appKey } = makeFixture({
    products: ["APP"],
  });

  const ignoredEvents = [
    {
      event_id: "Ev_missing",
      event: {
        type: "message",
        channel: "C1",
        ts: "1.1",
        user: "U_OWNER",
        text: "See APP-9999",
      },
    },
    {
      event_id: "Ev_code",
      event: {
        type: "message",
        channel: "C1",
        ts: "1.2",
        user: "U_OWNER",
        text: `Run \`${appKey}\``,
      },
    },
    {
      event_id: "Ev_linked",
      event: {
        type: "message",
        channel: "C1",
        ts: "1.3",
        user: "U_OWNER",
        text: `See <${PUBLIC_URL}/issues/${appKey}|${appKey}>`,
      },
    },
    {
      event_id: "Ev_edit",
      event: {
        type: "message",
        subtype: "message_changed",
        channel: "C1",
        ts: "1.4",
        user: "U_OWNER",
        text: `Edited ${appKey}`,
      },
    },
    {
      event_id: "Ev_bot",
      event: {
        type: "message",
        bot_id: "B123",
        channel: "C1",
        ts: "1.5",
        user: "U_OWNER",
        text: `Bot said ${appKey}`,
      },
    },
  ];

  for (const item of ignoredEvents) {
    const res = await postEvent({ type: "event_callback", ...item });
    expect(res.status).toBe(200);
  }
  await slack.flush();
  expect(calls).toEqual([]);

  // First message from another workspace user resolves auth.test, then skips chat.update
  const otherUserRes = await postEvent({
    type: "event_callback",
    event_id: "Ev_other",
    event: {
      type: "message",
      channel: "C1",
      ts: "1.6",
      user: "U_SOMEONE_ELSE",
      text: `Hey ${appKey}`,
    },
  });
  expect(otherUserRes.status).toBe(200);
  await slack.flush();
  expect(calls.map((c) => c.method)).toEqual(["auth.test"]);

  // Once owner is cached, another user's message skips Slack calls immediately
  const otherUserRes2 = await postEvent({
    type: "event_callback",
    event_id: "Ev_other_2",
    event: {
      type: "message",
      channel: "C1",
      ts: "1.7",
      user: "U_SOMEONE_ELSE",
      text: `Hey again ${appKey}`,
    },
  });
  expect(otherUserRes2.status).toBe(200);
  await slack.flush();
  expect(calls.map((c) => c.method)).toEqual(["auth.test"]);
});

test("deduplicates retried event_id deliveries", async () => {
  const { postEvent, slack, calls, appKey } = makeFixture({
    products: ["APP"],
  });
  const payload = {
    type: "event_callback",
    event_id: "Ev_dup_1",
    event: {
      type: "message",
      channel: "C1",
      ts: "2.1",
      user: "U_OWNER",
      text: `Track ${appKey}`,
    },
  };

  expect((await postEvent(payload)).status).toBe(200);
  expect((await postEvent(payload)).status).toBe(200);
  await slack.flush();

  expect(calls.filter((c) => c.method === "chat.update")).toHaveLength(1);
});

test("retries auth.test on the next event after HTTP 500, network throw, or Slack ok=false", async () => {
  let attempts = 0;
  const { postEvent, slack, calls, appKey } = makeFixture({
    products: ["APP"],
    authTestResponder: () => {
      attempts += 1;
      if (attempts === 1) return new Response("error", { status: 500 });
      if (attempts === 2) throw new Error("network down");
      if (attempts === 3) {
        return Response.json({ ok: false, error: "service_unavailable" });
      }
      return Response.json({ ok: true, user_id: "U_OWNER" });
    },
  });

  for (const id of ["Ev_r1", "Ev_r2", "Ev_r3", "Ev_r4"]) {
    await postEvent({
      type: "event_callback",
      event_id: id,
      event: {
        type: "message",
        channel: "C1",
        ts: `3.${attempts + 1}`,
        user: "U_OWNER",
        text: `Check ${appKey}`,
      },
    });
    await slack.flush();
  }

  expect(calls.map((c) => c.method)).toEqual([
    "auth.test",
    "auth.test",
    "auth.test",
    "auth.test",
    "chat.update",
  ]);
});

test("stop() aborts an in-flight Slack API fetch and settles cleanly", async () => {
  let aborted = false;
  let fetchStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    fetchStarted = resolve;
  });

  const { postEvent, slack } = makeFixture({
    products: ["APP"],
    authTestResponder: (init) =>
      new Promise<Response>((_resolve, reject) => {
        fetchStarted?.();
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("aborted", "AbortError"));
        });
      }),
  });

  const res = await postEvent({
    type: "event_callback",
    event_id: "Ev_abort_1",
    event: {
      type: "message",
      channel: "C1",
      ts: "5.1",
      user: "U_OWNER",
      text: "Check APP-1",
    },
  });
  expect(res.status).toBe(200);

  await started;
  await slack.stop();
  expect(aborted).toBe(true);
});

test("SlackClient returns false cleanly on chat.update ok=false without throwing", async () => {
  const client = createSlackClient({
    userToken: USER_TOKEN,
    fetch: async () =>
      Response.json({ ok: false, error: "cant_update_message" }),
  });

  const updated = await client.updateMessage({
    channel: "C1",
    ts: "4.1",
    text: "See <https://trail.example/issues/APP-1|APP-1>",
  });
  expect(updated).toBe(false);
});
