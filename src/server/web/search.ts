import { createRoute } from "@hono/zod-openapi";
import { and, asc, desc, eq, inArray, or } from "drizzle-orm";
import { searchQuerySchema, searchSchema } from "../../shared/schemas.js";
import { jsonContent } from "../api/routes.js";
import type { Db } from "../db/client.js";
import { issue, product, productKeyAlias, project } from "../db/schema.js";
import { waitingOnIs } from "../service/index.js";
import {
  contains,
  exactRank,
  itemKey,
  itemMatches,
} from "../service/item-search.js";
import { amongProducts } from "../service/visible.js";
import { createWebRouter } from "./env.js";
import { projectIdsAmong, visibleIds } from "./visible.js";

const SEARCH_LIMIT = 20;

const search = createRoute({
  method: "get",
  path: "/search",
  request: { query: searchQuerySchema },
  responses: {
    200: jsonContent(
      searchSchema,
      `Up to ${SEARCH_LIMIT} each of visible items (newest first), products (A to Z by key) and projects (A to Z by name)`,
    ),
  },
});

export function searchRoutes(db: Db) {
  return createWebRouter().openapi(search, (c) => {
    const { q, waitingOn } = c.req.valid("query");
    const ids = visibleIds(c.var.member);
    const items = db
      .select({
        key: itemKey,
        sourceKey: issue.sourceKey,
        title: issue.title,
        type: issue.type,
        status: issue.status,
        productKey: product.key,
        productName: product.name,
        waitingOn: issue.waitingOn,
        ask: issue.ask,
        waitingSince: issue.waitingSince,
        choices: issue.choices,
        parkedUntil: issue.parkedUntil,
      })
      .from(issue)
      .innerJoin(product, eq(product.id, issue.productId))
      .where(
        and(
          amongProducts(issue.productId, ids),
          waitingOn === undefined ? undefined : waitingOnIs(waitingOn),
          itemMatches(q),
        ),
      )
      .orderBy(exactRank(q), desc(issue.createdAt), desc(issue.id))
      .limit(SEARCH_LIMIT)
      .all();
    const products = db
      .select({ key: product.key, name: product.name })
      .from(product)
      .where(
        and(
          amongProducts(product.id, ids),
          or(
            contains(product.key, q),
            contains(product.name, q),
            inArray(
              product.id,
              db
                .select({ id: productKeyAlias.productId })
                .from(productKeyAlias)
                .where(contains(productKeyAlias.key, q)),
            ),
          ),
        ),
      )
      .orderBy(asc(product.key))
      .limit(SEARCH_LIMIT)
      .all();
    const projects = db
      .select({ slug: project.slug, name: project.name })
      .from(project)
      .where(
        and(
          inArray(project.id, projectIdsAmong(db, ids)),
          or(contains(project.slug, q), contains(project.name, q)),
        ),
      )
      .orderBy(asc(project.name), asc(project.slug))
      .limit(SEARCH_LIMIT)
      .all();
    return c.json(
      {
        items: items.map(
          ({
            productKey,
            productName,
            waitingSince,
            parkedUntil,
            ...rest
          }) => ({
            ...rest,
            product: { key: productKey, name: productName },
            waitingSince: waitingSince?.toISOString() ?? null,
            parkedUntil: parkedUntil?.toISOString() ?? null,
          }),
        ),
        products,
        projects,
      },
      200,
    );
  });
}
