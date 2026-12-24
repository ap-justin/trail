CREATE TABLE `activity_seen` (
	`actor_id` text PRIMARY KEY NOT NULL,
	`seq` integer NOT NULL,
	`seen_at` integer NOT NULL,
	FOREIGN KEY (`actor_id`) REFERENCES `actor`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "activity_seen_seq_check" CHECK("seq" >= 0)
) STRICT;
