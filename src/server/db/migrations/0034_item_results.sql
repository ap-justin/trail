-- a column constraint, not drizzle-kit's rebuild of issue, for the reasons 0025 gives; every existing row passes with NULL
ALTER TABLE `issue` ADD `result` text CONSTRAINT "issue_result_check" CHECK("result" is null or (length("result") between 1 and 500 and "status" in ('done', 'canceled')));
