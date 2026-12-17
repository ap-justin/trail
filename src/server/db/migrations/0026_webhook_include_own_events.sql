-- column constraint, not drizzle-kit's rebuild of webhook_subscription: ADD COLUMN can carry a CHECK, and every existing row passes with 0
ALTER TABLE `webhook_subscription` ADD `include_own_events` integer DEFAULT false NOT NULL CONSTRAINT "webhook_subscription_include_own_events_check" CHECK("include_own_events" = 0 or ("include_own_events" = 1 and "kind" = 'activity'));
