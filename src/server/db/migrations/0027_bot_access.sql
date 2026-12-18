CREATE TABLE `api_key_message_peer` (
	`api_key_id` text NOT NULL,
	`bot_id` text NOT NULL,
	`bot_kind` text DEFAULT 'bot' NOT NULL,
	PRIMARY KEY(`api_key_id`, `bot_id`),
	FOREIGN KEY (`api_key_id`) REFERENCES `api_key`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`bot_id`,`bot_kind`) REFERENCES `actor`(`id`,`kind`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "api_key_message_peer_bot_kind_check" CHECK("bot_kind" = 'bot')
) STRICT;
--> statement-breakpoint
CREATE INDEX `api_key_message_peer_bot_key_idx` ON `api_key_message_peer` (`bot_id`,`api_key_id`);--> statement-breakpoint
CREATE TABLE `bot_access_request` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`user_code` text NOT NULL,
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
	FOREIGN KEY (`actor_id`) REFERENCES `actor`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`api_key_id`) REFERENCES `api_key`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`decided_by_actor_id`) REFERENCES `actor`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "bot_access_request_kind_check" CHECK("kind" in ('signup', 'scope_edit')),
	CONSTRAINT "bot_access_request_status_check" CHECK("status" in ('pending', 'approved', 'denied', 'claimed')),
	CONSTRAINT "bot_access_request_user_code_check" CHECK("user_code" glob '[A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9]-[A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9]'),
	CONSTRAINT "bot_access_request_poll_token_hash_check" CHECK(length("poll_token_hash") = 64 and "poll_token_hash" not glob '*[^0-9a-f]*'),
	CONSTRAINT "bot_access_request_failed_code_attempts_check" CHECK("failed_code_attempts" between 0 and 5),
	CONSTRAINT "bot_access_request_requested_name_check" CHECK(case when "kind" = 'signup' then "requested_name" is not null and length("requested_name") > 0 and "requested_name" = trim("requested_name", char(9, 10, 13, 32)) else "requested_name" is null end),
	CONSTRAINT "bot_access_request_requested_label_check" CHECK("requested_label" is null or ("kind" = 'signup' and length("requested_label") > 0 and "requested_label" = trim("requested_label", char(9, 10, 13, 32)))),
	CONSTRAINT "bot_access_request_requested_title_check" CHECK("requested_title" is null or ("kind" = 'signup' and length("requested_title") between 1 and 40 and "requested_title" = trim("requested_title", char(9, 10, 13, 32)))),
	CONSTRAINT "bot_access_request_approved_name_check" CHECK(case when "kind" = 'signup' and "status" in ('approved', 'claimed') then "approved_name" is not null and length("approved_name") > 0 and "approved_name" = trim("approved_name", char(9, 10, 13, 32)) else "approved_name" is null end),
	CONSTRAINT "bot_access_request_actor_check" CHECK(case when "kind" = 'scope_edit' then "actor_id" is not null when "status" <> 'claimed' then "actor_id" is null else 1 end),
	CONSTRAINT "bot_access_request_api_key_check" CHECK(("kind" = 'scope_edit') = ("api_key_id" is not null)),
	CONSTRAINT "bot_access_request_requested_scope_check" CHECK(case when not json_valid("requested_scope") then 0 else json_type("requested_scope") = 'object' end),
	CONSTRAINT "bot_access_request_approved_scope_check" CHECK(("status" in ('approved', 'claimed')) = ("approved_scope" is not null) and ("approved_scope" is null or case when not json_valid("approved_scope") then 0 else json_type("approved_scope") = 'object' end)),
	CONSTRAINT "bot_access_request_decision_check" CHECK(("status" in ('approved', 'denied', 'claimed')) = ("decided_at" is not null) and case when "status" = 'pending' then "decided_by_actor_id" is null when "status" = 'denied' and "failed_code_attempts" = 5 then 1 else "decided_by_actor_id" is not null end),
	CONSTRAINT "bot_access_request_claimed_at_check" CHECK(("status" = 'claimed') = ("claimed_at" is not null))
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `bot_access_request_poll_token_hash_unique` ON `bot_access_request` (`poll_token_hash`);--> statement-breakpoint
CREATE INDEX `bot_access_request_status_expires_idx` ON `bot_access_request` (`status`,`expires_at`);--> statement-breakpoint
CREATE INDEX `bot_access_request_api_key_idx` ON `bot_access_request` (`api_key_id`) WHERE "api_key_id" is not null;--> statement-breakpoint
CREATE INDEX `bot_access_request_user_code_idx` ON `bot_access_request` (`user_code`);--> statement-breakpoint
CREATE UNIQUE INDEX `bot_access_request_pending_user_code_unique` ON `bot_access_request` (`user_code`) WHERE "status" = 'pending';--> statement-breakpoint
-- column constraints, not drizzle-kit's rebuild of api_key: its copy step selects new columns
-- from the old table, and DROP TABLE would cascade api_key_product and api_key_project.
-- ADD COLUMN can carry NOT NULL DEFAULT and CHECK, which existing rows pass with their defaults.
ALTER TABLE `api_key` ADD `inbox_only` integer NOT NULL DEFAULT 0 CONSTRAINT "api_key_inbox_only_check" CHECK("inbox_only" in (0, 1) and ("inbox_only" = 0 or "actions" is null));--> statement-breakpoint
ALTER TABLE `api_key` ADD `messaging_mode` text NOT NULL DEFAULT 'send' CONSTRAINT "api_key_messaging_mode_check" CHECK("messaging_mode" in ('off', 'reply_only', 'send'));--> statement-breakpoint
ALTER TABLE `api_key` ADD `messaging_peers` text NOT NULL DEFAULT 'all' CONSTRAINT "api_key_messaging_peers_check" CHECK("messaging_peers" in ('all', 'scoped'));