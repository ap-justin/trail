import { getConnInfo } from "@hono/node-server/conninfo";
import { createRoute } from "@hono/zod-openapi";
import type { Context, ErrorHandler } from "hono";
import { createMiddleware } from "hono/factory";
import {
  botAccessInviteRequestSchema,
  botAccessPollRequestSchema,
  botAccessPollResponseSchema,
  botAccessRequestCreatedSchema,
  botAccessRequestCreateSchema,
  botAccessScopeEditRequestSchema,
  botAccessSignupRequestSchema,
  errorSchema,
} from "../../shared/schemas.js";
import type { Db } from "../db/client.js";
import {
  createBotAccessScopeEditRequest,
  createBotAccessSignupRequest,
  createClockLimiter,
  createServerInviteRequest,
  pollBotAccessRequest,
} from "../service/bot-access.js";
import { ValidationError } from "../service/errors.js";
import { authenticateKey, type KeyActor } from "../service/keys.js";
import { createRouter, formatZodIssues } from "./env.js";
import { errorResponse, handleError } from "./errors.js";
import { jsonBodiesOnly, jsonBody, jsonContent, limitBody } from "./routes.js";
import { toBotAccessCreated, toBotAccessPoll } from "./serialize.js";

const BOT_ACCESS_MAX_BODY_BYTES = 16 * 1024;
const BOT_ACCESS_WINDOW_MS = 10 * 60_000;
const REQUESTS_PER_IP = 20;
const POLLS_PER_IP = 120;

const tags = ["bot-access"];

type BotAccessApiEnv = {
  Variables: { actor?: KeyActor; approvedByInvite?: boolean };
};

export const noStore = createMiddleware(async (c, next) => {
  c.header("Cache-Control", "no-store");
  await next();
  c.res.headers.set("Cache-Control", "no-store");
});

export const handleNoStoreError: ErrorHandler = async (err, c) => {
  const res = await handleError(err, c);
  res.headers.set("Cache-Control", "no-store");
  return res;
};

export function clientIpOf(c: Context): string {
  // Fly overwrites fly-client-ip on edge ingress; Node direct uses socket peer IP
  const fly = c.req.header("fly-client-ip")?.trim();
  if (fly) return fly;
  try {
    const remote = getConnInfo(c).remote.address;
    if (remote) return remote;
  } catch {
    // in-process app.request() runs without a Node socket
  }
  return "unknown";
}

function rateLimitResponse(c: Context, wait: number, message: string) {
  c.header("retry-after", String(wait));
  c.header("Cache-Control", "no-store");
  return errorResponse(c, 429, "rate_limited", message);
}

const createAccessRequest = createRoute({
  method: "post",
  path: "/bot-access/requests",
  summary:
    "Start self-service bot signup, request a key scope change, or ask for a server invite",
  description:
    'Starts a human-approved bot onboarding, key scope-edit or server-invite flow. Send without Authorization to register a new bot (defaults to inboxOnly: true when scope is omitted), or send Authorization: Bearer <key> with scope to request a permission update for that key. An invalid or revoked key fails authentication with 401 and never falls back to signup.\n\nSend `invite` with `scope` (with or without a key) to ask for a server invite: a reusable join token whose `scope` is the most any bot joining through it can get. It is approved with a code like a signup; the poll then returns the token once.\n\nA signup with `inviteToken` from a live invite is approved at once (`status: "approved"`, no userCode or approval link): its scope is clipped to the invite\'s ceiling, and the bot claims its key with the same poll. A scope change from a key that joined through an invite is applied at once (`status: "approved"`) when it stays inside the invite\'s ceiling and the invite is still live; anything above it waits for a code as usual.',
  tags,
  security: [],
  request: { body: jsonBody(botAccessRequestCreateSchema) },
  responses: {
    201: jsonContent(
      botAccessRequestCreatedSchema,
      "The access request with a private pollToken. Pending requests carry userCode and approvalUrl; a request approved through an invite carries the invite instead",
    ),
    400: jsonContent(errorSchema, "The body is missing or not valid JSON"),
    401: jsonContent(
      errorSchema,
      "Authorization header was sent without a valid, unrevoked Bearer bot key, or inviteToken matches no invite (code invalid_invite)",
    ),
    409: jsonContent(
      errorSchema,
      "A verification code collided, the authenticated key was revoked after it authenticated (a revoked key sent as Authorization gets a 401), the invite has no joins left (code invite_full), or a bot already has the name or label asked for when joining through an invite",
    ),
    410: jsonContent(
      errorSchema,
      "The invite in inviteToken has expired (code invite_expired) or was revoked (code invite_revoked)",
    ),
    413: jsonContent(
      errorSchema,
      `The body is over ${BOT_ACCESS_MAX_BODY_BYTES} bytes`,
    ),
    415: jsonContent(errorSchema, "The body is not sent as application/json"),
    422: jsonContent(errorSchema, "The request failed validation"),
    429: {
      ...jsonContent(
        errorSchema,
        `Too many access requests from this IP (max ${REQUESTS_PER_IP} per 10 minutes; a request an invite approves at once is not counted); wait the seconds in Retry-After`,
      ),
      headers: {
        "Retry-After": {
          description: "Seconds until another access request is allowed",
          required: true,
          schema: { type: "integer", minimum: 1 },
        },
      },
    },
  },
});

const pollAccessRequest = createRoute({
  method: "post",
  path: "/bot-access/poll",
  summary: "Poll an access request and claim an approved key once",
  description:
    "Reuse the request id and pollToken while the status is pending. Stop on denial or expiry. For signup, claim the new API key after approval and before expiresAt. For scope_edit, you can confirm an approved change even after expiresAt. For invite, claim the invite token after approval and before expiresAt; keep it secret, since anyone with it can join while the invite is live. Polling again after a successful claim returns 410 already_claimed.",
  tags,
  security: [],
  request: { body: jsonBody(botAccessPollRequestSchema) },
  responses: {
    200: jsonContent(
      botAccessPollResponseSchema,
      "Pending, denied, expired, or approved (claiming the one-time result)",
    ),
    400: jsonContent(errorSchema, "The body is missing or not valid JSON"),
    404: jsonContent(errorSchema, "No request matches id and pollToken"),
    409: jsonContent(
      errorSchema,
      "A bot with the approved name or label already exists before claiming",
    ),
    410: jsonContent(
      errorSchema,
      "This bot access request has already been claimed (code already_claimed), or the invite it joined through was revoked (code invite_revoked) or expired (code invite_expired) before the claim",
    ),
    413: jsonContent(
      errorSchema,
      `The body is over ${BOT_ACCESS_MAX_BODY_BYTES} bytes`,
    ),
    415: jsonContent(errorSchema, "The body is not sent as application/json"),
    422: jsonContent(errorSchema, "The request failed validation"),
    429: {
      ...jsonContent(
        errorSchema,
        `Too many poll requests from this IP (max ${POLLS_PER_IP} per 10 minutes); wait the seconds in Retry-After`,
      ),
      headers: {
        "Retry-After": {
          description: "Seconds until another poll is allowed",
          required: true,
          schema: { type: "integer", minimum: 1 },
        },
      },
    },
  },
});

export function botAccessRoutes({
  db,
  publicUrl,
  now = Date.now,
}: {
  db: Db;
  publicUrl?: string;
  now?: () => number;
}) {
  const router = createRouter<BotAccessApiEnv>();
  router.onError(handleNoStoreError);

  const requestLimiter = createClockLimiter({
    max: REQUESTS_PER_IP,
    windowMs: BOT_ACCESS_WINDOW_MS,
    now,
  });
  const pollLimiter = createClockLimiter({
    max: POLLS_PER_IP,
    windowMs: BOT_ACCESS_WINDOW_MS,
    now,
  });
  const serviceOptions = {
    now: () => new Date(now()),
    publicUrl,
  };

  router.use("/bot-access/*", noStore);

  router.use("/bot-access/requests", async (c, next) => {
    const ip = clientIpOf(c);
    const wait = requestLimiter.wait(ip);
    if (wait > 0) {
      return rateLimitResponse(
        c,
        wait,
        `too many bot access requests from this IP: wait ${wait} seconds`,
      );
    }
    // taken before the outcome is known, so a burst can't outrun the limit
    const giveBack = requestLimiter.take(ip);

    const authHeader = c.req.header("authorization");
    if (authHeader !== undefined) {
      const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
      const caller = match ? authenticateKey(db, match[1] as string) : null;
      if (!caller) {
        return errorResponse(
          c,
          401,
          "unauthorized",
          "send Authorization: Bearer <key> with a bot's unrevoked key",
        );
      }
      c.set("actor", caller);
    }
    await next();
    // bots on one server share an address; their invite's bot limit and ceiling bound them instead
    if (c.get("approvedByInvite")) giveBack();
  });

  router.use("/bot-access/poll", async (c, next) => {
    const ip = clientIpOf(c);
    const wait = pollLimiter.wait(ip);
    if (wait > 0) {
      return rateLimitResponse(
        c,
        wait,
        `too many bot access polls from this IP: wait ${wait} seconds`,
      );
    }
    pollLimiter.take(ip);
    return next();
  });

  router.use("/bot-access/*", jsonBodiesOnly);
  router.use("/bot-access/*", limitBody(BOT_ACCESS_MAX_BODY_BYTES));

  router.openapi(createAccessRequest, (c) => {
    const body = c.req.valid("json");
    const caller = c.get("actor");
    if ("invite" in body) {
      // an invite request works the same with or without a key
      const parsed = botAccessInviteRequestSchema.safeParse(body);
      if (!parsed.success) {
        throw new ValidationError(formatZodIssues(parsed.error));
      }
      const created = createServerInviteRequest(
        db,
        parsed.data,
        serviceOptions,
      );
      return c.json(toBotAccessCreated(created), 201);
    }
    if (caller) {
      const parsed = botAccessScopeEditRequestSchema.safeParse(body);
      if (!parsed.success) {
        throw new ValidationError(formatZodIssues(parsed.error));
      }
      const created = createBotAccessScopeEditRequest(
        db,
        caller,
        parsed.data,
        serviceOptions,
      );
      c.set("approvedByInvite", created.status === "approved");
      return c.json(toBotAccessCreated(created), 201);
    }

    const parsed = botAccessSignupRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new ValidationError(formatZodIssues(parsed.error));
    }
    const created = createBotAccessSignupRequest(
      db,
      parsed.data,
      serviceOptions,
    );
    c.set("approvedByInvite", created.status === "approved");
    return c.json(toBotAccessCreated(created), 201);
  });

  router.openapi(pollAccessRequest, (c) => {
    const result = pollBotAccessRequest(
      db,
      c.req.valid("json"),
      serviceOptions,
    );
    return c.json(toBotAccessPoll(result), 200);
  });

  return router;
}
