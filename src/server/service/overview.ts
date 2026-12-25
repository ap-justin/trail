import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  type SQL,
  sql,
} from "drizzle-orm";
import type { Db } from "../db/client.js";
import { actor, decision, issue, product } from "../db/schema.js";
import { oneLine } from "../one-line.js";
import { OVERVIEW_FINISHED_DAYS, OVERVIEW_MAX } from "./validate.js";

/** The longest a reason, an ask, a result or the product's description runs in an overview, in characters. */
const TEXT_MAX = 240;
/** The most rows read of one section, more than fit unless titles are very short; `leftOut` counts any past it. */
const ROWS_MAX = 150;
const DAY = 24 * 60 * 60 * 1000;

const NEXT =
  "search (GET /api/v1/search) with product finds the rest by topic, comments included. get_item (GET /api/v1/items/{key}) reads one of these whole. list_items (GET /api/v1/items) with product pages through what was left out: type note and status current for decisions and notes; status in_progress for work in progress; status triage, open and in_progress for what waits: the rows whose waitingOn is set; status done and canceled for finished work of any date, with completedAt when full is true.";

type Row = { key: string; title: string };
/** What an overview lists, each section with its most telling rows first. */
type Sections = {
  /** in force, the latest first */
  decisions: (Row & {
    reason: string;
    decidedBy: string;
    decidedAt: string;
  })[];
  /** unfinished work waiting on a person, the longest wait first */
  waitingOnPeople: (Row & { waitingOn: string; ask: string })[];
  /** the last touched first */
  inProgress: (Row & { assignee: string | null })[];
  /** done or canceled lately, the latest first */
  finished: (Row & {
    status: "done" | "canceled";
    result: string | null;
    completedAt: string;
  })[];
  /** current notes that are no decision, the last touched first */
  notes: Row[];
};
type SectionName = keyof Sections;

/** What a bot new to a product reads first; `leftOut` counts what each section had no room for. */
export type Overview = {
  product: { key: string; name: string; description?: string };
} & Sections & { leftOut: Record<SectionName, number>; next: string };

/** The overview of `about`, from the items `reached` allows: never longer than `OVERVIEW_MAX` as JSON. */
export function overviewOf(
  db: Db,
  about: { id: string } & Overview["product"],
  reached: SQL | undefined,
): Overview {
  const row = {
    key: sql<string>`${product.key} || '-' || ${issue.number}`,
    title: issue.title,
    total: sql<number>`count(*) over ()`,
  };
  const of = (...conditions: (SQL | undefined)[]) =>
    and(eq(issue.productId, about.id), reached, ...conditions);
  // enough of a long text to cut a line from
  const start = (column: SQL | typeof issue.description) =>
    sql<string>`substr(${column}, 1, ${TEXT_MAX * 4})`;

  const decisions = db
    .select({
      ...row,
      reason: start(issue.description),
      decidedBy: decision.decidedBy,
      decidedAt: decision.decidedAt,
    })
    .from(issue)
    .innerJoin(product, eq(product.id, issue.productId))
    .innerJoin(decision, eq(decision.noteId, issue.id))
    .where(of(eq(issue.status, "current")))
    .orderBy(desc(decision.decidedAt), desc(issue.number))
    .limit(ROWS_MAX)
    .all();
  const waiting = db
    .select({ ...row, waitingOn: issue.waitingOn, ask: issue.ask })
    .from(issue)
    .innerJoin(product, eq(product.id, issue.productId))
    .where(
      of(
        inArray(issue.status, ["triage", "open", "in_progress"]),
        isNotNull(issue.waitingOn),
      ),
    )
    .orderBy(issue.waitingSince, issue.number)
    .limit(ROWS_MAX)
    .all();
  const inProgress = db
    .select({ ...row, assignee: actor.displayName })
    .from(issue)
    .innerJoin(product, eq(product.id, issue.productId))
    .leftJoin(actor, eq(actor.id, issue.assigneeId))
    .where(
      of(
        eq(issue.status, "in_progress"),
        isNull(issue.waitingOn),
        isNull(issue.parkedUntil),
      ),
    )
    .orderBy(desc(issue.updatedAt), desc(issue.number))
    .limit(ROWS_MAX)
    .all();
  const finished = db
    .select({
      ...row,
      status: sql<"done" | "canceled">`${issue.status}`,
      result: issue.result,
      completedAt: sql`${issue.completedAt}`.mapWith(issue.completedAt),
    })
    .from(issue)
    .innerJoin(product, eq(product.id, issue.productId))
    .where(
      of(
        inArray(issue.status, ["done", "canceled"]),
        gte(
          issue.completedAt,
          new Date(Date.now() - OVERVIEW_FINISHED_DAYS * DAY),
        ),
      ),
    )
    .orderBy(desc(issue.completedAt), desc(issue.number))
    .limit(ROWS_MAX)
    .all();
  const notes = db
    .select(row)
    .from(issue)
    .innerJoin(product, eq(product.id, issue.productId))
    .leftJoin(decision, eq(decision.noteId, issue.id))
    .where(of(eq(issue.status, "current"), isNull(decision.noteId)))
    .orderBy(desc(issue.updatedAt), desc(issue.number))
    .limit(ROWS_MAX)
    .all();

  const { key, name, description } = about;
  const totalOf = (rows: { total: number }[]) => rows[0]?.total ?? 0;
  return filled(
    {
      product: {
        key,
        name,
        ...(description && { description: oneLine(description, TEXT_MAX) }),
      },
      decisions: [],
      waitingOnPeople: [],
      inProgress: [],
      finished: [],
      notes: [],
      leftOut: {
        decisions: totalOf(decisions),
        waitingOnPeople: totalOf(waiting),
        inProgress: totalOf(inProgress),
        finished: totalOf(finished),
        notes: totalOf(notes),
      },
      next: NEXT,
    },
    {
      decisions: decisions.map(({ total: _, ...d }) => ({
        ...d,
        reason: oneLine(d.reason, TEXT_MAX),
        decidedAt: d.decidedAt.toISOString(),
      })),
      waitingOnPeople: waiting.map(({ total: _, ...w }) => ({
        ...w,
        waitingOn: w.waitingOn ?? "",
        ask: oneLine(w.ask ?? "", TEXT_MAX),
      })),
      inProgress: inProgress.map(({ total: _, ...i }) => i),
      finished: finished.map(({ total: _, ...f }) => ({
        ...f,
        result: f.result === null ? null : oneLine(f.result, TEXT_MAX),
        completedAt: f.completedAt.toISOString(),
      })),
      notes: notes.map(({ total: _, ...n }) => n),
    },
  );
}

/**
 * `overview`, whose `leftOut` counts everything, with as many `rows` moved into
 * it as fit: decisions until half the room is theirs, then one row of each
 * section in turn. A section ends at the first row that doesn't fit, so what
 * it leaves out is always the end of its list.
 */
function filled(overview: Overview, rows: Sections): Overview {
  let room = OVERVIEW_MAX - JSON.stringify(overview).length;
  const take = (section: SectionName): boolean => {
    const next = rows[section].shift();
    // the row and its comma
    const size = next === undefined ? 0 : JSON.stringify(next).length + 1;
    if (next === undefined || size > room) {
      rows[section] = [];
      return false;
    }
    (overview[section] as Row[]).push(next);
    overview.leftOut[section] -= 1;
    room -= size;
    return true;
  };
  const half = room / 2;
  while (room > half && take("decisions"));
  let open = Object.keys(rows) as SectionName[];
  while (open.length > 0) open = open.filter(take);
  return overview;
}
