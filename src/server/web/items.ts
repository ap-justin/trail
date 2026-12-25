import { createRoute, z } from "@hono/zod-openapi";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  type SQL,
  sql,
} from "drizzle-orm";
import {
  errorSchema,
  type WebActorView,
  type WebItemCountsView,
  type WebItemRowView,
  type WebItemStatus,
  type WebItemType,
  type WebItemView,
  type WebStatusCountsView,
  type WebWaitingOnOptionView,
  webAnswerCreateSchema,
  webCommentCreateSchema,
  webIssueCreateSchema,
  webItemSchema,
  webPostedCommentSchema,
} from "../../shared/schemas.js";
import { idempotencyHeaders, jsonBody, jsonContent } from "../api/routes.js";
import { toLink } from "../api/serialize.js";
import type { Db } from "../db/client.js";
import {
  issue,
  issueLabel,
  issueLink,
  label,
  noteAbout,
  product,
  project,
  projectItem,
} from "../db/schema.js";
import { NotFoundError } from "../service/errors.js";
import {
  type Comment,
  isNoteStatus,
  type Service,
  waitingOnIs,
  waitsOnAny,
} from "../service/index.js";
import { photoUrlOf } from "../service/photos.js";
import { productKeyed } from "../service/product-keys.js";
import { ITEM_NOTES_MAX } from "../service/validate.js";
import { amongProducts } from "../service/visible.js";
import {
  dependenciesOf,
  deriveWorkflowState,
  noDependencies,
} from "../service/workflow.js";
import { timelineOf, waitOf, withFiles } from "./entries.js";
import { createWebRouter, type Member } from "./env.js";
import { mentionsIn } from "./mentions.js";
import { actingAs, actorsById, visibleIds, visibleProduct } from "./visible.js";
import { namesOf } from "./waiting-on.js";

type IssueRow = typeof issue.$inferSelect;

const keyParam = z.object({ key: z.string().min(1).max(200) });

const getItem = createRoute({
  method: "get",
  path: "/items/{key}",
  request: { params: keyParam },
  responses: {
    200: jsonContent(webItemSchema, "The item and its timeline"),
    404: jsonContent(errorSchema, "No such item"),
  },
});

const createIssue = createRoute({
  method: "post",
  path: "/issues",
  request: { body: jsonBody(webIssueCreateSchema) },
  responses: {
    201: jsonContent(webItemSchema, "The filed issue, in triage"),
    404: jsonContent(errorSchema, "No such product"),
  },
});

const createComment = createRoute({
  method: "post",
  path: "/items/{key}/comments",
  request: {
    params: keyParam,
    headers: idempotencyHeaders,
    body: jsonBody(webCommentCreateSchema),
  },
  responses: {
    201: jsonContent(
      webPostedCommentSchema,
      "The comment, as a timeline entry, and what it names",
    ),
    404: jsonContent(errorSchema, "No such item"),
    422: jsonContent(
      errorSchema,
      "Neither text nor files, a file that can't be posted here (file_not_postable), or an idempotency key used for another comment",
    ),
  },
});

const answerAsk = createRoute({
  method: "post",
  path: "/items/{key}/answer",
  request: { params: keyParam, body: jsonBody(webAnswerCreateSchema) },
  responses: {
    201: jsonContent(
      webPostedCommentSchema,
      "The answer, as the comment it left, and what it names; the item no longer waits",
    ),
    403: jsonContent(errorSchema, "The item waits on someone else"),
    404: jsonContent(errorSchema, "No such item"),
    409: jsonContent(errorSchema, "The ask ended or changed (ask_changed)"),
    422: jsonContent(errorSchema, "An empty answer, or not one of the choices"),
  },
});

// a product key, a dash and the item's number: TRL-12
const itemKeyPattern = /^([A-Za-z0-9]{2,10})-(\d+)$/;

/**
 * The item in a visible product with this key (TRL-12), else this source key
 * (ABC-187), in any case. Only visible items are searched, so a hidden item
 * is found no more than a missing one.
 */
export function visibleItem(db: Db, member: Member, ref: string) {
  const ids = visibleIds(member);
  const columns = { issue, productKey: product.key, productName: product.name };
  const visible = and(
    amongProducts(issue.productId, ids),
    eq(product.id, issue.productId),
  );
  const match = itemKeyPattern.exec(ref);
  const byKey =
    match &&
    db
      .select(columns)
      .from(issue)
      .innerJoin(product, visible)
      .where(
        and(
          productKeyed(db, match[1] as string),
          eq(issue.number, Number(match[2])),
        ),
      )
      .get();
  const found =
    byKey ||
    db
      .select(columns)
      .from(issue)
      .innerJoin(product, visible)
      .where(eq(issue.sourceKey, ref.trim().toUpperCase()))
      .get();
  if (!found) throw new NotFoundError(`no item ${ref}`);
  return {
    row: found.issue,
    key: `${found.productKey}-${found.issue.number}`,
    product: { key: found.productKey, name: found.productName },
  };
}

/** Whom an issue was filed for, by name alone. */
const nameOf = (actorOf: (id: string) => WebActorView, id: string | null) =>
  id === null ? null : { name: actorOf(id).name };

/** The item `visibleItem` found, for display, with its projects, dependencies, timeline, pull request states and what its texts name. */
export function itemView(
  db: Db,
  service: Service,
  member: Member,
  { row, key, product: productRef }: ReturnType<typeof visibleItem>,
): WebItemView {
  const links = db
    .select({ url: issueLink.url, title: issueLink.title })
    .from(issueLink)
    .where(eq(issueLink.issueId, row.id))
    // rowid is the order the links were set in
    .orderBy(sql`rowid`)
    .all();
  // every project an item is in draws from the item's product, which the viewer sees
  const projects = db
    .select({ slug: project.slug, name: project.name })
    .from(projectItem)
    .innerJoin(project, eq(project.id, projectItem.projectId))
    .where(eq(projectItem.issueId, row.id))
    .orderBy(asc(project.name), asc(project.slug))
    .all();
  const actorOf = actorsById(db, [
    row.createdBy,
    row.assigneeId,
    row.filedForId,
    row.waitingSetBy,
    row.parkedBy,
  ]);
  const dependencies =
    dependenciesOf(
      db,
      row.type === "note" ? [] : [row.id],
      amongProducts(issue.productId, visibleIds(member)),
    ).get(row.id) ?? noDependencies();
  const timeline = timelineOf(
    db,
    row,
    { key, title: row.title, type: row.type, ...waitOf(row) },
    productRef,
  );
  return {
    key,
    type: row.type,
    sourceKey: row.sourceKey,
    product: productRef,
    projects,
    title: row.title,
    description: row.description,
    status: row.status,
    priority: row.priority,
    estimate: row.estimate,
    labels: labelsOf(db, [row.id])(row.id),
    links: service.withPullRequestLinks(links).map(toLink),
    assignee: row.assigneeId === null ? null : actorOf(row.assigneeId),
    creator: actorOf(row.createdBy),
    filedFor: nameOf(actorOf, row.filedForId),
    sourceAuthor: row.sourceAuthor,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    result: row.result,
    ...waitOf(row),
    waitingSetBy: row.waitingSetBy === null ? null : actorOf(row.waitingSetBy),
    waitingOnYou: waitsOnAny(row.waitingOn, namesOf(member)),
    parkedUntil: row.parkedUntil?.toISOString() ?? null,
    parkedReason: row.parkedReason,
    parkedBy: row.parkedBy === null ? null : actorOf(row.parkedBy),
    workflowState: deriveWorkflowState({
      type: row.type,
      status: row.status,
      waitingOn: row.waitingOn,
      parkedUntil: row.parkedUntil,
      unfinishedBlockerCount:
        dependencies.blockedBy.length + dependencies.hiddenBlockers,
    }),
    ...dependencies,
    about:
      row.type === "note"
        ? linkedItems(
            db,
            member,
            noteAbout.itemId,
            eq(noteAbout.noteId, row.id),
          )
        : [],
    notes: linkedItems(
      db,
      member,
      noteAbout.noteId,
      and(eq(noteAbout.itemId, row.id), eq(issue.status, "current")),
      ITEM_NOTES_MAX,
    ),
    notesCount: notesCountAbout(db, member, row.id),
    timeline,
    mentions: mentionsIn(db, member, [
      row.description,
      ...timeline.flatMap((e) => (e.kind === "comment" ? e.comment.body : [])),
    ]),
  };
}

/**
 * The items at the `end` of the note_about rows `where` picks that the
 * viewer sees, at most `limit`: the items a note is about in key order, or
 * the notes about an item newest first.
 */
function linkedItems(
  db: Db,
  member: Member,
  end: typeof noteAbout.itemId | typeof noteAbout.noteId,
  where: SQL | undefined,
  // SQLite reads a negative limit as none
  limit = -1,
) {
  return db
    .select({
      key: sql<string>`${product.key} || '-' || ${issue.number}`,
      title: issue.title,
      type: issue.type,
      status: issue.status,
    })
    .from(noteAbout)
    .innerJoin(issue, eq(issue.id, end))
    .innerJoin(product, eq(product.id, issue.productId))
    .where(and(where, amongProducts(issue.productId, visibleIds(member))))
    .orderBy(
      ...(end === noteAbout.itemId
        ? [asc(product.key), asc(issue.number)]
        : [desc(issue.createdAt), desc(issue.id)]),
    )
    .limit(limit)
    .all();
}

/** Every note about the item that the viewer sees, per status. */
function notesCountAbout(db: Db, member: Member, itemId: string) {
  const counts = { current: 0, archived: 0 };
  for (const { status, n } of db
    .select({ status: issue.status, n: sql<number>`count(*)` })
    .from(noteAbout)
    .innerJoin(issue, eq(issue.id, noteAbout.noteId))
    .where(
      and(
        eq(noteAbout.itemId, itemId),
        amongProducts(issue.productId, visibleIds(member)),
      ),
    )
    .groupBy(issue.status)
    .all()) {
    if (isNoteStatus(status)) counts[status] = n;
  }
  return counts;
}

/** Each item's label names, A to Z. */
export function labelsOf(db: Db, issueIds: string[]): (id: string) => string[] {
  const rows =
    issueIds.length === 0
      ? []
      : db
          .select({ issueId: issueLabel.issueId, name: label.name })
          .from(issueLabel)
          .innerJoin(label, eq(label.id, issueLabel.labelId))
          .where(inArray(issueLabel.issueId, issueIds))
          .orderBy(asc(label.name))
          .all();
  return (id) => rows.filter((r) => r.issueId === id).map((r) => r.name);
}

/** These items as list rows, keyed under their product's key. */
export function itemRows(
  db: Db,
  rows: (IssueRow & { productKey: string })[],
): WebItemRowView[] {
  const labels = labelsOf(
    db,
    rows.map((r) => r.id),
  );
  const actorOf = actorsById(
    db,
    rows.flatMap((r) => [r.assigneeId, r.filedForId]),
  );
  return rows.map((r) => ({
    key: `${r.productKey}-${r.number}`,
    type: r.type,
    title: r.title,
    status: r.status,
    priority: r.priority,
    labels: labels(r.id),
    assignee: r.assigneeId === null ? null : actorOf(r.assigneeId),
    filedFor: nameOf(actorOf, r.filedForId),
    updatedAt: r.updatedAt.toISOString(),
    ...waitOf(r),
    parkedUntil: r.parkedUntil?.toISOString() ?? null,
  }));
}

/**
 * The type, status and waitingOn filters of an item list, issues and todos
 * without a type; `open` takes triage too, as the Open tab counts it.
 */
export function itemFilters(query: {
  type?: WebItemType;
  status?: WebItemStatus;
  waitingOn?: string;
}): (SQL | undefined)[] {
  const { type, status, waitingOn } = query;
  return [
    waitingOn === undefined ? undefined : waitingOnIs(waitingOn),
    type === undefined
      ? inArray(issue.type, ["issue", "todo"])
      : eq(issue.type, type),
    status === undefined
      ? undefined
      : status === "open"
        ? inArray(issue.status, ["triage", "open"])
        : eq(issue.status, status),
  ];
}

const noCounts = (): WebStatusCountsView => ({
  all: 0,
  open: 0,
  in_progress: 0,
  done: 0,
  canceled: 0,
});

/** Items per type and status tab among the items `where` picks, triage counted as open, and notes apart. */
export function itemCounts(db: Db, where: SQL | undefined): WebItemCountsView {
  const counts = {
    all: noCounts(),
    issue: noCounts(),
    todo: noCounts(),
    notes: { current: 0, archived: 0 },
  };
  const rows = db
    .select({
      type: issue.type,
      status: issue.status,
      n: sql<number>`count(*)`,
    })
    .from(issue)
    .where(where)
    .groupBy(issue.type, issue.status)
    .all();
  for (const { type, status, n } of rows) {
    if (type === "note") {
      if (isNoteStatus(status)) counts.notes[status] += n;
      continue;
    }
    if (isNoteStatus(status)) continue;
    const tab = status === "triage" ? "open" : status;
    for (const bucket of [counts.all, counts[type]]) {
      bucket.all += n;
      bucket[tab] += n;
    }
  }
  return counts;
}

/**
 * Whom the items `where` picks wait on: names grouped ignoring the case of
 * A-Z, each in the casing set last, most items first, then A to Z.
 */
export function waitingOnOptions(
  db: Db,
  where: SQL | undefined,
): WebWaitingOnOptionView[] {
  return (
    db
      // with max() the bare waiting_on is read from the row holding the maximum: SQLite's documented bare-column rule
      .select({
        name: sql<string>`${issue.waitingOn}`,
        count: sql<number>`count(*)`,
        latest: sql<number>`max(${issue.waitingSince})`,
      })
      .from(issue)
      .where(and(where, isNotNull(issue.waitingOn)))
      .groupBy(sql`${issue.waitingOn} collate nocase`)
      .orderBy(desc(sql`count(*)`), sql`${issue.waitingOn} collate nocase`)
      .all()
      .map(({ name, count }) => ({ name, count }))
  );
}

/** The comment `created` on the item, as its timeline entry, with what it names. */
const commentEntry = (
  db: Db,
  member: Member,
  { row, key, product }: ReturnType<typeof visibleItem>,
  created: Comment,
) => ({
  id: created.id,
  kind: "comment" as const,
  createdAt: created.createdAt.toISOString(),
  actor: {
    id: member.actor.id,
    name: member.actor.displayName,
    kind: "human" as const,
    photoUrl: photoUrlOf(db, member.actor.id),
    title: null,
  },
  product,
  project: null,
  item: { key, title: row.title, type: row.type, ...waitOf(row) },
  comment: {
    id: created.id,
    body: created.body,
    sourceAuthor: null,
    ...withFiles(created.files),
  },
  mentions: mentionsIn(db, member, [created.body]),
});

export function itemRoutes(db: Db, service: Service) {
  return createWebRouter()
    .openapi(createIssue, (c) => {
      const member = c.var.member;
      const { product: key, title, description } = c.req.valid("json");
      const target = visibleProduct(db, member, key);
      const created = service.fileIssue(actingAs(member), {
        product: target.id,
        title,
        description,
      });
      return c.json(
        itemView(db, service, member, visibleItem(db, member, created.key)),
        201,
      );
    })
    .openapi(createComment, (c) => {
      const member = c.var.member;
      const found = visibleItem(db, member, c.req.valid("param").key);
      const created = service.addComment(
        actingAs(member),
        { ...c.req.valid("json"), issueId: found.row.id },
        { idempotencyKey: c.req.valid("header")["idempotency-key"] },
      );
      return c.json(commentEntry(db, member, found, created), 201);
    })
    .openapi(answerAsk, (c) => {
      const member = c.var.member;
      const { waitingSince, choice, body = "" } = c.req.valid("json");
      const { key, row } = visibleItem(db, member, c.req.valid("param").key);
      const created = service.answerAsk(actingAs(member), {
        issueId: row.id,
        names: namesOf(member),
        waitingSince: new Date(waitingSince),
        answer: choice === undefined ? { body } : { choice },
      });
      // read again: the item no longer waits
      const answered = visibleItem(db, member, key);
      return c.json(commentEntry(db, member, answered, created), 201);
    })
    .openapi(getItem, (c) =>
      c.json(
        itemView(
          db,
          service,
          c.var.member,
          visibleItem(db, c.var.member, c.req.valid("param").key),
        ),
        200,
      ),
    );
}
