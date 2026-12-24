import { createRoute } from "@hono/zod-openapi";
import { createdPlanSchema, planCreateSchema } from "../../shared/schemas.js";
import { PLAN_STEPS_MAX, type Service } from "../service/index.js";
import { createRouter } from "./env.js";
import {
  forbiddenError,
  idempotencyHeaders,
  jsonBody,
  jsonContent,
  notFoundError,
  OWNER_ONLY,
  writeErrors,
} from "./routes.js";
import { toCreatedPlan } from "./serialize.js";

const tags = ["items"];

/** What a plan is and how it refuses: add_plan and POST /plans both say it. */
export const PLAN = `A plan creates 1 to ${PLAN_STEPS_MAX} todos in one call: every one of them or, when any step is refused, none. Each step has a ref, a short name of its own in the plan, and dependsOn takes refs of other steps, before or after it, and keys of items that exist. Items are numbered in the order sent. Each step follows the rules of a single todo: only the product's own bot adds them (any bot, when the product has no owner), and a step without assignee goes to the product's owner, or to you when it has none. With project, every step joins that project in order. A refusal over one step names its ref and the reason; a field of the wrong shape is named by its step's place in steps, counted from 0.`;

const createPlan = createRoute({
  method: "post",
  path: "/plans",
  summary: `Create a plan: up to ${PLAN_STEPS_MAX} todos with their dependencies, or none`,
  description: `Needs the issues action on a key that reaches the product. ${PLAN} Without product the plan goes to the one product you own; with none or several, the 422 lists the products to pick from. One Idempotency-Key covers the whole plan.`,
  tags,
  request: {
    headers: idempotencyHeaders,
    body: jsonBody(planCreateSchema),
  },
  responses: {
    201: jsonContent(createdPlanSchema, "The created todos, in the order sent"),
    ...forbiddenError("issues", { owner: OWNER_ONLY }),
    ...writeErrors,
    ...notFoundError,
  },
});

export function planRoutes(service: Service) {
  return createRouter().openapi(createPlan, (c) =>
    c.json(
      toCreatedPlan(
        service.addPlan(c.var.actor, c.req.valid("json"), {
          idempotencyKey: c.req.valid("header")["idempotency-key"],
        }),
      ),
      201,
    ),
  );
}
