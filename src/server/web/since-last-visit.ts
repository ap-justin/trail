import { createRoute } from "@hono/zod-openapi";
import { and, desc, eq, gt, inArray, lt, lte, max, sql } from "drizzle-orm";
import {
  WEB_SINCE_LAST_VISIT_MAX,
  type WebSinceLastVisitView,
  webMarkSeenSchema,
  webSinceLastVisitSchema,
} from "../../shared/schemas.js";
import { jsonBody, jsonContent } from "../api/routes.js";
import type { Db } from "../db/client.js";
import { activityEvent, activitySeen, issue, product } from "../db/schema.js";
import { amongProducts } from "../service/visible.js";
import { createWebRouter, type Member } from "./env.js";
import { newestSeq } from "./events.js";
import { visibleEvents, visibleIds } from "./visible.js";

const sinceLastVisit = createRoute({
  method: "get",
  path: "/since-last-visit",
  responses: {
    200: jsonContent(
      webSinceLastVisitSchema,
      "What was finished and started in visible products since the signed-in person last marked the activity seen. Their first read marks all of it seen, so it holds nothing",
    ),
  },
});

const markSeen = createRoute({
  method: "post",
  path: "/since-last-visit",
  request: { body: jsonBody(webMarkSeenSchema) },
  responses: {
    200: jsonContent(
      webSinceLastVisitSchema,
      "The activity up to seq is seen, and this is what came after it. A seq behind the one already seen changes nothing",
    ),
  },
});

/** The items whose latest move, after `seen`, was to done or in progress, latest first, before it runs. */
function movedSinceQuery(db: Db, member: Member, seen: number) {
  const moved = db
    .select({
      seq: max(activityEvent.seq).as("moved_seq"),
      status: issue.status,
      number: issue.number,
      title: issue.title,
      productId: issue.productId,
      // over the whole match, before the cap
      rank: sql<number>`row_number() over (partition by ${issue.status} order by max(${activityEvent.seq}) desc)`.as(
        "move_rank",
      ),
      ofStatus: sql<number>`count(*) over (partition by ${issue.status})`.as(
        "of_status",
      ),
      total:
        sql<number>`count(*) over (partition by ${issue.status}, ${issue.productId})`.as(
          "of_product",
        ),
    })
    .from(activityEvent)
    .innerJoin(issue, eq(issue.id, activityEvent.subjectId))
    .where(
      and(
        gt(activityEvent.seq, seen),
        // only an import creates an item done or in progress, and it writes no event per item
        eq(activityEvent.action, "issue.updated"),
        // where the item stands now, not where it passed through
        inArray(issue.status, ["done", "in_progress"]),
        sql`${activityEvent.payload} ->> '$.status.to' = ${issue.status}`,
        amongProducts(issue.productId, visibleIds(member)),
      ),
    )
    .groupBy(issue.id)
    .as("moved");
  return db
    .select({
      status: moved.status,
      key: sql<string>`${product.key} || '-' || ${moved.number}`,
      title: moved.title,
      productKey: product.key,
      productName: product.name,
      ofStatus: moved.ofStatus,
      total: moved.total,
    })
    .from(moved)
    .innerJoin(product, eq(product.id, moved.productId))
    .where(lte(moved.rank, WEB_SINCE_LAST_VISIT_MAX))
    .orderBy(desc(moved.seq));
}

function sinceLastVisitView(db: Db, member: Member): WebSinceLastVisitView {
  // before the rows: an event after it is read again rather than marked seen unread
  const seq = newestSeq(db);
  const marker =
    db
      .select()
      .from(activitySeen)
      .where(eq(activitySeen.actorId, member.actor.id))
      .get() ??
    db
      .insert(activitySeen)
      .values({ actorId: member.actor.id, seq, seenAt: new Date() })
      .returning()
      .get();
  const rows = movedSinceQuery(db, member, marker.seq).all();
  const newestSeen = db
    .select({ createdAt: activityEvent.createdAt })
    .from(activityEvent)
    .where(
      and(
        lte(activityEvent.seq, marker.seq),
        // a hidden product's event would tell when something happened there
        visibleEvents(db, visibleIds(member)),
      ),
    )
    .orderBy(desc(activityEvent.seq))
    .limit(1)
    .get();
  const groupsOf = (status: "done" | "in_progress") => {
    const groups: WebSinceLastVisitView["groups"] = [];
    for (const row of rows.filter((r) => r.status === status)) {
      let group = groups.find((g) => g.product.key === row.productKey);
      if (!group) {
        group = {
          status,
          product: { key: row.productKey, name: row.productName },
          total: row.total,
          items: [],
        };
        groups.push(group);
      }
      group.items.push({ key: row.key, title: row.title });
    }
    return groups;
  };
  const totalOf = (status: "done" | "in_progress") =>
    rows.find((r) => r.status === status)?.ofStatus ?? 0;
  return {
    seenAt: marker.seenAt.toISOString(),
    askedAfter: newestSeen?.createdAt.toISOString() ?? null,
    seq,
    finished: totalOf("done"),
    started: totalOf("in_progress"),
    groups: [...groupsOf("done"), ...groupsOf("in_progress")],
  };
}

export function sinceLastVisitRoutes(db: Db) {
  return createWebRouter()
    .openapi(sinceLastVisit, (c) =>
      c.json(sinceLastVisitView(db, c.var.member), 200),
    )
    .openapi(markSeen, (c) => {
      const seen = {
        // never past the log's end, where events yet to come would count as seen
        seq: Math.min(c.req.valid("json").seq, newestSeq(db)),
        seenAt: new Date(),
      };
      db.insert(activitySeen)
        .values({ actorId: c.var.member.actor.id, ...seen })
        .onConflictDoUpdate({
          target: activitySeen.actorId,
          set: seen,
          setWhere: lt(activitySeen.seq, seen.seq),
        })
        .run();
      return c.json(sinceLastVisitView(db, c.var.member), 200);
    });
}
