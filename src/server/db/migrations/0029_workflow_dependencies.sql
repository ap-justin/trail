CREATE TABLE `issue_dependency` (
	`issue_id` text NOT NULL,
	`depends_on_id` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`issue_id`, `depends_on_id`),
	FOREIGN KEY (`issue_id`) REFERENCES `issue`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`depends_on_id`) REFERENCES `issue`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `actor`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "issue_dependency_self_check" CHECK("issue_id" <> "depends_on_id")
) STRICT;--> statement-breakpoint
CREATE INDEX `issue_dependency_depends_on_idx` ON `issue_dependency` (`depends_on_id`,`issue_id`);--> statement-breakpoint
-- a column, not drizzle-kit's rebuild of project_item: its copy step selects position, which
-- the old table does not have.
ALTER TABLE `project_item` ADD `position` integer CONSTRAINT "project_item_position_check" CHECK("position" is null or "position" > 0);--> statement-breakpoint
UPDATE `project_item`
SET `position` = (
	SELECT count(*)
	FROM `project_item` AS `p2`
	WHERE `p2`.`project_id` = `project_item`.`project_id`
		AND (
			`p2`.`created_at` < `project_item`.`created_at`
			OR (`p2`.`created_at` = `project_item`.`created_at` AND `p2`.`issue_id` <= `project_item`.`issue_id`)
		)
);--> statement-breakpoint
CREATE INDEX `project_item_project_position_idx` ON `project_item` (`project_id`,`position`,`created_at`,`issue_id`);
