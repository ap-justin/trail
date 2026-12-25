-- the text of every search_doc row, read from its item or comment
CREATE VIEW `search_source` AS
SELECT d.`id`, CASE d.`part` WHEN 'title' THEN i.`title` WHEN 'description' THEN i.`description` WHEN 'result' THEN i.`result` ELSE c.`body` END AS `body`
FROM `search_doc` d JOIN `issue` i ON i.`id` = d.`issue_id` LEFT JOIN `comment` c ON c.`id` = d.`comment_id`;
--> statement-breakpoint
-- no column sizes: the search ranks by what its caller can open, never by FTS5's bm25, whose
-- counts take in every item. porter matches payout to payouts
CREATE VIRTUAL TABLE `search_text` USING fts5(`body`, content='search_source', content_rowid='id', columnsize=0, tokenize='porter unicode61 remove_diacritics 2');
--> statement-breakpoint
-- what is already here. Each text counts as written at the last change to it, else when its item was created
INSERT INTO `search_doc` (`issue_id`, `part`, `length`, `written_at`)
SELECT t.`issue_id`, t.`part`, length(t.`body`), coalesce((
	SELECT max(e.`created_at`) FROM `activity_event` e
	WHERE e.`subject_id` = t.`issue_id` AND e.`action` = 'issue.updated' AND json_type(e.`payload`, '$.' || t.`part`) IS NOT NULL
), t.`created_at`)
FROM (
	SELECT `id` AS `issue_id`, 'title' AS `part`, `title` AS `body`, `created_at` FROM `issue`
	UNION ALL SELECT `id`, 'description', `description`, `created_at` FROM `issue`
	UNION ALL SELECT `id`, 'result', `result`, `created_at` FROM `issue`
) t WHERE t.`body` <> '';
--> statement-breakpoint
INSERT INTO `search_doc` (`issue_id`, `comment_id`, `part`, `length`, `written_at`)
SELECT `issue_id`, `id`, 'comment', length(`body`), `created_at` FROM `comment` WHERE `body` <> '';
--> statement-breakpoint
INSERT INTO `search_text` (`search_text`) VALUES ('rebuild');
--> statement-breakpoint
CREATE TRIGGER `search_doc_insert` AFTER INSERT ON `search_doc` BEGIN
	INSERT INTO `search_text` (`rowid`, `body`) SELECT `id`, `body` FROM `search_source` WHERE `id` = new.`id`;
END;
--> statement-breakpoint
CREATE TRIGGER `issue_search_insert` AFTER INSERT ON `issue` BEGIN
	INSERT INTO `search_doc` (`issue_id`, `part`, `length`, `written_at`) VALUES (new.`id`, 'title', length(new.`title`), new.`created_at`);
	INSERT INTO `search_doc` (`issue_id`, `part`, `length`, `written_at`) SELECT new.`id`, 'description', length(new.`description`), new.`created_at` WHERE new.`description` <> '';
	INSERT INTO `search_doc` (`issue_id`, `part`, `length`, `written_at`) SELECT new.`id`, 'result', length(new.`result`), new.`created_at` WHERE new.`result` <> '';
END;
--> statement-breakpoint
-- FTS5 takes a row out by the text it was given, so each update hands it the old one
CREATE TRIGGER `issue_search_title` AFTER UPDATE OF `title` ON `issue` WHEN old.`title` IS NOT new.`title` BEGIN
	INSERT INTO `search_text` (`search_text`, `rowid`, `body`) SELECT 'delete', `id`, old.`title` FROM `search_doc` WHERE `issue_id` = new.`id` AND `part` = 'title' AND `comment_id` IS NULL;
	DELETE FROM `search_doc` WHERE `issue_id` = new.`id` AND `part` = 'title' AND `comment_id` IS NULL;
	INSERT INTO `search_doc` (`issue_id`, `part`, `length`, `written_at`) SELECT new.`id`, 'title', length(new.`title`), new.`updated_at` WHERE new.`title` <> '';
END;
--> statement-breakpoint
CREATE TRIGGER `issue_search_description` AFTER UPDATE OF `description` ON `issue` WHEN old.`description` IS NOT new.`description` BEGIN
	INSERT INTO `search_text` (`search_text`, `rowid`, `body`) SELECT 'delete', `id`, old.`description` FROM `search_doc` WHERE `issue_id` = new.`id` AND `part` = 'description' AND `comment_id` IS NULL;
	DELETE FROM `search_doc` WHERE `issue_id` = new.`id` AND `part` = 'description' AND `comment_id` IS NULL;
	INSERT INTO `search_doc` (`issue_id`, `part`, `length`, `written_at`) SELECT new.`id`, 'description', length(new.`description`), new.`updated_at` WHERE new.`description` <> '';
END;
--> statement-breakpoint
CREATE TRIGGER `issue_search_result` AFTER UPDATE OF `result` ON `issue` WHEN old.`result` IS NOT new.`result` BEGIN
	INSERT INTO `search_text` (`search_text`, `rowid`, `body`) SELECT 'delete', `id`, old.`result` FROM `search_doc` WHERE `issue_id` = new.`id` AND `part` = 'result' AND `comment_id` IS NULL;
	DELETE FROM `search_doc` WHERE `issue_id` = new.`id` AND `part` = 'result' AND `comment_id` IS NULL;
	INSERT INTO `search_doc` (`issue_id`, `part`, `length`, `written_at`) SELECT new.`id`, 'result', length(new.`result`), new.`updated_at` WHERE new.`result` <> '';
END;
--> statement-breakpoint
CREATE TRIGGER `comment_search_insert` AFTER INSERT ON `comment` WHEN new.`body` <> '' BEGIN
	INSERT INTO `search_doc` (`issue_id`, `comment_id`, `part`, `length`, `written_at`) VALUES (new.`issue_id`, new.`id`, 'comment', length(new.`body`), new.`created_at`);
END;
--> statement-breakpoint
CREATE TRIGGER `comment_search_body` AFTER UPDATE OF `body` ON `comment` WHEN old.`body` IS NOT new.`body` BEGIN
	INSERT INTO `search_text` (`search_text`, `rowid`, `body`) SELECT 'delete', `id`, old.`body` FROM `search_doc` WHERE `comment_id` = new.`id`;
	DELETE FROM `search_doc` WHERE `comment_id` = new.`id`;
	INSERT INTO `search_doc` (`issue_id`, `comment_id`, `part`, `length`, `written_at`) SELECT new.`issue_id`, new.`id`, 'comment', length(new.`body`), new.`created_at` WHERE new.`body` <> '';
END;
