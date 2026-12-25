import { createRoute } from "@hono/zod-openapi";
import {
  decisionCreateSchema,
  errorSchema,
  issueSchema,
} from "../../shared/schemas.js";
import type { Service } from "../service/index.js";
import { createRouter } from "./env.js";
import {
  forbiddenError,
  idempotencyHeaders,
  jsonBody,
  jsonContent,
  notFoundError,
  VIA_PROJECT_FILING,
  writeErrors,
} from "./routes.js";
import { toIssue } from "./serialize.js";

/** What a decision is and when it is refused: record_decision and POST /decisions both say it. */
export const DECISION =
  "A decision is a note that also says who decided and when: decision is what was decided, reason is why. When a person decides in a comment, an answer to your question included, send its id as comment and the call needs only decision and reason beside it. When current notes in the product look similar, nothing is saved and the refusal lists the nearest: send the call again with replaces, the keys of those this one takes the place of, and with separate true when any of the others still holds. A replaced note is archived, stays readable and names the decision as replacedBy; a search for its words returns the decision instead. Only the replaced note's author and its product's own bot may replace it. Anyone who may edit the note undoes that with update_item status current.";

const recordDecision = createRoute({
  method: "post",
  path: "/decisions",
  summary: "Record a decision: what, why, who, when and what it replaces",
  description: `Needs the issues and read actions on a key that reaches the product. ${DECISION}`,
  tags: ["items"],
  request: {
    headers: idempotencyHeaders,
    body: jsonBody(decisionCreateSchema),
  },
  responses: {
    201: jsonContent(issueSchema, "The decision, as a note"),
    ...forbiddenError("issues", {
      owner:
        "replaces names a note the key's bot didn't write, in a product it doesn't own: the message names who edits it",
      scope: VIA_PROJECT_FILING,
    }),
    ...writeErrors,
    ...notFoundError,
    409: jsonContent(
      errorSchema,
      "Current notes look similar: the message lists the nearest",
    ),
  },
});

export const decisionRoutes = (service: Service) =>
  createRouter().openapi(recordDecision, (c) => {
    const { decided_by, decided_at, ...input } = c.req.valid("json");
    const created = service.recordDecision(
      c.var.actor,
      { ...input, decidedBy: decided_by, decidedAt: decided_at },
      { idempotencyKey: c.req.valid("header")["idempotency-key"] },
    );
    return c.json(toIssue(created), 201);
  });
