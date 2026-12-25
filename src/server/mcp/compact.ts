import type { z } from "zod";
import type { IssueView, itemUpdateSchema } from "../../shared/schemas.js";
import { toIssue, withUpdateNotes } from "../api/serialize.js";
import type {
  Bot,
  Issue,
  NamedActivityEntry,
  NamedProduct,
  ProductView as Product,
} from "../service/index.js";

// What the tools that take full answer without it: a bot reads the whole answer into its context, so
// each row names the thing and what decides the next step, and a get or full: true reads the rest.

/** The longest a description or an event's text runs in a compact row, in characters, its "…" included. */
export const COMPACT_TEXT_MAX = 200;

/** `text` on one line, cut at `COMPACT_TEXT_MAX`. */
function lineOf(text: string): string {
  // by code point, so a cut never leaves half a surrogate pair
  const chars = [...text.replace(/\s+/g, " ").trim()];
  return chars.length <= COMPACT_TEXT_MAX
    ? chars.join("")
    : `${chars.slice(0, COMPACT_TEXT_MAX - 1).join("")}…`;
}

export function toCompactItem(row: Issue) {
  return {
    key: row.key,
    type: row.type,
    title: row.title,
    status: row.status,
    workflowState: row.workflowState,
    priority: row.priority,
    assignee: row.assignee?.name ?? null,
    waitingOn: row.waitingOn,
    ask: row.ask,
    ...(row.choices && { choices: row.choices }),
    ...(row.result !== null && { result: row.result }),
    ...(row.parkedUntil && { parkedUntil: row.parkedUntil.toISOString() }),
    blockedBy: row.blockedBy.map((b) => b.key),
    // without it, an item blocked only by items out of reach would read as blocked by nothing
    ...(row.hiddenBlockers > 0 && { hiddenBlockers: row.hiddenBlockers }),
    projects: row.projects.map((p) => p.slug),
    ...(row.decision && {
      decidedBy: row.decision.decidedBy,
      decidedAt: row.decision.decidedAt.toISOString(),
    }),
    ...(row.replacedBy && { replacedBy: row.replacedBy.key }),
    updatedAt: row.updatedAt.toISOString(),
    // not `description`, so no bot takes the cut text for the whole and writes it back
    descriptionPreview: lineOf(row.description),
  };
}

type ItemUpdate = z.infer<typeof itemUpdateSchema>;

/** The item's fields that each argument of update_item changes, beyond those every confirmation carries. */
const changedBy: Record<keyof ItemUpdate, (keyof IssueView)[]> = {
  title: [],
  status: [],
  assignee: [],
  description: ["description"],
  type: ["type"],
  priority: ["priority"],
  estimate: ["estimate"],
  labels: ["labels"],
  addLabels: ["labels"],
  removeLabels: ["labels"],
  links: ["links"],
  addLinks: ["links"],
  removeLinks: ["links"],
  about: ["about"],
  addAbout: ["about"],
  removeAbout: ["about"],
  dependsOn: ["dependsOn"],
  addDependsOn: ["dependsOn"],
  removeDependsOn: ["dependsOn"],
  waiting_on: ["ask", "choices"],
  ask: ["ask", "choices"],
  choices: ["choices"],
  parked_until: ["parkedReason"],
  parked_reason: ["parkedReason"],
  comment: [],
  // every confirmation carries a result the item has; a null sent comes back as null too
  result: ["result"],
};

/** The updated item as a short confirmation: where it stands, the saved value of every field `patch` set, and the id of the comment it posted. */
export function toUpdateConfirmation(
  row: Issue & { skippedLabels?: string[]; commentId?: string },
  patch: ItemUpdate,
) {
  const view = toIssue(row);
  const changed = (Object.keys(patch) as (keyof ItemUpdate)[])
    .filter((name) => patch[name] !== undefined)
    .flatMap((name) => changedBy[name]);
  return withUpdateNotes(
    {
      key: view.key,
      title: view.title,
      status: view.status,
      assignee: view.assignee?.name ?? null,
      workflowState: view.workflowState,
      waitingOn: view.waitingOn,
      ...(view.result !== null && { result: view.result }),
      ...(view.parkedUntil && { parkedUntil: view.parkedUntil }),
      updatedAt: view.updatedAt,
      ...Object.fromEntries(changed.map((field) => [field, view[field]])),
    },
    row,
  );
}

/** `value` with every text in it on one line and cut. */
function shortened(value: unknown): unknown {
  if (typeof value === "string") return lineOf(value);
  if (Array.isArray(value)) return value.map(shortened);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, inner]) => [name, shortened(inner)]),
  );
}

const isEmpty = (value: unknown) =>
  value === null ||
  value === "" ||
  (Array.isArray(value) && value.length === 0);

/** What an event's payload says of its item that the row's own `item` and `product` already say. */
const saidByItem = ["key", "title", "product", "issueId"];

export function toCompactEvent(row: NamedActivityEntry) {
  return {
    actor: row.actor?.name ?? null,
    action: row.action,
    item: row.item,
    product: row.productKey,
    projectSlug: row.projectSlug,
    payload: Object.fromEntries(
      Object.entries(row.payload)
        .filter(
          ([name, value]) =>
            !isEmpty(value) &&
            // a rename's {from, to} stays: only the plain value repeats the item
            !(
              row.item !== null &&
              typeof value === "string" &&
              saidByItem.includes(name)
            ),
        )
        .map(([name, value]) => [name, shortened(value)]),
    ),
    createdAt: row.createdAt.toISOString(),
  };
}

export function toCompactBot(row: Bot) {
  return {
    id: row.id,
    name: row.displayName,
    title: row.title,
    wakes: row.wakes,
  };
}

/** A product to pick by key or name; one named only through a project has no kind or owner to show. */
export function toCompactProduct(row: Product | NamedProduct) {
  return "createdBy" in row
    ? {
        key: row.key,
        name: row.name,
        kind: row.kind,
        owner: row.owner?.name ?? null,
      }
    : { key: row.key, name: row.name };
}
