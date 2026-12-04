-- column constraints, not drizzle-kit's rebuild of issue: its copy step selects the new columns from the old table,
-- and its DROP TABLE would cascade note_about. ADD COLUMN can carry a CHECK and a REFERENCES, which every existing
-- row passes with NULL; a CHECK naming another column waits for the ADD that brings that column in
ALTER TABLE `issue` ADD `waiting_on` text CONSTRAINT "issue_waiting_on_check" CHECK(length("waiting_on") between 1 and 60 and "waiting_on" = trim("waiting_on", char(9, 10, 13, 32))) CONSTRAINT "issue_note_waiting_check" CHECK("type" <> 'note' or "waiting_on" is null);--> statement-breakpoint
ALTER TABLE `issue` ADD `ask` text CONSTRAINT "issue_ask_check" CHECK(length("ask") between 1 and 280);--> statement-breakpoint
ALTER TABLE `issue` ADD `waiting_since` integer;--> statement-breakpoint
ALTER TABLE `issue` ADD `waiting_set_by` text REFERENCES actor(id) CONSTRAINT "issue_waiting_set_check" CHECK(("waiting_on" is null) = ("ask" is null) and ("waiting_on" is null) = ("waiting_since" is null) and ("waiting_on" is null) = ("waiting_set_by" is null));--> statement-breakpoint
-- the expression unquoted: drizzle-kit backticks it into a column named `"waiting_on" collate nocase`
CREATE INDEX `issue_waiting_on_idx` ON `issue` ("waiting_on" collate nocase) WHERE "waiting_on" is not null;
