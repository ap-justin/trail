CREATE TABLE `item_inbox` (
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
	CONSTRAINT "item_inbox_reason_check" CHECK("reason" in ('assigned', 'comment', 'mention', 'ready', 'ended')),
	CONSTRAINT "item_inbox_notice_check" CHECK(("notice_id" is null and "reason" is null and "created_at" is null and "read_at" is null) or ("notice_id" is not null and "reason" is not null and "created_at" is not null))
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `item_inbox_notice_unique` ON `item_inbox` (`notice_id`);--> statement-breakpoint
CREATE INDEX `item_inbox_issue_idx` ON `item_inbox` (`issue_id`);--> statement-breakpoint
CREATE INDEX `item_inbox_bot_created_idx` ON `item_inbox` (`bot_id`,`created_at`,`notice_id`);--> statement-breakpoint
-- Keep pending deliveries in place by adding the check on the column.
ALTER TABLE `webhook_subscription` ADD `skip_inbox` integer DEFAULT false NOT NULL CONSTRAINT "webhook_subscription_skip_inbox_check" CHECK("skip_inbox" = 0 or ("skip_inbox" = 1 and "kind" = 'activity'));
