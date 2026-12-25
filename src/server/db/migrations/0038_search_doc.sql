CREATE TABLE `search_doc` (
	`id` integer PRIMARY KEY NOT NULL,
	`issue_id` text NOT NULL,
	`comment_id` text,
	`part` text NOT NULL,
	`length` integer NOT NULL,
	`written_at` integer NOT NULL,
	FOREIGN KEY (`issue_id`) REFERENCES `issue`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`comment_id`) REFERENCES `comment`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "search_doc_part_check" CHECK("part" in ('title', 'description', 'result', 'comment')),
	CONSTRAINT "search_doc_comment_check" CHECK(("part" = 'comment') = ("comment_id" is not null))
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `search_doc_item_part_unique` ON `search_doc` (`issue_id`,`part`) WHERE "comment_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX `search_doc_comment_unique` ON `search_doc` (`comment_id`) WHERE "comment_id" is not null;--> statement-breakpoint
CREATE INDEX `search_doc_issue_idx` ON `search_doc` (`issue_id`);