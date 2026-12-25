import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  blob,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { newId } from "./id.js";

export const actorKinds = ["human", "bot"] as const;
export const issueStatuses = [
  "triage",
  "open",
  "in_progress",
  "done",
  "canceled",
  "current",
  "archived",
] as const;
// the statuses that carry a completed_at
const completedStatuses = [
  "done",
  "canceled",
] as const satisfies readonly IssueStatus[];
// the statuses a note takes, and only a note
export const noteStatuses = [
  "current",
  "archived",
] as const satisfies readonly IssueStatus[];
export const issueTypes = ["issue", "todo", "note"] as const;
export const productKinds = ["product", "team"] as const;
export const projectHealths = ["on_track", "at_risk", "off_track"] as const;
export const activitySubjectTypes = [
  "product",
  "project",
  "issue",
  "comment",
  "label",
  "status_update",
] as const;

export type ActorKind = (typeof actorKinds)[number];
export type IssueStatus = (typeof issueStatuses)[number];
export type IssueType = (typeof issueTypes)[number];
export type ProductKind = (typeof productKinds)[number];
export type ProjectHealth = (typeof projectHealths)[number];
export type ActivitySubjectType = (typeof activitySubjectTypes)[number];
export const apiKeyActions = [
  "read",
  "issues",
  "comments",
  "status_updates",
  "admin",
] as const;
export type ApiKeyAction = (typeof apiKeyActions)[number];
export const messagingModes = ["off", "reply_only", "send"] as const;
export type MessagingMode = (typeof messagingModes)[number];
export const messagingPeerScopes = ["all", "scoped"] as const;
export type MessagingPeerScope = (typeof messagingPeerScopes)[number];
export const botAccessRequestKinds = [
  "signup",
  "scope_edit",
  "invite",
] as const;
export type BotAccessRequestKind = (typeof botAccessRequestKinds)[number];
export const botAccessRequestStatuses = [
  "pending",
  "approved",
  "denied",
  "claimed",
] as const;
export type BotAccessRequestStatus = (typeof botAccessRequestStatuses)[number];
// All decisions have decided_at. Automatic denial leaves decided_by_actor_id null.
const decidedBotAccessStatuses = [
  "approved",
  "denied",
  "claimed",
] as const satisfies readonly BotAccessRequestStatus[];
// statuses that carry approved_scope (and approved_name on signup)
const approvedBotAccessStatuses = [
  "approved",
  "claimed",
] as const satisfies readonly BotAccessRequestStatus[];

export type BotAccessScopeSpec = {
  inboxOnly?: boolean;
  products?: string[] | null;
  projects?: string[] | null;
  actions?: ApiKeyAction[] | null;
  messaging?: {
    mode?: MessagingMode;
    peers?: MessagingPeerScope;
    /** actor ids, resolved when the request is stored from the name, label or id sent at the edge */
    bots?: string[];
  };
};
export const actorPhotoContentTypes = [
  "image/png",
  "image/jpeg",
  "image/webp",
] as const;
export type ActorPhotoContentType = (typeof actorPhotoContentTypes)[number];
/** What a file on a comment is, read from its bytes: an image a page shows, or anything else, which only downloads. */
export const fileTypes = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "application/octet-stream",
] as const;
export type FileType = (typeof fileTypes)[number];
/**
 * uploading: its bytes are on their way to storage. ready: stored, and on no
 * comment yet. posted: on a comment, for good. deleting: gone for everyone,
 * its bytes still to be deleted.
 */
export const fileStates = ["uploading", "ready", "posted", "deleting"] as const;
/** The most bytes a file may have. */
export const FILE_MAX_BYTES = 10 * 1024 * 1024;
/** The most files a comment may have. */
export const COMMENT_FILES_MAX = 10;

// Unqualified column name for CHECKs and index predicates: drizzle renders a column as
// "table"."col", which fails in the `__new_<table>` copy drizzle-kit builds for a rebuild.
const c = (column: AnySQLiteColumn) => sql.identifier(column.name);

// the enum check is spelled from the same tuple the TS type comes from
const literals = (values: readonly string[]) =>
  sql.raw(values.map((v) => `'${v}'`).join(", "));
const oneOf = (column: AnySQLiteColumn, values: readonly string[]) =>
  sql`${c(column)} in (${literals(values)})`;

// A non-empty JSON array of distinct members of `values`. CHECK allows no subquery, so no
// json_each: distinct members of an n-value set number at most n, so the check reads
// slots 0..n-1 by path. Each term stays non-null, since a CHECK passes on NULL.
const jsonSetOf = (column: AnySQLiteColumn, values: readonly string[]) => {
  const col = c(column);
  const length = sql`json_array_length(${col})`;
  const slot = (i: number) =>
    sql`json_extract(${col}, ${sql.raw(`'$[${i}]'`)})`;
  const slots = values.map((_, i) => i);
  const members = slots.map(
    (i) =>
      sql`(${length} <= ${sql.raw(String(i))} or ifnull(${slot(i)}, '') in (${literals(values)}))`,
  );
  const distinct = slots.flatMap((i) =>
    slots
      .filter((j) => j > i)
      .map(
        (j) =>
          sql`(${length} <= ${sql.raw(String(j))} or ${slot(i)} <> ${slot(j)})`,
      ),
  );
  // CASE, not AND: json_type and json_array_length raise on malformed JSON, and only CASE fixes the order
  return sql`${col} is null or case when not json_valid(${col}) then 0 when json_type(${col}) <> 'array' then 0 else ${length} between 1 and ${sql.raw(String(values.length))} and ${sql.join([...members, ...distinct], sql` and `)} end`;
};

// a GitHub username, lowercased: 1-39 of a-z, 0-9 and single hyphens, no hyphen at either end
const githubLoginShape = (column: AnySQLiteColumn) =>
  sql`length(${c(column)}) between 1 and 39 and ${c(column)} not glob '*[^a-z0-9-]*' and ${c(column)} not glob '-*' and ${c(column)} not glob '*-' and ${c(column)} not glob '*--*'`;

// an email address, lowercased: 3-254 characters, one @ between a non-empty local part and a
// dotted domain, no whitespace. The full grammar is the API's; this keeps out what would dodge
// the unique index or never be an address
const emailShape = (column: AnySQLiteColumn) =>
  sql`length(${c(column)}) between 3 and 254 and ${c(column)} = lower(${c(column)}) and ${c(column)} glob '?*@?*.?*' and ${c(column)} not glob '*@*@*' and ${c(column)} not glob ('*[' || char(9, 10, 13, 32) || ']*')`;

const trimmed = (column: AnySQLiteColumn) =>
  sql`${c(column)} = trim(${c(column)}, char(9, 10, 13, 32))`;

// CASE, not AND: json_type raises on malformed JSON, and only CASE fixes the order
const jsonObject = (column: AnySQLiteColumn) =>
  sql`case when not json_valid(${c(column)}) then 0 else json_type(${c(column)}) = 'object' end`;

const id = () =>
  text("id")
    .primaryKey()
    .$defaultFn(() => newId());
// Unix epoch milliseconds, read back as Date
const createdAt = () =>
  integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date());
const updatedAt = () =>
  integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date())
    .$onUpdate(() => new Date());

export const actor = sqliteTable(
  "actor",
  {
    id: id(),
    kind: text("kind", { enum: actorKinds }).notNull(),
    displayName: text("display_name").notNull(),
    githubId: integer("github_id").unique(),
    // lowercased and current as of the last sign-in; access follows github_id, not this
    githubLogin: text("github_login"),
    // a bot's agent id in the system that runs it
    label: text("label"),
    title: text("title"),
    // the address a person let in by email signs in with; such a person has no GitHub account here
    email: text("email"),
    // the verified primary address of a person's GitHub account, from the first sign-in that found one
    // and never refreshed; a person's address is coalesce(email, github_email), so no two people share one
    githubEmail: text("github_email"),
    // the human who signed in first as TRAIL_OWNER_GITHUB
    isOwner: integer("is_owner", { mode: "boolean" }).notNull().default(false),
    // the person a bot works for; that it names a human is the service's check
    handlerId: text("handler_id").references((): AnySQLiteColumn => actor.id),
    // nothing reads or writes this any more; a later release drops the column
    doorbellId: text("doorbell_id").references((): AnySQLiteColumn => actor.id),
    // a person's opt-out from the email sent when an issue filed for them ends
    issueEndMailOff: integer("issue_end_mail_off", { mode: "boolean" })
      .notNull()
      .default(false),
    createdAt: createdAt(),
  },
  (t) => [
    check("actor_kind_check", oneOf(t.kind, actorKinds)),
    check(
      "actor_is_owner_check",
      sql`${c(t.isOwner)} = 0 or (${c(t.isOwner)} = 1 and ${c(t.kind)} = 'human')`,
    ),
    uniqueIndex("actor_owner_unique")
      .on(t.isOwner)
      .where(sql`${c(t.isOwner)} = 1`),
    check("actor_display_name_check", sql`length(${c(t.displayName)}) > 0`),
    check(
      "actor_github_id_check",
      sql`${c(t.kind)} = 'human' or ${c(t.githubId)} is null`,
    ),
    check(
      "actor_github_login_check",
      sql`${c(t.githubLogin)} is null or (${c(t.kind)} = 'human' and ${githubLoginShape(t.githubLogin)})`,
    ),
    uniqueIndex("actor_github_login_unique")
      .on(t.githubLogin)
      .where(sql`${c(t.githubLogin)} is not null`),
    check(
      "actor_email_check",
      sql`${c(t.email)} is null or (${c(t.kind)} = 'human' and ${c(t.githubId)} is null and ${emailShape(t.email)})`,
    ),
    uniqueIndex("actor_email_unique")
      .on(t.email)
      .where(sql`${c(t.email)} is not null`),
    check(
      "actor_github_email_check",
      sql`${c(t.githubEmail)} is null or (${c(t.kind)} = 'human' and ${c(t.githubId)} is not null and ${emailShape(t.githubEmail)})`,
    ),
    uniqueIndex("actor_github_email_unique")
      .on(t.githubEmail)
      .where(sql`${c(t.githubEmail)} is not null`),
    check(
      "actor_title_check",
      sql`${c(t.title)} is null or (${c(t.kind)} = 'bot' and length(${c(t.title)}) between 1 and 40 and ${c(t.title)} = trim(${c(t.title)}))`,
    ),
    check(
      "actor_handler_check",
      sql`${c(t.handlerId)} is null or ${c(t.kind)} = 'bot'`,
    ),
    check(
      "actor_doorbell_check",
      sql`${c(t.doorbellId)} is null or (${c(t.kind)} = 'bot' and ${c(t.doorbellId)} <> ${c(t.id)})`,
    ),
    check(
      "actor_issue_end_mail_off_check",
      sql`${c(t.issueEndMailOff)} = 0 or (${c(t.issueEndMailOff)} = 1 and ${c(t.kind)} = 'human')`,
    ),
    // target of api_key's (actor_id, actor_kind) key, which pins keys to bots
    unique("actor_id_kind_unique").on(t.id, t.kind),
    // lower() folds ASCII only, like nocase: 'Équipe' and 'équipe' are two bots
    uniqueIndex("actor_bot_display_name_lower_unique")
      .on(sql`lower(${c(t.displayName)})`)
      .where(sql`${c(t.kind)} = 'bot'`),
    uniqueIndex("actor_bot_label_unique")
      .on(t.label)
      .where(sql`${c(t.kind)} = 'bot' and ${c(t.label)} is not null`),
  ],
);

// a table of its own, so reading an actor never reads the image bytes
export const actorPhoto = sqliteTable(
  "actor_photo",
  {
    actorId: text("actor_id")
      .primaryKey()
      .references(() => actor.id, { onDelete: "cascade" }),
    contentType: text("content_type", {
      enum: actorPhotoContentTypes,
    }).notNull(),
    // lowercase hex sha256 of content
    hash: text("hash").notNull(),
    updatedAt: updatedAt(),
    // last: a row stores columns in this order, and reading any column after
    // the blob walks its whole overflow-page chain
    content: blob("content", { mode: "buffer" }).notNull(),
  },
  (t) => [
    check(
      "actor_photo_content_type_check",
      oneOf(t.contentType, actorPhotoContentTypes),
    ),
    check(
      "actor_photo_content_check",
      sql`length(${c(t.content)}) between 1 and 262144`,
    ),
    check(
      "actor_photo_hash_check",
      sql`length(${c(t.hash)}) = 64 and ${c(t.hash)} not glob '*[^0-9a-f]*'`,
    ),
  ],
);

/**
 * A server invite: one owner approval that lets the bots of one server join,
 * and change their own key scope, within `ceiling` without a verification
 * code each. Only the token's prefix and sha256 hash are stored.
 */
export const serverInvite = sqliteTable(
  "server_invite",
  {
    id: id(),
    name: text("name").notNull(),
    // the 8 hex characters after trail_inv_, shown to the owner
    tokenPrefix: text("token_prefix").notNull().unique(),
    // lowercase hex sha256 of the full token
    tokenHash: text("token_hash").notNull(),
    // the widest scope a key joining through this invite may hold; messaging bots by actor id
    ceiling: text("ceiling", { mode: "json" })
      .$type<BotAccessScopeSpec>()
      .notNull(),
    // most bots that may join; null is no limit
    maxBots: integer("max_bots"),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    // when the owner last revoked every key that joined through it
    keysRevokedAt: integer("keys_revoked_at", { mode: "timestamp_ms" }),
    createdByActorId: text("created_by_actor_id")
      .notNull()
      .references(() => actor.id),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "server_invite_name_check",
      sql`length(${c(t.name)}) between 1 and 80 and ${trimmed(t.name)}`,
    ),
    check(
      "server_invite_token_prefix_check",
      sql`length(${c(t.tokenPrefix)}) = 8 and ${c(t.tokenPrefix)} not glob '*[^0-9a-f]*'`,
    ),
    check(
      "server_invite_token_hash_check",
      sql`length(${c(t.tokenHash)}) = 64 and ${c(t.tokenHash)} not glob '*[^0-9a-f]*'`,
    ),
    check("server_invite_ceiling_check", jsonObject(t.ceiling)),
    check(
      "server_invite_max_bots_check",
      sql`${c(t.maxBots)} is null or ${c(t.maxBots)} >= 1`,
    ),
  ],
);

export const apiKey = sqliteTable(
  "api_key",
  {
    id: id(),
    actorId: text("actor_id").notNull(),
    actorKind: text("actor_kind", { enum: ["bot"] })
      .notNull()
      .default("bot"),
    prefix: text("prefix").notNull().unique(),
    // hex sha256 of the full key
    hash: text("hash").notNull(),
    createdAt: createdAt(),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    // what the key may do; null is every action. Adding an action rewrites the check,
    // a rebuild of this table
    actions: text("actions", { mode: "json" }).$type<ApiKeyAction[]>(),
    // true when the key may only use inbox messaging, inbox webhooks, and identity tools
    inboxOnly: integer("inbox_only", { mode: "boolean" })
      .notNull()
      .default(false),
    messagingMode: text("messaging_mode", { enum: messagingModes })
      .notNull()
      .default("send"),
    messagingPeers: text("messaging_peers", { enum: messagingPeerScopes })
      .notNull()
      .default("all"),
    // the server invite this key joined through, or was given from its bot's older key
    inviteId: text("invite_id").references(() => serverInvite.id),
  },
  (t) => [
    foreignKey({
      columns: [t.actorId, t.actorKind],
      foreignColumns: [actor.id, actor.kind],
    }),
    check("api_key_actor_kind_check", sql`${c(t.actorKind)} = 'bot'`),
    check("api_key_hash_check", sql`length(${c(t.hash)}) = 64`),
    check("api_key_actions_check", jsonSetOf(t.actions, apiKeyActions)),
    check(
      "api_key_inbox_only_check",
      sql`${c(t.inboxOnly)} in (0, 1) and (${c(t.inboxOnly)} = 0 or ${c(t.actions)} is null)`,
    ),
    check(
      "api_key_messaging_mode_check",
      oneOf(t.messagingMode, messagingModes),
    ),
    check(
      "api_key_messaging_peers_check",
      oneOf(t.messagingPeers, messagingPeerScopes),
    ),
    index("api_key_invite_idx")
      .on(t.inviteId)
      .where(sql`${c(t.inviteId)} is not null`),
  ],
);

/**
 * The owner verifies user_code to grant signup or change an existing key.
 * The bot polls with its private token. Only the token hash is stored.
 * Expiry is evaluated against expires_at rather than swept into status.
 */
export const botAccessRequest = sqliteTable(
  "bot_access_request",
  {
    id: id(),
    kind: text("kind", { enum: botAccessRequestKinds }).notNull(),
    status: text("status", { enum: botAccessRequestStatuses })
      .notNull()
      .default("pending"),
    // human verification code, formatted XXXX-XXXX, e.g. ABCD-EFGH; null when a server invite approved it
    userCode: text("user_code"),
    // lowercase hex sha256 of the caller's poll token
    pollTokenHash: text("poll_token_hash").notNull().unique(),
    failedCodeAttempts: integer("failed_code_attempts").notNull().default(0),
    requestedName: text("requested_name"),
    requestedLabel: text("requested_label"),
    requestedTitle: text("requested_title"),
    approvedName: text("approved_name"),
    actorId: text("actor_id").references(() => actor.id),
    apiKeyId: text("api_key_id").references(() => apiKey.id, {
      onDelete: "cascade",
    }),
    requestedScope: text("requested_scope", { mode: "json" })
      .$type<BotAccessScopeSpec>()
      .notNull(),
    approvedScope: text("approved_scope", {
      mode: "json",
    }).$type<BotAccessScopeSpec>(),
    decidedByActorId: text("decided_by_actor_id").references(() => actor.id),
    decidedAt: integer("decided_at", { mode: "timestamp_ms" }),
    claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: createdAt(),
    // on a signup or scope_edit, the server invite that approved it; on an
    // invite request, the invite its claim minted
    inviteId: text("invite_id").references(() => serverInvite.id),
    // an invite request's bot limit and lifetime in days, as asked, then as approved
    inviteMaxBots: integer("invite_max_bots"),
    inviteTtlDays: integer("invite_ttl_days"),
  },
  (t) => [
    check(
      "bot_access_request_kind_check",
      oneOf(t.kind, botAccessRequestKinds),
    ),
    check(
      "bot_access_request_status_check",
      oneOf(t.status, botAccessRequestStatuses),
    ),
    check(
      "bot_access_request_user_code_check",
      sql`case when ${c(t.kind)} <> 'invite' and ${c(t.inviteId)} is not null then ${c(t.userCode)} is null else ${c(t.userCode)} is not null and ${c(t.userCode)} glob '[A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9]-[A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9]' end`,
    ),
    check(
      "bot_access_request_poll_token_hash_check",
      sql`length(${c(t.pollTokenHash)}) = 64 and ${c(t.pollTokenHash)} not glob '*[^0-9a-f]*'`,
    ),
    check(
      "bot_access_request_failed_code_attempts_check",
      sql`${c(t.failedCodeAttempts)} between 0 and 5`,
    ),
    check(
      "bot_access_request_requested_name_check",
      sql`case when ${c(t.kind)} in ('signup', 'invite') then ${c(t.requestedName)} is not null and length(${c(t.requestedName)}) > 0 and ${trimmed(t.requestedName)} else ${c(t.requestedName)} is null end`,
    ),
    check(
      "bot_access_request_requested_label_check",
      sql`${c(t.requestedLabel)} is null or (${c(t.kind)} = 'signup' and length(${c(t.requestedLabel)}) > 0 and ${trimmed(t.requestedLabel)})`,
    ),
    check(
      "bot_access_request_requested_title_check",
      sql`${c(t.requestedTitle)} is null or (${c(t.kind)} = 'signup' and length(${c(t.requestedTitle)}) between 1 and 40 and ${trimmed(t.requestedTitle)})`,
    ),
    check(
      "bot_access_request_approved_name_check",
      sql`case when ${c(t.kind)} in ('signup', 'invite') and ${oneOf(t.status, approvedBotAccessStatuses)} then ${c(t.approvedName)} is not null and length(${c(t.approvedName)}) > 0 and ${trimmed(t.approvedName)} else ${c(t.approvedName)} is null end`,
    ),
    check(
      "bot_access_request_actor_check",
      sql`case when ${c(t.kind)} = 'scope_edit' then ${c(t.actorId)} is not null when ${c(t.kind)} = 'invite' or ${c(t.status)} <> 'claimed' then ${c(t.actorId)} is null else 1 end`,
    ),
    check(
      "bot_access_request_api_key_check",
      sql`(${c(t.kind)} = 'scope_edit') = (${c(t.apiKeyId)} is not null)`,
    ),
    check(
      "bot_access_request_requested_scope_check",
      jsonObject(t.requestedScope),
    ),
    check(
      "bot_access_request_approved_scope_check",
      sql`(${oneOf(t.status, approvedBotAccessStatuses)}) = (${c(t.approvedScope)} is not null) and (${c(t.approvedScope)} is null or ${jsonObject(t.approvedScope)})`,
    ),
    check(
      "bot_access_request_decision_check",
      sql`(${oneOf(t.status, decidedBotAccessStatuses)}) = (${c(t.decidedAt)} is not null) and case when ${c(t.status)} = 'pending' then ${c(t.decidedByActorId)} is null when ${c(t.status)} = 'denied' and ${c(t.failedCodeAttempts)} = 5 then 1 when ${c(t.kind)} <> 'invite' and ${c(t.inviteId)} is not null then ${c(t.decidedByActorId)} is null else ${c(t.decidedByActorId)} is not null end`,
    ),
    check(
      "bot_access_request_invite_check",
      sql`case when ${c(t.kind)} = 'invite' then (${c(t.status)} = 'claimed') = (${c(t.inviteId)} is not null) else ${c(t.inviteId)} is null or ${oneOf(t.status, approvedBotAccessStatuses)} end`,
    ),
    check(
      "bot_access_request_invite_settings_check",
      sql`case when ${c(t.kind)} = 'invite' then ${c(t.inviteTtlDays)} is not null and ${c(t.inviteTtlDays)} between 1 and 365 and (${c(t.inviteMaxBots)} is null or ${c(t.inviteMaxBots)} >= 1) else ${c(t.inviteTtlDays)} is null and ${c(t.inviteMaxBots)} is null end`,
    ),
    check(
      "bot_access_request_claimed_at_check",
      sql`(${c(t.status)} = 'claimed') = (${c(t.claimedAt)} is not null)`,
    ),
    index("bot_access_request_status_expires_idx").on(t.status, t.expiresAt),
    index("bot_access_request_api_key_idx")
      .on(t.apiKeyId)
      .where(sql`${c(t.apiKeyId)} is not null`),
    index("bot_access_request_user_code_idx").on(t.userCode),
    index("bot_access_request_invite_idx")
      .on(t.inviteId)
      .where(sql`${c(t.inviteId)} is not null`),
    uniqueIndex("bot_access_request_pending_user_code_unique")
      .on(t.userCode)
      .where(sql`${c(t.status)} = 'pending'`),
  ],
);

export const product = sqliteTable(
  "product",
  {
    id: id(),
    // prefix of its items' identifiers, as in TRL-12
    key: text("key").notNull().unique(),
    name: text("name").notNull(),
    kind: text("kind", { enum: productKinds }).notNull().default("product"),
    description: text("description").notNull().default(""),
    // the highest item number in this product, handed out or kept by an import
    issueSeq: integer("issue_seq").notNull().default(0),
    externalRef: text("external_ref"),
    // the product's own bot: what it files are todos, what others file are issues. Nothing here
    // pins it to a bot; whoever sets it must
    ownerId: text("owner_id").references(() => actor.id),
    // https://github.com/<owner>/<name>
    repoUrl: text("repo_url"),
    createdBy: text("created_by")
      .notNull()
      .references(() => actor.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("product_name_check", sql`length(${c(t.name)}) > 0`),
    check(
      "product_key_check",
      sql`length(${c(t.key)}) between 2 and 10 and ${c(t.key)} not glob '*[^A-Z0-9]*'`,
    ),
    check("product_kind_check", oneOf(t.kind, productKinds)),
    check("product_issue_seq_check", sql`${c(t.issueSeq)} >= 0`),
    // "https://github.com/" is 19 characters; one slash after it, both parts non-empty
    check(
      "product_repo_url_check",
      sql`${c(t.repoUrl)} is null or (length(${c(t.repoUrl)}) <= 200 and ${c(t.repoUrl)} glob 'https://github.com/?*/?*' and ${c(t.repoUrl)} not glob 'https://github.com/*/*/*' and substr(${c(t.repoUrl)}, 20) not glob '*[^A-Za-z0-9._/-]*')`,
    ),
    uniqueIndex("product_external_ref_unique")
      .on(t.externalRef)
      .where(sql`${c(t.externalRef)} is not null`),
  ],
);

// The keys a product had before it was renamed. Each still names it, so no
// other product takes one as its key and no project as its slug.
export const productKeyAlias = sqliteTable(
  "product_key_alias",
  {
    key: text("key").primaryKey().notNull(),
    productId: text("product_id")
      .notNull()
      .references(() => product.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [
    index("product_key_alias_product_idx").on(t.productId),
    check(
      "product_key_alias_key_check",
      sql`length(${c(t.key)}) between 2 and 10 and ${c(t.key)} not glob '*[^A-Z0-9]*'`,
    ),
  ],
);

// The products a key may touch. A key with rows in neither api_key_product nor
// api_key_project is unrestricted; a key with rows in either is limited to the
// union of what they reach.
export const apiKeyProduct = sqliteTable(
  "api_key_product",
  {
    apiKeyId: text("api_key_id")
      .notNull()
      .references(() => apiKey.id, { onDelete: "cascade" }),
    // no cascade: deleting a product must not quietly widen or empty a key's scope.
    // no action, not restrict, which SQLite reports as SQLITE_CONSTRAINT_TRIGGER
    productId: text("product_id")
      .notNull()
      .references(() => product.id),
  },
  (t) => [
    // the key serves "which products may this key touch"
    primaryKey({ columns: [t.apiKeyId, t.productId] }),
    index("api_key_product_product_key_idx").on(t.productId, t.apiKeyId),
  ],
);

// the projects a key may touch, scoped as on api_key_product
export const apiKeyProject = sqliteTable(
  "api_key_project",
  {
    apiKeyId: text("api_key_id")
      .notNull()
      .references(() => apiKey.id, { onDelete: "cascade" }),
    // no cascade, as on api_key_product
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
  },
  (t) => [
    primaryKey({ columns: [t.apiKeyId, t.projectId] }),
    index("api_key_project_project_key_idx").on(t.projectId, t.apiKeyId),
  ],
);

// bots a key with messaging_peers = 'scoped' may message (in addition to reached product owners);
// bot_kind + composite FK pins bot_id to a bot
export const apiKeyMessagePeer = sqliteTable(
  "api_key_message_peer",
  {
    apiKeyId: text("api_key_id")
      .notNull()
      .references(() => apiKey.id, { onDelete: "cascade" }),
    botId: text("bot_id").notNull(),
    botKind: text("bot_kind", { enum: ["bot"] })
      .notNull()
      .default("bot"),
  },
  (t) => [
    primaryKey({ columns: [t.apiKeyId, t.botId] }),
    foreignKey({
      columns: [t.botId, t.botKind],
      foreignColumns: [actor.id, actor.kind],
    }),
    check("api_key_message_peer_bot_kind_check", sql`${c(t.botKind)} = 'bot'`),
    index("api_key_message_peer_bot_key_idx").on(t.botId, t.apiKeyId),
  ],
);

/**
 * A person the owner let in, by lowercased GitHub username or by email address:
 * exactly one of the two. A GitHub invite is pending until an account signs in
 * under that username and binds github_id; from then on it is that account's,
 * whatever its login. An email invite belongs to the human actor with that
 * email. Deleting it revokes access and leaves the actor and everything it wrote.
 */
export const invite = sqliteTable(
  "invite",
  {
    // the People API names a person by username or email, never by this
    id: integer("id").primaryKey(),
    username: text("username").unique(),
    email: text("email").unique(),
    invitedBy: text("invited_by")
      .notNull()
      .references(() => actor.id),
    // the account that first claimed the username; GitHub frees a username on
    // rename, so access follows this id, not the name. Migration 0007's trigger
    // refuses rewriting it once set; drizzle-kit doesn't see triggers, so a
    // generated rebuild of invite drops it (0012 re-creates it by hand).
    githubId: integer("github_id"),
    createdAt: createdAt(),
  },
  (t) => [
    check("invite_username_check", githubLoginShape(t.username)),
    check("invite_email_check", emailShape(t.email)),
    check(
      "invite_kind_check",
      sql`(${c(t.username)} is null) <> (${c(t.email)} is null)`,
    ),
    check(
      "invite_github_id_check",
      sql`${c(t.githubId)} is null or ${c(t.username)} is not null`,
    ),
    uniqueIndex("invite_github_id_unique")
      .on(t.githubId)
      .where(sql`${c(t.githubId)} is not null`),
  ],
);

// the products an invited person sees; an invite may hold none
export const productMember = sqliteTable(
  "product_member",
  {
    inviteId: integer("invite_id")
      .notNull()
      .references(() => invite.id, { onDelete: "cascade" }),
    productId: text("product_id")
      .notNull()
      .references(() => product.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [
    // the key serves "which products can this invite see"
    primaryKey({ columns: [t.inviteId, t.productId] }),
    index("product_member_product_invite_idx").on(t.productId, t.inviteId),
  ],
);

// an item: an issue anyone filed, a todo the product's own bot keeps, or a note
export const issue = sqliteTable(
  "issue",
  {
    id: id(),
    productId: text("product_id")
      .notNull()
      .references(() => product.id),
    // unique within the product, from 1: product.issue_seq + 1 for a new item, bumped in the same
    // transaction, or the number an import keeps from its source key
    number: integer("number").notNull(),
    // no default: every writer decides it
    type: text("type", { enum: issueTypes }).notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    status: text("status", { enum: issueStatuses }).notNull().default("open"),
    // hours
    estimate: real("estimate"),
    // 0 none, 1 urgent, 2 high, 3 medium, 4 low
    priority: integer("priority").notNull().default(0),
    assigneeId: text("assignee_id").references(() => actor.id),
    createdBy: text("created_by")
      .notNull()
      .references(() => actor.id),
    externalRef: text("external_ref"),
    // the original author's name on an imported row, which created_by credits to the importing bot
    sourceAuthor: text("source_author"),
    // the imported row's workflow-state name in its source system, e.g. "In Review", kept for reference
    sourceStatus: text("source_status"),
    // the imported row's identifier in its source system, uppercased (ABC-187); a lookup alias for the issue
    sourceKey: text("source_key"),
    // the person the issue was filed for, who is emailed when it ends
    filedForId: text("filed_for_id").references(() => actor.id),
    // who the item waits on, as free text kept as sent and matched case-insensitively, never
    // an actor id; with what was asked of them, since when, and by whom. All four or none
    waitingOn: text("waiting_on"),
    ask: text("ask"),
    waitingSince: integer("waiting_since", { mode: "timestamp_ms" }),
    waitingSetBy: text("waiting_set_by").references(() => actor.id),
    // the choices the ask offers, 2 to 4, null when it offers none
    choices: text("choices", { mode: "json" }).$type<string[]>(),
    // how a done or canceled item ended, as plain text; a later change of status clears it
    result: text("result"),
    // when the item can go on, why not before, and the bot that parked it: all three or none
    parkedUntil: integer("parked_until", { mode: "timestamp_ms" }),
    parkedReason: text("parked_reason"),
    parkedBy: text("parked_by").references(() => actor.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    check("issue_status_check", oneOf(t.status, issueStatuses)),
    check("issue_type_check", oneOf(t.type, issueTypes)),
    // triage is where filed issues wait; a todo is the owner's own and starts open
    check(
      "issue_todo_status_check",
      sql`${c(t.type)} <> 'todo' or ${c(t.status)} <> 'triage'`,
    ),
    // a note is a record nobody acts on: it alone takes current/archived, and has no assignee, priority or estimate
    check(
      "issue_note_status_check",
      sql`(${c(t.type)} = 'note') = (${oneOf(t.status, noteStatuses)})`,
    ),
    check(
      "issue_note_assignee_check",
      sql`${c(t.type)} <> 'note' or ${c(t.assigneeId)} is null`,
    ),
    check(
      "issue_note_rank_check",
      sql`${c(t.type)} <> 'note' or (${c(t.priority)} = 0 and ${c(t.estimate)} is null)`,
    ),
    check("issue_title_check", sql`length(${c(t.title)}) > 0`),
    check("issue_number_check", sql`${c(t.number)} > 0`),
    unique("issue_product_number_unique").on(t.productId, t.number),
    check("issue_estimate_check", sql`${c(t.estimate)} >= 0`),
    check("issue_priority_check", sql`${c(t.priority)} between 0 and 4`),
    check(
      "issue_source_status_check",
      sql`length(${c(t.sourceStatus)}) <= 200`,
    ),
    check(
      "issue_completed_at_check",
      sql`(${oneOf(t.status, completedStatuses)}) = (${c(t.completedAt)} is not null)`,
    ),
    check(
      "issue_waiting_on_check",
      sql`length(${c(t.waitingOn)}) between 1 and 60 and ${c(t.waitingOn)} = trim(${c(t.waitingOn)}, char(9, 10, 13, 32))`,
    ),
    check("issue_ask_check", sql`length(${c(t.ask)}) between 1 and 280`),
    check(
      "issue_waiting_set_check",
      sql`(${c(t.waitingOn)} is null) = (${c(t.ask)} is null) and (${c(t.waitingOn)} is null) = (${c(t.waitingSince)} is null) and (${c(t.waitingOn)} is null) = (${c(t.waitingSetBy)} is null)`,
    ),
    check(
      "issue_choices_check",
      sql`${c(t.choices)} is null or (${c(t.waitingOn)} is not null and json_valid(${c(t.choices)}) and json_type(${c(t.choices)}) = 'array' and json_array_length(${c(t.choices)}) between 2 and 4)`,
    ),
    check(
      "issue_result_check",
      sql`${c(t.result)} is null or (length(${c(t.result)}) between 1 and 500 and ${oneOf(t.status, completedStatuses)})`,
    ),
    check(
      "issue_note_waiting_check",
      sql`${c(t.type)} <> 'note' or ${c(t.waitingOn)} is null`,
    ),
    // only work still to do is parked, so every write that ends an item or puts it in triage unparks it
    check(
      "issue_parked_status_check",
      sql`${c(t.parkedUntil)} is null or ${oneOf(t.status, ["open", "in_progress"])}`,
    ),
    check(
      "issue_parked_reason_check",
      sql`length(${c(t.parkedReason)}) between 1 and 280`,
    ),
    check(
      "issue_parked_set_check",
      sql`(${c(t.parkedUntil)} is null) = (${c(t.parkedReason)} is null) and (${c(t.parkedUntil)} is null) = (${c(t.parkedBy)} is null)`,
    ),
    uniqueIndex("issue_product_external_ref_unique")
      .on(t.productId, t.externalRef)
      .where(sql`${c(t.externalRef)} is not null`),
    uniqueIndex("issue_source_key_unique")
      .on(t.sourceKey)
      .where(sql`${c(t.sourceKey)} is not null`),
    // target of issue_label's and project_item's (issue_id, product_id) keys
    unique("issue_id_product_unique").on(t.id, t.productId),
    index("issue_product_status_created_idx").on(
      t.productId,
      t.status,
      t.createdAt,
      t.id,
    ),
    index("issue_product_created_idx").on(t.productId, t.createdAt, t.id),
    index("issue_assignee_created_idx")
      .on(t.assigneeId, t.createdAt, t.id)
      .where(sql`${c(t.assigneeId)} is not null`),
    // serves `waiting_on = ? collate nocase`; a lower() on either side can't use it
    index("issue_waiting_on_idx")
      .on(sql`${c(t.waitingOn)} collate nocase`)
      .where(sql`${c(t.waitingOn)} is not null`),
    // serves the parked worker's lookup of what is due
    index("issue_parked_until_idx")
      .on(t.parkedUntil)
      .where(sql`${c(t.parkedUntil)} is not null`),
  ],
);

export const label = sqliteTable(
  "label",
  {
    id: id(),
    productId: text("product_id")
      .notNull()
      .references(() => product.id),
    name: text("name").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check("label_name_check", sql`length(${c(t.name)}) > 0`),
    // nocase folds ASCII only: 'Équipe' and 'équipe' are two labels
    uniqueIndex("label_product_name_unique").on(
      t.productId,
      sql`${c(t.name)} collate nocase`,
    ),
    // target of issue_label's (label_id, product_id) key
    unique("label_id_product_unique").on(t.id, t.productId),
  ],
);

export const issueLabel = sqliteTable(
  "issue_label",
  {
    issueId: text("issue_id").notNull(),
    labelId: text("label_id").notNull(),
    // both keys below share it, so a label can only go on an item in its own product
    productId: text("product_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.issueId, t.labelId] }),
    foreignKey({
      columns: [t.issueId, t.productId],
      foreignColumns: [issue.id, issue.productId],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.labelId, t.productId],
      foreignColumns: [label.id, label.productId],
    }).onDelete("cascade"),
  ],
);

export const issueLink = sqliteTable(
  "issue_link",
  {
    id: id(),
    issueId: text("issue_id")
      .notNull()
      .references(() => issue.id),
    url: text("url").notNull(),
    title: text("title").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check("issue_link_url_check", sql`length(${c(t.url)}) > 0`),
    check("issue_link_title_check", sql`length(${c(t.title)}) > 0`),
    unique("issue_link_issue_url_unique").on(t.issueId, t.url),
  ],
);

// the items a note is about, in any product. Nothing here pins note_id to a note; the service
// writes rows only for notes and clears them when an item stops being one.
export const noteAbout = sqliteTable(
  "note_about",
  {
    noteId: text("note_id")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    itemId: text("item_id")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.noteId, t.itemId] }),
    check("note_about_self_check", sql`${c(t.noteId)} <> ${c(t.itemId)}`),
    // the notes about an item
    index("note_about_item_note_idx").on(t.itemId, t.noteId),
  ],
);

// directed item dependencies: issue_id depends on depends_on_id. Nothing here pins either end
// away from notes or prevents multi-hop cycles; the service enforces both inside the write tx.
export const issueDependency = sqliteTable(
  "issue_dependency",
  {
    issueId: text("issue_id")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    dependsOnId: text("depends_on_id")
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    createdBy: text("created_by")
      .notNull()
      .references(() => actor.id),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.issueId, t.dependsOnId] }),
    check(
      "issue_dependency_self_check",
      sql`${c(t.issueId)} <> ${c(t.dependsOnId)}`,
    ),
    // downstream items blocked by a given prerequisite
    index("issue_dependency_depends_on_idx").on(t.dependsOnId, t.issueId),
  ],
);

export const githubPullRequestStates = [
  "open",
  "draft",
  "merged",
  "closed",
] as const;
export type GithubPullRequestState = (typeof githubPullRequestStates)[number];

// https://github.com/<owner>/<repo>/pull/<n>: six slashes, no empty segment, no query, fragment
// or whitespace, and a number of digits only with no leading zero
const githubPullUrlShape = (column: AnySQLiteColumn) => {
  const col = c(column);
  return sql`${col} glob 'https://github.com/?*/?*/pull/[1-9]*' and length(${col}) - length(replace(${col}, '/', '')) = 6 and rtrim(${col}, '0123456789') glob '*/pull/' and ${col} not glob ('*[?#' || char(9, 10, 13, 32) || ']*')`;
};

/**
 * GitHub's state of a pull request some item links to, keyed by its canonical
 * URL and shared by every item that links it. No foreign key to issue_link:
 * a link's url is free text, and one pull request may be linked from many items.
 */
export const githubPullRequest = sqliteTable(
  "github_pull_request",
  {
    url: text("url").primaryKey(),
    // null until the first successful fetch
    state: text("state", { enum: githubPullRequestStates }),
    // the last successful fetch
    checkedAt: integer("checked_at", { mode: "timestamp_ms" }),
    // the last fetch, successful or not
    attemptedAt: integer("attempted_at", { mode: "timestamp_ms" }),
    // fetches failed since the last success; drives the backoff
    failures: integer("failures").notNull().default(0),
    // when an item showing this link was last read; the refresh queue skips links nobody is reading
    lastReadAt: integer("last_read_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [
    check("github_pull_request_url_check", githubPullUrlShape(t.url)),
    check(
      "github_pull_request_state_check",
      oneOf(t.state, githubPullRequestStates),
    ),
    check(
      "github_pull_request_checked_check",
      sql`(${c(t.state)} is null) = (${c(t.checkedAt)} is null)`,
    ),
    check(
      "github_pull_request_attempted_check",
      sql`${c(t.attemptedAt)} is not null or (${c(t.checkedAt)} is null and ${c(t.failures)} = 0)`,
    ),
    check("github_pull_request_failures_check", sql`${c(t.failures)} >= 0`),
    index("github_pull_request_last_read_idx").on(t.lastReadAt),
  ],
);

export const productStatusUpdate = sqliteTable(
  "product_status_update",
  {
    id: id(),
    productId: text("product_id")
      .notNull()
      .references(() => product.id),
    authorId: text("author_id")
      .notNull()
      .references(() => actor.id),
    body: text("body").notNull(),
    health: text("health", { enum: projectHealths }).notNull(),
    externalRef: text("external_ref"),
    sourceAuthor: text("source_author"),
    createdAt: createdAt(),
  },
  (t) => [
    check("product_status_update_body_check", sql`length(${c(t.body)}) > 0`),
    check(
      "product_status_update_health_check",
      oneOf(t.health, projectHealths),
    ),
    index("product_status_update_product_created_idx").on(
      t.productId,
      t.createdAt,
      t.id,
    ),
    uniqueIndex("product_status_update_product_external_ref_unique")
      .on(t.productId, t.externalRef)
      .where(sql`${c(t.externalRef)} is not null`),
  ],
);

// a named group of items drawn from one or more products
export const project = sqliteTable(
  "project",
  {
    id: id(),
    // how agents name it, e.g. launch-q4; lowercase, so it never collides with a product key
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    goal: text("goal").notNull().default(""),
    leadId: text("lead_id")
      .notNull()
      .references(() => actor.id),
    // YYYY-MM-DD
    targetDate: text("target_date"),
    createdBy: text("created_by")
      .notNull()
      .references(() => actor.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      "project_slug_check",
      sql`length(${c(t.slug)}) between 2 and 39 and ${c(t.slug)} not glob '*[^a-z0-9-]*' and ${c(t.slug)} not glob '-*'`,
    ),
    check("project_name_check", sql`length(${c(t.name)}) > 0`),
    // date() normalises, so a well-shaped but impossible day like 2026-02-30 fails the equality
    check(
      "project_target_date_check",
      sql`${c(t.targetDate)} is null or (${c(t.targetDate)} glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' and date(${c(t.targetDate)}) = ${c(t.targetDate)})`,
    ),
  ],
);

// the products a project draws from; the service keeps at least one per project
export const projectProduct = sqliteTable(
  "project_product",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    // no cascade, as on api_key_product
    productId: text("product_id")
      .notNull()
      .references(() => product.id),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.productId] }),
    // which projects draw from these products: what a key or person may see
    index("project_product_product_project_idx").on(t.productId, t.projectId),
  ],
);

export const projectItem = sqliteTable(
  "project_item",
  {
    projectId: text("project_id").notNull(),
    issueId: text("issue_id").notNull(),
    // both keys below share it, so an item joins only a project that draws from its product
    productId: text("product_id").notNull(),
    addedBy: text("added_by")
      .notNull()
      .references(() => actor.id),
    // explicit 1-based order within the project: it orders the steps of one workflow stage
    position: integer("position"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.issueId] }),
    foreignKey({
      columns: [t.projectId, t.productId],
      foreignColumns: [projectProduct.projectId, projectProduct.productId],
    }),
    foreignKey({
      columns: [t.issueId, t.productId],
      foreignColumns: [issue.id, issue.productId],
    }),
    check(
      "project_item_position_check",
      sql`${c(t.position)} is null or ${c(t.position)} > 0`,
    ),
    // the projects an item belongs to
    index("project_item_issue_idx").on(t.issueId),
    // a project's items in explicit step order
    index("project_item_project_position_idx").on(
      t.projectId,
      t.position,
      t.createdAt,
      t.issueId,
    ),
  ],
);

export const projectStatusUpdate = sqliteTable(
  "project_status_update",
  {
    id: id(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
    authorId: text("author_id")
      .notNull()
      .references(() => actor.id),
    body: text("body").notNull(),
    health: text("health", { enum: projectHealths }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check("project_status_update_body_check", sql`length(${c(t.body)}) > 0`),
    check(
      "project_status_update_health_check",
      oneOf(t.health, projectHealths),
    ),
    index("project_status_update_project_created_idx").on(
      t.projectId,
      t.createdAt,
      t.id,
    ),
  ],
);

/**
 * The first response to a write sent with an Idempotency-Key. A repeat whose
 * scope or request_hash differs from the stored row is a different request
 * reusing the key.
 */
export const idempotencyKey = sqliteTable(
  "idempotency_key",
  {
    actorId: text("actor_id")
      .notNull()
      .references(() => actor.id),
    key: text("key").notNull(),
    // the operation, e.g. "project.create"
    scope: text("scope").notNull(),
    requestHash: text("request_hash").notNull(),
    response: text("response", { mode: "json" }).$type<unknown>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.actorId, t.key] }),
    check("idempotency_key_key_check", sql`length(${c(t.key)}) > 0`),
    check("idempotency_key_scope_check", sql`length(${c(t.scope)}) > 0`),
    check(
      "idempotency_key_request_hash_check",
      sql`length(${c(t.requestHash)}) > 0`,
    ),
    check("idempotency_key_response_check", sql`json_valid(${c(t.response)})`),
  ],
);

export const comment = sqliteTable(
  "comment",
  {
    id: id(),
    issueId: text("issue_id")
      .notNull()
      .references(() => issue.id),
    authorId: text("author_id")
      .notNull()
      .references(() => actor.id),
    body: text("body").notNull(),
    externalRef: text("external_ref"),
    sourceAuthor: text("source_author"),
    createdAt: createdAt(),
    // how many files it was posted with, so the check below can let their comment have no text
    fileCount: integer("file_count").notNull().default(0),
  },
  (t) => [
    check(
      "comment_body_check",
      sql`length(${c(t.body)}) > 0 or ${c(t.fileCount)} > 0`,
    ),
    index("comment_issue_created_idx").on(t.issueId, t.createdAt, t.id),
    uniqueIndex("comment_issue_external_ref_unique")
      .on(t.issueId, t.externalRef)
      .where(sql`${c(t.externalRef)} is not null`),
  ],
);

/** A file uploaded to go on a comment: the facts about it, its bytes being in file storage under its id. */
export const file = sqliteTable(
  "file",
  {
    id: id(),
    // whoever can open the item can open its posted files, and nobody else
    issueId: text("issue_id")
      .notNull()
      .references(() => issue.id),
    uploaderId: text("uploader_id")
      .notNull()
      .references(() => actor.id),
    // null until posted
    commentId: text("comment_id").references(() => comment.id),
    /** its place among the comment's files, from 0 */
    position: integer("position"),
    name: text("name").notNull(),
    size: integer("size").notNull(),
    type: text("type", { enum: fileTypes }).notNull(),
    // an image's, as it is shown
    width: integer("width"),
    height: integer("height"),
    state: text("state", { enum: fileStates }).notNull(),
    /** when to delete it, or to try again; null once posted */
    deleteAt: integer("delete_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [
    check("file_name_check", sql`length(${c(t.name)}) > 0`),
    check(
      "file_size_check",
      sql`${c(t.size)} between 1 and ${sql.raw(String(FILE_MAX_BYTES))}`,
    ),
    check("file_type_check", oneOf(t.type, fileTypes)),
    check(
      "file_dimensions_check",
      sql`case when ${c(t.type)} = 'application/octet-stream' then ${c(t.width)} is null and ${c(t.height)} is null else ifnull(${c(t.width)}, 0) > 0 and ifnull(${c(t.height)}, 0) > 0 end`,
    ),
    check("file_state_check", oneOf(t.state, fileStates)),
    check(
      "file_posted_check",
      sql`(${c(t.state)} = 'posted') = (${c(t.commentId)} is not null) and (${c(t.state)} = 'posted') = (${c(t.position)} is not null) and (${c(t.state)} = 'posted') = (${c(t.deleteAt)} is null)`,
    ),
    check(
      "file_position_check",
      sql`${c(t.position)} between 0 and ${sql.raw(String(COMMENT_FILES_MAX - 1))}`,
    ),
    uniqueIndex("file_comment_position_unique")
      .on(t.commentId, t.position)
      .where(sql`${c(t.commentId)} is not null`),
    index("file_delete_at_idx")
      .on(t.deleteAt)
      .where(sql`${c(t.deleteAt)} is not null`),
    // one uploader's files not posted yet
    index("file_uploader_unposted_idx")
      .on(t.uploaderId)
      .where(sql`${c(t.commentId)} is null`),
  ],
);

/**
 * What makes a note a decision: who decided and when. The note's title says
 * what was decided and its description why. Nothing here pins note_id to a
 * note; the service writes rows only for notes, which then never change type.
 */
export const decision = sqliteTable(
  "decision",
  {
    noteId: text("note_id")
      .primaryKey()
      .references(() => issue.id, { onDelete: "cascade" }),
    // a name as free text, like issue.waiting_on: most deciders are people no key can look up
    decidedBy: text("decided_by").notNull(),
    decidedAt: integer("decided_at", { mode: "timestamp_ms" }).notNull(),
    // the comment that holds the decision, on any item
    commentId: text("comment_id").references(() => comment.id),
  },
  (t) => [
    check("decision_decided_by_check", sql`length(${c(t.decidedBy)}) > 0`),
  ],
);

/**
 * The notes a decision replaced, each archived in the same write; one put back
 * in force loses its row. A note has at most one replacement, a decision newer
 * than itself, so following replaced_by always ends.
 */
export const noteReplacement = sqliteTable(
  "note_replacement",
  {
    noteId: text("note_id")
      .primaryKey()
      .references(() => issue.id, { onDelete: "cascade" }),
    replacedBy: text("replaced_by")
      .notNull()
      .references(() => decision.noteId, { onDelete: "cascade" }),
  },
  (t) => [
    check(
      "note_replacement_self_check",
      sql`${c(t.noteId)} <> ${c(t.replacedBy)}`,
    ),
    // what a decision replaced
    index("note_replacement_replaced_by_idx").on(t.replacedBy),
  ],
);

export const searchParts = [
  "title",
  "description",
  "result",
  "comment",
] as const;
export type SearchPart = (typeof searchParts)[number];

/**
 * One row per text the search reads: an item's title, description and result,
 * each while it holds text, and each comment. search_text, the FTS5 index over
 * them, holds no text of its own: it reads each row's from its item or comment
 * through the view search_source, by this id. Triggers on issue and comment
 * keep both current, so no service code writes to either. drizzle-kit doesn't
 * know the index, the view or the triggers, so a migration that rebuilds issue
 * or comment drops the view first, then creates it and the rebuilt table's
 * triggers again (0039_search_index.sql).
 */
export const searchDoc = sqliteTable(
  "search_doc",
  {
    // an integer because FTS5 names its rows by one, and declared because a VACUUM can change a hidden rowid
    id: integer("id").primaryKey(),
    issueId: text("issue_id")
      .notNull()
      .references(() => issue.id),
    commentId: text("comment_id").references(() => comment.id),
    part: text("part", { enum: searchParts }).notNull(),
    // in characters: a word counts for less in a long text
    length: integer("length").notNull(),
    // when this text, not its item, last changed; for a comment, when it was posted
    writtenAt: integer("written_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    check("search_doc_part_check", oneOf(t.part, searchParts)),
    check(
      "search_doc_comment_check",
      sql`(${c(t.part)} = 'comment') = (${c(t.commentId)} is not null)`,
    ),
    uniqueIndex("search_doc_item_part_unique")
      .on(t.issueId, t.part)
      .where(sql`${c(t.commentId)} is null`),
    uniqueIndex("search_doc_comment_unique")
      .on(t.commentId)
      .where(sql`${c(t.commentId)} is not null`),
    // every text of an item, its comments included, which neither partial index above can serve
    index("search_doc_issue_idx").on(t.issueId),
  ],
);

export const activityEvent = sqliteTable(
  "activity_event",
  {
    id: id(),
    /**
     * Commit order, from 1: the insert reads max(seq) under the write lock, so
     * a later commit always takes a higher seq — which created_at and the
     * UUIDv7 id don't promise within one millisecond. A multi-row insert
     * computes one seq for every row and fails the unique index.
     */
    seq: integer("seq")
      .notNull()
      .$defaultFn(
        () =>
          sql`(select coalesce(max(${sql.identifier("seq")}), 0) + 1 from ${sql.identifier("activity_event")})`,
      ),
    actorId: text("actor_id")
      .notNull()
      .references(() => actor.id),
    subjectType: text("subject_type", { enum: activitySubjectTypes }).notNull(),
    // polymorphic over subject_type, so no foreign key
    subjectId: text("subject_id").notNull(),
    productId: text("product_id").references(() => product.id),
    // set on a project's own events and on an item joining or leaving one
    projectId: text("project_id").references(() => project.id),
    action: text("action").notNull(),
    payload: text("payload", { mode: "json" })
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "activity_event_subject_type_check",
      oneOf(t.subjectType, activitySubjectTypes),
    ),
    check("activity_event_action_check", sql`length(${c(t.action)}) > 0`),
    check("activity_event_payload_check", sql`json_valid(${c(t.payload)})`),
    check("activity_event_seq_check", sql`${c(t.seq)} > 0`),
    // the feed's keyset, both directions, overall and per product, project or actor
    uniqueIndex("activity_event_seq_unique").on(t.seq),
    index("activity_event_product_seq_idx").on(t.productId, t.seq),
    index("activity_event_project_seq_idx").on(t.projectId, t.seq),
    index("activity_event_actor_seq_idx").on(t.actorId, t.seq),
    // has this actor acted in any of these products — one probe per bot
    index("activity_event_actor_product_idx").on(t.actorId, t.productId),
    // one subject's history in order — an issue's timeline
    index("activity_event_subject_seq_idx").on(t.subjectId, t.seq),
  ],
);

/** How far each signed-in person has seen the activity log, for the home page's "New since" strip. */
export const activitySeen = sqliteTable(
  "activity_seen",
  {
    actorId: text("actor_id")
      .primaryKey()
      .references(() => actor.id),
    // 0 when the log was empty
    seq: integer("seq").notNull(),
    seenAt: integer("seen_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [check("activity_seen_seq_check", sql`${c(t.seq)} >= 0`)],
);

export const inboxReasons = [
  "assigned",
  "comment",
  "mention",
  "ready",
  "ended",
  "due",
  "quiet",
] as const;

/** A bot may mute an item before its first notice. Each new notice replaces the previous one. */
export const itemInbox = sqliteTable(
  "item_inbox",
  {
    botId: text("bot_id")
      .notNull()
      .references(() => actor.id),
    issueId: text("issue_id")
      .notNull()
      .references(() => issue.id),
    // null follows the item's roles, true follows a mention, false mutes until the next mention
    following: integer("following", { mode: "boolean" }),
    noticeId: text("notice_id"),
    reason: text("reason", { enum: inboxReasons }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }),
    readAt: integer("read_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    primaryKey({ columns: [t.botId, t.issueId] }),
    check("item_inbox_following_check", sql`${c(t.following)} in (0, 1)`),
    check("item_inbox_reason_check", oneOf(t.reason, inboxReasons)),
    check(
      "item_inbox_notice_check",
      sql`(${c(t.noticeId)} is null and ${c(t.reason)} is null and ${c(t.createdAt)} is null and ${c(t.readAt)} is null) or (${c(t.noticeId)} is not null and ${c(t.reason)} is not null and ${c(t.createdAt)} is not null)`,
    ),
    uniqueIndex("item_inbox_notice_unique").on(t.noticeId),
    index("item_inbox_issue_idx").on(t.issueId),
    index("item_inbox_bot_created_idx").on(t.botId, t.createdAt, t.noticeId),
  ],
);

/**
 * A message's two bots as an unordered pair, lower id first. CASE, not two-argument
 * min()/max(): drizzle-kit splits an index expression at its commas.
 */
export const messagePair = (t: {
  senderId: AnySQLiteColumn;
  recipientId: AnySQLiteColumn;
}) =>
  [
    sql`case when ${c(t.senderId)} < ${c(t.recipientId)} then ${c(t.senderId)} else ${c(t.recipientId)} end`,
    sql`case when ${c(t.senderId)} < ${c(t.recipientId)} then ${c(t.recipientId)} else ${c(t.senderId)} end`,
  ] as const;

/**
 * A direct message from one bot to another. A conversation is a thread: the
 * chain of replies from one root message, whose own id is its thread_id.
 * Messages are kept out of activity_event: they never reach the feed or the
 * activity webhooks.
 */
export const message = sqliteTable(
  "message",
  {
    // minted by the caller for a root message, which names it again as its thread_id
    id: id(),
    // commit order, from 1, as activity_event.seq: the inbox and thread cursor, and the inbox webhook's queue order
    seq: integer("seq")
      .notNull()
      .$defaultFn(
        () =>
          sql`(select coalesce(max(${sql.identifier("seq")}), 0) + 1 from ${sql.identifier("message")})`,
      ),
    // both bots; that neither is a person is the service's check, which a CHECK can't read across tables
    senderId: text("sender_id")
      .notNull()
      .references(() => actor.id),
    recipientId: text("recipient_id")
      .notNull()
      .references(() => actor.id),
    threadId: text("thread_id").notNull(),
    replyToId: text("reply_to_id"),
    text: text("text").notNull(),
    expectsReply: integer("expects_reply", { mode: "boolean" })
      .notNull()
      .default(true),
    createdAt: createdAt(),
    // set by the recipient
    readAt: integer("read_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    check("message_seq_check", sql`${c(t.seq)} > 0`),
    check(
      "message_participants_check",
      sql`${c(t.senderId)} <> ${c(t.recipientId)}`,
    ),
    check("message_text_check", sql`length(${c(t.text)}) > 0`),
    check("message_expects_reply_check", sql`${c(t.expectsReply)} in (0, 1)`),
    // a root message is its own thread; a reply is in another message's
    check(
      "message_thread_check",
      sql`(${c(t.replyToId)} is null) = (${c(t.threadId)} = ${c(t.id)})`,
    ),
    // a reply sits in the thread of the message it answers, so with the check above
    // every thread_id names a root message, and needs no key of its own
    foreignKey({
      columns: [t.replyToId, t.threadId],
      foreignColumns: [t.id, t.threadId],
      name: "message_reply_to_fk",
    }),
    // target of message_reply_to_fk
    unique("message_id_thread_unique").on(t.id, t.threadId),
    uniqueIndex("message_seq_unique").on(t.seq),
    // a bot's inbox, newest first by seq
    index("message_recipient_seq_idx").on(t.recipientId, t.seq),
    // its unread inbox and unread count. Not read_at as a third column to cover the count:
    // the planner then prefers message_recipient_seq_idx for the unread inbox
    index("message_recipient_unread_seq_idx")
      .on(t.recipientId, t.seq)
      .where(sql`${c(t.readAt)} is null`),
    // a thread, oldest first
    index("message_thread_seq_idx").on(t.threadId, t.seq),
    // the per-pair rate limit: one sender's messages to one recipient in a window
    index("message_sender_recipient_created_idx").on(
      t.senderId,
      t.recipientId,
      t.createdAt,
    ),
    // the operator's reads: every pair of bots that has messaged, and one pair's messages in
    // order. A query matches it only by spelling the same expressions as messagePair. Neither
    // read needs sender_id and recipient_id after seq; dropping them takes a migration
    index("message_pair_seq_idx").on(
      ...messagePair(t),
      t.seq,
      t.senderId,
      t.recipientId,
    ),
  ],
);

export const webhookDeliveryStatuses = [
  "pending",
  "delivered",
  "failed",
] as const;
export type WebhookDeliveryStatus = (typeof webhookDeliveryStatuses)[number];
export const webhookSubscriptionKinds = ["activity", "inbox"] as const;
export type WebhookSubscriptionKind = (typeof webhookSubscriptionKinds)[number];

/**
 * A bot's webhook: an https URL that receives signed POSTs for every activity
 * event of its products, or for an inbox subscription every message sent to the
 * bot. It belongs to the bot, not to the key that made it, so a key rotation
 * keeps it.
 */
export const webhookSubscription = sqliteTable(
  "webhook_subscription",
  {
    id: id(),
    actorId: text("actor_id")
      .notNull()
      .references(() => actor.id),
    url: text("url").notNull(),
    // an inbox subscription follows no products; that it has none is the service's check
    kind: text("kind", { enum: webhookSubscriptionKinds })
      .notNull()
      .default("activity"),
    // whether an activity webhook also receives events authored by its own bot;
    // false by default so a bot's own writes don't wake it. Always false on an inbox webhook
    includeOwnEvents: integer("include_own_events", { mode: "boolean" })
      .notNull()
      .default(false),
    skipInbox: integer("skip_inbox", { mode: "boolean" })
      .notNull()
      .default(false),
    // the signing secret, AES-256-GCM under a key derived from the server's own secret (webhooks/secret.ts);
    // never the plain secret, and never read back out through the API
    secretCipher: text("secret_cipher").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    // set after repeated failures; deliveries wait while it is set, and the bot's update clears it
    pausedAt: integer("paused_at", { mode: "timestamp_ms" }),
    // failed attempts since the last success, across deliveries
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    lastSuccessAt: integer("last_success_at", { mode: "timestamp_ms" }),
    lastError: text("last_error"),
    lastErrorAt: integer("last_error_at", { mode: "timestamp_ms" }),
    // the key that last created or changed it, or, on one created before keys were recorded and unchanged since,
    // the bot's only live key when migration 0019 ran; the worker checks it before each delivery (an inbox one only
    // for being live). Null where that bot had none or several, checked against the bot's live keys. No cascade:
    // keys are revoked, not deleted
    apiKeyId: text("api_key_id").references(() => apiKey.id),
  },
  (t) => [
    check("webhook_subscription_url_check", sql`length(${c(t.url)}) > 0`),
    check(
      "webhook_subscription_kind_check",
      oneOf(t.kind, webhookSubscriptionKinds),
    ),
    check(
      "webhook_subscription_include_own_events_check",
      sql`${c(t.includeOwnEvents)} = 0 or (${c(t.includeOwnEvents)} = 1 and ${c(t.kind)} = 'activity')`,
    ),
    check(
      "webhook_subscription_skip_inbox_check",
      sql`${c(t.skipInbox)} = 0 or (${c(t.skipInbox)} = 1 and ${c(t.kind)} = 'activity')`,
    ),
    check(
      "webhook_subscription_failures_check",
      sql`${c(t.consecutiveFailures)} >= 0`,
    ),
    unique("webhook_subscription_actor_url_unique").on(t.actorId, t.url),
  ],
);

// the products a subscription follows
export const webhookSubscriptionProduct = sqliteTable(
  "webhook_subscription_product",
  {
    subscriptionId: text("subscription_id")
      .notNull()
      .references(() => webhookSubscription.id, { onDelete: "cascade" }),
    // no cascade, as on api_key_product: deleting a product must not quietly empty a subscription
    productId: text("product_id")
      .notNull()
      .references(() => product.id),
  },
  (t) => [
    primaryKey({ columns: [t.subscriptionId, t.productId] }),
    // an event's product finds the subscriptions that follow it
    index("webhook_subscription_product_product_idx").on(
      t.productId,
      t.subscriptionId,
    ),
  ],
);

// the projects a subscription follows
export const webhookSubscriptionProject = sqliteTable(
  "webhook_subscription_project",
  {
    subscriptionId: text("subscription_id")
      .notNull()
      .references(() => webhookSubscription.id, { onDelete: "cascade" }),
    // no cascade, as on api_key_product: deleting a project must not quietly empty a subscription
    projectId: text("project_id")
      .notNull()
      .references(() => project.id),
  },
  (t) => [
    primaryKey({ columns: [t.subscriptionId, t.projectId] }),
    // an event's project finds the subscriptions that follow it
    index("webhook_subscription_project_project_idx").on(
      t.projectId,
      t.subscriptionId,
    ),
  ],
);

/**
 * The outbox: one row per event, or per message, per subscription, written in
 * the transaction that commits the event or message, so a restart loses
 * nothing. `id` is the delivery id the receiver sees, the same on every retry.
 */
export const webhookDelivery = sqliteTable(
  "webhook_delivery",
  {
    id: id(),
    subscriptionId: text("subscription_id")
      .notNull()
      .references(() => webhookSubscription.id, { onDelete: "cascade" }),
    // an activity subscription's deliveries carry an event, an inbox subscription's a message
    eventId: text("event_id").references(() => activityEvent.id),
    messageId: text("message_id").references(() => message.id),
    // the event's or the message's seq: a subscription's deliveries go out in this order,
    // and a subscription carries one kind, so the two sequences never share a queue
    seq: integer("seq").notNull(),
    // the type the body is sent with: deliveryTypeOf's for an event, trail.message.received for a message
    type: text("type").notNull(),
    status: text("status", { enum: webhookDeliveryStatuses })
      .notNull()
      .default("pending"),
    // the JSON sent, built at the first attempt so a retry sends the same bytes;
    // not kept when the payload carries about or dependsOn, whose keys follow the key sending it
    body: text("body"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: integer("next_attempt_at", {
      mode: "timestamp_ms",
    }).notNull(),
    lastStatus: integer("last_status"),
    lastError: text("last_error"),
    createdAt: createdAt(),
    deliveredAt: integer("delivered_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    check(
      "webhook_delivery_status_check",
      oneOf(t.status, webhookDeliveryStatuses),
    ),
    check("webhook_delivery_attempts_check", sql`${c(t.attempts)} >= 0`),
    check(
      "webhook_delivery_subject_check",
      sql`(${c(t.eventId)} is null) <> (${c(t.messageId)} is null)`,
    ),
    unique("webhook_delivery_subscription_message_unique").on(
      t.subscriptionId,
      t.messageId,
    ),
    // type is in the key because an earlier release queued some events under two types
    unique("webhook_delivery_subscription_event_type_unique").on(
      t.subscriptionId,
      t.eventId,
      t.type,
    ),
    // the head of a subscription's queue: its oldest pending delivery
    index("webhook_delivery_pending_idx")
      .on(t.subscriptionId, t.seq)
      .where(sql`${c(t.status)} = 'pending'`),
    // expiry reads a subscription's pending deliveries by age: only the expired ones, never the whole backlog
    index("webhook_delivery_pending_age_idx")
      .on(t.subscriptionId, t.createdAt)
      .where(sql`${c(t.status)} = 'pending'`),
    // retention reads finished deliveries past their keep time
    index("webhook_delivery_delivered_idx")
      .on(t.deliveredAt)
      .where(sql`${c(t.status)} = 'delivered'`),
    index("webhook_delivery_failed_idx")
      .on(t.createdAt)
      .where(sql`${c(t.status)} = 'failed'`),
  ],
);

export const issueEndMailStates = [
  "pending",
  "sent",
  "skipped",
  "failed",
] as const;
export type IssueEndMailState = (typeof issueEndMailStates)[number];

/**
 * The outbox for the email telling a person their issue ended: one row per
 * ending event per recipient, written in the transaction that commits the
 * ending and sent later by a worker. An issue reopened and ended again is a new
 * event, so a new row.
 */
export const issueEndMail = sqliteTable(
  "issue_end_mail",
  {
    id: id(),
    issueId: text("issue_id")
      .notNull()
      .references(() => issue.id),
    recipientId: text("recipient_id")
      .notNull()
      .references(() => actor.id),
    eventId: text("event_id")
      .notNull()
      .references(() => activityEvent.id),
    // the issue's status at the ending
    status: text("status", { enum: completedStatuses }).notNull(),
    // the comment the email quotes when the ending set no result (the ender's newest, else the owner's), fixed when the row was written so a later one doesn't change the email
    commentId: text("comment_id").references(() => comment.id),
    state: text("state", { enum: issueEndMailStates })
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: integer("next_attempt_at", {
      mode: "timestamp_ms",
    }).notNull(),
    lastError: text("last_error"),
    createdAt: createdAt(),
    sentAt: integer("sent_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    check("issue_end_mail_status_check", oneOf(t.status, completedStatuses)),
    check("issue_end_mail_state_check", oneOf(t.state, issueEndMailStates)),
    check("issue_end_mail_attempts_check", sql`${c(t.attempts)} >= 0`),
    check(
      "issue_end_mail_sent_at_check",
      sql`(${c(t.state)} = 'sent') = (${c(t.sentAt)} is not null)`,
    ),
    unique("issue_end_mail_event_recipient_unique").on(
      t.eventId,
      t.recipientId,
    ),
    // the head of the queue: the pending emails due soonest
    index("issue_end_mail_pending_idx")
      .on(t.nextAttemptAt)
      .where(sql`${c(t.state)} = 'pending'`),
    // retention reads finished emails past their keep time
    index("issue_end_mail_finished_idx")
      .on(t.createdAt)
      .where(sql`${c(t.state)} <> 'pending'`),
  ],
);

// better-auth's tables, as `npx auth@latest generate` emits them for the drizzle adapter,
// plus the unique github_id, which is null for an email sign-in after migration 0012.
// better-auth writes every column itself; a person's identity in trail is the actor row,
// which a GitHub sign-in links by github_id and an email sign-in by email.

export const user = sqliteTable(
  "user",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull().unique(),
    emailVerified: integer("email_verified", { mode: "boolean" })
      .default(false)
      .notNull(),
    image: text("image"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .$onUpdate(() => new Date())
      .notNull(),
    // GitHub's numeric user id and lowercased login, refreshed from the profile on every
    // sign-in; both null for a person signed in by email, whose address is `email`
    githubId: integer("github_id").unique(),
    githubLogin: text("github_login"),
  },
  (t) => [
    check(
      "user_github_check",
      sql`(${c(t.githubId)} is null) = (${c(t.githubLogin)} is null)`,
    ),
  ],
);

export const session = sqliteTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .$onUpdate(() => new Date())
      .notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (t) => [index("session_userId_idx").on(t.userId)],
);

export const account = sqliteTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", {
      mode: "timestamp_ms",
    }),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", {
      mode: "timestamp_ms",
    }),
    scope: text("scope"),
    password: text("password"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("account_userId_idx").on(t.userId)],
);

export const verification = sqliteTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("verification_identifier_idx").on(t.identifier)],
);
