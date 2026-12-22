CREATE TABLE `project_tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`title` text NOT NULL,
	`done` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "task_title" CHECK(length(trim("project_tasks"."title")) BETWEEN 1 AND 256),
	CONSTRAINT "task_done" CHECK("project_tasks"."done" IN (0,1))
);
--> statement-breakpoint
CREATE INDEX `tasks_by_project` ON `project_tasks` (`project_id`,`created_at`);--> statement-breakpoint
-- Extend the original table in place, preserving project bindings and existing triggers.
ALTER TABLE projects ADD COLUMN status text DEFAULT 'planned' NOT NULL
  CONSTRAINT project_status CHECK (status IN ('planned','active','paused','blocked','completed'));
--> statement-breakpoint
ALTER TABLE projects ADD COLUMN updated_at integer DEFAULT 0 NOT NULL;
