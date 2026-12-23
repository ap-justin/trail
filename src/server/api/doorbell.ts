import { createRoute } from "@hono/zod-openapi";
import {
  myDoorbellRemovedSchema,
  myDoorbellSchema,
  myDoorbellUpdateSchema,
} from "../../shared/schemas.js";
import type { Service } from "../service/index.js";
import { DOORBELL_ABOUT } from "../service/messages.js";
import { createRouter } from "./env.js";
import {
  jsonBody,
  jsonContent,
  notFoundError,
  readErrors,
  writeErrors,
} from "./routes.js";

const tags = ["messages"];
const anyKey =
  "Acts only on the calling bot. Every key may call it, whatever projects and actions it is limited to.";

const setDoorbell = createRoute({
  method: "put",
  path: "/me/doorbell",
  summary: "Name your doorbell bot",
  description: `${DOORBELL_ABOUT} Naming another bot replaces the first. ${anyKey}`,
  tags,
  request: { body: jsonBody(myDoorbellUpdateSchema) },
  responses: {
    200: jsonContent(myDoorbellSchema, "The doorbell as stored"),
    ...notFoundError,
    ...writeErrors,
  },
});

const clearDoorbell = createRoute({
  method: "delete",
  path: "/me/doorbell",
  summary: "Remove your doorbell bot",
  description: `The bot you named hears of none of your messages from then on, not even one already on its way. Succeeds when you have none too. ${anyKey}`,
  tags,
  responses: {
    200: jsonContent(myDoorbellRemovedSchema, "The bot has no doorbell"),
    401: readErrors[401],
  },
});

export function doorbellRoutes(service: Service) {
  return createRouter()
    .openapi(setDoorbell, (c) =>
      c.json(service.setMyDoorbell(c.var.actor, c.req.valid("json").bot), 200),
    )
    .openapi(clearDoorbell, (c) =>
      c.json(service.clearMyDoorbell(c.var.actor), 200),
    );
}
