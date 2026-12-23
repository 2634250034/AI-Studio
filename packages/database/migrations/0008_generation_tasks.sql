CREATE TABLE `generation_tasks` (
	`task_id` text PRIMARY KEY NOT NULL,
	`conversation_id` text NOT NULL,
	`trace_id` text,
	`status` text NOT NULL,
	`text` text NOT NULL,
	`model` text NOT NULL,
	`events` text NOT NULL,
	`error_code` text,
	`started_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`ended_at` integer,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "task_status" CHECK("generation_tasks"."status" IN ('queued','running','succeeded','failed','cancelled'))
);
--> statement-breakpoint
CREATE INDEX `tasks_by_conversation` ON `generation_tasks` (`conversation_id`,`updated_at`);