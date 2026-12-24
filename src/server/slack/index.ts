import { and, eq, or } from "drizzle-orm";
import { Hono } from "hono";
import { errorResponse } from "../api/errors.js";
import { limitBody, MAX_BODY_BYTES } from "../api/routes.js";
import type { Db } from "../db/client.js";
import { issue } from "../db/schema.js";
import { productIdsByKey } from "../service/product-keys.js";
import { createSlackClient, type SlackClient } from "./client.js";
import {
  extractCandidateKeys,
  type ItemKeyRef,
  linkifyKeys,
} from "./linkify.js";
import { verifySlackSignature } from "./verify.js";

const MAX_SEEN_EVENTS = 1_000;
const MAX_CANDIDATES_PER_MESSAGE = 50;

export type SlackAutoLinkOptions = {
  db: Db;
  signingSecret: string;
  userToken: string;
  /** Canonical Trail origin used for item links, e.g. `https://trail.example`. */
  publicUrl: string;
  /** Uppercase product keys allowed to auto-link, or null for every product. */
  products: readonly string[] | null;
  fetch?: typeof fetch;
  client?: SlackClient;
  now?: () => number;
  signal?: AbortSignal;
};

type SlackMessageEvent = {
  type?: unknown;
  subtype?: unknown;
  bot_id?: unknown;
  text?: unknown;
  channel?: unknown;
  ts?: unknown;
  user?: unknown;
};

type SlackEnvelope = {
  type?: unknown;
  challenge?: unknown;
  event_id?: unknown;
  event?: SlackMessageEvent;
};

/** The candidates, as written, that name an item of `products`, or of any product when null. */
function findExistingKeys(
  db: Db,
  candidates: readonly ItemKeyRef[],
  products: readonly string[] | null,
): Set<string> {
  const ids = productIdsByKey(
    db,
    candidates.map((ref) => ref.productKey),
  );
  const allowed =
    products === null ? null : new Set(productIdsByKey(db, products).values());
  const refs = candidates
    .flatMap((ref) => {
      const productId = ids.get(ref.productKey);
      return productId === undefined || allowed?.has(productId) === false
        ? []
        : [{ ...ref, productId }];
    })
    .slice(0, MAX_CANDIDATES_PER_MESSAGE);
  if (refs.length === 0) return new Set();
  const existing = new Set(
    db
      .select({ productId: issue.productId, number: issue.number })
      .from(issue)
      .where(
        or(
          ...refs.map((ref) =>
            and(
              eq(issue.productId, ref.productId),
              eq(issue.number, ref.number),
            ),
          ),
        ),
      )
      .all()
      .map((row) => `${row.productId}-${row.number}`),
  );
  return new Set(
    refs
      .filter((ref) => existing.has(`${ref.productId}-${ref.number}`))
      .map((ref) => `${ref.productKey}-${ref.number}`),
  );
}

/**
 * Creates the `/api/slack` Hono routes and lifecycle controls for Slack in-place
 * auto-linking of bare Trail item keys.
 */
export function createSlackAutoLink(options: SlackAutoLinkOptions) {
  const { db, signingSecret, userToken, publicUrl, now = Date.now } = options;
  const shutdown = new AbortController();
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, shutdown.signal])
    : shutdown.signal;
  const client =
    options.client ??
    createSlackClient({
      userToken,
      fetch: options.fetch,
      signal: combinedSignal,
    });

  // bounded FIFO set to ignore Slack retries
  const seenEvents = new Set<string>();
  const pending = new Set<Promise<void>>();

  function markSeen(eventId: string): boolean {
    if (seenEvents.has(eventId)) return true;
    if (seenEvents.size >= MAX_SEEN_EVENTS) {
      const oldest = seenEvents.values().next().value;
      if (oldest !== undefined) seenEvents.delete(oldest);
    }
    seenEvents.add(eventId);
    return false;
  }

  function track(task: Promise<void>) {
    pending.add(task);
    void task.finally(() => {
      pending.delete(task);
    });
  }

  const routes = new Hono();
  routes.use("/events", limitBody(MAX_BODY_BYTES));

  routes.post("/events", async (c) => {
    const rawBytes = Buffer.from(await c.req.arrayBuffer());
    const valid = verifySlackSignature({
      signingSecret,
      timestamp: c.req.header("x-slack-request-timestamp"),
      signature: c.req.header("x-slack-signature"),
      rawBody: rawBytes,
      now,
    });
    if (!valid) {
      return errorResponse(c, 401, "unauthorized", "invalid Slack signature");
    }

    let payload: SlackEnvelope;
    try {
      const parsed: unknown = JSON.parse(rawBytes.toString("utf8"));
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        return errorResponse(
          c,
          400,
          "bad_request",
          "Slack payload must be a JSON object",
        );
      }
      payload = parsed as SlackEnvelope;
    } catch {
      return errorResponse(c, 400, "bad_request", "invalid JSON body");
    }

    if (payload.type === "url_verification") {
      if (typeof payload.challenge !== "string") {
        return errorResponse(
          c,
          400,
          "bad_request",
          "missing url_verification challenge",
        );
      }
      return c.json({ challenge: payload.challenge });
    }

    if (payload.type !== "event_callback") {
      return c.json({ ok: true });
    }

    if (typeof payload.event_id === "string" && payload.event_id.length > 0) {
      if (markSeen(payload.event_id)) return c.json({ ok: true });
    }

    const event = payload.event;
    if (typeof event !== "object" || event === null) {
      return c.json({ ok: true });
    }

    // fresh user messages (and thread broadcasts) only: skipping message_changed prevents edit loops
    const subtype = event.subtype;
    const allowedSubtype = subtype == null || subtype === "thread_broadcast";
    if (
      event.type !== "message" ||
      !allowedSubtype ||
      event.bot_id ||
      typeof event.text !== "string" ||
      event.text.length === 0 ||
      typeof event.channel !== "string" ||
      event.channel.length === 0 ||
      typeof event.ts !== "string" ||
      event.ts.length === 0 ||
      typeof event.user !== "string" ||
      event.user.length === 0
    ) {
      return c.json({ ok: true });
    }

    const cachedOwner = client.getCachedOwnerUserId();
    if (cachedOwner !== null && cachedOwner !== event.user) {
      return c.json({ ok: true });
    }

    const candidates = extractCandidateKeys(event.text);
    if (candidates.length === 0) {
      return c.json({ ok: true });
    }

    // synchronous SQLite lookup before returning 200 so shutdown never races db.close()
    const existingKeys = findExistingKeys(db, candidates, options.products);
    if (existingKeys.size === 0) {
      return c.json({ ok: true });
    }

    const updatedText = linkifyKeys(event.text, existingKeys, publicUrl);
    if (updatedText === event.text) {
      return c.json({ ok: true });
    }

    const channel = event.channel;
    const ts = event.ts;
    const user = event.user;
    const replyBroadcast = subtype === "thread_broadcast";

    // run Slack API calls off the response path to stay under Slack's 3s event timeout
    track(
      (async () => {
        const ownerUserId = await client.getOwnerUserId();
        if (ownerUserId === null || ownerUserId !== user) return;
        await client.updateMessage({
          channel,
          ts,
          text: updatedText,
          replyBroadcast,
        });
      })().catch((error) => {
        console.warn(
          "slack auto-link task failed:",
          error instanceof Error ? error.message : String(error),
        );
      }),
    );

    return c.json({ ok: true });
  });

  return {
    routes,
    /** Waits for every in-flight Slack update to settle (used in tests and shutdown). */
    async flush() {
      while (pending.size > 0) {
        await Promise.all([...pending]);
      }
    },
    /** Aborts in-flight Slack API requests and waits for them to finish. */
    async stop() {
      shutdown.abort();
      await Promise.all([...pending]);
    },
  };
}

export type SlackAutoLinkHandle = ReturnType<typeof createSlackAutoLink>;
