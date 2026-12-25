import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  activityEvent,
  actor,
  comment,
  decision,
  issue,
  noteReplacement,
  type SearchPart,
  searchDoc,
} from "../db/schema.js";
import { ValidationError } from "./errors.js";
import { SEARCH_WORDS_MAX } from "./validate.js";

/** The longest a quoted passage runs: in words as FTS5 counts them, and in characters. */
const QUOTE_WORDS = 40;
const QUOTE_CHARS = 400;

/** How much a word counts in each part of an item. */
const PART_WEIGHT: Record<SearchPart, number> = {
  title: 3,
  result: 1.5,
  description: 1.2,
  comment: 1,
};
/** How much more a decision in force counts than another item with the same words. */
const DECISION_WEIGHT = 2;
/** The length, in characters, at which a text counts for half of a very short one. */
const HALF_LENGTH = 4000;

// words that say nothing of the topic, dropped while another word is left
const COMMON_WORDS = new Set(
  "a an and are as at be been but by can did do does for from had has have how i if in into is it its of on or our should so than that the their them then there these they this to us was we were what when where which who why will with would you your".split(
    " ",
  ),
);

/** The words of `text` to look up, each once. */
function wordsOf(text: string): string[] {
  const words = [
    ...new Set(
      text
        .toLowerCase()
        // a NUL would end the FTS5 expression early, inside its quotes
        .split(/[\s\p{Cc}"]+/u)
        .map((word) =>
          word
            .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
            .replace(/['’]s$/, ""),
        )
        .filter((word) => word !== ""),
    ),
  ];
  if (words.length === 0) {
    throw new ValidationError(
      "query has no word to search for: send a few words, like hosting database, or an item's key, like TRL-12",
    );
  }
  const telling = words.filter((word) => !COMMON_WORDS.has(word));
  return (telling.length > 0 ? telling : words).slice(0, SEARCH_WORDS_MAX);
}

// quoted as an FTS5 string, so no character in it is query syntax: TRL-12 and list_items each match as a phrase
const literal = (word: string) => `"${word}"`;

export type Passage = {
  part: SearchPart;
  quote: string;
  /** who wrote it: the last to change that part of the item, or the comment's author */
  by: string;
  at: Date;
  commentId: string | null;
};

export type Found = {
  /** how many items matched */
  total: number;
  /** those asked for, best first */
  hits: { issueId: string; passages: Passage[] }[];
};

/** A word, or all of them side by side: what finds it, and how much finding it is worth. */
type Term = { match: string; worth: number };

/** What a word counts for in the text it is in. */
const weight = sql`case ${searchDoc.part} ${sql.join(
  Object.entries(PART_WEIGHT).map(
    ([part, value]) => sql`when ${part} then ${value}`,
  ),
  sql` `,
)} end / (1 + ${searchDoc.length} / cast(${HALF_LENGTH} as real))`;

/**
 * The items among those `where` allows (a condition on `issue` and
 * `search_doc`) that hold at least half of the words of `text` across all their
 * texts: those holding every word first, then by how rare and how prominent the
 * words are, a decision in force counting `DECISION_WEIGHT` times as much,
 * newest text first between equals. The item `namedId`, if `where` allows it,
 * comes first of all, whatever its words.
 *
 * What a word is worth is counted over the allowed texts alone. FTS5's bm25
 * would count every text in the file, so the order of a caller's own items
 * would tell it which words the items it can't open hold.
 *
 * A note a decision replaced gives its place to the decision, when `where`
 * allows that one: what matched the old one is a question the new one answers.
 */
export function findItems(
  db: Db,
  text: string,
  where: (SQL | undefined)[],
  { from, limit, namedId }: { from: number; limit: number; namedId?: string },
): Found {
  type Match = { issueId: string; texts: number; weight: number; at: number };
  // grouped by SQLite: a common word is in most texts, too many to hold here at once
  const matching = (match: string) =>
    db.all<Match>(
      sql`select ${searchDoc.issueId} as issueId, count(*) as texts, max(${weight}) as weight, max(${searchDoc.writtenAt}) as at from search_text join ${searchDoc} on ${searchDoc.id} = search_text.rowid join ${issue} on ${issue.id} = ${searchDoc.issueId} where ${and(sql`search_text match ${match}`, ...where)} group by ${searchDoc.issueId}`,
    );

  type Standing = { held: number; score: number; at: number };
  const items = new Map<string, Standing>();
  const count = (found: Match[], worth: number, isWord: boolean) => {
    for (const { issueId, weight, at } of found) {
      const item = items.get(issueId) ?? { held: 0, score: 0, at: 0 };
      item.held += isWord ? 1 : 0;
      item.score += worth * weight;
      item.at = Math.max(item.at, at);
      items.set(issueId, item);
    }
  };

  const words = wordsOf(text);
  const terms = words.map((word): Term => {
    let match = literal(word);
    let found = matching(match);
    if (found.length === 0 && word.length > 2 && !/\p{N}$/u.test(word)) {
      // no text `where` allows holds the word: take it as the start of one, but never TRL-12 as TRL-120's
      match = `${literal(word)}*`;
      found = matching(match);
    }
    const texts = sum(found.map((f) => f.texts));
    const worth = 1 / (1 + Math.log(Math.max(texts, 1)));
    count(found, worth, true);
    return { match, worth };
  });
  if (words.length > 1) {
    // side by side, in the order sent, the words count as much again as all of them apart
    const phrase = {
      match: literal(words.join(" ")),
      worth: sum(terms.map((t) => t.worth)),
    };
    count(matching(phrase.match), phrase.worth, false);
    terms.push(phrase);
  }

  const successorOf = successors(db, where);
  for (const [id, old] of [...items]) {
    let latest = id;
    for (let next = successorOf.get(id); next; next = successorOf.get(next)) {
      latest = next;
    }
    if (latest === id || id === namedId) continue;
    const own = items.get(latest) ?? old;
    items.set(latest, {
      held: Math.max(own.held, old.held),
      score: Math.max(own.score, old.score),
      at: Math.max(own.at, old.at),
    });
    items.delete(id);
  }
  for (const id of decisionsInForce(db, [...items.keys()])) {
    (items.get(id) as Standing).score *= DECISION_WEIGHT;
  }

  const ranked = [...items].filter(
    ([id, { held }]) => id !== namedId && held * 2 >= words.length,
  );
  ranked.sort(
    ([aId, a], [bId, b]) =>
      Number(b.held === words.length) - Number(a.held === words.length) ||
      b.score - a.score ||
      b.at - a.at ||
      (aId < bId ? 1 : -1),
  );
  const ids = ranked.map(([id]) => id);
  // the filters hold for a named item too
  if (namedId !== undefined && textsOf(db, [namedId], where).length > 0) {
    ids.unshift(namedId);
  }
  const shown = ids.slice(from, from + limit);
  const passages = passagesOf(db, textsOf(db, shown, where), terms);
  return {
    total: ids.length,
    hits: shown.map((issueId) => ({
      issueId,
      passages: passages.get(issueId) ?? [],
    })),
  };
}

/** By note id, the decision that replaced it, among those `where` allows a text of. */
const successors = (db: Db, where: (SQL | undefined)[]) =>
  new Map(
    db
      .selectDistinct({
        noteId: noteReplacement.noteId,
        replacedBy: noteReplacement.replacedBy,
      })
      .from(noteReplacement)
      .innerJoin(issue, eq(issue.id, noteReplacement.replacedBy))
      .innerJoin(searchDoc, eq(searchDoc.issueId, issue.id))
      .where(and(...where))
      .all()
      .map((r) => [r.noteId, r.replacedBy]),
  );

/** Which of these items are decisions still in force. */
const decisionsInForce = (db: Db, issueIds: string[]) =>
  db
    .all<{ id: string }>(
      sql`select ${decision.noteId} as id from ${decision} join ${issue} on ${issue.id} = ${decision.noteId} where ${issue.status} = 'current' and ${decision.noteId} in (select value from json_each(${JSON.stringify(issueIds)}))`,
    )
    .map((r) => r.id);

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

type Text = {
  id: number;
  issueId: string;
  part: SearchPart;
  weight: number;
  at: number;
};

/** Every text of these items that `where` allows, newest first. */
const textsOf = (db: Db, issueIds: string[], where: (SQL | undefined)[]) =>
  issueIds.length === 0
    ? []
    : db.all<Text>(
        sql`select ${searchDoc.id} as id, ${searchDoc.issueId} as issueId, ${searchDoc.part} as part, ${weight} as weight, ${searchDoc.writtenAt} as at from ${searchDoc} join ${issue} on ${issue.id} = ${searchDoc.issueId} where ${and(inArray(searchDoc.issueId, issueIds), ...where)} order by ${searchDoc.writtenAt} desc, ${searchDoc.id} desc`,
      );

/**
 * By item, the text among `texts` to quote and, when it lacks words another
 * holds, the one that adds most. The title, which every hit carries, is quoted
 * only when no other text matched. An item whose texts hold none of the words,
 * one named by its key or a decision found through a note it replaced, has its
 * description quoted, else its newest text.
 */
function passagesOf(
  db: Db,
  texts: Text[],
  terms: Term[],
): Map<string, Passage[]> {
  if (texts.length === 0) return new Map();
  const ids = JSON.stringify(texts.map((t) => t.id));
  // the + keeps the list from FTS5, which would look the whole expression up again for each id in it
  const holding = terms.map(
    ({ match }) =>
      new Set(
        db
          .all<{ id: number }>(
            sql`select rowid as id from search_text where search_text match ${match} and +rowid in (select value from json_each(${ids}))`,
          )
          .map((r) => r.id),
      ),
  );
  const quoted = new Map<string, Text[]>();
  for (const issueId of new Set(texts.map((t) => t.issueId))) {
    const own = texts.filter((t) => t.issueId === issueId);
    // what a text counts for by the words it holds, those of `but` left out
    const worth = (text: Text, but?: Text) =>
      sum(
        terms.map(({ worth }, i) =>
          holding[i]?.has(text.id) && !(but && holding[i]?.has(but.id))
            ? worth * text.weight
            : 0,
        ),
      );
    const best = (from: Text[], but?: Text) =>
      from.reduce<Text | undefined>(
        (a, b) => (worth(b, but) > (a ? worth(a, but) : 0) ? b : a),
        undefined,
      );
    const body = own.filter((t) => t.part !== "title");
    const first =
      best(body) ??
      best(own) ??
      body.find((t) => t.part === "description") ??
      own[0];
    if (first === undefined) continue;
    const second = best(body, first);
    quoted.set(issueId, second ? [first, second] : [first]);
  }
  const written = quotes(
    db,
    [...quoted.values()].flat().map((t) => t.id),
    terms.map((t) => t.match).join(" OR "),
  );
  return new Map(
    [...quoted].map(([issueId, own]) => [
      issueId,
      own.map((t) => written.get(t.id) as Passage),
    ]),
  );
}

/** By text id, the passage of each text around the words of `match`, with its author and date. */
function quotes(db: Db, docIds: number[], match: string): Map<number, Passage> {
  if (docIds.length === 0) return new Map();
  const rows = db
    .select({
      id: searchDoc.id,
      part: searchDoc.part,
      at: searchDoc.writtenAt,
      issueId: searchDoc.issueId,
      commentId: searchDoc.commentId,
      commenter: comment.sourceAuthor,
      author: issue.sourceAuthor,
      name: actor.displayName,
    })
    .from(searchDoc)
    .innerJoin(issue, eq(issue.id, searchDoc.issueId))
    .leftJoin(comment, eq(comment.id, searchDoc.commentId))
    .innerJoin(
      actor,
      sql`${actor.id} = coalesce(${comment.authorId}, ${issue.createdBy})`,
    )
    .where(inArray(searchDoc.id, docIds))
    .all();
  return new Map(
    rows.map(({ id, part, at, issueId, commentId, ...by }) => [
      id,
      {
        part,
        quote: quoteOf(db, id, match),
        by:
          part === "comment"
            ? (by.commenter ?? by.name)
            : (lastEditor(db, issueId, part) ?? by.author ?? by.name),
        at,
        commentId,
      },
    ]),
  );
}

function quoteOf(db: Db, id: number, match: string): string {
  // the driver binds a number as a real, and FTS5 ignores a rowid condition that isn't an integer: without the cast this quotes another item
  const found = db.get<{ quote: string } | undefined>(
    sql`select snippet(search_text, 0, '', '', '…', ${QUOTE_WORDS}) as quote from search_text where search_text match ${match} and rowid = cast(${id} as integer)`,
  );
  // the text of an item named by its key, or of a decision found through a note it replaced, may hold none of the words: quote its start
  const text =
    found?.quote ??
    db.get<{ body: string }>(
      sql`select substr(body, 1, ${QUOTE_CHARS * 2}) as body from search_source where id = ${id}`,
    ).body;
  const chars = [...text.replace(/\s+/g, " ").trim()];
  return chars.length <= QUOTE_CHARS
    ? chars.join("")
    : `${chars.slice(0, QUOTE_CHARS - 1).join("")}…`;
}

/** The name of whoever last changed this part of the item; undefined when nobody has since it was created. */
const lastEditor = (db: Db, issueId: string, part: SearchPart) =>
  db
    .select({ name: actor.displayName })
    .from(activityEvent)
    .innerJoin(actor, eq(actor.id, activityEvent.actorId))
    .where(
      and(
        eq(activityEvent.subjectId, issueId),
        eq(activityEvent.action, "issue.updated"),
        sql`json_type(${activityEvent.payload}, ${`$.${part}`}) is not null`,
      ),
    )
    .orderBy(sql`${activityEvent.seq} desc`)
    .limit(1)
    .get()?.name;
