CREATE TABLE `imdb_ratings` (
	`tconst` text PRIMARY KEY NOT NULL,
	`rating` real NOT NULL,
	`votes` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `iptv_imdb` (
	`item_id` text PRIMARY KEY NOT NULL,
	`imdb_id` text,
	`tmdb_id` integer,
	`checked_at` integer NOT NULL
);
