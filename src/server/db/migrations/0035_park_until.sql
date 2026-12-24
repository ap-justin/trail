-- column constraints, not drizzle-kit's rebuild of issue, for the reasons 0025 gives; a CHECK naming another
-- column waits for the ADD that brings that column in
ALTER TABLE `issue` ADD `parked_until` integer CONSTRAINT "issue_parked_status_check" CHECK("parked_until" is null or "status" in ('open', 'in_progress'));--> statement-breakpoint
ALTER TABLE `issue` ADD `parked_reason` text CONSTRAINT "issue_parked_reason_check" CHECK(length("parked_reason") between 1 and 280);--> statement-breakpoint
ALTER TABLE `issue` ADD `parked_by` text REFERENCES actor(id) CONSTRAINT "issue_parked_set_check" CHECK(("parked_until" is null) = ("parked_reason" is null) and ("parked_until" is null) = ("parked_by" is null));--> statement-breakpoint
CREATE INDEX `issue_parked_until_idx` ON `issue` (`parked_until`) WHERE "parked_until" is not null;--> statement-breakpoint
-- item_inbox's reason CHECK gains 'due', which only a rebuild can do; nothing references the table
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_item_inbox` (
	`bot_id` text NOT NULL,
	`issue_id` text NOT NULL,
	`following` integer,
	`notice_id` text,
	`reason` text,
	`created_at` integer,
	`read_at` integer,
	PRIMARY KEY(`bot_id`, `issue_id`),
	FOREIGN KEY (`bot_id`) REFERENCES `actor`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`issue_id`) REFERENCES `issue`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "item_inbox_following_check" CHECK("following" in (0, 1)),
	CONSTRAINT "item_inbox_reason_check" CHECK("reason" in ('assigned', 'comment', 'mention', 'ready', 'ended', 'due')),
	CONSTRAINT "item_inbox_notice_check" CHECK(("notice_id" is null and "reason" is null and "created_at" is null and "read_at" is null) or ("notice_id" is not null and "reason" is not null and "created_at" is not null))
) STRICT;
--> statement-breakpoint
INSERT INTO `__new_item_inbox`("bot_id", "issue_id", "following", "notice_id", "reason", "created_at", "read_at") SELECT "bot_id", "issue_id", "following", "notice_id", "reason", "created_at", "read_at" FROM `item_inbox`;--> statement-breakpoint
DROP TABLE `item_inbox`;--> statement-breakpoint
ALTER TABLE `__new_item_inbox` RENAME TO `item_inbox`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `item_inbox_notice_unique` ON `item_inbox` (`notice_id`);--> statement-breakpoint
CREATE INDEX `item_inbox_issue_idx` ON `item_inbox` (`issue_id`);--> statement-breakpoint
CREATE INDEX `item_inbox_bot_created_idx` ON `item_inbox` (`bot_id`,`created_at`,`notice_id`);
