CREATE TABLE `bot_projects` (
	`bot_id` text NOT NULL,
	`project_id` text NOT NULL,
	`memory` text NOT NULL,
	PRIMARY KEY(`bot_id`, `project_id`),
	FOREIGN KEY (`bot_id`) REFERENCES `bots`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `bots_by_project` ON `bot_projects` (`project_id`);--> statement-breakpoint
CREATE TABLE `bots` (
	`id` text PRIMARY KEY NOT NULL,
	`settings` text NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `conversations` ADD `bot_id` text REFERENCES bots(id);