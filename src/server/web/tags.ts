import { createRoute, z } from "@hono/zod-openapi";
import { and, desc, eq, exists, inArray, ne, or, sql } from "drizzle-orm";
import {
  errorSchema,
  webTagBotsSchema,
  webTagItemsQuerySchema,
  webTagItemsSchema,
} from "../../shared/schemas.js";
import { jsonContent } from "../api/routes.js";
import type { Db } from "../db/client.js";
import {
  activityEvent,
  actor,
  comment,
  issue,
  product,
  productKeyAlias,
} from "../db/schema.js";
import {
  allowedActions,
  compareNames,
  liveScopes,
} from "../service/bot-reach.js";
import {
  exactRank,
  itemKey,
  keyStarts,
  titleWordStarts,
} from "../service/item-search.js";
import type { KeyScope } from "../service/keys.js";
import { productIdsByKey } from "../service/product-keys.js";
import {
  amongProducts,
  itemsReached,
  reachOfScope,
} from "../service/visible.js";
import { createWebRouter, type Member } from "./env.js";
import { visibleItem } from "./items.js";
import { selectWebActors, toWebActor, visibleIds } from "./visible.js";

type IssueRow = typeof issue.$inferSelect;

const ITEMS_MAX = 8;
/** Under the bots a bare @ lists first. */
const LATEST_ITEMS_MAX = 4;

const params = z.object({ key: z.string().min(1).max(200) });

const tagBots = createRoute({
  method: "get",
  path: "/items/{key}/tags/bots",
  request: { params },
  responses: {
    200: jsonContent(
      webTagBotsSchema,
      "The bots the @ list offers on the item, and the product keys an item's key can start with",
    ),
    404: jsonContent(errorSchema, "No such item"),
  },
});

const tagItems = createRoute({
  method: "get",
  path: "/items/{key}/tags/items",
  request: { params, query: webTagItemsQuerySchema },
  responses: {
    200: jsonContent(
      webTagItemsSchema,
      `Up to ${ITEMS_MAX} visible items for what was typed, never the item itself: for a product's key, or a key and digits, those whose keys start with it, the exact one first; for other text those with a word in the title starting with it; the ${LATEST_ITEMS_MAX} latest for none`,
    ),
    404: jsonContent(errorSchema, "No such item"),
  },
});

/** Whether these live keys of one bot can both read the item and comment on it. */
function canComment(db: Db, target: IssueRow, scopes: KeyScope[]): boolean {
  const reaching = scopes.filter(
    (scope) =>
      db
        .select({ id: issue.id })
        .from(issue)
        .where(
          and(
            eq(issue.id, target.id),
            itemsReached(
              db,
              reachOfScope(scope, true),
              issue.id,
              issue.productId,
            ),
          ),
        )
        .get() !== undefined,
  );
  const allowed = allowedActions(reaching);
  return allowed.includes("read") && allowed.includes("comments");
}

/** An actor a person who sees this product finds named in it: its owner, the assignee of an item or who acted in it. */
const namedIn = (db: Db, productId: string) =>
  // per actor, so an index on each one's own rows answers it without walking the product's history
  or(
    exists(
      db
        .select({ one: sql`1` })
        .from(product)
        .where(and(eq(product.id, productId), eq(product.ownerId, actor.id))),
    ),
    exists(
      db
        .select({ one: sql`1` })
        .from(issue)
        .where(
          and(eq(issue.assigneeId, actor.id), eq(issue.productId, productId)),
        ),
    ),
    exists(
      db
        .select({ one: sql`1` })
        .from(activityEvent)
        .where(
          and(
            eq(activityEvent.actorId, actor.id),
            eq(activityEvent.productId, productId),
          ),
        ),
    ),
  );

/** Who acted on the item or commented on it, by id, with how late in the log they last did. */
const lastActs = (db: Db, itemId: string): Map<string, number> =>
  new Map(
    db
      .select({
        id: activityEvent.actorId,
        seq: sql<number>`max(${activityEvent.seq})`,
      })
      .from(activityEvent)
      .where(
        or(
          eq(activityEvent.subjectId, itemId),
          inArray(
            activityEvent.subjectId,
            db
              .select({ id: comment.id })
              .from(comment)
              .where(eq(comment.issueId, itemId)),
          ),
        ),
      )
      .groupBy(activityEvent.actorId)
      .all()
      .map(({ id, seq }) => [id, seq]),
  );

/** The bots that can read and comment on the item, of those the viewer may see, in the order a bare @ lists them. */
function botsFor(db: Db, member: Member, target: IssueRow) {
  const ids = [...liveScopes(db)].flatMap(([id, scopes]) =>
    canComment(db, target, scopes) ? id : [],
  );
  const acted = lastActs(db, target.id);
  const rank = (id: string) =>
    id === target.assigneeId ? Number.MAX_SAFE_INTEGER : (acted.get(id) ?? -1);
  return selectWebActors(db)
    .where(
      and(
        eq(actor.kind, "bot"),
        inArray(actor.id, ids),
        member.kind === "owner" ? undefined : namedIn(db, target.productId),
      ),
    )
    .all()
    .map(toWebActor)
    .sort((a, b) => rank(b.id) - rank(a.id) || compareNames(a.name, b.name));
}

/** The keys that start the key of an item the viewer sees. */
function productKeysOf(db: Db, member: Member): string[] {
  const former = db
    .select({ key: productKeyAlias.key })
    .from(productKeyAlias)
    .where(amongProducts(productKeyAlias.productId, visibleIds(member)))
    .all();
  return [...member.products, ...former].map(({ key }) => key);
}

function itemsFor(db: Db, member: Member, target: IssueRow, q: string) {
  const ids = visibleIds(member);
  const [, prefix, digits] = /^([a-z0-9]{2,10})(-\d*)?$/i.exec(q) ?? [];
  const productId =
    prefix && productIdsByKey(db, [prefix]).get(prefix.toUpperCase());
  const byKey = productId !== undefined && ids.includes(productId as string);
  const thisProductFirst = desc(sql`${issue.productId} = ${target.productId}`);
  return db
    .select({
      key: itemKey,
      title: issue.title,
      type: issue.type,
      status: issue.status,
    })
    .from(issue)
    .where(
      and(
        amongProducts(issue.productId, ids),
        ne(issue.id, target.id),
        q === ""
          ? undefined
          : byKey
            ? keyStarts(q)
            : // a source key's prefix names no product
              or(titleWordStarts(q), digits ? keyStarts(q) : undefined),
      ),
    )
    .orderBy(
      ...(q === "" ? [] : [exactRank(q)]),
      ...(byKey ? [] : [thisProductFirst]),
      desc(issue.updatedAt),
      desc(issue.id),
    )
    .limit(q === "" ? LATEST_ITEMS_MAX : ITEMS_MAX)
    .all();
}

/** What the @ of a comment or an answer on an item lists, for a person who sees the item. */
export function tagRoutes(db: Db) {
  return createWebRouter()
    .openapi(tagBots, (c) => {
      const member = c.var.member;
      const { row } = visibleItem(db, member, c.req.valid("param").key);
      return c.json(
        {
          bots: botsFor(db, member, row),
          productKeys: productKeysOf(db, member),
        },
        200,
      );
    })
    .openapi(tagItems, (c) => {
      const member = c.var.member;
      const { row } = visibleItem(db, member, c.req.valid("param").key);
      const { q } = c.req.valid("query");
      return c.json({ items: itemsFor(db, member, row, q) }, 200);
    });
}
