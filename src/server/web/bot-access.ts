import { createRoute, z } from "@hono/zod-openapi";
import { createMiddleware } from "hono/factory";
import {
  botAccessApproveSchema,
  botAccessOwnerRequestSchema,
  errorSchema,
} from "../../shared/schemas.js";
import { clientIpOf, handleNoStoreError, noStore } from "../api/bot-access.js";
import { errorResponse } from "../api/errors.js";
import { jsonBodiesOnly, jsonBody, jsonContent } from "../api/routes.js";
import { toBotAccessOwnerRequest } from "../api/serialize.js";
import type { Db } from "../db/client.js";
import {
  approveBotAccessRequest,
  createClockLimiter,
  denyBotAccessRequest,
  getBotAccessRequestForOwner,
} from "../service/bot-access.js";
import { RateLimitedError, ValidationError } from "../service/errors.js";
import { createWebRouter, type WebEnv } from "./env.js";

const APPROVE_FAIL_MAX = 10;
const APPROVE_FAIL_WINDOW_MS = 10 * 60_000;

const requestParam = z.object({ id: z.string().min(1) });

const requireOwner403 = createMiddleware<WebEnv>(async (c, next) => {
  if (c.var.member.kind !== "owner") {
    return errorResponse(
      c,
      403,
      "forbidden",
      "only the owner may view or decide bot access requests",
    );
  }
  return next();
});

const getAccessRequest = createRoute({
  method: "get",
  path: "/bot-access/requests/{id}",
  request: { params: requestParam },
  responses: {
    200: jsonContent(
      botAccessOwnerRequestSchema,
      "Bot access request details for owner review",
    ),
    403: jsonContent(
      errorSchema,
      "Only the owner may inspect bot access requests",
    ),
    404: jsonContent(errorSchema, "No such bot access request"),
  },
});

const approveAccessRequest = createRoute({
  method: "post",
  path: "/bot-access/requests/{id}/approve",
  request: { params: requestParam, body: jsonBody(botAccessApproveSchema) },
  responses: {
    200: jsonContent(
      botAccessOwnerRequestSchema,
      "Updated bot access request in approved state",
    ),
    403: jsonContent(
      errorSchema,
      "Only the owner may approve bot access requests",
    ),
    404: jsonContent(errorSchema, "No such bot access request"),
    409: jsonContent(
      errorSchema,
      "Request was already decided, the bot name/label collides, or the key was revoked",
    ),
    410: jsonContent(errorSchema, "Request has expired"),
    422: jsonContent(errorSchema, "Invalid userCode or invalid scope"),
    429: jsonContent(errorSchema, "Too many wrong verification code attempts"),
  },
});

const denyAccessRequest = createRoute({
  method: "post",
  path: "/bot-access/requests/{id}/deny",
  request: { params: requestParam },
  responses: {
    200: jsonContent(
      botAccessOwnerRequestSchema,
      "Updated bot access request in denied state",
    ),
    403: jsonContent(
      errorSchema,
      "Only the owner may deny bot access requests",
    ),
    404: jsonContent(errorSchema, "No such bot access request"),
    409: jsonContent(errorSchema, "Request was already decided"),
    410: jsonContent(errorSchema, "Request has expired"),
  },
});

export function botAccessWebRoutes(db: Db, now: () => number = Date.now) {
  const router = createWebRouter();
  router.onError(handleNoStoreError);
  router.use("/bot-access/*", noStore);
  router.use("/bot-access/*", requireOwner403);
  router.use("/bot-access/*", jsonBodiesOnly);

  const failLimiter = createClockLimiter({
    max: APPROVE_FAIL_MAX,
    windowMs: APPROVE_FAIL_WINDOW_MS,
    now,
  });
  const serviceOptions = { now: () => new Date(now()) };

  router.openapi(getAccessRequest, (c) => {
    const { id } = c.req.valid("param");
    const view = getBotAccessRequestForOwner(db, id, serviceOptions);
    return c.json(toBotAccessOwnerRequest(view), 200);
  });

  router.openapi(approveAccessRequest, (c) => {
    const { id } = c.req.valid("param");
    const key = `${c.var.member.actor.id}:${clientIpOf(c)}`;
    const wait = failLimiter.wait(key);
    if (wait > 0) {
      throw new RateLimitedError(
        `too many invalid verification code attempts: wait ${wait} seconds`,
        wait,
      );
    }

    const body = c.req.valid("json");
    try {
      const view = approveBotAccessRequest(
        db,
        {
          id,
          ownerActorId: c.var.member.actor.id,
          userCode: body.userCode,
          name: body.name,
          scope: body.scope,
        },
        serviceOptions,
      );
      return c.json(toBotAccessOwnerRequest(view), 200);
    } catch (err) {
      if (err instanceof ValidationError && err.code === "invalid_user_code") {
        failLimiter.take(key);
      }
      throw err;
    }
  });

  router.openapi(denyAccessRequest, (c) => {
    const { id } = c.req.valid("param");
    const view = denyBotAccessRequest(
      db,
      { id, ownerActorId: c.var.member.actor.id },
      serviceOptions,
    );
    return c.json(toBotAccessOwnerRequest(view), 200);
  });

  return router;
}
