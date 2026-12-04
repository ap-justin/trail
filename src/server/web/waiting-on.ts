import { createRoute } from "@hono/zod-openapi";
import { and, asc, eq, or, type SQL, sql } from "drizzle-orm";
import {
  WEB_WAITING_ON_YOU_MAX,
  type WebWaitingOnYouView,
  webWaitingOnYouSchema,
} from "../../shared/schemas.js";
import { jsonContent } from "../api/routes.js";
import type { Db } from "../db/client.js";
import { issue, product } from "../db/schema.js";
import { waitingOnIs } from "../service/index.js";
import { amongProducts } from "../service/visible.js";
import { createWebRouter, type Member } from "./env.js";
import { actorsById, visibleIds } from "./visible.js";

const waitingOnYou = createRoute({
  method: "get",
  path: "/waiting-on-you",
  responses: {
    200: jsonContent(
      webWaitingOnYouSchema,
      "The open items in visible products waiting on the signed-in person, per product",
    ),
  },
});

/** The names an item may wait on the member by: display name, GitHub login, and the display name's first word. */
function namesOf(member: Member): string[] {
  const display = member.actor.displayName.trim();
  const names = [display, member.login, display.split(/\s+/)[0]];
  return [...new Set(names.filter((n): n is string => !!n))];
}

/** Items waiting on any of `names`, ignoring the case of A-Z. */
const waitingOnAny = (names: string[]): SQL | undefined =>
  // or() of nothing is undefined, which and() drops: every wait would match
  names.length === 0 ? sql`0` : or(...names.map(waitingOnIs));

function waitingOnYouView(db: Db, member: Member): WebWaitingOnYouView {
  const rows = db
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
      // over the whole match, before the limit
      total: sql<number>`count(*) over ()`,
    })
    .from(issue)
    .innerJoin(product, eq(product.id, issue.productId))
    .where(
      and(
        amongProducts(issue.productId, visibleIds(member)),
        // open items only, with no status filter: moving to done or canceled clears the wait, and a note never has one
        waitingOnAny(namesOf(member)),
      ),
    )
    .orderBy(asc(issue.waitingSince), asc(issue.id))
    .limit(WEB_WAITING_ON_YOU_MAX)
    .all();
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
    });
  }
  return { total: rows[0]?.total ?? 0, groups };
}

export function waitingOnRoutes(db: Db) {
  return createWebRouter().openapi(waitingOnYou, (c) =>
    c.json(waitingOnYouView(db, c.var.member), 200),
  );
}
