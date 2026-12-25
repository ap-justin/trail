import { foldAscii } from "../../shared/tags.js";
import {
  type IssueStatus,
  issueStatuses,
  type ProjectHealth,
  projectHealths,
} from "../db/schema.js";
import { ValidationError } from "./errors.js";

export type Link = { url: string; title: string };
/** A link as sent: its url alone, or the url with a title. */
export type LinkInput = string | { url: string; title?: string };

export const linkFields = (sent: LinkInput): Exclude<LinkInput, string> =>
  typeof sent === "string" ? { url: sent } : sent;

const productKeyPattern = /^[A-Z0-9]{2,10}$/;

// the project table's slug CHECK, in the shape the agent surface states it
const slugPattern = /^[a-z0-9][a-z0-9-]{1,38}$/;
export const SLUG_MAX = 39;

/** A project slug as sent: trimmed and lowercased, then 2 to 39 of a-z, 0-9 and hyphens, not starting with one. */
export function validSlug(raw: string): string {
  const slug = raw.trim().toLowerCase();
  if (!slugPattern.test(slug)) {
    throw new ValidationError(
      `slug must be 2 to ${SLUG_MAX} lowercase letters, digits or hyphens, starting with a letter or digit, like launch-q4; got "${raw}". Leave slug out to derive one from the name`,
    );
  }
  return slug;
}

/** The slug a project's name gives: lowercased, each run of other characters one hyphen; "project" when nothing is left. */
export function slugOfName(name: string): string {
  const base = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX)
    .replace(/-+$/, "");
  return base.length >= 2 ? base : "project";
}

const datePattern = /^\d{4}-\d{2}-\d{2}$/;

/** A calendar day as YYYY-MM-DD, a real one (2026-02-30 is refused); null clears. */
export function validTargetDate(
  raw: string | null | undefined,
): string | null | undefined {
  if (raw == null) return raw;
  const day = raw.trim();
  const parsed = new Date(`${day}T00:00:00Z`);
  if (
    !datePattern.test(day) ||
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== day
  ) {
    throw new ValidationError(
      `targetDate must be a calendar day as YYYY-MM-DD, like 2026-12-01; got "${raw}". Send null to clear it`,
    );
  }
  return day;
}

// the product table's repo_url CHECK: https://github.com/<owner>/<name>, nothing after
const repoUrlPattern =
  /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** A GitHub repository URL, a trailing slash or .git dropped; null clears. */
export function validRepoUrl(
  raw: string | null | undefined,
): string | null | undefined {
  if (raw == null) return raw;
  const url = raw
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  if (url.length > 200 || !repoUrlPattern.test(url)) {
    throw new ValidationError(
      `repoUrl must be a GitHub repository as https://github.com/<owner>/<name>, like https://github.com/acme/trail; got "${raw}". Send null to clear it`,
    );
  }
  return url;
}

/** Per-issue set sizes outside an import; the schema caps a full replace, `withinIssueCap` the merged add form. */
export const ISSUE_LABELS_MAX = 50;
export const ISSUE_LINKS_MAX = 50;
/** Most items one note is about. */
export const NOTE_ABOUT_MAX = 50;
/** Most notes get_item lists about one item; list_items with about pages the rest. */
export const ITEM_NOTES_MAX = 50;
/** Hits on a page of a search, fewer than a list's rows: each carries up to two passages, which a bot reads into its context. */
export const SEARCH_LIMIT = { byDefault: 10, max: 50 } as const;
/** Most words of a query a search looks up. */
export const SEARCH_WORDS_MAX = 16;

export function withinIssueCap<T>(set: T[], what: "labels" | "links"): T[] {
  const [max, remove] =
    what === "labels"
      ? [ISSUE_LABELS_MAX, "removeLabels"]
      : [ISSUE_LINKS_MAX, "removeLinks"];
  if (set.length > max) {
    throw new ValidationError(
      `the issue would have ${set.length} ${what}, over the limit of ${max}: remove some with ${remove} in the same patch`,
    );
  }
  return set;
}

export function nonBlank(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed === "") throw new ValidationError(`${field} must not be empty`);
  return trimmed;
}

/** In characters, as the issue_waiting_on_check and issue_ask_check CHECKs count them (SQLite's length()). */
export const WAITING_ON_MAX = 60;
export const ASK_MAX = 280;
/** In characters too; the count is held by the issue_choices_check CHECK, the length here alone. */
export const CHOICE_MAX = 40;
export const CHOICES_MIN = 2;
export const CHOICES_MAX = 4;

const characters = (text: string) => [...text].length;

/** A waiting_on as stored: trimmed, the casing kept, free text never matched to an actor. */
export function validWaitingOn(raw: string): string {
  const name = raw.trim();
  if (name === "") {
    throw new ValidationError(
      "waiting_on is blank: send the name of the person the item waits on, like Sam, or null to stop waiting",
    );
  }
  const length = characters(name);
  if (length > WAITING_ON_MAX) {
    throw new ValidationError(
      `waiting_on is ${length} characters, and a name holds at most ${WAITING_ON_MAX}: send the person's name alone, like Sam, and put what you need from them in ask`,
    );
  }
  return name;
}

/** The longest a product's overview runs, in characters of its JSON. */
export const OVERVIEW_MAX = 8000;
/** How far back an overview lists finished work, in days. */
export const OVERVIEW_FINISHED_DAYS = 14;

/** In characters: a name, or a few. */
export const DECIDED_BY_MAX = 100;

/** Who decided, as stored: trimmed, free text never matched to an actor. */
export function validDecider(raw: string): string {
  const name = raw.trim();
  if (name === "") {
    throw new ValidationError(
      "decided_by is missing: name who decided, like Sam, or send comment, the id of the comment that holds the decision, to take its author",
    );
  }
  const length = characters(name);
  if (length > DECIDED_BY_MAX) {
    throw new ValidationError(
      `decided_by is ${length} characters, and holds at most ${DECIDED_BY_MAX}: send the name alone, and put the rest in reason`,
    );
  }
  return name;
}

/** An ask as stored: trimmed, 1 to `ASK_MAX` characters. */
export function validAsk(raw: string): string {
  const ask = raw.trim();
  if (ask === "") {
    throw new ValidationError(
      "ask is blank: send one sentence on what the person has to do, like Choose the bucket's region",
    );
  }
  const length = characters(ask);
  if (length > ASK_MAX) {
    throw new ValidationError(
      `ask is ${length} characters, and an ask holds at most ${ASK_MAX}: send one sentence on what the person has to do, and put the detail in a comment (add_comment)`,
    );
  }
  return ask;
}

/** In characters, as the issue_parked_reason_check CHECK counts them. */
export const PARKED_REASON_MAX = 280;
/** A year, a leap one too, so the same day next year is always in reach. */
export const PARKED_DAYS_MAX = 366;

/** A parked_reason as stored: trimmed, one line, 1 to `PARKED_REASON_MAX` characters. */
export function validParkedReason(raw: string): string {
  const reason = raw.trim();
  if (reason === "") {
    throw new ValidationError(
      "parked_reason is blank: send one line on why the item can't go on before then, like The price check runs on Jan 5",
    );
  }
  const length = characters(reason);
  if (length > PARKED_REASON_MAX) {
    throw new ValidationError(
      `parked_reason is ${length} characters, and one holds at most ${PARKED_REASON_MAX}: send one line, and put the detail in a comment (add_comment)`,
    );
  }
  if (/[\r\n\u2028\u2029]/.test(reason)) {
    throw new ValidationError(
      "parked_reason must be one line: take the line breaks out, and put the detail in a comment (add_comment)",
    );
  }
  return reason;
}

/** Refuses a parked_until that is not after `now`, or further off than `PARKED_DAYS_MAX`. */
export function checkParkedUntil(until: Date, now: Date): void {
  if (until <= now) {
    throw new ValidationError(
      `parked_until ${until.toISOString()} has passed, and it is ${now.toISOString()} now: send a later time, or leave the item unparked if it can go on`,
    );
  }
  if (until.getTime() - now.getTime() > PARKED_DAYS_MAX * 24 * 3_600_000) {
    throw new ValidationError(
      `parked_until ${until.toISOString()} is over a year away: send a time within a year of now, and move it on then if the item still can't go on`,
    );
  }
}

/** An ask's choices as stored: `CHOICES_MIN` to `CHOICES_MAX` trimmed labels, no two the same in any case. */
export function validChoices(raw: string[]): string[] {
  if (raw.length < CHOICES_MIN || raw.length > CHOICES_MAX) {
    throw new ValidationError(
      `an ask offers ${CHOICES_MIN} to ${CHOICES_MAX} choices, and this one has ${raw.length}: send that many, or leave choices out for a written answer`,
    );
  }
  const choices = raw.map((c) => c.trim());
  for (const choice of choices) {
    if (choice === "") {
      throw new ValidationError(
        "one of the choices is blank: send the words the person picks, like Frankfurt",
      );
    }
    const length = characters(choice);
    if (length > CHOICE_MAX) {
      throw new ValidationError(
        `a choice is ${length} characters, and one holds at most ${CHOICE_MAX}: send a shorter one, and put the detail in ask or a comment (add_comment)`,
      );
    }
  }
  if (new Set(choices.map(foldAscii)).size < choices.length) {
    throw new ValidationError(
      "choices holds the same choice twice: send choices that differ by more than their casing",
    );
  }
  return choices;
}

/** In characters, as the issue_result_check CHECK counts them. */
export const RESULT_MAX = 500;

/** A result as stored: trimmed, 1 to `RESULT_MAX` characters. */
export function validResult(raw: string): string {
  const result = raw.trim();
  if (result === "") {
    throw new ValidationError(
      "result is blank: send how the item ended, like Exports now include archived items, or null to clear it",
    );
  }
  const length = characters(result);
  if (length > RESULT_MAX) {
    throw new ValidationError(
      `result is ${length} characters, and a result holds at most ${RESULT_MAX}: send how the item ended in a sentence or two, and put the detail in a comment (add_comment)`,
    );
  }
  return result;
}

/** In UTF-16 code units, as zod's `.max` counts, so the API schema and the service agree. */
export const BOT_TITLE_MAX = 40;

// controls (NUL included: SQLite's length() stops at it), line and paragraph separators, bidi embeddings, overrides and isolates
const titleHiddenFormatting = /[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/u;
// what draws nothing: default-ignorable (soft hyphen, zero-width, marks, variation selectors,
// tags), format, control and separator code points, and the blank Hangul and braille fillers;
// a title needs one other character, and zero-width joiners stay legal beside it for emoji
const titleNoVisibleCharacter =
  /^[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Z}\u2800\u3164\u115F\u1160\uFFA0]*$/u;

/**
 * Why an already-trimmed title can't be shown as a one-line plain-text role, or
 * undefined when it can. Shared by the API schema and `validBotTitle`.
 */
export function botTitleCharacterProblem(title: string): string | undefined {
  if (titleHiddenFormatting.test(title)) {
    return "title must be plain text on one line: no control, line-break or bidi characters";
  }
  if (titleNoVisibleCharacter.test(title)) {
    return "title must have a visible character";
  }
  return undefined;
}

/** A bot's title, trimmed of whitespace of every kind at both ends (the database's trim strips spaces alone). */
export function validBotTitle(raw: string): string {
  const title = raw.trim();
  if (title === "") throw new ValidationError("title must not be blank");
  if (title.length > BOT_TITLE_MAX) {
    throw new ValidationError(
      `title must be at most ${BOT_TITLE_MAX} characters; got ${title.length}`,
    );
  }
  const problem = botTitleCharacterProblem(title);
  if (problem) throw new ValidationError(problem);
  return title;
}

export function validStatus(status: string): IssueStatus {
  if (!(issueStatuses as readonly string[]).includes(status)) {
    throw new ValidationError(
      `status must be one of ${issueStatuses.join(", ")}`,
    );
  }
  return status as IssueStatus;
}

/** Both ways to send several statuses, as the refusal of an unknown one shows them. */
export const STATUS_FILTER_HELP = `status takes any of ${issueStatuses.join(", ")}: one, or several as an array or "open,in_progress"`;

/** The statuses a list is filtered by: one, an array of them, or several in one string set apart by commas. */
export function validStatusFilter(
  status: string | readonly string[],
): IssueStatus[] {
  const sent = typeof status === "string" ? status.split(",") : status;
  return sent.map((one) => {
    const name = one.trim();
    if (!(issueStatuses as readonly string[]).includes(name)) {
      throw new ValidationError(`${STATUS_FILTER_HELP}; got "${name}"`);
    }
    return name as IssueStatus;
  });
}

const timePattern =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** A moment as an ISO time with its offset: without one it would read as the server's own zone. */
export function validTime(raw: string, name: string): Date {
  const time = new Date(raw.trim());
  if (!timePattern.test(raw.trim()) || Number.isNaN(time.getTime())) {
    throw new ValidationError(
      `${name} must be an ISO time with Z or an offset, like 2026-12-01T09:00:00Z; got "${raw}"`,
    );
  }
  return time;
}

export function validHealth(health: string): ProjectHealth {
  if (!(projectHealths as readonly string[]).includes(health)) {
    throw new ValidationError(
      `health must be one of ${projectHealths.join(", ")}`,
    );
  }
  return health as ProjectHealth;
}

export function validProductKey(raw: string): string {
  const key = raw.trim().toUpperCase();
  if (!productKeyPattern.test(key)) {
    throw new ValidationError(
      `key must be 2 to 10 letters A-Z or digits, like TRL; got "${raw}"`,
    );
  }
  return key;
}

export function validPriority(
  priority: number | undefined,
): number | undefined {
  if (priority === undefined) return undefined;
  if (!Number.isInteger(priority) || priority < 0 || priority > 4) {
    throw new ValidationError(
      "priority must be 0 (none), 1 (urgent), 2 (high), 3 (medium) or 4 (low)",
    );
  }
  return priority;
}

export function validEstimate(
  estimate: number | null | undefined,
): number | null | undefined {
  if (estimate == null) return estimate;
  if (!Number.isFinite(estimate) || estimate < 0) {
    throw new ValidationError("estimate must be a number of hours, 0 or more");
  }
  return estimate;
}

export function optionalRef(ref: string | null | undefined): string | null {
  return ref == null ? null : nonBlank(ref, "externalRef");
}

/**
 * A label name as the labels unique index compares it: SQLite's nocase folds
 * A-Z only, so "Foo" and "foo" are one label and "Équipe" and "équipe" two.
 */
export const labelKey = foldAscii;

/** Trimmed names, a repeat (in ASCII case, see `labelKey`) dropped. */
export function validLabelNames(names: string[]): string[] {
  const seen = new Map<string, string>();
  for (const raw of names) {
    const name = nonBlank(raw, "label name");
    if (!seen.has(labelKey(name))) seen.set(labelKey(name), name);
  }
  return [...seen.values()];
}

export function validLinks(links: LinkInput[]): Link[] {
  const urls = new Set<string>();
  return links.map((sent) => {
    const link = linkFields(sent);
    const url = nonBlank(link.url, "link url");
    if (urls.has(url)) {
      throw new ValidationError(`links lists ${url} twice: send each url once`);
    }
    urls.add(url);
    const title = (link.title ?? "").trim();
    return { url, title: title === "" ? url : title };
  });
}

export const isClosed = (status: IssueStatus) =>
  status === "done" || status === "canceled";

/** When an issue in `status` was completed: kept while it stays closed, `now` once it closes, null while open. */
export function completedAtOf(
  status: IssueStatus,
  current: Date | null,
  now: Date,
): Date | null {
  return isClosed(status) ? (current ?? now) : null;
}
