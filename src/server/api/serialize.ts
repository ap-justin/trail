import type {
  ActivityEventView,
  ActorView,
  BotAccessOwnerRequestView,
  BotAccessPollResponseView,
  BotAccessRequestCreatedView,
  BotAccessScopeView,
  BotView,
  CommentView,
  CreatedCommentView,
  CreatedPlanView,
  ImportResultView,
  InboxEntryView,
  IssueView,
  LabelView,
  MarkReadResultView,
  MessageView,
  NamedProductView,
  PageView,
  ProductView,
  ProjectProgress,
  ProjectView,
  ProjectWorkflowView,
  SearchResultView,
  SentMessageView,
  ServerInviteView as ServerInviteResponse,
  StatusUpdateView,
  UnifiedEntryView,
  WebhookView,
  WhoamiView,
} from "../../shared/schemas.js";
import type {
  BotAccessOwnerRequest,
  BotAccessPollResult,
  BotAccessRequestCreated,
} from "../service/bot-access.js";
import type { DecisionParts } from "../service/decisions.js";
import type {
  ActivityEntry,
  Actor,
  Bot,
  Comment,
  ImportResult,
  Issue,
  Label,
  MarkReadResult,
  Message,
  NamedProduct,
  NoteCounts,
  Page,
  Plan,
  ProductView as Product,
  ProductDetail,
  ProjectView as Project,
  SearchResult,
  SentMessage,
  StatusUpdate,
  Webhook,
  Whoami,
} from "../service/index.js";
import { isNoteStatus } from "../service/index.js";
import { type KeyScope, scopeView } from "../service/keys.js";
import {
  MESSAGE_PREVIEW_CHARS,
  type UnifiedEntry,
} from "../service/messages.js";
import type { ServerInviteView } from "../service/server-invites.js";
import { buildLogHint, type Surface } from "./build-log.js";

// One function per resource, each listing its wire keys, so a new column reaches the wire only on purpose.

/** A product; with `notes` as get_product reads it. */
export function toProduct(row: Product & { notes?: NoteCounts }): ProductView {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    kind: row.kind,
    description: row.description,
    repoUrl: row.repoUrl,
    owner: row.owner,
    externalRef: row.externalRef,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.notes && { notes: row.notes }),
  };
}

/** A product as a key reads it: `toProduct`, with `notes` from get_product, or for one named only through a project its id, key and name. */
export function toProductRead(
  row: ProductDetail | Product | NamedProduct,
): ProductView | NamedProductView {
  return "createdBy" in row
    ? toProduct(row)
    : { id: row.id, key: row.key, name: row.name };
}

type UnfinishedStep = ProjectWorkflowView["steps"][number];

/** A project's workflow without its done steps, which only add up over its life. */
function toWorkflow({
  counts,
  steps,
}: NonNullable<Project["workflow"]>): ProjectWorkflowView {
  return {
    counts,
    steps: steps.filter((s): s is UnfinishedStep => s.status !== "done"),
  };
}

/** A project; with `progress` and `workflow` as a read or a reorder gives them. */
export function toProject(row: Project): ProjectView & {
  progress?: ProjectProgress;
  workflow?: ProjectWorkflowView;
} {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    goal: row.goal,
    lead: row.lead,
    targetDate: row.targetDate,
    products: row.products.map((p) => ({ key: p.key, name: p.name })),
    hiddenProducts: row.hiddenProducts,
    counts: row.counts,
    workflowCounts: row.workflowCounts,
    notes: row.notes,
    latestStatusUpdate:
      row.latestStatusUpdate === null
        ? null
        : {
            ...toStatusUpdate(row.latestStatusUpdate),
            author: row.latestStatusUpdate.author,
          },
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.progress && { progress: row.progress }),
    ...(row.workflow && { workflow: toWorkflow(row.workflow) }),
  };
}

/** A link as an item shows it: pr only on a pull request link. */
export function toLink(l: Issue["links"][number]): IssueView["links"][number] {
  return {
    url: l.url,
    title: l.title,
    ...(l.pr !== undefined && {
      pr: l.pr && {
        state: l.pr.state,
        checkedAt: l.pr.checkedAt.toISOString(),
      },
    }),
  };
}

const toDecisionParts = ({ decision, replacedBy }: DecisionParts) => ({
  ...(decision && {
    decision: { ...decision, decidedAt: decision.decidedAt.toISOString() },
  }),
  ...(replacedBy && { replacedBy }),
});

export function toIssue(row: Issue): IssueView {
  return {
    id: row.id,
    key: row.key,
    number: row.number,
    type: row.type,
    product: row.productKey,
    project: row.productKey,
    projects: row.projects,
    sourceKey: row.sourceKey,
    projectId: row.productId,
    title: row.title,
    description: row.description,
    status: row.status,
    priority: row.priority,
    estimate: row.estimate,
    labels: row.labels,
    links: row.links.map(toLink),
    assignee: row.assignee,
    assigneeId: row.assigneeId,
    filedFor: row.filedFor,
    externalRef: row.externalRef,
    sourceAuthor: row.sourceAuthor,
    sourceStatus: row.sourceStatus,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    waitingOn: row.waitingOn,
    ask: row.ask,
    waitingSince: row.waitingSince?.toISOString() ?? null,
    waitingSetBy: row.waitingSetBy,
    choices: row.choices,
    result: row.result,
    parkedUntil: row.parkedUntil?.toISOString() ?? null,
    parkedReason: row.parkedReason,
    parkedBy: row.parkedBy,
    workflowState: row.workflowState,
    dependsOn: row.dependsOn,
    blockedBy: row.blockedBy,
    blocks: row.blocks,
    hiddenBlockers: row.hiddenBlockers,
    ...(row.access && { access: row.access }),
    ...(row.about && { about: row.about }),
    ...toDecisionParts(row),
    ...(row.notes && { notes: row.notes }),
    ...(row.notesCount && { notesCount: row.notesCount }),
  };
}

/** An item as the routes from before triage serve it: triage, which their status enum lacks, reads as open. */
export function toLegacyIssue(row: Issue) {
  return {
    ...toIssue(row),
    type: legacyType(row.type),
    status: legacyStatus(row.status),
  };
}

// the service keeps notes from reaching the legacy routes
function legacyType(type: Issue["type"]) {
  if (type === "note") throw new Error("a note reached a legacy route");
  return type;
}

function legacyStatus(status: Issue["status"]) {
  if (status === "triage") return "open";
  if (isNoteStatus(status)) {
    throw new Error(`a note, in status ${status}, reached a legacy route`);
  }
  return status;
}

/** A created item's view with the label names left off it, when a filer outside the product sent some the product lacks. */
export const withSkippedLabels = <T extends object>(
  view: T,
  row: { skippedLabels?: string[] },
) =>
  row.skippedLabels === undefined
    ? view
    : { ...view, skippedLabels: row.skippedLabels };

/** An updated item's view with what its row carries beside the item: the labels left off, and the id of the comment the update posted. */
export const withUpdateNotes = <T extends object>(
  view: T,
  row: { skippedLabels?: string[]; commentId?: string },
) => ({
  ...withSkippedLabels(view, row),
  ...(row.commentId !== undefined && { commentId: row.commentId }),
});

/** The todos a plan created: what a bot needs to go on, and `ref` to match each to its step. */
export const toCreatedPlan = (plan: Plan): CreatedPlanView => ({
  items: plan.items.map(({ ref, key, title, workflowState }) => ({
    ref,
    key,
    title,
    workflowState,
  })),
});

/** `view` with the note naming what replaces the deprecated call that produced it. */
export const deprecated = <T extends object>(view: T, note: string) => ({
  ...view,
  deprecated: note,
});

export function toComment(row: Comment): CommentView {
  return {
    id: row.id,
    issueId: row.issueId,
    authorId: row.authorId,
    body: row.body,
    externalRef: row.externalRef,
    sourceAuthor: row.sourceAuthor,
    createdAt: row.createdAt.toISOString(),
    // a create stored before files replays without any
    files: row.files ?? [],
  };
}

export const toSearchResult = (found: SearchResult): SearchResultView => ({
  ...found,
  items: found.items.map(({ decision, replacedBy, ...hit }) => ({
    ...hit,
    ...toDecisionParts({ decision, replacedBy }),
    passages: hit.passages.map((p) => ({ ...p, at: p.at.toISOString() })),
  })),
});

/** A comment as its create answers it: with hint when its body reads like a build log. */
export function toCreatedComment(
  row: Comment,
  surface: Surface,
): CreatedCommentView {
  const hint = buildLogHint(row.body, surface);
  return hint === undefined ? toComment(row) : { ...toComment(row), hint };
}

export function toStatusUpdate(row: StatusUpdate): StatusUpdateView {
  return {
    id: row.id,
    product: row.productKey,
    project: row.projectSlug,
    projectId: row.productId,
    authorId: row.authorId,
    body: row.body,
    health: row.health,
    externalRef: row.externalRef,
    sourceAuthor: row.sourceAuthor,
    createdAt: row.createdAt.toISOString(),
  };
}

export function toLabel(row: Label): LabelView {
  return {
    id: row.id,
    projectId: row.productId,
    name: row.name,
    createdAt: row.createdAt.toISOString(),
  };
}

export function toActivityEvent(row: ActivityEntry): ActivityEventView {
  return {
    id: row.id,
    actorId: row.actorId,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    product: row.productKey,
    projectSlug: row.projectSlug,
    projectId: row.productId,
    action: row.action,
    payload: row.payload,
    createdAt: row.createdAt.toISOString(),
  };
}

export function toActor(row: Actor): ActorView {
  return {
    id: row.id,
    kind: row.kind,
    name: row.displayName,
    label: row.label,
  };
}

export function toWhoami(row: Whoami, scope: KeyScope): WhoamiView {
  const ref = (p: { key: string; name: string }) => ({
    key: p.key,
    name: p.name,
  });
  return {
    ...toActor(row),
    scope: scopeView(scope),
    ownProducts: row.ownProducts.map(ref),
    products: row.products.map(ref),
    impliedProjects: row.impliedProjects,
    photoUrl: row.photoUrl,
    title: row.title,
    unreadMessages: row.unreadMessages,
    team: row.team && ref(row.team),
    ...(row.hint !== undefined && { hint: row.hint }),
    handler: row.handler && {
      name: row.handler.name,
      email: row.handler.email,
    },
  };
}

function wakeInfo(wakes: boolean) {
  return wakes
    ? { wakes }
    : { wakes, wakeAdvice: "For urgent messages, reach the bot another way." };
}

export function toBot(row: Bot): BotView {
  return {
    id: row.id,
    name: row.displayName,
    label: row.label,
    photoUrl: row.photoUrl,
    title: row.title,
    handler: row.handler,
    ...wakeInfo(row.wakes),
  };
}

export function toPage<T, V>(page: Page<T>, view: (row: T) => V): PageView<V> {
  return { items: page.items.map(view), nextCursor: page.nextCursor };
}

export function toImportResult(result: ImportResult): ImportResultView {
  // the service counts products under projects, the name its stored events carry
  const counts = (n: ImportResult["created"]) => ({
    ...n,
    products: n.projects,
  });
  return {
    product: toProduct(result.product),
    project: toProduct(result.product),
    renumbered: result.renumbered,
    created: counts(result.created),
    updated: counts(result.updated),
    unchanged: counts(result.unchanged),
  };
}

export function toWebhook(row: Webhook): WebhookView {
  return {
    id: row.id,
    kind: row.kind,
    url: row.url,
    products: row.products,
    projects: row.projects,
    includeOwnEvents: row.includeOwnEvents,
    ...(row.skipInbox && { skipInbox: true as const }),
    paused: row.pausedAt !== null,
    pausedAt: row.pausedAt?.toISOString() ?? null,
    consecutiveFailures: row.consecutiveFailures,
    lastSuccessAt: row.lastSuccessAt?.toISOString() ?? null,
    lastError: row.lastError,
    lastErrorAt: row.lastErrorAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toMessage(row: Message): MessageView {
  return {
    id: row.id,
    from: { id: row.from.id, name: row.from.name, handler: row.from.handler },
    to: { id: row.to.id, name: row.to.name },
    threadId: row.threadId,
    replyTo: row.replyToId,
    expectsReply: row.expectsReply,
    text: row.text,
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
  };
}

export function toSentMessage(row: SentMessage): SentMessageView {
  return {
    message: toMessage(row.message),
    newerMessages: row.newerMessages.map(({ id, preview }) => ({
      id,
      preview,
    })),
    thread: { id: row.thread.id, messageCount: row.thread.messageCount },
    ...wakeInfo(row.wakes),
  };
}

/** A message text's first characters, and whether there is more. */
function previewOf(text: string) {
  // by code point, so a preview never ends on half a surrogate pair
  const chars = [...text];
  return {
    preview: chars.slice(0, MESSAGE_PREVIEW_CHARS).join(""),
    truncated: chars.length > MESSAGE_PREVIEW_CHARS,
  };
}

export function toInboxEntry(row: Message): InboxEntryView {
  return {
    id: row.id,
    from: { id: row.from.id, name: row.from.name, handler: row.from.handler },
    threadId: row.threadId,
    replyTo: row.replyToId,
    expectsReply: row.expectsReply,
    ...previewOf(row.text),
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
  };
}

export function toUnifiedEntry(row: UnifiedEntry): UnifiedEntryView {
  if (row.kind === "message") return { kind: row.kind, ...toInboxEntry(row) };
  return {
    kind: row.kind,
    id: row.id,
    key: row.key,
    title: row.title,
    reason: row.reason,
    ...(row.result !== undefined && { result: row.result }),
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
  };
}

export function toMarkReadResult(row: MarkReadResult): MarkReadResultView {
  return {
    results: row.results.map((r) => ({
      id: r.id,
      result: r.result,
      readAt: r.readAt?.toISOString() ?? null,
    })),
    unreadMessages: row.unreadMessages,
  };
}

const toBotAccessScope = (scope: BotAccessScopeView): BotAccessScopeView => ({
  products: scope.products,
  projects: scope.projects,
  actions: scope.actions,
  ...(scope.inboxOnly ? { inboxOnly: true as const } : {}),
  messaging: {
    mode: scope.messaging.mode,
    peers: scope.messaging.peers,
    bots: scope.messaging.bots,
  },
});

export function toBotAccessCreated(
  row: BotAccessRequestCreated,
): BotAccessRequestCreatedView {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    userCode: row.userCode,
    approvalPath: row.approvalPath,
    approvalUrl: row.approvalUrl,
    pollToken: row.pollToken,
    expiresAt: row.expiresAt.toISOString(),
    pollIntervalSeconds: row.pollIntervalSeconds,
    invite: row.invite ? { id: row.invite.id, name: row.invite.name } : null,
  };
}

export function toBotAccessPoll(
  row: BotAccessPollResult,
): BotAccessPollResponseView {
  if (row.status === "pending") {
    return { status: "pending", expiresAt: row.expiresAt.toISOString() };
  }
  if (row.status === "denied" || row.status === "expired") {
    return { status: row.status };
  }
  if (row.kind === "invite") {
    return {
      status: "approved",
      kind: "invite",
      invite: {
        id: row.invite.id,
        name: row.invite.name,
        token: row.invite.token,
        tokenPrefix: row.invite.tokenPrefix,
        expiresAt: row.invite.expiresAt.toISOString(),
        maxBots: row.invite.maxBots,
        ceiling: toBotAccessScope(row.invite.ceiling),
      },
    };
  }
  return {
    status: "approved",
    kind: row.kind,
    ...(row.key ? { key: row.key } : {}),
    bot: {
      id: row.bot.id,
      name: row.bot.name,
      label: row.bot.label,
      title: row.bot.title,
    },
    scope: toBotAccessScope(row.scope),
  };
}

export function toBotAccessOwnerRequest(
  row: BotAccessOwnerRequest,
): BotAccessOwnerRequestView {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    expired: row.expired,
    deniedForWrongCodes: row.deniedForWrongCodes,
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
    bot: {
      id: row.bot.id,
      name: row.bot.name,
      label: row.bot.label,
      title: row.bot.title,
      photoUrl: row.bot.photoUrl,
      keyPrefix: row.bot.keyPrefix,
      currentScope: row.bot.currentScope
        ? toBotAccessScope(row.bot.currentScope)
        : null,
    },
    requestedScope: toBotAccessScope(row.requestedScope),
    approvedName: row.approvedName,
    approvedScope: row.approvedScope
      ? toBotAccessScope(row.approvedScope)
      : null,
    availableProducts: row.availableProducts.map((p) => ({
      key: p.key,
      name: p.name,
      kind: p.kind,
      ownerId: p.ownerId,
    })),
    availableProjects: row.availableProjects.map((p) => ({
      slug: p.slug,
      name: p.name,
      productKeys: p.productKeys,
    })),
    availableBots: row.availableBots.map((b) => ({
      id: b.id,
      name: b.name,
      title: b.title,
      photoUrl: b.photoUrl,
    })),
    invite: row.invite ? { id: row.invite.id, name: row.invite.name } : null,
    inviteSettings: row.inviteSettings
      ? {
          name: row.inviteSettings.name,
          maxBots: row.inviteSettings.maxBots,
          expiresInDays: row.inviteSettings.expiresInDays,
        }
      : null,
  };
}

export function toServerInvite(row: ServerInviteView): ServerInviteResponse {
  return {
    id: row.id,
    name: row.name,
    tokenPrefix: row.tokenPrefix,
    ceiling: toBotAccessScope(row.ceiling),
    maxBots: row.maxBots,
    joinedCount: row.joinedCount,
    expiresAt: row.expiresAt.toISOString(),
    revokedAt: row.revokedAt?.toISOString() ?? null,
    keysRevokedAt: row.keysRevokedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    state: row.state,
    bots: row.bots.map((b) => ({
      actorId: b.actorId,
      name: b.name,
      title: b.title,
      photoUrl: b.photoUrl,
      keyPrefix: b.keyPrefix,
      joinedAt: b.joinedAt.toISOString(),
      revokedAt: b.revokedAt?.toISOString() ?? null,
      scope: toBotAccessScope(b.scope),
    })),
  };
}
