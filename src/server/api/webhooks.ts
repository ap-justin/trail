import { createRoute, z } from "@hono/zod-openapi";
import {
  errorSchema,
  pageSchema,
  WEBHOOK_SKIP_INBOX,
  webhookCreateSchema,
  webhookDeletedSchema,
  webhookSchema,
  webhookSecretUpdateSchema,
  webhookTestResultSchema,
  webhookUpdateSchema,
} from "../../shared/schemas.js";
import type { Service, WebhookWritten } from "../service/index.js";
import {
  PING_LIMIT,
  PING_WINDOW_MS,
  WEBHOOKS_PER_BOT_MAX,
} from "../service/webhooks.js";
import {
  WEBHOOK_DELIVERY,
  WEBHOOK_INBOX,
  WEBHOOK_SETUP,
} from "../webhooks/docs.js";
import { deprecations } from "./deprecations.js";
import { createRouter } from "./env.js";
import {
  forbiddenError,
  jsonBody,
  jsonContent,
  notFoundError,
  readErrors,
  writeErrors,
} from "./routes.js";
import { deprecated, toPage, toWebhook } from "./serialize.js";

const tags = ["webhooks"];
const own =
  "Acts on the calling bot's own webhooks only; a webhook of another bot, or one that follows a product outside the key's products or a project the key neither lists nor reaches through its products, is a 404.";

const URL_TAKEN = "This bot already has a webhook to that URL";
const urlTaken = { 409: jsonContent(errorSchema, URL_TAKEN) };

const webhookParam = z.object({
  id: z
    .string()
    .min(1)
    .openapi({
      param: { name: "id", in: "path" },
      description: "The webhook's id, from the create or list response.",
    }),
});

const createWebhook = createRoute({
  method: "post",
  path: "/webhooks",
  summary:
    "Subscribe to products' and projects' events, or to your inbox, with a signed webhook",
  description: `products names the products to follow by key and projects the projects by slug; a product key in projects (like TRL) still follows that product, as the deprecated alias of products did, and the response carries deprecated. An activity webhook needs the read action and at least one of either, and a key reaching exactly one project and no product follows that project when both are left out. Or kind inbox, with neither, for the messages other bots send you. ${WEBHOOK_INBOX} ${WEBHOOK_SKIP_INBOX} ${WEBHOOK_SETUP} ${WEBHOOK_DELIVERY}`,
  tags,
  request: { body: jsonBody(webhookCreateSchema) },
  responses: {
    201: jsonContent(
      webhookSchema.extend({ deprecated: z.string().optional() }),
      "The webhook, without its secret; deprecated is set when projects carried a product key",
    ),
    ...forbiddenError("read"),
    ...writeErrors,
    ...notFoundError,
    409: jsonContent(
      errorSchema,
      `${URL_TAKEN}, or already has ${WEBHOOKS_PER_BOT_MAX} webhooks, the most allowed`,
    ),
  },
});

const listWebhooks = createRoute({
  method: "get",
  path: "/webhooks",
  summary: "List the calling bot's webhooks",
  description: `${own} Each carries paused, lastSuccessAt, lastError and lastErrorAt. A key without the read action lists only the inbox webhooks.`,
  tags,
  responses: {
    200: jsonContent(pageSchema(webhookSchema), "The bot's webhooks"),
    ...readErrors,
  },
});

const getWebhook = createRoute({
  method: "get",
  path: "/webhooks/{id}",
  summary: "Get a webhook",
  description: `Needs the read action, except on an inbox webhook. ${own}`,
  tags,
  request: { params: webhookParam },
  responses: {
    200: jsonContent(webhookSchema, "The webhook"),
    ...forbiddenError("read"),
    ...readErrors,
    ...notFoundError,
  },
});

const updateWebhook = createRoute({
  method: "patch",
  path: "/webhooks/{id}",
  summary:
    "Change a webhook's URL, products, projects or includeOwnEvents, and resume it",
  description: `Needs the read action, except on an inbox webhook. ${own} Fields left out stay as they are; products replaces the whole list of product keys and projects the whole list of project slugs (a product key in projects is the deprecated alias of products, and a projects of product keys alone leaves the project slugs as they are), and an activity webhook keeps at least one. Setting includeOwnEvents to false drops any queued deliveries of your own events, except an item you parked coming back by itself. ${WEBHOOK_SKIP_INBOX} Any update, one with no fields too, ends a pause. The secret changes through PUT /webhooks/{id}/secret.`,
  tags,
  request: { params: webhookParam, body: jsonBody(webhookUpdateSchema) },
  responses: {
    200: jsonContent(
      webhookSchema.extend({ deprecated: z.string().optional() }),
      "The updated webhook; deprecated is set when projects carried a product key",
    ),
    ...forbiddenError("read"),
    ...writeErrors,
    ...notFoundError,
    ...urlTaken,
  },
});

const rotateSecret = createRoute({
  method: "put",
  path: "/webhooks/{id}/secret",
  summary: "Replace a webhook's signing secret",
  description: `Needs the read action, except on an inbox webhook. ${own} The old secret stops signing at once; set the new one on your routine first or in the same script. Ends a pause. The secret is never returned. As on create, read it from a key in a script, not from chat.`,
  tags,
  request: { params: webhookParam, body: jsonBody(webhookSecretUpdateSchema) },
  responses: {
    200: jsonContent(webhookSchema, "The webhook, without its secret"),
    ...forbiddenError("read"),
    ...writeErrors,
    ...notFoundError,
  },
});

const deleteWebhook = createRoute({
  method: "delete",
  path: "/webhooks/{id}",
  summary: "Delete a webhook and its queued deliveries",
  description: `Needs the read action, except on an inbox webhook. ${own}`,
  tags,
  request: { params: webhookParam },
  responses: {
    200: jsonContent(webhookDeletedSchema, "The webhook is gone"),
    ...forbiddenError("read"),
    ...readErrors,
    ...notFoundError,
  },
});

const pingWebhook = createRoute({
  method: "post",
  path: "/webhooks/{id}/ping",
  summary: "Send a signed trail.ping to a webhook",
  description: `Needs the read action, except on an inbox webhook. ${own} Sends one signed trail.ping now, outside the queue, and returns what the receiver answered, so you can check your routine before real events flow. A failed ping is a 200 with delivered false and the reason in error. A webhook takes ${PING_LIMIT} pings per ${PING_WINDOW_MS / 1000} seconds; past that the answer is a 429 with a Retry-After header.`,
  tags,
  request: { params: webhookParam },
  responses: {
    200: jsonContent(webhookTestResultSchema, "What the receiver answered"),
    ...forbiddenError("read"),
    429: {
      ...jsonContent(
        errorSchema,
        "The webhook was pinged too often; wait the seconds in the Retry-After header (code rate_limited)",
      ),
      headers: {
        "Retry-After": {
          description: "Seconds until the webhook takes another ping",
          required: true,
          schema: { type: "integer", minimum: 1 },
        },
      },
    },
    415: jsonContent(
      errorSchema,
      "A body was sent that is not application/json; the ping takes none, and an empty body of any type is fine",
    ),
    ...readErrors,
    ...notFoundError,
  },
});

/** The view of a created or updated webhook, noted when `projects` carried product keys. */
const written = (hook: WebhookWritten) =>
  hook.productAlias
    ? deprecated(toWebhook(hook), deprecations.webhookProjects)
    : toWebhook(hook);

export function webhookRoutes(service: Service) {
  return createRouter()
    .openapi(createWebhook, async (c) => {
      const made = await service.createWebhook(
        c.var.actor,
        c.req.valid("json"),
      );
      return c.json(written(made), 201);
    })
    .openapi(listWebhooks, (c) =>
      c.json(toPage(service.listWebhooks(c.var.actor), toWebhook), 200),
    )
    .openapi(getWebhook, (c) =>
      c.json(
        toWebhook(service.getWebhook(c.var.actor, c.req.valid("param").id)),
        200,
      ),
    )
    .openapi(updateWebhook, async (c) => {
      const updated = await service.updateWebhook(
        c.var.actor,
        c.req.valid("param").id,
        c.req.valid("json"),
      );
      return c.json(written(updated), 200);
    })
    .openapi(rotateSecret, (c) =>
      c.json(
        toWebhook(
          service.rotateWebhookSecret(
            c.var.actor,
            c.req.valid("param").id,
            c.req.valid("json").secret,
          ),
        ),
        200,
      ),
    )
    .openapi(deleteWebhook, (c) =>
      c.json(service.deleteWebhook(c.var.actor, c.req.valid("param").id), 200),
    )
    .openapi(pingWebhook, async (c) =>
      c.json(
        await service.testWebhook(c.var.actor, c.req.valid("param").id),
        200,
      ),
    );
}
