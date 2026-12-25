CREATE TABLE `decision` (
	`note_id` text PRIMARY KEY NOT NULL,
	`decided_by` text NOT NULL,
	`decided_at` integer NOT NULL,
	`comment_id` text,
	FOREIGN KEY (`note_id`) REFERENCES `issue`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`comment_id`) REFERENCES `comment`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "decision_decided_by_check" CHECK(length("decided_by") > 0)
) STRICT;
--> statement-breakpoint
CREATE TABLE `note_replacement` (
	`note_id` text PRIMARY KEY NOT NULL,
	`replaced_by` text NOT NULL,
	FOREIGN KEY (`note_id`) REFERENCES `issue`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`replaced_by`) REFERENCES `decision`(`note_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "note_replacement_self_check" CHECK("note_id" <> "replaced_by")
) STRICT;
--> statement-breakpoint
CREATE INDEX `note_replacement_replaced_by_idx` ON `note_replacement` (`replaced_by`);