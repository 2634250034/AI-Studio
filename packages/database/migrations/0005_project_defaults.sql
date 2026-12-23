ALTER TABLE `projects` ADD `default_bot_id` text REFERENCES bots(id);--> statement-breakpoint
ALTER TABLE `projects` ADD `baseline_branch` text;--> statement-breakpoint
ALTER TABLE `projects` ADD `protect_large_files` integer DEFAULT true NOT NULL;