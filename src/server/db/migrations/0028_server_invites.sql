CREATE TABLE `server_invite` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`token_prefix` text NOT NULL,
	`token_hash` text NOT NULL,
	`ceiling` text NOT NULL,
	`max_bots` integer,
	`expires_at` integer NOT NULL,
	`revoked_at` integer,
	`keys_revoked_at` integer,
	`created_by_actor_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`created_by_actor_id`) REFERENCES `actor`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "server_invite_name_check" CHECK(length("name") between 1 and 80 and "name" = trim("name", char(9, 10, 13, 32))),
	CONSTRAINT "server_invite_token_prefix_check" CHECK(length("token_prefix") = 8 and "token_prefix" not glob '*[^0-9a-f]*'),
	CONSTRAINT "server_invite_token_hash_check" CHECK(length("token_hash") = 64 and "token_hash" not glob '*[^0-9a-f]*'),
	CONSTRAINT "server_invite_ceiling_check" CHECK(case when not json_valid("ceiling") then 0 else json_type("ceiling") = 'object' end),
	CONSTRAINT "server_invite_max_bots_check" CHECK("max_bots" is null or "max_bots" >= 1)
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `server_invite_token_prefix_unique` ON `server_invite` (`token_prefix`);--> statement-breakpoint
-- bot_access_request's CHECKs change, so drizzle-kit rebuilds it; nothing references it. The
-- copy selects NULL for the three new columns, which the old table does not have.
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_bot_access_request` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`user_code` text,
	`poll_token_hash` text NOT NULL,
	`failed_code_attempts` integer DEFAULT 0 NOT NULL,
	`requested_name` text,
	`requested_label` text,
	`requested_title` text,
	`approved_name` text,
	`actor_id` text,
	`api_key_id` text,
	`requested_scope` text NOT NULL,
	`approved_scope` text,
	`decided_by_actor_id` text,
	`decided_at` integer,
	`claimed_at` integer,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`invite_id` text,
	`invite_max_bots` integer,
	`invite_ttl_days` integer,
	FOREIGN KEY (`actor_id`) REFERENCES `actor`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`api_key_id`) REFERENCES `api_key`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`decided_by_actor_id`) REFERENCES `actor`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`invite_id`) REFERENCES `server_invite`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "bot_access_request_kind_check" CHECK("kind" in ('signup', 'scope_edit', 'invite')),
	CONSTRAINT "bot_access_request_status_check" CHECK("status" in ('pending', 'approved', 'denied', 'claimed')),
	CONSTRAINT "bot_access_request_user_code_check" CHECK(case when "kind" <> 'invite' and "invite_id" is not null then "user_code" is null else "user_code" is not null and "user_code" glob '[A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9]-[A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9]' end),
	CONSTRAINT "bot_access_request_poll_token_hash_check" CHECK(length("poll_token_hash") = 64 and "poll_token_hash" not glob '*[^0-9a-f]*'),
	CONSTRAINT "bot_access_request_failed_code_attempts_check" CHECK("failed_code_attempts" between 0 and 5),
	CONSTRAINT "bot_access_request_requested_name_check" CHECK(case when "kind" in ('signup', 'invite') then "requested_name" is not null and length("requested_name") > 0 and "requested_name" = trim("requested_name", char(9, 10, 13, 32)) else "requested_name" is null end),
	CONSTRAINT "bot_access_request_requested_label_check" CHECK("requested_label" is null or ("kind" = 'signup' and length("requested_label") > 0 and "requested_label" = trim("requested_label", char(9, 10, 13, 32)))),
	CONSTRAINT "bot_access_request_requested_title_check" CHECK("requested_title" is null or ("kind" = 'signup' and length("requested_title") between 1 and 40 and "requested_title" = trim("requested_title", char(9, 10, 13, 32)))),
	CONSTRAINT "bot_access_request_approved_name_check" CHECK(case when "kind" in ('signup', 'invite') and "status" in ('approved', 'claimed') then "approved_name" is not null and length("approved_name") > 0 and "approved_name" = trim("approved_name", char(9, 10, 13, 32)) else "approved_name" is null end),
	CONSTRAINT "bot_access_request_actor_check" CHECK(case when "kind" = 'scope_edit' then "actor_id" is not null when "kind" = 'invite' or "status" <> 'claimed' then "actor_id" is null else 1 end),
	CONSTRAINT "bot_access_request_api_key_check" CHECK(("kind" = 'scope_edit') = ("api_key_id" is not null)),
	CONSTRAINT "bot_access_request_requested_scope_check" CHECK(case when not json_valid("requested_scope") then 0 else json_type("requested_scope") = 'object' end),
	CONSTRAINT "bot_access_request_approved_scope_check" CHECK(("status" in ('approved', 'claimed')) = ("approved_scope" is not null) and ("approved_scope" is null or case when not json_valid("approved_scope") then 0 else json_type("approved_scope") = 'object' end)),
	CONSTRAINT "bot_access_request_decision_check" CHECK(("status" in ('approved', 'denied', 'claimed')) = ("decided_at" is not null) and case when "status" = 'pending' then "decided_by_actor_id" is null when "status" = 'denied' and "failed_code_attempts" = 5 then 1 when "kind" <> 'invite' and "invite_id" is not null then "decided_by_actor_id" is null else "decided_by_actor_id" is not null end),
	CONSTRAINT "bot_access_request_invite_check" CHECK(case when "kind" = 'invite' then ("status" = 'claimed') = ("invite_id" is not null) else "invite_id" is null or "status" in ('approved', 'claimed') end),
	CONSTRAINT "bot_access_request_invite_settings_check" CHECK(case when "kind" = 'invite' then "invite_ttl_days" is not null and "invite_ttl_days" between 1 and 365 and ("invite_max_bots" is null or "invite_max_bots" >= 1) else "invite_ttl_days" is null and "invite_max_bots" is null end),
	CONSTRAINT "bot_access_request_claimed_at_check" CHECK(("status" = 'claimed') = ("claimed_at" is not null))
) STRICT;
--> statement-breakpoint
INSERT INTO `__new_bot_access_request`("id", "kind", "status", "user_code", "poll_token_hash", "failed_code_attempts", "requested_name", "requested_label", "requested_title", "approved_name", "actor_id", "api_key_id", "requested_scope", "approved_scope", "decided_by_actor_id", "decided_at", "claimed_at", "expires_at", "created_at", "invite_id", "invite_max_bots", "invite_ttl_days") SELECT "id", "kind", "status", "user_code", "poll_token_hash", "failed_code_attempts", "requested_name", "requested_label", "requested_title", "approved_name", "actor_id", "api_key_id", "requested_scope", "approved_scope", "decided_by_actor_id", "decided_at", "claimed_at", "expires_at", "created_at", NULL, NULL, NULL FROM `bot_access_request`;--> statement-breakpoint
DROP TABLE `bot_access_request`;--> statement-breakpoint
ALTER TABLE `__new_bot_access_request` RENAME TO `bot_access_request`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `bot_access_request_poll_token_hash_unique` ON `bot_access_request` (`poll_token_hash`);--> statement-breakpoint
CREATE INDEX `bot_access_request_status_expires_idx` ON `bot_access_request` (`status`,`expires_at`);--> statement-breakpoint
CREATE INDEX `bot_access_request_api_key_idx` ON `bot_access_request` (`api_key_id`) WHERE "api_key_id" is not null;--> statement-breakpoint
CREATE INDEX `bot_access_request_user_code_idx` ON `bot_access_request` (`user_code`);--> statement-breakpoint
CREATE INDEX `bot_access_request_invite_idx` ON `bot_access_request` (`invite_id`) WHERE "invite_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX `bot_access_request_pending_user_code_unique` ON `bot_access_request` (`user_code`) WHERE "status" = 'pending';--> statement-breakpoint
-- a column, not a rebuild of api_key: DROP TABLE would cascade its grants (see 0027).
ALTER TABLE `api_key` ADD `invite_id` text REFERENCES server_invite(id);--> statement-breakpoint
CREATE INDEX `api_key_invite_idx` ON `api_key` (`invite_id`) WHERE "invite_id" is not null;