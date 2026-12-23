CREATE TABLE `workspace_file_changes` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`conversation_id` text NOT NULL,
	`trace_id` text NOT NULL,
	`span_id` text NOT NULL,
	`path` text NOT NULL,
	`kind` text NOT NULL,
	`before_text` text,
	`after_text` text,
	`before_version` text,
	`after_version` text,
	`added` integer NOT NULL,
	`removed` integer NOT NULL,
	`status` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`trace_id`,`span_id`) REFERENCES `spans`(`trace_id`,`span_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "file_change_state" CHECK("workspace_file_changes"."status" IN ('pending','applied','failed')),
	CONSTRAINT "file_change_kind" CHECK("workspace_file_changes"."kind" IN ('create','modify','delete'))
);
--> statement-breakpoint
CREATE INDEX `file_changes_by_trace` ON `workspace_file_changes` (`trace_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `file_changes_by_chat` ON `workspace_file_changes` (`conversation_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `workspace_file_changes_span_id_unique` ON `workspace_file_changes` (`span_id`);