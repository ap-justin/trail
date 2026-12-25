CREATE TABLE `file` (
	`id` text PRIMARY KEY NOT NULL,
	`issue_id` text NOT NULL,
	`uploader_id` text NOT NULL,
	`comment_id` text,
	`position` integer,
	`name` text NOT NULL,
	`size` integer NOT NULL,
	`type` text NOT NULL,
	`width` integer,
	`height` integer,
	`state` text NOT NULL,
	`delete_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`issue_id`) REFERENCES `issue`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`uploader_id`) REFERENCES `actor`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`comment_id`) REFERENCES `comment`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "file_name_check" CHECK(length("name") > 0),
	CONSTRAINT "file_size_check" CHECK("size" between 1 and 10485760),
	CONSTRAINT "file_type_check" CHECK("type" in ('image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/octet-stream')),
	CONSTRAINT "file_dimensions_check" CHECK(case when "type" = 'application/octet-stream' then "width" is null and "height" is null else ifnull("width", 0) > 0 and ifnull("height", 0) > 0 end),
	CONSTRAINT "file_state_check" CHECK("state" in ('uploading', 'ready', 'posted', 'deleting')),
	CONSTRAINT "file_posted_check" CHECK(("state" = 'posted') = ("comment_id" is not null) and ("state" = 'posted') = ("position" is not null) and ("state" = 'posted') = ("delete_at" is null)),
	CONSTRAINT "file_position_check" CHECK("position" between 0 and 9)
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX `file_comment_position_unique` ON `file` (`comment_id`,`position`) WHERE "comment_id" is not null;--> statement-breakpoint
CREATE INDEX `file_delete_at_idx` ON `file` (`delete_at`) WHERE "delete_at" is not null;--> statement-breakpoint
CREATE INDEX `file_uploader_unposted_idx` ON `file` (`uploader_id`) WHERE "comment_id" is null;--> statement-breakpoint
-- in place, not drizzle-kit's rebuild of comment, whose copy step selects file_count from the old table, which has
-- none: SQLite 3.53+ drops a CHECK without touching a row, and the column that comes back with it reads 0 on all of them
ALTER TABLE `comment` DROP CONSTRAINT "comment_body_check";--> statement-breakpoint
ALTER TABLE `comment` ADD `file_count` integer DEFAULT 0 NOT NULL CONSTRAINT "comment_body_check" CHECK(length("body") > 0 or "file_count" > 0);
