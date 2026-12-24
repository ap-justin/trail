import { createRoute, z } from "@hono/zod-openapi";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  lt,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import {
  errorSchema,
  pageQuerySchema,
  type WebProjectDetailView,
  type WebProjectView,
  webProjectDetailSchema,
  webProjectItemsQuerySchema,
  webProjectItemsSchema,
  webProjectPageSchema,
  webStatusUpdatePageSchema,
} from "../../shared/schemas.js";
import { jsonContent } from "../api/routes.js";
import type { Db } from "../db/client.js";
import {
  issue,
  product,
  project,
  projectItem,
  projectProduct,
  projectStatusUpdate,
} from "../db/schema.js";
import { NotFoundError, ValidationError } from "../service/errors.js";
import { page, pageLimit } from "../service/paging.js";
import { productIdsByKey } from "../service/product-keys.js";
import {
  progressItems,
  projectHistory,
  projectProgress,
} from "../service/progress.js";
import { projectWorkflow } from "../service/workflow.js";
import { createWebRouter, type Member } from "./env.js";
import {
  itemCounts,
  itemFilters,
  itemRows,
  waitingOnOptions,
} from "./items.js";
import { projectSummaries, toStatusUpdates } from "./summaries.js";
import {
  actorsById,
  projectIdsAmong,
  visibleIds,
  visibleProject,
} from "./visible.js";

const slugParam = z.object({ slug: z.string().min(1).max(100) });

const notFound = { 404: jsonContent(errorSchema, "No such project") };

const listProjects = createRoute({
  method: "get",
  path: "/projects",
  request: { query: pageQuerySchema },
  responses: {
    200: jsonContent(
      webProjectPageSchema,
      "The projects drawing from a product the viewer sees, newest first",
    ),
  },
});

const getProject = createRoute({
  method: "get",
  path: "/projects/{slug}",
  request: { params: slugParam },
  responses: {
    200: jsonContent(webProjectDetailSchema, "The project"),
    ...notFound,
  },
});

const listItems = createRoute({
  method: "get",
  path: "/projects/{slug}/items",
  request: { params: slugParam, query: webProjectItemsQuerySchema },
  responses: {
    200: jsonContent(
      webProjectItemsSchema,
      "The project's items of visible products, grouped by product",
    ),
    ...notFound,
    422: jsonContent(
      errorSchema,
      "A cursor this list didn't issue, or one issued under other filters",
    ),
  },
});

const listStatusUpdates = createRoute({
  method: "get",
  path: "/projects/{slug}/status-updates",
  request: { params: slugParam, query: pageQuerySchema },
  responses: {
    200: jsonContent(webStatusUpdatePageSchema, "Status updates, newest first"),
    ...notFound,
  },
});

/** The project's workflow over the items the viewer sees, its assignees as the web shows them. */
function workflowView(
  db: Db,
  member: Member,
  projectId: string,
): WebProjectDetailView["workflow"] {
  const { counts, steps } = projectWorkflow(
    db,
    projectId,
    inArray(issue.productId, visibleIds(member)),
  );
  const actorOf = actorsById(
    db,
    steps.map((s) => s.assignee?.id ?? null),
  );
  return {
    counts,
    steps: steps.map((s) => ({
      ...s,
      assignee: s.assignee && actorOf(s.assignee.id),
    })),
  };
}

/** The filters a page was read under: its cursor pages only a list read under the same. */
type ItemsFilters = {
  product: string | null;
  type: string | null;
  status: string | null;
  /** lowercased in A-Z, as the filter matches it */
  waitingOn: string | null;
};

const encodeCursor = (
  row: { key: string; createdAt: Date; id: string },
  filters: ItemsFilters,
) =>
  Buffer.from(
    JSON.stringify([
      row.key,
      row.createdAt.getTime(),
      row.id,
      filters.product,
      filters.type,
      filters.status,
      filters.waitingOn,
    ]),
  ).toString("base64url");

function decodeCursor(cursor: string, filters: ItemsFilters) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {}
  const filterOrNull = (v: unknown) => v === null || typeof v === "string";
  if (
    !Array.isArray(parsed) ||
    // a 6-entry cursor names no waitingOn
    (parsed.length !== 6 && parsed.length !== 7) ||
    typeof parsed[0] !== "string" ||
    !Number.isSafeInteger(parsed[1]) ||
    typeof parsed[2] !== "string" ||
    !parsed.slice(3).every(filterOrNull)
  ) {
    throw new ValidationError(
      "cursor is invalid: pass a nextCursor exactly as the previous page returned it, or leave cursor out for the first page",
    );
  }
  if (
    parsed[3] !== filters.product ||
    parsed[4] !== filters.type ||
    parsed[5] !== filters.status ||
    (parsed[6] ?? null) !== filters.waitingOn
  ) {
    throw new ValidationError(
      "cursor was issued for other filters: it pages only the list it came from, so leave cursor out to start this list from its first page",
    );
  }
  return {
    key: parsed[0] as string,
    createdAt: new Date(parsed[1] as number),
    id: parsed[2] as string,
  };
}

/** Rows after the cursor in (product key A to Z, then newest first) order. */
function pastCursor(cursor: string, filters: ItemsFilters): SQL {
  const after = decodeCursor(cursor, filters);
  return or(
    gt(product.key, after.key),
    and(
      eq(product.key, after.key),
      or(
        lt(issue.createdAt, after.createdAt),
        and(eq(issue.createdAt, after.createdAt), lt(issue.id, after.id)),
      ),
    ),
  ) as SQL;
}

export function projectRoutes(db: Db) {
  return createWebRouter()
    .openapi(listProjects, (c) => {
      const ids = visibleIds(c.var.member);
      const rows = page(
        project,
        "desc",
        c.req.valid("query"),
        [inArray(project.id, projectIdsAmong(db, ids))],
        (where, orderBy, limit) =>
          db
            .select()
            .from(project)
            .where(where)
            .orderBy(...orderBy)
            .limit(limit)
            .all(),
      );
      return c.json(
        {
          items: projectSummaries(db, rows.items, ids),
          nextCursor: rows.nextCursor,
        },
        200,
      );
    })
    .openapi(getProject, (c) => {
      const member = c.var.member;
      const found = visibleProject(db, member, c.req.valid("param").slug);
      const summary = projectSummaries(db, [found], visibleIds(member))[0];
      const { n } = db
        .select({ n: sql<number>`count(*)` })
        .from(projectProduct)
        .where(eq(projectProduct.projectId, found.id))
        .get() ?? { n: 0 };
      const visible = summary as WebProjectView;
      const items =
        progressItems(
          db,
          [found.id],
          inArray(projectItem.productId, visibleIds(member)),
        ).get(found.id) ?? [];
      const view: WebProjectDetailView = {
        ...visible,
        hiddenProducts: visible.products.length < n,
        progress: projectProgress(items, visible.products, found.targetDate),
        history: projectHistory(items),
        workflow: workflowView(db, member, found.id),
      };
      return c.json(view, 200);
    })
    .openapi(listItems, (c) => {
      const member = c.var.member;
      const found = visibleProject(db, member, c.req.valid("param").slug);
      const {
        product: productKey,
        type,
        status,
        waitingOn,
        cursor,
        limit: asked,
      } = c.req.valid("query");
      const limit = pageLimit(asked);
      // a hidden product of the project is as absent as one it never had
      const visible = visibleIds(member);
      const inProject = db
        .select({ id: product.id, key: product.key, name: product.name })
        .from(projectProduct)
        .innerJoin(product, eq(product.id, projectProduct.productId))
        .where(
          and(
            eq(projectProduct.projectId, found.id),
            inArray(projectProduct.productId, visible),
          ),
        )
        .orderBy(asc(product.key))
        .all();
      const named = [...productIdsByKey(db, [productKey ?? ""]).values()];
      const groupsOf =
        productKey === undefined
          ? inProject
          : inProject.filter((p) => named.includes(p.id));
      if (groupsOf.length === 0 && productKey !== undefined) {
        throw new NotFoundError(
          `no product ${productKey} in project ${found.slug}`,
        );
      }
      const scope = and(
        eq(projectItem.projectId, found.id),
        inArray(
          projectItem.productId,
          groupsOf.map((p) => p.id),
        ),
      );
      const inScope = inArray(
        issue.id,
        db.select({ id: projectItem.issueId }).from(projectItem).where(scope),
      );
      const filters = itemFilters({ type, status, waitingOn });
      const sentFilters: ItemsFilters = {
        product: productKey === undefined ? null : (groupsOf[0]?.key ?? null),
        type: type ?? null,
        status: status ?? null,
        waitingOn: waitingOn?.replace(/[A-Z]/g, (c) => c.toLowerCase()) ?? null,
      };
      const rows = db
        .select({ issue, key: product.key })
        .from(projectItem)
        .innerJoin(issue, eq(issue.id, projectItem.issueId))
        .innerJoin(product, eq(product.id, projectItem.productId))
        .where(
          and(
            scope,
            ...filters,
            cursor === undefined ? undefined : pastCursor(cursor, sentFilters),
          ),
        )
        .orderBy(asc(product.key), desc(issue.createdAt), desc(issue.id))
        .limit(limit + 1)
        .all();
      const shown = rows.slice(0, limit);
      const last = shown.at(-1);
      const counted = db
        .select({ productId: projectItem.productId, n: sql<number>`count(*)` })
        .from(projectItem)
        .innerJoin(issue, eq(issue.id, projectItem.issueId))
        .where(and(scope, ...filters))
        .groupBy(projectItem.productId)
        .all();
      const listed = itemRows(
        db,
        shown.map((r) => ({ ...r.issue, productKey: r.key })),
      );
      const groups = groupsOf.flatMap((p) => {
        const items = listed.filter((_, i) => shown[i]?.key === p.key);
        if (items.length === 0) return [];
        return [
          {
            product: { key: p.key, name: p.name },
            count: counted.find((x) => x.productId === p.id)?.n ?? 0,
            items,
          },
        ];
      });
      return c.json(
        {
          groups,
          nextCursor:
            rows.length > limit && last
              ? encodeCursor(
                  {
                    key: last.key,
                    createdAt: last.issue.createdAt,
                    id: last.issue.id,
                  },
                  sentFilters,
                )
              : null,
          counts: itemCounts(db, inScope),
          waitingOn: waitingOnOptions(db, inScope),
        },
        200,
      );
    })
    .openapi(listStatusUpdates, (c) => {
      const found = visibleProject(db, c.var.member, c.req.valid("param").slug);
      const rows = page(
        projectStatusUpdate,
        "desc",
        c.req.valid("query"),
        [eq(projectStatusUpdate.projectId, found.id)],
        (where, orderBy, limit) =>
          db
            .select()
            .from(projectStatusUpdate)
            .where(where)
            .orderBy(...orderBy)
            .limit(limit)
            .all(),
      );
      return c.json(
        { items: toStatusUpdates(db, rows.items), nextCursor: rows.nextCursor },
        200,
      );
    });
}
