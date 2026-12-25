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
	CONSTRAINT "item_inbox_reason_check" CHECK("reason" in ('assigned', 'comment', 'mention', 'ready', 'ended', 'due', 'quiet')),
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