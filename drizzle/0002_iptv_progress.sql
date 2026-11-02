CREATE TABLE `iptv_progress` (
	`user_id` text NOT NULL,
	`item_id` text NOT NULL,
	`offset` integer DEFAULT 0 NOT NULL,
	`duration` integer,
	`watched` integer DEFAULT false NOT NULL,
	`view_count` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `item_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `iptv_progress_user_updated` ON `iptv_progress` (`user_id`,`updated_at`);