CREATE TABLE `product_key_alias` (
	`key` text PRIMARY KEY NOT NULL,
	`product_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`product_id`) REFERENCES `product`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "product_key_alias_key_check" CHECK(length("key") between 2 and 10 and "key" not glob '*[^A-Z0-9]*')
) STRICT;
--> statement-breakpoint
CREATE INDEX `product_key_alias_product_idx` ON `product_key_alias` (`product_id`);