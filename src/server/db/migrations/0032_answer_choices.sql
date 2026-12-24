-- a column constraint, not drizzle-kit's rebuild of issue, for the reasons 0025 gives; every existing row passes with NULL
ALTER TABLE `issue` ADD `choices` text CONSTRAINT "issue_choices_check" CHECK("choices" is null or ("waiting_on" is not null and json_valid("choices") and json_type("choices") = 'array' and json_array_length("choices") between 2 and 4));
