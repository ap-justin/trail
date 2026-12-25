import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  notInArray,
  type SQL,
  sql,
} from "drizzle-orm";
import type { z } from "zod";
import type { BotAccessScopeInput } from "../../shared/schemas.js";
import { foldAscii } from "../../shared/tags.js";
import type { Db } from "../db/client.js";
import { newId } from "../db/id.js";
import type { ActorKind, ApiKeyAction, ProductKind } from "../db/schema.js";
import {
  activityEvent,
  actorPhoto,
  actor as actorTable,
  apiKey,
  apiKeyProduct,
  apiKeyProject,
  comment,
  decision,
  type IssueStatus,
  type IssueType,
  issue,
  issueDependency,
  issueLabel,
  issueLink,
  itemInbox,
  label,
  noteAbout,
  noteReplacement,
  noteStatuses,
  type ProjectHealth,
  product,
  productKeyAlias,
  productStatusUpdate,
  project,
  projectItem,
  projectProduct,
  projectStatusUpdate,
  searchDoc,
  type WebhookSubscriptionKind,
  webhookSubscription,
} from "../db/schema.js";
import type {
  ActivityEvent,
  EventBus,
  ItemNotice,
  WorkflowNotice,
} from "../events/bus.js";
import type { FileStore } from "../files/store.js";
import type {
  PullRequestState,
  PullRequests,
} from "../github/pull-requests.js";
import { enqueueIssueEndMail } from "../issue-end-mail/outbox.js";
import { checkWebhookUrl, UnsafeUrlError } from "../webhooks/address.js";
import { openSecret, sealSecret } from "../webhooks/secret.js";
import { sendWebhook } from "../webhooks/send.js";
import {
  type BotAccessRequestCreated,
  createBotAccessScopeEditRequest,
} from "./bot-access.js";
import { wakingBots } from "./bot-reach.js";
import {
  commentHeard,
  type Decision,
  type DecisionParts,
  decisionParts,
  similarNotes,
} from "./decisions.js";
import {
  ConflictError,
  ForbiddenActionError,
  ForbiddenError,
  ForbiddenScopeError,
  NotFoundError,
  RateLimitedError,
  ValidationError,
} from "./errors.js";
import {
  createFiles,
  type FileView,
  filesOf,
  postFiles,
  validFileIds,
} from "./files.js";
import {
  type IdempotentRequest,
  replayOf,
  storeResult,
  validIdempotencyKey,
} from "./idempotency.js";
import {
  type ImportCounts,
  type ImportPayload,
  type importedEventPayload,
  type NormalComment,
  type NormalImport,
  type NormalIssue,
  normalImport,
  zeroCounts,
} from "./import.js";
import { enqueueItemNotices, type Told, takenFrom } from "./item-notices.js";
import { exactRank, itemMatches } from "./item-search.js";
import {
  type Actor,
  andList,
  type HandlerView,
  handlerOf,
  type KeyScope,
  scopedMessagePeerIds,
} from "./keys.js";
import { createMessaging } from "./messages.js";
import { type Overview, overviewOf } from "./overview.js";
import {
  decodeFeedCursor,
  decodeSearchCursor,
  encodeFeedCursor,
  encodeSearchCursor,
  type FeedFilters,
  type Page,
  type PageQuery,
  page,
  pageLimit,
} from "./paging.js";
import { clearActorPhoto, photoUrl, setActorPhoto } from "./photos.js";
import { forStep, type PlanStep, planSteps } from "./plan.js";
import { formerKeys, productKeyed } from "./product-keys.js";
import {
  type ProjectProgress,
  progressItems,
  projectProgress,
} from "./progress.js";
import { queueQuietNotices, quietAt } from "./quiet.js";
import { findItems, type Passage } from "./search.js";
import type { Tx } from "./tx.js";
import {
  checkParkedUntil,
  completedAtOf,
  ITEM_NOTES_MAX,
  isClosed,
  type Link,
  type LinkInput,
  labelKey,
  linkFields,
  NOTE_ABOUT_MAX,
  nonBlank,
  optionalRef,
  SEARCH_LIMIT,
  SLUG_MAX,
  slugOfName,
  validAsk,
  validBotTitle,
  validChoices,
  validDecider,
  validEstimate,
  validHealth,
  validLabelNames,
  validLinks,
  validParkedReason,
  validPriority,
  validProductKey,
  validRepoUrl,
  validResult,
  validSlug,
  validStatus,
  validStatusFilter,
  validTargetDate,
  validTime,
  validWaitingOn,
  withinIssueCap,
} from "./validate.js";
import {
  amongProducts,
  eventForReach,
  eventsReached,
  itemsReached,
  noIssue,
  noProduct,
  noProductToFileOn,
  noProject,
  noteOnIssueRoute,
  productsNamed,
  projectsReached,
  type Reach,
  reachOfScope,
} from "./visible.js";
import {
  countOwn,
  createPingLimiter,
  dropOwnPendingDeliveries,
  enqueueDeliveries,
  insertSubscription,
  PING_LIMIT,
  PING_WINDOW_MS,
  resume,
  setFollows,
  validSecret,
  WEBHOOK_PRODUCTS_MAX,
  WEBHOOKS_PER_BOT_MAX,
  type Webhook,
  type WebhookSettings,
  webhooksOf,
} from "./webhooks.js";
import {
  type ActiveWorkflowState,
  activeWorkflowStates,
  type DependencyRef,
  dependenciesOf,
  deriveWorkflowState,
  emptyWorkflowCounts,
  findDependencyCycle,
  ITEM_DEPENDENCIES_MAX,
  type ItemWorkflowState,
  noDependencies,
  PROJECT_ORDER_MAX,
  type ProjectWorkflow,
  projectWorkflow,
  projectWorkflowCounts,
  type WorkflowCounts,
  workflowStateIs,
} from "./workflow.js";

export type {
  ImportComment,
  ImportCounts,
  ImportIssue,
  ImportPayload,
  ImportStatusUpdate,
} from "./import.js";
export { importedEventPayload } from "./import.js";
export type { Actor } from "./keys.js";
export type {
  BotRef,
  MarkReadResult,
  Message,
  SentMessage,
} from "./messages.js";
export type { Page, PageQuery } from "./paging.js";
export { PLAN_REF_MAX, PLAN_STEPS_MAX, type PlanStep } from "./plan.js";
export type { Link, LinkInput } from "./validate.js";

/**
 * Who a call acts as. A bot key's `scope` limits what it reaches; a person
 * carries none, and /api/web applies their visibility before calling.
 */
export type ActingActor = Pick<Actor, "id" | "kind"> & {
  /** the key the call came with; none for a person */
  keyId?: string;
  scope?: KeyScope;
};
/** An actor with the URL of its photo, null without one. */
export type ActorWithPhoto = Actor & { photoUrl: string | null };
/** The actor `id` names in `refs` by name alone; null for none. */
const nameOf = (refs: Map<string, ActorRef>, id: string | null) => {
  const ref = id === null ? undefined : refs.get(id);
  return ref ? { name: ref.name } : null;
};
/** A bot as list_bots shows it: its handler by name alone. */
export type Bot = ActorWithPhoto & {
  handler: { name: string } | null;
  wakes: boolean;
};
export type Product = typeof product.$inferSelect;
export type ProjectRow = typeof project.$inferSelect;
type IssueRow = typeof issue.$inferSelect;
/** A bot or person as a row names it. */
export type ActorRef = { id: string; name: string; kind: ActorKind };
/**
 * An item with its key (as in TRL-12), its product's key, label names A to Z,
 * links in the order set, its assignee, and the projects it belongs to (all
 * visible to whoever sees the item: each draws from the item's product).
 */
export type Issue = IssueRow & {
  key: string;
  productKey: string;
  labels: string[];
  /** pr: a pull request link's cached state, see `withPullRequests` */
  links: (Link & { pr?: PullRequestState })[];
  assignee: ActorRef | null;
  /** the person the issue was filed for, by name alone: never their id or address */
  filedFor: { name: string } | null;
  projects: { slug: string; name: string }[];
  /** On a bot's get_item: why its key reaches the item; see `ItemAccess`. */
  access?: ItemAccess;
  /** On a note: the items it is about that the caller reaches, in key order. */
  about?: ItemRef[];
  /** On a note that is a decision; see `Decision`. */
  decision?: Decision;
  /** On a note a decision replaced: that decision, when the caller reaches it. */
  replacedBy?: ItemRef;
  /** On get_item: the newest current notes about the item that the caller reaches, newest first. */
  notes?: ItemRef[];
  /** On get_item: every note about the item that the caller reaches, per status. */
  notesCount?: NoteCounts;
  /** Derived live workflow state; null on a note. */
  workflowState: ItemWorkflowState | null;
  /** Reachable prerequisite items this item depends on, in key order. */
  dependsOn: DependencyRef[];
  /** Reachable unfinished prerequisite items blocking this item, in key order. */
  blockedBy: DependencyRef[];
  /** Reachable downstream items that depend on this item, in key order. */
  blocks: DependencyRef[];
  /** Count of unfinished prerequisites the caller cannot reach. */
  hiddenBlockers: number;
};

/** An item as another item names it. */
export type ItemRef = {
  key: string;
  title: string;
  type: IssueType;
  status: IssueStatus;
};

/**
 * Why a bot key reaches an item, the strongest grant first: its product
 * grant covers the item's product (an unrestricted key's too), a project it
 * lists holds the item, or a project drawing from one of its products holds
 * it, which lets the key read the item and comment on it and nothing else.
 */
export type ItemAccess = "product" | "project" | "via_project";

/** An item the product's own bot creates is a todo; anyone else's is an issue. */
const legacyTypeOf = (target: Product, creatorId: string): IssueType =>
  target.ownerId === creatorId ? "todo" : "issue";

const aType = (type: IssueType) =>
  type === "issue" ? "an issue" : `a ${type}`;

/** The types of the items someone works on: everything but notes. */
const workTypes = ["issue", "todo"] as const satisfies readonly IssueType[];

/** The status each type of item is created in. */
const startStatus = {
  issue: "triage",
  todo: "open",
  note: "current",
} as const satisfies Record<IssueType, IssueStatus>;

type CommentRow = typeof comment.$inferSelect;
/** A comment with its files, in the order posted. */
export type Comment = CommentRow & { files: FileView[] };
export type Label = typeof label.$inferSelect;
/** A status update on a product or on a project: exactly one of the two is set. */
export type StatusUpdate = {
  id: string;
  productId: string | null;
  productKey: string | null;
  projectId: string | null;
  projectSlug: string | null;
  authorId: string;
  body: string;
  health: ProjectHealth;
  externalRef: string | null;
  sourceAuthor: string | null;
  createdAt: Date;
};

/** A product with its owner bot. */
export type ProductView = Product & { owner: ActorRef | null };

/** A product the actor reaches only through a project: what it may name, and no more. */
export type NamedProduct = Pick<Product, "id" | "key" | "name">;

export type NoteStatus = (typeof noteStatuses)[number];
/** A status an issue or a todo takes. */
export type WorkStatus = Exclude<IssueStatus, NoteStatus>;
/** Issues and todos per status; notes are counted apart, in `NoteCounts`. */
export type ItemCounts = Record<WorkStatus, number>;
export type NoteCounts = Record<NoteStatus, number>;

export const isNoteStatus = (status: IssueStatus): status is NoteStatus =>
  (noteStatuses as readonly IssueStatus[]).includes(status);

/** Whether a write sends no priority or estimate but a note's own, priority 0 and estimate null, as get_item shows them. */
const holdsANotesRank = (sent: {
  priority?: number;
  estimate?: number | null;
}): boolean =>
  (sent.priority === undefined || sent.priority === 0) &&
  (sent.estimate === undefined || sent.estimate === null);

/**
 * A project as one caller sees it: only the products it reaches, `hiddenProducts`
 * when the project draws from others, and counts over the items of reachable
 * products alone.
 */
export type ProjectView = ProjectRow & {
  lead: ActorRef;
  products: { id: string; key: string; name: string }[];
  hiddenProducts: boolean;
  counts: ItemCounts;
  workflowCounts: WorkflowCounts;
  notes: NoteCounts;
  latestStatusUpdate: (StatusUpdate & { author: ActorRef }) | null;
  /** On a project read (get_project) only, over the same items as `counts`. */
  progress?: ProjectProgress;
  /** On a project read or reorder only, its live execution workflow. */
  workflow?: ProjectWorkflow;
};

/** A product as get_product reads it: with its notes per status. */
export type ProductDetail = ProductView & { notes: NoteCounts };

/**
 * What `get_project` and `update_project` found: a project, or a product by
 * the legacy meaning, named only (`P` widened to `NamedProduct`) where a read
 * reaches it only through a project.
 */
export type ProjectOrProduct<
  P extends ProductView | NamedProduct = ProductView,
> = { kind: "project"; project: ProjectView } | { kind: "product"; product: P };

/** Every create takes these; a repeat with the same key returns the first result. */
export type WriteOptions = { idempotencyKey?: string };

export type ProductInput = {
  name: string;
  key: string;
  description?: string;
  externalRef?: string | null;
  repoUrl?: string | null;
  /** a bot's id or name; the caller by default */
  owner?: string | null;
  kind?: ProductKind;
};
/** A team as its own bot creates it with create_team. */
export type TeamInput = Pick<ProductInput, "name" | "key" | "description">;
export type ProductPatch = {
  name?: string;
  description?: string;
  repoUrl?: string | null;
  /** a bot's id or name; null leaves the product without an owner */
  owner?: string | null;
  kind?: ProductKind;
  /** the key it leaves keeps naming it */
  key?: string;
};
/** An item to create. `product` takes the product's key or id. */
export type ItemInput = {
  product?: string;
  /** an issue's project, by slug: the issue joins it as it is filed */
  project?: string;
  title: string;
  description?: string;
  /** a bot's id or name, or a person's id */
  assignee?: string | null;
  estimate?: number | null;
  priority?: number;
  labels?: string[];
  links?: LinkInput[];
  externalRef?: string | null;
  /** a note's: keys of the items it is about */
  about?: string[];
  /** a todo's or issue's: keys of prerequisite items it depends on */
  dependsOn?: string[];
  /** an issue's: "handler" files it for the calling bot's handler */
  filed_for?: "handler";
  /** a todo's or issue's: the person it waits on from the start, as free text; set with `ask` */
  waitingOn?: string;
  /** what that person has to do */
  ask?: string;
  /** the choices the ask offers; only sent with `ask` */
  choices?: string[];
};
/** A decision to record: a note titled `decision`, with `reason` as its description. */
export type DecisionInput = {
  product?: string;
  project?: string;
  /** what was decided, in one line */
  decision: string;
  reason: string;
  /** left out, the author of `comment` */
  decidedBy?: string;
  /** an ISO time; left out, when `comment` was posted, else now */
  decidedAt?: string;
  /** the id of the comment that holds the decision: it also gives `about` and, without `project`, `product`, each unless sent */
  comment?: string;
  /** keys of the items it applies to */
  about?: string[];
  /** keys of the current notes it replaces */
  replaces?: string[];
  /** true records it beside the similar notes that would refuse it */
  separate?: boolean;
};
/** Todos to create together. `product` takes the product's key or id, `project` a slug. */
export type PlanInput = {
  product?: string;
  /** the project every step joins */
  project?: string;
  steps: PlanStep[];
};
/** The todos a plan created, in the order sent, as they stood then. */
export type Plan = {
  productId: string;
  items: (Pick<Issue, "id" | "key" | "title" | "workflowState"> & {
    ref: string;
  })[];
};
/** How the legacy create and list name a product: `projectId`, or `project` or `product`, its aliases. */
export type LegacyProductRef = {
  projectId?: string;
  project?: string;
  product?: string;
};

/** The product's id or key a legacy call named, under whichever spellings it used; two spellings with different values are refused. */
export function legacyProduct(ref: LegacyProductRef): string | undefined {
  const sent = new Set(
    [ref.projectId, ref.project, ref.product].filter(
      (value) => value !== undefined,
    ),
  );
  if (sent.size > 1) {
    throw new ValidationError(
      "send one of projectId, project or product: they name the same product, and two different values are ambiguous",
    );
  }
  return [...sent][0];
}

/** The legacy create: `projectId` (or an alias) takes the product's id or key. */
export type IssueInput = LegacyProductRef & {
  title: string;
  description?: string;
  assigneeId?: string | null;
  estimate?: number | null;
  priority?: number;
  labels?: string[];
  links?: LinkInput[];
  externalRef?: string | null;
  filed_for?: "handler";
};
export type IssuePatch = {
  type?: IssueType;
  title?: string;
  description?: string;
  status?: IssueStatus;
  /** a bot's id or name, or a person's id; null unassigns an issue */
  assigneeId?: string | null;
  /** null clears */
  estimate?: number | null;
  priority?: number;
  /** replaces the item's labels */
  labels?: string[];
  /** replaces the item's links */
  links?: LinkInput[];
  /** added to the item's labels; refused beside `labels` */
  addLabels?: string[];
  /** removed from the item's labels, matched ignoring the case of A-Z; refused beside `labels` */
  removeLabels?: string[];
  /** added to the item's links, a url already there taking the new title; refused beside `links` */
  addLinks?: LinkInput[];
  /** urls of links to remove; refused beside `links` */
  removeLinks?: string[];
  /** a note's: replaces the items it is about, by key */
  about?: string[];
  /** added to the items a note is about; refused beside `about` */
  addAbout?: string[];
  /** removed from the items a note is about; refused beside `about` */
  removeAbout?: string[];
  /** replaces prerequisite items this item depends on; refused on a note */
  dependsOn?: string[];
  /** adds prerequisite items; refused beside `dependsOn` or on a note */
  addDependsOn?: string[];
  /** removes prerequisite items; refused beside `dependsOn` or on a note */
  removeDependsOn?: string[];
  /** the person the item waits on, as free text; set with `ask`, and null stops the wait */
  waitingOn?: string | null;
  /** what the person has to do; alone, it replaces the ask of an item already waiting */
  ask?: string;
  /** posted on the item in the same write, before its fields change */
  comment?: string;
  /** the choices the ask offers; only sent with `ask`, and an ask sent without them offers none */
  choices?: string[];
  /** how the item ended, on one that is or becomes done or canceled; null clears it */
  result?: string | null;
  /** an ISO time: the item can't go on before it; set with `parkedReason`, and null unparks it */
  parkedUntil?: string | null;
  /** why it can't; alone, it replaces the reason of an item already parked */
  parkedReason?: string;
};
export type CommentInput = {
  issueId: string;
  /** may be left out or blank beside files */
  body?: string;
  externalRef?: string | null;
  /** the caller's own uploads to this item, in the order to show them */
  fileIds?: string[];
};
export type AnswerInput = {
  issueId: string;
  /** the names the item may wait on this person by */
  names: string[];
  /** the ask answered, by its waitingSince as the person saw it */
  waitingSince: Date;
  /** one of the ask's choices, or an answer in the person's own words */
  answer: { choice: string } | { body: string };
};
/** Exactly one of `product` (key or id) and `project` (slug). */
export type StatusTarget = { product?: string; project?: string };
export type StatusUpdateInput = StatusTarget & {
  body: string;
  health: ProjectHealth;
  externalRef?: string | null;
};
export type LabelInput = { productId: string; name: string };
export type ProjectInput = {
  name: string;
  slug?: string;
  goal?: string;
  /** a bot's id or name; the caller by default */
  lead?: string;
  targetDate?: string | null;
  /** product keys; the caller's own product when it has exactly one */
  products?: string[];
};
export type ProjectPatch = {
  name?: string;
  goal?: string;
  lead?: string;
  /** null clears */
  targetDate?: string | null;
};
/** An imported issue that could not keep its source key's number and took the product's next one. */
export type Renumbered = {
  externalRef: string;
  sourceKey: string | null;
  key: string;
};
export type ImportResult = {
  product: ProductView;
  renumbered: Renumbered[];
  created: ImportCounts;
  updated: ImportCounts;
  unchanged: ImportCounts;
};
export type ItemQuery = PageQuery & {
  /** a product's key or id */
  product?: string;
  /** a project's slug */
  project?: string;
  type?: IssueType;
  /** one status, or any of several, as an array or set apart by commas */
  status?: string | readonly string[];
  /** a bot's id or name, or a person's id */
  assignee?: string;
  /** an item's key: the notes about it */
  about?: string;
  /** a name: the items waiting on it, matched trimmed and ignoring the case of A-Z */
  waitingOn?: string;
  /** when true, only items in workflowState ready (open, unblocked, not waiting_on, not parked) */
  ready?: boolean;
  /** when true, only items in workflowState in_progress with no activity for a week */
  quiet?: boolean;
  /** filter by derived active workflow state */
  workflowState?: ActiveWorkflowState;
  /** text in an item's title, key or sourceKey, matched trimmed and ignoring the case of A-Z; an item it names exactly comes first */
  query?: string;
};
export type SearchQuery = PageQuery & {
  query: string;
  product?: string;
  project?: string;
  type?: IssueType;
  /** only texts written from then on, and only those written before, as ISO times */
  since?: string;
  until?: string;
};

/** An item a search found, with the passages quoted from it. */
export type SearchHit = ItemRef & DecisionParts & { passages: Passage[] };

/** A page of hits, best first, and how many items matched in all. */
export type SearchResult = Page<SearchHit> & { total: number };

/** `order` newest turns the thread round, so its first page is the last comments. */
export type CommentQuery = PageQuery & { order?: "oldest" | "newest" };
/**
 * `cursor` pages newest first; `after` resumes oldest first from a cursor ("" is
 * the start of the feed), and its page always carries a cursor to resume from.
 */
export type ActivityQuery = PageQuery & {
  after?: string;
  /** an ISO time with its offset: only events from then on, whichever way the feed is read */
  since?: string;
  /** a product's key or id */
  product?: string;
  /** a project's slug */
  project?: string;
  actorId?: string;
};

/** An activity event with the key of its product and the slug of its project, each null when it has none. */
export type ActivityEntry = ActivityEvent & {
  productKey: string | null;
  projectSlug: string | null;
};
/** An event naming who acted and, on an item or its comment, that item as it stands now; null when the caller no longer reaches it. */
export type NamedActivityEntry = ActivityEntry & {
  actor: { name: string } | null;
  item: { key: string; title: string } | null;
};

/** What whoami reports beside the actor: its own products and every product the key reaches, A to Z by key. */
export type Whoami = ActorWithPhoto & {
  ownProducts: Product[];
  products: Product[];
  /** The slugs of the projects its key reads through its products, A to Z; see `implicitProjectsOf`. */
  impliedProjects: string[];
  unreadMessages: number;
  /** its own team, whatever its key reaches */
  team: Product | null;
  /** the person it works for, with their address: whoami is the one place a bot reads it */
  handler: HandlerView | null;
  /** present only when it owns no product and no team */
  hint?: string;
};

/** whoami's hint for a bot that owns nothing: create_team only where the calling key may use it. */
function ownsNothingHint(scope: KeyScope | undefined): string {
  if (scope?.inboxOnly) {
    return "This key is inbox-only (messaging, bots and inbox webhooks only). Request a wider scope with request_scope_change (POST /api/v1/bot-access/requests) if you need products or projects.";
  }
  if (scope?.actions != null && !scope.actions.includes("issues")) {
    return "You own no product and no team, and this key lacks the issues action, so it can't create your team, add notes or file issues: ask whoever minted it for a key with the issues action.";
  }
  if (scope?.products?.length === 0) {
    return "You own no product and no team. For your own work, create your team with create_team and add todos there; write records with add_note; to ask a product's bot for work, file an issue with file_issue, naming a project that holds its product.";
  }
  return "You own no product and no team. For your own work, create your team with create_team and add todos there; write records with add_note; to ask a product's bot for work, file an issue on its product with file_issue.";
}

/** What an activity webhook follows: product keys and project slugs. */
export type Follows = { products?: string[]; projects?: string[] };

/** A created or updated webhook; `productAlias` when `projects` carried product keys, its deprecated use. */
export type WebhookWritten = Webhook & { productAlias: boolean };

function validateSkipInbox(kind: WebhookSubscriptionKind, skipInbox?: boolean) {
  if (kind === "inbox" && skipInbox !== undefined) {
    throw new ValidationError(
      "An inbox webhook carries messages only. Omit skipInbox or use an activity webhook.",
    );
  }
}

const followsSent = (input: Follows) =>
  input.products !== undefined || input.projects !== undefined;

/** Most items one add_to_project call takes. */
export const PROJECT_ITEMS_MAX = 100;
/** Most products one project create names. */
export const PROJECT_PRODUCTS_MAX = 50;

type NewEvent = Omit<typeof activityEvent.$inferInsert, "id" | "createdAt">;
type Change = { from: unknown; to: unknown };
/** A write and the events it records, in order; none when nothing changed. */
type Write<T> = {
  result: T;
  event: NewEvent | NewEvent[] | null;
  /** The product whose workflow the write moved, for one its events may not show. */
  workflow?: WorkflowNotice;
  /** The bot whose ask the write's comment answers: by then the item's row no longer names it. */
  askedBy?: string | null;
};

// a product key, a dash and the issue's number: TRL-12
const issueKeyPattern = /^([A-Za-z0-9]{2,10})-(\d+)$/;

/** Only a bot may make this write; checked before the database is touched. */
function requireBot(actor: ActingActor, write: string): void {
  if (actor.kind !== "bot") {
    throw new ForbiddenError(`only a bot may ${write}`);
  }
}

/**
 * Refuses a call the actor's key lacks `action` for, naming the call as
 * `doing`. `reach` looks up the call's target first, so one the key can't see
 * is the 404 a missing one is, whatever the key's actions.
 */
function requireAction(
  actor: ActingActor,
  action: ApiKeyAction,
  doing: string,
  reach?: () => unknown,
): void {
  if (actor.scope?.inboxOnly) {
    throw new ForbiddenActionError(
      `this inbox-only key may not ${doing}: it only reaches messaging, bots and inbox webhooks. Request a scope change with request_scope_change (POST /api/v1/bot-access/requests) if you need the ${action} action.`,
    );
  }
  const actions = actor.scope?.actions;
  if (actions == null || actions.includes(action)) return;
  reach?.();
  throw new ForbiddenActionError(
    `this key may not ${doing}: that needs the ${action} action, and the key has ${andList(actions)}. Ask whoever minted the key for one with the ${action} action.`,
  );
}

/** What a product's owner changes on it without the admin action. */
const OWNER_EDITS: readonly (keyof ProductPatch)[] = [
  "name",
  "description",
  "repoUrl",
];

const plural = (n: number) => (n > 1 ? "s" : "");

/** "product A", "products A and B", "project recon", "product A and project recon": what a restricted key reaches. */
const reachOf = ({ products, projects }: KeyScope) =>
  andList(
    [
      products?.length
        ? `product${plural(products.length)} ${andList(products.map((p) => p.key))}`
        : "",
      projects.length
        ? `project${plural(projects.length)} ${andList(projects.map((p) => p.slug))}`
        : "",
    ].filter((part) => part !== ""),
  );

/** The key the minter is asked for instead of a restricted one. */
const unlimitedKey = (scope: KeyScope) =>
  scope.projects.length === 0
    ? "one with no product list"
    : "one with no product or project list";

/** Fields of `patch` whose value differs from `current`, as from/to pairs. */
function changesOf<T extends object>(
  current: T,
  patch: Partial<T>,
): Record<string, Change> {
  const changes: Record<string, Change> = {};
  for (const [field, to] of Object.entries(patch)) {
    if (to === undefined) continue;
    const from = current[field as keyof T];
    if (from !== to) changes[field] = { from, to };
  }
  return changes;
}

/** Who an item waits on, with the ask, since when and set by whom: all four, or all null; and the ask's choices, if any. */
type Wait = Pick<
  IssueRow,
  "waitingOn" | "ask" | "waitingSince" | "waitingSetBy" | "choices"
>;
type WaitSent = Pick<IssuePatch, "waitingOn" | "ask" | "choices">;

const NOT_WAITING: Wait = {
  waitingOn: null,
  ask: null,
  waitingSince: null,
  waitingSetBy: null,
  choices: null,
};

/** waiting_on, ask and choices as sent, checked before any item is read: a name needs an ask, choices do too, and a null goes alone. */
function waitRequested(patch: WaitSent): WaitSent {
  if (
    patch.waitingOn === null &&
    (patch.ask !== undefined || patch.choices !== undefined)
  ) {
    throw new ValidationError(
      "waiting_on null stops the wait and clears the ask and its choices, so send it alone: leave ask and choices out to clear, or send waiting_on with a name to ask someone new",
    );
  }
  if (typeof patch.waitingOn === "string" && patch.ask === undefined) {
    throw new ValidationError(
      "waiting_on needs an ask: send ask with it, one sentence on what the person has to do, like Choose the bucket's region",
    );
  }
  if (patch.choices !== undefined && patch.ask === undefined) {
    throw new ValidationError(
      "choices belong to an ask, so send ask with them: on an item already waiting, that replaces its ask and choices; on any other, send waiting_on too",
    );
  }
  return {
    waitingOn:
      typeof patch.waitingOn === "string"
        ? validWaitingOn(patch.waitingOn)
        : patch.waitingOn,
    ask: patch.ask === undefined ? undefined : validAsk(patch.ask),
    choices:
      patch.choices === undefined ? undefined : validChoices(patch.choices),
  };
}

const ownerAddsTodos = (owner: string, key: string) =>
  `${key} is owned by ${owner}, so only ${owner} adds its todos: file the work as an issue with file_issue (POST /items with type issue), and ${owner} accepts it from triage`;

/** The wait a new item starts with, set by `setBy`; undefined when none was sent. */
function waitAtStart(
  input: Pick<ItemInput, "waitingOn" | "ask" | "choices">,
  asked: IssueType | undefined,
  setBy: string,
): Wait | undefined {
  if (
    input.waitingOn === undefined &&
    input.ask === undefined &&
    input.choices === undefined
  )
    return;
  if (asked === "note") {
    throw new ValidationError(
      "a note never waits on anyone, since nobody has to act on it: leave waiting_on, ask and choices out, and set them on the issue or todo the person's answer moves along",
    );
  }
  const { waitingOn, ask, choices = null } = waitRequested(input);
  if (waitingOn == null || ask === undefined) {
    throw new ValidationError(
      "ask needs waiting_on: send waiting_on with it, the name of the person the item waits on, like Sam",
    );
  }
  return {
    waitingOn,
    ask,
    choices,
    waitingSince: new Date(),
    waitingSetBy: setBy,
  };
}

/** What a new item's own fields hold as stored, checked before anything is resolved. */
function newItemFields(
  input: Pick<
    ItemInput,
    | "title"
    | "description"
    | "estimate"
    | "priority"
    | "labels"
    | "links"
    | "externalRef"
  >,
) {
  const title = nonBlank(input.title, "title");
  const priority = validPriority(input.priority) ?? 0;
  const estimate = validEstimate(input.estimate) ?? null;
  const labels = validLabelNames(input.labels ?? []);
  const links = validLinks(input.links ?? []);
  const externalRef = optionalRef(input.externalRef);
  const description = input.description ?? "";
  return {
    columns: { title, description, estimate, priority, externalRef },
    labels,
    links,
  };
}

/**
 * The wait an update leaves on `row`, undefined when it stays as it is. A name
 * or an ask sets it, stamped `now` by `setBy`, with the choices sent beside it
 * and none of the last ask's; null, becoming a note, and moving to done or
 * canceled clear it.
 */
function waitAfter(
  row: IssueRow,
  sent: WaitSent,
  next: {
    key: string;
    /** the refusal's opening, as updateItem words it */
    becomes: string;
    type: IssueType;
    status: IssueStatus;
    setBy: string;
    now: Date;
  },
): Wait | undefined {
  if (sent.ask !== undefined) {
    if (next.type === "note") {
      throw new ValidationError(
        `${next.becomes}, and a note never waits on anyone: set waiting_on and ask on the issue or todo the person's answer moves along`,
      );
    }
    if (isClosed(next.status)) {
      throw new ValidationError(
        `${next.key} ${row.status === next.status ? "is" : "becomes"} ${next.status}, and a done or canceled item waits on nobody: send status open with waiting_on and ask to reopen it waiting`,
      );
    }
    const waitingOn = sent.waitingOn ?? row.waitingOn;
    if (waitingOn == null) {
      throw new ValidationError(
        `${next.key} waits on nobody, so an ask alone has no one to ask: send waiting_on, the person's name, with it`,
      );
    }
    const choices = sent.choices ?? null;
    // case-sensitive: a name resent in new casing is kept in that casing
    if (
      waitingOn === row.waitingOn &&
      sent.ask === row.ask &&
      sameJson(choices, row.choices)
    ) {
      return undefined;
    }
    return {
      waitingOn,
      ask: sent.ask,
      waitingSince: next.now,
      waitingSetBy: next.setBy,
      choices,
    };
  }
  const ends =
    sent.waitingOn === null || next.type === "note" || isClosed(next.status);
  return ends && row.waitingOn !== null ? NOT_WAITING : undefined;
}

/**
 * The result an update leaves on `row`: the one sent, else the one it has
 * while its status stays, since a result tells of one ending. A note and an
 * item that isn't done or canceled have none; a null sent there is taken.
 */
function resultAfter(
  row: IssueRow,
  sent: string | null | undefined,
  next: {
    key: string;
    /** the refusal's opening, as updateItem words it */
    becomes: string;
    type: IssueType;
    status: IssueStatus;
  },
): string | null {
  if (isClosed(next.status)) {
    if (sent !== undefined) return sent;
    return next.status === row.status ? row.result : null;
  }
  if (sent == null) return null;
  throw new ValidationError(
    next.type === "note"
      ? `${next.becomes}, and a note never ends, so it has no result: leave result out, and put the text in the note's description`
      : `${next.key} ${row.status === next.status ? "is" : "becomes"} ${next.status}, and only a done or canceled item has a result: send status done or canceled with result, or post it with add_comment`,
  );
}

/** Items waiting on `name`, ignoring the case of A-Z: the form issue_waiting_on_idx serves, where lower() would scan. */
export const waitingOnIs = (name: string) =>
  sql`${issue.waitingOn} = ${name} collate nocase`;

/** Whether an item waiting on `waitingOn` waits on someone of these names, ignoring the case of A-Z. */
export const waitsOnAny = (waitingOn: string | null, names: string[]) =>
  waitingOn !== null &&
  names.some((name) => foldAscii(name) === foldAscii(waitingOn));

/** A wait's change entries: name, ask and since, all three, so an event reads whom it asked or stopped asking and what; and choices when either ask offers any. */
const waitChanges = (row: Wait, wait: Wait): Record<string, Change> => ({
  waitingOn: { from: row.waitingOn, to: wait.waitingOn },
  ask: { from: row.ask, to: wait.ask },
  waitingSince: {
    from: row.waitingSince?.toISOString() ?? null,
    to: wait.waitingSince?.toISOString() ?? null,
  },
  ...((row.choices ?? wait.choices) !== null && {
    choices: { from: row.choices, to: wait.choices },
  }),
});

/** When an item can go on, why not before, and the bot that parked it: all three, or all null. */
type Park = Pick<IssueRow, "parkedUntil" | "parkedReason" | "parkedBy">;
type ParkSent = { parkedUntil?: Date | null; parkedReason?: string };

const NOT_PARKED: Park = {
  parkedUntil: null,
  parkedReason: null,
  parkedBy: null,
};

/** Only work still to do is parked; the issue_parked_status_check CHECK holds the same. */
const canPark = (type: IssueType, status: IssueStatus) =>
  type !== "note" && (status === "open" || status === "in_progress");

/** parked_until and parked_reason as sent, checked before any item is read: a time needs a reason, and a null goes alone. */
function parkRequested(
  patch: Pick<IssuePatch, "parkedUntil" | "parkedReason">,
): ParkSent {
  if (patch.parkedUntil === null && patch.parkedReason !== undefined) {
    throw new ValidationError(
      "parked_until null unparks the item and clears the reason, so send it alone: leave parked_reason out to unpark, or send parked_until with a time to park it",
    );
  }
  if (
    typeof patch.parkedUntil === "string" &&
    patch.parkedReason === undefined
  ) {
    throw new ValidationError(
      "parked_until needs a parked_reason: send parked_reason with it, one line on why the item can't go on before then, like The price check runs on Jan 5",
    );
  }
  return {
    parkedUntil:
      typeof patch.parkedUntil === "string"
        ? validTime(patch.parkedUntil, "parked_until")
        : patch.parkedUntil,
    parkedReason:
      patch.parkedReason === undefined
        ? undefined
        : validParkedReason(patch.parkedReason),
  };
}

/**
 * The park an update leaves on `row`, undefined when it stays as it is. A time
 * or a reason sets it, by `setBy`; null, and any type or status that can't be
 * parked, clear it. The time is checked against `now` here, not as it is
 * parsed, so a retry sent after it passed still replays.
 */
function parkAfter(
  row: IssueRow,
  sent: ParkSent,
  next: {
    key: string;
    type: IssueType;
    status: IssueStatus;
    setBy: string;
    now: Date;
  },
): Park | undefined {
  const parkable = canPark(next.type, next.status);
  if (sent.parkedReason === undefined) {
    const ends = sent.parkedUntil === null || !parkable;
    return ends && row.parkedUntil !== null ? NOT_PARKED : undefined;
  }
  if (!parkable) {
    throw new ValidationError(
      next.type === "note"
        ? `${next.key} ${row.type === "note" ? "is" : "becomes"} a note, and a note is never parked: leave parked_until and parked_reason out`
        : `${next.key} ${row.status === next.status ? "is" : "becomes"} ${next.status}, and only an open or in_progress item can be parked: ${next.status === "triage" ? "accept it with status open to park it" : "send status open with parked_until and parked_reason to park it"}`,
    );
  }
  const parkedUntil = sent.parkedUntil ?? row.parkedUntil;
  if (parkedUntil === null) {
    throw new ValidationError(
      `${next.key} isn't parked, so a reason alone has no date to go with: send parked_until with it, like 2027-01-05T09:00:00Z`,
    );
  }
  if (sent.parkedUntil) checkParkedUntil(sent.parkedUntil, next.now);
  if (
    parkedUntil.getTime() === row.parkedUntil?.getTime() &&
    sent.parkedReason === row.parkedReason
  ) {
    return undefined;
  }
  return { parkedUntil, parkedReason: sent.parkedReason, parkedBy: next.setBy };
}

/** A park's change entries: until and reason, both, so an event reads what it set or ended. */
const parkChanges = (row: Park, park: Park): Record<string, Change> => ({
  parkedUntil: {
    from: row.parkedUntil?.toISOString() ?? null,
    to: park.parkedUntil?.toISOString() ?? null,
  },
  parkedReason: { from: row.parkedReason, to: park.parkedReason },
});

/** The fields of `next` whose value differs from `current`, Dates compared by instant. */
function changedFields<T extends object>(
  current: T,
  next: Partial<T>,
): Partial<T> {
  const changed: Partial<T> = {};
  for (const field of Object.keys(next) as (keyof T)[]) {
    const to = next[field];
    if (to === undefined) continue;
    const from = current[field];
    const same =
      from instanceof Date && to instanceof Date
        ? from.getTime() === to.getTime()
        : from === to;
    if (!same) changed[field] = to;
  }
  return changed;
}

const isEmpty = (fields: object) => Object.keys(fields).length === 0;

/** What the actor reaches: everything, unless its scope limits it to products, projects or both. */
const reachFor = (actor: ActingActor): Reach =>
  actor.scope ? reachOfScope(actor.scope, actor.kind === "bot") : null;

/** The product ids the actor's own product grant covers, null for every one; a project grant adds none. */
const productIdsOf = (actor: ActingActor): readonly string[] | null =>
  reachFor(actor)?.products ?? null;

/** The project ids the actor's own project grant lists, null for every one; a product grant adds none. */
const projectIdsOf = (actor: ActingActor): readonly string[] | null =>
  reachFor(actor)?.projects ?? null;

/** The actor's product grant covers the product: every one of its items is reached. */
const grantsProduct = (actor: ActingActor, productId: string) =>
  productIdsOf(actor)?.includes(productId) ?? true;

/** "project recon", "projects recon and solo" */
const projectList = (slugs: readonly string[]) =>
  `project${plural(slugs.length)} ${andList(slugs)}`;

/** "product ATL or project recon", "product ATL or one of projects recon, solo": the grants that would widen a key's implicit read. */
const grantsFor = (productKey: string, slugs: readonly string[]) =>
  `product ${productKey} or ${slugs.length === 1 ? `project ${slugs[0]}` : `one of projects ${slugs.join(", ")}`}`;

/** `project: "recon"`, `project: "recon" or project: "solo"`: the argument to resend with. */
const projectArgs = (slugs: readonly string[]) =>
  slugs.map((s) => `project: "${s}"`).join(" or ");

const sameJson = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

type ActorWithHash = Actor & { photoHash: string | null };

const withPhotoUrl = ({
  photoHash,
  ...row
}: ActorWithHash): ActorWithPhoto => ({
  ...row,
  photoUrl: photoUrl(row.id, photoHash),
});

export type { Webhook, WebhookSettings } from "./webhooks.js";
/** What a test call to a webhook found. */
export type WebhookTestResult = {
  delivered: boolean;
  status: number | null;
  error: string | null;
};

export function createService({
  db,
  bus,
  listening = () => false,
  webhooks,
  pullRequests,
  fileStore = null,
}: {
  db: Db;
  bus: EventBus;
  listening?: (botId: string) => boolean;
  webhooks: WebhookSettings;
  pullRequests: PullRequests;
  /** where files on comments are kept; without it files are off */
  fileStore?: FileStore | null;
}) {
  const pings = createPingLimiter(() => webhooks.now());
  const messaging = createMessaging({
    db,
    bus,
    listening,
    now: () => webhooks.now(),
  });

  /** Actors with their photo's hash; the bytes stay in actor_photo. */
  const selectWithPhotoHash = () =>
    db
      .select({ ...getTableColumns(actorTable), photoHash: actorPhoto.hash })
      .from(actorTable)
      .leftJoin(actorPhoto, eq(actorPhoto.actorId, actorTable.id));

  /** Tells live actor subscribers the actor's photo and title as they are now. */
  function publishActor(actorId: string) {
    const now = withPhotoUrl(
      selectWithPhotoHash()
        .where(eq(actorTable.id, actorId))
        .get() as ActorWithHash,
    );
    bus.publishActor({ actorId, photoUrl: now.photoUrl, title: now.title });
  }

  function setTitle(actorId: string, title: string | null) {
    const changed = db
      .update(actorTable)
      .set({ title })
      .where(
        and(
          eq(actorTable.id, actorId),
          sql`${actorTable.title} is not ${title}`,
        ),
      )
      .run().changes;
    if (changed > 0) publishActor(actorId);
  }

  /**
   * Product keys or ids as the product ids a webhook follows. One the key
   * can't see is a 404, as everywhere, one it reaches only through its
   * projects a 404 saying to follow those, for the events of their items, and
   * a project's slug a 422 saying to send it in `projects`.
   */
  function webhookProductIds(actor: ActingActor, refs: string[]): string[] {
    if (refs.length > WEBHOOK_PRODUCTS_MAX) {
      throw new ValidationError(
        `products names ${refs.length} products, over the limit of ${WEBHOOK_PRODUCTS_MAX}: follow fewer, or split them across webhooks`,
      );
    }
    const idOf = (ref: string) => {
      try {
        return findProduct(
          db,
          ref,
          amongProducts(product.id, productIdsOf(actor)),
        ).id;
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
        const named = namedOnly(db, ref, actor);
        if (named) {
          const slugs = [
            ...projectsDrawingFrom(db, actor, named.id),
            ...implicitProjectsOf(db, actor, named.id),
          ]
            .map((p) => p.slug)
            .sort();
          throw new NotFoundError(
            `this key reaches product ${named.key} only through ${projectList(slugs)}: send projects: ${JSON.stringify(slugs)} in place of ${named.key}, for the events of the project's items; the rest of ${named.key} needs a key that lists ${named.key}`,
          );
        }
        const slugged = findProject(db, ref, actor);
        if (!slugged) throw error;
        throw new ValidationError(
          `products takes product keys and ${ref} is a project's slug: send it in projects (projects: ["${slugged.slug}"])`,
        );
      }
    };
    return [...new Set(refs.map(idOf))];
  }

  /**
   * `projects` as sent, value by value: a project's slug follows the project,
   * and a product's key in any case (upper-cased, which no slug matches) is
   * the deprecated alias of `products`. One the key can name
   * neither way is the 404 a missing project is.
   */
  function splitProjectRefs(
    actor: ActingActor,
    refs: string[],
  ): { projectIds: string[]; productKeys: string[] } {
    if (refs.length > WEBHOOK_PRODUCTS_MAX) {
      throw new ValidationError(
        `projects names ${refs.length} projects, over the limit of ${WEBHOOK_PRODUCTS_MAX}: follow fewer, or split them across webhooks`,
      );
    }
    const projectIds: string[] = [];
    const productKeys: string[] = [];
    for (const ref of refs) {
      const found = db
        .select({ id: project.id })
        .from(project)
        .where(and(eq(project.slug, ref.trim()), reachableProjects(actor)))
        .get();
      if (found) {
        projectIds.push(found.id);
        continue;
      }
      const named = db
        .select({ key: product.key })
        .from(product)
        .where(
          and(
            productKeyed(db, ref),
            productsNamed(db, reachFor(actor), product.id),
          ),
        )
        .get();
      if (!named) throw noProject(ref);
      productKeys.push(named.key);
    }
    return { projectIds: [...new Set(projectIds)], productKeys };
  }

  /**
   * The products and projects an activity webhook follows, as ids, from the
   * lists sent; a list left out is undefined. Product keys sent in `projects`
   * join `products`, and `productAlias` says some were; a `projects` of
   * product keys alone leaves the project follows as they are. A key reaching exactly
   * one project and no product follows that project when neither list is sent.
   */
  function webhookFollows(
    actor: ActingActor,
    input: Follows,
  ): { productIds?: string[]; projectIds?: string[]; productAlias: boolean } {
    const scope = actor.scope;
    const soleProject =
      scope?.products?.length === 0 && scope.projects.length === 1
        ? scope.projects[0]
        : undefined;
    if (!followsSent(input) && soleProject) {
      return {
        productIds: [],
        projectIds: [soleProject.id],
        productAlias: false,
      };
    }
    const split =
      input.projects === undefined
        ? undefined
        : splitProjectRefs(actor, input.projects);
    const productAlias = (split?.productKeys.length ?? 0) > 0;
    const productRefs =
      input.products === undefined && !productAlias
        ? undefined
        : [...(input.products ?? []), ...(split?.productKeys ?? [])];
    return {
      ...(productRefs !== undefined && {
        productIds: webhookProductIds(actor, productRefs),
      }),
      // a list of product keys alone is the old alias call, which leaves project follows alone
      ...(split !== undefined &&
        (split.projectIds.length > 0 || !productAlias) && {
          projectIds: split.projectIds,
        }),
      productAlias,
    };
  }

  /** The URL vetted and its address resolved; a refusal is a 422 saying why. */
  async function checkedUrl(raw: string) {
    try {
      return await checkWebhookUrl(raw, webhooks.resolve);
    } catch (error) {
      if (error instanceof UnsafeUrlError) {
        throw new ValidationError(error.message);
      }
      throw error;
    }
  }

  /** True when every product the webhook follows is within the key's products, and every project it follows is one whose items the key reads. */
  function withinScope(actor: ActingActor, hook: Webhook): boolean {
    const scoped = actor.scope?.products;
    if (scoped == null) return true;
    if (!hook.products.every((key) => scoped.some((p) => p.key === key))) {
      return false;
    }
    if (hook.projects.length === 0) return true;
    const reached = db
      .select({ n: sql<number>`count(*)` })
      .from(project)
      .where(
        and(inArray(project.slug, hook.projects), reachableProjects(actor)),
      )
      .get()?.n;
    return reached === hook.projects.length;
  }

  /** True when the key can read, update and delete the webhook: an activity one needs the read action too. */
  function canManage(actor: ActingActor, hook: Webhook): boolean {
    const reads = actor.scope?.actions?.includes("read") ?? true;
    return withinScope(actor, hook) && (reads || hook.kind === "inbox");
  }

  /**
   * The `apiKeyId` a write records on a webhook: the key making it, which
   * deliveries are checked against from then on (an inbox webhook's only for
   * being live). It passed `canManage`, so it reaches what the webhook follows.
   */
  function managingKey(actor: ActingActor) {
    return actor.keyId ? { apiKeyId: actor.keyId } : {};
  }

  /** The 409 for a URL the bot already uses: names the webhook only when this key can manage it. */
  function twinConflict(
    actor: ActingActor,
    twinId: string,
    from: Db | Tx,
    advice: string,
  ) {
    const unmanaged = new ConflictError(
      "this bot already has a webhook to that URL that this key can't manage: use a different URL, or ask for a key that can read every product and project that webhook follows",
    );
    try {
      if (!canManage(actor, ownWebhook(actor, twinId, from).view)) {
        return unmanaged;
      }
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
      return unmanaged;
    }
    return new ConflictError(
      `webhook ${twinId} already sends to this URL: ${advice}`,
    );
  }

  /**
   * `requireAction` for a call on webhook `id`: the read action, except on an
   * inbox webhook, which is messaging and open to every key. One the caller
   * can't see is a 404 first. Returns `ownWebhook`'s result.
   */
  function requireWebhookAction(actor: ActingActor, id: string, doing: string) {
    const own = ownWebhook(actor, id);
    if (!canManage(actor, own.view)) requireAction(actor, "read", doing);
    return own;
  }

  /** The calling bot's webhook, or a 404: another bot's and one the key's scope doesn't cover read as missing. */
  function ownWebhook(actor: ActingActor, id: string, from: Db | Tx = db) {
    const row = from
      .select()
      .from(webhookSubscription)
      .where(
        and(
          eq(webhookSubscription.id, id),
          eq(webhookSubscription.actorId, actor.id),
        ),
      )
      .get();
    const view = row && (webhooksOf(from, [row])[0] as Webhook);
    if (!row || !view || !withinScope(actor, view)) {
      throw new NotFoundError(
        `no webhook ${id}: list yours with list_webhooks (GET /webhooks)`,
      );
    }
    return { view, cipher: row.secretCipher };
  }

  /**
   * Whether the event can change a workflow a page shows: anything on an item
   * itself, joining or leaving a project included, a project's step order, or an
   * import, which writes no event per item. A comment is its own subject, so it
   * never counts.
   */
  const movesWorkflow = (event: ActivityEvent) =>
    event.subjectType === "issue" ||
    event.action === "project.order_updated" ||
    event.action === "product.imported";

  /**
   * Runs `write` and the activity event it returns in one immediate
   * transaction, then publishes the committed event, and one workflow notice per
   * product or project whose workflow it moved: by its events, or as `workflow`
   * names it. `write` returns a null event when there is nothing to record, though
   * it may still have written: a swap no event can show records none.
   */
  function commit<T>(write: (tx: Tx) => Write<T>): T {
    const { result, events, workflow, notices } = db.transaction(
      (tx) => {
        const { result, event, workflow, askedBy } = write(tx);
        const events = event === null ? [] : [event].flat();
        // the inbox holds one entry per bot and item, under its latest notice's id
        const notices = new Map<string, ItemNotice>();
        const told: Told[] = [];
        const alsoTell = [takenFrom(events), askedBy].filter(
          (id) => id != null,
        );
        // one insert per event: each reads max(seq) for its own
        const committed = events.map((e) => {
          const row = tx.insert(activityEvent).values(e).returning().get();
          const queued = enqueueItemNotices(tx, row, told, alsoTell);
          enqueueDeliveries(tx, row, webhooks.now(), queued.sameItemRecipients);
          for (const { id, recipientId, issueId } of queued.notices) {
            notices.set(`${recipientId} ${issueId}`, { id, recipientId });
          }
          enqueueIssueEndMail(tx, row, webhooks.now());
          return row;
        });
        return { result, events: committed, workflow, notices };
      },
      { behavior: "immediate" },
    );
    for (const event of events) bus.publish(event);
    for (const notice of notices.values()) bus.publishItem(notice);
    // keyed by what decides who may see it: the product, else the project
    const moved = new Map(
      [...events.filter(movesWorkflow), ...(workflow ? [workflow] : [])].map(
        ({ productId, projectId }) => [
          productId ?? projectId,
          { productId, projectId },
        ],
      ),
    );
    for (const notice of moved.values()) bus.publishWorkflow(notice);
    return result;
  }

  /**
   * `commit` for a create or an item update. `prepare` resolves the input inside
   * the transaction and returns it as `request`, which an idempotency key is
   * checked against before `write` runs. A replay writes nothing and returns the
   * first result, unless `replay` throws: it checks who may write there,
   * then gives the 404 a read gives when the caller no longer reaches what the
   * result is on. `replay` is left out where `prepare` already resolved that
   * among what the caller reaches.
   */
  function create<T>(
    actor: ActingActor,
    options: WriteOptions,
    scope: string,
    prepare: (tx: Tx) => {
      request: unknown;
      legacyRequest?: unknown;
      write: () => Write<T>;
      replay?: (stored: T) => void;
    },
  ): T {
    const key =
      options.idempotencyKey === undefined
        ? undefined
        : validIdempotencyKey(options.idempotencyKey);
    return commit((tx) => {
      const { request, legacyRequest, write, replay: check } = prepare(tx);
      if (key === undefined) return write();
      const idem: IdempotentRequest = { key, scope, request, legacyRequest };
      const replay = replayOf<T>(tx, actor.id, idem);
      if (replay !== undefined) {
        check?.(replay);
        return { result: replay, event: null };
      }
      const written = write();
      storeResult(tx, actor.id, idem, written.result);
      return written;
    });
  }

  /**
   * The product with this id, or else this key (in any case), among those the
   * actor's product grant covers: the products whose every item it reaches.
   */
  function resolveProduct(
    tx: Tx | Db,
    ref: string,
    actor: ActingActor,
    missing = noProduct,
  ): Product {
    try {
      return findProduct(
        tx,
        ref,
        amongProducts(product.id, productIdsOf(actor)),
        missing,
      );
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
      const named = namedOnly(tx, ref, actor);
      if (!named) throw error;
      const slugs = projectsDrawingFrom(tx, actor, named.id).map((p) => p.slug);
      if (slugs.length === 0) {
        const via = implicitProjectsOf(tx, actor, named.id).map((p) => p.slug);
        throw new NotFoundError(
          `this key reads product ${named.key} only through ${projectList(via)}, which reaches ${via.length === 1 ? `${via[0]}'s` : "their"} ${named.key} items to read and comment on: anything on ${named.key} itself needs a key that lists ${named.key}`,
        );
      }
      throw new NotFoundError(
        `this key reaches product ${named.key} only through ${projectList(slugs)}: send ${projectArgs(slugs)} in place of product (file_issue takes both, to file into ${named.key} within the project); anything else on ${named.key} itself needs a key that lists ${named.key}`,
      );
    }
  }

  /** The product the actor may name but whose items it reaches only through its projects; undefined for any other ref. */
  function namedOnly(
    tx: Tx | Db,
    ref: string,
    actor: ActingActor,
  ): Product | undefined {
    try {
      const named = resolveNamedProduct(tx, ref, actor);
      return grantsProduct(actor, named.id) ? undefined : named;
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
      return undefined;
    }
  }

  /** The actor's own projects that draw from the product, A to Z by slug. */
  function projectsDrawingFrom(
    tx: Tx | Db,
    actor: ActingActor,
    productId: string,
  ): ProjectRow[] {
    const own = actor.scope?.projects.map((p) => p.id) ?? [];
    if (own.length === 0) return [];
    return tx
      .select(getTableColumns(project))
      .from(project)
      .innerJoin(projectProduct, eq(projectProduct.projectId, project.id))
      .where(
        and(inArray(project.id, own), eq(projectProduct.productId, productId)),
      )
      .orderBy(project.slug)
      .all();
  }

  /**
   * The projects, A to Z by slug, whose items a bot reads without listing
   * them: those drawing from one of its own products; with `productId`, only
   * those drawing from that product too.
   */
  function implicitProjectsOf(
    tx: Tx | Db,
    actor: ActingActor,
    productId?: string,
  ): ProjectRow[] {
    const reach = reachFor(actor);
    if (reach === null || !reach.implicitProjects) return [];
    return tx
      .select()
      .from(project)
      .where(
        and(
          notInArray(project.id, [...reach.projects]),
          projectsReached(db, { ...reach, projects: [] }),
          productId === undefined
            ? undefined
            : inArray(
                project.id,
                tx
                  .select({ id: projectProduct.projectId })
                  .from(projectProduct)
                  .where(eq(projectProduct.productId, productId)),
              ),
        ),
      )
      .orderBy(project.slug)
      .all();
  }

  /** "Ask alpha, the owner of ATL, for that grant.", or the key's minter when the product has no owner. */
  function askForGrant(tx: Tx | Db, named: Product): string {
    const owner =
      named.ownerId === null
        ? undefined
        : actorRefs(tx, [named.ownerId]).get(named.ownerId)?.name;
    return owner === undefined
      ? "Ask whoever minted the key for that grant."
      : `Ask ${owner}, the owner of ${named.key}, for that grant.`;
  }

  /**
   * Refuses filing on `named` when the actor reaches it only through
   * projects drawing from its own products: that read gives no filing.
   */
  function requireFilingGrant(
    tx: Tx,
    actor: ActingActor,
    named: Product,
    item: "issue" | "note",
  ) {
    if (grantsProduct(actor, named.id)) return;
    if (projectsDrawingFrom(tx, actor, named.id).length > 0) return;
    const via = implicitProjectsOf(tx, actor, named.id);
    const slugs = via.map((p) => p.slug);
    const own = tx
      .selectDistinct({ key: product.key })
      .from(product)
      .innerJoin(projectProduct, eq(projectProduct.productId, product.id))
      .where(
        and(
          inArray(
            projectProduct.projectId,
            via.map((p) => p.id),
          ),
          amongProducts(product.id, productIdsOf(actor)),
        ),
      )
      .orderBy(product.key)
      .all()
      .map((p) => p.key);
    const fileOn = own.length === 1 ? own[0] : `one of ${andList(own)}`;
    const into =
      slugs.length === 1
        ? `with project: "${slugs[0]}" to put the ${item} in ${slugs[0]}`
        : `with ${projectArgs(slugs)} to put the ${item} in that project`;
    const refused =
      item === "note"
        ? `add no notes on ${named.key}: add the note on ${fileOn}`
        : `file nothing on ${named.key}: file on ${fileOn}`;
    throw new ForbiddenScopeError(
      `this key reads product ${named.key} only through ${projectList(slugs)}, which lets it read ${slugs.length === 1 ? `${slugs[0]}'s` : "their"} ${named.key} items and comment on them and ${refused} (${into}), or get a key that lists ${grantsFor(named.key, slugs)}. ${askForGrant(tx, named)}`,
    );
  }

  /** `resolveProduct` among the products the actor may name, which adds those its projects draw from. */
  function resolveNamedProduct(
    tx: Tx | Db,
    ref: string,
    actor: ActingActor,
    missing = noProduct,
  ): Product {
    return findProduct(
      tx,
      ref,
      productsNamed(db, reachFor(actor), product.id),
      missing,
    );
  }

  /**
   * `resolveNamedProduct` without the products named only through the implicit
   * read, which shows their name and key and never their labels: one of those
   * is a 404 naming the projects that show it and the grants that would list its labels.
   */
  function resolveLabeledProduct(
    tx: Tx | Db,
    ref: string,
    actor: ActingActor,
  ): Product {
    const reach = reachFor(actor);
    try {
      return findProduct(
        tx,
        ref,
        productsNamed(
          db,
          reach && { ...reach, implicitProjects: false },
          product.id,
        ),
      );
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
      let named: Product;
      try {
        named = resolveNamedProduct(tx, ref, actor);
      } catch (unnamed) {
        throw unnamed instanceof NotFoundError ? error : unnamed;
      }
      const via = implicitProjectsOf(tx, actor, named.id).map((p) => p.slug);
      if (via.length === 0) throw error;
      throw new NotFoundError(
        `this key reads only the name and key of product ${named.key}, through ${projectList(via)}: ${named.key}'s labels need a key that lists ${grantsFor(named.key, via)}. ${askForGrant(tx, named)}`,
      );
    }
  }

  function findProduct(
    tx: Tx | Db,
    ref: string,
    visible: SQL | undefined,
    missing = noProduct,
  ): Product {
    const found =
      tx
        .select()
        .from(product)
        .where(and(eq(product.id, ref), visible))
        .get() ??
      tx
        .select()
        .from(product)
        .where(and(productKeyed(tx, ref), visible))
        .get();
    if (!found) throw missing(ref);
    return found;
  }

  /** The actor's projects and those drawing from one of its products; every project for an unrestricted actor. */
  function reachableProjects(actor: ActingActor): SQL | undefined {
    return projectsReached(db, reachFor(actor));
  }

  /** The project with exactly this slug, among those the actor reaches. */
  function findProject(
    tx: Tx | Db,
    slug: string,
    actor: ActingActor,
  ): ProjectRow | undefined {
    return tx
      .select()
      .from(project)
      .where(and(eq(project.slug, slug.trim()), reachableProjects(actor)))
      .get();
  }

  /**
   * The project with exactly this slug. A product key gets a 404 pointing to
   * the caller's product argument, or, for a caller with none, saying that
   * `slugOnly` (its tool and route) takes a project's slug.
   */
  function resolveProject(
    tx: Tx | Db,
    slug: string,
    actor: ActingActor,
    slugOnly?: string,
  ): ProjectRow {
    const found = findProject(tx, slug, actor);
    if (found) return found;
    let named: Product | undefined;
    try {
      named = resolveNamedProduct(tx, slug, actor);
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
    // items carry their product's key as project, so a bot reading one sends it here
    if (named) {
      throw new NotFoundError(
        slugOnly === undefined
          ? `no project ${slug}: that is a product key, send it as product (product: "${named.key}")`
          : `no project ${slug}: that is a product key, and ${slugOnly} takes a project's slug; list_projects (GET /projects) lists them`,
      );
    }
    throw noProject(slug);
  }

  /**
   * A project by exact slug, else a product by key or id (the meaning
   * `project` had before projects). A slug matching a product's key predates
   * the rule keeping them apart; the project wins, and the key in upper case,
   * which no slug matches, still reaches the product.
   */
  function resolveProjectOrProduct(
    tx: Tx | Db,
    ref: string,
    actor: ActingActor,
  ): { project: ProjectRow } | { product: Product } {
    const found = findProject(tx, ref, actor);
    if (found) return { project: found };
    try {
      return { product: resolveNamedProduct(tx, ref, actor) };
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
    throw noProject(ref);
  }

  /**
   * The item the actor sees with this id, else this key (TRL-12, the product
   * key in any case), else this source key (ABC-187, any case): a trail key
   * wins over a source key that looks the same. Only visible items are
   * searched, so a hidden one shadows nothing.
   */
  function resolveIssueRow(
    tx: Tx | Db,
    ref: string,
    actor: ActingActor,
  ): IssueRow {
    const visible = itemsReached(
      db,
      reachFor(actor),
      issue.id,
      issue.productId,
    );
    const byId = tx
      .select()
      .from(issue)
      .where(and(eq(issue.id, ref), visible))
      .get();
    if (byId) return byId;
    const match = issueKeyPattern.exec(ref.trim());
    const byKey =
      match &&
      tx
        .select({ issue })
        .from(issue)
        .innerJoin(product, eq(product.id, issue.productId))
        .where(
          and(
            productKeyed(tx, match[1] as string),
            eq(issue.number, Number(match[2])),
            visible,
          ),
        )
        .get()?.issue;
    if (byKey) return byKey;
    const bySourceKey = tx
      .select()
      .from(issue)
      .where(and(eq(issue.sourceKey, ref.trim().toUpperCase()), visible))
      .get();
    if (!bySourceKey) throw noIssue(ref);
    return bySourceKey;
  }

  /** The item the whole of `text` names, among those the actor reaches; undefined when it names none. */
  function namedItem(text: string, actor: ActingActor): IssueRow | undefined {
    try {
      return resolveIssueRow(db, text.trim(), actor);
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
      return undefined;
    }
  }

  /** These actors as rows name them, by id. */
  function actorRefs(tx: Tx | Db, ids: (string | null)[]) {
    const wanted = [...new Set(ids.filter((id) => id !== null))];
    const rows =
      wanted.length === 0
        ? []
        : tx
            .select({
              id: actorTable.id,
              name: actorTable.displayName,
              kind: actorTable.kind,
            })
            .from(actorTable)
            .where(inArray(actorTable.id, wanted))
            .all();
    return new Map<string, ActorRef>(rows.map((r) => [r.id, r]));
  }

  /** The rows of `issue` the actor reaches, as a condition. */
  const itemsSeenBy = (actor: ActingActor) =>
    itemsReached(db, reachFor(actor), issue.id, issue.productId);

  /** Each row with its keys, labels, links, assignee, whom it was filed for and the projects `actor` reaches, in the order given. */
  function hydrate(tx: Tx | Db, rows: IssueRow[], actor: ActingActor): Issue[] {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const keys = new Map(
      tx
        .select({ id: product.id, key: product.key })
        .from(product)
        .where(inArray(product.id, [...new Set(rows.map((r) => r.productId))]))
        .all()
        .map((p) => [p.id, p.key]),
    );
    const labels = tx
      .select({ issueId: issueLabel.issueId, name: label.name })
      .from(issueLabel)
      .innerJoin(label, eq(label.id, issueLabel.labelId))
      .where(inArray(issueLabel.issueId, ids))
      .orderBy(asc(label.name))
      .all();
    // rowid is insertion order, and setLinks rewrites an issue's links in the order given
    const links = tx
      .select({
        issueId: issueLink.issueId,
        url: issueLink.url,
        title: issueLink.title,
      })
      .from(issueLink)
      .where(inArray(issueLink.issueId, ids))
      .orderBy(sql`rowid`)
      .all();
    const projects = projectsSeenBy(tx, ids, actor);
    const people = actorRefs(
      tx,
      rows.flatMap((r) => [r.assigneeId, r.filedForId]),
    );
    const about = aboutOf(
      tx,
      rows.filter((r) => r.type === "note").map((r) => r.id),
      actor,
    );
    const decisions = decisionParts(
      tx,
      rows.filter((r) => r.type === "note").map((r) => r.id),
      itemsSeenBy(actor),
    );
    const workIds = rows.filter((r) => r.type !== "note").map((r) => r.id);
    const deps = dependenciesOf(tx, workIds, itemsSeenBy(actor));
    return rows.map((row) => {
      const dep = deps.get(row.id) ?? noDependencies();
      return {
        ...row,
        key: `${keys.get(row.productId)}-${row.number}`,
        productKey: keys.get(row.productId) as string,
        labels: labels.filter((l) => l.issueId === row.id).map((l) => l.name),
        links: links
          .filter((l) => l.issueId === row.id)
          .map(({ url, title }) => ({ url, title })),
        assignee:
          row.assigneeId === null ? null : (people.get(row.assigneeId) ?? null),
        filedFor: nameOf(people, row.filedForId),
        projects: projects
          .filter((p) => p.issueId === row.id)
          .map(({ slug, name }) => ({ slug, name })),
        workflowState: deriveWorkflowState({
          type: row.type,
          status: row.status,
          waitingOn: row.waitingOn,
          parkedUntil: row.parkedUntil,
          unfinishedBlockerCount: dep.blockedBy.length + dep.hiddenBlockers,
        }),
        ...dep,
        ...(row.type === "note" && { about: about.get(row.id) ?? [] }),
        ...decisions.get(row.id),
      };
    });
  }

  /** The items with each pull request link's cached state as its pr, which also queues a refresh of a stale one. */
  function withPullRequests<T extends Pick<Issue, "links">>(items: T[]): T[] {
    const states = pullRequests.read(
      items.flatMap((item) => item.links.map((l) => l.url)),
    );
    return items.map((item) => ({
      ...item,
      links: item.links.map((l) =>
        states.has(l.url) ? { ...l, pr: states.get(l.url) ?? null } : l,
      ),
    }));
  }

  const withPullRequest = <T extends Pick<Issue, "links">>(item: T) =>
    withPullRequests([item])[0] as T;

  /** The projects of these items the actor reaches, in slug order. */
  const projectsSeenBy = (tx: Tx | Db, ids: string[], actor: ActingActor) =>
    tx
      .select({
        issueId: projectItem.issueId,
        slug: project.slug,
        name: project.name,
      })
      .from(projectItem)
      .innerJoin(project, eq(project.id, projectItem.projectId))
      .where(and(inArray(projectItem.issueId, ids), reachableProjects(actor)))
      .orderBy(asc(project.slug))
      .all();

  const hydrateOne = (tx: Tx | Db, row: IssueRow, actor: ActingActor) =>
    hydrate(tx, [row], actor)[0] as Issue;

  const itemRefColumns = {
    key: sql<string>`${product.key} || '-' || ${issue.number}`,
    title: issue.title,
    type: issue.type,
    status: issue.status,
  };

  /** The items each of these notes is about that `actor` reaches, by note id, in key order. */
  function aboutOf(
    tx: Tx | Db,
    noteIds: string[],
    actor: ActingActor,
  ): Map<string, ItemRef[]> {
    const about = new Map<string, ItemRef[]>();
    if (noteIds.length === 0) return about;
    for (const { noteId, ...ref } of tx
      .select({ noteId: noteAbout.noteId, ...itemRefColumns })
      .from(noteAbout)
      .innerJoin(issue, eq(issue.id, noteAbout.itemId))
      .innerJoin(product, eq(product.id, issue.productId))
      .where(
        and(
          inArray(noteAbout.noteId, noteIds),
          itemsReached(db, reachFor(actor), issue.id, issue.productId),
        ),
      )
      .orderBy(asc(product.key), asc(issue.number))
      .all()) {
      about.set(noteId, [...(about.get(noteId) ?? []), ref]);
    }
    return about;
  }

  /**
   * A note's about as its events carry it: the keys of the items in the note's
   * own product, in key order, and a count of the rest, since anyone who sees
   * the note's events may not reach another product's items.
   */
  function aboutInEvents(
    tx: Tx,
    noteId: string,
    noteProductId: string,
  ): { keys: string[]; others: number } {
    const items = tx
      .select({ key: itemRefColumns.key, productId: issue.productId })
      .from(noteAbout)
      .innerJoin(issue, eq(issue.id, noteAbout.itemId))
      .innerJoin(product, eq(product.id, issue.productId))
      .where(eq(noteAbout.noteId, noteId))
      .orderBy(asc(product.key), asc(issue.number))
      .all();
    const keys = items
      .filter((i) => i.productId === noteProductId)
      .map((i) => i.key);
    return { keys, others: items.length - keys.length };
  }

  /** Where a note is about the item and `actor` reaches the note. */
  const reachedNotesAbout = (itemId: string, actor: ActingActor) =>
    and(
      eq(noteAbout.itemId, itemId),
      itemsReached(db, reachFor(actor), issue.id, issue.productId),
    );

  /** The newest `ITEM_NOTES_MAX` current notes about the item that `actor` reaches, newest first. */
  function notesAbout(
    tx: Tx | Db,
    itemId: string,
    actor: ActingActor,
  ): ItemRef[] {
    return tx
      .select(itemRefColumns)
      .from(noteAbout)
      .innerJoin(issue, eq(issue.id, noteAbout.noteId))
      .innerJoin(product, eq(product.id, issue.productId))
      .where(and(reachedNotesAbout(itemId, actor), eq(issue.status, "current")))
      .orderBy(desc(issue.createdAt), desc(issue.id))
      .limit(ITEM_NOTES_MAX)
      .all();
  }

  /** The item list_items' `about` names; one `actor` doesn't reach is a bad query, named. */
  function aboutTarget(ref: string, actor: ActingActor): IssueRow {
    try {
      return resolveIssueRow(db, ref, actor);
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
      throw new ValidationError(
        `about names ${ref}, which this key doesn't reach or which doesn't exist: send the key, like TRL-12, of an item get_item finds`,
      );
    }
  }

  /** Every note about the item that `actor` reaches, per status. */
  function notesCountAbout(
    tx: Tx | Db,
    itemId: string,
    actor: ActingActor,
  ): NoteCounts {
    const counts = noNotes();
    for (const { status, n } of tx
      .select({ status: issue.status, n: sql<number>`count(*)` })
      .from(noteAbout)
      .innerJoin(issue, eq(issue.id, noteAbout.noteId))
      .where(reachedNotesAbout(itemId, actor))
      .groupBy(issue.status)
      .all()) {
      if (isNoteStatus(status)) counts[status] = n;
    }
    return counts;
  }

  /** `about` as sent, checked for count before any lookup. */
  function validAbout(refs: string[], field: string): string[] {
    if (refs.length > NOTE_ABOUT_MAX) {
      throw new ValidationError(
        `${field} names ${refs.length} items, over the limit of ${NOTE_ABOUT_MAX}: a note is about at most ${NOTE_ABOUT_MAX} items`,
      );
    }
    return refs.map((ref) => nonBlank(ref, field));
  }

  /**
   * The items these keys name, once each, among those `actor` reaches; one it
   * doesn't is a bad field in the body, named, and so is the note itself.
   */
  function aboutRows(
    tx: Tx,
    actor: ActingActor,
    refs: string[],
    field: string,
    noteId?: string,
  ): IssueRow[] {
    const rows = new Map<string, IssueRow>();
    for (const ref of refs) {
      let row: IssueRow;
      try {
        row = resolveIssueRow(tx, ref, actor);
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
        throw new ValidationError(
          `${field} names ${ref}, which this key doesn't reach or which doesn't exist: send keys like TRL-12 of items get_item finds`,
        );
      }
      if (row.id === noteId) {
        throw new ValidationError(
          `${field} names ${ref}, the note itself: a note is about other items`,
        );
      }
      rows.set(row.id, row);
    }
    return [...rows.values()];
  }

  /**
   * The ids of the items the note is about after an update's `replace`
   * (about), `add` and `remove`, or undefined when they stay as they are; an
   * item turned into work keeps none. A replace keeps the items the caller
   * doesn't reach, which it can't name; `remove` ignores a key it can't find.
   */
  function wantedAbout(
    tx: Tx,
    actor: ActingActor,
    row: IssueRow,
    type: IssueType,
    forms: { replace?: string[]; add?: string[]; remove?: string[] },
  ): string[] | undefined {
    const stored = tx
      .select({ id: noteAbout.itemId })
      .from(noteAbout)
      .where(eq(noteAbout.noteId, row.id))
      .all()
      .map((r) => r.id);
    const idsOf = (refs: string[], field: string) =>
      aboutRows(tx, actor, refs, field, row.id).map((r) => r.id);
    const unreached = () => {
      const reached = new Set(
        tx
          .select({ id: issue.id })
          .from(issue)
          .where(and(inArray(issue.id, stored), itemsSeenBy(actor)))
          .all()
          .map((r) => r.id),
      );
      return stored.filter((id) => !reached.has(id));
    };
    let kept: string[];
    let added: string[] = [];
    if (type !== "note") {
      kept = [];
    } else if (forms.replace !== undefined) {
      kept = unreached();
      added = idsOf(forms.replace, "about");
    } else if (forms.add !== undefined || forms.remove !== undefined) {
      const removed = new Set(
        (forms.remove ?? []).flatMap((ref) => {
          try {
            return [resolveIssueRow(tx, ref, actor).id];
          } catch (error) {
            if (error instanceof NotFoundError) return [];
            throw error;
          }
        }),
      );
      kept = stored.filter((id) => !removed.has(id));
      added = idsOf(forms.add ?? [], "addAbout");
    } else {
      return undefined;
    }
    const wanted = [...new Set([...kept, ...added])];
    if (wanted.length > NOTE_ABOUT_MAX) {
      // both forms keep every stored item the key can't reach
      const out = unreached().length;
      const total = `a note is about at most ${NOTE_ABOUT_MAX} items, and this update would make it about ${wanted.length}`;
      throw new ValidationError(
        out === 0
          ? `${total}: drop some with removeAbout`
          : `${total}, ${out} of them out of this key's reach, which it keeps and removeAbout can't drop: leave it about at most ${Math.max(NOTE_ABOUT_MAX - out, 0)} items this key reaches`,
      );
    }
    const same =
      wanted.length === stored.length &&
      wanted.every((id) => stored.includes(id));
    return same ? undefined : wanted;
  }

  /**
   * Refuses an edit to a note from anyone but its author and its product's
   * own bot: anyone else who reaches it comments.
   */
  function requireNoteEdit(
    tx: Tx | Db,
    actor: ActingActor,
    row: IssueRow,
    key: string,
  ): void {
    const ownerId = ownerIdOf(tx, row.productId);
    if (actor.id === row.createdBy || actor.id === ownerId) return;
    const names = actorRefs(tx, [row.createdBy, ownerId]);
    const authorRef = names.get(row.createdBy);
    const author = authorRef?.name ?? "its author";
    // a person authors a note only by filing the issue it was turned from, and people edit nothing over the API
    const authorEdits = authorRef?.kind !== "human";
    const owner =
      ownerId === null
        ? undefined
        : `${names.get(ownerId)?.name ?? "its owner"}, the bot of ${key.slice(0, key.lastIndexOf("-"))}`;
    const editors =
      owner === undefined || ownerId === row.createdBy
        ? authorEdits
          ? `only ${author} edits it`
          : "no bot edits it"
        : authorEdits
          ? `only ${author} and ${owner}, edit it`
          : `only ${owner}, edits it`;
    throw new ForbiddenError(
      `${key} is a note by ${author}, and ${editors}: add what you know with add_comment on ${key}`,
    );
  }

  /** The notes `refs` name for a decision to replace: each current, and one `actor` may edit. */
  function replacedRows(
    tx: Tx,
    actor: ActingActor,
    refs: string[],
  ): IssueRow[] {
    const rows = aboutRows(tx, actor, refs, "replaces");
    for (const note of hydrate(tx, rows, actor)) {
      if (note.type !== "note") {
        throw new ValidationError(
          `replaces names ${note.key}, ${aType(note.type)}: a decision replaces notes only, so leave it out of replaces, and list it in about when the decision applies to it`,
        );
      }
      if (note.status !== "current") {
        throw new ValidationError(
          `replaces names ${note.key}, which is archived already${note.replacedBy ? `, replaced by ${note.replacedBy.key}: send the key of the one in force` : ": leave it out"}`,
        );
      }
      requireItemWrite(tx, actor, note, "replace a note");
      requireNoteEdit(tx, actor, note, note.key);
    }
    return rows;
  }

  /** Refuses a decision over the current notes like it, listing them. */
  function requireNoSimilar(
    tx: Tx,
    actor: ActingActor,
    { ids, total }: ReturnType<typeof similarNotes>,
  ): void {
    if (ids.length === 0) return;
    const found = new Map(
      hydrate(
        tx,
        tx.select().from(issue).where(inArray(issue.id, ids)).all(),
        actor,
      ).map((note) => [note.id, note]),
    );
    const list = ids.map((id) => {
      const { key, title, decision: made } = found.get(id) as Issue;
      return `${key} ${JSON.stringify(title)}${made ? ` (decided by ${made.decidedBy} on ${made.decidedAt.toISOString().slice(0, 10)})` : ""}`;
    });
    throw new ConflictError(
      `nothing was saved, because current notes look similar${total > ids.length ? ` (the nearest ${ids.length} of ${total})` : ""}: ${list.join("; ")}. Read them with get_item, then send the call again with replaces, the keys of those this decision takes the place of, and with separate true when any of the others still holds beside it`,
    );
  }

  /** Archives `row` as replaced by the decision `noteId`; returns the event that records it. */
  function replaceNote(
    tx: Tx,
    actor: ActingActor,
    row: IssueRow,
    noteId: string,
  ): NewEvent {
    tx.insert(noteReplacement)
      .values({ noteId: row.id, replacedBy: noteId })
      .run();
    tx.update(issue)
      .set({ status: "archived", updatedAt: new Date() })
      .where(eq(issue.id, row.id))
      .run();
    return {
      actorId: actor.id,
      subjectType: "issue",
      subjectId: row.id,
      productId: row.productId,
      action: "issue.updated",
      payload: { status: { from: row.status, to: "archived" } },
    };
  }

  /** `resolveIssueRow` among issues and todos: what the routes from before notes find. */
  function workRow(tx: Tx | Db, ref: string, actor: ActingActor): IssueRow {
    const row = resolveIssueRow(tx, ref, actor);
    if (row.type !== "note") return row;
    const productKey = tx
      .select({ key: product.key })
      .from(product)
      .where(eq(product.id, row.productId))
      .get()?.key;
    throw noteOnIssueRoute(`${productKey}-${row.number}`);
  }

  /** Replaces the items the note is about. */
  function setAbout(tx: Tx, noteId: string, itemIds: string[]): void {
    tx.delete(noteAbout).where(eq(noteAbout.noteId, noteId)).run();
    if (itemIds.length === 0) return;
    tx.insert(noteAbout)
      .values(itemIds.map((itemId) => ({ noteId, itemId })))
      .run();
  }

  function validDependencies(refs: string[], field: string): string[] {
    if (refs.length > ITEM_DEPENDENCIES_MAX) {
      throw new ValidationError(
        `${field} takes at most ${ITEM_DEPENDENCIES_MAX} items`,
      );
    }
    return refs.map((ref) => nonBlank(ref, field));
  }

  /** Resolves prerequisite item keys for `dependsOn`/`addDependsOn`, refusing unreachable items, self, and notes. */
  function dependencyRows(
    tx: Tx,
    actor: ActingActor,
    refs: string[],
    field: string,
    selfId?: string,
  ): IssueRow[] {
    const rows = new Map<string, IssueRow>();
    for (const ref of refs) {
      let row: IssueRow;
      try {
        row = resolveIssueRow(tx, ref, actor);
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
        throw new ValidationError(
          `${field} names ${ref}, which this key doesn't reach or which doesn't exist: send keys like TRL-12 of items get_item finds`,
        );
      }
      if (row.id === selfId) {
        throw new ValidationError(
          `${field} names ${ref}, the item itself: an item cannot depend on itself`,
        );
      }
      if (row.type === "note") {
        throw new ValidationError(
          `${field} names ${ref}, which is a note: an item can only depend on a todo or an issue`,
        );
      }
      rows.set(row.id, row);
    }
    return [...rows.values()];
  }

  /**
   * Refuses prerequisites that would close a loop, with its path. A loop can
   * run through items the actor doesn't reach, which the path leaves unnamed.
   */
  function assertNoDependencyCycle(
    tx: Tx,
    actor: ActingActor,
    issueId: string,
    wantedIds: readonly string[],
  ): void {
    const cycle = findDependencyCycle(issueId, wantedIds, (ids) => {
      const edges = new Map<string, string[]>();
      if (ids.length === 0) return edges;
      for (const r of tx
        .select({
          issueId: issueDependency.issueId,
          dependsOnId: issueDependency.dependsOnId,
        })
        .from(issueDependency)
        .where(inArray(issueDependency.issueId, [...ids]))
        .all()) {
        edges.set(r.issueId, [...(edges.get(r.issueId) ?? []), r.dependsOnId]);
      }
      return edges;
    });
    if (cycle === null) return;
    const unique = [...new Set(cycle)];
    const keyMap = new Map(
      tx
        .select({ id: issue.id, key: itemRefColumns.key })
        .from(issue)
        .innerJoin(product, eq(product.id, issue.productId))
        .where(and(inArray(issue.id, unique), itemsSeenBy(actor)))
        .all()
        .map((r) => [r.id, r.key]),
    );
    const path = cycle
      .map((id) => keyMap.get(id) ?? "an item this key can't reach")
      .join(" -> ");
    throw new ValidationError(
      `Dependency cycle: ${path}. Remove a prerequisite to break the loop.`,
    );
  }

  /**
   * Computes the next prerequisite ids for `row` under replace/add/remove (or clears both
   * directions when `type === "note"`). Returns `undefined` when unchanged.
   */
  function wantedDependencies(
    tx: Tx,
    actor: ActingActor,
    row: IssueRow,
    type: IssueType,
    forms: { replace?: string[]; add?: string[]; remove?: string[] },
  ): { ids: string[]; clearIncoming: boolean } | undefined {
    const stored = tx
      .select({ id: issueDependency.dependsOnId })
      .from(issueDependency)
      .where(eq(issueDependency.issueId, row.id))
      .all()
      .map((r) => r.id);
    if (type === "note") {
      const hasIncoming =
        tx
          .select({ one: sql`1` })
          .from(issueDependency)
          .where(eq(issueDependency.dependsOnId, row.id))
          .get() !== undefined;
      if (stored.length === 0 && !hasIncoming) return undefined;
      return { ids: [], clearIncoming: hasIncoming };
    }
    const idsOf = (refs: string[], field: string) =>
      dependencyRows(tx, actor, refs, field, row.id).map((r) => r.id);
    const unreached = () => {
      if (stored.length === 0) return [];
      const reached = new Set(
        tx
          .select({ id: issue.id })
          .from(issue)
          .where(and(inArray(issue.id, stored), itemsSeenBy(actor)))
          .all()
          .map((r) => r.id),
      );
      return stored.filter((id) => !reached.has(id));
    };
    let kept: string[];
    let added: string[] = [];
    if (forms.replace !== undefined) {
      kept = unreached();
      added = idsOf(forms.replace, "dependsOn");
    } else if (forms.add !== undefined || forms.remove !== undefined) {
      const removed = new Set(
        (forms.remove ?? []).flatMap((ref) => {
          try {
            return [resolveIssueRow(tx, ref, actor).id];
          } catch (error) {
            if (error instanceof NotFoundError) return [];
            throw error;
          }
        }),
      );
      kept = stored.filter((id) => !removed.has(id));
      added = idsOf(forms.add ?? [], "addDependsOn");
    } else {
      return undefined;
    }
    const wanted = [...new Set([...kept, ...added])];
    if (wanted.length > ITEM_DEPENDENCIES_MAX) {
      throw new ValidationError(
        `an item can depend on at most ${ITEM_DEPENDENCIES_MAX} items, and this update would give it ${wanted.length}`,
      );
    }
    const same =
      wanted.length === stored.length &&
      wanted.every((id) => stored.includes(id));
    if (same) return undefined;
    assertNoDependencyCycle(tx, actor, row.id, wanted);
    return { ids: wanted, clearIncoming: false };
  }

  function setDependencies(
    tx: Tx,
    actorId: string,
    issueId: string,
    depIds: string[],
    clearIncoming = false,
  ): void {
    tx.delete(issueDependency)
      .where(eq(issueDependency.issueId, issueId))
      .run();
    if (clearIncoming) {
      tx.delete(issueDependency)
        .where(eq(issueDependency.dependsOnId, issueId))
        .run();
    }
    if (depIds.length === 0) return;
    tx.insert(issueDependency)
      .values(
        depIds.map((dependsOnId) => ({
          issueId,
          dependsOnId,
          createdBy: actorId,
        })),
      )
      .run();
  }

  /** Same-product prerequisite keys plus count of cross-product ones, for privacy-safe events. */
  function dependsInEvents(
    tx: Tx,
    issueId: string,
    issueProductId: string,
  ): { keys: string[]; others: number } {
    const rows = tx
      .select({ key: itemRefColumns.key, productId: issue.productId })
      .from(issueDependency)
      .innerJoin(issue, eq(issue.id, issueDependency.dependsOnId))
      .innerJoin(product, eq(product.id, issue.productId))
      .where(eq(issueDependency.issueId, issueId))
      .orderBy(asc(product.key), asc(issue.number))
      .all();
    const keys = rows
      .filter((r) => r.productId === issueProductId)
      .map((r) => r.key);
    return { keys, others: rows.length - keys.length };
  }

  /** Next sequential 1-based `position` for inserting into `project_item`. */
  function nextProjectPosition(tx: Tx, projectId: string): number {
    const row = tx
      .select({ maxPos: sql<number | null>`max(${projectItem.position})` })
      .from(projectItem)
      .where(eq(projectItem.projectId, projectId))
      .get();
    return (row?.maxPos ?? 0) + 1;
  }

  /** Why the actor reaches `row`, an item it reaches; see `ItemAccess`. */
  function accessOf(
    tx: Tx | Db,
    actor: ActingActor,
    row: IssueRow,
  ): ItemAccess {
    if (grantsProduct(actor, row.productId)) return "product";
    const listed = projectIdsOf(actor) ?? [];
    const inListed =
      listed.length > 0 &&
      tx
        .select({ one: sql`1` })
        .from(projectItem)
        .where(
          and(
            eq(projectItem.issueId, row.id),
            inArray(projectItem.projectId, [...listed]),
          ),
        )
        .get() !== undefined;
    return inListed ? "project" : "via_project";
  }

  /**
   * Refuses, with `refusal` of the product's key and whom to ask, an actor
   * whose key doesn't list the product and who isn't the product's owner.
   */
  function requireProductGrant(
    tx: Tx | Db,
    actor: ActingActor,
    productId: string,
    refusal: (productKey: string) => string,
  ): void {
    if (grantsProduct(actor, productId)) return;
    const target = tx
      .select()
      .from(product)
      .where(eq(product.id, productId))
      .get() as Product;
    if (target.ownerId === actor.id) return;
    throw new ForbiddenScopeError(
      `${refusal(target.key)} ${askForGrant(tx, target)}`,
    );
  }

  /**
   * Refuses `doing` on `row` when the actor reaches it only through a project
   * drawing from its products: such a key reads the item and comments on it,
   * and the 403 names the projects, the grants that would allow it and whom
   * to ask.
   */
  function requireItemWrite(
    tx: Tx | Db,
    actor: ActingActor,
    row: IssueRow,
    doing: string,
  ): void {
    if (accessOf(tx, actor, row) !== "via_project") return;
    const target = tx
      .select()
      .from(product)
      .where(eq(product.id, row.productId))
      .get() as Product;
    const slugs = tx
      .select({ slug: project.slug })
      .from(projectItem)
      .innerJoin(project, eq(project.id, projectItem.projectId))
      .where(and(eq(projectItem.issueId, row.id), reachableProjects(actor)))
      .orderBy(asc(project.slug))
      .all()
      .map((p) => p.slug);
    throw new ForbiddenScopeError(
      `${target.key}-${row.number} is visible to this key only through ${projectList(slugs)}, which lets it read the item and comment on it (add_comment) and nothing else: to ${doing}, the bot needs a key that lists ${grantsFor(target.key, slugs)}. ${askForGrant(tx, target)}`,
    );
  }

  /**
   * Refuses `doing` on `row`, an item of `target`, when the key reads that
   * project only through its products and has no grant on the item's product.
   */
  function requireMemberWrite(
    tx: Tx | Db,
    actor: ActingActor,
    target: ProjectRow,
    row: IssueRow,
    doing: string,
  ): void {
    if (projectIdsOf(actor)?.includes(target.id)) return;
    requireProductGrant(
      tx,
      actor,
      row.productId,
      (key) =>
        `${key}-${row.number} is in project ${target.slug}, which this key reads only through its products: to ${doing}, the bot needs a key that lists ${grantsFor(key, [target.slug])}.`,
    );
  }

  /**
   * The actor `ref` names to assign: any actor by id, else the bot with this
   * name ignoring the case of A-Z. An unknown one is a bad field in the body,
   * not a missing target.
   */
  function resolveAssignee(
    tx: Tx | Db,
    ref: string,
    use = "to assign",
  ): string {
    const found =
      tx
        .select({ id: actorTable.id })
        .from(actorTable)
        .where(eq(actorTable.id, ref))
        .get() ??
      tx
        .select({ id: actorTable.id })
        .from(actorTable)
        .where(
          and(
            eq(actorTable.kind, "bot"),
            sql`lower(${actorTable.displayName}) = lower(${ref.trim()})`,
          ),
        )
        .get();
    if (!found) {
      throw new ValidationError(
        `no bot or person ${ref} ${use}: pass a bot's name or id (list_bots lists them) or a person's id`,
      );
    }
    return found.id;
  }

  /** The bot `ref` names by id or by name ignoring the case of A-Z, for `field`; a person or an unknown name is a 422. */
  function resolveBot(tx: Tx | Db, ref: string, field: string): Actor {
    const found =
      tx.select().from(actorTable).where(eq(actorTable.id, ref)).get() ??
      tx
        .select()
        .from(actorTable)
        .where(
          and(
            eq(actorTable.kind, "bot"),
            sql`lower(${actorTable.displayName}) = lower(${ref.trim()})`,
          ),
        )
        .get();
    if (!found) {
      throw new ValidationError(
        `${field} names no bot ${ref}: pass a bot's name or id (list_bots lists them, and whoami gives your own)`,
      );
    }
    if (found.kind !== "bot") {
      throw new ValidationError(
        `${field} must be a bot, and ${ref} is a person: pass a bot's name or id`,
      );
    }
    return found;
  }

  /** The products the actor owns among those it reaches, A to Z by key. */
  function ownProductsOf(tx: Tx | Db, actor: ActingActor): Product[] {
    return tx
      .select()
      .from(product)
      .where(
        and(
          eq(product.ownerId, actor.id),
          amongProducts(product.id, productIdsOf(actor)),
        ),
      )
      .orderBy(asc(product.key))
      .all();
  }

  /** The products the actor's product grant covers, A to Z by key. */
  function grantedProducts(tx: Tx | Db, actor: ActingActor): Product[] {
    return tx
      .select()
      .from(product)
      .where(amongProducts(product.id, productIdsOf(actor)))
      .orderBy(asc(product.key))
      .all();
  }

  /**
   * The products the actor files issues on, A to Z by key: its own grant's,
   * and those the projects it lists draw from; not those it names only
   * through its implicit project read.
   */
  function fileableProducts(tx: Tx | Db, actor: ActingActor): Product[] {
    const reach = reachFor(actor);
    return tx
      .select()
      .from(product)
      .where(
        productsNamed(
          db,
          reach && { ...reach, implicitProjects: false },
          product.id,
        ),
      )
      .orderBy(asc(product.key))
      .all();
  }

  /**
   * The caller's one own product, for a write that names none; with none or
   * several, a 422 listing the products to pick from: its own when it has
   * several, else every one it reaches.
   */
  function defaultProduct(
    tx: Tx | Db,
    actor: ActingActor,
    doing: string,
    field: "product" | "products" = "product",
  ) {
    const own = ownProductsOf(tx, actor);
    if (own.length === 1) return own[0] as Product;
    const choices = own.length > 1 ? own : grantedProducts(tx, actor);
    const keys = choices.map((p) => p.key);
    const listed =
      keys.length === 0
        ? "this key reaches no product"
        : field === "product"
          ? `pick one of ${andList(keys)}`
          : `send products with one or more of ${andList(keys)}`;
    throw new ValidationError(
      own.length > 1
        ? `you own ${keys.length} products, so ${doing} needs ${field}: ${listed}`
        : `you own no product, so ${doing} needs ${field}: ${listed} (list_products describes each)`,
    );
  }

  function ownerIdOf(tx: Tx | Db, productId: string): string | null {
    return (
      tx
        .select({ ownerId: product.ownerId })
        .from(product)
        .where(eq(product.id, productId))
        .get()?.ownerId ?? null
    );
  }

  /**
   * Refuses `actor` a write only the product's owner makes, unless the product
   * has no owner or `actor` is it; `refusal` words the 403 from the owner's name.
   */
  function requireOwner(
    tx: Tx | Db,
    actor: ActingActor,
    productId: string,
    refusal: (owner: string, productKey: string) => string,
  ): void {
    const target = tx
      .select({ key: product.key, ownerId: product.ownerId })
      .from(product)
      .where(eq(product.id, productId))
      .get() as { key: string; ownerId: string | null };
    if (target.ownerId === null || target.ownerId === actor.id) return;
    const owner = actorRefs(tx, [target.ownerId]).get(target.ownerId);
    throw new ForbiddenError(refusal(owner?.name ?? "its owner", target.key));
  }

  /**
   * The admin action changes any field of a product. Without it, only the
   * product's owner may, with the issues action and only `OWNER_EDITS`; one
   * other field sent with them refuses the whole patch.
   */
  function requireProductEdit(
    tx: Tx,
    actor: ActingActor,
    current: Product,
    patch: ProductPatch,
  ): void {
    const actions = actor.scope?.actions;
    if (actions == null || actions.includes("admin")) return;
    const { key, ownerId } = current;
    const may = andList(OWNER_EDITS);
    if (ownerId === null) {
      throw new ForbiddenActionError(
        `this key may not update ${key}: ${key} has no owner, so that needs the admin action. Ask whoever minted the key for one with the admin action, or ask the operator to make a bot its owner with \`trail products set-owner ${key} <bot>\`, who may then change its ${may}.`,
      );
    }
    if (ownerId !== actor.id) {
      const owner = actorRefs(tx, [ownerId]).get(ownerId)?.name ?? "its owner";
      throw new ForbiddenActionError(
        `this key may not update ${key}: only ${owner}, its owner, may change its ${may}, and anyone else needs the admin action. Ask ${owner} to change those, or whoever minted the key for one with the admin action.`,
      );
    }
    const adminOnly = (Object.keys(patch) as (keyof ProductPatch)[]).filter(
      (field) => patch[field] !== undefined && !OWNER_EDITS.includes(field),
    );
    if (adminOnly.length > 0) {
      throw new ForbiddenActionError(
        `this key may not change ${key}'s ${andList(adminOnly)}: that needs the admin action, so nothing was saved. As its owner you may change its ${may}; send only those, or ask whoever minted the key for one with the admin action.`,
      );
    }
    requireAction(actor, "issues", `update ${key}`);
  }

  function productView(tx: Tx | Db, row: Product): ProductView {
    return productViews(tx, [row])[0] as ProductView;
  }

  /** `productView` of each row, in order, in one query however many rows. */
  function productViews(tx: Tx | Db, rows: Product[]): ProductView[] {
    const owners = actorRefs(
      tx,
      rows.map((r) => r.ownerId),
    );
    return rows.map((row) => ({
      ...row,
      owner: row.ownerId === null ? null : (owners.get(row.ownerId) ?? null),
    }));
  }

  /** Each row as the actor reads it, in order: whole where its product grant covers it, else named only. */
  function productReads(
    actor: ActingActor,
    rows: Product[],
  ): (ProductView | NamedProduct)[] {
    const granted = new Map(
      productViews(
        db,
        rows.filter((r) => grantsProduct(actor, r.id)),
      ).map((v) => [v.id, v]),
    );
    return rows.map(
      (row) =>
        granted.get(row.id) ?? { id: row.id, key: row.key, name: row.name },
    );
  }

  function statusUpdateViews(
    tx: Tx | Db,
    rows: (
      | typeof productStatusUpdate.$inferSelect
      | typeof projectStatusUpdate.$inferSelect
    )[],
  ): StatusUpdate[] {
    const productKeys = new Map(
      tx
        .select({ id: product.id, key: product.key })
        .from(product)
        .where(
          inArray(product.id, [
            ...new Set(
              rows.flatMap((r) => ("productId" in r ? [r.productId] : [])),
            ),
          ]),
        )
        .all()
        .map((p) => [p.id, p.key]),
    );
    const slugs = new Map(
      tx
        .select({ id: project.id, slug: project.slug })
        .from(project)
        .where(
          inArray(project.id, [
            ...new Set(
              rows.flatMap((r) => ("projectId" in r ? [r.projectId] : [])),
            ),
          ]),
        )
        .all()
        .map((p) => [p.id, p.slug]),
    );
    return rows.map((r) => ({
      id: r.id,
      productId: "productId" in r ? r.productId : null,
      productKey:
        "productId" in r ? (productKeys.get(r.productId) ?? null) : null,
      projectId: "projectId" in r ? r.projectId : null,
      projectSlug: "projectId" in r ? (slugs.get(r.projectId) ?? null) : null,
      authorId: r.authorId,
      body: r.body,
      health: r.health,
      externalRef: "externalRef" in r ? r.externalRef : null,
      sourceAuthor: "sourceAuthor" in r ? r.sourceAuthor : null,
      createdAt: r.createdAt,
    }));
  }

  /** The project as `actor` sees it; see `ProjectView`. */
  function projectView(
    tx: Tx | Db,
    row: ProjectRow,
    actor: ActingActor,
  ): ProjectView {
    return projectViews(tx, [row], actor)[0] as ProjectView;
  }

  /** `projectView` with its `progress` and `workflow`, as a project read shows it. */
  function projectRead(
    tx: Tx | Db,
    row: ProjectRow,
    actor: ActingActor,
  ): ProjectView {
    const view = projectView(tx, row, actor);
    const items =
      progressItems(
        tx,
        [row.id],
        itemsReached(
          db,
          reachFor(actor),
          projectItem.issueId,
          projectItem.productId,
        ),
      ).get(row.id) ?? [];
    return {
      ...view,
      progress: projectProgress(items, view.products, row.targetDate),
      workflow: projectWorkflow(tx, row.id, itemsSeenBy(actor)),
    };
  }

  const noItems = (): ItemCounts => ({
    triage: 0,
    open: 0,
    in_progress: 0,
    done: 0,
    canceled: 0,
  });
  const noNotes = (): NoteCounts => ({ current: 0, archived: 0 });

  /** `projectView` of each row, in order, in a fixed number of queries however many rows. */
  function projectViews(
    tx: Tx | Db,
    rows: ProjectRow[],
    actor: ActingActor,
  ): ProjectView[] {
    if (rows.length === 0) return [];
    const projectIds = rows.map((r) => r.id);
    const reach = reachFor(actor);
    const named =
      reach === null
        ? null
        : new Set(
            tx
              .select({ id: product.id })
              .from(product)
              .where(productsNamed(db, reach, product.id))
              .all()
              .map((p) => p.id),
          );
    const productsOf = new Map<
      string,
      { id: string; key: string; name: string }[]
    >();
    for (const { projectId, ...p } of tx
      .select({
        projectId: projectProduct.projectId,
        id: product.id,
        key: product.key,
        name: product.name,
      })
      .from(projectProduct)
      .innerJoin(product, eq(product.id, projectProduct.productId))
      .where(inArray(projectProduct.projectId, projectIds))
      .orderBy(asc(product.key))
      .all()) {
      productsOf.set(projectId, [...(productsOf.get(projectId) ?? []), p]);
    }
    const countsOf = new Map<string, ItemCounts>();
    const notesOf = new Map<string, NoteCounts>();
    for (const { projectId, status, n } of tx
      .select({
        projectId: projectItem.projectId,
        status: issue.status,
        n: sql<number>`count(*)`,
      })
      .from(projectItem)
      .innerJoin(issue, eq(issue.id, projectItem.issueId))
      .where(
        and(
          inArray(projectItem.projectId, projectIds),
          itemsReached(db, reach, projectItem.issueId, projectItem.productId),
        ),
      )
      .groupBy(projectItem.projectId, issue.status)
      .all()) {
      if (isNoteStatus(status)) {
        const notes = notesOf.get(projectId) ?? noNotes();
        notes[status] = n;
        notesOf.set(projectId, notes);
        continue;
      }
      const counts = countsOf.get(projectId) ?? noItems();
      counts[status] = n;
      countsOf.set(projectId, counts);
    }
    const latestRows = tx
      .select()
      .from(projectStatusUpdate)
      .where(
        and(
          inArray(projectStatusUpdate.projectId, projectIds),
          sql`${projectStatusUpdate.id} = (select s.id from project_status_update s where s.project_id = ${projectStatusUpdate.projectId} order by s.created_at desc, s.id desc limit 1)`,
        ),
      )
      .all();
    const latestViews = statusUpdateViews(tx, latestRows);
    const latestOf = new Map(
      latestRows.map((r, i) => [r.projectId, latestViews[i] as StatusUpdate]),
    );
    const wfCountsOf = projectWorkflowCounts(
      tx,
      projectIds,
      itemsReached(db, reach, projectItem.issueId, projectItem.productId),
    );
    const refs = actorRefs(tx, [
      ...rows.map((r) => r.leadId),
      ...latestRows.map((r) => r.authorId),
    ]);
    return rows.map((row) => {
      const all = productsOf.get(row.id) ?? [];
      const products = all.filter((p) => named === null || named.has(p.id));
      const latest = latestOf.get(row.id);
      return {
        ...row,
        lead: refs.get(row.leadId) as ActorRef,
        products,
        hiddenProducts: products.length < all.length,
        counts: countsOf.get(row.id) ?? noItems(),
        workflowCounts: wfCountsOf.get(row.id) ?? emptyWorkflowCounts(),
        notes: notesOf.get(row.id) ?? noNotes(),
        latestStatusUpdate: latest
          ? { ...latest, author: refs.get(latest.authorId) as ActorRef }
          : null,
      };
    });
  }

  function findLabel(tx: Tx, projectId: string, name: string) {
    return tx
      .select()
      .from(label)
      .where(
        and(
          eq(label.productId, projectId),
          sql`${label.name} = ${name} collate nocase`,
        ),
      )
      .get();
  }

  /** The product's labels by these names, matched ignoring the case of A-Z, created when missing. */
  function labelsNamed(tx: Tx, projectId: string, names: string[]): Label[] {
    return names.map(
      (name) =>
        findLabel(tx, projectId, name) ??
        tx
          .insert(label)
          .values({ productId: projectId, name })
          .returning()
          .get(),
    );
  }

  function setLabels(tx: Tx, target: IssueRow, labels: Label[]): void {
    tx.delete(issueLabel).where(eq(issueLabel.issueId, target.id)).run();
    if (labels.length === 0) return;
    tx.insert(issueLabel)
      .values(
        labels.map((l) => ({
          issueId: target.id,
          labelId: l.id,
          productId: target.productId,
        })),
      )
      .run();
  }

  function setLinks(tx: Tx, issueId: string, links: Link[]): void {
    tx.delete(issueLink).where(eq(issueLink.issueId, issueId)).run();
    if (links.length === 0) return;
    tx.insert(issueLink)
      .values(links.map((l) => ({ issueId, ...l })))
      .run();
  }

  /** The product's next issue number, handed out in this transaction. */
  function nextIssueNumber(tx: Tx, projectId: string): number {
    const { issueSeq } = tx
      .update(product)
      .set({
        issueSeq: sql`${product.issueSeq} + 1`,
        // numbering an issue is not an edit to the product
        updatedAt: sql`${product.updatedAt}`,
      })
      .where(eq(product.id, projectId))
      .returning({ issueSeq: product.issueSeq })
      .get() as { issueSeq: number };
    return issueSeq;
  }

  /**
   * The numbers of the issues an import creates, by externalRef. One whose
   * sourceKey, or with none its externalRef, is in the product's own key form
   * (ABC-187), under its key now or an earlier one, keeps that number, so its
   * key still resolves; the product's sequence moves up to the highest kept,
   * then numbers the rest after it by (createdAt, externalRef), whatever the
   * payload order. One whose number another issue already holds is numbered
   * with the rest and listed in `renumbered` with its new key; its source key
   * is the holder's key, which `resolveIssueRow` matches first, so it resolves
   * to the holder.
   */
  function importNumbers(
    tx: Tx,
    target: Product,
    rows: NormalIssue[],
  ): { numbers: Map<string, number>; renumbered: Renumbered[] } {
    const keys = [target.key, ...formerKeys(tx, target.id)];
    const ownKey = new RegExp(`^(?:${keys.join("|")})-([1-9]\\d*)$`);
    const numbers = new Map<string, number>();
    const keptBy = new Map<number, string>();
    const sequenced: NormalIssue[] = [];
    const taken = new Set<string>();
    for (const row of rows) {
      const number = Number(ownKey.exec(row.sourceKey ?? row.externalRef)?.[1]);
      if (!Number.isSafeInteger(number)) {
        sequenced.push(row);
        continue;
      }
      const twin = keptBy.get(number);
      if (twin !== undefined) {
        throw new ValidationError(
          `issues ${twin} and ${row.externalRef} both keep number ${target.key}-${number}: send each issue its own sourceKey`,
        );
      }
      keptBy.set(number, row.externalRef);
      const holder = tx
        .select()
        .from(issue)
        .where(and(eq(issue.productId, target.id), eq(issue.number, number)))
        .get();
      if (holder) {
        taken.add(row.externalRef);
        sequenced.push(row);
        continue;
      }
      numbers.set(row.externalRef, number);
    }
    if (numbers.size > 0) {
      tx.update(product)
        .set({
          issueSeq: sql`max(${product.issueSeq}, ${Math.max(...numbers.values())})`,
          updatedAt: sql`${product.updatedAt}`,
        })
        .where(eq(product.id, target.id))
        .run();
    }
    sequenced.sort(
      (a, b) =>
        a.createdAt.getTime() - b.createdAt.getTime() ||
        (a.externalRef < b.externalRef ? -1 : 1),
    );
    const renumbered: Renumbered[] = [];
    for (const row of sequenced) {
      const number = nextIssueNumber(tx, target.id);
      numbers.set(row.externalRef, number);
      if (taken.has(row.externalRef)) {
        renumbered.push({
          externalRef: row.externalRef,
          sourceKey: row.sourceKey ?? null,
          key: `${target.key}-${number}`,
        });
      }
    }
    return { numbers, renumbered };
  }

  type Tally = Record<"created" | "updated" | "unchanged", ImportCounts>;

  /** The product with the payload's externalRef, created or brought up to date. */
  function importProjectRow(
    tx: Tx,
    actor: ActingActor,
    input: NormalImport,
    tally: Tally,
  ): Product {
    const existing = tx
      .select()
      .from(product)
      .where(eq(product.externalRef, input.externalRef))
      .get();
    // before any key is checked for a clash, so a hidden product and a new one are refused alike
    const scope = actor.scope;
    const limited = scope?.products;
    if (scope && limited && !limited.some((p) => p.id === existing?.id)) {
      throw new ForbiddenScopeError(
        scope.projects.length === 0
          ? `this key may not import a product outside ${reachOf(scope)}. Ask whoever minted the key for one that lists the product, or no product list.`
          : limited.length === 0
            ? `this key may not import a product: it reaches only ${reachOf(scope)}, and an import needs a key that lists the product. Ask whoever minted the key for one that lists the product, or ${unlimitedKey(scope)}.`
            : `this key may not import a product outside ${reachOf({ ...scope, projects: [] })}: its projects don't count, since an import needs a key that lists the product. Ask whoever minted the key for one that lists the product, or ${unlimitedKey(scope)}.`,
      );
    }
    if (!existing) {
      const taken = productKeyedAs(tx, input.key);
      if (taken) {
        throw new ConflictError(
          `product key ${input.key} is taken by ${taken.kind} ${taken.id} ("${taken.name}", externalRef ${taken.externalRef ?? "none"}): send another key for ${input.externalRef}`,
        );
      }
      requireKeyNoSlug(tx, input.key);
      tally.created.projects++;
      return tx
        .insert(product)
        .values({
          externalRef: input.externalRef,
          key: input.key,
          name: input.name,
          description: input.description ?? "",
          createdAt: input.createdAt,
          createdBy: actor.id,
          // the importing bot carries on the product's work, so what it brings in are its todos
          ownerId: actor.id,
        })
        .returning()
        .get();
    }
    requireOwner(
      tx,
      actor,
      existing.id,
      (owner, key) =>
        `${key} is owned by ${owner}, so only ${owner} imports into it: ask ${owner} to run this import, or file the work as issues with file_issue (POST /items with type issue), and ${owner} accepts them from triage`,
    );
    if (productKeyedAs(tx, input.key)?.id !== existing.id) {
      throw new ConflictError(
        `product ${input.externalRef} has key ${existing.key}: send key ${existing.key}, since an import doesn't rename a product (update_product does)`,
      );
    }
    const changed = changedFields(existing, {
      name: input.name,
      description: input.description,
      createdAt: input.createdAt,
    });
    if (isEmpty(changed)) {
      tally.unchanged.projects++;
      return existing;
    }
    tally.updated.projects++;
    return tx
      .update(product)
      .set(changed)
      .where(eq(product.id, existing.id))
      .returning()
      .get() as Product;
  }

  /** The product's labels by `labelKey`: each payload name created when missing, renamed when only its case differs. */
  function importLabels(
    tx: Tx,
    projectId: string,
    names: string[],
    tally: Tally,
  ): Map<string, Label> {
    const labels = new Map<string, Label>();
    for (const name of names) {
      let found = findLabel(tx, projectId, name);
      if (!found) {
        tally.created.labels++;
        found = tx
          .insert(label)
          .values({ productId: projectId, name })
          .returning()
          .get();
      } else if (found.name !== name) {
        // the payload's spelling wins, as it does for every other field
        tally.updated.labels++;
        found = tx
          .update(label)
          .set({ name })
          .where(eq(label.id, found.id))
          .returning()
          .get() as Label;
      } else {
        tally.unchanged.labels++;
      }
      labels.set(labelKey(name), found);
    }
    return labels;
  }

  /** The id of the issue `row` names, created or brought up to date. */
  function importIssue(
    tx: Tx,
    actor: ActingActor,
    target: Product,
    row: NormalIssue,
    current: Issue | undefined,
    /** From `importNumbers`, for a row with no `current`. */
    number: number | undefined,
    labels: Map<string, Label>,
    tally: Tally,
    now: Date,
  ): string {
    // retyped to a note since an earlier run: a note takes no work status or completedAt, and
    // stays the owner's record, so the source no longer writes over it
    if (current?.type === "note") {
      tally.unchanged.issues++;
      return current.id;
    }
    const labelsOf = (names: string[]) =>
      names.map((n) => labels.get(labelKey(n)) as Label);
    const completedAt = completedAtOf(
      row.status,
      row.completedAt ?? current?.completedAt ?? null,
      now,
    );
    if (row.sourceKey !== undefined && row.sourceKey !== current?.sourceKey) {
      const holder = tx
        .select()
        .from(issue)
        .where(eq(issue.sourceKey, row.sourceKey))
        .get();
      if (holder) {
        const visible = productIdsOf(actor);
        // source keys are unique across products, so the 409 itself still tells a scoped key the
        // key is taken somewhere; only a holder the key can see is named
        const who =
          visible === null || visible.includes(holder.productId)
            ? `issue ${holder.id} (externalRef ${holder.externalRef ?? "none"})`
            : "another issue";
        throw new ConflictError(
          `issue ${row.externalRef} sends sourceKey ${row.sourceKey}, but ${who} already has it: a source key names one issue, so send each issue its own Linear identifier`,
        );
      }
    }
    if (!current) {
      const inserted = tx
        .insert(issue)
        .values({
          productId: target.id,
          number: number as number,
          type: legacyTypeOf(target, actor.id),
          // a todo always has an assignee: the importing bot owns the product
          assigneeId:
            legacyTypeOf(target, actor.id) === "todo" ? actor.id : null,
          externalRef: row.externalRef,
          title: row.title,
          description: row.description ?? "",
          status: row.status,
          sourceStatus: row.sourceStatus,
          sourceKey: row.sourceKey ?? null,
          priority: row.priority ?? 0,
          estimate: row.estimate ?? null,
          sourceAuthor: row.sourceAuthor ?? null,
          createdAt: row.createdAt,
          completedAt,
          createdBy: actor.id,
        })
        .returning()
        .get();
      setLabels(tx, inserted, labelsOf(row.labels ?? []));
      setLinks(tx, inserted.id, row.links ?? []);
      tally.created.issues++;
      tally.created.links += row.links?.length ?? 0;
      return inserted.id;
    }

    const changed = changedFields<IssueRow>(current, {
      title: row.title,
      description: row.description,
      status: row.status,
      sourceStatus: row.sourceStatus,
      sourceKey: row.sourceKey,
      priority: row.priority,
      estimate: row.estimate,
      sourceAuthor: row.sourceAuthor,
      createdAt: row.createdAt,
      completedAt,
    });
    const nextLabels =
      row.labels === undefined ? undefined : labelsOf(row.labels);
    const labelsChanged =
      nextLabels !== undefined &&
      !sameJson(current.labels, sortedNames(nextLabels));
    const linksChanged =
      row.links !== undefined && !sameJson(current.links, row.links);
    for (const link of row.links ?? []) {
      const before = current.links.find((l) => l.url === link.url);
      const outcome = !before
        ? "created"
        : before.title === link.title
          ? "unchanged"
          : "updated";
      tally[outcome].links++;
    }
    if (isEmpty(changed) && !labelsChanged && !linksChanged) {
      tally.unchanged.issues++;
      return current.id;
    }
    const endsWait =
      changed.status !== undefined &&
      isClosed(changed.status) &&
      current.waitingOn !== null;
    const unparks =
      changed.status !== undefined &&
      !canPark(current.type, changed.status) &&
      current.parkedUntil !== null;
    tx.update(issue)
      .set({
        ...changed,
        ...(endsWait && NOT_WAITING),
        // a result tells of the ending it was sent for
        ...(changed.status !== undefined && { result: null }),
        ...(unparks && NOT_PARKED),
        updatedAt: now,
      })
      .where(eq(issue.id, current.id))
      .run();
    if (nextLabels && labelsChanged) setLabels(tx, current, nextLabels);
    if (row.links && linksChanged) setLinks(tx, current.id, row.links);
    tally.updated.issues++;
    return current.id;
  }

  function importComments(
    tx: Tx,
    actor: ActingActor,
    issueId: string,
    rows: NormalComment[],
    tally: Tally,
  ): void {
    if (rows.length === 0) return;
    const existing = new Map(
      tx
        .select()
        .from(comment)
        .where(
          and(eq(comment.issueId, issueId), isNotNull(comment.externalRef)),
        )
        .all()
        .map((c) => [c.externalRef, c]),
    );
    for (const row of rows) {
      const current = existing.get(row.externalRef);
      if (!current) {
        tx.insert(comment)
          .values({
            issueId,
            externalRef: row.externalRef,
            body: row.body,
            sourceAuthor: row.sourceAuthor ?? null,
            createdAt: row.createdAt,
            authorId: actor.id,
          })
          .run();
        tally.created.comments++;
        continue;
      }
      const changed = changedFields(current, {
        body: row.body,
        sourceAuthor: row.sourceAuthor,
        createdAt: row.createdAt,
      });
      if (isEmpty(changed)) {
        tally.unchanged.comments++;
        continue;
      }
      tx.update(comment).set(changed).where(eq(comment.id, current.id)).run();
      tally.updated.comments++;
    }
  }

  function importStatusUpdates(
    tx: Tx,
    actor: ActingActor,
    projectId: string,
    rows: NormalImport["statusUpdates"],
    tally: Tally,
  ): void {
    const existing = new Map(
      tx
        .select()
        .from(productStatusUpdate)
        .where(
          and(
            eq(productStatusUpdate.productId, projectId),
            isNotNull(productStatusUpdate.externalRef),
          ),
        )
        .all()
        .map((u) => [u.externalRef, u]),
    );
    for (const row of rows) {
      const current = existing.get(row.externalRef);
      if (!current) {
        tx.insert(productStatusUpdate)
          .values({
            productId: projectId,
            externalRef: row.externalRef,
            body: row.body,
            health: row.health,
            sourceAuthor: row.sourceAuthor ?? null,
            createdAt: row.createdAt,
            authorId: actor.id,
          })
          .run();
        tally.created.statusUpdates++;
        continue;
      }
      const changed = changedFields(current, {
        body: row.body,
        health: row.health,
        sourceAuthor: row.sourceAuthor,
        createdAt: row.createdAt,
      });
      if (isEmpty(changed)) {
        tally.unchanged.statusUpdates++;
        continue;
      }
      tx.update(productStatusUpdate)
        .set(changed)
        .where(eq(productStatusUpdate.id, current.id))
        .run();
      tally.updated.statusUpdates++;
    }
  }

  const sortedNames = (labels: Label[]) =>
    labels.map((l) => l.name).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  /** The item's create event, with the type and product an item event carries. */
  function itemCreated(tx: Tx, actor: ActingActor, created: Issue): NewEvent {
    const about =
      created.type === "note"
        ? aboutInEvents(tx, created.id, created.productId)
        : undefined;
    const deps =
      created.type !== "note"
        ? dependsInEvents(tx, created.id, created.productId)
        : undefined;
    const hasDeps =
      deps !== undefined && (deps.keys.length > 0 || deps.others > 0);
    return {
      actorId: actor.id,
      subjectType: "issue",
      subjectId: created.id,
      productId: created.productId,
      action: "issue.created",
      payload: {
        key: created.key,
        type: created.type,
        product: created.productKey,
        title: created.title,
        description: created.description,
        status: created.status,
        assigneeId: created.assigneeId,
        estimate: created.estimate,
        priority: created.priority,
        labels: created.labels,
        links: created.links,
        externalRef: created.externalRef,
        ...(about && { about: about.keys, aboutOthers: about.others }),
        ...(hasDeps && {
          dependsOn: deps.keys,
          dependsOnOthers: deps.others,
        }),
        ...(created.waitingOn !== null && {
          waitingOn: created.waitingOn,
          ask: created.ask,
          ...(created.choices && { choices: created.choices }),
        }),
      },
    };
  }

  /**
   * Inserts an item in its type's first status under the product's next
   * number, with its labels and links. `skipped` holds the names a filer
   * outside the product sent that the product has no label for.
   */
  function insertItem(
    tx: Tx,
    actor: ActingActor,
    target: Product,
    columns: Omit<
      typeof issue.$inferInsert,
      "productId" | "status" | "number" | "createdBy"
    > & { type: IssueType },
    labelNames: string[],
    links: Link[],
  ): { row: IssueRow; skipped: string[] } {
    const row = tx
      .insert(issue)
      .values({
        ...columns,
        productId: target.id,
        status: startStatus[columns.type],
        number: nextIssueNumber(tx, target.id),
        createdBy: actor.id,
      })
      .returning()
      .get();
    // a filer outside the product attaches the owner's labels, never adds its own to the set
    const { labels, skipped } = labelsFor(
      tx,
      target.id,
      labelNames,
      columns.type !== "todo" &&
        target.ownerId !== null &&
        target.ownerId !== actor.id,
    );
    setLabels(tx, row, labels);
    setLinks(tx, row.id, links);
    return { row, skipped };
  }

  /** Posts a comment on `target`; returns it with the event that records it. */
  function insertComment(
    tx: Tx,
    actor: ActingActor,
    target: IssueRow,
    {
      fileIds = [],
      ...fields
    }: { body: string; externalRef: string | null; fileIds?: string[] },
  ): { result: Comment; event: NewEvent } {
    const created = tx
      .insert(comment)
      .values({
        ...fields,
        issueId: target.id,
        authorId: actor.id,
        fileCount: fileIds.length,
      })
      .returning()
      .get();
    const files = postFiles(tx, {
      ids: fileIds,
      authorId: actor.id,
      issueId: target.id,
      commentId: created.id,
    });
    return {
      result: { ...created, files },
      event: {
        actorId: actor.id,
        subjectType: "comment",
        subjectId: created.id,
        productId: target.productId,
        action: "comment.created",
        payload: {
          issueId: created.issueId,
          body: created.body,
          externalRef: created.externalRef,
          ...(files.length > 0 && {
            files: files.map(({ id, name, size, type }) => ({
              id,
              name,
              size,
              type,
            })),
          }),
        },
      },
    };
  }

  /** An item as issue.create stored it before migration 0015: projectId (now its product's id, the same row) and no type. */
  type LegacyStoredItem = Omit<Issue, "productId" | "productKey" | "type"> & {
    projectId: string;
  };

  /** A created or updated item, with the label names a bot outside its product sent that the product has no label for. */
  type WrittenItem = Issue & {
    skippedLabels?: string[];
    /** the comment an update posted with it */
    commentId?: string;
  };

  /**
   * A create's product and project as the call named them, and `place`, which
   * settles both for the write. A replay passes `settled`, the product its
   * stored item is on, for the product the call left out, so no default read
   * from current data refuses it.
   */
  type Placement = {
    product?: Product;
    project?: ProjectRow;
    place: (settled?: Product) => { product: Product; project?: ProjectRow };
  };

  const storedProductId = (item: WrittenItem | LegacyStoredItem) =>
    "productId" in item ? item.productId : item.projectId;

  /**
   * The product's labels by these names; an `outsider` attaches only those the
   * product has, the rest are `skipped`, while anyone else creates the missing.
   */
  function labelsFor(
    tx: Tx,
    productId: string,
    names: string[],
    outsider: boolean,
  ): { labels: Label[]; skipped: string[] } {
    if (!outsider) {
      return { labels: labelsNamed(tx, productId, names), skipped: [] };
    }
    const found = names.map((name) => findLabel(tx, productId, name));
    return {
      labels: found.filter((l) => l !== undefined),
      skipped: names.filter((_, i) => found[i] === undefined),
    };
  }

  const withSkipped = (item: Issue, skipped: string[]): WrittenItem =>
    skipped.length === 0 ? item : { ...item, skippedLabels: skipped };

  /**
   * A created or updated item as `actor` sees it now: its projects, and a
   * note's about and decision, are those the caller reaches, since a replay may come from
   * another key of the bot or after a scope edit; a stored replay from before
   * items carried their product key and projects, or before migration 0023 gave
   * them filedFor, 0032 choices, 0034 result or 0035 the parked fields, is brought to
   * today's shape.
   */
  function currentShape(
    item: WrittenItem | LegacyStoredItem,
    actor: ActingActor,
  ): WrittenItem {
    if ("productKey" in item) {
      const projects = projectsSeenBy(db, [item.id], actor).map(
        ({ slug, name }) => ({ slug, name }),
      );
      const dep =
        dependenciesOf(
          db,
          item.type === "note" ? [] : [item.id],
          itemsSeenBy(actor),
        ).get(item.id) ?? noDependencies();
      const current: WrittenItem = {
        ...item,
        projects,
        filedFor: item.filedFor ?? null,
        choices: item.choices ?? null,
        result: item.result ?? null,
        parkedUntil: item.parkedUntil ?? null,
        parkedReason: item.parkedReason ?? null,
        parkedBy: item.parkedBy ?? null,
        workflowState: deriveWorkflowState({
          type: item.type,
          status: item.status,
          waitingOn: item.waitingOn ?? null,
          parkedUntil: item.parkedUntil ?? null,
          unfinishedBlockerCount: dep.blockedBy.length + dep.hiddenBlockers,
        }),
        ...dep,
      };
      if (item.type !== "note") return current;
      const about = aboutOf(db, [item.id], actor).get(item.id) ?? [];
      const { decision: _, replacedBy: __, ...rest } = current;
      return {
        ...rest,
        about,
        ...decisionParts(db, [item.id], itemsSeenBy(actor)).get(item.id),
      };
    }
    const { projectId, ...stored } = item;
    // the stored item has no type: the one migration 0015 gave the row
    const { type } = db
      .select({ type: issue.type })
      .from(issue)
      .where(eq(issue.id, item.id))
      .get() as { type: IssueType };
    return hydrateOne(
      db,
      {
        ...NOT_WAITING,
        ...NOT_PARKED,
        ...stored,
        result: null,
        productId: projectId,
        type,
      },
      actor,
    );
  }

  /** The calling bot's handler, refused when the operator has set none. */
  function handlerIdOf(tx: Tx, actor: ActingActor): string {
    const bot = tx
      .select({ name: actorTable.displayName, handlerId: actorTable.handlerId })
      .from(actorTable)
      .where(eq(actorTable.id, actor.id))
      .get() as { name: string; handlerId: string | null };
    if (bot.handlerId === null) {
      throw new ValidationError(
        `filed_for "handler" files the issue for the person you work for, and you have no handler: leave filed_for out to file it as your own, or ask the operator to set one with \`trail bot handler "${bot.name}" <email>\``,
      );
    }
    return bot.handlerId;
  }

  /**
   * Creates an item: an issue starts in triage, a todo open and always
   * assigned, a note current and never assigned. `input.product` names the
   * product, else `fallback` picks it; `typeOf` decides the type once the
   * product is known, and `asked` is the type the caller asked for by the
   * call it made (none for the legacy create). `assignee` left out assigns a
   * todo to the product's owner, else the caller. An idempotency key is checked
   * against the input as sent, so what `fallback`, `typeOf` and the default
   * assignee read from current data can't turn a retry into a mismatch.
   * `placement`, when given, replaces how the product is named and picked, and
   * may put the item in a project. A person's issue is filed for that person, a
   * bot's with `filed_for` for its handler; `filed_for` on a todo or a note is refused.
   * `beside` writes more with the item: `check` runs before the item takes its
   * number and gives what to write once it has, and `request` joins what an
   * idempotency key is checked against.
   */
  function createItem(
    actor: ActingActor,
    input: ItemInput,
    options: WriteOptions,
    {
      asked,
      fallback,
      typeOf,
      placement,
      beside,
    }: {
      asked: IssueType | undefined;
      fallback?: (tx: Tx) => Product;
      typeOf: (target: Product) => IssueType;
      placement?: (tx: Tx) => Placement;
      beside?: {
        request: object;
        check: (tx: Tx, target: Product) => (id: string) => NewEvent[];
      };
    },
  ): WrittenItem {
    if (actor.kind === "human" && input.assignee != null) {
      throw new ForbiddenError(
        "a person files an issue unassigned: drop the assignee, and the product's bot assigns it",
      );
    }
    // before the assignee is resolved, so an unknown name isn't refused for the name first
    if (asked === "note" && input.assignee != null) {
      throw new ValidationError(
        "a note has no assignee, since nobody has to act on it: leave assignee out, and file an issue (file_issue) for work someone has to do, listing it in the note's about",
      );
    }
    const wait = waitAtStart(input, asked, actor.id);
    const { columns: sent, labels: labelNames, links } = newItemFields(input);
    const { externalRef } = sent;
    const about =
      input.about === undefined ? undefined : validAbout(input.about, "about");
    const dependsOn =
      input.dependsOn === undefined
        ? undefined
        : validDependencies(input.dependsOn, "dependsOn");
    const created = currentShape(
      create(actor, options, "issue.create", (tx) => {
        const placed = placement?.(tx) ?? productPlacement(tx);
        const named = placed.product;
        const assignee =
          input.assignee == null
            ? input.assignee
            : resolveAssignee(tx, input.assignee);
        // who may put an item where: run by the write and by a replay
        const authorize = (settled?: Product) => {
          const { product, project } = placed.place(settled);
          const type = typeOf(product);
          if (type === "todo" && actor.kind === "human") {
            throw new ForbiddenError(
              "a person files issues, not todos: file it as an issue, and the product's bot accepts it from triage",
            );
          }
          if (input.filed_for !== undefined && type !== "issue") {
            throw new ValidationError(
              `filed_for is an issue's field, the person an issue is filed for: leave it out of ${aType(type)}, or file an issue with file_issue (POST /items with type issue)`,
            );
          }
          if (about !== undefined && type !== "note") {
            throw new ValidationError(
              "about is a note's field, the items it is about: leave it out of a todo or an issue, and add a note about the item with add_note",
            );
          }
          if (dependsOn !== undefined && type === "note") {
            throw new ValidationError(
              "dependsOn is for todos and issues only, not notes: leave dependsOn out, or use about to link a note to items",
            );
          }
          if (
            type === "note" &&
            (input.priority !== undefined || input.estimate !== undefined)
          ) {
            throw new ValidationError(
              "a note has no priority or estimate, since nobody has to act on it: leave both out, and file an issue (file_issue) for work someone has to do, listing it in the note's about",
            );
          }
          if (type === "todo") {
            requireOwner(tx, actor, product.id, ownerAddsTodos);
          }
          return { product, project, type };
        };
        return {
          request: {
            type: asked,
            productId: named?.id,
            projectId: placed.project?.id,
            assigneeId: assignee,
            ...sent,
            labels: labelNames,
            links,
            about,
            ...(dependsOn !== undefined && { dependsOn }),
            filed_for: input.filed_for,
            waitingOn: wait?.waitingOn,
            ask: wait?.ask,
            choices: wait?.choices ?? undefined,
            ...beside?.request,
          },
          // as issue.create hashed it before migration 0015, when every create named its product and none a project
          legacyRequest: named &&
            placed.project === undefined &&
            input.filed_for === undefined &&
            dependsOn === undefined &&
            wait === undefined && {
              projectId: named.id,
              ...sent,
              assigneeId: assignee ?? null,
              labels: labelNames,
              links,
            },
          replay: (stored: WrittenItem | LegacyStoredItem) => {
            authorize(findProduct(tx, storedProductId(stored), undefined));
            resolveIssueRow(tx, stored.id, actor);
          },
          write: () => {
            const { product, project: into, type } = authorize();
            if (type === "todo" && assignee === null) {
              throw new ValidationError(
                "a todo always has an assignee: leave assignee out to assign it to the product's owner, or name a bot",
              );
            }
            const assigneeId =
              assignee ??
              (type === "todo" ? (product.ownerId ?? actor.id) : null);
            const filedForId =
              actor.kind === "human"
                ? actor.id
                : input.filed_for === "handler"
                  ? handlerIdOf(tx, actor)
                  : null;
            const aboutIds =
              type === "note"
                ? aboutRows(tx, actor, about ?? [], "about").map((r) => r.id)
                : [];
            const depIds =
              type !== "note" && dependsOn !== undefined
                ? dependencyRows(tx, actor, dependsOn, "dependsOn").map(
                    (r) => r.id,
                  )
                : [];
            if (externalRef !== null) {
              const twin = tx
                .select({ id: issue.id, number: issue.number })
                .from(issue)
                .where(
                  and(
                    eq(issue.productId, product.id),
                    eq(issue.externalRef, externalRef),
                  ),
                )
                .get();
              if (twin) {
                // a key reaching the product through a project must not learn the number of an item outside it
                const readable = tx
                  .select({ id: issue.id })
                  .from(issue)
                  .where(
                    and(
                      eq(issue.id, twin.id),
                      itemsReached(
                        db,
                        reachFor(actor),
                        issue.id,
                        issue.productId,
                      ),
                    ),
                  )
                  .get();
                throw new ConflictError(
                  readable
                    ? `externalRef ${externalRef} is already on item ${product.key}-${twin.number}: update that item with update_item (PATCH /items/{key}) if you may edit it, or send a different externalRef`
                    : `externalRef ${externalRef} is already used in this product by an item this key cannot read: send a different externalRef`,
                );
              }
            }
            const writeBeside = beside?.check(tx, product);
            const { row, skipped } = insertItem(
              tx,
              actor,
              product,
              { ...sent, ...wait, type, assigneeId, filedForId },
              labelNames,
              links,
            );
            if (type === "note") setAbout(tx, row.id, aboutIds);
            if (depIds.length > 0)
              setDependencies(tx, actor.id, row.id, depIds);
            if (into !== undefined) {
              tx.insert(projectItem)
                .values({
                  projectId: into.id,
                  issueId: row.id,
                  productId: product.id,
                  addedBy: actor.id,
                  position: nextProjectPosition(tx, into.id),
                })
                .run();
              touchProject(tx, into.id);
            }
            const others = writeBeside?.(row.id) ?? [];
            const created = hydrateOne(tx, row, actor);
            const event = [itemCreated(tx, actor, created), ...others];
            if (into !== undefined) {
              event.push(
                membership(actor, into, row, "project.item_added", created.key),
              );
            }
            return { result: withSkipped(created, skipped), event };
          },
        };
      }),
      actor,
    );
    return withPullRequest(created);

    /** The product `input.product` names among the actor's product grant, else the one `fallback` picks; no project. */
    function productPlacement(tx: Tx): Placement {
      const named =
        input.product === undefined
          ? undefined
          : resolveProduct(tx, input.product, actor, noProductToFileOn);
      return {
        product: named,
        place: (settled) => ({
          product: named ?? settled ?? (fallback as (tx: Tx) => Product)(tx),
        }),
      };
    }
  }

  /**
   * Where file_issue puts an issue: `product` and `project` as sent, resolved
   * among what the actor may name and reaches, and checked against an
   * idempotency key; `place` reads current data for what was left out.
   */
  function issuePlacement(
    tx: Tx,
    actor: ActingActor,
    ref: string | undefined,
    slug: string | undefined,
    tool = "file_issue",
    item: "issue" | "note" = "issue",
  ): Placement {
    const named =
      ref === undefined
        ? undefined
        : resolveNamedProduct(tx, ref, actor, noProductToFileOn);
    if (named !== undefined) requireFilingGrant(tx, actor, named, item);
    const into =
      slug === undefined ? undefined : resolveProject(tx, slug, actor);
    return {
      product: named,
      project: into,
      place: (settled) => {
        if (into !== undefined) {
          return {
            product: drawnProduct(
              tx,
              actor,
              into,
              named ?? settled,
              tool,
              item,
            ),
            project: into,
          };
        }
        const product = named as Product;
        if (grantsProduct(actor, product.id)) return { product };
        return { product, project: onlyProject(tx, actor, product, tool) };
      },
    };
  }

  /**
   * The product of `into` the item goes to: `named` when the project draws
   * from it, else the project's one product. Of `into`'s products the actor
   * files on those its product grant covers, or on all of them when `into` is
   * one of its own projects, so the item stays one it reaches; a refusal names
   * those and only counts the rest.
   */
  function drawnProduct(
    tx: Tx,
    actor: ActingActor,
    into: ProjectRow,
    named: Product | undefined,
    tool: string,
    item: "issue" | "note",
  ): Product {
    const drawn = tx
      .select(getTableColumns(product))
      .from(product)
      .innerJoin(projectProduct, eq(projectProduct.productId, product.id))
      .where(eq(projectProduct.projectId, into.id))
      .orderBy(product.key)
      .all();
    const ownProject = projectIdsOf(actor)?.includes(into.id) ?? true;
    const fileable = ownProject
      ? drawn
      : drawn.filter((p) => grantsProduct(actor, p.id));
    const keys = fileable.map((p) => p.key);
    const others = drawn.length - fileable.length;
    const drawsFrom = andList(
      others === 0
        ? keys
        : [...keys, `${others} other product${others === 1 ? "" : "s"}`],
    );
    const sendOne = keys.length === 1 ? keys[0] : `one of ${andList(keys)}`;
    if (named !== undefined) {
      if (fileable.some((p) => p.id === named.id)) return named;
      if (drawn.some((p) => p.id === named.id)) {
        const slugs = projectsDrawingFrom(tx, actor, named.id).map(
          (p) => p.slug,
        );
        throw new ValidationError(
          `this key files on product ${named.key} only through ${projectList(slugs)}, not project ${into.slug}: send ${projectArgs(slugs)} with product ${named.key}, or send product with ${sendOne} and project ${into.slug}`,
        );
      }
      throw new ValidationError(
        drawn.length === 0
          ? `project ${into.slug} draws from no product yet, so nothing is filed into it: ${item === "note" ? "add the note" : "file the issue"} on ${named.key} without project, then add it with add_to_project (POST /projects/{slug}/items)`
          : `project ${into.slug} draws from ${drawsFrom}, not ${named.key}: send product with ${sendOne}, or a project that draws from ${named.key} (list_projects shows each one's products)`,
      );
    }
    // a project the actor reaches but doesn't list draws from a product its grant covers
    if (drawn.length === 1) return fileable[0] as Product;
    throw new ValidationError(
      drawn.length === 0
        ? `project ${into.slug} draws from no product yet, so ${tool} needs product: send the key (like TRL) of the product the ${item} is for, without project, then add the ${item} with add_to_project (POST /projects/{slug}/items)`
        : `project ${into.slug} draws from ${drawsFrom}, so ${tool} needs product: send product with ${others === 0 ? "one of them" : sendOne}`,
    );
  }

  /** The key's one project, for an issue on a product it reaches only through projects; with several, a 422 listing them. */
  function onlyProject(
    tx: Tx,
    actor: ActingActor,
    named: Product,
    tool: string,
  ): ProjectRow {
    const via = projectsDrawingFrom(tx, actor, named.id);
    if (actor.scope?.projects.length === 1 && via.length === 1) {
      return via[0] as ProjectRow;
    }
    const slugs = via.map((p) => p.slug);
    throw new ValidationError(
      `this key reaches product ${named.key} only through ${projectList(slugs)}, so ${tool} needs project: resend with ${projectArgs(slugs)}`,
    );
  }

  /** "Exactly one of product and project" for a status update read or write. */
  function statusTargetOf(
    target: StatusTarget,
    doing: string,
  ): { product: string } | { project: string } {
    const product = target.product?.trim() || undefined;
    const projectSlug = target.project?.trim() || undefined;
    if ((product === undefined) === (projectSlug === undefined)) {
      throw new ValidationError(
        `${doing} takes exactly one of product (a key like TRL) and project (a slug like launch-q4): send ${product === undefined ? "one" : "only one"} of them`,
      );
    }
    return product === undefined
      ? { project: projectSlug as string }
      : { product: product };
  }

  /** Who may change a project: a bot whose key has the issues action and reaches one of its products. */
  function requireProjectWrite(
    actor: ActingActor,
    doing: string,
    slug: string,
    slugOnly?: string,
  ): void {
    requireBot(actor, doing);
    requireAction(actor, "issues", doing, () =>
      resolveProject(db, slug, actor, slugOnly),
    );
  }

  /** The product that has or had this key, in any case: no other product takes it, nor a project as its slug. */
  function productKeyedAs(tx: Tx, key: string): Product | undefined {
    return tx.select().from(product).where(productKeyed(tx, key)).get();
  }

  /** Refuses a key that another product than `own` has or had, or that is a project's slug. */
  function requireKeyFree(tx: Tx, key: string, own?: Product): void {
    const taken = productKeyedAs(tx, key);
    if (taken && taken.id !== own?.id) {
      throw new ConflictError(
        `product key ${key} is taken by ${taken.kind} "${taken.name}": choose another key`,
      );
    }
    requireKeyNoSlug(tx, key);
  }

  /** Refuses a product's key, on a create or a rename, that is a project's slug in another case. */
  function requireKeyNoSlug(tx: Tx, key: string): void {
    const clash = tx
      .select({ slug: project.slug })
      .from(project)
      .where(eq(project.slug, key.toLowerCase()))
      .get();
    if (clash) {
      throw new ConflictError(
        `product key ${key} is the slug of project ${clash.slug}, and a product's key never matches a project's slug: choose another key`,
      );
    }
  }

  /** `base`, or `base-2`, `base-3`, ... : the first slug no project holds and no product key matches. */
  function freeSlug(tx: Tx, base: string): string {
    const taken = (slug: string) =>
      tx
        .select({ id: project.id })
        .from(project)
        .where(eq(project.slug, slug))
        .get() !== undefined || productKeyedAs(tx, slug) !== undefined;
    if (!taken(base)) return base;
    for (let n = 2; ; n++) {
      const suffix = `-${n}`;
      const slug = `${base.slice(0, SLUG_MAX - suffix.length).replace(/-+$/, "")}${suffix}`;
      if (!taken(slug)) return slug;
    }
  }

  /** The item refs of an add or remove, checked for count before any lookup. */
  function validItemRefs(refs: string[], doing: string): string[] {
    if (refs.length === 0) {
      throw new ValidationError(
        `${doing} needs at least one item: send items as keys like TRL-12`,
      );
    }
    if (refs.length > PROJECT_ITEMS_MAX) {
      throw new ValidationError(
        `items names ${refs.length} items, over the limit of ${PROJECT_ITEMS_MAX}: send them in calls of ${PROJECT_ITEMS_MAX} or fewer`,
      );
    }
    return refs;
  }

  const membership = (
    actor: ActingActor,
    target: ProjectRow,
    row: Pick<IssueRow, "id" | "productId">,
    action: "project.item_added" | "project.item_removed",
    key: string,
  ): NewEvent => ({
    actorId: actor.id,
    subjectType: "issue",
    subjectId: row.id,
    productId: row.productId,
    projectId: target.id,
    action,
    payload: { project: target.slug, key },
  });

  /**
   * Puts items at the end of a project they aren't in yet, in order. A product
   * the project doesn't draw from yet joins it with its first item, and the
   * actor's key must list that product. Returns the membership events and the
   * project as it is now.
   */
  function joinProject(
    tx: Tx,
    actor: ActingActor,
    target: ProjectRow,
    items: Pick<Issue, "id" | "key" | "productId">[],
  ): { events: NewEvent[]; project: ProjectRow } {
    if (items.length === 0) return { events: [], project: target };
    const drawn = new Set(
      tx
        .select({ id: projectProduct.productId })
        .from(projectProduct)
        .where(eq(projectProduct.projectId, target.id))
        .all()
        .map((p) => p.id),
    );
    for (const { key: itemKey, productId } of items) {
      if (drawn.has(productId)) continue;
      requireProductGrant(
        tx,
        actor,
        productId,
        (key) =>
          `adding ${itemKey} to project ${target.slug} would draw ${target.slug} from product ${key}: to add it, the bot needs a key that lists product ${key}.`,
      );
      tx.insert(projectProduct)
        .values({ projectId: target.id, productId })
        .run();
      drawn.add(productId);
    }
    const first = nextProjectPosition(tx, target.id);
    const events = items.map((item, at) => {
      tx.insert(projectItem)
        .values({
          projectId: target.id,
          issueId: item.id,
          productId: item.productId,
          addedBy: actor.id,
          position: first + at,
        })
        .run();
      return membership(actor, target, item, "project.item_added", item.key);
    });
    return { events, project: touchProject(tx, target.id) };
  }

  /** A project's edit time moves when its items change, so lists sort it as touched. Returns the project as it is now. */
  function touchProject(tx: Tx, projectId: string): ProjectRow {
    return tx
      .update(project)
      .set({ updatedAt: new Date() })
      .where(eq(project.id, projectId))
      .returning()
      .get() as ProjectRow;
  }

  /** Product changes, owner by bot, as the product event payload carries them. */
  function productFields(
    tx: Tx | Db,
    input: { repoUrl?: string | null; owner?: string | null },
  ) {
    return {
      repoUrl: validRepoUrl(input.repoUrl),
      ownerId:
        input.owner == null
          ? input.owner
          : resolveBot(tx, input.owner, "owner").id,
    };
  }

  /** Inserts a product or team whose key and externalRef no row holds, with its product.created event. */
  function insertProduct(
    tx: Tx,
    actor: ActingActor,
    fields: Omit<
      typeof product.$inferInsert,
      "id" | "createdBy" | "createdAt" | "updatedAt" | "issueSeq"
    > & { key: string; kind: ProductKind },
  ): Write<Product> {
    requireKeyFree(tx, fields.key);
    if (fields.externalRef != null) {
      const twin = tx
        .select()
        .from(product)
        .where(eq(product.externalRef, fields.externalRef))
        .get();
      if (twin) {
        throw new ConflictError(
          `externalRef ${fields.externalRef} is already on product ${twin.key}: use that product, or send a different externalRef`,
        );
      }
    }
    const created = tx
      .insert(product)
      .values({ ...fields, createdBy: actor.id })
      .returning()
      .get();
    return {
      result: created,
      event: {
        actorId: actor.id,
        subjectType: "product",
        subjectId: created.id,
        productId: created.id,
        action: "product.created",
        payload: {
          name: created.name,
          key: created.key,
          kind: created.kind,
          description: created.description,
          externalRef: created.externalRef,
          repoUrl: created.repoUrl,
          ownerId: created.ownerId,
        },
      },
    };
  }

  /**
   * The products and teams the bot owns, whatever its key reaches, A to Z by
   * key: who may create a team is decided on these.
   */
  function everythingOwnedBy(tx: Tx | Db, actorId: string): Product[] {
    return tx
      .select()
      .from(product)
      .where(eq(product.ownerId, actorId))
      .orderBy(asc(product.key))
      .all();
  }

  /**
   * Refuses a team to a bot that owns a product or a team already, naming where
   * its work goes instead: by key only what the calling key reaches, since a
   * write it can't make there is no next step.
   */
  function requireOwnsNothing(tx: Tx, actor: ActingActor): void {
    const owned = everythingOwnedBy(tx, actor.id);
    if (owned.length === 0) return;
    const admin =
      "an admin creates more products or teams with create_product (POST /products)";
    const products = owned.filter((p) => p.kind === "product");
    if (products.length > 0) {
      const reached = products.filter((p) => grantsProduct(actor, p.id));
      const keys = andList(reached.map((p) => p.key));
      throw new ConflictError(
        reached.length === 0
          ? `you own a product this key doesn't reach, and a team is only for a bot that owns no product or team: ask whoever minted the key to add your product to it and keep your own work there, or ask an admin, who creates more products or teams with create_product (POST /products)`
          : `you own product${plural(reached.length)} ${keys}, and a team is only for a bot that owns no product or team: keep your own work in ${reached.length > 1 ? "one of them" : keys} (add_todo, add_note with product ${reached[0]?.key}); ${admin}`,
      );
    }
    const team = owned.find((p) => grantsProduct(actor, p.id));
    throw new ConflictError(
      team === undefined
        ? `you already own a team this key doesn't reach, and a bot creates at most one team itself: ask whoever minted the key to add your team to it, or ask an admin, who creates more products or teams with create_product (POST /products)`
        : `you already own team ${team.key}, and a bot creates at most one team itself: keep your own work there (add_todo, add_note with product ${team.key}); ${admin}`,
    );
  }

  /**
   * `requireKeyFree` for a caller who may see neither the product nor the
   * project in the way: its words tell neither apart.
   */
  function requireKeyAvailable(tx: Tx, key: string, own?: Product): void {
    const taken = productKeyedAs(tx, key);
    const held =
      (taken !== undefined && taken.id !== own?.id) ||
      tx
        .select({ id: project.id })
        .from(project)
        .where(eq(project.slug, key.toLowerCase()))
        .get() !== undefined;
    if (held) {
      throw new ConflictError("that key is not available: choose another key");
    }
  }

  /**
   * Adds the team `keyId` just created to that key when it lists projects, so
   * a key limited only to projects works in it at once. A key that lists
   * neither projects nor products reaches everything, and a row would narrow it.
   */
  function extendProjectKey(tx: Tx, keyId: string, productId: string) {
    const listed = tx
      .select({ id: apiKeyProject.apiKeyId })
      .from(apiKeyProject)
      .where(eq(apiKeyProject.apiKeyId, keyId))
      .limit(1)
      .get();
    if (!listed) return;
    tx.insert(apiKeyProduct)
      .values({ apiKeyId: keyId, productId })
      .onConflictDoNothing()
      .run();
  }

  /** Adds `productId` to every live key of the bot whose product list is limited, so those keys reach it at once. */
  function extendLimitedKeys(tx: Tx, actorId: string, productId: string) {
    const limited = tx
      .selectDistinct({ id: apiKeyProduct.apiKeyId })
      .from(apiKeyProduct)
      .innerJoin(apiKey, eq(apiKey.id, apiKeyProduct.apiKeyId))
      .where(and(eq(apiKey.actorId, actorId), isNull(apiKey.revokedAt)))
      .all();
    if (limited.length === 0) return;
    // a key that lists the product already keeps its row
    tx.insert(apiKeyProduct)
      .values(limited.map((k) => ({ apiKeyId: k.id, productId })))
      .onConflictDoNothing()
      .run();
  }

  return {
    /** A bot with the admin action and an unrestricted key creates a product; it owns it unless `owner` names another bot. */
    createProduct(
      actor: ActingActor,
      input: ProductInput,
      options: WriteOptions = {},
    ): ProductView {
      requireBot(actor, "create a product");
      requireAction(actor, "admin", "create a product");
      const scope = actor.scope;
      // before the key is checked, so a taken key in a hidden product tells it nothing
      if (scope?.products) {
        throw new ForbiddenScopeError(
          `this key may not create a product: it reaches only ${reachOf(scope)}. Ask whoever minted the key for ${unlimitedKey(scope)}.`,
        );
      }
      const fields = {
        name: nonBlank(input.name, "name"),
        key: validProductKey(input.key),
        description: input.description ?? "",
        externalRef: optionalRef(input.externalRef),
        repoUrl: validRepoUrl(input.repoUrl) ?? null,
      };
      const kind = input.kind ?? "product";
      // the stored scope keeps the name it had before products and projects split
      const row = create(actor, options, "project.create", (tx) => {
        const owner =
          input.owner === undefined
            ? undefined
            : (productFields(tx, { owner: input.owner }).ownerId ?? null);
        const ownerId = owner === undefined ? actor.id : owner;
        return {
          // kind only when a team, so a retry of a create stored before kind still matches
          request: {
            ...fields,
            ownerId: owner,
            ...(kind === "team" && { kind }),
          },
          // as project.create hashed it before migration 0015, which had no repoUrl or owner to send
          legacyRequest:
            owner === undefined && fields.repoUrl === null && kind === "product"
              ? {
                  name: fields.name,
                  key: fields.key,
                  description: fields.description,
                  externalRef: fields.externalRef,
                }
              : undefined,
          write: () => {
            const written = insertProduct(tx, actor, {
              ...fields,
              kind,
              ownerId,
            });
            // a team's owner works in it at once, as after create_team
            if (kind === "team" && ownerId !== null) {
              extendLimitedKeys(tx, ownerId, written.result.id);
            }
            return written;
          },
        };
      });
      // a replay stored before migration 0015 lacks the owner and repoUrl columns, and one before 0022
      // lacks kind: read them from the row
      const stored: Partial<Product> & Pick<Product, "id"> = row;
      return productView(
        db,
        "ownerId" in stored && "kind" in stored
          ? row
          : (db.select().from(product).where(eq(product.id, row.id)).get() ??
              row),
      );
    },

    /**
     * A bot that owns no product and no team creates its one team, owned by
     * itself, with the issues action. Its keys with a product list reach the
     * team at once, and so does the calling key when it lists only projects.
     */
    createTeam(
      actor: ActingActor,
      input: TeamInput,
      options: WriteOptions = {},
    ): ProductView {
      requireBot(actor, "create a team");
      requireAction(actor, "issues", "create a team");
      const fields = {
        name: nonBlank(input.name, "name"),
        key: validProductKey(input.key),
        description: input.description ?? "",
      };
      const row = create(actor, options, "team.create", (tx) => ({
        request: fields,
        // in write, not before it: a replay of the create finds the team it made
        write: () => {
          requireOwnsNothing(tx, actor);
          requireKeyAvailable(tx, fields.key);
          const written = insertProduct(tx, actor, {
            ...fields,
            kind: "team",
            ownerId: actor.id,
          });
          extendLimitedKeys(tx, actor.id, written.result.id);
          if (actor.keyId !== undefined) {
            extendProjectKey(tx, actor.keyId, written.result.id);
          }
          return written;
        },
      }));
      return productView(db, row);
    },

    /**
     * A patch that changes nothing writes nothing and emits no event. The
     * owner changes `OWNER_EDITS` without the admin action, which everything
     * else needs. A product's owner changes only when it has none or the
     * caller is it. A key it leaves becomes its alias, and one it takes back
     * stops being one.
     */
    updateProduct(
      actor: ActingActor,
      ref: string,
      patch: ProductPatch,
    ): ProductView {
      requireBot(actor, "update a product");
      // an inbox-only key reaches no product: say so, not that this one is missing
      if (actor.scope?.inboxOnly) {
        requireAction(actor, "issues", "update a product");
      }
      return commit((tx) => {
        const current = resolveProduct(tx, ref, actor);
        requireProductEdit(tx, actor, current, patch);
        const next = {
          name:
            patch.name === undefined ? undefined : nonBlank(patch.name, "name"),
          description: patch.description,
          kind: patch.kind,
          key: patch.key === undefined ? undefined : validProductKey(patch.key),
          ...productFields(tx, patch),
        };
        // the CLI's products set-owner (service/product-admin.ts) reassigns without this check
        if (next.ownerId !== undefined && next.ownerId !== current.ownerId) {
          requireOwner(
            tx,
            actor,
            current.id,
            (owner, key) =>
              `${key} is owned by ${owner}: only ${owner} may hand it to another bot or clear its owner over the API. The operator reassigns it with \`trail products set-owner ${key} <bot>\``,
          );
        }
        const changes = changesOf(current, next);
        if (isEmpty(changes)) {
          return { result: productView(tx, current), event: null };
        }
        if (next.key !== undefined && next.key !== current.key) {
          if (actor.scope?.products) {
            requireKeyAvailable(tx, next.key, current);
          } else {
            requireKeyFree(tx, next.key, current);
          }
          tx.delete(productKeyAlias)
            .where(eq(productKeyAlias.key, next.key))
            .run();
          tx.insert(productKeyAlias)
            .values({ key: current.key, productId: current.id })
            .run();
        }
        const updated = tx
          .update(product)
          .set(next)
          .where(eq(product.id, current.id))
          .returning()
          .get() as Product;
        if (
          updated.kind === "team" &&
          updated.ownerId !== null &&
          ("kind" in changes || "ownerId" in changes)
        ) {
          extendLimitedKeys(tx, updated.ownerId, updated.id);
        }
        return {
          result: productView(tx, updated),
          event: {
            actorId: actor.id,
            subjectType: "product",
            subjectId: current.id,
            productId: current.id,
            action: "product.updated",
            payload: changes,
          },
        };
      });
    },

    /** A product the actor may name: one its products or projects reach; whole, with its notes per status. */
    getProduct(actor: ActingActor, ref: string): ProductDetail | NamedProduct {
      requireAction(actor, "read", "read a product", () =>
        resolveNamedProduct(db, ref, actor),
      );
      const read = productReads(actor, [
        resolveNamedProduct(db, ref, actor),
      ])[0] as ProductView | NamedProduct;
      if (!("createdBy" in read)) return read;
      const notes = noNotes();
      for (const { status, n } of db
        .select({ status: issue.status, n: sql<number>`count(*)` })
        .from(issue)
        // by status, not type: issue_note_status_check makes them the same rows, and status is in
        // issue_product_status_created_idx, so the count reads the index alone
        .where(
          and(
            eq(issue.productId, read.id),
            inArray(issue.status, [...noteStatuses]),
          ),
        )
        .groupBy(issue.status)
        .all()) {
        if (isNoteStatus(status)) notes[status] = n;
      }
      return { ...read, notes };
    },

    /** What is decided, waited on, under way and finished lately in a product, of the items the actor reaches. */
    getOverview(actor: ActingActor, ref: string): Overview {
      requireAction(actor, "read", "read a product's overview", () =>
        resolveNamedProduct(db, ref, actor),
      );
      const read = productReads(actor, [
        resolveNamedProduct(db, ref, actor),
      ])[0] as ProductView | NamedProduct;
      return overviewOf(db, read, itemsSeenBy(actor));
    },

    /** Newest first; the products the actor may name, with those its projects draw from; with `kind`, only those of that kind it reads whole. */
    listProducts(
      actor: ActingActor,
      query: PageQuery & { kind?: ProductKind } = {},
    ): Page<ProductView | NamedProduct> {
      requireAction(actor, "read", "list products");
      const visible = [productsNamed(db, reachFor(actor), product.id)];
      // a product named only through a project hides its kind, so a filter on kind leaves it out
      if (query.kind !== undefined) {
        visible.push(
          eq(product.kind, query.kind),
          amongProducts(product.id, productIdsOf(actor)),
        );
      }
      const found = page(
        product,
        "desc",
        query,
        visible,
        (where, orderBy, limit) =>
          db
            .select()
            .from(product)
            .where(where)
            .orderBy(...orderBy)
            .limit(limit)
            .all(),
      );
      return { ...found, items: productReads(actor, found.items) };
    },

    /**
     * Adds a todo: planned work, open from the start and always assigned. With
     * no `product`, the caller's own product when it owns exactly one. In a
     * product with an owner, only the owner may.
     */
    addTodo(
      actor: ActingActor,
      input: ItemInput,
      options: WriteOptions = {},
    ): WrittenItem {
      if (input.project !== undefined) {
        throw new ValidationError(
          "add_todo takes no project: add the todo without it, then add it to the project with add_to_project (POST /projects/{slug}/items); file_issue (POST /items) is what takes project",
        );
      }
      requireAction(actor, "issues", "add a todo", () =>
        input.product === undefined
          ? undefined
          : resolveProduct(db, input.product, actor, noProductToFileOn),
      );
      return createItem(actor, input, options, {
        asked: "todo",
        fallback: (tx) => defaultProduct(tx, actor, "add_todo"),
        typeOf: () => "todo",
      });
    },

    /**
     * Creates a plan's todos in one transaction, numbered in the order sent:
     * all of them, with their dependencies and project, or none. The product,
     * its owner rule and each todo's defaults are `addTodo`'s, the project's
     * rules `addToProject`'s.
     */
    addPlan(
      actor: ActingActor,
      input: PlanInput,
      options: WriteOptions = {},
    ): Plan {
      requireBot(actor, "add a plan");
      const productNamed = (tx: Tx | Db) => {
        if (input.product === undefined) return undefined;
        // resolveProduct tells a key that reaches product only through projects to send project in its place, but a plan takes project only beside product
        const named = namedOnly(tx, input.product, actor);
        if (named) {
          throw new NotFoundError(
            `this key reaches product ${named.key} only through projects, and adding a plan to it needs a key that lists ${named.key}`,
          );
        }
        return resolveProduct(tx, input.product, actor, noProductToFileOn);
      };
      requireAction(actor, "issues", "add a plan", () => productNamed(db));
      const takes = "add_plan (POST /plans)";
      if (input.project !== undefined) {
        requireProjectWrite(
          actor,
          "add items to a project",
          input.project,
          takes,
        );
      }
      const steps = planSteps(input.steps, (text) =>
        issueKeyPattern.test(text),
      ).map(({ ref, step, needs }) => ({
        ref,
        needs,
        assignee: step.assignee,
        ...forStep(ref, () => newItemFields(step)),
      }));
      return create(actor, options, "plan.create", (tx) => {
        const named = productNamed(tx);
        const into =
          input.project === undefined
            ? undefined
            : resolveProject(tx, input.project, actor, takes);
        const todos = steps.map(({ assignee, ...step }) => ({
          ...step,
          assigneeId:
            assignee === undefined
              ? undefined
              : forStep(step.ref, () => resolveAssignee(tx, assignee)),
        }));
        return {
          request: { productId: named?.id, projectId: into?.id, todos },
          replay: (stored: Plan) => {
            requireOwner(tx, actor, stored.productId, ownerAddsTodos);
            for (const { id } of stored.items) resolveIssueRow(tx, id, actor);
          },
          write: () => {
            const target = named ?? defaultProduct(tx, actor, "add_plan");
            requireOwner(tx, actor, target.id, ownerAddsTodos);
            // before the first insert, so a key the plan is about to number never resolves
            const existing = todos.map(({ ref, needs }) =>
              forStep(ref, () =>
                dependencyRows(tx, actor, needs.items, "dependsOn").map(
                  (row) => row.id,
                ),
              ),
            );
            const rows = todos.map(
              ({ columns, assigneeId, labels, links }) =>
                insertItem(
                  tx,
                  actor,
                  target,
                  {
                    ...columns,
                    type: "todo",
                    assigneeId: assigneeId ?? target.ownerId ?? actor.id,
                  },
                  labels,
                  links,
                ).row,
            );
            const idOf = new Map(
              todos.map(({ ref }, at) => [ref, (rows[at] as IssueRow).id]),
            );
            for (const [at, { ref, needs }] of todos.entries()) {
              setDependencies(tx, actor.id, idOf.get(ref) as string, [
                ...needs.steps.map((step) => idOf.get(step) as string),
                ...(existing[at] as string[]),
              ]);
            }
            const joined =
              into === undefined
                ? []
                : joinProject(
                    tx,
                    actor,
                    into,
                    rows.map(({ id, number }) => ({
                      id,
                      key: `${target.key}-${number}`,
                      productId: target.id,
                    })),
                  ).events;
            const created = hydrate(tx, rows, actor);
            return {
              result: {
                productId: target.id,
                items: created.map(({ id, key, title, workflowState }, at) => ({
                  ref: (todos[at] as (typeof todos)[number]).ref,
                  id,
                  key,
                  title,
                  workflowState,
                })),
              },
              event: [
                ...created.map((item) => itemCreated(tx, actor, item)),
                ...joined,
              ],
            };
          },
        };
      });
    },

    /**
     * Files an issue on a product the caller may name; it waits in triage
     * until the product's bot accepts or cancels it. With `project` it joins
     * that project in the same write, and the product must be one the project
     * draws from (left out, the project's one product). A key reaching the
     * product only through projects files with `project`, which defaults to
     * the key's one project when it names exactly one.
     */
    fileIssue(
      actor: ActingActor,
      input: ItemInput,
      options: WriteOptions = {},
    ): WrittenItem {
      const ref = input.product?.trim() || undefined;
      const slug = input.project?.trim() || undefined;
      if (ref === undefined && slug === undefined) {
        throw new ValidationError(
          "file_issue needs product: the key (like TRL) of the product the issue is for, or project: the slug (like launch-q4) of a project drawing from one product; list_products and list_projects list them",
        );
      }
      requireAction(actor, "issues", "file an issue", () =>
        slug === undefined
          ? resolveNamedProduct(db, ref as string, actor, noProductToFileOn)
          : resolveProject(db, slug, actor),
      );
      return createItem(actor, input, options, {
        asked: "issue",
        typeOf: () => "issue",
        placement: (tx) => issuePlacement(tx, actor, ref, slug),
      });
    },

    /**
     * Adds a note: a record nobody has to act on, on any product the caller
     * may file an issue on, current from the start and never assigned. With
     * `project` it joins that project as `fileIssue` puts an issue there.
     */
    addNote(
      actor: ActingActor,
      input: ItemInput,
      options: WriteOptions = {},
    ): WrittenItem {
      requireBot(actor, "add a note");
      const ref = input.product?.trim() || undefined;
      const slug = input.project?.trim() || undefined;
      if (ref === undefined && slug === undefined) {
        throw new ValidationError(
          "add_note needs product: the key (like TRL) of the product the note belongs to, or project: the slug (like launch-q4) of a project drawing from one product; list_products and list_projects list them",
        );
      }
      requireAction(actor, "issues", "add a note", () =>
        slug === undefined
          ? resolveNamedProduct(db, ref as string, actor, noProductToFileOn)
          : resolveProject(db, slug, actor),
      );
      return createItem(
        actor,
        { ...input, about: input.about ?? [] },
        options,
        {
          asked: "note",
          typeOf: () => "note",
          placement: (tx) =>
            issuePlacement(tx, actor, ref, slug, "add_note", "note"),
        },
      );
    },

    /**
     * Records a decision: a note that also says who decided and when, on a
     * product as `addNote` puts one there. `comment` stands in for the decider,
     * the date, the item it is about and, without `project`, the product, each
     * unless sent. The notes in `replaces` are archived in the same write, each
     * one the caller may edit. Refused while a similar current note is neither
     * replaced nor waved through with `separate`.
     */
    recordDecision(
      actor: ActingActor,
      input: DecisionInput,
      options: WriteOptions = {},
    ): WrittenItem {
      requireBot(actor, "record a decision");
      const seen = itemsSeenBy(actor);
      const named = () => {
        if (input.project !== undefined) {
          resolveProject(db, input.project, actor);
        } else if (input.product !== undefined) {
          resolveNamedProduct(db, input.product, actor, noProductToFileOn);
        }
      };
      requireAction(actor, "issues", "record a decision", named);
      // the answer, the comment and a refusal over similar notes all show what the key reads
      requireAction(actor, "read", "record a decision", named);
      const heard =
        input.comment === undefined
          ? undefined
          : commentHeard(db, input.comment.trim(), seen);
      if (input.comment !== undefined && heard === undefined) {
        throw new ValidationError(
          `comment names ${input.comment}, which this key doesn't reach or which doesn't exist: send the id list_comments gives a comment`,
        );
      }
      if (input.reason.trim() === "") {
        throw new ValidationError(
          "reason is blank: say why this was decided, and what was turned down, so a later bot can tell whether it still holds",
        );
      }
      const decidedBy = validDecider(
        input.decidedBy?.trim() || heard?.by || "",
      );
      const decidedAt =
        input.decidedAt === undefined
          ? (heard?.at ?? new Date())
          : validTime(input.decidedAt, "decided_at");
      if (decidedAt.getTime() > Date.now()) {
        throw new ValidationError(
          `decided_at is ${input.decidedAt}, in the future: send when it was decided, or leave it out for ${heard ? "when the comment was posted" : "now"}`,
        );
      }
      const project = input.project?.trim() || undefined;
      const ref =
        input.product?.trim() ||
        (project === undefined ? heard?.product : undefined);
      if (ref === undefined && project === undefined) {
        throw new ValidationError(
          "record_decision needs product: the key (like TRL) of the product the decision is about, or project: the slug (like launch-q4) of a project drawing from one product, or comment: the id of the comment that holds the decision; list_products and list_projects list them",
        );
      }
      const replaces = (input.replaces ?? []).map((key) =>
        nonBlank(key, "replaces"),
      );
      return createItem(
        actor,
        {
          product: ref,
          project,
          title: nonBlank(input.decision, "decision"),
          description: input.reason,
          about: input.about ?? (heard ? [heard.item] : []),
        },
        options,
        {
          asked: "note",
          typeOf: () => "note",
          placement: (tx) =>
            issuePlacement(tx, actor, ref, project, "record_decision", "note"),
          beside: {
            request: {
              decision: {
                decidedBy: input.decidedBy,
                decidedAt: input.decidedAt,
                comment: input.comment,
                replaces,
                separate: input.separate,
              },
            },
            check: (tx, target) => {
              const old = replacedRows(tx, actor, replaces);
              if (input.separate !== true) {
                requireNoSimilar(
                  tx,
                  actor,
                  similarNotes(
                    db,
                    target.id,
                    input.decision,
                    old.map((r) => r.id),
                    seen,
                  ),
                );
              }
              return (noteId) => {
                tx.insert(decision)
                  .values({
                    noteId,
                    decidedBy,
                    decidedAt,
                    commentId: heard?.id ?? null,
                  })
                  .run();
                return old.map((row) => replaceNote(tx, actor, row, noteId));
              };
            },
          },
        },
      );
    },

    /** The legacy create: a todo when the caller owns the product, else an issue in triage. */
    createIssue(
      actor: ActingActor,
      input: IssueInput,
      options: WriteOptions = {},
    ): WrittenItem {
      const { projectId, project, product, assigneeId, ...rest } = input;
      const ref = legacyProduct({ projectId, project, product });
      if (ref === undefined) {
        throw new ValidationError(
          "projectId is required: send the product's key, like TRL (project or product are its aliases); list_products lists them",
        );
      }
      requireAction(actor, "issues", "create an issue", () =>
        resolveProduct(db, ref, actor, noProductToFileOn),
      );
      return createItem(
        actor,
        { ...rest, product: ref, assignee: assigneeId ?? undefined },
        options,
        {
          asked: undefined,
          typeOf: (target) => legacyTypeOf(target, actor.id),
        },
      );
    },

    /**
     * A patch that changes nothing writes nothing and emits no event. Setting
     * type todo on an item in triage opens it; a todo is never in triage and
     * never unassigned. On a product with an owner, only the owner moves an
     * item out of triage or changes its type, and only the owner or its filer
     * cancels it. A `comment` is posted in the same transaction, ahead of the
     * change, so the email about an ending without a `result` quotes it.
     * `legacy` words the refusals for update_issue and PATCH /issues, which
     * have no type field.
     */
    updateItem(
      actor: ActingActor,
      ref: string,
      patch: IssuePatch,
      {
        legacy = false,
        idempotencyKey,
      }: WriteOptions & { legacy?: boolean } = {},
    ): WrittenItem {
      requireBot(actor, "update an item");
      // the legacy routes predate notes, and find none
      const findRow = (tx: Tx | Db) =>
        legacy ? workRow(tx, ref, actor) : resolveIssueRow(tx, ref, actor);
      requireAction(actor, "issues", "update an item", () => findRow(db));
      requireItemWrite(db, actor, findRow(db), "update an item");
      const { comment: remark } = patch;
      if (remark !== undefined) {
        requireAction(actor, "comments", "comment on an item", () =>
          findRow(db),
        );
        if (remark.trim() === "") {
          throw new ValidationError("comment must not be empty");
        }
      }
      const next = {
        title:
          patch.title === undefined
            ? undefined
            : nonBlank(patch.title, "title"),
        description: patch.description,
        estimate: validEstimate(patch.estimate),
        priority: validPriority(patch.priority),
      };
      const status =
        patch.status === undefined ? undefined : validStatus(patch.status);
      if (
        patch.labels !== undefined &&
        (patch.addLabels !== undefined || patch.removeLabels !== undefined)
      ) {
        throw new ValidationError(
          "labels replaces the whole set, so it cannot go with addLabels or removeLabels: send labels alone to replace the set, or addLabels and removeLabels to change part of it",
        );
      }
      if (
        patch.links !== undefined &&
        (patch.addLinks !== undefined || patch.removeLinks !== undefined)
      ) {
        throw new ValidationError(
          "links replaces the whole set, so it cannot go with addLinks or removeLinks: send links alone to replace the set, or addLinks and removeLinks to change part of it",
        );
      }
      const addLabels =
        patch.addLabels === undefined
          ? undefined
          : validLabelNames(patch.addLabels);
      const removeKeys = new Set(
        validLabelNames(patch.removeLabels ?? []).map(labelKey),
      );
      const addLinks =
        patch.addLinks === undefined ? undefined : validLinks(patch.addLinks);
      // a title the bot left out must not overwrite the one a link already has
      const untitled = new Set(
        (patch.addLinks ?? [])
          .map(linkFields)
          .filter((l) => (l.title ?? "").trim() === "")
          .map((l) => l.url.trim()),
      );
      const removeUrls = new Set(
        (patch.removeLinks ?? []).map((u) => nonBlank(u, "link url")),
      );
      if (
        patch.about !== undefined &&
        (patch.addAbout !== undefined || patch.removeAbout !== undefined)
      ) {
        throw new ValidationError(
          "about replaces the whole set, so it cannot go with addAbout or removeAbout: send about alone to replace the set, or addAbout and removeAbout to change part of it",
        );
      }
      const aboutSent =
        patch.about === undefined
          ? undefined
          : validAbout(patch.about, "about");
      const addAbout =
        patch.addAbout === undefined
          ? undefined
          : validAbout(patch.addAbout, "addAbout");
      const removeAbout =
        patch.removeAbout === undefined
          ? undefined
          : validAbout(patch.removeAbout, "removeAbout");
      if (
        patch.dependsOn !== undefined &&
        (patch.addDependsOn !== undefined ||
          patch.removeDependsOn !== undefined)
      ) {
        throw new ValidationError(
          "dependsOn replaces the whole set, so it cannot go with addDependsOn or removeDependsOn: send dependsOn alone to replace the set, or addDependsOn and removeDependsOn to change part of it",
        );
      }
      const dependsOnSent =
        patch.dependsOn === undefined
          ? undefined
          : validDependencies(patch.dependsOn, "dependsOn");
      const addDependsOn =
        patch.addDependsOn === undefined
          ? undefined
          : validDependencies(patch.addDependsOn, "addDependsOn");
      const removeDependsOn =
        patch.removeDependsOn === undefined
          ? undefined
          : validDependencies(patch.removeDependsOn, "removeDependsOn");
      const labelNames =
        patch.labels === undefined ? undefined : validLabelNames(patch.labels);
      const replacementLinks =
        patch.links === undefined ? undefined : validLinks(patch.links);
      const waitSent = waitRequested(patch);
      const resultSent =
        patch.result == null ? patch.result : validResult(patch.result);
      const parkSent = parkRequested(patch);
      const change = (tx: Tx, row: IssueRow): Write<WrittenItem> => {
        const current = hydrateOne(tx, row, actor);
        const type = patch.type ?? row.type;
        if (row.type === "note") requireNoteEdit(tx, actor, row, current.key);
        if (current.decision !== undefined) {
          if (type !== "note") {
            throw new ValidationError(
              `${current.key} is a decision, and a decision stays a note: file an issue (file_issue) for the work it leads to`,
            );
          }
          if (next.description?.trim() === "") {
            throw new ValidationError(
              `${current.key} is a decision, and its description is the reason for it, which can't be empty: send description with why it was decided`,
            );
          }
        }
        if (type === "todo" && status === "triage") {
          throw new ValidationError(
            `${current.key} is a todo, and a todo is never in triage: send type issue with status triage in the same update to put it in triage as an issue, or another status to keep it a todo`,
          );
        }
        // a note refuses any assignee below, so the name is never resolved first to be refused as unknown
        let assigneeId =
          patch.assigneeId === undefined
            ? row.assigneeId
            : patch.assigneeId === null || type === "note"
              ? null
              : resolveAssignee(tx, patch.assigneeId);
        if (type === "todo" && assigneeId === null) {
          if (patch.assigneeId === null) {
            throw new ValidationError(
              legacy
                ? `${current.key} is a todo, and a todo always has an assignee, so it can't be unassigned: reassign it by sending assigneeId with another bot's name or id (list_bots lists them)`
                : `${current.key} is a todo, and a todo always has an assignee: assign it to another bot, or send type issue to make it an unassigned issue`,
            );
          }
          assigneeId = ownerIdOf(tx, row.productId) ?? actor.id;
        }
        const nextStatus =
          status ??
          (type === "note"
            ? row.type === "note"
              ? row.status
              : "current"
            : row.type === "note"
              ? startStatus[type]
              : type === "todo" && row.status === "triage"
                ? "open"
                : row.status);
        if (type !== row.type) {
          const retyping =
            type === "note"
              ? "turns an item into a note"
              : row.type === "note"
                ? "turns a note into work"
                : "changes an item's type between todo and issue";
          // requireOwner passes anyone on a product with no owner, but only a product's own bot retypes to or from a note, so there no bot does
          if (
            (type === "note" || row.type === "note") &&
            ownerIdOf(tx, row.productId) === null
          ) {
            const productKey = current.key.slice(
              0,
              current.key.lastIndexOf("-"),
            );
            const instead =
              type === "note"
                ? `add a note about ${current.key} with add_note`
                : "file an issue (file_issue) for the work";
            throw new ForbiddenError(
              `${productKey} has no owner bot, and only a product's own bot ${retyping}: ${instead} instead, or ask the operator to give ${productKey} an owner`,
            );
          }
          requireOwner(
            tx,
            actor,
            row.productId,
            (owner, key) =>
              `only ${owner}, the owner of ${key}, ${retyping}: comment on ${current.key} with add_comment to ask ${owner}`,
          );
        }
        // what the item is after this update, as a refusal words it
        const becomes =
          type === row.type
            ? `${current.key} is ${aType(type)}`
            : `type ${type} makes ${current.key} ${aType(type)}`;
        if (type === "note") {
          if (status !== undefined && !isNoteStatus(status)) {
            throw new ValidationError(
              `${becomes}, and a note's status is current or archived, not ${status}: send one of those, or type issue or todo to make it work someone does`,
            );
          }
          if (patch.assigneeId != null) {
            throw new ValidationError(
              `${becomes}, and a note has no assignee: file an issue (file_issue) for work someone has to do, and list it in the note's about`,
            );
          }
          if (!holdsANotesRank(patch)) {
            throw new ValidationError(
              `${becomes}, and a note has no priority or estimate: leave both out, and file an issue (file_issue) for work someone has to do, listing it in the note's about`,
            );
          }
          if (
            dependsOnSent !== undefined ||
            addDependsOn !== undefined ||
            removeDependsOn !== undefined
          ) {
            throw new ValidationError(
              `${becomes}, and a note has no dependencies: leave dependsOn, addDependsOn and removeDependsOn out, or use about to link a note to items`,
            );
          }
          assigneeId = null;
        } else {
          if (status !== undefined && isNoteStatus(status)) {
            throw new ValidationError(
              `${becomes}, and current and archived are a note's statuses: send ${type === "todo" ? "open, in_progress, done or canceled" : "triage, open, in_progress, done or canceled"}, or type note with it to make it a note`,
            );
          }
          if (
            aboutSent !== undefined ||
            addAbout !== undefined ||
            removeAbout !== undefined
          ) {
            throw new ValidationError(
              `${becomes}, and about, addAbout and removeAbout are a note's, the items it is about: add a note about ${current.key} with add_note instead`,
            );
          }
        }
        const filerCancels =
          nextStatus === "canceled" && row.createdBy === actor.id;
        if (
          row.status === "triage" &&
          nextStatus !== "triage" &&
          !filerCancels
        ) {
          requireOwner(
            tx,
            actor,
            row.productId,
            (owner, key) =>
              `${current.key} is in the triage of ${key}, which ${owner} owns: only ${owner} accepts or cancels it, and its filer may cancel it. Comment on it with add_comment to ask ${owner}`,
          );
        }
        // only the owner reopens a canceled issue (below), so an outsider's cancel would be one its filer couldn't undo
        if (
          nextStatus === "canceled" &&
          row.status !== "canceled" &&
          row.createdBy !== actor.id
        ) {
          requireOwner(
            tx,
            actor,
            row.productId,
            (owner, key) =>
              `${current.key} is on ${key}, which ${owner} owns: only ${owner} or the bot that filed it cancels it. Comment on it with add_comment to ask ${owner}`,
          );
        }
        // an issue filed from outside reached canceled through triage or after it, so reopening it decides triage again
        if (
          row.type === "issue" &&
          row.status === "canceled" &&
          nextStatus !== "canceled" &&
          row.createdBy !== ownerIdOf(tx, row.productId)
        ) {
          requireOwner(
            tx,
            actor,
            row.productId,
            (owner, key) =>
              `${current.key} was filed on ${key}, which ${owner} owns, and was canceled: only ${owner} reopens it. Comment on it with add_comment to ask ${owner}`,
          );
        }
        const now = new Date();
        const wait = waitAfter(row, waitSent, {
          key: current.key,
          becomes,
          type,
          status: nextStatus,
          setBy: actor.id,
          now,
        });
        const park = parkAfter(row, parkSent, {
          key: current.key,
          type,
          status: nextStatus,
          setBy: actor.id,
          now,
        });
        const fields = {
          ...next,
          ...(type === "note" && { priority: 0, estimate: null }),
          type,
          status: nextStatus,
          assigneeId,
          result: resultAfter(row, resultSent, {
            key: current.key,
            becomes,
            type,
            status: nextStatus,
          }),
        };
        const changes = {
          ...changesOf<IssueRow>(row, fields),
          ...(wait && waitChanges(row, wait)),
          ...(park && parkChanges(row, park)),
        };
        // the add and remove forms edit the set read here, under the write lock this transaction holds
        const wantedLabels =
          labelNames ??
          (addLabels === undefined && removeKeys.size === 0
            ? undefined
            : withinIssueCap(
                validLabelNames([
                  ...current.labels.filter((n) => !removeKeys.has(labelKey(n))),
                  ...(addLabels ?? []),
                ]),
                "labels",
              ));
        let labels: Label[] | undefined;
        let skipped: string[] = [];
        if (wantedLabels !== undefined) {
          const ownerId = ownerIdOf(tx, row.productId);
          ({ labels, skipped } = labelsFor(
            tx,
            row.productId,
            wantedLabels,
            ownerId !== null && ownerId !== actor.id,
          ));
          const to = sortedNames(labels);
          if (!sameJson(current.labels, to)) {
            changes.labels = { from: current.labels, to };
          }
        }
        let links = replacementLinks;
        if (
          links === undefined &&
          (addLinks !== undefined || removeUrls.size > 0)
        ) {
          const kept = current.links.filter((l) => !removeUrls.has(l.url));
          for (const added of addLinks ?? []) {
            const at = kept.findIndex((l) => l.url === added.url);
            if (at === -1) kept.push(added);
            else if (!untitled.has(added.url)) {
              kept[at] = added;
            }
          }
          links = withinIssueCap(kept, "links");
        }
        if (links !== undefined && !sameJson(current.links, links)) {
          changes.links = { from: current.links, to: links };
        }
        const aboutIds = wantedAbout(tx, actor, row, type, {
          replace: aboutSent,
          add: addAbout,
          remove: removeAbout,
        });
        const aboutBefore =
          aboutIds === undefined
            ? undefined
            : aboutInEvents(tx, row.id, row.productId);
        const depChange = wantedDependencies(tx, actor, row, type, {
          replace: dependsOnSent,
          add: addDependsOn,
          remove: removeDependsOn,
        });
        const depsBefore =
          depChange === undefined
            ? undefined
            : dependsInEvents(tx, row.id, row.productId);
        if (
          isEmpty(changes) &&
          aboutBefore === undefined &&
          depChange === undefined
        ) {
          return { result: withSkipped(current, skipped), event: null };
        }
        const updatedRow = tx
          .update(issue)
          .set({
            ...fields,
            ...wait,
            ...park,
            completedAt: completedAtOf(nextStatus, row.completedAt, now),
            updatedAt: now,
          })
          .where(eq(issue.id, row.id))
          .returning()
          .get() as IssueRow;
        if (labels && "labels" in changes) setLabels(tx, row, labels);
        if (links && "links" in changes) setLinks(tx, row.id, links);
        if (aboutIds !== undefined) setAbout(tx, row.id, aboutIds);
        // back in force, or work now: no decision stands in its place any more
        if (row.type === "note" && nextStatus !== "archived") {
          tx.delete(noteReplacement)
            .where(eq(noteReplacement.noteId, row.id))
            .run();
        }
        if (depChange !== undefined) {
          setDependencies(
            tx,
            actor.id,
            row.id,
            depChange.ids,
            depChange.clearIncoming,
          );
        }
        const written = hydrateOne(tx, updatedRow, actor);
        if (aboutBefore) {
          const after = aboutInEvents(tx, row.id, row.productId);
          // a swap among other products' items changes nothing an event can show
          if (
            !sameJson(aboutBefore.keys, after.keys) ||
            aboutBefore.others !== after.others
          ) {
            changes.about = { from: aboutBefore.keys, to: after.keys };
            changes.aboutOthers = {
              from: aboutBefore.others,
              to: after.others,
            };
          }
        }
        if (depsBefore) {
          const after = dependsInEvents(tx, row.id, row.productId);
          if (
            !sameJson(depsBefore.keys, after.keys) ||
            depsBefore.others !== after.others
          ) {
            changes.dependsOn = { from: depsBefore.keys, to: after.keys };
            changes.dependsOnOthers = {
              from: depsBefore.others,
              to: after.others,
            };
          }
        }
        return {
          result: withSkipped(written, skipped),
          event: isEmpty(changes)
            ? null
            : {
                actorId: actor.id,
                subjectType: "issue",
                subjectId: row.id,
                productId: row.productId,
                action: "issue.updated",
                payload: changes,
              },
          ...(depChange !== undefined && {
            workflow: { productId: row.productId, projectId: null },
          }),
        };
      };
      const updated = create<WrittenItem>(
        actor,
        { idempotencyKey },
        "issue.update",
        (tx) => {
          const row = findRow(tx);
          requireItemWrite(tx, actor, row, "update an item");
          return {
            request: { issueId: row.id, ...patch },
            replay: () => {
              if (row.type === "note") {
                const { key } = hydrateOne(tx, row, actor);
                requireNoteEdit(tx, actor, row, key);
              }
            },
            write: () => {
              if (remark === undefined) return change(tx, row);
              const posted = insertComment(tx, actor, row, {
                body: remark,
                externalRef: null,
              });
              const changed = change(tx, row);
              return {
                ...changed,
                result: { ...changed.result, commentId: posted.result.id },
                event: [posted.event, changed.event ?? []].flat(),
              };
            },
          };
        },
      );
      return withPullRequest(
        // a replay may come from another key of the bot, or after a scope edit
        idempotencyKey === undefined ? updated : currentShape(updated, actor),
      );
    },

    addComment(
      actor: ActingActor,
      input: CommentInput,
      options: WriteOptions = {},
    ): Comment {
      requireAction(actor, "comments", "comment on an item", () =>
        resolveIssueRow(db, input.issueId, actor),
      );
      const { body = "" } = input;
      const fileIds = validFileIds(input.fileIds ?? []);
      const blank = body.trim() === "";
      if (blank && fileIds.length === 0) {
        throw new ValidationError(
          "body must not be empty on a comment without files",
        );
      }
      const externalRef = optionalRef(input.externalRef);
      return create(actor, options, "comment.create", (tx) => {
        const target = resolveIssueRow(tx, input.issueId, actor);
        const fields = { body: blank ? "" : body, externalRef };
        return {
          // fileIds only when sent, so a key stored before files still replays
          request: {
            issueId: target.id,
            ...fields,
            ...(fileIds.length > 0 && { fileIds }),
          },
          write: () => {
            if (externalRef !== null) {
              const twin = tx
                .select({ id: comment.id })
                .from(comment)
                .where(
                  and(
                    eq(comment.issueId, target.id),
                    eq(comment.externalRef, externalRef),
                  ),
                )
                .get();
              if (twin) {
                throw new ConflictError(
                  `externalRef ${externalRef} is already on comment ${twin.id} of this item: it is posted already, or send a different externalRef`,
                );
              }
            }
            return insertComment(tx, actor, target, { ...fields, fileIds });
          },
        };
      });
    },

    /**
     * Answers the ask an item waits on this person with: their comment and the
     * wait's end in one write, so neither lands alone and a second answer finds
     * the wait gone.
     */
    answerAsk(
      actor: ActingActor,
      { issueId, names, waitingSince, answer }: AnswerInput,
    ): Comment {
      return commit((tx) => {
        const row = resolveIssueRow(tx, issueId, actor);
        if (row.waitingSince?.getTime() !== waitingSince.getTime()) {
          throw new ConflictError(
            row.waitingSince === null
              ? "This ask was already answered or withdrawn."
              : "This ask has changed. Read the new one, then answer.",
            "ask_changed",
          );
        }
        if (!waitsOnAny(row.waitingOn, names)) {
          throw new ForbiddenError(
            `This item is waiting on ${row.waitingOn}, so only they can answer.`,
          );
        }
        if ("choice" in answer && !row.choices?.includes(answer.choice)) {
          throw new ValidationError("That isn't one of this ask's choices.");
        }
        const body = "choice" in answer ? answer.choice : answer.body;
        if (body.trim() === "") {
          throw new ValidationError("body must not be empty");
        }
        const posted = insertComment(tx, actor, row, {
          body,
          externalRef: null,
        });
        tx.update(issue)
          .set({ ...NOT_WAITING, updatedAt: new Date() })
          .where(eq(issue.id, row.id))
          .run();
        return {
          result: posted.result,
          event: [
            posted.event,
            {
              actorId: actor.id,
              subjectType: "issue",
              subjectId: row.id,
              productId: row.productId,
              action: "issue.updated",
              payload: waitChanges(row, NOT_WAITING),
            },
          ],
          askedBy: row.waitingSetBy,
        };
      });
    },

    /** The ids of the items whose parked time has come by `now`, earliest first. */
    parksDue(now: Date): string[] {
      return db
        .select({ id: issue.id })
        .from(issue)
        .where(lte(issue.parkedUntil, now))
        .orderBy(asc(issue.parkedUntil), asc(issue.id))
        .all()
        .map((r) => r.id);
    },

    /**
     * Unparks an item whose time has come and tells its assignee, or the bot that
     * parked it when it has none, in one write, so it happens once whatever stops
     * the server around it. Nothing when it was unparked or parked again since
     * `parksDue` listed it.
     */
    endPark(issueId: string, now: Date): void {
      commit((tx) => {
        const row = tx
          .select()
          .from(issue)
          .where(and(eq(issue.id, issueId), lte(issue.parkedUntil, now)))
          .get();
        if (!row) return { result: undefined, event: null };
        tx.update(issue)
          .set({ ...NOT_PARKED, updatedAt: now })
          .where(eq(issue.id, row.id))
          .run();
        return {
          result: undefined,
          event: {
            // set with parkedUntil, by the issue_parked_set_check CHECK
            actorId: row.parkedBy as string,
            subjectType: "issue",
            subjectId: row.id,
            productId: row.productId,
            action: "issue.updated",
            payload: { ...parkChanges(row, NOT_PARKED), due: true },
          },
        };
      });
    },

    /**
     * Tells one bot of every item of its own that has gone quiet, the bot with the
     * longest quiet one first. A notice is no activity on its item: it writes no
     * event, so no feed, webhook or email carries it.
     */
    nudgeQuiet(now: Date): void {
      const notices = db.transaction((tx) => queueQuietNotices(tx, now), {
        behavior: "immediate",
      });
      for (const notice of notices) bus.publishItem(notice);
    },

    /** Posts a status update on exactly one of a product and a project. */
    createStatusUpdate(
      actor: ActingActor,
      input: StatusUpdateInput,
      options: WriteOptions = {},
    ): StatusUpdate {
      const target = statusTargetOf(input, "post_status_update");
      requireBot(actor, "post a status update");
      requireAction(actor, "status_updates", "post a status update", () =>
        "product" in target
          ? resolveProduct(db, target.product, actor)
          : resolveProject(db, target.project, actor),
      );
      const body = input.body;
      if (body.trim() === "") {
        throw new ValidationError("body must not be empty");
      }
      const health = validHealth(input.health);
      const externalRef = optionalRef(input.externalRef);
      if ("project" in target && externalRef !== null) {
        throw new ValidationError(
          "externalRef is kept on a product's status update only: drop externalRef to post on the project, and send an idempotency key (the Idempotency-Key header over REST, idempotency_key over MCP) to make the post safe to retry",
        );
      }
      return create(actor, options, "status_update.create", (tx) => {
        if ("project" in target) {
          const into = resolveProject(tx, target.project, actor);
          return {
            request: { projectId: into.id, body, health },
            write: () => {
              const created = tx
                .insert(projectStatusUpdate)
                .values({
                  projectId: into.id,
                  body,
                  health,
                  authorId: actor.id,
                })
                .returning()
                .get();
              return {
                result: statusUpdateViews(tx, [created])[0] as StatusUpdate,
                event: {
                  actorId: actor.id,
                  subjectType: "status_update",
                  subjectId: created.id,
                  projectId: into.id,
                  action: "status_update.created",
                  payload: { body, health, project: into.slug },
                },
              };
            },
          };
        }
        const into = resolveProduct(tx, target.product, actor);
        return {
          // projectId, the key requests stored before products were named, so a retry across the rename replays
          request: { projectId: into.id, body, health, externalRef },
          write: () => {
            if (externalRef !== null) {
              const twin = tx
                .select({ id: productStatusUpdate.id })
                .from(productStatusUpdate)
                .where(
                  and(
                    eq(productStatusUpdate.productId, into.id),
                    eq(productStatusUpdate.externalRef, externalRef),
                  ),
                )
                .get();
              if (twin) {
                throw new ConflictError(
                  `externalRef ${externalRef} is already on status update ${twin.id} of product ${into.key}: it is posted already, or send a different externalRef`,
                );
              }
            }
            const created = tx
              .insert(productStatusUpdate)
              .values({
                productId: into.id,
                body,
                health,
                externalRef,
                authorId: actor.id,
              })
              .returning()
              .get();
            return {
              result: statusUpdateViews(tx, [created])[0] as StatusUpdate,
              event: {
                actorId: actor.id,
                subjectType: "status_update",
                subjectId: created.id,
                productId: into.id,
                action: "status_update.created",
                payload: { body, health, externalRef },
              },
            };
          },
        };
      });
    },

    createLabel(
      actor: ActingActor,
      input: LabelInput,
      options: WriteOptions = {},
    ): Label {
      requireBot(actor, "create a label");
      requireAction(actor, "admin", "create a label", () =>
        resolveProduct(db, input.productId, actor),
      );
      const name = nonBlank(input.name, "name");
      return create(actor, options, "label.create", (tx) => {
        const target = resolveProduct(tx, input.productId, actor);
        const authorize = () =>
          requireOwner(
            tx,
            actor,
            target.id,
            (owner, key) =>
              `${key} is owned by ${owner}, so only ${owner} creates its labels: ask ${owner} to create the label "${name}", or file or update the item without it, and a label ${key} lacks comes back in skippedLabels`,
          );
        return {
          // projectId, as requests were stored before products were named
          request: { projectId: target.id, name },
          replay: authorize,
          write: () => {
            authorize();
            const twin = findLabel(tx, target.id, name);
            if (twin) {
              throw new ConflictError(
                `product ${target.key} already has the label "${twin.name}": use it as it is, since label names match ignoring the case of A-Z`,
              );
            }
            const created = tx
              .insert(label)
              .values({ productId: target.id, name })
              .returning()
              .get();
            return {
              result: created,
              event: {
                actorId: actor.id,
                subjectType: "label",
                subjectId: created.id,
                productId: target.id,
                action: "label.created",
                payload: { name },
              },
            };
          },
        };
      });
    },

    /**
     * Creates a project drawing from `products` (the caller's own product when
     * it names none and owns exactly one), led by `lead` (the caller by default).
     */
    createProject(
      actor: ActingActor,
      input: ProjectInput,
      options: WriteOptions = {},
    ): ProjectView {
      requireBot(actor, "create a project");
      requireAction(actor, "issues", "create a project", () => {
        for (const ref of input.products ?? []) resolveProduct(db, ref, actor);
      });
      const name = nonBlank(input.name, "name");
      const slug = input.slug === undefined ? undefined : validSlug(input.slug);
      const targetDate = validTargetDate(input.targetDate) ?? null;
      if (input.products?.length === 0) {
        throw new ValidationError(
          "products must name at least one product: send product keys like TRL, or leave products out to use the one product you own",
        );
      }
      if ((input.products?.length ?? 0) > PROJECT_PRODUCTS_MAX) {
        throw new ValidationError(
          `products names ${input.products?.length} products, over the limit of ${PROJECT_PRODUCTS_MAX}`,
        );
      }
      const row = create(actor, options, "project_group.create", (tx) => {
        const named = input.products?.map(
          (ref) => resolveProduct(tx, ref, actor).id,
        );
        const lead =
          input.lead === undefined
            ? undefined
            : resolveBot(tx, input.lead, "lead").id;
        const fields = { name, goal: input.goal ?? "", targetDate };
        return {
          // as sent: the product a create naming none defaults to can change before a retry
          request: {
            ...fields,
            leadId: lead,
            slug: slug ?? null,
            productIds: named && [...new Set(named)].sort(),
          },
          replay: (stored: ProjectRow) => {
            resolveProject(tx, stored.slug, actor);
          },
          write: () => {
            const productIds = [
              ...new Set(
                named ?? [
                  defaultProduct(tx, actor, "create_project", "products").id,
                ],
              ),
            ];
            if (
              slug !== undefined &&
              tx
                .select({ id: project.id })
                .from(project)
                .where(eq(project.slug, slug))
                .get()
            ) {
              throw new ConflictError(
                `slug ${slug} is taken by another project: choose another slug, or leave slug out to derive a free one from the name`,
              );
            }
            const keyed =
              slug === undefined ? undefined : productKeyedAs(tx, slug);
            if (keyed) {
              throw new ConflictError(
                `slug ${slug} is a product's key, now or from before a rename, and a project's slug never matches one: pick another slug, or leave slug out to derive a free one from the name`,
              );
            }
            const created = tx
              .insert(project)
              .values({
                ...fields,
                leadId: lead ?? actor.id,
                slug: slug ?? freeSlug(tx, slugOfName(name)),
                createdBy: actor.id,
              })
              .returning()
              .get();
            tx.insert(projectProduct)
              .values(
                productIds.map((productId) => ({
                  projectId: created.id,
                  productId,
                })),
              )
              .run();
            return {
              result: created,
              event: {
                actorId: actor.id,
                subjectType: "project",
                subjectId: created.id,
                projectId: created.id,
                action: "project.created",
                payload: {
                  slug: created.slug,
                  name: created.name,
                  goal: created.goal,
                  leadId: created.leadId,
                  targetDate: created.targetDate,
                },
              },
            };
          },
        };
      });
      return projectView(db, row, actor);
    },

    /** A patch that changes nothing writes nothing and emits no event. */
    updateProject(
      actor: ActingActor,
      slug: string,
      patch: ProjectPatch,
    ): ProjectView {
      requireProjectWrite(actor, "update a project", slug);
      const name =
        patch.name === undefined ? undefined : nonBlank(patch.name, "name");
      const targetDate = validTargetDate(patch.targetDate);
      return commit((tx) => {
        const current = resolveProject(tx, slug, actor);
        const next = {
          name,
          goal: patch.goal,
          leadId:
            patch.lead === undefined
              ? undefined
              : resolveBot(tx, patch.lead, "lead").id,
          targetDate,
        };
        const changes = changesOf(current, next);
        if (isEmpty(changes)) {
          return { result: projectView(tx, current, actor), event: null };
        }
        const updated = tx
          .update(project)
          .set(next)
          .where(eq(project.id, current.id))
          .returning()
          .get() as ProjectRow;
        return {
          result: projectView(tx, updated, actor),
          event: {
            actorId: actor.id,
            subjectType: "project",
            subjectId: current.id,
            projectId: current.id,
            action: "project.updated",
            payload: changes,
          },
        };
      });
    },

    getProject(actor: ActingActor, slug: string): ProjectView {
      requireAction(actor, "read", "read a project", () =>
        resolveProject(db, slug, actor),
      );
      return projectRead(db, resolveProject(db, slug, actor), actor);
    },

    /** A project by exact slug, else a product by key: the meaning `project` had before projects. */
    getProjectOrProduct(
      actor: ActingActor,
      ref: string,
    ): ProjectOrProduct<ProductView | NamedProduct> {
      requireAction(actor, "read", "read a project", () =>
        resolveProjectOrProduct(db, ref, actor),
      );
      const found = resolveProjectOrProduct(db, ref, actor);
      return "project" in found
        ? { kind: "project", project: projectRead(db, found.project, actor) }
        : {
            kind: "product",
            product: productReads(actor, [found.product])[0] as
              | ProductView
              | NamedProduct,
          };
    },

    /**
     * create_project and POST /projects: with `key` the deprecated create of a
     * product, else a project. A mix of the two field sets is refused.
     */
    createProjectOrProduct(
      actor: ActingActor,
      input: ProjectInput & {
        key?: string;
        description?: string;
        externalRef?: string | null;
      },
      options: WriteOptions = {},
    ): ProjectOrProduct {
      const { key, description, externalRef, ...fields } = input;
      if (key === undefined) {
        if (description !== undefined || externalRef !== undefined) {
          throw new ValidationError(
            "description and externalRef go with key, which creates a product: send goal to describe a project, or use create_product (POST /products) for a product",
          );
        }
        return {
          kind: "project",
          project: this.createProject(actor, fields, options),
        };
      }
      const projectOnly = (
        ["slug", "goal", "lead", "targetDate", "products"] as const
      ).filter((f) => fields[f] !== undefined);
      if (projectOnly.length > 0) {
        throw new ValidationError(
          `key creates a product (deprecated), and ${andList(projectOnly)} create a project: drop key to create a project, or use create_product (POST /products) for a product`,
        );
      }
      return {
        kind: "product",
        product: this.createProduct(
          actor,
          { name: fields.name, key, description, externalRef },
          options,
        ),
      };
    },

    /** update_project and PATCH /projects/{ref}: a project by slug, else a product by key with its name and description. */
    updateProjectOrProduct(
      actor: ActingActor,
      ref: string,
      patch: ProjectPatch & { description?: string },
    ): ProjectOrProduct {
      const { description, ...fields } = patch;
      if (actor.scope?.inboxOnly) {
        requireAction(actor, "issues", "update a project");
      }
      if (this.whichProjectRef(actor, ref) === "project") {
        if (description !== undefined) {
          throw new ValidationError(
            `${ref} is a project, which has a goal, not a description: send goal instead`,
          );
        }
        return {
          kind: "project",
          project: this.updateProject(actor, ref, fields),
        };
      }
      const projectOnly = (["goal", "lead", "targetDate"] as const).filter(
        (f) => fields[f] !== undefined,
      );
      if (projectOnly.length > 0) {
        throw new ValidationError(
          `${ref} is a product, which has no ${andList(projectOnly)}: change a product with update_product (PATCH /products/{key}), or name a project by its slug`,
        );
      }
      return {
        kind: "product",
        product: this.updateProduct(actor, ref, {
          name: fields.name,
          description,
        }),
      };
    },

    /** Whether `ref` names a project (exact slug) or, by the legacy meaning, a product; neither the caller reaches is a 404. */
    whichProjectRef(actor: ActingActor, ref: string): "project" | "product" {
      return "project" in resolveProjectOrProduct(db, ref, actor)
        ? "project"
        : "product";
    },

    /** Newest first; only projects drawing from a product the caller reaches. */
    listProjects(actor: ActingActor, query: PageQuery = {}): Page<ProjectView> {
      requireAction(actor, "read", "list projects");
      const found = page(
        project,
        "desc",
        query,
        [reachableProjects(actor)],
        (where, orderBy, limit) =>
          db
            .select()
            .from(project)
            .where(where)
            .orderBy(...orderBy)
            .limit(limit)
            .all(),
      );
      return { ...found, items: projectViews(db, found.items, actor) };
    },

    /**
     * Adds items to a project, each item's product joining the project's
     * products when it isn't one yet. An item already in it is left as it is.
     */
    addToProject(
      actor: ActingActor,
      slug: string,
      itemRefs: string[],
    ): { project: ProjectView; added: string[]; unchanged: string[] } {
      validItemRefs(itemRefs, "add_to_project");
      const takes = "add_to_project (POST /projects/{slug}/items)";
      requireProjectWrite(actor, "add items to a project", slug, takes);
      return commit((tx) => {
        const target = resolveProject(tx, slug, actor, takes);
        const items = hydrate(
          tx,
          [
            ...new Map(
              itemRefs
                .map((ref) => resolveIssueRow(tx, ref, actor))
                .map((row) => {
                  requireItemWrite(tx, actor, row, "add it to a project");
                  return [row.id, row] as const;
                }),
            ).values(),
          ],
          actor,
        );
        const inProject = new Set(
          tx
            .select({ id: projectItem.issueId })
            .from(projectItem)
            .where(
              and(
                eq(projectItem.projectId, target.id),
                inArray(
                  projectItem.issueId,
                  items.map((i) => i.id),
                ),
              ),
            )
            .all()
            .map((i) => i.id),
        );
        const joining = items.filter((item) => !inProject.has(item.id));
        const { events, project: touched } = joinProject(
          tx,
          actor,
          target,
          joining,
        );
        return {
          result: {
            project: projectView(tx, touched, actor),
            added: joining.map((item) => item.key),
            unchanged: items
              .filter((item) => inProject.has(item.id))
              .map((item) => item.key),
          },
          event: events,
        };
      });
    },

    /** Takes items out of a project; one not in it is left as it is. The project keeps its products. */
    removeFromProject(
      actor: ActingActor,
      slug: string,
      itemRefs: string[],
    ): { project: ProjectView; removed: string[]; unchanged: string[] } {
      validItemRefs(itemRefs, "remove_from_project");
      const takes = "remove_from_project (DELETE /projects/{slug}/items/{key})";
      requireProjectWrite(actor, "remove items from a project", slug, takes);
      return commit((tx) => {
        const target = resolveProject(tx, slug, actor, takes);
        const items = hydrate(
          tx,
          [
            ...new Map(
              itemRefs
                .map((ref) => resolveIssueRow(tx, ref, actor))
                .map((row) => {
                  requireItemWrite(tx, actor, row, "remove it from a project");
                  const isMember =
                    tx
                      .select({ one: sql`1` })
                      .from(projectItem)
                      .where(
                        and(
                          eq(projectItem.projectId, target.id),
                          eq(projectItem.issueId, row.id),
                        ),
                      )
                      .get() !== undefined;
                  // a non-member is listed unchanged, which needs no grant
                  if (isMember) {
                    requireMemberWrite(
                      tx,
                      actor,
                      target,
                      row,
                      `remove it from ${target.slug}`,
                    );
                  }
                  return [row.id, row] as const;
                }),
            ).values(),
          ],
          actor,
        );
        const events: NewEvent[] = [];
        const removed: string[] = [];
        const unchanged: string[] = [];
        for (const item of items) {
          const gone = tx
            .delete(projectItem)
            .where(
              and(
                eq(projectItem.projectId, target.id),
                eq(projectItem.issueId, item.id),
              ),
            )
            .run().changes;
          if (gone === 0) {
            unchanged.push(item.key);
            continue;
          }
          removed.push(item.key);
          events.push(
            membership(actor, target, item, "project.item_removed", item.key),
          );
        }
        const touched =
          removed.length > 0 ? touchProject(tx, target.id) : target;
        return {
          result: {
            project: projectView(tx, touched, actor),
            removed,
            unchanged,
          },
          event: events,
        };
      });
    },

    /**
     * Sets explicit 1-based step order (`project_item.position`) for non-note items
     * in a project. Named items take positions 1..k in the given order; remaining
     * project items keep their existing relative order after them.
     */
    orderProjectItems(
      actor: ActingActor,
      slug: string,
      itemRefs: string[],
    ): ProjectView {
      if (itemRefs.length === 0) {
        throw new ValidationError(
          "items must list at least one item key to order",
        );
      }
      if (itemRefs.length > PROJECT_ORDER_MAX) {
        throw new ValidationError(
          `order_project_items takes at most ${PROJECT_ORDER_MAX} items`,
        );
      }
      const cleaned = itemRefs.map((r) => nonBlank(r, "items"));
      const takes = "order_project_items (PUT /projects/{slug}/order)";
      requireProjectWrite(actor, "reorder items in a project", slug, takes);
      return commit((tx) => {
        const target = resolveProject(tx, slug, actor, takes);
        const existing = tx
          .select({
            issueId: projectItem.issueId,
            position: projectItem.position,
          })
          .from(projectItem)
          .where(eq(projectItem.projectId, target.id))
          .orderBy(
            asc(projectItem.position),
            asc(projectItem.createdAt),
            asc(projectItem.issueId),
          )
          .all();
        const existingIds = new Set(existing.map((r) => r.issueId));
        const seen = new Set<string>();
        const namedIds: string[] = [];
        for (const ref of cleaned) {
          const row = resolveIssueRow(tx, ref, actor);
          requireItemWrite(tx, actor, row, "reorder it in a project");
          if (row.type === "note") {
            throw new ValidationError(
              `${ref} is a note: only todos and issues have workflow step order`,
            );
          }
          if (!existingIds.has(row.id)) {
            throw new ValidationError(
              `${ref} is not in project ${target.slug}: add it with add_to_project first`,
            );
          }
          if (seen.has(row.id)) {
            throw new ValidationError(
              `${ref} appears more than once in items: list each item once`,
            );
          }
          requireMemberWrite(
            tx,
            actor,
            target,
            row,
            `reorder it in ${target.slug}`,
          );
          seen.add(row.id);
          namedIds.push(row.id);
        }
        const restIds = existing
          .map((r) => r.issueId)
          .filter((id) => !seen.has(id));
        const finalOrder = [...namedIds, ...restIds];
        let changed = false;
        const posById = new Map(existing.map((r) => [r.issueId, r.position]));
        for (let i = 0; i < finalOrder.length; i++) {
          const issueId = finalOrder[i] as string;
          const nextPos = i + 1;
          if (posById.get(issueId) !== nextPos) {
            changed = true;
            tx.update(projectItem)
              .set({ position: nextPos })
              .where(
                and(
                  eq(projectItem.projectId, target.id),
                  eq(projectItem.issueId, issueId),
                ),
              )
              .run();
          }
        }
        const touched = changed ? touchProject(tx, target.id) : target;
        return {
          result: projectRead(tx, touched, actor),
          event: changed
            ? {
                actorId: actor.id,
                subjectType: "project",
                subjectId: target.id,
                projectId: target.id,
                action: "project.order_updated",
                // no item keys: a project's event reaches keys that don't reach all its items
                payload: { slug: target.slug },
              }
            : null,
        };
      });
    },

    /**
     * Upserts a product and its rows by externalRef in one transaction: a new
     * row is created, a changed one updated, an identical one left untouched
     * (updatedAt included), and nothing missing from the payload is deleted.
     * One product.imported event carries the counts; a run that changes
     * nothing writes none.
     */
    importProject(actor: ActingActor, payload: ImportPayload): ImportResult {
      requireBot(actor, "import a product");
      requireAction(actor, "admin", "import a product");
      const input = normalImport(payload);
      return commit((tx) => {
        const tally: Tally = {
          created: zeroCounts(),
          updated: zeroCounts(),
          unchanged: zeroCounts(),
        };
        const now = new Date();
        const target = importProjectRow(tx, actor, input, tally);
        const labels = importLabels(tx, target.id, input.labels, tally);
        const existing = new Map(
          hydrate(
            tx,
            tx
              .select()
              .from(issue)
              .where(
                and(
                  eq(issue.productId, target.id),
                  isNotNull(issue.externalRef),
                ),
              )
              .all(),
            actor,
          ).map((i) => [i.externalRef, i]),
        );
        const { numbers, renumbered } = importNumbers(
          tx,
          target,
          input.issues.filter((row) => !existing.has(row.externalRef)),
        );
        for (const row of input.issues) {
          const issueId = importIssue(
            tx,
            actor,
            target,
            row,
            existing.get(row.externalRef),
            numbers.get(row.externalRef),
            labels,
            tally,
            now,
          );
          importComments(tx, actor, issueId, row.comments, tally);
        }
        importStatusUpdates(tx, actor, target.id, input.statusUpdates, tally);

        const result: ImportResult = {
          product: productView(
            tx,
            tx
              .select()
              .from(product)
              .where(eq(product.id, target.id))
              .get() as Product,
          ),
          renumbered,
          ...tally,
        };
        const wrote = [tally.created, tally.updated].some((counts) =>
          Object.values(counts).some((n) => n > 0),
        );
        if (!wrote) return { result, event: null };
        const payload = {
          externalRef: target.externalRef,
          ...tally,
          renumbered,
        };
        payload satisfies z.input<typeof importedEventPayload>;
        return {
          result,
          event: {
            actorId: actor.id,
            subjectType: "product",
            subjectId: target.id,
            productId: target.id,
            action: "product.imported",
            payload,
          },
        };
      });
    },

    /** The item with the notes about it; `legacy`, for get_issue and GET /issues, finds no note. */
    getItem(
      actor: ActingActor,
      ref: string,
      { legacy = false }: { legacy?: boolean } = {},
    ): Issue {
      const find = () =>
        legacy ? workRow(db, ref, actor) : resolveIssueRow(db, ref, actor);
      requireAction(actor, "read", "read an item", find);
      const row = find();
      const found = withPullRequest(hydrateOne(db, row, actor));
      const item = legacy
        ? found
        : {
            ...found,
            notes: notesAbout(db, row.id, actor),
            notesCount: notesCountAbout(db, row.id, actor),
          };
      return actor.kind === "bot"
        ? { ...item, access: accessOf(db, actor, row) }
        : item;
    },

    /** These links of an item the caller has already found visible, each pull request link with its cached state as pr, as `getItem` gives them. */
    withPullRequestLinks(links: Issue["links"]): Issue["links"] {
      return withPullRequest({ links }).links;
    },

    /** The legacy list_issues: status open also lists issues waiting in triage, which did not exist when it was named. */
    listIssues(actor: ActingActor, query: ItemQuery = {}): Page<Issue> {
      return this.listItems(actor, {
        ...query,
        status: query.status === "open" ? ["triage", "open"] : query.status,
      });
    },

    /**
     * Newest first, filtered by any of product, project, type, status,
     * assignee, the item notes are about and `query`, which lists an item it
     * names exactly ahead of the rest. Without `type`, issues and todos only:
     * notes need type note or `about`.
     */
    listItems(actor: ActingActor, query: ItemQuery = {}): Page<Issue> {
      requireAction(actor, "read", "list items", () => {
        if (query.product !== undefined)
          resolveNamedProduct(db, query.product, actor);
        if (query.project !== undefined)
          resolveProject(db, query.project, actor);
      });
      if (
        query.about !== undefined &&
        query.type !== undefined &&
        query.type !== "note"
      ) {
        throw new ValidationError(
          `about lists the notes about an item, so it takes type note or no type, not ${query.type}: leave type out, or drop about to list ${query.type}s`,
        );
      }
      const type = query.about === undefined ? query.type : "note";
      const statuses =
        query.status === undefined ? [] : validStatusFilter(query.status);
      for (const status of statuses) {
        if (type === "note" && !isNoteStatus(status)) {
          throw new ValidationError(
            query.about === undefined
              ? `a note's status is current or archived, so type note takes status current or archived, not ${status}`
              : `about lists notes, and a note's status is current or archived, not ${status}`,
          );
        }
        if (type !== "note" && isNoteStatus(status)) {
          throw new ValidationError(
            query.type === undefined
              ? `status ${status} is a note's, and list_items without type lists issues and todos: send type note with it`
              : `status ${status} is a note's, and ${aType(query.type)} is never ${status}: send type note with it`,
          );
        }
      }
      const inProject =
        query.project === undefined
          ? undefined
          : resolveProject(db, query.project, actor);
      const aboutId =
        query.about === undefined
          ? undefined
          : aboutTarget(query.about, actor).id;
      const waitingOn = query.waitingOn?.trim();
      if (waitingOn === "") {
        throw new ValidationError(
          "waiting_on is blank: send the name of a person items wait on, like Sam",
        );
      }
      const text = query.query?.trim();
      if (text === "") {
        throw new ValidationError(
          "query is blank: send part of an item's title or its key, like TRL-12, or leave query out",
        );
      }
      if (query.workflowState !== undefined) {
        if (!activeWorkflowStates.includes(query.workflowState)) {
          throw new ValidationError(
            `workflow_state must be one of ${activeWorkflowStates.join(", ")}`,
          );
        }
      }
      if (
        (query.ready === true ||
          query.quiet === true ||
          query.workflowState !== undefined) &&
        type === "note"
      ) {
        throw new ValidationError(
          "notes have no workflow state: drop ready, quiet and workflow_state when listing notes",
        );
      }
      const filters = [
        itemsReached(db, reachFor(actor), issue.id, issue.productId),
        query.product === undefined
          ? undefined
          : eq(
              issue.productId,
              resolveNamedProduct(db, query.product, actor).id,
            ),
        inProject === undefined
          ? undefined
          : inArray(
              issue.id,
              db
                .select({ id: projectItem.issueId })
                .from(projectItem)
                .where(eq(projectItem.projectId, inProject.id)),
            ),
        type === undefined
          ? inArray(issue.type, workTypes)
          : eq(issue.type, type),
        aboutId === undefined
          ? undefined
          : inArray(
              issue.id,
              db
                .select({ id: noteAbout.noteId })
                .from(noteAbout)
                .where(eq(noteAbout.itemId, aboutId)),
            ),
        statuses.length > 0
          ? inArray(issue.status, statuses)
          : // every note status, the same rows as type note by issue_note_status_check, so
            // issue_product_status_created_idx serves the page instead of a walk of the product
            type === "note"
            ? inArray(issue.status, [...noteStatuses])
            : undefined,
        query.assignee === undefined
          ? undefined
          : eq(
              issue.assigneeId,
              resolveAssignee(db, query.assignee, "to filter by"),
            ),
        waitingOn === undefined ? undefined : waitingOnIs(waitingOn),
        query.ready === true ? workflowStateIs("ready") : undefined,
        query.quiet === true ? quietAt(new Date()) : undefined,
        query.workflowState === undefined
          ? undefined
          : workflowStateIs(query.workflowState),
        text === undefined ? undefined : itemMatches(text),
      ];
      const rank = text === undefined ? undefined : exactRank(text);
      const rows = page(
        issue,
        "desc",
        query,
        filters,
        (where, orderBy, limit) =>
          db
            .select({ ...getTableColumns(issue), ...(rank && { rank }) })
            .from(issue)
            .where(where)
            .orderBy(...orderBy)
            .limit(limit)
            .all(),
        { rank },
      );
      return {
        items: withPullRequests(hydrate(db, rows.items, actor)),
        nextCursor: rows.nextCursor,
      };
    },

    /**
     * The items holding at least half of the words of `query` in their titles,
     * descriptions, results or comments, best first, notes and finished work
     * included, each with the passages quoted from it. An item `query` names
     * comes first, whatever its words. Of a decision and the notes it replaced
     * only the decision is a hit, unless `query` names one of those or the
     * filters or the caller's reach leave the decision out.
     */
    search(actor: ActingActor, query: SearchQuery): SearchResult {
      requireAction(actor, "read", "search", () => {
        if (query.product !== undefined)
          resolveNamedProduct(db, query.product, actor);
        if (query.project !== undefined)
          resolveProject(db, query.project, actor);
      });
      const limit = pageLimit(query.limit, SEARCH_LIMIT);
      const { cursor, limit: _, ...asked } = query;
      const from = cursor === undefined ? 0 : decodeSearchCursor(cursor, asked);
      const found = findItems(
        db,
        query.query,
        [
          itemsSeenBy(actor),
          query.product === undefined
            ? undefined
            : eq(
                issue.productId,
                resolveNamedProduct(db, query.product, actor).id,
              ),
          query.project === undefined
            ? undefined
            : inArray(
                issue.id,
                db
                  .select({ id: projectItem.issueId })
                  .from(projectItem)
                  .where(
                    eq(
                      projectItem.projectId,
                      resolveProject(db, query.project, actor).id,
                    ),
                  ),
              ),
          query.type === undefined ? undefined : eq(issue.type, query.type),
          query.since === undefined
            ? undefined
            : gte(searchDoc.writtenAt, validTime(query.since, "since")),
          query.until === undefined
            ? undefined
            : lt(searchDoc.writtenAt, validTime(query.until, "until")),
        ],
        { from, limit, namedId: namedItem(query.query, actor)?.id },
      );
      const refs = new Map(
        db
          .select({ id: issue.id, ...itemRefColumns })
          .from(issue)
          .innerJoin(product, eq(product.id, issue.productId))
          .where(
            inArray(
              issue.id,
              found.hits.map((h) => h.issueId),
            ),
          )
          .all()
          .map(({ id, ...ref }) => [id, ref]),
      );
      const decisions = decisionParts(
        db,
        found.hits.map((h) => h.issueId),
        itemsSeenBy(actor),
      );
      const next = from + limit;
      return {
        items: found.hits.map(({ issueId, passages }) => ({
          ...(refs.get(issueId) as ItemRef),
          ...decisions.get(issueId),
          passages,
        })),
        nextCursor: next < found.total ? encodeSearchCursor(next, asked) : null,
        total: found.total,
      };
    },

    /** Oldest first, the order an item's thread reads in, unless `order` is newest. */
    listComments(
      actor: ActingActor,
      issueRef: string,
      query: CommentQuery = {},
    ): Page<Comment> {
      requireAction(actor, "read", "list comments", () =>
        resolveIssueRow(db, issueRef, actor),
      );
      const target = resolveIssueRow(db, issueRef, actor);
      const newest = query.order === "newest";
      const rows = page(
        comment,
        newest ? "desc" : "asc",
        query,
        [eq(comment.issueId, target.id)],
        (where, orderBy, limit) =>
          db
            .select()
            .from(comment)
            .where(where)
            .orderBy(...orderBy)
            .limit(limit)
            .all(),
        { newest },
      );
      const files = filesOf(db, rows.items);
      return {
        ...rows,
        items: rows.items.map((row) => ({ ...row, files: files(row.id) })),
      };
    },

    /** Newest first, of exactly one of a product and a project. */
    listStatusUpdates(
      actor: ActingActor,
      of: StatusTarget,
      query: PageQuery = {},
    ): Page<StatusUpdate> {
      const target = statusTargetOf(of, "list_status_updates");
      requireAction(actor, "read", "list status updates", () =>
        "product" in target
          ? resolveProduct(db, target.product, actor)
          : resolveProject(db, target.project, actor),
      );
      if ("project" in target) {
        const into = resolveProject(db, target.project, actor);
        const found = page(
          projectStatusUpdate,
          "desc",
          query,
          [eq(projectStatusUpdate.projectId, into.id)],
          (where, orderBy, limit) =>
            db
              .select()
              .from(projectStatusUpdate)
              .where(where)
              .orderBy(...orderBy)
              .limit(limit)
              .all(),
        );
        return { ...found, items: statusUpdateViews(db, found.items) };
      }
      const into = resolveProduct(db, target.product, actor);
      const found = page(
        productStatusUpdate,
        "desc",
        query,
        [eq(productStatusUpdate.productId, into.id)],
        (where, orderBy, limit) =>
          db
            .select()
            .from(productStatusUpdate)
            .where(where)
            .orderBy(...orderBy)
            .limit(limit)
            .all(),
      );
      return { ...found, items: statusUpdateViews(db, found.items) };
    },

    /** Oldest first. */
    listLabels(
      actor: ActingActor,
      productRef: string,
      query: PageQuery = {},
    ): Page<Label> {
      requireAction(actor, "read", "list labels", () =>
        resolveLabeledProduct(db, productRef, actor),
      );
      const target = resolveLabeledProduct(db, productRef, actor);
      return page(
        label,
        "asc",
        query,
        [eq(label.productId, target.id)],
        (where, orderBy, limit) =>
          db
            .select()
            .from(label)
            .where(where)
            .orderBy(...orderBy)
            .limit(limit)
            .all(),
      );
    },

    /**
     * The calling actor, as stored, with its photo URL, the products it owns,
     * those it files on, the projects it reads through its products and its
     * team, or a hint when it owns nothing;
     * actors are never deleted, so the row is there.
     */
    whoami(actor: ActingActor): Whoami {
      const owned = everythingOwnedBy(db, actor.id);
      const row = withPhotoUrl(
        selectWithPhotoHash()
          .where(eq(actorTable.id, actor.id))
          .get() as ActorWithHash,
      );
      return {
        ...row,
        handler: handlerOf(db, row.handlerId),
        ownProducts: ownProductsOf(db, actor),
        products: fileableProducts(db, actor),
        impliedProjects: implicitProjectsOf(db, actor).map((p) => p.slug),
        unreadMessages: messaging.unreadMessages(actor),
        team: owned.find((p) => p.kind === "team") ?? null,
        ...(owned.length === 0 && { hint: ownsNothingHint(actor.scope) }),
      };
    },

    /**
     * Bots, oldest first, each with its handler's name. Scoped peers limit the list
     * to the calling bot and the bots in reach, regardless of messaging mode.
     * People and all-peers keys see every bot.
     */
    listBots(actor: ActingActor, query: PageQuery = {}): Page<Bot> {
      const peers =
        actor.kind === "bot" && actor.scope
          ? scopedMessagePeerIds(db, actor.scope)
          : null;
      const found = page(
        actorTable,
        "asc",
        query,
        [
          eq(actorTable.kind, "bot"),
          ...(peers ? [inArray(actorTable.id, [actor.id, ...peers])] : []),
        ],
        (where, orderBy, limit) =>
          selectWithPhotoHash()
            .where(where)
            .orderBy(...orderBy)
            .limit(limit)
            .all(),
      );
      const handlers = actorRefs(
        db,
        found.items.map((b) => b.handlerId),
      );
      const awake = wakingBots(
        db,
        found.items.map((bot) => bot.id),
        listening,
      );
      return {
        ...found,
        items: found.items.map((b) => ({
          ...withPhotoUrl(b),
          handler: nameOf(handlers, b.handlerId),
          wakes: awake.has(b.id),
        })),
      };
    },

    /** Starts a human-approved in-place scope change for the calling bot's API key. */
    requestScopeChange(
      actor: ActingActor,
      input: { scope: BotAccessScopeInput },
    ): BotAccessRequestCreated {
      if (!actor.keyId || !actor.scope) {
        throw new ForbiddenError(
          "only an authenticated bot API key may request a scope change",
        );
      }
      return createBotAccessScopeEditRequest(
        db,
        { id: actor.id, keyId: actor.keyId },
        input,
        {
          publicUrl: webhooks.publicUrl,
          now: () => new Date(webhooks.now()),
        },
      );
    },

    /**
     * Stores the calling actor's photo and, when the stored photo changed,
     * publishes it to live actor subscribers; see `setActorPhoto` for what it
     * refuses. Any key may.
     */
    setMyPhoto(actor: ActingActor, bytes: Uint8Array): { photoUrl: string } {
      const { photoUrl, changed } = setActorPhoto(db, actor.id, bytes);
      if (changed) publishActor(actor.id);
      return { photoUrl };
    },

    /** Removes the calling actor's photo, if it has one, and publishes the removal. Any key may. */
    clearMyPhoto(actor: ActingActor): { photoUrl: null } {
      if (clearActorPhoto(db, actor.id)) publishActor(actor.id);
      return { photoUrl: null };
    },

    /** Sets the calling bot's title, trimmed, and publishes it when it changed. Any bot key may. */
    setMyTitle(actor: ActingActor, raw: string): { title: string } {
      requireBot(actor, "set a title");
      const title = validBotTitle(raw);
      setTitle(actor.id, title);
      return { title };
    },

    /** Clears the calling bot's title, publishing the removal when it had one. Any bot key may. */
    clearMyTitle(actor: ActingActor): { title: null } {
      requireBot(actor, "clear a title");
      setTitle(actor.id, null);
      return { title: null };
    },

    /**
     * In commit order (`seq`): newest first with `cursor`, oldest first after
     * `after`. Either cursor is bound to the filters and the parameter it was
     * issued under, but not to `since`, which a reader may move or drop.
     */
    listActivity(
      actor: ActingActor,
      query: ActivityQuery = {},
    ): Page<ActivityEntry> {
      requireAction(actor, "read", "read the activity feed", () => {
        if (query.product !== undefined)
          resolveNamedProduct(db, query.product, actor);
        if (query.project !== undefined)
          resolveProject(db, query.project, actor);
      });
      if (query.cursor !== undefined && query.after !== undefined) {
        throw new ValidationError(
          "send cursor (newest first) or after (oldest first), not both",
        );
      }
      const limit = pageLimit(query.limit);
      const named =
        query.product === undefined
          ? undefined
          : resolveNamedProduct(db, query.product, actor);
      const group =
        query.project === undefined
          ? undefined
          : resolveProject(db, query.project, actor);
      const filters: FeedFilters = {
        projectId: named?.id ?? null,
        productKey: named?.key ?? null,
        actorId: query.actorId ?? null,
        groupId: group?.id ?? null,
        projectSlug: group?.slug ?? null,
      };
      const reach = reachFor(actor);
      const where: (SQL | undefined)[] = [
        eventsReached(db, reach),
        filters.projectId === null
          ? undefined
          : eq(activityEvent.productId, filters.projectId),
        filters.groupId == null
          ? undefined
          : eq(activityEvent.projectId, filters.groupId),
        filters.actorId === null
          ? undefined
          : eq(activityEvent.actorId, filters.actorId),
        query.since === undefined
          ? undefined
          : gte(activityEvent.createdAt, validTime(query.since, "since")),
      ];
      const select = (order: SQL, max: number, afterSeq?: number) =>
        db
          .select({
            ...getTableColumns(activityEvent),
            productKey: product.key,
            projectSlug: project.slug,
          })
          .from(activityEvent)
          .leftJoin(product, eq(product.id, activityEvent.productId))
          .leftJoin(project, eq(project.id, activityEvent.projectId))
          .where(
            and(
              ...where,
              afterSeq === undefined
                ? undefined
                : gt(activityEvent.seq, afterSeq),
            ),
          )
          .orderBy(order)
          .limit(max)
          .all();
      // the cursor steps past an event the key reads as nothing, so it is dropped after paging
      const readable = (events: ReturnType<typeof select>) =>
        events.flatMap((event) => eventForReach(db, reach, event) ?? []);

      if (query.after !== undefined) {
        const from =
          query.after === ""
            ? 0
            : decodeFeedCursor(query.after, filters, "after");
        // an empty page promises nothing new, so a full page the key reads as nothing reads on
        let seq = from;
        for (;;) {
          const rows = select(asc(activityEvent.seq), limit, seq);
          seq = rows.at(-1)?.seq ?? seq;
          const items = readable(rows);
          if (items.length > 0 || rows.length < limit)
            return {
              items,
              nextCursor: encodeFeedCursor({ ...filters, seq, param: "after" }),
            };
        }
      }

      if (query.cursor !== undefined) {
        where.push(
          lt(
            activityEvent.seq,
            decodeFeedCursor(query.cursor, filters, "cursor"),
          ),
        );
      }
      const rows = select(desc(activityEvent.seq), limit + 1);
      const last = rows.slice(0, limit).at(-1);
      return {
        items: readable(rows.slice(0, limit)),
        nextCursor:
          rows.length > limit && last
            ? encodeFeedCursor({ ...filters, seq: last.seq, param: "cursor" })
            : null,
      };
    },

    /** These events, read by `actor`, each naming who acted and the item it is about. */
    nameActivity(
      actor: ActingActor,
      events: ActivityEntry[],
    ): NamedActivityEntry[] {
      const actors = actorRefs(
        db,
        events.map((e) => e.actorId),
      );
      const idsOf = (type: ActivityEvent["subjectType"]) =>
        events.filter((e) => e.subjectType === type).map((e) => e.subjectId);
      const commented = new Map(
        db
          .select({ id: comment.id, issueId: comment.issueId })
          .from(comment)
          .where(inArray(comment.id, idsOf("comment")))
          .all()
          .map((c) => [c.id, c.issueId]),
      );
      // an event can outlast the reach of its item, as when the item leaves a project
      const items = new Map(
        db
          .select({ id: issue.id, key: itemRefColumns.key, title: issue.title })
          .from(issue)
          .innerJoin(product, eq(product.id, issue.productId))
          .where(
            and(
              inArray(issue.id, [...idsOf("issue"), ...commented.values()]),
              itemsSeenBy(actor),
            ),
          )
          .all()
          .map(({ id, ...ref }) => [id, ref]),
      );
      return events.map((event) => ({
        ...event,
        actor: nameOf(actors, event.actorId),
        item:
          items.get(commented.get(event.subjectId) ?? event.subjectId) ?? null,
      }));
    },

    // Webhooks. A subscription belongs to the bot, so every call below names only the
    // calling bot's own; one that follows a product outside the key's scope is as
    // missing to that key as a product it can't see.

    async createWebhook(
      actor: ActingActor,
      input: {
        url: string;
        secret: string;
        kind?: WebhookSubscriptionKind;
        includeOwnEvents?: boolean;
        skipInbox?: boolean;
      } & Follows,
    ): Promise<WebhookWritten> {
      const kind = input.kind ?? "activity";
      requireBot(
        actor,
        kind === "inbox" ? "subscribe to an inbox" : "subscribe to a product",
      );
      // an inbox webhook is messaging, which no key's actions limit
      if (kind === "activity") requireAction(actor, "read", "create a webhook");
      validSecret(input.secret);
      if (kind === "inbox" && followsSent(input)) {
        throw new ValidationError(
          "an inbox webhook follows no products or projects: leave products and projects out, and create a second webhook with kind activity for their events",
        );
      }
      if (kind === "inbox" && input.includeOwnEvents !== undefined) {
        throw new ValidationError(
          "an inbox webhook takes no includeOwnEvents (it only carries messages, never product events): leave includeOwnEvents out, or create a webhook with kind activity",
        );
      }
      validateSkipInbox(kind, input.skipInbox);
      const includeOwnEvents =
        kind === "activity" && (input.includeOwnEvents ?? false);
      const follows =
        kind === "inbox"
          ? { productIds: [], projectIds: [], productAlias: false }
          : webhookFollows(actor, input);
      const productIds = follows.productIds ?? [];
      const projectIds = follows.projectIds ?? [];
      if (
        kind === "activity" &&
        productIds.length === 0 &&
        projectIds.length === 0
      ) {
        throw new ValidationError(
          `${followsSent(input) ? "products and projects name nothing" : "products or projects is required"}: send products with the keys (like TRL) of the products whose events you want, or projects with the slugs (like launch-q4) of projects (list_projects lists them), or send kind inbox for the messages other bots send you`,
        );
      }
      const refuseAtLimit = (from: Db | Tx) => {
        const count = countOwn(from, actor.id);
        if (count >= WEBHOOKS_PER_BOT_MAX) {
          // a count or advice about webhooks this key can't see would describe them
          const own = from
            .select()
            .from(webhookSubscription)
            .where(eq(webhookSubscription.actorId, actor.id))
            .all();
          if (!webhooksOf(from, own).every((w) => canManage(actor, w))) {
            throw new ConflictError(
              `this bot has reached its limit of ${WEBHOOKS_PER_BOT_MAX} webhooks, and this key can't manage all of them: a key that can read every product the bot follows can delete one to make room`,
            );
          }
          throw new ConflictError(
            kind === "inbox"
              ? `this bot already has ${count} webhooks, the most allowed: delete one you no longer use to make room for the inbox webhook`
              : `this bot already has ${count} webhooks, the most allowed: delete one you no longer use, or add the product to one you have with update_webhook`,
          );
        }
      };
      refuseAtLimit(db);
      const { url } = await checkedUrl(input.url);
      return db.transaction(
        (tx) => {
          // again under the write lock: creates sent together all passed the check above
          refuseAtLimit(tx);
          const twin = tx
            .select({ id: webhookSubscription.id })
            .from(webhookSubscription)
            .where(
              and(
                eq(webhookSubscription.actorId, actor.id),
                eq(webhookSubscription.url, url.href),
              ),
            )
            .get();
          if (twin) {
            throw twinConflict(
              actor,
              twin.id,
              tx,
              "change it with update_webhook, or use a different URL",
            );
          }
          const row = insertSubscription(tx, webhooks, {
            kind,
            actorId: actor.id,
            apiKeyId: actor.keyId ?? null,
            url: url.href,
            secret: input.secret,
            includeOwnEvents,
            skipInbox: input.skipInbox ?? false,
            productIds,
            projectIds,
          });
          const view = webhooksOf(tx, [row])[0] as Webhook;
          return { ...view, productAlias: follows.productAlias };
        },
        { behavior: "immediate" },
      );
    },

    listWebhooks(actor: ActingActor): Page<Webhook> {
      requireBot(actor, "list webhooks");
      const actions = actor.scope?.actions;
      // without the read action, a key still manages the inbox webhooks
      const inboxOnly = actions != null && !actions.includes("read");
      const rows = db
        .select()
        .from(webhookSubscription)
        .where(
          and(
            eq(webhookSubscription.actorId, actor.id),
            inboxOnly ? eq(webhookSubscription.kind, "inbox") : undefined,
          ),
        )
        .orderBy(
          asc(webhookSubscription.createdAt),
          asc(webhookSubscription.id),
        )
        .all();
      return {
        items: webhooksOf(db, rows).filter((w) => withinScope(actor, w)),
        nextCursor: null,
      };
    },

    getWebhook(actor: ActingActor, id: string): Webhook {
      requireBot(actor, "read a webhook");
      return requireWebhookAction(actor, id, "read a webhook").view;
    },

    /** Changes the URL, followed products/projects, or activity options; any update, an empty one too, ends a pause. */
    async updateWebhook(
      actor: ActingActor,
      id: string,
      patch: {
        url?: string;
        includeOwnEvents?: boolean;
        skipInbox?: boolean;
      } & Follows,
    ): Promise<WebhookWritten> {
      requireBot(actor, "update a webhook");
      const current = requireWebhookAction(actor, id, "update a webhook").view;
      if (current.kind === "inbox" && followsSent(patch)) {
        throw new ValidationError(
          `webhook ${id} is an inbox webhook, which follows no products or projects: leave products and projects out, or create a webhook with kind activity for their events`,
        );
      }
      if (current.kind === "inbox" && patch.includeOwnEvents !== undefined) {
        throw new ValidationError(
          `webhook ${id} is an inbox webhook, which takes no includeOwnEvents (it only carries messages, never product events): leave includeOwnEvents out, or create a webhook with kind activity`,
        );
      }
      validateSkipInbox(current.kind, patch.skipInbox);
      const follows = followsSent(patch)
        ? webhookFollows(actor, patch)
        : undefined;
      const followsNothing =
        follows !== undefined &&
        (follows.productIds?.length ?? current.products.length) === 0 &&
        (follows.projectIds?.length ?? current.projects.length) === 0;
      if (followsNothing) {
        throw new ValidationError(
          "an activity webhook follows at least one product or project: send products with product keys (like TRL) or projects with project slugs (like launch-q4), or delete the webhook",
        );
      }
      const url =
        patch.url === undefined
          ? undefined
          : (await checkedUrl(patch.url)).url.href;
      return db.transaction(
        (tx) => {
          // again under the write lock: a delete during the DNS lookup is a 404, not an FK failure
          const { url: currentUrl } = ownWebhook(actor, id, tx).view;
          if (url !== undefined && url !== currentUrl) {
            const twin = tx
              .select({ id: webhookSubscription.id })
              .from(webhookSubscription)
              .where(
                and(
                  eq(webhookSubscription.actorId, actor.id),
                  eq(webhookSubscription.url, url),
                ),
              )
              .get();
            if (twin) {
              throw twinConflict(
                actor,
                twin.id,
                tx,
                "use a different URL, or delete that webhook",
              );
            }
          }
          if (
            url !== undefined ||
            patch.includeOwnEvents !== undefined ||
            patch.skipInbox !== undefined
          ) {
            tx.update(webhookSubscription)
              .set({
                ...(url !== undefined && { url }),
                ...(patch.includeOwnEvents !== undefined && {
                  includeOwnEvents: patch.includeOwnEvents,
                }),
                ...(patch.skipInbox !== undefined && {
                  skipInbox: patch.skipInbox,
                }),
              })
              .where(eq(webhookSubscription.id, id))
              .run();
          }
          if (follows !== undefined) setFollows(tx, id, follows);
          if (patch.includeOwnEvents === false) {
            dropOwnPendingDeliveries(tx, id, actor.id);
          }
          resume(tx, id, webhooks.now());
          tx.update(webhookSubscription)
            .set({ updatedAt: new Date(), ...managingKey(actor) })
            .where(eq(webhookSubscription.id, id))
            .run();
          return {
            ...ownWebhook(actor, id, tx).view,
            productAlias: follows?.productAlias ?? false,
          };
        },
        { behavior: "immediate" },
      );
    },

    /** Replaces the signing secret; the old one stops signing at once. Ends a pause. */
    rotateWebhookSecret(
      actor: ActingActor,
      id: string,
      secret: string,
    ): Webhook {
      requireBot(actor, "rotate a webhook's secret");
      requireWebhookAction(actor, id, "rotate a webhook's secret");
      validSecret(secret);
      return db.transaction(
        (tx) => {
          tx.update(webhookSubscription)
            .set({
              secretCipher: sealSecret(webhooks.key, id, secret),
              updatedAt: new Date(),
              ...managingKey(actor),
            })
            .where(eq(webhookSubscription.id, id))
            .run();
          resume(tx, id, webhooks.now());
          return ownWebhook(actor, id, tx).view;
        },
        { behavior: "immediate" },
      );
    },

    /** Deletes the subscription with its queued deliveries. */
    deleteWebhook(actor: ActingActor, id: string): { deleted: true } {
      requireBot(actor, "delete a webhook");
      requireWebhookAction(actor, id, "delete a webhook");
      db.delete(webhookSubscription)
        .where(eq(webhookSubscription.id, id))
        .run();
      return { deleted: true };
    },

    /** Sends a signed trail.ping to the subscription now and reports what the receiver answered. */
    async testWebhook(
      actor: ActingActor,
      id: string,
    ): Promise<WebhookTestResult> {
      requireBot(actor, "test a webhook");
      const { view, cipher } = requireWebhookAction(
        actor,
        id,
        "test a webhook",
      );
      const wait = pings.take(id);
      if (wait !== null) {
        throw new RateLimitedError(
          `webhook ${id} was tested ${PING_LIMIT} times in the last ${PING_WINDOW_MS / 1000} seconds, the most allowed: try again in ${wait} seconds`,
          wait,
        );
      }
      const secret = openSecret(webhooks.key, id, cipher);
      if (secret === null) {
        return {
          delivered: false,
          status: null,
          error:
            "trail can no longer read this webhook's secret: set a new one with rotate_webhook_secret",
        };
      }
      const now = webhooks.now();
      const body = JSON.stringify({
        type: "trail.ping",
        occurredAt: new Date(now).toISOString(),
        data: {
          webhookId: id,
          products: view.products,
          projects: view.projects,
          ...(webhooks.publicUrl !== undefined && { url: webhooks.publicUrl }),
          message: "A test call from trail: your webhook is set up.",
        },
      });
      const result = await sendWebhook(
        webhooks,
        { url: view.url, secret, deliveryId: newId(), body },
        webhooks.signal,
      );
      if (webhooks.signal?.aborted) {
        return {
          delivered: false,
          status: null,
          error: "trail is shutting down: test again in a minute",
        };
      }
      return result.ok
        ? { delivered: true, status: result.status, error: null }
        : { delivered: false, status: result.status, error: result.error };
    },

    unfollowItem(actor: ActingActor, item: string): { following: false } {
      requireBot(actor, "unfollow an item");
      requireAction(actor, "read", "unfollow an item", () =>
        resolveIssueRow(db, item, actor),
      );
      return db.transaction(
        (tx) => {
          const { id: issueId } = resolveIssueRow(tx, item, actor);
          tx.insert(itemInbox)
            .values({ botId: actor.id, issueId, following: false })
            .onConflictDoUpdate({
              target: [itemInbox.botId, itemInbox.issueId],
              set: {
                following: false,
                noticeId: null,
                reason: null,
                createdAt: null,
                readAt: null,
              },
            })
            .run();
          return { following: false as const };
        },
        { behavior: "immediate" },
      );
    },

    ...messaging,
    ...createFiles({
      db,
      store: fileStore,
      now: () => webhooks.now(),
      seenBy: itemsSeenBy,
      resolveItem: (ref, actor) => resolveIssueRow(db, ref, actor),
      requireAction,
    }),
  };
}

export type Service = ReturnType<typeof createService>;
