import {
  and,
  asc,
  eq,
  exists,
  inArray,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  actor,
  comment,
  decision,
  issue,
  noteReplacement,
  product,
  searchDoc,
} from "../db/schema.js";
import type { ItemRef } from "./index.js";
import { findItems } from "./search.js";
import type { Tx } from "./tx.js";

/** What makes a note a decision; the note's title says what was decided, its description why. */
export type Decision = {
  decidedBy: string;
  decidedAt: Date;
  /** the comment that holds it, by the key of its item; null when there is none the caller reaches */
  source: { item: string; commentId: string } | null;
  /** the notes it replaced that the caller reaches, in key order */
  replaces: ItemRef[];
};

/** What the decisions say of a note: neither field is there on one that is no decision and was not replaced. */
export type DecisionParts = {
  decision?: Decision;
  /** the decision that replaced the note, when the caller reaches it */
  replacedBy?: ItemRef;
};

const itemKey = sql<string>`${product.key} || '-' || ${issue.number}`;
const refColumns = {
  key: itemKey,
  title: issue.title,
  type: issue.type,
  status: issue.status,
};

/** By note id, what the decisions say of these notes; `reached` is the condition on `issue` for the items the caller reaches. */
export function decisionParts(
  tx: Tx | Db,
  noteIds: string[],
  reached: SQL | undefined,
): Map<string, DecisionParts> {
  const parts = new Map<string, DecisionParts>();
  if (noteIds.length === 0) return parts;
  const replaced = tx
    .select({ by: noteReplacement.replacedBy, ...refColumns })
    .from(noteReplacement)
    .innerJoin(issue, eq(issue.id, noteReplacement.noteId))
    .innerJoin(product, eq(product.id, issue.productId))
    .where(and(inArray(noteReplacement.replacedBy, noteIds), reached))
    .orderBy(asc(product.key), asc(issue.number))
    .all();
  for (const { noteId, decidedBy, decidedAt, commentId, item } of tx
    .select({
      noteId: decision.noteId,
      decidedBy: decision.decidedBy,
      decidedAt: decision.decidedAt,
      commentId: decision.commentId,
      item: sql<string | null>`${itemKey}`,
    })
    .from(decision)
    .leftJoin(comment, eq(comment.id, decision.commentId))
    .leftJoin(issue, and(eq(issue.id, comment.issueId), reached))
    .leftJoin(product, eq(product.id, issue.productId))
    .where(inArray(decision.noteId, noteIds))
    .all()) {
    parts.set(noteId, {
      decision: {
        decidedBy,
        decidedAt,
        source:
          item === null || commentId === null ? null : { item, commentId },
        replaces: replaced
          .filter((r) => r.by === noteId)
          .map(({ by: _, ...ref }) => ref),
      },
    });
  }
  for (const { noteId, ...replacedBy } of tx
    .select({ noteId: noteReplacement.noteId, ...refColumns })
    .from(noteReplacement)
    .innerJoin(issue, eq(issue.id, noteReplacement.replacedBy))
    .innerJoin(product, eq(product.id, issue.productId))
    .where(and(inArray(noteReplacement.noteId, noteIds), reached))
    .all()) {
    parts.set(noteId, { ...parts.get(noteId), replacedBy });
  }
  return parts;
}

/** The comment `id` names, as the source of a decision: who wrote it, when, and on which item; undefined when `reached` leaves its item out. */
export const commentHeard = (db: Db, id: string, reached: SQL | undefined) =>
  db
    .select({
      id: comment.id,
      by: sql<string>`coalesce(${comment.sourceAuthor}, ${actor.displayName})`,
      at: comment.createdAt,
      item: itemKey,
      product: product.key,
    })
    .from(comment)
    .innerJoin(actor, eq(actor.id, comment.authorId))
    .innerJoin(issue, eq(issue.id, comment.issueId))
    .innerJoin(product, eq(product.id, issue.productId))
    .where(and(eq(comment.id, id), reached))
    .get();

/** Most notes a refusal over similar ones lists. */
const SIMILAR_MAX = 5;

/**
 * The current notes of the product that hold at least half of the words of
 * `title`, nearest first, among those `reached` allows: a decision by its
 * title and reason, any other note by its title alone. `replaced` are the ids
 * of notes to leave out; `total` counts those past `SIMILAR_MAX` too.
 */
export function similarNotes(
  db: Db,
  productId: string,
  title: string,
  replaced: string[],
  reached: SQL | undefined,
): { ids: string[]; total: number } {
  const isDecision = exists(
    db
      .select({ one: sql`1` })
      .from(decision)
      .where(eq(decision.noteId, issue.id)),
  );
  const { hits, total } = findItems(
    db,
    title,
    [
      reached,
      eq(issue.productId, productId),
      eq(issue.type, "note"),
      eq(issue.status, "current"),
      notInArray(issue.id, replaced),
      or(
        eq(searchDoc.part, "title"),
        and(eq(searchDoc.part, "description"), isDecision),
      ),
    ],
    { from: 0, limit: SIMILAR_MAX },
  );
  return { ids: hits.map((h) => h.issueId), total };
}
