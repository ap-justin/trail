import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, lt, or, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { IssueType } from "../db/schema.js";
import { ValidationError } from "./errors.js";

export type Page<T> = { items: T[]; nextCursor: string | null };
export type PageQuery = { cursor?: string; limit?: number };

const defaultLimit = 50;
const maxLimit = 200;

/** A cursor as base64url JSON; `decode` gives undefined for one that isn't. */
export const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

export function decode(cursor: string): unknown {
  try {
    return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}

/**
 * What a cursor carries past its row's place, so a list reads it only in the
 * order that issued it: the row's rank in a search, "newest" for a list turned
 * newest first, nothing in a list's own order.
 */
type CursorMark = number | "newest" | undefined;

const issuedBy = (mark: CursorMark) =>
  mark === undefined
    ? "a list without query or order newest"
    : mark === "newest"
      ? "a list with order newest"
      : "a list with query";

const encodeCursor = (
  row: { createdAt: Date; id: string },
  mark: CursorMark,
): string =>
  encode([
    row.createdAt.getTime(),
    row.id,
    ...(mark === undefined ? [] : [mark]),
  ]);

function decodeCursor(cursor: string): {
  createdAt: Date;
  id: string;
  mark: CursorMark;
} {
  const parsed = decode(cursor);
  if (
    !Array.isArray(parsed) ||
    parsed.length < 2 ||
    parsed.length > 3 ||
    !Number.isSafeInteger(parsed[0]) ||
    typeof parsed[1] !== "string" ||
    !(
      parsed.length === 2 ||
      parsed[2] === "newest" ||
      Number.isSafeInteger(parsed[2])
    )
  ) {
    throw new ValidationError(
      "cursor is invalid: pass a nextCursor exactly as the previous page returned it, or leave cursor out for the first page",
    );
  }
  return { createdAt: new Date(parsed[0]), id: parsed[1], mark: parsed[2] };
}

export function pageLimit(
  limit: number | undefined,
  { byDefault = defaultLimit, max = maxLimit } = {},
): number {
  if (limit === undefined) return byDefault;
  if (!Number.isInteger(limit) || limit < 1 || limit > max) {
    throw new ValidationError(`limit must be an integer from 1 to ${max}`);
  }
  return limit;
}

/** What a search cursor was issued for, so it goes back with the same words and filters only. */
const searchMark = (asked: object) =>
  createHash("sha256")
    .update(JSON.stringify(Object.entries(asked).sort()))
    .digest("base64url")
    .slice(0, 12);

/** The place after `count` hits of the search `asked`: its hits are ranked anew each time, by no column a keyset could name. */
export const encodeSearchCursor = (count: number, asked: object) =>
  encode([count, searchMark(asked)]);

export function decodeSearchCursor(cursor: string, asked: object): number {
  const parsed = decode(cursor);
  if (
    !Array.isArray(parsed) ||
    !Number.isSafeInteger(parsed[0]) ||
    parsed[0] < 1 ||
    parsed[1] !== searchMark(asked)
  ) {
    throw new ValidationError(
      "cursor is not one this search returned: send a nextCursor with the same query and filters it came from, or leave cursor out for the first page",
    );
  }
  return parsed[0];
}

type Keyset = { createdAt: SQLiteColumn; id: SQLiteColumn };

/**
 * One page ordered by (created_at, id) in `direction`, the cursor naming the
 * last row of the previous page. `run` gets the where clause, order and limit.
 * A search passes `rank`, which orders ahead of both and which `run` selects as
 * `rank`; a list turned from its own order passes `newest`.
 */
export function page<T extends { createdAt: Date; id: string; rank?: number }>(
  keys: Keyset,
  direction: "asc" | "desc",
  query: PageQuery,
  filters: (SQL | undefined)[],
  run: (where: SQL | undefined, orderBy: SQL[], limit: number) => T[],
  { rank, newest = false }: { rank?: SQL<number>; newest?: boolean } = {},
): Page<T> {
  const limit = pageLimit(query.limit);
  const past = direction === "desc" ? lt : gt;
  const order = direction === "desc" ? desc : asc;
  const markOf = (row?: { rank?: number }): CursorMark =>
    newest ? "newest" : rank && (row?.rank ?? 0);
  if (query.cursor !== undefined) {
    const after = decodeCursor(query.cursor);
    if (issuedBy(after.mark) !== issuedBy(markOf())) {
      throw new ValidationError(
        `cursor was issued for ${issuedBy(after.mark)}, and this is ${issuedBy(markOf())}: repeat the arguments the cursor came from, or drop it to start over`,
      );
    }
    const later = or(
      past(keys.createdAt, after.createdAt),
      and(eq(keys.createdAt, after.createdAt), past(keys.id, after.id)),
    );
    filters.push(
      rank ? or(gt(rank, after.mark), and(eq(rank, after.mark), later)) : later,
    );
  }
  const rows = run(
    and(...filters),
    [...(rank ? [asc(rank)] : []), order(keys.createdAt), order(keys.id)],
    limit + 1,
  );
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      rows.length > limit && last ? encodeCursor(last, markOf(last)) : null,
  };
}

/**
 * The filters a feed cursor was issued under; null is "not filtered".
 * `projectId` is a product's id (the name it had before projects); `groupId` a
 * project's, and a cursor issued without it or `type` reads as null there.
 * `productKey` and `projectSlug` name those two in an error, never compared.
 */
export type FeedFilters = {
  projectId: string | null;
  actorId: string | null;
  groupId?: string | null;
  type?: IssueType | null;
  productKey?: string | null;
  projectSlug?: string | null;
};
/** The query parameter a feed cursor goes back on: `cursor` pages newest first, `after` oldest first. */
export type FeedParam = "cursor" | "after";
export type FeedPosition = FeedFilters & { seq: number; param: FeedParam };

export function encodeFeedCursor(position: FeedPosition): string {
  return encode({
    seq: position.seq,
    projectId: position.projectId,
    actorId: position.actorId,
    ...(position.groupId != null && { groupId: position.groupId }),
    ...(position.type != null && { type: position.type }),
    ...(position.productKey != null && { productKey: position.productKey }),
    ...(position.projectSlug != null && {
      projectSlug: position.projectSlug,
    }),
    param: position.param,
  });
}

// a cursor issued before it carried keys and slugs names them by id
const describeFilters = (f: FeedFilters) =>
  [
    `product=${f.projectId === null ? "(none)" : (f.productKey ?? f.projectId)}`,
    `actor=${f.actorId ?? "(none)"}`,
    ...(f.groupId == null ? [] : [`project=${f.projectSlug ?? f.groupId}`]),
    ...(f.type == null ? [] : [`type=${f.type}`]),
  ].join(", ");

const feedOrder = { cursor: "newest-first", after: "oldest-first" } as const;

/**
 * The seq a feed cursor points at, refused when it was issued under other
 * filters or issued for a parameter other than `param`.
 */
export function decodeFeedCursor(
  cursor: string,
  filters: FeedFilters,
  param: FeedParam,
): number {
  const parsed = decode(cursor) as Partial<FeedPosition> | undefined;
  const nullableString = (v: unknown) => v === null || typeof v === "string";
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Number.isSafeInteger(parsed.seq) ||
    (parsed.seq as number) < 0 ||
    !nullableString(parsed.projectId) ||
    !nullableString(parsed.actorId) ||
    !(parsed.groupId === undefined || typeof parsed.groupId === "string") ||
    !(
      parsed.type === undefined ||
      parsed.type === "issue" ||
      parsed.type === "todo"
    ) ||
    !(
      parsed.productKey === undefined || typeof parsed.productKey === "string"
    ) ||
    !(
      parsed.projectSlug === undefined || typeof parsed.projectSlug === "string"
    ) ||
    (parsed.param !== "cursor" && parsed.param !== "after")
  ) {
    throw new ValidationError(
      `${param} is invalid: pass a nextCursor exactly as a previous activity page returned it`,
    );
  }
  const issued = parsed as FeedPosition;
  if (
    issued.projectId !== filters.projectId ||
    issued.actorId !== filters.actorId ||
    (issued.groupId ?? null) !== (filters.groupId ?? null) ||
    (issued.type ?? null) !== (filters.type ?? null)
  ) {
    throw new ValidationError(
      `cursor was issued for ${describeFilters(issued)} but this request has ${describeFilters(filters)}: repeat the cursor's filters, or drop the cursor to start over`,
    );
  }
  if (issued.param !== param) {
    throw new ValidationError(
      `cursor was issued for ${feedOrder[issued.param]} paging: send it as ${issued.param}, not as ${param}`,
    );
  }
  return issued.seq;
}
