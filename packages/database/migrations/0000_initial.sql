CREATE TABLE `conversations` (
	`id` text PRIMARY KEY NOT NULL,
	`role` text NOT NULL,
	`title` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`role`) REFERENCES `user_memory_profiles`(`role`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `meetings` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`raw_minutes` text NOT NULL,
	`facts` text,
	`revision` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "facts_array" CHECK("meetings"."facts" IS NULL OR json_type("meetings"."facts") = 'array'),
	CONSTRAINT "meeting_revision" CHECK("meetings"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE `messages` (
	`id` text PRIMARY KEY NOT NULL,
	`conversation_id` text NOT NULL,
	`seq` integer NOT NULL,
	`role` text NOT NULL,
	`body` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "message_seq" CHECK("messages"."seq" > 0),
	CONSTRAINT "message_role" CHECK("messages"."role" IN ('user','assistant','tool')),
	CONSTRAINT "message_body" CHECK(json_type("messages"."body") = 'object')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `messages_conversation_id_seq_unique` ON `messages` (`conversation_id`,`seq`);--> statement-breakpoint
CREATE TABLE `user_memory_profiles` (
	`role` text PRIMARY KEY NOT NULL,
	`focus_areas` text NOT NULL,
	`excluded_topics` text NOT NULL,
	`response_bias` text NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "profile_role" CHECK("user_memory_profiles"."role" IN ('frontend','ui','backend')),
	CONSTRAINT "profile_focus" CHECK(json_type("user_memory_profiles"."focus_areas") = 'array'),
	CONSTRAINT "profile_exclusions" CHECK(json_type("user_memory_profiles"."excluded_topics") = 'array'),
	CONSTRAINT "profile_revision" CHECK("user_memory_profiles"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE `context_snapshots` (
	`conversation_id` text NOT NULL,
	`through_seq` integer NOT NULL,
	`profile_revision` integer NOT NULL,
	`slots` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`conversation_id`, `through_seq`, `profile_revision`),
	FOREIGN KEY (`conversation_id`,`through_seq`) REFERENCES `messages`(`conversation_id`,`seq`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "snapshot_slots" CHECK(
    json_type("context_snapshots"."slots", '$.rules') IS 'array' AND
    json_type("context_snapshots"."slots", '$.facts') IS 'array' AND
    json_type("context_snapshots"."slots", '$.progress') IS 'array' AND
    json_type("context_snapshots"."slots", '$.todos') IS 'array')
);
--> statement-breakpoint
CREATE TABLE `spans` (
	`span_id` text PRIMARY KEY NOT NULL,
	`trace_id` text NOT NULL,
	`parent_span_id` text,
	`kind` text NOT NULL,
	`payload` text NOT NULL,
	`status` text NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	FOREIGN KEY (`trace_id`) REFERENCES `traces`(`trace_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`trace_id`,`parent_span_id`) REFERENCES `spans`(`trace_id`,`span_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "span_status" CHECK(status IN ('running','succeeded','failed','cancelled')),
	CONSTRAINT "span_state" CHECK((status = 'running') = (ended_at IS NULL)),
	CONSTRAINT "span_time" CHECK(ended_at >= started_at),
	CONSTRAINT "span_kind" CHECK("spans"."kind" IN ('AgentRun','PromptAssembly','SkillActivation','ToolCall','LLMGeneration')),
	CONSTRAINT "span_root" CHECK(("spans"."kind" = 'AgentRun') = ("spans"."parent_span_id" IS NULL)),
	CONSTRAINT "span_acyclic" CHECK("spans"."parent_span_id" <> "spans"."span_id"),
	CONSTRAINT "span_payload" CHECK(json_type("spans"."payload") = 'object')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `spans_one_root` ON `spans` (`trace_id`) WHERE "spans"."parent_span_id" IS NULL;--> statement-breakpoint
CREATE INDEX `spans_timeline` ON `spans` (`trace_id`,`started_at`,`span_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `spans_trace_id_span_id_unique` ON `spans` (`trace_id`,`span_id`);--> statement-breakpoint
CREATE TABLE `meeting_role_summaries` (
	`meeting_id` text NOT NULL,
	`role` text NOT NULL,
	`meeting_revision` integer NOT NULL,
	`profile_revision` integer NOT NULL,
	`projection_version` text NOT NULL,
	`summary` text NOT NULL,
	`generated_at` integer NOT NULL,
	PRIMARY KEY(`meeting_id`, `role`),
	FOREIGN KEY (`meeting_id`) REFERENCES `meetings`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`role`) REFERENCES `user_memory_profiles`(`role`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "summary_object" CHECK(json_type("meeting_role_summaries"."summary") = 'object')
);
--> statement-breakpoint
CREATE TABLE `traces` (
	`trace_id` text PRIMARY KEY NOT NULL,
	`conversation_id` text,
	`user_seq` integer,
	`status` text NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	FOREIGN KEY (`conversation_id`,`user_seq`) REFERENCES `messages`(`conversation_id`,`seq`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "trace_status" CHECK(status IN ('running','succeeded','failed','cancelled')),
	CONSTRAINT "trace_state" CHECK((status = 'running') = (ended_at IS NULL)),
	CONSTRAINT "trace_time" CHECK(ended_at >= started_at),
	CONSTRAINT "trace_source" CHECK(("traces"."conversation_id" IS NULL) = ("traces"."user_seq" IS NULL))
);
--> statement-breakpoint
CREATE INDEX `traces_by_conversation` ON `traces` (`conversation_id`,`started_at`);
--> statement-breakpoint
CREATE TRIGGER spans_parent_exists BEFORE INSERT ON spans
WHEN NEW.parent_span_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM spans WHERE trace_id = NEW.trace_id AND span_id = NEW.parent_span_id
)
BEGIN
  SELECT RAISE(ABORT, 'parent must already exist in this trace');
END;
--> statement-breakpoint
CREATE TRIGGER spans_identity_fixed BEFORE UPDATE OF span_id, trace_id, parent_span_id, kind ON spans
WHEN NEW.span_id IS NOT OLD.span_id OR NEW.trace_id IS NOT OLD.trace_id
  OR NEW.parent_span_id IS NOT OLD.parent_span_id OR NEW.kind IS NOT OLD.kind
BEGIN
  SELECT RAISE(ABORT, 'span identity and parent are immutable');
END;
