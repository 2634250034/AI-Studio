CREATE TABLE `conversation_owners` (
	`conversation_id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `studio_users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `conversations_by_user` ON `conversation_owners` (`user_id`);--> statement-breakpoint
CREATE TABLE `project_members` (
	`project_id` text NOT NULL,
	`user_id` text NOT NULL,
	`is_owner` integer DEFAULT false NOT NULL,
	PRIMARY KEY(`project_id`, `user_id`),
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `studio_users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "owner_boolean" CHECK("project_members"."is_owner" IN (0,1))
);
--> statement-breakpoint
CREATE INDEX `members_by_user` ON `project_members` (`user_id`,`project_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `single_owner` ON `project_members` (`project_id`) WHERE "project_members"."is_owner" = 1;--> statement-breakpoint
CREATE TABLE `project_stages` (
	`project_id` text NOT NULL,
	`stage_index` integer NOT NULL,
	`start_date` text NOT NULL,
	`end_date` text NOT NULL,
	`completed_at` integer,
	`completed_by` text,
	`completed_user_id` text,
	PRIMARY KEY(`project_id`, `stage_index`),
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`completed_user_id`) REFERENCES `studio_users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "stage_index" CHECK("project_stages"."stage_index" BETWEEN 0 AND 4),
	CONSTRAINT "stage_date" CHECK("project_stages"."start_date" <= "project_stages"."end_date" AND date("project_stages"."start_date") IS "project_stages"."start_date" AND date("project_stages"."end_date") IS "project_stages"."end_date"),
	CONSTRAINT "stage_completion" CHECK(("project_stages"."completed_at" IS NULL) = ("project_stages"."completed_by" IS NULL)
    AND ("project_stages"."completed_at" IS NULL) = ("project_stages"."completed_user_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE `studio_users` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`provider` text NOT NULL,
	CONSTRAINT "user_provider" CHECK(("studio_users"."id" = 'admin' AND "studio_users"."provider" = 'admin') OR
    ("studio_users"."id" <> 'admin' AND "studio_users"."provider" IN ('wecom','dingtalk','feishu')))
);
--> statement-breakpoint
INSERT INTO studio_users (id, name, provider) VALUES ('admin', '管理员', 'admin');
--> statement-breakpoint
INSERT INTO project_members (project_id, user_id, is_owner) SELECT id, 'admin', 1 FROM projects;
--> statement-breakpoint
INSERT INTO conversation_owners (conversation_id, user_id) SELECT id, 'admin' FROM conversations;
--> statement-breakpoint
WITH steps(n) AS (VALUES(0),(1),(2),(3),(4))
INSERT INTO project_stages(project_id, stage_index, start_date, end_date)
SELECT id, n,
  date(created_at / 1000, 'unixepoch', 'localtime', '+' || n || ' days'),
  date(created_at / 1000, 'unixepoch', 'localtime', '+' || n || ' days')
FROM projects CROSS JOIN steps;
