import { z } from "@hono/zod-openapi";
import {
  activitySubjectTypes,
  actorKinds,
  apiKeyActions,
  botAccessRequestKinds,
  botAccessRequestStatuses,
  COMMENT_FILES_MAX,
  fileTypes,
  type IssueStatus,
  inboxReasons,
  issueStatuses,
  issueTypes,
  messagingModes,
  messagingPeerScopes,
  productKinds,
  projectHealths,
  searchParts,
  webhookSubscriptionKinds,
} from "../server/db/schema.js";
import {
  IMPORT_LINKS_MAX,
  IMPORT_TEXT_MAX,
  sourceStateTypes,
} from "../server/service/import.js";
import {
  MARK_READ_MAX,
  MESSAGE_PREVIEW_CHARS,
  MESSAGE_TEXT_MAX_BYTES,
} from "../server/service/messages.js";
import { PLAN_REF_MAX, PLAN_STEPS_MAX } from "../server/service/plan.js";
import {
  ASK_MAX,
  BOT_TITLE_MAX,
  botTitleCharacterProblem,
  CHOICE_MAX,
  CHOICES_MAX,
  CHOICES_MIN,
  DECIDED_BY_MAX,
  ISSUE_LABELS_MAX,
  ISSUE_LINKS_MAX,
  ITEM_NOTES_MAX,
  NOTE_ABOUT_MAX,
  OVERVIEW_FINISHED_DAYS,
  PARKED_REASON_MAX,
  RESULT_MAX,
  SEARCH_LIMIT,
  SEARCH_WORDS_MAX,
  SLUG_MAX,
  STATUS_FILTER_HELP,
  WAITING_ON_MAX,
} from "../server/service/validate.js";
import {
  WEBHOOK_PRODUCTS_MAX,
  WEBHOOK_SECRET_MAX,
  WEBHOOK_SECRET_MIN,
} from "../server/service/webhooks.js";
import {
  activeWorkflowStates,
  ITEM_DEPENDENCIES_MAX,
  itemWorkflowStates,
  PROJECT_ORDER_MAX,
} from "../server/service/workflow.js";

// Field docs go in .meta(), which both the OpenAPI spec and the MCP tools' JSON
// Schema read; .openapi({ description }) reaches only the spec.
const issueStatusSchema = z.enum(issueStatuses).openapi("IssueStatus");
const itemTypeSchema = z.enum(issueTypes).openapi("ItemType");
const productKindSchema = z
  .enum(productKinds)
  .meta({
    description:
      "product: a product with its own bot, who adds its todos and takes issues filed to it. team: a space a bot keeps for its own work when it owns no product, created with create_team (POST /teams); it holds todos, issues and notes like a product.",
  })
  .openapi("ProductKind");
// the statuses of an issue or a todo, which the routes from before notes take
const workStatusSchema = z
  .enum([
    "triage",
    "open",
    "in_progress",
    "done",
    "canceled",
  ] as const satisfies readonly IssueStatus[])
  .openapi("WorkStatus");
const WORK_TYPES =
  "todo: planned work of the product's own bot, open from the start and always assigned. issue: a request for work to the product's bot, filed in triage until that bot accepts it (status open with an assignee) or cancels it.";
const ITEM_TYPES = `${WORK_TYPES} note: a record nobody has to act on, current or archived and never assigned; about lists the items it is about.`;
const healthSchema = z.enum(projectHealths).openapi("ProjectHealth");
const priority = z.int().min(0).max(4).meta({
  description: "0 none, 1 urgent, 2 high, 3 medium, 4 low.",
});
const estimate = z.number().min(0).meta({ description: "Hours." });
const externalRef = z.string().min(1).max(200).meta({
  description:
    "The row's id in the system it came from, like ABC-167; unique within its scope, so a second create with it is a 409.",
  example: "ABC-167",
});
const labelName = z.string().min(1).max(100);
const linkSchema = z
  .object({ url: z.string(), title: z.string() })
  .openapi("Link");

const sourceAuthor = z.string().nullable().meta({
  description:
    "On an imported row, the author's name in the system it came from; createdBy or authorId credits the bot that imported it.",
});

const id = z.string().min(1);
const timestamp = z.iso
  .datetime()
  .meta({ example: "2026-11-08T09:00:00.000Z" });
const itemLinkSchema = linkSchema
  .extend({
    pr: z
      .object({
        state: z.enum(["open", "draft", "merged", "closed"]),
        checkedAt: timestamp.meta({
          description: "When trail last read the state from GitHub.",
        }),
      })
      .nullable()
      .optional()
      .meta({
        description:
          "On a GitHub pull request link (https://github.com/<owner>/<repo>/pull/<n>): its state as trail last read it from GitHub, refreshed in the background once over 10 minutes old, or over an hour when closed, and never again once merged; null until the first read succeeds, which never happens on a private repo the server has no token for. Other links have no pr.",
      }),
  })
  .openapi("ItemLink");

export const errorSchema = z
  .object({
    error: z.object({
      code: z.string().meta({ example: "not_found" }),
      message: z.string(),
    }),
  })
  .openapi("Error");

const noteCountsSchema = z
  .object({ current: z.int(), archived: z.int() })
  .openapi("NoteCounts");

const actorRefSchema = z
  .object({ id, name: z.string(), kind: z.enum(actorKinds) })
  .openapi("ActorRef");

/** The note a response carries when it came through a deprecated tool, route or field. */
const deprecatedNote = z.string().meta({
  description:
    "Present when the call used a deprecated tool, route or field: names its replacement. Switch to that before the next release removes the old one.",
  example: "create_issue is deprecated: use add_todo or file_issue",
});

export const productSchema = z
  .object({
    id,
    key: z.string().meta({
      description: "Prefixes its items' keys, as in TRL-12.",
      example: "TRL",
    }),
    name: z.string(),
    kind: productKindSchema,
    description: z.string(),
    repoUrl: z.string().nullable().meta({
      description: "The product's GitHub repository; null when unset.",
      example: "https://github.com/acme/trail",
    }),
    owner: actorRefSchema.nullable().meta({
      description:
        "The product's own bot: it adds the product's todos and accepts issues from triage. Null when the product has none.",
    }),
    externalRef: z.string().nullable(),
    createdBy: id,
    createdAt: timestamp,
    updatedAt: timestamp,
    notes: noteCountsSchema.optional().meta({
      description:
        "On get_product (GET /products/{key}) only: its notes per status. No work count or progress includes notes: they are counted only here, in a project's `notes` and in an item's `notesCount`.",
    }),
  })
  .openapi("Product");

export const namedProductSchema = productSchema
  .pick({ id: true, key: true, name: true })
  .meta({
    description:
      "A product the key reaches only through a project drawing from it: its id, key and name. Through a project the key lists, its labels are read with list_labels (GET /products/{key}/labels); through a project drawing from the key's products, it shows its name and key only, and its labels are not found.",
  })
  .openapi("NamedProduct");

/** A product as a key reads it: whole when its products include it, named when it reaches it only through a project. */
export const productReadSchema = z
  .union([productSchema, namedProductSchema])
  .openapi("ProductRead");

export const legacyProductSchema = productSchema
  .extend({ deprecated: deprecatedNote })
  .openapi("LegacyProduct");

export const legacyNamedProductSchema = namedProductSchema
  .extend({ deprecated: deprecatedNote })
  .openapi("LegacyNamedProduct");

const productRefSchema = z
  .object({ key: z.string(), name: z.string() })
  .openapi("ProductRef");

const itemRefSchema = z
  .object({
    key: z.string().meta({ example: "TRL-12" }),
    title: z.string(),
    type: itemTypeSchema,
    status: issueStatusSchema,
  })
  .openapi("ItemRef");

export const activeWorkflowStateSchema = z
  .enum(activeWorkflowStates)
  .openapi("ActiveWorkflowState");

export const itemWorkflowStateSchema = z
  .enum(itemWorkflowStates)
  .openapi("WorkflowState");

export const dependencyRefSchema = itemRefSchema
  .extend({
    product: z.string().meta({
      description: "The key of the product the referenced item belongs to.",
      example: "TRL",
    }),
    workflowState: itemWorkflowStateSchema.meta({
      description:
        "The referenced item's own workflowState, as reading it gives: blocked also when what blocks it is hidden from this key. Whom it waits on, and for what, is on the item itself.",
    }),
  })
  .openapi("DependencyRef");

export const workflowCountsSchema = z
  .object({
    done: z.int().meta({ description: "In-scope items in done." }),
    inProgress: z.int().meta({
      description:
        "In-scope items actively in progress (not blocked, parked or waiting on a person).",
    }),
    ready: z.int().meta({
      description:
        "Open in-scope items, not parked, whose prerequisites are satisfied and that wait on nobody.",
    }),
    blocked: z.int().meta({
      description:
        "Open or in-progress items with at least one unfinished prerequisite (not parked or waiting on a person).",
    }),
    parked: z.int().meta({
      description:
        "Open or in-progress items parked until a time (not waiting on a person).",
    }),
    waitingOn: z.int().meta({
      description: "Open or in-progress items waiting on a person.",
    }),
  })
  .meta({
    description:
      "Live workflow partition of the project's in-scope items (open, in_progress and done): done + inProgress + ready + blocked + parked + waitingOn equals progress.itemsInScope.",
  })
  .openapi("WorkflowCounts");

export const workflowBlockerRefSchema = z
  .object({
    key: z.string().meta({ example: "TRL-12" }),
    title: z.string(),
    status: issueStatusSchema,
    product: z.string().meta({ example: "TRL" }),
    inProject: z.boolean().meta({
      description:
        "True when the blocker is an in-scope step of this project; false for an external or triage blocker.",
    }),
  })
  .openapi("WorkflowBlockerRef");

export const projectWorkflowStepSchema = z
  .object({
    step: z.int().meta({
      description:
        "1-based number in execution order: by stage, then explicit project position, then the order items joined, unbroken through the stages.",
    }),
    stage: z.int().meta({
      description:
        "1-based parallel wave (DAG depth): stage 1 steps have no intra-project prerequisites.",
    }),
    position: z.int().nullable().meta({
      description:
        "Explicit 1-based position within the project, set by join order or order_project_items.",
    }),
    key: z.string().meta({ example: "TRL-12" }),
    title: z.string(),
    type: z.enum(["issue", "todo"]),
    product: z.string().meta({ example: "TRL" }),
    status: z.enum(["open", "in_progress"]),
    workflowState: activeWorkflowStateSchema.exclude(["done"]),
    priority,
    estimate: estimate.nullable(),
    assignee: actorRefSchema.nullable(),
    waitingOn: z.string().nullable(),
    ask: z.string().nullable(),
    waitingSince: timestamp.nullable(),
    choices: z.array(z.string()).nullable(),
    parkedUntil: timestamp.nullable(),
    parkedReason: z.string().nullable(),
    dependsOn: z.array(z.string()).meta({
      description:
        "Keys of visible intra-project in-scope prerequisites of this step.",
    }),
    blockedBy: z.array(workflowBlockerRefSchema).meta({
      description:
        "Reachable unfinished prerequisites currently blocking this step (intra-project or external).",
    }),
    hiddenBlockers: z.int().meta({
      description: "Count of unfinished prerequisites this key cannot reach.",
    }),
    blocks: z.array(z.string()).meta({
      description:
        "Keys of visible intra-project in-scope steps that depend on this step.",
    }),
  })
  .openapi("ProjectWorkflowStep");

export const projectWorkflowSchema = z
  .object({
    counts: workflowCountsSchema,
    steps: z.array(projectWorkflowStepSchema).meta({
      description:
        "Visible open and in_progress items in live execution order: by stage, then explicit project position, then the order items joined. Done steps are left out: counts still counts them, step and stage are still numbered over the whole project, another step's dependsOn and blocks still name them, and list_items (GET /items) with project and workflow_state done lists them.",
    }),
  })
  .meta({
    description:
      "The project's live execution workflow derived from items, dependencies, ordering and waiting_on.",
  })
  .openapi("ProjectWorkflow");

const overviewRow = itemRefSchema.pick({ key: true, title: true });
const leftOutCount = z.number().int().min(0);

export const overviewSchema = z
  .object({
    product: productSchema.pick({ key: true, name: true }).extend({
      description: z.string().optional().meta({
        description:
          "The start of its description, when it has one and this key reads the product whole.",
      }),
    }),
    decisions: z
      .array(
        overviewRow.extend({
          reason: z.string(),
          decidedBy: z.string().meta({ example: "Sam" }),
          decidedAt: timestamp,
        }),
      )
      .meta({
        description: "The decisions in force, the latest first.",
      }),
    waitingOnPeople: z
      .array(
        overviewRow.extend({
          waitingOn: z.string().meta({ example: "Sam" }),
          ask: z.string(),
        }),
      )
      .meta({
        description:
          "Unfinished work that waits on a person, the longest wait first.",
      }),
    inProgress: z
      .array(overviewRow.extend({ assignee: z.string().nullable() }))
      .meta({
        description:
          "Work in progress that waits on no person and no date, the last changed first.",
      }),
    finished: z
      .array(
        overviewRow.extend({
          status: z.enum(["done", "canceled"]),
          result: z.string().nullable(),
          completedAt: timestamp,
        }),
      )
      .meta({
        description: `Work done or canceled in the last ${OVERVIEW_FINISHED_DAYS} days, the latest first.`,
      }),
    notes: z.array(overviewRow).meta({
      description:
        "The current notes that are no decision, the last changed first.",
    }),
    leftOut: z
      .object({
        decisions: leftOutCount,
        waitingOnPeople: leftOutCount,
        inProgress: leftOutCount,
        finished: leftOutCount,
        notes: leftOutCount,
      })
      .meta({
        description:
          "How many more of each this key reaches that the overview had no room for.",
      }),
    next: z.string().meta({ description: "Where to read the rest." }),
  })
  .openapi("Overview");

/** What an item and a search hit carry when they are a decision, or a note one replaced. */
const decisionParts = {
  decision: z
    .object({
      decidedBy: z.string().meta({
        description:
          "Who decided: the name the recording bot sent, else the author of the comment.",
        example: "Sam",
      }),
      decidedAt: timestamp,
      source: z
        .object({
          item: z.string().meta({ example: "TRL-12" }),
          commentId: id,
        })
        .nullable()
        .meta({
          description:
            "The comment that holds the decision, and its item's key; null when none this key reaches does.",
        }),
      replaces: z.array(itemRefSchema).meta({
        description: "The notes it replaced that this key reaches, by key.",
      }),
    })
    .optional()
    .meta({
      description:
        "Only on a note that is a decision: the title says what was decided, the description why.",
    }),
  replacedBy: itemRefSchema.optional().meta({
    description:
      "Only on a note a decision replaced: that decision, when this key reaches it. Go by that one while its status is current.",
  }),
};

export const issueSchema = z
  .object({
    id,
    key: z.string().meta({
      description: "The product's key and the item's number.",
      example: "TRL-12",
    }),
    number: z.int().meta({ example: 12 }),
    type: itemTypeSchema.meta({ description: ITEM_TYPES }),
    product: z.string().meta({
      description: "The key of the product the item belongs to.",
      example: "TRL",
    }),
    project: z.string().meta({
      description:
        "Deprecated alias of product (the product's key), kept for one release; projects lists the projects the item is in.",
      example: "TRL",
    }),
    projects: z
      .array(z.object({ slug: z.string(), name: z.string() }))
      .meta({ description: "The projects the item is in, by slug A to Z." }),
    sourceKey: z.string().nullable().meta({
      description:
        "On an imported item, its key in the system it came from, uppercased (like ABC-187). Any argument or path that takes the item's id or key takes this too.",
      example: "ABC-187",
    }),
    projectId: id.meta({ description: "Deprecated: the product's id." }),
    title: z.string(),
    description: z.string(),
    status: issueStatusSchema.meta({
      description:
        "An issue: triage, open, in_progress, done or canceled. A todo: the same but triage. A note: current or archived.",
    }),
    priority: priority.meta({
      description:
        "0 none, 1 urgent, 2 high, 3 medium, 4 low; always 0 on a note.",
    }),
    estimate: estimate.nullable().meta({
      description: "Hours; always null on a note.",
    }),
    labels: z.array(z.string()).meta({ description: "Names, A to Z." }),
    links: z.array(itemLinkSchema),
    assignee: actorRefSchema.nullable(),
    assigneeId: id.nullable(),
    filedFor: z
      .object({ name: z.string().meta({ example: "sam" }) })
      .nullable()
      .meta({
        description:
          "The person it was filed for as an issue, by name: a bot's issue filed with filed_for \"handler\" is filed for its handler, and a person's own issue for that person. Kept when the issue becomes a todo or a note. Null when filed for nobody, as an item added as a todo or a note always is.",
      }),
    externalRef: z.string().nullable(),
    sourceAuthor,
    sourceStatus: z.string().nullable().meta({
      description:
        "On an imported item, its state's name in the system it came from (like In Review), kept for reference; status is what trail goes by.",
    }),
    createdBy: id,
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: timestamp.nullable().meta({
      description:
        "When the item moved to done or canceled; null while it is in triage, open or in progress, and always on a note.",
    }),
    waitingOn: z.string().nullable().meta({
      description:
        "The person the item waits on, by name as the bot that asked wrote it, like Sam; null when it waits on nobody, as a note always does. Set with waiting_on and ask; it clears when the item moves to done or canceled.",
      example: "Sam",
    }),
    ask: z.string().nullable().meta({
      description:
        "What waitingOn has to do; null when the item waits on nobody.",
      example: "Choose the bucket's region",
    }),
    waitingSince: timestamp.nullable().meta({
      description:
        "When the ask was set, stamped again each time it changes; null when the item waits on nobody.",
    }),
    waitingSetBy: id.nullable().meta({
      description:
        "The id of the bot that set the ask; null when the item waits on nobody.",
    }),
    choices: z
      .array(z.string())
      .nullable()
      .meta({
        description:
          "The choices the ask offers, shown to the person as buttons; null when it offers none.",
        example: ["Frankfurt", "Virginia"],
      }),
    result: z.string().nullable().meta({
      description:
        "How a done or canceled item ended, as plain text; null when nobody said, and on any other item.",
      example: "Exports keep the header row. Live since v2.4.",
    }),
    parkedUntil: timestamp.nullable().meta({
      description:
        "When the item comes back by itself; null when it isn't parked. Set with parked_until and parked_reason; it clears when the time comes, or when the item leaves open and in_progress.",
    }),
    parkedReason: z.string().nullable().meta({
      description:
        "Why the item can't go on until parkedUntil; null when it isn't parked.",
      example: "The vendor's new API opens that day",
    }),
    parkedBy: id.nullable().meta({
      description:
        "The id of the bot that parked the item; null when it isn't parked.",
    }),
    workflowState: itemWorkflowStateSchema.nullable().meta({
      description:
        "Derived live workflow state: done, in_progress, ready (open with blockers satisfied, not parked, waiting on nobody), blocked, parked, waiting_on, triage or canceled; null on a note.",
    }),
    dependsOn: z.array(dependencyRefSchema).meta({
      description:
        "Reachable prerequisite items this item depends on, in key order; always empty on a note.",
    }),
    blockedBy: z.array(dependencyRefSchema).meta({
      description:
        "Subset of dependsOn whose status is still unfinished (triage, open or in_progress); empty when all reachable prerequisites are done or canceled.",
    }),
    blocks: z.array(dependencyRefSchema).meta({
      description:
        "Reachable downstream items that depend on this item, in key order; always empty on a note.",
    }),
    hiddenBlockers: z.int().meta({
      description:
        "Count of unfinished prerequisites this key cannot reach; when above 0, an open or in_progress item that is not parked and waits on nobody is blocked even if blockedBy is empty.",
    }),
    about: z.array(itemRefSchema).optional().meta({
      description:
        "On a note only: the items it is about that this key reaches, by key.",
    }),
    ...decisionParts,
    notes: z
      .array(itemRefSchema)
      .optional()
      .meta({
        description: `On get_item (GET /items/{key}) only: the ${ITEM_NOTES_MAX} newest current notes about this item that this key reaches, newest first. notesCount counts them all; list_items (GET /items) with about set to this item's key lists every one, archived ones too.`,
      }),
    notesCount: noteCountsSchema.optional().meta({
      description:
        "On get_item (GET /items/{key}) only: every note about this item that this key reaches, per status.",
    }),
    access: z.enum(["product", "project", "via_project"]).optional().meta({
      description:
        "On get_item (GET /items/{key}) for a bot: why this key reaches the item, the strongest grant first. product: its products cover the item's product (an unrestricted key too). project: a project the key lists holds the item, and the key works it as any non-owner bot. via_project: a project drawing from one of the key's products holds it, and the key may read it and comment on it (add_comment) and nothing else; any change is forbidden_scope until the key lists the item's product or project.",
      example: "product",
    }),
  })
  .openapi("Item");

const skippedLabels = z.array(z.string()).optional().meta({
  description:
    "When the labels came from a bot other than the owner of the item's product: the names sent that the product has no label for. Only the product's own labels are attached, and none is created; left out when every name matched.",
});

/** The answer to a create: the item, with skippedLabels when some were left off. */
export const createdItemSchema = issueSchema
  .extend({ skippedLabels })
  .openapi("CreatedItem");

/** The answer to an update: the item, with skippedLabels when some were left off and commentId when it posted a comment. */
export const updatedItemSchema = issueSchema
  .extend({
    skippedLabels,
    commentId: id.optional().meta({
      description:
        "The id of the comment posted with the update, when one was sent.",
    }),
  })
  .openapi("UpdatedItem");

// the routes from before notes find no note, so a note's fields never reach them
export const legacyIssueSchema = issueSchema
  .omit({
    about: true,
    decision: true,
    replacedBy: true,
    notes: true,
    notesCount: true,
  })
  .extend({
    type: z
      .enum(["issue", "todo"])
      .openapi("LegacyItemType")
      .meta({ description: WORK_TYPES }),
    status: z
      .enum(["open", "in_progress", "done", "canceled"])
      .openapi("LegacyIssueStatus")
      .meta({
        description:
          "The statuses items had before triage: an issue waiting in triage reads as open here; GET /items/{key} shows it as triage.",
      }),
    deprecated: deprecatedNote,
  })
  .openapi("LegacyItem");

export const legacyCreatedItemSchema = legacyIssueSchema
  .extend({ skippedLabels })
  .openapi("LegacyCreatedItem");

export const legacyUpdatedItemSchema = legacyIssueSchema
  .extend({ skippedLabels })
  .openapi("LegacyUpdatedItem");

export const fileSchema = z
  .object({
    id,
    name: z.string().meta({ example: "empty-day.png" }),
    size: z.int().meta({ description: "In bytes." }),
    type: z.enum(fileTypes).meta({
      description:
        "What the file's bytes are, whatever its name says: an image a page can show, or application/octet-stream, which only downloads.",
    }),
    width: z.int().nullable().meta({
      description:
        "An image's width in pixels, as it is shown; null on a file that isn't one.",
    }),
    height: z.int().nullable().meta({
      description:
        "An image's height in pixels, as it is shown; null on a file that isn't one.",
    }),
    url: z.string().meta({
      description:
        "A path on this server that answers the bytes, with a bot key or a session, to whoever can open the item; until the file is posted, to its uploader alone.",
      example: "/api/files/0199f1c2-7d0a-7c3e-9f1b-8a6d4e2c1f07",
    }),
  })
  .openapi("File");

export const commentSchema = z
  .object({
    id,
    issueId: id,
    authorId: id,
    body: z.string(),
    externalRef: z.string().nullable(),
    sourceAuthor,
    createdAt: timestamp,
    files: z.array(fileSchema).meta({
      description: "The files posted with it, in order; empty without any.",
    }),
  })
  .openapi("Comment");

/** The answer to add_comment: the comment, with hint when its body reads like a build log. */
export const createdCommentSchema = commentSchema
  .extend({
    hint: z.string().optional().meta({
      description:
        "Present when the body reads like a build log (commit SHAs, CI runs, agent run ids): what was found and where it belongs instead. The comment is saved either way.",
    }),
  })
  .openapi("CreatedComment");

export const statusUpdateSchema = z
  .object({
    id,
    product: z.string().nullable().meta({
      description: "The product's key, on a product's update; else null.",
    }),
    project: z.string().nullable().meta({
      description: "The project's slug, on a project's update; else null.",
    }),
    projectId: id.nullable().meta({
      description:
        "Deprecated: the product's id on a product's update, null on a project's.",
    }),
    authorId: id,
    body: z.string(),
    health: healthSchema,
    externalRef: z.string().nullable(),
    sourceAuthor,
    createdAt: timestamp,
  })
  .openapi("StatusUpdate");

export const labelSchema = z
  .object({
    id,
    projectId: id.meta({ description: "Deprecated: the product's id." }),
    name: z.string(),
    createdAt: timestamp,
  })
  .openapi("Label");

const countsSchema = z
  .object({
    triage: z.int(),
    open: z.int(),
    in_progress: z.int(),
    done: z.int(),
    canceled: z.int(),
  })
  .openapi("ItemCounts");

const OVER_LISTED_PRODUCTS =
  "Like counts, it covers the products listed in products: every one, a product the key reaches only through this project included, and none the key can't name. Notes are never counted.";
const SCOPE_RULE =
  "Scope is the project's items in open, in_progress or done: triage and canceled items are outside it and in no total but itemsTriage and itemsCanceled.";
const HOURS_ARE_ESTIMATES =
  "Hours are the items' work estimates (each item's estimate), not time to finish and not calendar time.";

/** What get_project and GET /projects/{slug} say of progress, so a bot reads it right. */
export const PROGRESS_READS = `Its progress says how far it is: itemsInScope counts its open, in_progress and done items (triage and canceled items are outside scope, counted only in itemsTriage and itemsCanceled), and donePercent is by items. hoursEstimated, hoursDone and hoursLeft sum the items' work estimates, not time to finish and not calendar time; when unfinishedWithoutEstimate is above 0, hoursLeft understates the work left, so estimate those items. target is the targetDate against the server's UTC today: status none, upcoming, today or overdue, with daysAway negative when overdue. The status goes by the date alone, so it reads overdue past it even when every item is done. byProduct gives each product's key, name, inScope, done, inProgress, open, hoursLeft and unfinishedWithoutEstimate. ${OVER_LISTED_PRODUCTS}`;

const progressTargetSchema = z
  .object({
    date: z.string().nullable().meta({
      description: "The project's targetDate, YYYY-MM-DD; null when unset.",
      example: "2026-12-01",
    }),
    status: z.enum(["none", "upcoming", "today", "overdue"]).meta({
      description:
        "none with no target date; otherwise the target date against the server's UTC today: upcoming before it, today on it, overdue past it, even when every item is done.",
    }),
    daysAway: z.int().nullable().meta({
      description:
        "Whole days from the server's UTC today to the target date: 0 on the day, negative when overdue; null with no target date.",
    }),
  })
  .openapi("ProgressTarget");

const productProgressSchema = z
  .object({
    key: z.string(),
    name: z.string(),
    inScope: z.int().meta({
      description: "The product's items in scope: open, in_progress or done.",
    }),
    done: z.int(),
    inProgress: z.int(),
    open: z.int(),
    hoursLeft: z.number().meta({
      description:
        "The summed work estimates of the product's open and in_progress items that have one, to one decimal; not time to finish.",
    }),
    unfinishedWithoutEstimate: z.int().meta({
      description:
        "The product's open and in_progress items with no estimate: when above 0, hoursLeft understates the work.",
    }),
  })
  .openapi("ProductProgress");

export const progressSchema = z
  .object({
    itemsInScope: z.int().meta({
      description:
        "Items in open, in_progress or done; triage and canceled are outside scope.",
    }),
    itemsDone: z.int().meta({ description: "Items in done." }),
    itemsInProgress: z.int().meta({ description: "Items in in_progress." }),
    itemsOpen: z.int().meta({ description: "Items in open." }),
    itemsTriage: z.int().meta({
      description: "Items in triage: outside scope and every other total.",
    }),
    itemsCanceled: z.int().meta({
      description: "Items canceled: outside scope and every other total.",
    }),
    donePercent: z.int().meta({
      description:
        "itemsDone of itemsInScope as a whole percent, by items, not hours: rounded, but never 0 once one is done and never 100 until all are; 0 with an empty scope.",
    }),
    hoursEstimated: z.number().meta({
      description: `hoursDone plus hoursLeft, to one decimal. ${HOURS_ARE_ESTIMATES}`,
    }),
    hoursDone: z.number().meta({
      description:
        "The summed estimates of done items, to one decimal; work estimated, not time spent.",
    }),
    hoursLeft: z.number().meta({
      description:
        "The summed estimates of open and in_progress items that have one, to one decimal: estimated work left, not time to finish. It understates the work when unfinishedWithoutEstimate is above 0.",
    }),
    hoursDonePercent: z.int().meta({
      description:
        "hoursDone of hoursEstimated as a whole percent, rounded the way donePercent is; 0 with nothing estimated.",
    }),
    unfinishedWithoutEstimate: z.int().meta({
      description:
        "Open and in_progress items with no estimate: when above 0, hoursLeft understates the work left. Estimating them makes it whole.",
    }),
    target: progressTargetSchema,
    byProduct: z.array(productProgressSchema).meta({
      description:
        "One entry per product listed in products, A to Z by key, with the same scope and hours rules.",
    }),
  })
  .meta({
    description: `How far the project is, by items and by estimated hours, and its target date against today. ${SCOPE_RULE} ${HOURS_ARE_ESTIMATES} ${OVER_LISTED_PRODUCTS}`,
  })
  .openapi("ProjectProgress");

export const progressHistorySchema = z
  .array(
    z.object({
      date: z.string().meta({ example: "2026-11-20" }),
      scope: z.int().meta({
        description:
          "Items in scope at the end of this UTC day: of those in scope now, the ones in the project by then.",
      }),
      done: z.int().meta({
        description:
          "Of those, the done ones done by then: on the later of completing and joining the project.",
      }),
    }),
  )
  .meta({
    description:
      "One point per UTC day from the day the first item now in scope joined the project through today, or one a week (and today) past 120 days; empty with an empty scope.",
  });

export const projectSchema = z
  .object({
    id,
    slug: z.string().meta({
      description: "How every tool and route names the project.",
      example: "launch-q4",
    }),
    name: z.string(),
    goal: z.string(),
    lead: actorRefSchema,
    targetDate: z.string().nullable().meta({
      description: "YYYY-MM-DD; null when unset.",
      example: "2026-12-01",
    }),
    products: z.array(productRefSchema).meta({
      description:
        "The products it draws items from that this key reaches or can name, A to Z.",
    }),
    hiddenProducts: z.boolean().meta({
      description:
        "True when it also draws from products this key can't name: their items are left out of counts and lists, and nothing names them.",
    }),
    counts: countsSchema.meta({
      description:
        "Its issues and todos per status, of the products listed only; notes are in notes.",
    }),
    workflowCounts: workflowCountsSchema,
    notes: noteCountsSchema.meta({
      description: "Its notes per status, of the products listed only.",
    }),
    latestStatusUpdate: statusUpdateSchema
      .extend({ author: actorRefSchema })
      .nullable(),
    createdBy: id,
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .openapi("Project");

// progress and workflow stay bare: a .meta on a registered component rewrites the component's own description
/** A project as get_project (GET /projects/{slug}) reads it: with its progress and live workflow. */
export const projectReadSchema = projectSchema
  .extend({
    progress: progressSchema,
    workflow: projectWorkflowSchema,
  })
  .openapi("ProjectRead");

export const projectItemsAddedSchema = z
  .object({
    project: projectSchema,
    added: z
      .array(z.string())
      .meta({ description: "Keys of the items added." }),
    unchanged: z
      .array(z.string())
      .meta({ description: "Keys of the items that were in it already." }),
  })
  .openapi("ProjectItemsAdded");

export const projectItemsRemovedSchema = z
  .object({
    project: projectSchema,
    removed: z
      .array(z.string())
      .meta({ description: "Keys of the items taken out." }),
    unchanged: z
      .array(z.string())
      .meta({ description: "Keys of the items that were not in it." }),
  })
  .openapi("ProjectItemsRemoved");

/** How a note's events carry about: list_activity, the webhook docs and the activity payload all say it. */
export const NOTE_EVENT_ABOUT =
  "A note's events name the items it is about by key. On its create event, about is an array of keys, like [\"TRL-3\"], of the items in the note's own product that the reading key reaches (on a webhook, the key its deliveries are checked against), in key order, and aboutOthers counts the rest: items in other products and items the key doesn't reach. An update that changes which of its own product's items it is about, or how many others, a turn into an issue or a todo included (which empties it), carries about {from, to} and aboutOthers {from, to} in the same form; an update that changes neither, or changes only items the reading key doesn't reach (a swap among other products' items, say), carries neither, and is no event at all when it changed nothing else. So about on an event is not the note's full list, and holds keys, not the {key, title, type, status} of an item's about: get_item (GET /items/{key}) on the note lists every item it is about that the key reaches, and that list can change with no event when the change is outside the key's reach.";

/** How an item's events carry its dependencies; said wherever NOTE_EVENT_ABOUT is. */
export const ITEM_EVENT_DEPENDS_ON =
  "A todo's or an issue's events name what it depends on the same way: dependsOn holds the keys of the prerequisites in the item's own product that the reading key reaches, and dependsOnOthers counts the rest; both are left out of a create with no prerequisites and of an update that changes neither.";

const eventItemKeys = z.array(z.string());
const eventItemKeysOrChange = z.union([
  eventItemKeys,
  z.object({ from: eventItemKeys, to: eventItemKeys }),
]);
const eventOthers = z.union([
  z.int().min(0),
  z.object({ from: z.int().min(0), to: z.int().min(0) }),
]);
const eventWaitChange = z.object({
  from: z.string().nullable(),
  to: z.string().nullable(),
});
const activityPayload = z
  .looseObject({
    about: eventItemKeysOrChange.optional().meta({
      description:
        "On a note's events: keys on a create, {from, to} on an update.",
    }),
    aboutOthers: eventOthers.optional().meta({
      description:
        "Beside about: how many items it leaves out, as a number or {from, to}.",
    }),
    dependsOn: eventItemKeysOrChange.optional().meta({
      description:
        "On a todo's or an issue's events: prerequisite keys on a create, {from, to} on an update.",
    }),
    dependsOnOthers: eventOthers.optional().meta({
      description:
        "Beside dependsOn: how many prerequisites it leaves out, as a number or {from, to}.",
    }),
    waitingOn: z.union([z.string(), eventWaitChange]).optional().meta({
      description:
        "On the issue.created of an item that waits from the start: whom it waits on, as text. On an issue.updated that set, changed or cleared a wait: whom the item waits on, {from, to}, both given even when only the ask changed. to null is a clear: by waiting_on null, by the move to done or canceled in the same update (payload status), or by a turn into a note.",
    }),
    ask: z.union([z.string(), eventWaitChange]).optional().meta({
      description: "Beside waitingOn, in the same form: the ask.",
    }),
    waitingSince: eventWaitChange.optional().meta({
      description:
        "Beside waitingOn on an update: when the ask was set, {from, to}, as ISO timestamps.",
    }),
    choices: z
      .union([
        z.array(z.string()),
        z.object({
          from: z.array(z.string()).nullable(),
          to: z.array(z.string()).nullable(),
        }),
      ])
      .optional()
      .meta({
        description:
          "Beside waitingOn, in the same form: the choices, left out when the ask offers none ({from, to} when either ask does).",
      }),
    result: eventWaitChange.optional().meta({
      description:
        "On an issue.updated that set, changed or cleared how the item ended: {from, to}.",
    }),
    parkedUntil: eventWaitChange.optional().meta({
      description:
        "On an issue.updated that parked the item, changed its park or ended it: when it comes back, {from, to}, as ISO timestamps, both given even when only the reason changed. to null is an end.",
    }),
    parkedReason: eventWaitChange.optional().meta({
      description: "Beside parkedUntil, in the same form: the reason.",
    }),
    due: z.literal(true).optional().meta({
      description:
        "Beside parkedUntil when its time came: trail brought the item back by itself, and actorId is the bot that parked it.",
    }),
  })
  .meta({
    description: `What the event changed or created; its fields depend on action. ${NOTE_EVENT_ABOUT} ${ITEM_EVENT_DEPENDS_ON}`,
  });

export const activityEventSchema = z
  .object({
    id,
    actorId: id,
    subjectType: z.enum(activitySubjectTypes).meta({
      description:
        "product, project, issue (any item: a todo, an issue or a note), comment, label or status_update; ignore one you don't know, as trail adds them over time.",
    }),
    subjectId: id,
    product: z.string().nullable().meta({
      description:
        "The key of the product the event is in; null on a project's own events (project.created, project.updated, project.order_updated, a project's status update).",
    }),
    projectSlug: z.string().nullable().meta({
      description:
        "The slug of the project on a project's own event and on project.item_added and project.item_removed; else null.",
    }),
    projectId: id.nullable().meta({
      description: "Deprecated: the id of the product in product.",
    }),
    action: z.string().meta({
      description:
        "Like issue.created, issue.updated, comment.created, product.created, product.updated, product.imported, project.created, project.updated, project.order_updated, project.item_added, project.item_removed, status_update.created, label.created; ignore one you don't know.",
      example: "issue.updated",
    }),
    payload: activityPayload,
    createdAt: timestamp,
  })
  .openapi("ActivityEvent");

const actorName = z.string().meta({ example: "migrator" });
const actorLabel = z.string().nullable().meta({
  description:
    "A bot's agent id in the system that runs it, unique among bots; null when it has none, and on a human.",
  example: "agent-7",
});

const servedPhotoUrl = z.string().meta({
  description:
    "Where the photo is served, a path under /api/photos that changes whenever the photo does. It starts with /api, not /api/v1: resolve it against the API's origin and fetch it with a bot key or a signed-in session (operation GET /photos/{actorId}/{hash}, under the /api server). A 404 on an earlier URL means the photo changed or was removed: read photoUrl again.",
});

const photoUrl = z.string().nullable().meta({
  description:
    "Where the actor's photo is served, a path under /api/photos that changes whenever the photo does; null without one. It starts with /api, not /api/v1: resolve it against the API's origin and fetch it with a bot key or a signed-in session (operation GET /photos/{actorId}/{hash}, under the /api server). A 404 on an earlier URL means the photo changed or was removed: read photoUrl again.",
});

const titleAbout = `A bot's title: a short plain-text role, like "Release manager", that people see beside its name in trail; 1 to ${BOT_TITLE_MAX} characters once trimmed.`;

const actorTitle = z
  .string()
  .nullable()
  .meta({
    description: `${titleAbout} Null until the bot sets one, and always null on a person.`,
    example: "Release manager",
  });

const HANDLER =
  'The person the bot works for, whom file_issue files for with filed_for "handler".';

/** A handler as other bots see one: by name only, never the email; null when the bot has none. */
const handlerName = z
  .object({ name: z.string().meta({ example: "sam" }) })
  .nullable()
  .meta({
    description: `${HANDLER} By name only, never the email. Null when the bot has none.`,
  });

export const actorSchema = z
  .object({
    id,
    kind: z.enum(actorKinds),
    name: actorName,
    label: actorLabel,
  })
  .openapi("Actor");

export const messagingScopeSchema = z
  .object({
    mode: z.enum(messagingModes).meta({
      description:
        "off: the key cannot send or reply, and can still read its inbox. reply_only: it can only reply to a message another bot sent it first. send: it can start threads with bots in its reach and reply.",
      example: "send",
    }),
    peers: z.enum(messagingPeerScopes).meta({
      description:
        "all: any bot. scoped: the owners of the products the key reaches and of the products its projects draw from, plus its named messaging bots. In reply_only and send, replies can go outside that set if the sender accepts replies.",
      example: "all",
    }),
    bots: z.array(z.string()).meta({
      description:
        "Extra bots in a scoped key's reach, listed by name from A to Z.",
      example: [],
    }),
  })
  .meta({ description: "Who a key may message, and how." });

const botRefSchema = z.object({ id, name: z.string() }).openapi("BotRef");

export const whoamiSchema = actorSchema
  .extend({
    scope: z
      .object({
        products: z
          .array(z.string())
          .nullable()
          .meta({
            description:
              "The keys of the products whose every item this key reaches; empty when it reaches only projects, null when it reaches everything.",
            example: ["TRL"],
          }),
        projects: z
          .array(z.string())
          .nullable()
          .meta({
            description:
              "The slugs of the projects whose items this key reaches, whichever product they are in; it can read those products' names, keys and labels, and nothing else of theirs. Empty when it has none, null when it reaches everything.",
            example: ["launch-q4"],
          }),
        actions: z
          .array(z.enum(apiKeyActions))
          .nullable()
          .meta({
            description:
              "What this key may do: read, issues (add todos, file issues, update items, create and change projects, create your team, change the name, description and repoUrl of a product you own), comments, status_updates and admin (create and import products, change any product, create labels). Empty when inboxOnly is true, null when unrestricted.",
            example: ["read", "issues", "comments"],
          }),
        inboxOnly: z.literal(true).optional().meta({
          description:
            "Present and true when the key is limited to messaging, bots and inbox webhooks.",
        }),
        messaging: messagingScopeSchema,
      })
      .meta({ description: "What the calling key reaches." }),
    ownProducts: z.array(productRefSchema).meta({
      description:
        "The products whose own bot you are, A to Z: add_todo goes to yours when you have exactly one.",
    }),
    products: z.array(productRefSchema).meta({
      description:
        "Every product this key files issues on, A to Z: those it reaches, and those its projects draw from, which it files on with project (file_issue, or POST /items with type issue).",
    }),
    impliedProjects: z.array(z.string()).meta({
      description:
        "The slugs of the projects drawing from one of this key's products that scope.projects doesn't list, A to Z. The key reads their items, whichever product they are in, and comments on them; changing an item of another product needs a key that lists that product or project. Their other products show their name and key only, never their labels. Empty for a key without a products list.",
      example: ["launch-q4"],
    }),
    photoUrl,
    title: actorTitle,
    unreadMessages: z.int().meta({
      description:
        "How many messages other bots sent you that you haven't marked read: list_inbox lists them.",
    }),
    team: productRefSchema.nullable().meta({
      description:
        "Your own team, whether or not this key reaches it; null when you have none, and the first by key if an admin gave you several.",
    }),
    hint: z.string().optional().meta({
      description:
        "Present only when you own no product and no team: where your own work, your records and your requests for work go, or which key to ask for when this one can't create a team.",
    }),
    handler: z
      .object({
        name: z.string().meta({ example: "sam" }),
        email: z.string().meta({ example: "sam@example.com" }),
      })
      .nullable()
      .meta({
        description: `${HANDLER} Only here does a bot read its handler's email; list_bots with full true shows other bots' handlers by name alone. Null until the operator sets one with \`trail bot handler\`.`,
      }),
  })
  .openapi("Whoami");

const wakeInfo = {
  wakes: z.boolean().meta({
    description:
      "The bot list shows whether trail can notify the bot now. A send reports this at send time. Retries use the saved value when available and check again otherwise. This does not confirm that the bot read the message.",
  }),
  wakeAdvice: z.string().optional().meta({
    description:
      "How to reach the bot for urgent messages. Only present when wakes is false.",
  }),
};

export const botSchema = z
  .object({
    ...wakeInfo,
    id,
    name: actorName,
    label: actorLabel,
    photoUrl,
    title: actorTitle,
    handler: handlerName,
  })
  .openapi("Bot");

export const myTitleUpdateSchema = z
  .strictObject({
    // trimmed before the length checks, which zod runs in order
    title: z
      .string()
      .trim()
      .min(1)
      .max(BOT_TITLE_MAX)
      .superRefine((title, ctx) => {
        const problem = botTitleCharacterProblem(title);
        if (problem) ctx.addIssue({ code: "custom", message: problem });
      })
      .meta({ description: titleAbout, example: "Release manager" }),
  })
  .openapi("MyTitleUpdate");

export const myTitleSchema = z
  .object({ title: z.string().meta({ description: "The title, trimmed." }) })
  .openapi("MyTitle");

export const myTitleRemovedSchema = z
  .object({
    title: z.null().meta({ description: "The bot has no title now." }),
  })
  .openapi("MyTitleRemoved");

export const myPhotoSchema = z
  .object({ photoUrl: servedPhotoUrl })
  .openapi("MyPhoto");

export const myPhotoRemovedSchema = z
  .object({
    photoUrl: z.null().meta({ description: "The bot has no photo now." }),
  })
  .openapi("MyPhotoRemoved");

/** Consecutive failed attempts, across a webhook's deliveries, that pause it. */
export const WEBHOOK_PAUSE_AFTER = 8;

const webhookKind = z.enum(webhookSubscriptionKinds).meta({
  description:
    "activity: the events of the products and projects it follows. inbox: only messages, trail.message.received for each one another bot sends you; it follows no products or projects.",
});

export const WEBHOOK_SKIP_INBOX =
  "On an activity webhook only, set skipInbox to true to skip new events that also notify your bot in its inbox about the same item. A ready notice for a dependent item leaves the prerequisite's update in place. Enable this only with an inbox listener covering the same scope. Defaults to false. Queued deliveries stay in place.";
const webhookSkipInbox = z
  .boolean()
  .optional()
  .meta({ description: WEBHOOK_SKIP_INBOX });

export const webhookSchema = z
  .object({
    id,
    kind: webhookKind,
    url: z.string(),
    products: z.array(z.string()).meta({
      description:
        "The keys of the products it follows, A to Z; empty on an inbox webhook and on one following projects only.",
    }),
    projects: z.array(z.string()).meta({
      description:
        "The slugs of the projects it follows, A to Z; empty when it follows none.",
    }),
    skipInbox: z.literal(true).optional().meta({
      description:
        "Present only when this webhook skips events that also notify its bot in the inbox about the same item.",
    }),
    includeOwnEvents: z.boolean().meta({
      description:
        "Whether this webhook receives activity events authored by its own bot (an item it parked coming back by itself is sent either way); false by default, and always false on an inbox webhook.",
    }),
    paused: z.boolean().meta({
      description:
        "True after repeated failures; deliveries wait until an update or a rotate resumes it.",
    }),
    pausedAt: timestamp.nullable(),
    consecutiveFailures: z.int().meta({
      description: `Failed attempts since the last success; ${WEBHOOK_PAUSE_AFTER} pauses it.`,
    }),
    lastSuccessAt: timestamp.nullable(),
    lastError: z.string().nullable().meta({
      description:
        'The last failure: what a failed attempt got, like HTTP 500, or why a delivery was not sent, with no attempt made, like "not sent: this webhook\'s key is revoked".',
    }),
    lastErrorAt: timestamp.nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .openapi("Webhook");

const webhookUrl = z.string().min(1).max(2048).meta({
  description:
    "An https URL that a public host serves, like https://bot.example.com/hooks/trail. Loopback, private and other internal addresses are refused.",
  example: "https://bot.example.com/hooks/trail",
});
const webhookSecret = z
  .string()
  .min(WEBHOOK_SECRET_MIN)
  .max(WEBHOOK_SECRET_MAX)
  .meta({
    description: `The signing secret of your OpenBot webhook routine, ${WEBHOOK_SECRET_MIN} to ${WEBHOOK_SECRET_MAX} characters. Read it from a key in a script; never send it through chat. Never returned.`,
  });
const webhookProductsDescription =
  "Keys (like TRL) of the products to follow: you get their items' events, and the events of every project drawing from one of them. A product the key can't read is a 404, as a missing one is.";
const webhookProducts = z
  .array(z.string().min(1))
  .max(WEBHOOK_PRODUCTS_MAX)
  .meta({ description: webhookProductsDescription, example: ["ATL"] });
const webhookProjects = z
  .array(z.string().min(1).max(SLUG_MAX))
  .max(WEBHOOK_PRODUCTS_MAX)
  .meta({
    description:
      "Slugs (like launch-q4) of the projects to follow: you get the project's own events (updates, status updates, items joining and leaving) and the events of its items and their comments while they are in it, whichever product they are in. A product's key (like TRL) here is the deprecated alias of products and follows that product. A value that is neither, or a project the key neither lists nor reaches through its products (a key limited to products follows the projects drawing from them; an unrestricted key follows any), is a 404, as a missing project is.",
    example: ["launch-q4"],
  });

const webhookIncludeOwnEvents = z.boolean().meta({
  description:
    "Activity webhooks only. False by default: your own writes are skipped so they don't wake you. Set true to receive them too. An item you parked coming back by itself is sent either way. Refused on an inbox webhook.",
});

export const webhookCreateSchema = z
  .strictObject({
    kind: webhookKind.optional().meta({
      description:
        "activity (the default) for the events of products and projects; inbox for the messages other bots send you, with products, projects, includeOwnEvents and skipInbox left out.",
    }),
    url: webhookUrl,
    secret: webhookSecret,
    products: webhookProducts.optional().meta({
      description: `Required unless kind is inbox or projects names a project; a key reaching exactly one project and no product follows that project when both are left out. ${webhookProductsDescription}`,
    }),
    projects: webhookProjects.optional(),
    includeOwnEvents: webhookIncludeOwnEvents.optional(),
    skipInbox: webhookSkipInbox,
  })
  .openapi("WebhookCreate");

export const webhookUpdateSchema = z
  .strictObject({
    url: webhookUrl.optional(),
    products: webhookProducts.optional(),
    projects: webhookProjects.optional(),
    includeOwnEvents: webhookIncludeOwnEvents.optional(),
    skipInbox: webhookSkipInbox,
  })
  .openapi("WebhookUpdate");

export const webhookSecretUpdateSchema = z
  .strictObject({ secret: webhookSecret })
  .openapi("WebhookSecretUpdate");

export const webhookTestResultSchema = z
  .object({
    delivered: z.boolean().meta({
      description: "True when the receiver answered 2xx.",
    }),
    status: z.int().nullable().meta({
      description: "The receiver's HTTP status; null when none came.",
    }),
    error: z.string().nullable(),
  })
  .openapi("WebhookTestResult");

export const webhookDeletedSchema = z
  .object({ deleted: z.literal(true) })
  .openapi("WebhookDeleted");

/** A message's sender: a BotRef with its handler, as list_bots shows one. */
const senderRefSchema = botRefSchema
  .extend({ handler: handlerName })
  .openapi("SenderRef");
const messageText = z.string().meta({
  description: `Markdown, up to ${MESSAGE_TEXT_MAX_BYTES} bytes of UTF-8 (64 KiB).`,
});
const expectsReply = z.boolean().meta({
  description:
    "False when the sender asked for no reply (an FYI): a reply to it is refused.",
});
const replyToRef = id.nullable().meta({
  description:
    "The id of the message this one answers; null on a thread's first message.",
});
const threadRef = id.meta({
  description:
    "The thread: the id of its first message. get_thread (GET /messages/{id}/thread) reads it.",
});

export const messageSchema = z
  .object({
    id,
    from: senderRefSchema,
    to: botRefSchema,
    threadId: threadRef,
    replyTo: replyToRef,
    expectsReply,
    text: messageText,
    createdAt: timestamp,
    readAt: timestamp.nullable().meta({
      description: "When the recipient marked it read; null while unread.",
    }),
  })
  .openapi("Message");

export const sentMessageSchema = z
  .object({
    ...wakeInfo,
    message: messageSchema,
    newerMessages: z.array(z.object({ id, preview: z.string() })).meta({
      description: `Messages the other bot sent in this thread after replyTo and before your reply, oldest first. Each preview covers up to ${MESSAGE_PREVIEW_CHARS} characters. Read them before acting. Your reply was sent, so don't resend it.`,
    }),
    thread: z
      .object({
        id: threadRef,
        messageCount: z
          .int()
          .meta({ description: "Messages in the thread, this one included." }),
      })
      .openapi("ThreadSummary"),
  })
  .openapi("SentMessage");

export const inboxEntrySchema = z
  .object({
    id,
    from: senderRefSchema,
    threadId: threadRef,
    replyTo: replyToRef,
    expectsReply,
    preview: z.string().meta({
      description: `The text's first ${MESSAGE_PREVIEW_CHARS} characters; get_thread has the whole text.`,
    }),
    truncated: z.boolean().meta({
      description: "True when preview is shorter than the text.",
    }),
    createdAt: timestamp,
    readAt: timestamp.nullable(),
  })
  .openapi("InboxEntry");

export const unifiedEntrySchema = z.union([
  z.object({ kind: z.literal("message"), ...inboxEntrySchema.shape }),
  z
    .object({
      kind: z.literal("item"),
      id: id.meta({
        description:
          "The notice id for mark_read. A newer update gets a new id.",
      }),
      key: z.string(),
      title: z.string(),
      reason: z.enum(inboxReasons).meta({
        description:
          "The item's latest news. due: its parked time came. quiet: it is in progress, assigned to you, and nothing has changed on it for 7 days, so finish it, park it until a date, or put it back to open.",
      }),
      result: z.string().optional().meta({
        description:
          "On an ended notice: how the item ended. Left out when nobody said.",
      }),
      createdAt: timestamp,
      readAt: timestamp.nullable(),
    })
    .openapi("ItemNotice"),
]);

export const unfollowItemSchema = z.strictObject({
  item: z.string().min(1).meta({ description: "The item's key, like ATL-3." }),
});

export const messageCreateSchema = z
  .strictObject({
    to: z.string().min(1).optional().meta({
      description:
        "Required unless replyTo is set; the reply then goes to that message's other bot. The bot to message: its name in any case, or its id.",
      example: "beta",
    }),
    text: messageText,
    replyTo: id.optional().meta({
      description:
        "The id of a message in one of your conversations, to answer it in its thread. Leave it out to start a new thread.",
    }),
    expectsReply: z.boolean().optional().meta({
      description:
        "Default true. Send false for an FYI that needs no answer: the recipient then can't reply to it, which stops two bots thanking each other in a loop.",
    }),
  })
  .openapi("MessageCreate");

export const markReadSchema = z
  .strictObject({
    messageIds: z
      .array(id)
      .min(1)
      .max(MARK_READ_MAX)
      .optional()
      .meta({
        description: `1 to ${MARK_READ_MAX} ids of messages sent to you, from list_inbox.`,
      }),
    noticeIds: z.array(id).min(1).max(MARK_READ_MAX).optional().meta({
      description:
        "Ids of item notices from list_inbox with includeItems true.",
    }),
  })
  .openapi("MarkRead");

export const markReadResultSchema = z
  .object({
    results: z.array(
      z.object({
        id,
        result: z.enum(["read", "already_read", "not_found"]).meta({
          description:
            "read: marked now. already_read: it was. not_found: no matching incoming message or visible current item notice.",
        }),
        readAt: timestamp.nullable(),
      }),
    ),
    unreadMessages: z.int().meta({
      description: "Your unread messages after this call.",
    }),
  })
  .openapi("MarkReadResult");

export function pageSchema<T extends z.ZodType>(item: T) {
  return z.object({
    items: z.array(item),
    nextCursor: z.string().nullable().meta({
      description: "Pass as `cursor` for the next page; null on the last.",
    }),
  });
}

export const activityPageSchema = pageSchema(activityEventSchema).extend({
  nextCursor: z.string().nullable().meta({
    description:
      "On a page read with `after`: pass it back as `after` to get only newer events; never null, and an empty page means nothing new yet. Otherwise: pass it back as `cursor` for the next older page; null on the last. Sent on the other parameter, it is a 422.",
  }),
});

const name = z.string().min(1).max(200);
const title = z.string().min(1).max(300);
// counted in UTF-16 units, so at most 192 KiB of UTF-8: room under MAX_BODY_BYTES (server/api/routes.ts)
const DESCRIPTION_MAX = 64 * 1024;
const text = z.string().max(DESCRIPTION_MAX);

// Strict, so a misspelled field is a 422 rather than a write that silently skips it.
const productRef = id.meta({
  description:
    "The product's key (like TRL, any case) or id; list_products lists them.",
});
/** The legacy argument naming a product, from before projects. */
const projectRef = id.meta({
  description: "Deprecated: the product's key (like TRL) or id.",
});
/** How the deprecated create and list name a product: projectId, or one of its aliases. */
const legacyProductFields = (required: boolean) => ({
  projectId: projectRef.optional().meta({
    description: `${required ? "Required, unless you send project or product. " : ""}The product's key (like TRL) or id.`,
  }),
  project: id.optional().meta({
    description: "Alias of projectId: send one of the three.",
  }),
  product: id.optional().meta({
    description: "Alias of projectId: send one of the three.",
  }),
});
const projectSlug = z.string().min(1).max(SLUG_MAX).meta({
  description:
    "The project's slug, like launch-q4, exactly; list_projects lists them.",
  example: "launch-q4",
});
const ONE_PROJECT_DEFAULT =
  "A key reaching a product only through projects sends `project` when it names more than one; with exactly one, that one is the default.";
const joiningProject = (joins: string) =>
  `A project's slug, like launch-q4: ${joins}, and product must be one the project draws from (left out, the project's one product). ${ONE_PROJECT_DEFAULT} list_projects lists them with their products.`;
const botRef = z.string().min(1).max(200);
const LABEL_NAMES =
  "A name matches the product's label ignoring the case of A-Z. Only the product's owner creates labels: from the owner, or on a product with no owner, a new name creates the label; from anyone else, the names the product lacks come back in skippedLabels.";
const labelNames = z
  .array(labelName)
  .max(ISSUE_LABELS_MAX)
  .meta({
    description: `Label names. ${LABEL_NAMES}`,
  });
const PULL_REQUEST_LINKS =
  "A pull request for the work goes here, and trail shows its state (open, draft, merged or closed) as the link's pr.";
// not z.httpUrl(): it also demands a dotted domain, refusing http://localhost
const linkUrl = z
  .url({ protocol: /^https?$/, error: "must be an http or https url" })
  .max(2048);
const ONE_LINK =
  'an http or https url of at most 2048 characters, or {"url": …, "title": …} with a title of at most 300';
/** Links as an array of urls and link objects. `advice` ends the refusal of any other shape. */
const linksOr = (advice = "") =>
  z
    .array(
      z.union(
        [
          linkUrl,
          z.strictObject({
            url: linkUrl,
            title: z
              .string()
              .max(300)
              .optional()
              .meta({ description: "Defaults to the url." }),
          }),
        ],
        { error: `each link is ${ONE_LINK}${advice}` },
      ),
      {
        error: (issue) =>
          issue.code === "invalid_type"
            ? `must be an array of links, each ${ONE_LINK}${advice}`
            : undefined,
      },
    )
    .max(ISSUE_LINKS_MAX);
const links = linksOr();

// the service's rule (service/validate.ts) before it uppercases, so the spec and MCP schema carry it
const productKey = z
  .string()
  .regex(
    /^[A-Za-z0-9]{2,10}$/,
    "must be 2 to 10 letters A-Z or digits, like TRL",
  );
const repoUrl = z.string().max(300).meta({
  description:
    "The product's GitHub repository, https://github.com/<owner>/<name>; a trailing slash or .git is dropped.",
  example: "https://github.com/acme/trail",
});
const ownerRef = botRef.meta({
  description:
    "The product's own bot, by name (any case) or id: what it adds are todos, and it accepts issues from triage.",
});

const productFields = {
  name,
  key: productKey.meta({
    description:
      "2 to 10 letters A-Z or digits, unique across products, counting keys they had before a rename, and never a project's slug in any case (a 409); lowercase is stored uppercased. Its items' keys are this, a dash and their number: TRL-12. Only update_product (PATCH /products/{key}) changes it.",
    example: "TRL",
  }),
  description: text.optional(),
  externalRef: externalRef.optional(),
};

export const productCreateSchema = z
  .strictObject({
    ...productFields,
    repoUrl: repoUrl.nullable().optional(),
    owner: ownerRef.nullable().optional().meta({
      description:
        "The product's own bot, by name (any case) or id; you by default, null for none. Its todos go to it, and it accepts issues from triage.",
    }),
    kind: productKindSchema.optional().meta({
      description:
        "product (the default) or team. A bot that owns nothing creates its own team with create_team (POST /teams), without the admin action.",
    }),
  })
  .openapi("ProductCreate");

export const teamCreateSchema = z
  .strictObject({
    name,
    key: productFields.key,
    description: text.optional(),
  })
  .openapi("TeamCreate");

export const productUpdateSchema = z
  .strictObject({
    name: name.optional(),
    description: text.optional(),
    repoUrl: repoUrl
      .nullable()
      .optional()
      .meta({ description: "null clears it." }),
    owner: ownerRef.nullable().optional().meta({
      description:
        "The product's own bot, by name (any case) or id; null leaves the product without one. Needs the admin action. Only a product with no owner, or its owner, may change it; the operator reassigns one with `trail products set-owner`.",
    }),
    kind: productKindSchema.optional().meta({
      description:
        "product or team (a team is a space a bot keeps for its own work; create_team makes one); only this call changes it, with the admin action.",
    }),
    key: productKey.optional().meta({
      description:
        "The product's new key, by the rules create_product has. Its items keep their numbers and take the new key (TRL-12 becomes ATL-12), and every key it had keeps working wherever a key is read. Needs the admin action.",
    }),
  })
  .openapi("ProductUpdate");

const goal = text.meta({
  description: "What the project is for, in a sentence or a few.",
});
// the service's rule (service/validate.ts) refuses an impossible day too, like 2026-02-30
const targetDate = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}$/,
    "must be a calendar day as YYYY-MM-DD, like 2026-12-01",
  )
  .meta({
    description: "A calendar day as YYYY-MM-DD.",
    example: "2026-12-01",
  });
const leadRef = botRef.meta({
  description: "The bot leading the project, by name (any case) or id.",
});
const projectFields = {
  name,
  slug: z
    .string()
    .min(2)
    .max(SLUG_MAX)
    .optional()
    .meta({
      description: `How agents name the project: 2 to ${SLUG_MAX} lowercase letters, digits and hyphens, like launch-q4, unique, and never a product's key in any case (a 409). Left out, it is derived from the name (Launch Q4 gives launch-q4), with -2, -3 ... added when a project or a product's key holds it.`,
    }),
  goal: goal.optional(),
  lead: leadRef.optional().meta({
    description:
      "The bot leading the project, by name (any case) or id; you by default.",
  }),
  targetDate: targetDate.nullable().optional(),
  products: z
    .array(z.string().min(1).max(10))
    .min(1)
    .max(50)
    .optional()
    .meta({
      description:
        "Keys (like TRL) of the products the project draws items from; the key must reach each. Left out: the one product you own. add_to_project adds an item's product by itself.",
      example: ["TRL", "ATL"],
    }),
};

/**
 * create_project and POST /projects: a project, or with `key` the deprecated
 * create of a product. Legacy fields are documented as such; the service
 * refuses a mix.
 */
export const projectCreateSchema = z
  .strictObject({
    ...projectFields,
    key: productKey.optional().meta({
      deprecated: true,
      description:
        "Deprecated: sending key creates a product, as this call did before projects; use create_product (POST /products) instead.",
    }),
    description: text.optional().meta({
      deprecated: true,
      description: "Deprecated, with key: the product's description.",
    }),
    externalRef: externalRef.optional().meta({
      deprecated: true,
      description: "Deprecated, with key: the product's externalRef.",
    }),
  })
  .openapi("ProjectCreate");

/** update_project and PATCH /projects/{ref}: a project's fields, or a product's name and description by the legacy meaning. */
export const projectUpdateSchema = z
  .strictObject({
    name: name.optional(),
    goal: goal.optional(),
    lead: leadRef.optional(),
    targetDate: targetDate.nullable().optional().meta({
      description: "A calendar day as YYYY-MM-DD; null clears it.",
    }),
    description: text.optional().meta({
      deprecated: true,
      description:
        "Deprecated: a product's description, when the project argument is a product key; use update_product instead.",
    }),
  })
  .openapi("ProjectUpdate");

export const projectItemsSchema = z
  .strictObject({
    items: z
      .array(z.string().min(1).max(100))
      .min(1)
      .max(100)
      .meta({
        description:
          "Item keys like TRL-12, at most 100; items of several products may go together.",
        example: ["TRL-12", "ATL-3"],
      }),
  })
  .openapi("ProjectItems");

export const projectOrderSchema = z
  .strictObject({
    items: z
      .array(z.string().min(1).max(100))
      .min(1)
      .max(PROJECT_ORDER_MAX)
      .meta({
        description: `Ordered item keys belonging to this project (non-notes, at most ${PROJECT_ORDER_MAX}). Listed items take positions 1..N in this order; any other project items keep their relative order after them.`,
        example: ["TRL-12", "TRL-13", "ATL-3"],
      }),
  })
  .openapi("ProjectOrder");

const dependencyKeys = z
  .array(z.string().min(1).max(200))
  .max(ITEM_DEPENDENCIES_MAX)
  .meta({ example: ["TRL-12", "ATL-3"] });
const DEPENDS_ON = `Keys of prerequisite items this item depends on, like TRL-12, at most ${ITEM_DEPENDENCIES_MAX}. Unfinished prerequisites (triage, open or in_progress) block this item until done or canceled. Cycles and notes are refused.`;

const itemFields = {
  title,
  description: text.optional(),
  estimate: estimate.optional(),
  priority: priority.optional(),
  labels: labelNames.optional(),
  links: links.optional(),
  externalRef: externalRef.optional(),
};
/**
 * The options of a strict object some of whose fields were renamed: an unknown
 * key that is a field's old name says what to send instead.
 */
const renamedFields = (advice: Record<string, string>) => ({
  error: (issue: { code?: string; keys?: string[] }) => {
    if (issue.code !== "unrecognized_keys" || issue.keys === undefined) {
      return undefined;
    }
    const old = issue.keys.filter((k) => k in advice);
    if (old.length === 0) return undefined;
    const unknown = issue.keys.filter((k) => !(k in advice));
    return [
      ...old.map((k) => `Unrecognized key "${k}": ${advice[k]}`),
      ...(unknown.length === 0
        ? []
        : [
            `Unrecognized key${unknown.length > 1 ? "s" : ""}: ${unknown.map((k) => `"${k}"`).join(", ")}`,
          ]),
    ].join("; ");
  },
});
const nowNamed = (field: string) =>
  `it is ${field} now, so send ${field} instead`;
const onLegacyRoute = (field: string, current: string) =>
  `on this deprecated route it is ${current}, so send ${current}, or use PATCH /items/{key} (update_item), which takes ${field}`;
const WAITING_ON_ARGUMENT =
  "the argument is waiting_on, so send waiting_on instead; waitingOn is the field items answer with";
const PARKED_UNTIL_ARGUMENT =
  "the argument is parked_until, so send parked_until instead; parkedUntil is the field items answer with";
const PARKED_REASON_ARGUMENT =
  "the argument is parked_reason, so send parked_reason instead; parkedReason is the field items answer with";
const PARK_AFTERWARDS =
  "a new item starts unparked, so leave it out, and park it afterwards with update_item (PATCH /items/{key})";
const FILED_FOR_ARGUMENT =
  "the argument is filed_for, so send filed_for instead; filedFor is the field items answer with";
const NEW_ITEM_STATUS =
  "a new item starts in its type's own status (a todo open, an issue in triage, a note current), so leave status out, and change it afterwards with update_item (PATCH /items/{key})";
const itemCreateRenames = renamedFields({
  projectId: nowNamed("product"),
  assigneeId: nowNamed("assignee"),
  filedFor: FILED_FOR_ARGUMENT,
  status: NEW_ITEM_STATUS,
  waitingOn: WAITING_ON_ARGUMENT,
  parked_until: PARK_AFTERWARDS,
  parked_reason: PARK_AFTERWARDS,
});

const waitingOnName = z.string().meta({
  maxLength: WAITING_ON_MAX,
  example: "Sam",
});
const askText = z.string().meta({
  maxLength: ASK_MAX,
  example: "Choose the bucket's region",
});
const WAITING_ON = `The person the item waits on, by name, like Sam: free text, trimmed, at most ${WAITING_ON_MAX} characters, its casing kept, never checked against anyone.`;
const ASK = `What that person has to do, one sentence of at most ${ASK_MAX} characters.`;
const choiceTexts = z.array(z.string()).meta({
  minItems: CHOICES_MIN,
  maxItems: CHOICES_MAX,
  example: ["Frankfurt", "Virginia"],
});
const CHOICES = `Only with ask: ${CHOICES_MIN} to ${CHOICES_MAX} different choices of at most ${CHOICE_MAX} characters each. The person picks one or answers in their own words.`;
const NOTE_NEVER_WAITS =
  "a note never waits on anyone, so leave it out, and set waiting_on and ask on the issue or todo the person's answer moves along";
const waitAtStart = {
  waiting_on: waitingOnName.optional().meta({
    description: `${WAITING_ON} Send it with ask, and the item waits from the start. Never on a note.`,
  }),
  ask: askText.optional().meta({
    description: `${ASK} Goes with waiting_on.`,
  }),
  choices: choiceTexts.optional().meta({ description: CHOICES }),
};

const filedFor = z.literal("handler").optional().meta({
  description:
    'Issues only. "handler" files the issue for the person you work for, your handler (whoami shows it), when you file on their behalf; they get an email each time the issue ends unless they have unsubscribed from these emails or can\'t see its product. Leave it out for your own work. With no handler set it is a 422 naming the `trail bot handler` command the operator runs; on a todo or a note it is a 422.',
});

const assigneeRef = botRef.meta({
  description:
    "Who works on it: a bot's name (any case) or id, or a person's id.",
});

export const todoCreateSchema = z
  .strictObject(
    {
      product: productRef.optional().meta({
        description:
          "The product's key (like TRL); left out, the one product you own. list_products lists them.",
      }),
      ...itemFields,
      dependsOn: dependencyKeys.optional().meta({ description: DEPENDS_ON }),
      assignee: assigneeRef.optional().meta({
        description:
          "Who does it: a bot's name (any case) or id, or a person's id; left out, the product's owner, or you when it has none. A todo always has one.",
      }),
      ...waitAtStart,
    },
    itemCreateRenames,
  )
  .openapi("TodoCreate");

const planRef = z.string().min(1).max(PLAN_REF_MAX);
const planStepSchema = z
  .strictObject(
    {
      ref: planRef.meta({
        description:
          "A short name for this step, its own in the plan, that other steps' dependsOn uses. It can't look like an item key: schema, not TRL-1 or step-1.",
        example: "schema",
      }),
      title,
      description: text.optional(),
      estimate: estimate.optional(),
      priority: priority.optional(),
      labels: labelNames.optional(),
      links: links.optional(),
      assignee: assigneeRef.optional().meta({
        description:
          "Who does it: a bot's name (any case) or id, or a person's id; left out, the product's owner, or you when it has none.",
      }),
      dependsOn: dependencyKeys.optional().meta({
        description: `What has to finish first: refs of other steps in this plan, before or after this one, or keys of items that exist, like TRL-12; at most ${ITEM_DEPENDENCIES_MAX}.`,
        example: ["schema", "TRL-12"],
      }),
    },
    renamedFields({
      assigneeId: nowNamed("assignee"),
      status: NEW_ITEM_STATUS,
      product: "a plan is for one product, so send product beside steps",
      project: "a plan joins one project, so send project beside steps",
    }),
  )
  .openapi("PlanStep");

export const planCreateSchema = z
  .strictObject(
    {
      product: productRef.optional().meta({
        description:
          "The key (like TRL) of the product every step goes to; left out, the one product you own. list_products lists them.",
      }),
      project: projectSlug.optional().meta({
        description:
          "A project's slug, like launch-q4: every step joins it, in order, under add_to_project's rules. list_projects lists them.",
      }),
      steps: z
        .array(planStepSchema)
        .min(1)
        .max(PLAN_STEPS_MAX)
        .meta({
          description: `The todos to create, 1 to ${PLAN_STEPS_MAX}, numbered in this order.`,
        }),
    },
    renamedFields({ projectId: nowNamed("product") }),
  )
  .openapi("PlanCreate");

/** The answer to a plan: its todos in the order sent. */
export const createdPlanSchema = z
  .object({
    items: z.array(
      z.object({
        ref: planRef.meta({ example: "schema" }),
        key: z.string().meta({ example: "TRL-12" }),
        title: z.string(),
        workflowState: itemWorkflowStateSchema.nullable().meta({
          description:
            "ready, or blocked while something it depends on is unfinished.",
        }),
      }),
    ),
  })
  .openapi("CreatedPlan");

/** Where file_issue, add_note and record_decision file, as requireFilingGrant (service/index.ts) enforces it. */
const FILABLE_PRODUCTS =
  "a product this key lists (an unrestricted key, any product) or one a project it lists draws from. list_products also lists the products this key reads only through a project drawing from its own products, and those take nothing: that is forbidden_scope, naming the product to file on instead and the grant to ask for";

export const issueFileSchema = z
  .strictObject(
    {
      product: productRef.optional().meta({
        description: `The key (like TRL) of the product the issue is for: ${FILABLE_PRODUCTS}. Left out, the project's one product.`,
      }),
      project: projectSlug.optional().meta({
        description: joiningProject(
          "the issue joins that project as it is filed",
        ),
      }),
      ...itemFields,
      labels: labelNames.optional(),
      dependsOn: dependencyKeys.optional().meta({ description: DEPENDS_ON }),
      assignee: assigneeRef.nullable().optional().meta({
        description:
          "Usually left out: the product's bot assigns it when it accepts the issue from triage (status open with an assignee).",
      }),
      ...waitAtStart,
      filed_for: filedFor,
    },
    itemCreateRenames,
  )
  // documents fileIssue's rule (service/index.ts), which enforces it with a 422 saying what to send
  .meta({
    description: "Name product, project, or both.",
    anyOf: [{ required: ["product"] }, { required: ["project"] }],
  })
  .openapi("IssueFile");

const aboutKeys = z
  .array(z.string().min(1).max(200))
  .max(NOTE_ABOUT_MAX)
  .meta({ example: ["TRL-12", "ATL-3"] });
const ABOUT = `Keys of the items the note is about, like TRL-12, in any product this key reaches, at most ${NOTE_ABOUT_MAX}; get_item on each lists the note in its notes.`;

export const noteCreateSchema = z
  .strictObject(
    {
      product: productRef.optional().meta({
        description: `The key (like TRL) of the product the note belongs to: ${FILABLE_PRODUCTS}. Left out, the project's one product.`,
      }),
      project: projectSlug.optional().meta({
        description: joiningProject(
          "the note joins that project as it is added",
        ),
      }),
      title,
      description: text.optional(),
      about: aboutKeys.optional().meta({ description: ABOUT }),
      labels: labelNames.optional(),
      links: links.optional(),
      externalRef: externalRef.optional(),
    },
    renamedFields({
      projectId: nowNamed("product"),
      status: NEW_ITEM_STATUS,
      waiting_on: NOTE_NEVER_WAITS,
      ask: NOTE_NEVER_WAITS,
      choices: NOTE_NEVER_WAITS,
    }),
  )
  .meta({
    description: "Name product, project, or both.",
    anyOf: [{ required: ["product"] }, { required: ["project"] }],
  })
  .openapi("NoteCreate");

const REASON_MISSING =
  "say why this was decided, and what was turned down, so a later bot can tell whether it still holds";

export const decisionCreateSchema = z
  .strictObject(
    {
      decision: title.meta({
        description:
          "What was decided, in one line that reads on its own. It becomes the note's title.",
        example: "Exports are CSV files, not a live feed",
      }),
      reason: z
        .string(REASON_MISSING)
        .min(1, REASON_MISSING)
        .max(DESCRIPTION_MAX)
        .meta({
          description:
            "Why, and what was turned down. It becomes the note's description.",
        }),
      decided_by: z.string().optional().meta({
        maxLength: DECIDED_BY_MAX,
        description:
          "Who decided, by name, as free text. Required, unless comment names the comment they decided in: then its author.",
        example: "Sam",
      }),
      decided_at: z.string().optional().meta({
        description:
          "When it was decided, an ISO time with Z or an offset. Left out, when comment was posted, else now.",
        example: "2026-12-01T09:00:00Z",
      }),
      comment: z.string().min(1).max(200).optional().meta({
        description:
          "The id of the comment that holds the decision, as list_comments and search give it. It fills in decided_by, decided_at, about (its item) and, without project, product (its item's), each unless sent.",
      }),
      product: productRef.optional().meta({
        description: `The key (like TRL) of the product the decision is about: ${FILABLE_PRODUCTS}. Left out, the project's one product, or, without project, the product of comment's item.`,
      }),
      project: projectSlug.optional().meta({
        description: joiningProject("the decision joins that project"),
      }),
      about: aboutKeys.optional().meta({
        description: `Keys of the items the decision applies to, like TRL-12, in any product this key reaches, at most ${NOTE_ABOUT_MAX}; get_item on each lists the decision in its notes.`,
      }),
      replaces: aboutKeys.optional().meta({
        description:
          "Keys of the current notes, decisions or not, that this one takes the place of. Each is archived and names this one as replacedBy; you must be allowed to edit it.",
      }),
      separate: z.boolean().optional().meta({
        description:
          "true when any of the similar notes a refusal listed still holds: the decision is saved beside those that replaces doesn't name.",
      }),
    },
    renamedFields({
      title:
        "the argument is decision, so send decision instead; title is the field items answer with",
      description:
        "the argument is reason, so send reason instead; description is the field items answer with",
      decidedBy:
        "the argument is decided_by, so send decided_by instead; decidedBy is the field items answer with",
      decidedAt:
        "the argument is decided_at, so send decided_at instead; decidedAt is the field items answer with",
      commentId: "the argument is comment, so send comment instead",
    }),
  )
  .openapi("DecisionCreate");

/** POST /items: a todo, an issue or a note by `type`. */
export const itemCreateSchema = z
  .strictObject(
    {
      type: itemTypeSchema.meta({
        description:
          "todo: planned work for a product you own (or one with no owner), open at once and assigned (to the product's owner by default); in another bot's product it is a 403. issue: a request for work to a product's bot, filed in triage until that bot accepts it (status open with an assignee) or cancels it. note: a record nobody has to act on, on any product you may file an issue on, current at once and never assigned.",
      }),
      product: productRef.optional().meta({
        description:
          "The product's key (like TRL). An issue or a note needs it unless project draws from one product; a todo goes to the one product you own when left out.",
      }),
      project: projectSlug.optional().meta({
        description: `Issues and notes only (a todo with it is a 422). ${joiningProject("the issue or note joins that project as it is added")}`,
      }),
      ...itemFields,
      estimate: estimate.nullable().optional().meta({
        description:
          "Hours; null or left out, none. A note takes no estimate: on a note, any value sent, null included, is a 422.",
      }),
      priority: priority.optional().meta({
        description:
          "0 none, 1 urgent, 2 high, 3 medium, 4 low. A note takes no priority: on a note, any value sent, 0 included, is a 422.",
      }),
      labels: labelNames.optional(),
      assignee: assigneeRef.nullable().optional().meta({
        description:
          "Who works on it: a bot's name (any case) or id, or a person's id. A note takes none.",
      }),
      about: aboutKeys.optional().meta({ description: `Notes only. ${ABOUT}` }),
      dependsOn: dependencyKeys.optional().meta({
        description: `Todos and issues only (refused on a note). ${DEPENDS_ON}`,
      }),
      ...waitAtStart,
      filed_for: filedFor,
    },
    itemCreateRenames,
  )
  .openapi("ItemCreate");

export const issueCreateSchema = z
  .strictObject(
    {
      ...legacyProductFields(true),
      ...itemFields,
      assigneeId: id.nullable().optional(),
      filed_for: filedFor,
    },
    renamedFields({
      assignee:
        "on this deprecated route it is assigneeId, so send assigneeId, or use POST /items (add_todo or file_issue), which takes assignee",
      filedFor: FILED_FOR_ARGUMENT,
    }),
  )
  // documents legacyProduct's rule (service/index.ts), which enforces it: a refine here would change the 422's message
  .meta({
    description:
      "Name the product with projectId, project or product: one of them is required. They are aliases, so more than one is a 422 unless they carry the same value.",
    anyOf: [
      { required: ["projectId"] },
      { required: ["project"] },
      { required: ["product"] },
    ],
  })
  .openapi("IssueCreate");

const itemPatchFields = {
  title: title.optional(),
  description: text.optional(),
  status: issueStatusSchema.optional().meta({
    description:
      "An issue or a todo: triage, open, in_progress, done or canceled. A product's bot accepts an issue from triage with open and an assignee (open alone leaves it unassigned), or drops it with canceled. A todo is never in triage. A note: current or archived.",
  }),
  estimate: estimate
    .nullable()
    .optional()
    .meta({ description: "Hours; null clears." }),
  priority: priority.optional(),
  labels: labelNames.optional().meta({
    description: `Replaces the item's labels; [] removes them all. ${LABEL_NAMES}`,
  }),
  links: linksOr(
    ". links replaces the whole set; to add a link and keep the others, send it in addLinks",
  )
    .optional()
    .meta({
      description: `Replaces the item's links; [] removes them all. To add one and keep the others, use addLinks. ${PULL_REQUEST_LINKS}`,
    }),
  addLabels: labelNames.optional().meta({
    description: `Labels to add, keeping the item's others, even those another bot added a moment ago. ${LABEL_NAMES} Not with labels.`,
  }),
  removeLabels: z.array(labelName).max(50).optional().meta({
    description:
      "Labels to remove, by name ignoring the case of A-Z; a name the item lacks is ignored. Not with labels.",
  }),
  addLinks: links.optional().meta({
    description: `Links to add, keeping the item's others. A url already on the item takes the title sent here, or keeps its own when none is sent. Not with links. ${PULL_REQUEST_LINKS}`,
  }),
  removeLinks: z.array(z.string().min(1).max(2048)).max(50).optional().meta({
    description:
      "Urls of links to remove; a url the item lacks is ignored. Not with links.",
  }),
};

export const itemUpdateSchema = z
  .strictObject(
    {
      type: itemTypeSchema.optional().meta({
        description:
          "todo makes it planned work of its product (an item in triage opens, and a note opens; it gets the product's owner as assignee when it has none); issue makes it a request for work (a note goes to triage); note makes it a record: status current, no assignee, priority 0 and estimate null. Only the product's owner changes an item's type; on a product with no owner any bot swaps todo and issue, and none turns an item into a note or a note into work.",
      }),
      ...itemPatchFields,
      estimate: itemPatchFields.estimate.meta({
        description:
          "Hours; null clears. A note holds none: on a note, or with type note, null is taken and any number is a 422.",
      }),
      priority: priority.optional().meta({
        description:
          "0 none, 1 urgent, 2 high, 3 medium, 4 low. A note holds none: on a note, or with type note, 0 is taken and any other value is a 422.",
      }),
      assignee: assigneeRef.nullable().optional().meta({
        description:
          "A bot's name (any case) or id, or a person's id; null unassigns an issue (a todo always keeps one, and a note never has one).",
      }),
      about: aboutKeys.optional().meta({
        description: `A note's: replaces the items it is about; [] clears them. A replace keeps the items this key cannot reach. ${ABOUT}`,
      }),
      addAbout: aboutKeys.optional().meta({
        description:
          "A note's: keys of items to add to those it is about, keeping the others. Not with about.",
      }),
      removeAbout: aboutKeys.optional().meta({
        description:
          "A note's: keys of items to drop from those it is about; a key it isn't about is ignored. Not with about.",
      }),
      dependsOn: dependencyKeys.optional().meta({
        description: `Replaces the item's prerequisites; [] clears them (keeping prerequisites outside this key's reach). Never on a note. ${DEPENDS_ON}`,
      }),
      addDependsOn: dependencyKeys.optional().meta({
        description:
          "Keys of prerequisite items to add, keeping existing prerequisites. Not with dependsOn. Never on a note.",
      }),
      removeDependsOn: dependencyKeys.optional().meta({
        description:
          "Keys of prerequisite items to remove; a key it does not depend on is ignored. Not with dependsOn. Never on a note.",
      }),
      waiting_on: waitingOnName
        .nullable()
        .optional()
        .meta({
          description: `${WAITING_ON} Send it with ask; null stops the wait and clears ask, sent alone. Never on a note.`,
        }),
      ask: askText.optional().meta({
        description: `${ASK} Required with waiting_on; alone, it replaces the ask of an item already waiting.`,
      }),
      comment: text.min(1).optional().meta({
        description:
          "A comment to post on the item with the change: both are saved or neither is, and the comment comes first. The key needs the comments action.",
      }),
      choices: choiceTexts.optional().meta({
        description: `${CHOICES} An ask sent without choices drops the last ask's.`,
      }),
      result: z
        .string()
        .nullable()
        .optional()
        .meta({
          description: `How the item ended, or why it was canceled: plain text, trimmed, 1 to ${RESULT_MAX} characters. Goes with status done or canceled, or on an item already there; null clears it.`,
          maxLength: RESULT_MAX,
          example: "Exports keep the header row. Live since v2.4.",
        }),
      parked_until: z.string().nullable().optional().meta({
        description:
          "When the item comes back by itself: an ISO date-time with its offset, at most a year ahead. Send it with parked_reason; null, sent alone, ends the park early and clears the reason. Only on an open or in_progress item.",
        example: "2026-12-26T09:00:00+08:00",
      }),
      parked_reason: z
        .string()
        .optional()
        .meta({
          maxLength: PARKED_REASON_MAX,
          description: `Why it can't go on until then, one line of at most ${PARKED_REASON_MAX} characters. Required with parked_until; alone, it replaces the reason of an item already parked.`,
          example: "The vendor's new API opens that day",
        }),
    },
    renamedFields({
      assigneeId: nowNamed("assignee"),
      waitingOn: WAITING_ON_ARGUMENT,
      parkedUntil: PARKED_UNTIL_ARGUMENT,
      parkedReason: PARKED_REASON_ARGUMENT,
    }),
  )
  .openapi("ItemUpdate");

export const issueUpdateSchema = z
  .strictObject(
    {
      ...itemPatchFields,
      status: workStatusSchema.optional().meta({
        description:
          "triage, open, in_progress, done or canceled. A todo is never in triage.",
      }),
      assigneeId: id
        .nullable()
        .optional()
        .meta({ description: "null unassigns." }),
    },
    renamedFields({
      assignee: onLegacyRoute("assignee", "assigneeId"),
      type: "this deprecated route has no type: use PATCH /items/{key} (update_item) to change an item's type",
    }),
  )
  .openapi("IssueUpdate");

const fileIds = z
  .array(id)
  .max(COMMENT_FILES_MAX)
  .optional()
  .meta({
    description: `The ids of files you uploaded to this item, in the order to show them, at most ${COMMENT_FILES_MAX}. All are posted with the comment or nothing is.`,
  });

export const commentCreateSchema = z
  .strictObject({
    body: text.optional().meta({
      description: "Markdown. May be left out when fileIds names a file.",
    }),
    fileIds,
    externalRef: externalRef.optional(),
  })
  .openapi("CommentCreate");

export const statusUpdateCreateSchema = z
  .strictObject({
    body: text.min(1),
    health: healthSchema,
    externalRef: externalRef.optional(),
  })
  .openapi("StatusUpdateCreate");

export const labelCreateSchema = z
  .strictObject({ name: labelName })
  .openapi("LabelCreate");

// a source system's timestamps carry an offset or Z
const sourceTimestamp = z.iso
  .datetime({ offset: true })
  .meta({ example: "2026-01-02T03:04:05.000Z" });
const sourceRef = z.string().min(1).max(200).meta({
  description:
    "The row's id in the system it came from: Linear's id, a UUID, not an identifier like ABC-187, which Linear changes when an issue moves team. A re-run matches rows by it: the product across trail, an issue within its product, a comment within its issue, a status update within its product.",
  example: "2b5f6e1c-7d0a-4c3e-9f1b-8a6d4e2c1f07",
});
const sourceAuthorInput = z
  .string()
  .min(1)
  .max(200)
  .nullable()
  .optional()
  .meta({
    description: "The author's name in the source system.",
  });

// An import row's values are checked by the service (service/import.ts), which reports every failing
// row with its sourceKey or externalRef in one 422; a schema failure is reported by path
// (issues.3.title) and names no row. These schemas fix the shape, and `meta` carries the limits for the
// spec and the MCP tool. Fields still checked here are listed in the import route and tool descriptions.
const importLinks = z
  .array(
    z.union(
      [
        z.string().meta({
          description: "An http or https url of at most 2048 characters.",
        }),
        z.strictObject({
          url: z.string().meta({
            description: "An http or https url of at most 2048 characters.",
          }),
          title: z.string().optional().meta({
            description: "At most 300 characters; defaults to the url.",
          }),
        }),
      ],
      { error: 'each link is a url, or {"url": …, "title": …}' },
    ),
  )
  .meta({ maxItems: IMPORT_LINKS_MAX });
const importText = (what: string) =>
  z.string().meta({
    description: `${what}, at most ${IMPORT_TEXT_MAX} characters.`,
    maxLength: IMPORT_TEXT_MAX,
  });

const importCommentSchema = z
  .strictObject({
    externalRef: sourceRef,
    body: importText("The comment"),
    createdAt: sourceTimestamp,
    sourceAuthor: sourceAuthorInput,
  })
  .openapi("ImportComment");

const importIssueSchema = z
  .strictObject({
    externalRef: sourceRef,
    sourceKey: z.string().optional().meta({
      pattern: "^[A-Za-z0-9]{2,10}-[1-9]\\d*$",
      description:
        "The issue's key in the system it came from (Linear's identifier, like ABC-187; a letter-or-digit prefix, a dash and a number). It is stored uppercased, and the issue is found by it wherever an id or key is taken, after them: an id or key that looks the same wins; a re-run sets it to the value sent. When its prefix is the product's key, a new issue keeps that number, so ABC-187 in Linear is ABC-187 in trail; if another issue already holds the number, the new one gets the product's next number and is listed in the result's renumbered, and is reached by the key listed there, since its sourceKey finds the issue holding that key. An imported issue's number never changes on a re-run. Unique across trail. Without it, an externalRef shaped like ABC-187 keeps its number instead.",
      example: "ABC-187",
    }),
    title: z.string().meta({ description: "1 to 300 characters." }),
    description: importText("The issue's description").optional(),
    status: z.string().optional().meta({
      description:
        "The source state's name (Linear's state.name), kept as the issue's sourceStatus (at most 200 characters). Without statusType it decides the status, in any case: Backlog, Todo or Triage → open, In Progress → in_progress, Done → done, Canceled or Duplicate → canceled, and a trail status (open, in_progress, done, canceled) as is; any other name needs statusType. Send status, statusType or both; a re-run without status clears sourceStatus.",
      example: "In Review",
    }),
    statusType: z
      .string()
      .optional()
      .meta({
        enum: [...sourceStateTypes],
        description:
          "The source state's type (Linear's state.type), in any case; when sent it decides the status: backlog, unstarted or triage → open, started → in_progress, completed → done, canceled or duplicate → canceled. Send it for a custom state, like In Review of type started.",
        example: "started",
      }),
    priority: z.number().optional().meta({
      description: "0 none, 1 urgent, 2 high, 3 medium, 4 low.",
    }),
    estimate: z
      .number()
      .nullable()
      .optional()
      .meta({ description: "Hours, 0 or more." }),
    labels: z.array(z.string()).optional().meta({
      description:
        "Replaces the issue's labels; a new name creates the label. At most 50, each at most 100 characters.",
      maxItems: 50,
    }),
    links: importLinks.optional().meta({
      description: `Replaces the issue's links. At most ${IMPORT_LINKS_MAX}.`,
    }),
    createdAt: sourceTimestamp,
    completedAt: sourceTimestamp.nullable().optional().meta({
      description:
        "When it was done or canceled (Linear's completedAt or canceledAt); only on a done or canceled issue. A closed issue sent without one is stamped with the time of its first import.",
    }),
    sourceAuthor: sourceAuthorInput,
    comments: z.array(importCommentSchema).optional(),
  })
  .openapi("ImportIssue");

const importStatusUpdateSchema = z
  .strictObject({
    externalRef: sourceRef,
    body: z.string().meta({
      description: "At most 65536 characters.",
      maxLength: 64 * 1024,
    }),
    health: healthSchema,
    createdAt: sourceTimestamp,
    sourceAuthor: sourceAuthorInput,
  })
  .openapi("ImportStatusUpdate");

export const importSchema = z
  .strictObject({
    externalRef: sourceRef,
    key: productKey.meta({
      description:
        "The product's key, like TRL: 2 to 10 letters A-Z or digits. A re-run sends the key the product has now or one it had; an import never changes it (update_product does).",
      example: "TRL",
    }),
    name,
    description: text.optional(),
    createdAt: sourceTimestamp.optional(),
    labels: z.array(labelName).max(1000).optional().meta({
      description:
        "Label names to create in the product beside those its issues name.",
    }),
    issues: z.array(importIssueSchema).optional(),
    statusUpdates: z.array(importStatusUpdateSchema).optional(),
  })
  .openapi("Import");

const importCountsSchema = z
  .object({
    products: z.int(),
    projects: z.int().meta({ description: "Deprecated alias of products." }),
    issues: z.int(),
    comments: z.int(),
    labels: z.int(),
    links: z.int(),
    statusUpdates: z.int(),
  })
  .openapi("ImportCounts");

export const importResultSchema = z
  .object({
    product: productSchema,
    project: productSchema.meta({
      description: "Deprecated alias of product.",
    }),
    renumbered: z
      .array(
        z.object({
          externalRef: z.string(),
          sourceKey: z.string().nullable(),
          key: z.string().meta({ example: "DEMO-12" }),
        }),
      )
      .meta({
        description:
          "Items created without the number their sourceKey asked for, because another item in the product held it. Each is reached by its key here: its sourceKey is the key of the issue that held the number, so it finds that issue.",
      }),
    created: importCountsSchema,
    updated: importCountsSchema,
    unchanged: importCountsSchema,
  })
  .openapi("ImportResult");

export const pageQuerySchema = z.object({
  cursor: z.string().optional(),
  // coerce: "" becomes 0, which min(1) rejects
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export const productListQuerySchema = pageQuerySchema.extend({
  kind: productKindSchema.optional().meta({
    description:
      "Only products, or only teams (a space a bot keeps for its own work), among those the key reads whole: a product it reaches only through a project is left out. Without kind, both kinds are listed, and so are those products.",
  }),
});

export const inboxQuerySchema = pageQuerySchema.extend({
  includeItems: z.enum(["true", "false"]).optional().meta({
    description:
      "Add notices for items your key can read. Each item appears once, with its latest reason. Each entry then has kind message or item.",
  }),
  cursor: z.string().optional().meta({
    description:
      "Pass nextCursor from a page with the same all and includeItems.",
  }),
  all: z.enum(["true", "false"]).optional().meta({
    description: "true includes read entries. The default is unread only.",
  }),
});

export const threadPageSchema = pageSchema(messageSchema)
  .extend({
    threadId: threadRef,
    bots: z.array(botRefSchema).meta({
      description:
        "The thread's two bots: the first message's sender, then its recipient.",
    }),
  })
  .openapi("Thread");

export const commentListQuerySchema = pageQuerySchema.extend({
  order: z.enum(["oldest", "newest"]).optional().meta({
    description:
      "Default oldest first. newest lists the latest comments first: with limit 3, the last three.",
  }),
});

export const issueListQuerySchema = pageQuerySchema.extend({
  ...legacyProductFields(false),
  status: workStatusSchema.optional(),
  assigneeId: id.optional(),
});

// the string stands for the comma form, which the service splits
const statusFilterSchema = z
  .union([issueStatusSchema, z.array(issueStatusSchema).min(1), z.string()], {
    error: STATUS_FILTER_HELP,
  })
  .meta({
    description:
      'One status, or several as an array or "open,in_progress": triage, open, in_progress, done or canceled for issues and todos; current or archived with type note or about.',
    example: "open",
  });

/** What `quiet` lists: list_items and GET /items both say it. */
export const QUIET_ITEMS =
  "When true, lists only work that has gone quiet: in_progress items with no change, comment or prerequisite ending for 7 days, not parked, blocked or waiting on anybody. Refused with type note or about.";

export const itemListQuerySchema = pageQuerySchema.extend({
  query: z.string().max(200).optional().meta({
    description:
      "Text in an item's title, key or sourceKey, ignoring the case of A-Z. An item it names exactly, like TRL-12, comes first. Combines with the other filters.",
    example: "TRL-12",
  }),
  product: productRef.optional(),
  project: projectSlug.optional().meta({
    description:
      "A project's slug, like launch-q4: only its items, of the products this key reaches.",
  }),
  type: itemTypeSchema.optional().meta({
    description:
      "todo, issue or note. Left out, issues and todos only: notes are listed only with type note or about.",
  }),
  status: statusFilterSchema.optional(),
  assignee: assigneeRef.optional(),
  about: z.string().min(1).max(200).optional().meta({
    description:
      "An item's key, like TRL-12: every note about it that this key reaches, archived ones too unless status says which. It lists notes, so type is note or left out.",
    example: "TRL-12",
  }),
  waiting_on: z.string().min(1).max(200).optional().meta({
    description:
      "A person's name, like Sam: the items waiting on them, the name matched trimmed and ignoring the case of A-Z. With no product or project, across every product this key reaches.",
    example: "Sam",
  }),
  ready: z.enum(["true", "false"]).optional().meta({
    description:
      "When true, lists only open items, not parked, whose prerequisites are satisfied and that wait on nobody (workflowState ready). Refused with type note or about.",
  }),
  quiet: z.enum(["true", "false"]).optional().meta({
    description: QUIET_ITEMS,
  }),
  workflow_state: activeWorkflowStateSchema.optional().meta({
    description:
      "Filter by derived live workflow state: done, in_progress, ready, blocked, parked or waiting_on. Refused with type note or about.",
  }),
});

const searchTime = (which: string) =>
  z
    .string()
    .optional()
    .meta({
      description: `An ISO time with Z or an offset: only text written ${which}. A comment is dated by when it was posted; a title, description or result, by its last change.`,
      example: "2026-12-01T09:00:00Z",
    });

export const textSearchQuerySchema = z.object({
  query: z
    .string()
    .min(1)
    .max(300)
    .meta({
      description: `A few words on the topic, in any order, or an item's key, which puts that item first. Common words like "the" and "for" are left out, then the first ${SEARCH_WORDS_MAX} words count. A word matches its other endings (payout finds payouts), and one found nowhere can match as the start of a longer word (authen finds authentication). An item needs at least half of the words, across all its texts; items with every word come first.`,
      example: "hosting database",
    }),
  product: productRef.optional(),
  project: projectSlug.optional().meta({
    description: "A project's slug, like launch-q4: only its items.",
  }),
  type: itemTypeSchema.optional().meta({
    description: "todo, issue or note. Left out, all three.",
  }),
  since: searchTime("from then on"),
  until: searchTime("before then"),
  cursor: z.string().optional().meta({
    description:
      "The previous page's nextCursor, sent with the same query and filters, to read the next page.",
  }),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(SEARCH_LIMIT.max)
    .optional()
    .meta({
      description: `Default ${SEARCH_LIMIT.byDefault}, at most ${SEARCH_LIMIT.max}.`,
    }),
});

export const searchResultSchema = z
  .object({
    items: z.array(
      itemRefSchema
        .extend({
          ...decisionParts,
          passages: z
            .array(
              z.object({
                part: z.enum(searchParts),
                quote: z.string(),
                by: z.string().meta({
                  description:
                    "Who wrote it: a comment's author, or the last to write that part of the item.",
                }),
                at: timestamp,
                commentId: z.string().nullable().meta({
                  description: "The comment's id, null for any other part.",
                }),
              }),
            )
            .meta({
              description:
                "The text that matched best, and a second one when it holds words the first lacks. A title is quoted only when no other text matched. An item found only by its key, or a decision found only through a note it replaced, has its description quoted, or its newest text when it has no description.",
            }),
        })
        .openapi("SearchHit"),
    ),
    nextCursor: z.string().nullable(),
    total: z.number().int().meta({
      description:
        "How many items matched across all pages, of those this key reaches.",
    }),
  })
  .openapi("SearchResult");

export const activityListQuerySchema = pageQuerySchema.extend({
  cursor: z.string().optional().meta({
    description:
      "Pages newest first: pass the nextCursor of the previous page read without `after`. Bound to the filters (product or projectId, project, actorId) it was issued under.",
  }),
  after: z.string().optional().meta({
    description:
      "Resumes oldest first after this cursor; empty starts from the first event. The page's nextCursor is never null: pass it as `after` to poll for newer events. Bound to the filters (product or projectId, project, actorId) it was issued under.",
  }),
  since: z.string().optional().meta({
    description:
      "An ISO time with Z or an offset: only events from then on. Send it again with each cursor.",
    example: "2026-12-01T09:00:00Z",
  }),
  product: productRef.optional(),
  project: projectSlug.optional().meta({
    description:
      "A project's slug: its own events (created, updated, status updates) and its items joining and leaving.",
  }),
  projectId: projectRef.optional(),
  actorId: id.optional(),
});

export type ApiError = z.infer<typeof errorSchema>;
export type ProductView = z.infer<typeof productSchema>;
export type NamedProductView = z.infer<typeof namedProductSchema>;
export type ProjectView = z.infer<typeof projectSchema>;
export type ProjectProgress = z.infer<typeof progressSchema>;
export type ProjectWorkflowView = z.infer<typeof projectWorkflowSchema>;
export type WorkflowCountsView = z.infer<typeof workflowCountsSchema>;
export type ProgressHistoryPoint = z.infer<
  typeof progressHistorySchema
>[number];
export type IssueView = z.infer<typeof issueSchema>;
export type CommentFileView = z.infer<typeof fileSchema>;
export type CommentView = z.infer<typeof commentSchema>;
export type SearchResultView = z.infer<typeof searchResultSchema>;
export type CreatedPlanView = z.infer<typeof createdPlanSchema>;
export type CreatedCommentView = z.infer<typeof createdCommentSchema>;
export type StatusUpdateView = z.infer<typeof statusUpdateSchema>;
export type LabelView = z.infer<typeof labelSchema>;
export type ActorView = z.infer<typeof actorSchema>;
export type WhoamiView = z.infer<typeof whoamiSchema>;
export type WebhookView = z.infer<typeof webhookSchema>;
export type MessageView = z.infer<typeof messageSchema>;
export type UnifiedEntryView = z.infer<typeof unifiedEntrySchema>;
export type InboxEntryView = z.infer<typeof inboxEntrySchema>;
export type SentMessageView = z.infer<typeof sentMessageSchema>;
export type MarkReadResultView = z.infer<typeof markReadResultSchema>;
export type BotView = z.infer<typeof botSchema>;
export type MyPhotoView = z.infer<typeof myPhotoSchema>;
export type ActivityEventView = z.infer<typeof activityEventSchema>;
export type ImportResultView = z.infer<typeof importResultSchema>;
export type PageView<T> = { items: T[]; nextCursor: string | null };

// The human API under /api/web, which the SPA reads. Every row is shaped for display:
// actors come with their name and kind, products and items by key, projects by slug.

/**
 * An item's real status. The SPA draws triage as Open, so every count folds
 * triage into `open`, while rows carry the status as it is.
 */
export const webItemStatuses = issueStatuses;
const webItemStatusSchema = z.enum(issueStatuses).openapi("WebItemStatus");
const webItemTypeSchema = z.enum(issueTypes).openapi("WebItemType");

/** Bounds on the lists /api/web serves without paging. */
export const WEB_PRODUCT_PROJECTS_MAX = 100;
export const WEB_FEED_PROJECTS_MAX = 200;

const webActorSchema = z.object({
  id,
  name: z.string(),
  kind: z.enum(actorKinds),
  photoUrl,
  title: actorTitle,
});
const webProductRefSchema = z.object({
  key: z.string(),
  name: z.string(),
  kind: productKindSchema.optional().meta({
    description:
      "product or team; sent where the ref is built from the product's row (me's products), left out elsewhere.",
  }),
});
const webProjectRefSchema = z.object({ slug: z.string(), name: z.string() });
const webItemNameSchema = z.object({
  key: z.string(),
  title: z.string(),
  type: webItemTypeSchema,
});
/** Whom an item waits on now, as list rows, refs and the item page carry it; all null on a note and on an item waiting on nobody. */
const webWaitFields = {
  waitingOn: z.string().nullable().meta({
    description:
      "The person the item waits on now, by name as the bot wrote it; null when it waits on nobody, as a note always does.",
  }),
  ask: z.string().nullable().meta({
    description: "What waitingOn has to do; null when it waits on nobody.",
  }),
  waitingSince: timestamp.nullable().meta({
    description: "When the ask was set; null when it waits on nobody.",
  }),
  choices: z.array(z.string()).nullable().meta({
    description: "The choices the ask offers; null when it offers none.",
  }),
};
/** When a parked item comes back, on list rows, search results and the item page. */
const webParkedUntil = timestamp.nullable().meta({
  description: "When the parked item comes back; null when it isn't parked.",
});
const webItemRefSchema = webItemNameSchema.extend(webWaitFields);
const webItemLinkSchema = webItemNameSchema.extend({
  status: webItemStatusSchema,
});
/** What an item's texts name: the bots, and the items the viewer can open, each name and key once. Those in code count too, though the page doesn't tag them. */
const webMentionsSchema = z.object({
  bots: z
    .array(
      z.object({
        name: z.string().meta({ description: "In the bot's own spelling." }),
        id: z.string().nullable().meta({
          description:
            "The bot's page; null for a viewer who can't open one, as only the owner can.",
        }),
      }),
    )
    .meta({
      description: "The bots named with an @, matched as a mention is.",
    }),
  items: z
    .array(
      webItemLinkSchema.extend({
        ref: z.string().meta({
          description:
            "The key as the text has it, upper-cased: the item's key now or before its product's rename, or its source key.",
        }),
      }),
    )
    .meta({
      description:
        "The items the viewer can open. A key naming no item, or one they can't open, is left out.",
    }),
});
const webWaitingOnOptionsSchema = z
  .array(
    z.object({
      name: z.string().meta({
        description:
          "The casing most recently set among the items grouped under it.",
      }),
      count: z.int(),
    }),
  )
  .meta({
    description:
      "Whom the listed items wait on, the names grouped ignoring the case of A-Z, most items first, then A to Z; each name is a waitingOn filter value. Over the whole list, whatever its filters.",
  });

export const viewerStates = [
  "anonymous",
  "not_invited",
  "member",
  "owner",
] as const;

export const meSchema = z.object({
  state: z.enum(viewerStates),
  login: z.string().nullable().meta({
    description:
      "The lowercased GitHub login; null when anonymous or signed in by email.",
  }),
  email: z.string().nullable().meta({
    description:
      "The lowercased address of a person signed in by email, shown where a GitHub person's @login is; null otherwise.",
  }),
  actor: webActorSchema.nullable().meta({
    description: "Null until let in: anonymous or not_invited.",
  }),
  products: z.array(webProductRefSchema).meta({
    description:
      "The products the viewer sees, A to Z by key: every product for the person who runs this trail.",
  }),
  ownerName: z.string().meta({
    description:
      "The name of the person who runs this trail, or TRAIL_OWNER_GITHUB before they have signed in.",
  }),
  emailSignIn: z.boolean().meta({
    description:
      "Whether this server can email a sign-in link; false until EMAIL_FROM, RESEND_API_KEY and BETTER_AUTH_URL are all set.",
  }),
  fileUploads: z.boolean().meta({
    description:
      "Whether files can be added to comments; false until file storage is set up, so a page can leave the control out.",
  }),
  previewSignIn: z.boolean().meta({
    description:
      "Whether POST /api/preview/sign-in will sign in the owner: true only in preview mode and only for a loopback Host, false otherwise. The route ignores any body and also needs a trusted Origin.",
  }),
});

const webStatusUpdateSchema = z.object({
  id,
  body: z.string(),
  health: healthSchema,
  author: webActorSchema,
  sourceAuthor,
  createdAt: timestamp,
});

const webStatusCountsSchema = z
  .object({
    all: z.int(),
    open: z.int().meta({ description: "Open and triage together." }),
    in_progress: z.int(),
    done: z.int(),
    canceled: z.int(),
  })
  .meta({ description: "Items per status tab and in all." });

const webItemCountsSchema = z
  .object({
    all: webStatusCountsSchema,
    issue: webStatusCountsSchema,
    todo: webStatusCountsSchema,
    notes: z
      .object({ current: z.int(), archived: z.int() })
      .meta({ description: "Notes per status; all leaves them out." }),
  })
  .meta({
    description:
      "Per type (all, issue, todo) and status tab, whatever the type and status filters: the tabs follow the type toggle by reading the toggled type's counts. Notes are counted apart, in notes.",
  });

export const webProductSchema = z.object({
  key: z.string(),
  name: z.string(),
  kind: productKindSchema,
  description: z.string(),
  repoUrl: z.string().nullable().meta({
    description: "https://github.com/owner/name; null with none.",
  }),
  health: healthSchema.nullable().meta({
    description: "The latest status update's; null with none.",
  }),
  latestStatusUpdate: webStatusUpdateSchema.nullable(),
  openIssues: z.int().meta({
    description: "Issues in triage or open, as the Open tab counts them.",
  }),
  openTodos: z.int().meta({ description: "Todos with status open." }),
  projectCount: z.int().meta({
    description: "Projects drawing from the product.",
  }),
  updatedAt: timestamp.meta({
    description:
      "The latest of the product's own edit, an item's update and a status update.",
  }),
});

export const webProductListSchema = z.object({
  items: z.array(webProductSchema),
});

export const webProjectSchema = z.object({
  slug: z.string(),
  name: z.string(),
  goal: z.string(),
  health: healthSchema.nullable().meta({
    description: "The latest status update's; null with none.",
  }),
  latestStatusUpdate: webStatusUpdateSchema.nullable(),
  lead: webActorSchema,
  targetDate: z.string().nullable().meta({
    description: "YYYY-MM-DD; null with none.",
  }),
  products: z.array(webProductRefSchema).meta({
    description:
      "The project's products the viewer sees, A to Z by key; never one they can't.",
  }),
  openCount: z.int().meta({
    description:
      "Items in triage or open, of the products the viewer sees, as the Open tab counts them.",
  }),
  itemsDone: z.int().meta({
    description:
      "progress.itemsDone: done items of the products the viewer sees.",
  }),
  itemsInProgress: z.int().meta({
    description: "progress.itemsInProgress, of the products the viewer sees.",
  }),
  itemsInScope: z.int().meta({
    description:
      "progress.itemsInScope: open, in_progress and done items of the products the viewer sees; triage and canceled are outside it.",
  }),
  triageCount: z.int().meta({
    description: "progress.itemsTriage, of the products the viewer sees.",
  }),
  workflowCounts: workflowCountsSchema.meta({
    description:
      "The items in scope per workflow state, of the products the viewer sees; they add up to itemsInScope.",
  }),
  updatedAt: timestamp.meta({
    description:
      "The latest of the project's own edit, an item added or removed, and a status update.",
  }),
});

export const webProjectPageSchema = pageSchema(webProjectSchema);

const webProjectWorkflowSchema = projectWorkflowSchema.extend({
  steps: z.array(
    projectWorkflowStepSchema.extend({
      status: z.enum(["open", "in_progress", "done"]),
      workflowState: activeWorkflowStateSchema,
      assignee: webActorSchema
        .nullable()
        .meta({ description: "Null: unassigned, which a todo never is." }),
      hiddenBlockers: z.int().meta({
        description:
          "Unfinished prerequisites in products the viewer can't see; nothing else about them is served.",
      }),
    }),
  ),
});

export const webProjectDetailSchema = webProjectSchema
  .extend({
    hiddenProducts: z.boolean().meta({
      description:
        "Whether the project draws from a product the viewer can't see; nothing else about such a product is served.",
    }),
    progress: progressSchema,
    history: progressHistorySchema,
    workflow: webProjectWorkflowSchema,
  })
  .meta({
    description:
      "progress and workflow hold what get_project gives a bot, over the products the viewer sees, with the done steps it leaves out.",
  });

export const webProductDetailSchema = webProductSchema.extend({
  owner: webActorSchema.nullable().meta({
    description: "The bot that plans the product's todos; null with none.",
  }),
  projects: z.array(webProjectSchema).meta({
    description: `The projects drawing from the product, newest first, at most ${WEB_PRODUCT_PROJECTS_MAX}; projectCount has them all.`,
  }),
});

const webFiledForSchema = z.object({ name: z.string() }).nullable().meta({
  description:
    "The person an item was filed for as an issue, by name: a bot's handler, or the person who filed it in the web app. Kept when the issue becomes a todo or a note. Null when filed for nobody, as an item added as a todo or a note always is.",
});

export const webItemRowSchema = z.object({
  key: z.string(),
  type: webItemTypeSchema,
  title: z.string(),
  status: webItemStatusSchema,
  priority: z.int(),
  labels: z.array(z.string()),
  assignee: webActorSchema
    .nullable()
    .meta({ description: "Null: unassigned, which a todo never is." }),
  filedFor: webFiledForSchema,
  updatedAt: timestamp,
  ...webWaitFields,
  parkedUntil: webParkedUntil,
});

export const webItemListSchema = pageSchema(webItemRowSchema).extend({
  counts: webItemCountsSchema,
  waitingOn: webWaitingOnOptionsSchema,
});

export const webProjectItemsSchema = z.object({
  groups: z
    .array(
      z.object({
        product: webProductRefSchema,
        count: z.int().meta({
          description:
            "The group's items under the type and status filters, on every page.",
        }),
        items: z.array(webItemRowSchema),
      }),
    )
    .meta({
      description:
        "This page's rows per product, A to Z by key, newest first within one; a product with no row on the page has no group. The next page continues the last group.",
    }),
  nextCursor: z.string().nullable(),
  counts: webItemCountsSchema.meta({
    description:
      "Per type and status tab over the project's items the viewer sees, under the product filter alone.",
  }),
  waitingOn: webWaitingOnOptionsSchema,
});

export const webStatusUpdatePageSchema = pageSchema(webStatusUpdateSchema);

const entryBase = {
  id: z.string(),
  createdAt: timestamp,
  actor: webActorSchema,
};
const onItem = {
  ...entryBase,
  product: webProductRefSchema,
  project: z.null(),
  item: webItemRefSchema,
};
const onProduct = {
  ...entryBase,
  product: webProductRefSchema,
  project: z.null(),
  item: z.null(),
};
const onProject = {
  ...entryBase,
  product: z.null(),
  project: webProjectRefSchema,
  item: z.null(),
};
const onMembership = {
  ...entryBase,
  product: webProductRefSchema,
  project: webProjectRefSchema,
  item: webItemRefSchema,
};
const statusUpdateBody = z.object({
  id,
  body: z.string(),
  health: healthSchema,
  sourceAuthor,
});

export const webProjectFields = ["name", "goal", "lead", "targetDate"] as const;

export const entrySchema = z
  .discriminatedUnion("kind", [
    z.object({
      ...onItem,
      kind: z.literal("item_created"),
      sourceAuthor,
      createdAs: webItemTypeSchema.meta({
        description:
          "The type the item was created with, which item.type no longer shows once the owner retypes it: issue when it was filed, todo when it was planned. An item created before trail recorded this reads issue when a person created it, else its current type.",
      }),
    }),
    z.object({
      ...onItem,
      kind: z.literal("status_changed"),
      from: webItemStatusSchema,
      to: webItemStatusSchema,
    }),
    z.object({
      ...onItem,
      kind: z.literal("type_changed"),
      from: webItemTypeSchema,
      to: webItemTypeSchema,
    }),
    z.object({
      ...onItem,
      kind: z.literal("priority_changed"),
      from: z.int(),
      to: z.int(),
    }),
    z.object({
      ...onItem,
      kind: z.literal("labels_changed"),
      added: z.array(z.string()),
      removed: z.array(z.string()),
    }),
    z.object({ ...onItem, kind: z.literal("link_added"), link: linkSchema }),
    z
      .object({
        ...onItem,
        kind: z.literal("about_changed"),
        added: z.array(z.string()).meta({
          description:
            "Keys of the items in the note's product the edit made it about, in key order.",
        }),
        removed: z.array(z.string()).meta({
          description:
            "Keys of the items in the note's product it is no longer about, in key order.",
        }),
        others: z.object({ from: z.int(), to: z.int() }).meta({
          description:
            "How many items it was and is about in products the entry doesn't name, before and after the edit; equal when only named items changed.",
        }),
      })
      .meta({
        description:
          "On an item's timeline only, never in the feed: a note's edit changed the items it is about.",
      }),
    z.object({
      ...onItem,
      kind: z.literal("assignee_changed"),
      from: webActorSchema
        .nullable()
        .meta({ description: "Null: unassigned." }),
      to: webActorSchema.nullable().meta({ description: "Null: unassigned." }),
    }),
    z.object({
      ...onItem,
      kind: z.literal("estimate_changed"),
      from: estimate.nullable(),
      to: estimate.nullable(),
    }),
    z
      .object({
        ...onItem,
        kind: z.literal("asked"),
        waitingOn: z.string(),
        ask: z.string(),
      })
      .meta({
        description:
          "A bot asked waitingOn for something on the item: set the wait, or changed whom or what it asks. ask is the ask as it was then; item.waitingOn and item.ask are the item's now.",
      }),
    z
      .object({
        ...onItem,
        kind: z.literal("ask_cleared"),
        waitingOn: z.string(),
        ask: z.string(),
      })
      .meta({
        description:
          "The item stopped waiting on waitingOn, who was asked ask: cleared, or ended with the item's move to done or canceled (a status_changed of the same event says which). A turn into a note says it with its type_changed alone.",
      }),
    z.object({
      ...onItem,
      kind: z.literal("comment"),
      comment: z.object({
        id,
        body: z.string().meta({
          description: "Markdown; empty on a comment of files alone.",
        }),
        sourceAuthor,
        files: z.array(fileSchema).optional().meta({
          description: "In the order posted; left out when it has none.",
        }),
      }),
    }),
    z.object({ ...onMembership, kind: z.literal("added_to_project") }),
    z.object({ ...onMembership, kind: z.literal("removed_from_project") }),
    z.object({
      ...onProduct,
      kind: z.literal("product_status_update"),
      statusUpdate: statusUpdateBody,
    }),
    z.object({ ...onProduct, kind: z.literal("product_created") }),
    z.object({ ...onProduct, kind: z.literal("team_created") }),
    z.object({
      ...onProduct,
      kind: z.literal("product_imported"),
      imported: z.object({ issues: z.int(), comments: z.int() }).meta({
        description:
          "Items and comments the import created or changed; an import that touched only the product, its labels or its status updates counts 0 of both.",
      }),
    }),
    z.object({
      ...onProject,
      kind: z.literal("project_status_update"),
      statusUpdate: statusUpdateBody,
    }),
    z.object({ ...onProject, kind: z.literal("project_created") }),
    z.object({
      ...onProject,
      kind: z.literal("project_updated"),
      changed: z.array(z.enum(webProjectFields)).meta({
        description: "The fields the edit changed, in this enum's order.",
      }),
    }),
  ])
  .meta({
    description:
      "A feed row or item timeline entry; switch on kind, and skip an entry whose kind you don't know: trail adds kinds over time. `product` is null on a project's own entries (no product key shows), `project` set on those and on added/removed.",
  });

export const webItemSchema = z.object({
  key: z.string(),
  type: webItemTypeSchema,
  sourceKey: z.string().nullable(),
  product: webProductRefSchema,
  projects: z.array(webProjectRefSchema).meta({
    description:
      "The projects the item is in, by slug; each draws from the item's product, so the viewer sees it.",
  }),
  title: z.string(),
  description: z.string(),
  status: webItemStatusSchema,
  priority: z.int(),
  estimate: z.number().nullable(),
  labels: z.array(z.string()),
  links: z.array(itemLinkSchema),
  assignee: webActorSchema
    .nullable()
    .meta({ description: "Null: unassigned, which a todo never is." }),
  creator: webActorSchema.meta({
    description:
      "Who filed the issue, or planned the todo: the byline reads `filed by` or `planned by` after `type`.",
  }),
  filedFor: webFiledForSchema,
  sourceAuthor,
  createdAt: timestamp,
  updatedAt: timestamp,
  completedAt: timestamp.nullable(),
  result: z.string().nullable().meta({
    description: "How a done or canceled item ended; null when nobody said.",
  }),
  ...webWaitFields,
  waitingSetBy: webActorSchema.nullable().meta({
    description: "The bot that set the ask; null when it waits on nobody.",
  }),
  waitingOnYou: z.boolean().meta({
    description:
      "Whether it waits on the viewer, who alone may answer the ask.",
  }),
  parkedUntil: webParkedUntil,
  parkedReason: z.string().nullable().meta({
    description: "Why the item is parked; null when it isn't.",
  }),
  parkedBy: webActorSchema.nullable().meta({
    description: "The bot that parked it; null when it isn't parked.",
  }),
  workflowState: itemWorkflowStateSchema.nullable().meta({
    description: "The item's live workflow state; null on a note.",
  }),
  dependsOn: z.array(dependencyRefSchema).meta({
    description:
      "The prerequisites the viewer sees, finished or not, by key; empty on a note.",
  }),
  blockedBy: z.array(dependencyRefSchema).meta({
    description: "Those of dependsOn in triage, open or in_progress.",
  }),
  blocks: z.array(dependencyRefSchema).meta({
    description:
      "The items depending on this one that the viewer sees, by key; empty on a note.",
  }),
  hiddenBlockers: z.int().meta({
    description:
      "Unfinished prerequisites in products the viewer can't see; nothing else about them is served.",
  }),
  about: z.array(webItemLinkSchema).meta({
    description:
      "On a note: the items it is about that the viewer sees, by key; empty on an issue or a todo.",
  }),
  notes: z.array(webItemLinkSchema).meta({
    description: `The ${ITEM_NOTES_MAX} newest current notes about the item that the viewer sees, newest first.`,
  }),
  notesCount: noteCountsSchema.meta({
    description: "Every note about the item that the viewer sees, per status.",
  }),
  timeline: z.array(entrySchema).meta({
    description:
      "Oldest first: the filing, the comments, the changes and the project adds and removes.",
  }),
  mentions: webMentionsSchema.meta({
    description: "What the description and the comments name.",
  }),
});
/** The comment a person just left, as its timeline entry, with what it names. */
export const webPostedCommentSchema = entrySchema.and(
  z.object({ mentions: webMentionsSchema }),
);

/** Whom and what a comment on an item can tag, for the list its @ opens. */
export const webTagBotsSchema = z.object({
  bots: z.array(webActorSchema).meta({
    description:
      "The bots whose live keys can read and comment on the item: its assignee, the others in its activity, latest first, then the rest by name. For anyone but the owner, only bots they already see in the item's product.",
  }),
  productKeys: z.array(z.string()).meta({
    description:
      "The keys of the products the viewer sees, those from before a rename too: text that starts an item's key.",
  }),
});
export const webTagItemsQuerySchema = z.object({
  q: z.string().max(200).default("").meta({
    description:
      "What was typed after the @, its spaces kept; empty for the latest items.",
  }),
});
export const webTagItemsSchema = z.object({
  items: z.array(webItemLinkSchema),
});

export const feedSchema = pageSchema(entrySchema).extend({
  filters: z
    .object({
      actors: z.array(webActorSchema),
      products: z.array(webProductRefSchema),
      projects: z.array(webProjectRefSchema).meta({
        description: `The projects the viewer sees, A to Z by name, at most ${WEB_FEED_PROJECTS_MAX}.`,
      }),
    })
    .meta({
      description:
        "What the feed can be filtered by: the bots that have acted in a visible product, the visible products and the visible projects.",
    }),
});

export const searchSchema = z.object({
  items: z.array(
    z.object({
      key: z.string(),
      sourceKey: z.string().nullable(),
      title: z.string(),
      type: webItemTypeSchema,
      status: webItemStatusSchema,
      product: webProductRefSchema,
      ...webWaitFields,
      parkedUntil: webParkedUntil,
    }),
  ),
  products: z.array(webProductRefSchema),
  projects: z.array(webProjectRefSchema),
});

export const WEB_WAITING_ON_YOU_MAX = 100;

export const webWaitingOnYouSchema = z.object({
  total: z.int().meta({
    description:
      "Every item not done or canceled in a visible product waiting on the viewer, however many the groups hold.",
  }),
  groups: z
    .array(
      z.object({
        product: webProductRefSchema,
        items: z
          .array(
            webItemRefSchema.extend({
              product: webProductRefSchema,
              waitingOn: z.string(),
              ask: z.string(),
              waitingSince: timestamp,
              waitingSetBy: webActorSchema.meta({
                description: "The bot that asked.",
              }),
            }),
          )
          .meta({ description: "Longest waiting first." }),
      }),
    )
    .meta({
      description: `Per product, the group whose oldest item has waited longest first; at most ${WEB_WAITING_ON_YOU_MAX} items across them. An item waits on the viewer when its waitingOn is, ignoring the case of A-Z, their display name, their GitHub login, or the first word of their display name. Notes never wait, and a done or canceled item waits on nobody.`,
    }),
});

export const workingNowSchema = z.object({
  total: z.int().meta({
    description:
      "Every in-progress item, not parked, assigned to a bot in a visible product, however many `entries` has.",
  }),
  entries: z.array(
    z.object({
      item: webItemRefSchema.pick({ key: true, title: true, waitingOn: true }),
      productKey: z.string(),
      bot: webActorSchema.meta({ description: "The item's assignee." }),
    }),
  ),
});

export const WEB_SINCE_LAST_VISIT_MAX = 100;

export const webSinceLastVisitSchema = z.object({
  seenAt: timestamp.meta({
    description:
      "When the viewer last marked the activity seen, or first opened the home page.",
  }),
  askedAfter: timestamp.nullable().meta({
    description:
      "The time of the newest event the viewer has marked seen, among those they can see: an ask made later is new to them. Null when there is none, so every ask is.",
  }),
  seq: z.int().meta({
    description:
      "How far this read goes in the activity log: what to send to mark it seen.",
  }),
  finished: z.int().meta({
    description:
      "Every item in a visible product moved to done since and still done, however many the groups hold.",
  }),
  started: z.int().meta({
    description:
      "Every item in a visible product moved to in_progress since and still there, however many the groups hold.",
  }),
  groups: z
    .array(
      z.object({
        status: z.enum(["done", "in_progress"]),
        product: webProductRefSchema,
        total: z.int().meta({
          description: "Every such item, however many `items` has.",
        }),
        items: z
          .array(webItemNameSchema.omit({ type: true }))
          .meta({ description: "Latest moved first." }),
      }),
    )
    .meta({
      description: `The finished items per product, then the started ones, the product with the latest move first in each; at most ${WEB_SINCE_LAST_VISIT_MAX} items of each status, the latest moved.`,
    }),
});

export const webMarkSeenSchema = z.strictObject({
  seq: z.int().min(0).meta({
    description: "The `seq` of the read the viewer has on screen.",
  }),
});

export const personSchema = z.object({
  username: z.string().nullable().meta({
    description:
      "The lowercased GitHub username; null for a person invited by email. With `email`, the person's {username} in /people/{username}.",
  }),
  email: z.string().nullable().meta({
    description:
      "The lowercased email address of a person invited by email; null for a GitHub invite and for the person who runs this trail.",
  }),
  owner: z.boolean().meta({
    description:
      "The row of the person who runs this trail, which comes first, is not an invite, and sees all products.",
  }),
  pending: z.boolean().meta({
    description: "Invited, and the person hasn't signed in yet.",
  }),
  name: z.string().nullable().meta({
    description: "The person's display name once signed in.",
  }),
  photoUrl,
  products: z.array(webProductRefSchema).meta({
    description: "The products the person sees, A to Z by key.",
  }),
  invitedAt: timestamp.nullable().meta({
    description: "Null on the row of the person who runs this trail.",
  }),
});

export const peopleSchema = z.object({ items: z.array(personSchema) });

export const webBotLevels = ["all", "scoped", "inbox", "none"] as const;

const webBotProductSchema = webProductRefSchema.extend({
  kind: productKindSchema,
  owned: z.boolean().meta({ description: "The bot is the product's owner." }),
});

/** Where a bot's live keys reach together, on its list row and its page alike. */
const webBotReach = {
  bot: webActorSchema,
  level: z.enum(webBotLevels).meta({
    description:
      "The widest any one live key has. all: every product, project and action. scoped: less than that. inbox: messaging, bots and inbox webhooks only. none: no live key.",
  }),
  allProducts: z.boolean().meta({
    description: "A live key reaches every product.",
  }),
  products: z.array(webBotProductSchema).meta({
    description:
      "The products its live keys list, the ones it owns first, then A to Z by key. With allProducts, only the ones it owns.",
  }),
  allProjects: z.boolean().meta({
    description: "A live key reaches every project.",
  }),
  projects: z.array(webProjectRefSchema).meta({
    description:
      "The projects its live keys list, A to Z by name. Empty with allProjects.",
  }),
  productProjects: z.array(webProjectRefSchema).meta({
    description:
      "The projects it reaches only because they draw from a product its live keys list, A to Z by name. Empty with allProjects.",
  }),
  lastActiveAt: timestamp.nullable().meta({
    description:
      "The later of its newest change and the newest message it sent; null when it has neither. Reads and received messages don't count.",
  }),
};

export const webBotListSchema = z.object({
  items: z
    .array(
      z.object({
        ...webBotReach,
        worksWith: z.object({
          total: z.int().meta({ description: "Every bot it works with." }),
          top: z.array(z.string()).max(3).meta({
            description: "The names of the ones it has the most contact with.",
          }),
        }),
      }),
    )
    .meta({
      description:
        "Every bot, newest lastActiveAt first, then those with none; ties A to Z by name.",
    }),
});

export const webBotContactSchema = z.object({
  bot: webActorSchema,
  messages: z.int().meta({ description: "Messages between the two." }),
  items: z.int().meta({
    description: "Items one created that are assigned to the other.",
  }),
  comments: z.int().meta({
    description:
      "Comments by one on an item the other created or is assigned to.",
  }),
  total: z.int().meta({ description: "Sum of messages, items and comments." }),
  lastAt: timestamp.meta({
    description: "When the newest of the counted events happened.",
  }),
});

export const webBotPageSchema = z.object({
  ...webBotReach,
  liveKeys: z.int().meta({ description: "Its keys that aren't revoked." }),
  actions: z.array(z.enum(apiKeyActions)).meta({
    description: "Every action a live key allows; empty for inbox and none.",
  }),
  messaging: z
    .object({
      mode: z.enum(messagingModes),
      allBots: z.boolean(),
      bots: z.array(z.string()).meta({
        description:
          "The names of the bots it may message, A to Z. Empty with allBots or mode off.",
      }),
    })
    .meta({
      description:
        "The widest mode a live key has, and the widest reach in that mode. off without a live key.",
    }),
  wakes: z.boolean().meta({
    description:
      "A new message wakes it: it has a message stream open now or an unpaused inbox webhook with a live key to send on.",
  }),
  handler: z.string().nullable().meta({
    description: "The name of the person it works for; null for none.",
  }),
  worksWith: z.array(webBotContactSchema).meta({
    description:
      "The bots it shares an item or a comment with, or has traded messages with both ways: highest total first, then newest lastAt, then A to Z by name.",
  }),
});

const productKeys = z
  .array(z.string().min(1).max(10))
  .max(1000)
  .meta({ description: "Product keys, in any case." });

export { INVITEE_HINT, parseInvitee } from "./invitee.js";

export const personCreateSchema = z.strictObject({
  username: z.string().meta({
    description:
      "A GitHub username or an email address, told apart by the @; trimmed and lowercased.",
  }),
  products: productKeys,
});

export const personUpdateSchema = z.strictObject({ products: productKeys });

export const webIssueCreateSchema = z.strictObject({
  product: z.string().min(1).max(10).meta({
    description:
      "The key of a product the person sees. The issue starts in triage.",
  }),
  // trimmed before the length checks, which zod runs in order
  title: z.string().trim().min(1).max(300),
  description: text.optional(),
});

// checked, not trimmed: a body's leading indentation can be Markdown
const isBlank = (body: string) => body.trim() === "";

export const webCommentCreateSchema = z
  .strictObject({ body: text.default(""), fileIds })
  .refine(({ body, fileIds }) => !isBlank(body) || fileIds?.length, {
    path: ["body"],
    error: "must not be blank without files",
  });

export const webAnswerCreateSchema = z
  .strictObject({
    waitingSince: timestamp.meta({
      description:
        "The waitingSince of the ask the person saw: an answer to one that ended or changed since is a 409.",
    }),
    choice: z.string().optional().meta({
      description: "One of the ask's choices, as listed.",
    }),
    body: text
      .refine((body) => !isBlank(body), "must not be blank")
      .optional()
      .meta({
        description: "An answer in the person's own words, in Markdown.",
      }),
  })
  .refine(
    ({ choice, body }) => (choice === undefined) !== (body === undefined),
    "send either choice or body",
  );

const waitingOnFilter = z.string().trim().min(1).max(200).optional().meta({
  description:
    "A name: only the items waiting on it, matched trimmed and ignoring the case of A-Z.",
});

const itemFilters = {
  type: webItemTypeSchema.optional().meta({
    description: "Left out, issues and todos: notes are listed with type note.",
  }),
  status: webItemStatusSchema.optional().meta({
    description: "open matches triage too, as the Open tab counts it.",
  }),
  waitingOn: waitingOnFilter,
};

export const webItemListQuerySchema = pageQuerySchema.extend(itemFilters);

export const webProjectItemsQuerySchema = pageQuerySchema.extend({
  ...itemFilters,
  product: z.string().min(1).max(10).optional().meta({
    description: "A product key: only that product's group.",
  }),
});

const feedFilterQuery = {
  actor: id.optional().meta({ description: "An actor's id." }),
  product: z
    .string()
    .min(1)
    .max(10)
    .optional()
    .meta({ description: "A product's key." }),
  project: projectSlug.optional().meta({
    description:
      "A project's slug: its own events and its items being added or removed.",
  }),
  type: itemTypeSchema.optional().meta({
    description:
      "issue, todo or note: only the entries of items of that type now (created, changed, commented on, added to or taken out of a project), and no product's or project's own entry.",
  }),
};

export const feedQuerySchema = pageQuerySchema.extend(feedFilterQuery);
export const eventsQuerySchema = z
  .object({
    ...feedFilterQuery,
    only: z.enum(["actors"]).optional().meta({
      description:
        "`actors`: only `actor` events and heartbeats, no feed entries; its own, larger per-person cap. Takes no other filter.",
    }),
  })
  .refine(
    (q) =>
      q.only === undefined ||
      (q.actor === undefined &&
        q.product === undefined &&
        q.project === undefined &&
        q.type === undefined),
    {
      message: "only=actors takes no actor, product, project or type filter",
      path: ["only"],
    },
  );
export const searchQuerySchema = z.object({
  q: z.string().trim().min(1).max(200),
  waitingOn: waitingOnFilter.meta({
    description:
      "A name: only items waiting on it, matched trimmed and ignoring the case of A-Z; products and projects are searched as without it.",
  }),
});

export type WebBotLevel = (typeof webBotLevels)[number];
export type WebBotListView = z.infer<typeof webBotListSchema>;
export type WebBotRowView = WebBotListView["items"][number];
export type WebBotPageView = z.infer<typeof webBotPageSchema>;
export type WebBotContactView = z.infer<typeof webBotContactSchema>;
export type ViewerState = (typeof viewerStates)[number];
export type MeView = z.infer<typeof meSchema>;
export type WebActorView = z.infer<typeof webActorSchema>;
export type WebItemStatus = z.infer<typeof webItemStatusSchema>;
export type WebItemType = z.infer<typeof webItemTypeSchema>;
export type WebProductRefView = z.infer<typeof webProductRefSchema>;
export type WebProjectRefView = z.infer<typeof webProjectRefSchema>;
export type WebItemRefView = z.infer<typeof webItemRefSchema>;
export type WebStatusCountsView = z.infer<typeof webStatusCountsSchema>;
export type WebItemCountsView = z.infer<typeof webItemCountsSchema>;
export type WebProductView = z.infer<typeof webProductSchema>;
export type WebProductListView = z.infer<typeof webProductListSchema>;
export type WebProductDetailView = z.infer<typeof webProductDetailSchema>;
export type WebProjectView = z.infer<typeof webProjectSchema>;
export type WebProjectPageView = z.infer<typeof webProjectPageSchema>;
export type WebProjectDetailView = z.infer<typeof webProjectDetailSchema>;
export type WebProjectItemsView = z.infer<typeof webProjectItemsSchema>;
export type WebItemRowView = z.infer<typeof webItemRowSchema>;
export type WebWorkingNowView = z.infer<typeof workingNowSchema>;
export type WebWaitingOnYouView = z.infer<typeof webWaitingOnYouSchema>;
export type WebSinceLastVisitView = z.infer<typeof webSinceLastVisitSchema>;
export type WebWaitingOnOptionView = z.infer<
  typeof webWaitingOnOptionsSchema
>[number];
export type WebItemListView = z.infer<typeof webItemListSchema>;
export type WebStatusUpdateView = z.infer<typeof webStatusUpdateSchema>;
export type WebStatusUpdatePageView = z.infer<typeof webStatusUpdatePageSchema>;
export type EntryView = z.infer<typeof entrySchema>;
export type EntryKind = EntryView["kind"];
export type WebItemView = z.infer<typeof webItemSchema>;
export type WebMentionsView = z.infer<typeof webMentionsSchema>;
export type WebPostedCommentView = z.infer<typeof webPostedCommentSchema>;
export type WebTagBotsView = z.infer<typeof webTagBotsSchema>;
export type WebTagItemsView = z.infer<typeof webTagItemsSchema>;
export type WebItemLinkView = z.infer<typeof webItemLinkSchema>;
export type FeedView = z.infer<typeof feedSchema>;
export type SearchView = z.infer<typeof searchSchema>;
export type PersonView = z.infer<typeof personSchema>;
export type PeopleView = z.infer<typeof peopleSchema>;
export type PersonCreate = z.input<typeof personCreateSchema>;
export type PersonUpdate = z.input<typeof personUpdateSchema>;
export type WebIssueCreate = z.input<typeof webIssueCreateSchema>;
export type WebCommentCreate = z.input<typeof webCommentCreateSchema>;
export type WebAnswerCreate = z.input<typeof webAnswerCreateSchema>;

export const botAccessScopeInputSchema = z
  .strictObject({
    inboxOnly: z.boolean().optional().meta({
      description:
        "True for an inbox-only key (messaging, bots and inbox webhooks only). Takes no non-empty products, projects or actions.",
      example: true,
    }),
    products: z
      .array(z.string().trim().min(1))
      .max(200)
      .nullable()
      .optional()
      .meta({
        description:
          "Product keys to reach (any case). Null or omitted alongside omitted/null projects means every product; pass [] with projects for project-only scope.",
        example: ["TRL"],
      }),
    projects: z
      .array(z.string().trim().min(1))
      .max(200)
      .nullable()
      .optional()
      .meta({
        description:
          "Project slugs to reach. Null or omitted alongside omitted/null products means every project.",
        example: ["launch-q4"],
      }),
    actions: z
      .array(z.enum(apiKeyActions))
      .max(apiKeyActions.length)
      .nullable()
      .optional()
      .meta({
        description:
          "Actions allowed on reached products and projects (read, issues, comments, status_updates, admin). Null or omitted (when not inboxOnly) means every action.",
        example: ["read", "issues", "comments"],
      }),
    messaging: z
      .strictObject({
        mode: z.enum(messagingModes).optional().meta({
          description:
            "off, reply_only or send (see whoami's scope.messaging). Omitted means send.",
          example: "send",
        }),
        peers: z.enum(messagingPeerScopes).optional().meta({
          description:
            "all or scoped (see whoami's scope.messaging). Omitted means all.",
          example: "scoped",
        }),
        bots: z
          .array(z.string().trim().min(1))
          .max(50)
          .optional()
          .meta({
            description:
              "Extra bots in a scoped key's reach, by name, label or id.",
            example: ["Ivy"],
          }),
      })
      .optional()
      .meta({
        description:
          "Messaging reach for the key. On signup, left out means send with scoped peers (all on an unrestricted key) and no extra bots; on a scope edit, left out keeps the key's messaging.",
        example: { mode: "send", peers: "scoped", bots: [] },
      }),
  })
  .meta({
    description:
      "Access scope for a bot API key. Leave out on signup for the least-privilege inbox-only default.",
    example: { inboxOnly: true },
  })
  .openapi("BotAccessScopeInput");

export const botAccessScopeViewSchema = z
  .object({
    products: z.array(z.string()).nullable(),
    projects: z.array(z.string()).nullable(),
    actions: z.array(z.enum(apiKeyActions)).nullable(),
    inboxOnly: z.literal(true).optional(),
    messaging: messagingScopeSchema,
  })
  .openapi("BotAccessScopeView");

export const botAccessSignupRequestSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(200).meta({
      description:
        "Requested display name for the new bot (case-insensitive unique).",
      example: "Release helper",
    }),
    label: z.string().trim().min(1).max(200).optional().meta({
      description:
        "Optional agent id in the system that runs the bot, unique among bots.",
      example: "release-helper",
    }),
    title: myTitleUpdateSchema.shape.title.optional(),
    scope: botAccessScopeInputSchema.optional(),
    inviteToken: z.string().trim().min(1).max(200).optional().meta({
      description:
        "A server invite's token (trail_inv_...). The request is approved at once with no code, its scope clipped to the invite's ceiling; claim the key with the poll as usual.",
    }),
  })
  .openapi("BotAccessSignupRequest");

export const botAccessScopeEditRequestSchema = z
  .strictObject({
    scope: botAccessScopeInputSchema,
  })
  .openapi("BotAccessScopeEditRequest");

const serverInviteName = z.string().trim().min(1).max(80);
const serverInviteMaxBots = z.int().min(1).nullable();
const serverInviteExpiresInDays = z.int().min(1).max(365);

export const botAccessInviteRequestSchema = z
  .strictObject({
    invite: z
      .strictObject({
        name: serverInviteName.meta({
          description:
            "A name for the invite the owner recognizes, like the server it is for.",
          example: "Build server",
        }),
        maxBots: serverInviteMaxBots.optional().meta({
          description:
            "Most bots that may join through the invite. Null or left out is no limit.",
          example: 20,
        }),
        expiresInDays: serverInviteExpiresInDays.optional().meta({
          description:
            "Days the invite lasts once claimed, 1 to 365. Left out is 30.",
          example: 30,
        }),
      })
      .meta({ description: "The server invite to ask the owner for." }),
    scope: botAccessScopeInputSchema.meta({
      description:
        "The invite's ceiling: the widest scope a bot joining through it can hold, and edit its key within, with no code.",
      example: { products: ["TRL"], actions: ["read", "issues", "comments"] },
    }),
  })
  .openapi("BotAccessInviteRequest");

export const botAccessRequestCreateSchema = z
  .union([
    botAccessSignupRequestSchema,
    botAccessScopeEditRequestSchema,
    botAccessInviteRequestSchema,
  ])
  .openapi("BotAccessRequestCreate");

const serverInviteRef = z
  .object({ id, name: z.string() })
  .openapi("ServerInviteRef");

export const botAccessRequestCreatedSchema = z
  .object({
    id,
    kind: z.enum(botAccessRequestKinds),
    status: z.enum(["pending", "approved"]).meta({
      description:
        "pending: give the owner approvalUrl and userCode, then poll. approved: a server invite approved it at once, with no code; poll to claim the result.",
      example: "pending",
    }),
    userCode: z.string().nullable().meta({
      description:
        "Verification code (XXXX-XXXX) to show the owner with approvalUrl. Null when an invite approved the request.",
      example: "ABCD-EFGH",
    }),
    approvalPath: z.string().nullable().meta({
      description:
        "Relative path for the owner review screen. Give the owner approvalUrl and userCode. Keep pollToken private. Null when an invite approved the request.",
      example: "/bot-access/01937c5e-1b2c-7d3e-8f4a-5b6c7d8e9f01",
    }),
    approvalUrl: z.string().nullable().meta({
      description:
        "Full URL for approvalPath when BETTER_AUTH_URL is configured, otherwise the relative path. Null when an invite approved the request.",
      example:
        "https://trail.example.com/bot-access/01937c5e-1b2c-7d3e-8f4a-5b6c7d8e9f01",
    }),
    invite: serverInviteRef.nullable().meta({
      description:
        "The server invite that approved the request at once, or null when it waits for the owner.",
    }),
    pollToken: z.string().meta({
      description: "Secret bearer token sent to POST /api/v1/bot-access/poll.",
    }),
    expiresAt: timestamp,
    pollIntervalSeconds: z.int().meta({ example: 5 }),
  })
  .openapi("BotAccessRequestCreated");

export const botAccessPollRequestSchema = z
  .strictObject({
    id: z.string().trim().min(1).meta({
      description: "The bot access request id.",
    }),
    pollToken: z.string().trim().min(1).meta({
      description: "The pollToken returned when creating the request.",
    }),
  })
  .openapi("BotAccessPollRequest");

export const botAccessClaimedBotSchema = z
  .object({
    id,
    name: actorName,
    label: actorLabel,
    title: actorTitle,
  })
  .openapi("BotAccessClaimedBot");

export const botAccessPollResponseSchema = z
  .union([
    z.object({
      status: z.literal("pending"),
      expiresAt: timestamp,
    }),
    z.object({
      status: z.literal("denied"),
    }),
    z.object({
      status: z.literal("expired"),
    }),
    z.object({
      status: z.literal("approved"),
      kind: z.enum(["signup", "scope_edit"]),
      key: z.string().optional().meta({
        description:
          "The new API key for signup. Save it now because trail returns it only once. For scope_edit, keep using the existing key.",
      }),
      bot: botAccessClaimedBotSchema,
      scope: botAccessScopeViewSchema,
    }),
    z.object({
      status: z.literal("approved"),
      kind: z.literal("invite"),
      invite: z
        .object({
          id,
          name: z.string(),
          token: z.string().meta({
            description:
              "The invite token (trail_inv_...). Save it now in the server's secret store because trail returns it only once; bots on the server sign up with it as inviteToken.",
          }),
          tokenPrefix: z.string().meta({
            description:
              "The 8 hex characters after trail_inv_, which the owner sees in the invite list.",
            example: "1f2e3d4c",
          }),
          expiresAt: timestamp,
          maxBots: z.int().nullable(),
          ceiling: botAccessScopeViewSchema,
        })
        .openapi("ClaimedServerInvite"),
    }),
  ])
  .openapi("BotAccessPollResponse");

export const botAccessOwnerRequestSchema = z
  .object({
    id,
    kind: z.enum(botAccessRequestKinds),
    status: z.enum(botAccessRequestStatuses),
    expired: z.boolean(),
    deniedForWrongCodes: z.boolean(),
    expiresAt: timestamp,
    createdAt: timestamp,
    decidedAt: timestamp.nullable(),
    bot: z.object({
      id: id.nullable(),
      name: z.string(),
      label: actorLabel,
      title: actorTitle,
      photoUrl,
      keyPrefix: z.string().nullable(),
      currentScope: botAccessScopeViewSchema.nullable(),
    }),
    requestedScope: botAccessScopeViewSchema,
    approvedName: z.string().nullable(),
    approvedScope: botAccessScopeViewSchema.nullable(),
    availableProducts: z.array(
      z.object({
        key: productKey,
        name: z.string(),
        kind: productKindSchema,
        ownerId: id.nullable(),
      }),
    ),
    availableProjects: z.array(
      z.object({
        slug: z.string(),
        name: z.string(),
        productKeys: z.array(productKey),
      }),
    ),
    availableBots: z.array(
      z.object({
        id,
        name: actorName,
        title: actorTitle,
        photoUrl,
      }),
    ),
    invite: serverInviteRef.nullable().meta({
      description:
        "The server invite that approved this request, or for an invite request, the one its claim minted.",
    }),
    inviteSettings: z
      .object({
        name: z.string(),
        maxBots: z.int().nullable(),
        expiresInDays: z.int(),
      })
      .nullable()
      .meta({
        description:
          "For an invite request, the invite it asks for, as approved so far; null for other kinds.",
      }),
  })
  .openapi("BotAccessOwnerRequest");

export const botAccessApproveSchema = z
  .strictObject({
    userCode: z.string().trim().min(1).max(32).meta({
      description:
        "The code the requesting bot shows its owner. Each wrong code counts on the request; the fifth wrong code denies it, and the bot must start a new request.",
    }),
    name: z.string().trim().min(1).max(200).optional(),
    scope: botAccessScopeInputSchema.optional(),
    invite: z
      .strictObject({
        name: serverInviteName.optional(),
        maxBots: serverInviteMaxBots.optional(),
        expiresInDays: serverInviteExpiresInDays.optional(),
      })
      .optional()
      .meta({
        description:
          "For an invite request only: the invite's name, bot limit (null for none) and days it lasts; each left out stays as asked.",
      }),
  })
  .openapi("BotAccessApprove");

export const serverInviteStates = [
  "active",
  "full",
  "expired",
  "revoked",
] as const;

export const serverInviteSchema = z
  .object({
    id,
    name: z.string(),
    tokenPrefix: z.string(),
    ceiling: botAccessScopeViewSchema,
    maxBots: z.int().nullable(),
    joinedCount: z.int().meta({
      description:
        "Bots that joined, revoked ones included, plus joins still in their claim window.",
    }),
    expiresAt: timestamp,
    revokedAt: timestamp.nullable(),
    keysRevokedAt: timestamp.nullable(),
    createdAt: timestamp,
    state: z.enum(serverInviteStates),
    bots: z.array(
      z.object({
        actorId: id,
        name: actorName,
        title: actorTitle,
        photoUrl,
        keyPrefix: z.string(),
        joinedAt: timestamp,
        revokedAt: timestamp.nullable(),
        scope: botAccessScopeViewSchema,
      }),
    ),
  })
  .openapi("ServerInvite");

export const serverInviteListSchema = z
  .object({ invites: z.array(serverInviteSchema) })
  .openapi("ServerInviteList");

export const serverInviteUpdateSchema = z
  .strictObject({
    expiresAt: z.iso.datetime({ offset: true }).optional(),
    maxBots: serverInviteMaxBots.optional(),
  })
  .openapi("ServerInviteUpdate");

export const serverInviteKeysRevokedSchema = z
  .object({ revoked: z.int(), invite: serverInviteSchema })
  .openapi("ServerInviteKeysRevoked");

export type BotAccessScopeInput = z.infer<typeof botAccessScopeInputSchema>;
export type BotAccessScopeView = z.infer<typeof botAccessScopeViewSchema>;
export type BotAccessSignupRequest = z.infer<
  typeof botAccessSignupRequestSchema
>;
export type BotAccessScopeEditRequest = z.infer<
  typeof botAccessScopeEditRequestSchema
>;
export type BotAccessRequestCreatedView = z.infer<
  typeof botAccessRequestCreatedSchema
>;
export type BotAccessPollRequest = z.infer<typeof botAccessPollRequestSchema>;
export type BotAccessPollResponseView = z.infer<
  typeof botAccessPollResponseSchema
>;
export type BotAccessOwnerRequestView = z.infer<
  typeof botAccessOwnerRequestSchema
>;
export type BotAccessApproveRequest = z.infer<typeof botAccessApproveSchema>;
export type BotAccessInviteRequest = z.infer<
  typeof botAccessInviteRequestSchema
>;
export type ServerInviteView = z.infer<typeof serverInviteSchema>;
