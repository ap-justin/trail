import { createRoute } from "@hono/zod-openapi";
import { and, asc, eq, notInArray, type SQL, sql } from "drizzle-orm";
import {
  WEB_WAITING_ON_YOU_MAX,
  type WebWaitingOnYouView,
  webWaitingOnYouSchema,
} from "../../shared/schemas.js";
import { jsonContent } from "../api/routes.js";
import type { Db } from "../db/client.js";
import { issue, product } from "../db/schema.js";
import { amongProducts } from "../service/visible.js";
import { createWebRouter, type Member } from "./env.js";
import { actorsById, visibleIds } from "./visible.js";

const waitingOnYou = createRoute({
  method: "get",
  path: "/waiting-on-you",
  responses: {
    200: jsonContent(
      webWaitingOnYouSchema,
      "The items not done or canceled in visible products waiting on the signed-in person, per product",
    ),
  },
});

/** The names an item may wait on the member by: display name, GitHub login, and the display name's first word. */
export function namesOf(member: Member): string[] {
  const display = member.actor.displayName.trim();
  const names = [display, member.login, display.split(/\s+/)[0]];
  return [...new Set(names.filter((n): n is string => !!n))];
}

/**
 * Items waiting on any of `names`, ignoring the case of A-Z: one IN term, the
 * form issue_waiting_on_idx serves, where an OR of `waitingOnIs` scans.
 */
const waitingOnAny = (names: string[]): SQL =>
  names.length === 0
    ? sql`0`
    : sql`${issue.waitingOn} collate nocase in ${names}`;

/** The home read's rows for `member`, longest waiting first, before it runs. */
export const waitingOnYouQuery = (db: Db, member: Member) =>
  db
    .select({
      key: sql<string>`${product.key} || '-' || ${issue.number}`,
      title: issue.title,
      type: issue.type,
      productKey: product.key,
      productName: product.name,
      waitingOn: issue.waitingOn,
      ask: issue.ask,
      waitingSince: issue.waitingSince,
      waitingSetBy: issue.waitingSetBy,
      choices: issue.choices,
      // over the whole match, before the limit
      total: sql<number>`count(*) over ()`,
    })
    .from(issue)
    .innerJoin(product, eq(product.id, issue.productId))
    .where(
      and(
        amongProducts(issue.productId, visibleIds(member)),
        waitingOnAny(namesOf(member)),
        // moving to done or canceled clears the wait, but no CHECK holds a write past the service to that
        notInArray(issue.status, ["done", "canceled"]),
      ),
    )
    .orderBy(asc(issue.waitingSince), asc(issue.id))
    .limit(WEB_WAITING_ON_YOU_MAX);

function waitingOnYouView(db: Db, member: Member): WebWaitingOnYouView {
  const rows = waitingOnYouQuery(db, member).all();
  const actorOf = actorsById(
    db,
    rows.map((r) => r.waitingSetBy),
  );
  const groups: WebWaitingOnYouView["groups"] = [];
  // rows run longest waiting first, so each group opens at its oldest row
  for (const row of rows) {
    const ref = { key: row.productKey, name: row.productName };
    let group = groups.find((g) => g.product.key === ref.key);
    if (!group) {
      group = { product: ref, items: [] };
      groups.push(group);
    }
    group.items.push({
      key: row.key,
      title: row.title,
      type: row.type,
      product: ref,
      waitingOn: row.waitingOn as string,
      ask: row.ask as string,
      waitingSince: (row.waitingSince as Date).toISOString(),
      waitingSetBy: actorOf(row.waitingSetBy as string),
      choices: row.choices,
    });
  }
  return { total: rows[0]?.total ?? 0, groups };
}

export function waitingOnRoutes(db: Db) {
  return createWebRouter().openapi(waitingOnYou, (c) =>
    c.json(waitingOnYouView(db, c.var.member), 200),
  );
}
